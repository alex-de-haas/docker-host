"use client";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "./ui/button";
import { Field, FieldTitle } from "./ui/field";
import { getExecutorOptions, listAgentConnections, type AssistantSession, type ExecutorOptions, type ModelCatalog } from "@/lib/assistant-api";
import { connectionModels, listProfiles, type AgentProfile } from "@/lib/profiles-api";
import type { AgentConnection } from "@/lib/agent-connection";
import type { ExecutorDraft } from "@/lib/executor-draft";
import { sameExecutorRole } from "../../../shared/executor-role";

type Props = {
  session: AssistantSession; disabled: boolean; blocked: boolean; historySeq?: number; draft?: ExecutorDraft | null;
  onSelect(draft: ExecutorDraft | null): void; currentFields: ReactNode; currentModel: ReactNode;
};
type Catalog = { options: ExecutorOptions; profiles: AgentProfile[]; connections: AgentConnection[]; defaultId: string | null };
const style = "h-9 w-full min-w-0 rounded-md border bg-background px-2 text-sm disabled:opacity-50";

function connectionLabel(connection: AgentConnection): string {
  const provider = connection.provider?.name || connection.provider?.appId;
  return provider && provider !== connection.name ? `${provider} · ${connection.name}` : connection.name;
}

/** Mounted in the open settings popover. Availability is rechecked on open, observed changes, and focus. */
export function SessionExecutorFields({ session, disabled, blocked, historySeq, draft, onSelect, currentFields, currentModel }: Props) {
  const [refresh, setRefresh] = useState(0);
  const key = JSON.stringify([session.id, session.selectionRevision, session.status, session.lastEventSeq, historySeq, blocked, refresh]);
  const [result, setResult] = useState<{ key: string; catalog?: Catalog; error?: string }>();
  const [choiceError, setChoiceError] = useState("");
  const catalog = result?.key === key ? result.catalog : undefined;
  const error = result?.key === key ? result.error : undefined;
  useEffect(() => {
    let active = true;
    if (blocked) return;
    const reload = () => setRefresh(n => n + 1);
    async function read() {
      const options = await getExecutorOptions(session.id);
      if (!active) return;
      if (options.blockedReason || !options.replySeq) {
        setResult({ key, catalog: { options, profiles: [], connections: [], defaultId: null } });
        return;
      }
      const [profiles, connections] = await Promise.all([listProfiles(), listAgentConnections()]);
      if (active) setResult({ key, catalog: { ...connections, profiles: profiles.profiles, options } });
    }
    void read().catch(cause => { if (active) setResult({ key, error: cause instanceof Error ? cause.message : "Could not load agent choices." }); });
    window.addEventListener("focus", reload);
    return () => { active = false; window.removeEventListener("focus", reload); };
  }, [session.id, blocked, key]);

  const replySeq = catalog?.options.replySeq;
  if (blocked || !catalog || !replySeq || catalog.options.blockedReason) return <>
    {currentFields}{!draft && currentModel}
    {catalog?.options.blockedReason && <p className="text-sm text-muted-foreground">{catalog.options.blockedReason}</p>}
    {error && <><p role="alert" className="text-sm">{error}</p><Button type="button" variant="outline" onClick={() => setRefresh(n => n + 1)}>Retry agent choices</Button></>}
  </>;
  const selectedProfileId = draft ? draft.choice.profileId : session.agentProfile?.id ?? null;
  const selectedAccount = draft?.choice.connectionId ?? session.connectionId;
  const profile = catalog.profiles.find(p => p.id === selectedProfileId);
  const conn = catalog.connections.find(c => c.id === selectedAccount);
  const eligible = (c: AgentConnection) => c.available && !!c.bindingRevision;
  const availableAccount = (id: string | null | undefined) =>
    catalog.connections.find(c => (c.id === id || c.bindingRevision === id) && eligible(c));
  const updatedAccount = availableAccount(profile?.connectionId ?? selectedAccount);
  function choose(nextProfile: AgentProfile | undefined, targetId: string | null | undefined) {
    if (!catalog || !replySeq) return;
    const account = availableAccount(nextProfile?.connectionId ?? targetId);
    if (!account?.bindingRevision) { setChoiceError("Choose an available provider connection for this agent."); return; }
    const sameConnection = session.connectionIdentity ? session.connectionIdentity === account.bindingRevision
      : account.id === session.connectionId && account.revision === session.connectionRevision;
    if (sameConnection &&
      (nextProfile?.id ?? null) === (session.agentProfile?.id ?? null) && nextProfile?.revision === session.agentProfile?.revision) {
      onSelect(null); return;
    }
    setChoiceError("");
    const skills = nextProfile?.skillIds ?? (session.agentProfile ? [] : session.skillIds);
    const fresh = !sameConnection ||
      !sameExecutorRole(session.agentProfile?.instructions, session.skillIds, nextProfile?.instructions, skills);
    onSelect({ choice: { profileId: nextProfile?.id ?? null, profileRevision: nextProfile?.revision, connectionId: account.id,
      expectedBinding: account.bindingRevision, model: nextProfile?.model ?? null, reasoningEffort: nextProfile?.reasoningEffort ?? null,
      replySeq, expectedRevision: catalog.options.selectionRevision }, label: [nextProfile?.name, connectionLabel(account)].filter(Boolean).join(" · "), fresh });
  }
  const stale = draft && (draft.choice.replySeq !== replySeq || draft.choice.expectedRevision !== catalog.options.selectionRevision ||
    draft.choice.expectedBinding !== conn?.bindingRevision || (draft.choice.profileRevision ?? null) !== (profile?.revision ?? null));
  const fallbackAccount = (id?: string | null) => availableAccount(id) ?? availableAccount(catalog.defaultId) ?? catalog.connections.find(eligible);
  return <>
    <Field><FieldTitle><label htmlFor="next-executor-profile">Agent profile</label></FieldTitle>
      <select className={style} id="next-executor-profile" value={selectedProfileId ?? ""} disabled={disabled}
        onChange={event => {
          const next = catalog.profiles.find(p => p.id === event.target.value);
          choose(next, fallbackAccount(selectedAccount)?.id);
        }}>
        <option value="">No profile</option>
        {selectedProfileId && !profile && <option value={selectedProfileId} disabled>{session.agentProfile?.name ?? "Unavailable profile"}</option>}
        {catalog.profiles.map(p => <option key={p.id} value={p.id} disabled={!!p.connectionId && !availableAccount(p.connectionId)}>{p.name}</option>)}
      </select>
    </Field>
    <Field><FieldTitle><label htmlFor="next-executor-provider">Provider</label></FieldTitle>
      <select className={style} id="next-executor-provider" value={selectedAccount ?? ""} disabled={disabled || !!profile?.connectionId}
        onChange={event => choose(profile, event.target.value)}>
        {!conn && <option value={selectedAccount ?? ""} disabled>Unavailable connection</option>}
        {catalog.connections.map(c => <option value={c.id} key={c.id} disabled={!eligible(c)}>{connectionLabel(c)}</option>)}
      </select>
    </Field>
    {stale && <div role="status" className="text-sm">The agent selection changed.
      <Button type="button" variant="outline" size="sm" disabled={disabled || !updatedAccount || !!selectedProfileId && !profile}
        onClick={() => choose(profile, updatedAccount?.id)}>Use current settings</Button></div>}
    {choiceError && <p role="alert" className="text-sm">{choiceError}</p>}
    {draft ? <ExecutorModel key={draft.choice.expectedBinding} draft={draft} disabled={disabled || !!stale} onSelect={onSelect} /> : currentModel}
  </>;
}

