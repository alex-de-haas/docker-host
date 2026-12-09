"use client";

import { useEffect, useState } from "react";
import { call } from "@/lib/api";
import { Checkbox } from "@/components/ui/checkbox";
import { useActionToast } from "./action-feedback";
import { HostyLoader } from "../../../../../shared/web/hosty-states";

type Entry = { id: string; name: string; providerName?: string; checked: boolean; retained?: boolean };
type Connection = Entry & { bindingRevision?: string };
type Profile = Entry & { revision: number; binding?: { connectionId: string; bindingRevision: string }; connectionName?: string };
type Options = { connections: Connection[]; profiles: Profile[] };

async function load(): Promise<Options> {
  return (await call("/agent-launch-access")).json();
}

export function AgentLaunchAccess() {
  const [options, setOptions] = useState<Options>();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState<{ kind: keyof Options; id: string } | null>(null);
  const busy = saving !== null;
  const toast = useActionToast();

  useEffect(() => {
    let active = true;
    void load().then(value => { if (active) setOptions(value); }, reason => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, []);

  async function toggle(kind: keyof Options, row: Entry, enabled: boolean, bindingRevision?: string, profileRevision?: number) {
    if (busy) return;
    setSaving({ kind, id: row.id });
    setError(undefined);
    try {
      const result = await call("/agent-launch-access", { method: "PUT", body: JSON.stringify({ kind, id: row.id, enabled, bindingRevision, profileRevision }) });
      const updated: Options = await result.json();
      setOptions(updated);
      const saved = updated[kind].find(entry => entry.id === row.id);
      if (saved?.checked) {
        if (enabled) toast(`Launch access granted for ${row.name}.`);
        else toast(`Launch access is still active for ${row.name}.`, "error");
      } else if (saved?.retained) {
        toast(`The grant for ${row.name} is saved but currently inactive.`, "error");
      } else if (enabled) {
        toast(`Launch access is currently off for ${row.name}.`, "error");
      } else {
        toast(`Launch access revoked for ${row.name}.`);
      }
    } catch (reason) {
      const message = `Could not confirm the launch access change for ${row.name}. ${reason instanceof Error ? reason.message : String(reason)}`;
      await load().then(setOptions, () => setError("Launch access could not be reloaded. Reopen this tab to check the current grants."));
      toast(message, "error");
    } finally { setSaving(null); }
  }

  return <div className="space-y-6">
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!options && !error && <p role="status">{"Loading agent launch access\u2026"}</p>}
    {options && <>
      <fieldset className="space-y-3">
        <legend className="font-semibold">Direct connections</legend>
        <p className="text-sm text-muted-foreground">Allow agents to start chats directly on these connections.</p>
        {!options.connections.length && <p className="text-sm text-muted-foreground">No agent connections are available.</p>}
        {options.connections.map(row => <label key={row.id} className="flex items-start gap-3">
          <Checkbox checked={row.checked || row.retained === true} disabled={busy || (!row.retained && !row.bindingRevision)}
            aria-busy={saving?.kind === "connections" && saving.id === row.id}
            onCheckedChange={value => void toggle("connections", row, value === true, row.bindingRevision)} />
          <span>{row.name}{row.providerName ? ` \u00b7 ${row.providerName}` : ""}{row.retained && !row.checked ? " \u00b7 Inactive grant. Uncheck to revoke." : row.bindingRevision ? "" : " \u00b7 Unavailable"}</span>
          {saving?.kind === "connections" && saving.id === row.id && <HostyLoader label="Saving" className="size-4" />}
        </label>)}
      </fieldset>
      <fieldset className="space-y-3">
        <legend className="font-semibold">Saved profiles</legend>
        <p className="text-sm text-muted-foreground">Allow agents to launch the reviewed profile with its fixed connection.</p>
        {!options.profiles.length && <p className="text-sm text-muted-foreground">No saved profiles are available.</p>}
        {options.profiles.map(row => <label key={row.id} className="flex items-start gap-3">
          <Checkbox checked={row.checked || row.retained === true} disabled={busy || (!row.retained && !row.binding)}
            aria-busy={saving?.kind === "profiles" && saving.id === row.id}
            onCheckedChange={value => void toggle("profiles", row, value === true, row.binding?.bindingRevision, row.revision)} />
          <span>{row.name}<span className="block text-sm text-muted-foreground">
            {row.connectionName ? [row.connectionName, row.providerName].filter(Boolean).join(" \u00b7 ") : "Set an explicit, available connection on this profile."}
            {row.retained && !row.checked && " \u00b7 Inactive grant. Uncheck to revoke."}
          </span></span>
          {saving?.kind === "profiles" && saving.id === row.id && <HostyLoader label="Saving" className="size-4" />}
        </label>)}
      </fieldset>
    </>}
  </div>;
}
