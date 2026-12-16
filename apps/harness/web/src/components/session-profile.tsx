"use client";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { AgentSettingField } from "./agent-setting-fields";
import { listProfiles, selectSessionProfile, type AgentProfile } from "@/lib/profiles-api";
import type { AssistantSession } from "@/lib/assistant-api";
type ProfileProps = {
  session: AssistantSession; busy: boolean; onChange(value: AssistantSession): void; onSavingChange(value: boolean): void; enabled?: boolean;
};
export function useSessionProfile({ session, busy, onChange, onSavingChange, enabled = true }: ProfileProps) {
  const [profiles, setProfiles] = useState<AgentProfile[]>([]), [error, setError] = useState("");
  const [saving, setSaving] = useState(false), [refresh, setRefresh] = useState(0);
  const pending = useRef(false);
  const locked = session.profileLocked === true || session.providerLocked === true || !!session.taskExecutionId;
  useEffect(() => {
    if (locked || !enabled) return;
    let active = true;
    void listProfiles().then(value => { if (active) { setProfiles(value.profiles); setError(""); } })
      .catch(e => { if (active) setError(e instanceof Error ? e.message : "Could not load profiles."); });
    return () => { active = false; };
  }, [session.id, locked, refresh, enabled]);
  async function choose(id: string) {
    if (locked || busy || pending.current || id === (session.agentProfile?.id ?? "__none__")) return;
    pending.current = true; setSaving(true); onSavingChange(true); setError("");
    const selected = profiles.find(p => p.id === id);
    try { onChange(await selectSessionProfile(session.id, id === "__none__" ? null : id, selected?.revision, session.selectionRevision ?? 0)); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not select profile."); }
    finally { pending.current = false; setSaving(false); onSavingChange(false); }
  }
  return { session, busy, profiles, error, saving, locked, choose, refresh: () => setRefresh(n => n + 1) };
}
export function SessionProfile(props: ProfileProps) {
  return <SessionProfileField controller={useSessionProfile(props)} />;
}
export function SessionProfileField({ controller }: { controller: ReturnType<typeof useSessionProfile> }) {
  const { session, busy, profiles, error, saving, locked, choose, refresh } = controller;
  return <>
    <AgentSettingField label="Agent profile" readOnlyLabel="Current agent profile" value={session.agentProfile?.id ?? "__none__"}
      displayValue={session.agentProfile?.name ?? "No profile"} disabled={busy || saving}
      description={locked ? (session.taskExecutionId ? "Fixed for this task." : "Selected for the current context.") : undefined}
      onOpen={refresh} onChange={locked ? undefined : id => void choose(id)}
      options={[{ value: "__none__", label: "No profile" }, ...profiles.map(profile => ({
        value: profile.id,
        label: <span>{profile.name}{profile.description && <span className="block max-w-64 text-xs text-muted-foreground">{profile.description}</span>}</span>,
      }))]} />
    {saving && <span role="status" className="sr-only">Saving profile…</span>}
    {error && <div className="max-w-72"><p role="alert" className="text-destructive-foreground">{error}</p><Button type="button" size="sm" variant="outline" disabled={saving} onClick={refresh}>Refresh profiles</Button></div>}
  </>;
}
