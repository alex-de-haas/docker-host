import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ConnectionService } from "../connections/service.js";
import { durableMkdir, durableWriteFile } from "../persistence.js";
import type { ProfileStore } from "../profiles/store.js";
import type { AgentProfile } from "../profiles/types.js";
import { AppContextError } from "../sessions/app-context.js";

export type DirectLaunch = { connectionId: string; bindingRevision: string };
type ProfileLaunch = { profileId: string; profileRevision: number };
type Grant = DirectLaunch & { profileRevision?: number; name?: string; connectionName?: string; providerName?: string };
type Grants = { connections: Record<string, Grant>; profiles: Record<string, Grant> };
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const bindingPattern = /^[0-9a-f]{64}$/;
export function isDirectLaunch(value: unknown): value is DirectLaunch {
  if (!value || typeof value !== "object") return false;
  const { connectionId, bindingRevision } = value as Partial<DirectLaunch>;
  return typeof connectionId === "string" && idPattern.test(connectionId)
    && typeof bindingRevision === "string" && bindingPattern.test(bindingRevision);
}
const denied = () => new AppContextError(403, "agent_launch_unavailable", "This agent launch option is unavailable. Read the current launch options.");

export class AgentLaunchAccess {
  private readonly file: string;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly dataDir: string, private readonly connections?: ConnectionService | null,
    private readonly profiles?: ProfileStore | null) {
    this.file = path.join(dataDir, "agent-launch-access.json");
  }

  private async read(): Promise<Grants> {
    try {
      const value = JSON.parse(await readFile(this.file, "utf8"));
      if (value.version !== 1 || !value.connections || !value.profiles
        || ![value.connections, value.profiles].every(entries => typeof entries === "object" && !Array.isArray(entries)
          && Object.values(entries).every(isDirectLaunch)))
        throw new AppContextError(409, "agent_launch_settings_invalid", "The saved agent launch settings could not be read.");
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { connections: {}, profiles: {} };
      throw error;
    }
  }

  private async snapshot(operator = false, savedGrants?: Grants) {
    const directoryRequest = this.connections?.list();
    const profileRequest = this.profiles?.read();
    const [grants, directory, profiles] = await Promise.all([
      savedGrants ?? this.read(),
      operator ? directoryRequest?.catch(() => undefined) : directoryRequest,
      operator ? profileRequest?.catch(() => undefined) : profileRequest,
    ]);
    const entries = directory?.connections ?? [];
    const counts = new Map<string, number>();
    for (const entry of entries) counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
    const current = new Map(entries.filter(entry => entry.available && counts.get(entry.id) === 1
      && isDirectLaunch({ connectionId: entry.id, bindingRevision: entry.bindingRevision })).map(entry => [entry.id, entry]));
    const direct = (id: string) => {
      const entry = current.get(id);
      return entry && { connectionId: id, bindingRevision: entry.bindingRevision! };
    };
    const allowed = (grant: Grant | undefined, binding: DirectLaunch | undefined) => !!grant && !!binding
      && grant.connectionId === binding.connectionId && grant.bindingRevision === binding.bindingRevision;
    const profileRows = (profiles?.profiles ?? []).map(profile => {
      const binding = profile.connectionId ? direct(profile.connectionId) : undefined;
      const grant = grants.profiles[profile.id];
      return { profile, binding, checked: grant?.profileRevision === profile.revision && allowed(grant, binding) };
    });
    const connectionRows = entries.map(entry => {
      const binding = direct(entry.id);
      return { id: entry.id, name: entry.name, providerName: entry.provider?.name, bindingRevision: binding?.bindingRevision,
        checked: allowed(grants.connections[entry.id], binding) };
    });
    return { grants, profiles, profileRows, connectionRows, current };
  }

  async operatorOptions() {
    const { grants, profileRows, connectionRows, current } = await this.snapshot(true);
    const connections = connectionRows.map(row => ({ ...row, retained: Object.hasOwn(grants.connections, row.id) }));
    const profiles = profileRows.map(({ profile, binding, checked }) => ({
      id: profile.id, revision: profile.revision, name: profile.name, checked, binding,
      retained: Object.hasOwn(grants.profiles, profile.id),
      connectionName: binding ? current.get(binding.connectionId)?.name : grants.profiles[profile.id]?.connectionName,
      providerName: binding ? current.get(binding.connectionId)?.provider?.name : grants.profiles[profile.id]?.providerName,
    }));
    for (const [id, grant] of Object.entries(grants.connections)) {
      if (!connections.some(row => row.id === id)) connections.push({
        id, name: grant.name ?? id, providerName: grant.providerName, checked: false, retained: true, bindingRevision: undefined,
      });
    }
    for (const [id, grant] of Object.entries(grants.profiles)) {
      if (!profiles.some(row => row.id === id)) profiles.push({
        id, name: grant.name ?? id, revision: grant.profileRevision!, checked: false, retained: true, binding: undefined,
        connectionName: grant.connectionName ?? grant.connectionId, providerName: grant.providerName,
      });
    }
    return { connections, profiles };
  }

  async set(input: Record<string, unknown>) {
    const operation = this.tail.catch(() => {}).then(async () => {
      const { kind, id, enabled, bindingRevision, profileRevision } = input;
      if ((kind !== "connections" && kind !== "profiles") || typeof id !== "string" || !idPattern.test(id)
        || ["__proto__", "constructor", "prototype"].includes(id) || typeof enabled !== "boolean")
        throw new AppContextError(400, "agent_launch_settings_invalid", "Choose a connection or profile and specify whether agents may use it.");
      const grants = await this.read();
      if (!enabled) delete grants[kind][id];
      else {
        const { profileRows, connectionRows, current } = await this.snapshot(false, grants);
        if (kind === "connections") {
          const row = connectionRows.find(row => row.id === id);
          if (!row?.bindingRevision || row.bindingRevision !== bindingRevision) throw denied();
          grants.connections[id] = { connectionId: id, bindingRevision: row.bindingRevision, name: row.name, providerName: row.providerName };
        } else {
          const row = profileRows.find(row => row.profile.id === id);
          if (!row?.binding || row.profile.revision !== profileRevision || row.binding.bindingRevision !== bindingRevision) throw denied();
          const connection = current.get(row.binding.connectionId);
          grants.profiles[id] = { ...row.binding, profileRevision: row.profile.revision, name: row.profile.name,
            connectionName: connection?.name, providerName: connection?.provider?.name };
        }
      }
      await durableMkdir(this.dataDir);
      await durableWriteFile(this.file, JSON.stringify({ ...grants, version: 1 }));
      return this.operatorOptions();
    });
    this.tail = operation;
    return operation;
  }

  async options() {
    const grants = await this.read();
    if (!Object.keys(grants.connections).length && !Object.keys(grants.profiles).length)
      return { connections: [], profiles: [] };
    const { connectionRows, profileRows } = await this.snapshot();
    return {
      connections: connectionRows.filter(row => row.checked).map(({ id, name, providerName, bindingRevision }) =>
        ({ connectionId: id, name, providerName, bindingRevision: bindingRevision! })),
      profiles: profileRows.filter(row => row.checked).map(({ profile: { id, revision, name, description } }) =>
        ({ id, revision, name, description })),
    };
  }

  async profileDirectory() {
    const { profiles, profileRows } = await this.snapshot();
    if (!profiles) throw new AppContextError(409, "profiles_unavailable", "Profiles are unavailable.");
    return { ...profiles, defaultId: null, profiles: profileRows.filter(row => row.checked).map(row => row.profile) };
  }

  async direct(id: string, expected?: string): Promise<DirectLaunch> {
    const grants = await this.read();
    if (!Object.hasOwn(grants.connections, id) || expected !== undefined && grants.connections[id]!.bindingRevision !== expected) throw denied();
    const { connectionRows } = await this.snapshot();
    const row = connectionRows.find(entry => entry.id === id && entry.checked);
    if (!row?.bindingRevision || expected !== undefined && row.bindingRevision !== expected) throw denied();
    return { connectionId: id, bindingRevision: row.bindingRevision };
  }

  async profile(choice: ProfileLaunch): Promise<DirectLaunch> {
    const grants = await this.read();
    if (grants.profiles[choice.profileId]?.profileRevision !== choice.profileRevision) throw denied();
    const { profileRows } = await this.snapshot();
    const row = profileRows.find(entry => entry.profile.id === choice.profileId && entry.profile.revision === choice.profileRevision && entry.checked);
    if (!row?.binding) throw denied();
    return row.binding;
  }

  async review(choice: DirectLaunch | ProfileLaunch): Promise<DirectLaunch> {
    return "profileId" in choice ? this.profile(choice) : this.direct(choice.connectionId, choice.bindingRevision);
  }

  async verify(choice: DirectLaunch | ProfileLaunch, actual: { connectionId?: string; connectionIdentity?: string }, pin?: DirectLaunch): Promise<void> {
    const expected = await this.review(choice);
    if (actual.connectionId !== expected.connectionId || actual.connectionIdentity !== expected.bindingRevision
      || (pin && (pin.connectionId !== expected.connectionId || pin.bindingRevision !== expected.bindingRevision))) throw denied();
  }

  async chatProfile(profile: AgentProfile): Promise<AgentProfile> {
    if (!profile.connectionId) return profile;
    const { connectionRows } = await this.snapshot();
    return connectionRows.some(row => row.checked && row.id === profile.connectionId) ? profile : { ...profile, connectionId: null };
  }
}