function ExecutorModel({ draft, disabled, onSelect }: { draft: ExecutorDraft; disabled: boolean; onSelect(value: ExecutorDraft): void }) {
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void connectionModels(draft.choice.connectionId).then(value => { if (active) setCatalog(value); })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : "Could not load model choices."); });
    return () => { active = false; };
  }, [draft.choice.connectionId]);
  const { model, reasoningEffort } = draft.choice;
  const current = catalog?.models.find(m => m.id === (model ?? catalog.defaultModel));
  return <>
    <Field><FieldTitle><label htmlFor="next-executor-model">Model</label></FieldTitle>
      <select className={style} id="next-executor-model" value={model ?? ""} disabled={disabled || !catalog}
        onChange={e => onSelect({ ...draft, choice: { ...draft.choice, model: e.target.value || null, reasoningEffort: null } })}>
        <option value="">Agent default</option>
        {model && !catalog?.models.some(m => m.id === model) && <option value={model} disabled>{model} (unavailable)</option>}
        {catalog?.models.map(m => <option key={m.id} value={m.id} disabled={!!m.unavailableReason}>{m.label}</option>)}
      </select>
    </Field>
    {!!current?.efforts.length && <Field><FieldTitle><label htmlFor="next-executor-effort">Reasoning effort</label></FieldTitle>
      <select className={style} id="next-executor-effort" disabled={disabled} value={reasoningEffort ?? ""}
        onChange={e => onSelect({ ...draft, choice: { ...draft.choice, reasoningEffort: e.target.value || null } })}>
        <option value="">Default effort</option>
        {current.efforts.map(e => <option key={e.id} value={e.id}>{e.label}</option>)}
      </select></Field>}
    {error && <p role="alert" className="text-sm">{error}</p>}
  </>;
}
