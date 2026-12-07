"use client";

import { useEffect, useState } from "react";
import { call } from "@/lib/api";
import { Checkbox } from "@/components/ui/checkbox";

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
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void load().then(value => { if (active) setOptions(value); }, reason => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, []);

  async function toggle(kind: keyof Options, id: string, enabled: boolean, bindingRevision?: string, profileRevision?: number) {
    setBusy(true);
    setError(undefined);
    try {
      const result = await call("/agent-launch-access", { method: "PUT", body: JSON.stringify({ kind, id, enabled, bindingRevision, profileRevision }) });
      setOptions(await result.json());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save agent launch access.");
      await load().then(setOptions, () => undefined);
    } finally { setBusy(false); }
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
            onCheckedChange={value => void toggle("connections", row.id, value === true, row.bindingRevision)} />
          <span>{row.name}{row.providerName ? ` \u00b7 ${row.providerName}` : ""}{row.retained && !row.checked ? " \u00b7 Inactive grant. Uncheck to revoke." : row.bindingRevision ? "" : " \u00b7 Unavailable"}</span>
        </label>)}
      </fieldset>
      <fieldset className="space-y-3">
        <legend className="font-semibold">Saved profiles</legend>
        <p className="text-sm text-muted-foreground">Allow agents to launch the reviewed profile with its fixed connection.</p>
        {!options.profiles.length && <p className="text-sm text-muted-foreground">No saved profiles are available.</p>}
        {options.profiles.map(row => <label key={row.id} className="flex items-start gap-3">
          <Checkbox checked={row.checked || row.retained === true} disabled={busy || (!row.retained && !row.binding)}
            onCheckedChange={value => void toggle("profiles", row.id, value === true, row.binding?.bindingRevision, row.revision)} />
          <span>{row.name}<span className="block text-sm text-muted-foreground">
            {row.connectionName ? [row.connectionName, row.providerName].filter(Boolean).join(" \u00b7 ") : "Set an explicit, available connection on this profile."}
            {row.retained && !row.checked && " \u00b7 Inactive grant. Uncheck to revoke."}
          </span></span>
        </label>)}
      </fieldset>
    </>}
  </div>;
}
