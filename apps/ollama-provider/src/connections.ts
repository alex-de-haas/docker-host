import type { NativeContextRemoval } from "@hosty/agent-provider-runtime/connections/registry";
import { eraseNativeFiles, nativeConflict, nativeDirectory, nativeSegment, nativeStat } from "@hosty/agent-provider-runtime/connections/native-context";
import type { ProviderSettingsDefinition } from "@hosty/agent-provider-runtime/settings";
import type { AgentCapabilities } from "@hosty-sdk/app/agent";
import { skillAdapter } from "@hosty/agent-provider-runtime/worker/skills";
import path from "node:path";
import { AgentConnections, ConnectionError, type AgentConnection, type ConnectionBinding, type AdapterPreparation } from "@hosty/agent-provider-runtime/connections/registry";
import type { ConnectionSecrets } from "@hosty/agent-provider-runtime/connections/secrets";
import type { HarnessAdapter } from "@hosty/agent-provider-runtime/harness/adapter";
import { absentUsage } from "@hosty/agent-provider-runtime/harness/provider-usage";
import { OllamaHarnessAdapter, OLLAMA_CAPABILITIES } from "./adapter/index.js";
import { OllamaStore } from "./adapter/state.js";
import { ollamaUrl } from "./adapter/client.js";

export class OllamaConnections extends AgentConnections {
  constructor(data: string, cache: string | null, secrets: ConnectionSecrets, mode?: "native" | "docker") {
    super(data, cache, secrets, { kind: "ollama", name: "ollama", capabilities: OLLAMA_CAPABILITIES, authMethods: { none: { credential: "none" } } }, mode);
  }
  protected override validConnection(connection: AgentConnection): boolean { return connection.baseUrl === undefined || ollamaUrl(connection.baseUrl) === connection.baseUrl; }
  protected override connectionDefaults() { return { baseUrl: ollamaUrl(undefined, this.applicationMode === "docker") }; }
  protected override async connectionFields(input: Record<string, unknown>, previous: AgentConnection | null) {
    try { const value = input.baseUrl ?? previous?.baseUrl; return value === "" || value === undefined ? {} : { baseUrl: ollamaUrl(value) }; }
    catch (error) { throw new ConnectionError(400, "provider_url_invalid", (error as Error).message); }
  }
  protected override async createAdapter(connection: AgentConnection, _binding: unknown, docker: boolean): Promise<HarnessAdapter> {
    return new OllamaHarnessAdapter({ url: ollamaUrl(connection.baseUrl, docker), directory: path.join(this.dataDir, "provider-sessions", connection.id, String(connection.revision), "ollama") });
  }
  eraseNativeContext: NativeContextRemoval = async (target, mode, expected, checkpoint, resume) => {
    const files: string[] = [];
    nativeSegment(target.sessionId);
    if (!target.nativeId && target.unidentifiedAttempt) throw nativeConflict();
    if (target.nativeId) {
      const id = nativeSegment(target.nativeId);
      if (!target.bindings.length) throw nativeConflict();
      for (const binding of target.bindings) {
        if (binding.harnessKind !== "ollama" || !Number.isSafeInteger(binding.connectionRevision) || binding.connectionRevision < 1)
          throw nativeConflict();
        const root = await nativeDirectory(this.dataDir, ["provider-sessions", nativeSegment(binding.connectionId), String(binding.connectionRevision), "ollama"]);
        if (!root) continue;
        const file = path.join(root, id + ".json"), info = await nativeStat(file);
        if (!info) continue;
        if (!info.isFile() || info.nlink !== 1n || info.size > 8n * 1024n * 1024n) throw nativeConflict();
        const state = await new OllamaStore(root, id).load();
        if (state?.conversation !== target.sessionId) throw nativeConflict();
        files.push(file);
      }
    }
    return eraseNativeFiles(this.dataDir, files, mode, expected, checkpoint, resume);
  };
  override async prepareAdapter(binding: ConnectionBinding, context: AdapterPreparation): Promise<HarnessAdapter> {
    const adapter = await this.adapter(binding); await this.executionHome(binding);
    return skillAdapter(adapter, { selected: context.skillPath, relativePath: ".agents/skills" });
  }
  protected override async unavailableUsage() { return absentUsage("not_applicable", "local"); }
}

export const ollamaCapabilities: AgentCapabilities = {
  version: 2, eventVersions: ["agent-event.1"],
  capabilities: ["installation-history", "installation-history.live", "session.resume", "configuration.resume-compatible", "skills.catalog", "skills.exclusive-selection", "mcp.core", "mcp.apps", "mcp.policy-update", "workflow.consumer", "workflow.subagents", "workflow.profile-management", "model.change-on-resume", "decisions.questions", "decisions.auto-allow", "connections.usage", "runs.park", "runs.barrier", "runs.reconcile", "runs.retire", "native-tools.none", "decisions.deny-reason", "runs.live-configure"],
  limits: { maxCommandBytes: 1024 * 1024, maxEventBytes: 1024 * 1024, maxSnapshotBytes: 1024 * 1024, maxReplayBytes: 64 * 1024 * 1024, replayRetentionMs: 7 * 24 * 60 * 60 * 1000, maxControls: 10000, maxPageSize: 100, maxDurationMs: 24 * 60 * 60 * 1000 , maxSkillSnapshotBytes: 256 * 1024 },
  configuration: { resumeCompatible: ["instructions", "systemPrompt", "skills", "nativeTools", "predictions"] },
  nativeTools: { default: "provider_default", none: true },
  subagents: { defaultEnabled: false, policy: "unavailable", observation: "unavailable" },
};

export const ollamaSettings: ProviderSettingsDefinition = {
  kind: "ollama", name: "Ollama", authentication: [{ id: "none", label: "No authentication" }],
  baseUrl: { label: "Ollama server URL", placeholder: "http://127.0.0.1:11434", description: "Connect to an existing Ollama server. Leave blank to use the local default. Models stay on that server; Hosty does not download them." },
};
