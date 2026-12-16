"use client";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Button } from "./ui/button";
import { AgentSettingField, effortFallbackNotice, ModelEffortFields, modelSelectionLabels } from "./agent-setting-fields";
import { getExecutorOptions, listAgentConnections, type AssistantSession, type ExecutorOptions, type ModelCatalog } from "@/lib/assistant-api";
import { connectionModels, listProfiles, type AgentProfile } from "@/lib/profiles-api";
import type { AgentConnection } from "@/lib/agent-connection";
import { readExecutorDraft, type ExecutorDraft } from "@/lib/executor-draft";
import { sameExecutorRole } from "../../../shared/executor-role";
import { reconcileModelSelection } from "../../../shared/model-selection";

type Props = {
  session: AssistantSession; disabled: boolean; blocked: boolean; historySeq?: number; draft?: ExecutorDraft | null;
  onSelect(draft: ExecutorDraft | null): void; currentFields: ReactNode; currentModel: ReactNode;
  target: ReturnType<typeof useExecutorTarget>;
};
type Catalog = { options: ExecutorOptions; profiles: AgentProfile[]; connections: AgentConnection[]; defaultId: string | null };
type Selection = NonNullable<AssistantSession["executionSelection"]>;
const defaultSelection: Selection = { model: null, reasoningEffort: null };
const hasModelSelection = (selection: Selection) => selection.model !== null || selection.reasoningEffort !== null;

function connectionLabel(connection: AgentConnection): string {
  const provider = connection.provider?.name || connection.provider?.appId;
  return provider && provider !== connection.name ? `${provider} · ${connection.name}` : connection.name;
}

/** Keep target validation active while the settings popover is closed. */
export function useExecutorTarget(sessionId: string, draft: ExecutorDraft | null | undefined, onSelect: ((draft: ExecutorDraft | null) => void) | undefined) {
  const connectionId = draft?.choice.connectionId;
  const binding = connectionId ? JSON.stringify([sessionId, connectionId, draft?.choice.expectedBinding]) : null;
  const [request, setRequest] = useState({ binding, revision: 0 });
  if (request.binding !== binding) setRequest({ binding, revision: request.revision + 1 });
  const revision = request.revision;
  const [result, setResult] = useState<{ binding: string; revision: number; catalog?: ModelCatalog; error?: string }>();
  const matchingResult = binding && result?.binding === binding ? result : null;
  const catalog = matchingResult?.catalog ?? null;
  const loading = !!binding && matchingResult?.revision !== revision;
  const catalogError = loading ? null : matchingResult?.error ?? null;
  // A retained catalog supplies labels while refreshing. Only a fresh result validates a selection.
  const currentCatalog = !loading && !catalogError ? catalog : null;
  const refresh = useCallback(() => {
    if (binding && !loading) setRequest(current => current.revision === revision ? { binding, revision: revision + 1 } : current);
  }, [binding, loading, revision]);
  useEffect(() => {
    if (!connectionId || !binding) return;
    let active = true;
    void connectionModels(connectionId)
      .then(catalog => { if (active) setResult({ binding, revision, catalog }); })
      .catch(cause => {
        if (active) setResult(previous => ({
          binding, revision, catalog: previous?.binding === binding ? previous.catalog : undefined,
          error: cause instanceof Error ? cause.message : "Could not load model choices.",
        }));
      });
    return () => { active = false; };
  }, [connectionId, binding, revision]);
  useEffect(() => {
    if (!binding) return;
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [binding, refresh]);

  useEffect(() => {
    if (!draft?.inheritSelection || !hasModelSelection(draft.choice) || !currentCatalog || !onSelect) return;
    // A draft replaced by another view remains authoritative even before React observes it.
    try {
      if (JSON.stringify(readExecutorDraft(sessionId)) !== JSON.stringify(draft)) return;
    } catch { return; }
    const selection = reconcileModelSelection(draft.choice, currentCatalog);
    const effortNotice = effortFallbackNotice(draft.choice.reasoningEffort, selection.reasoningEffort) ?? undefined;
    onSelect({ ...draft, choice: { ...draft.choice, ...selection }, inheritSelection: undefined, effortNotice });
  }, [currentCatalog, draft, onSelect, sessionId]);

  const selection = draft?.choice ?? defaultSelection;
  const model = currentCatalog?.models.find(candidate => candidate.id === (selection.model ?? currentCatalog.defaultModel));
  const hasSelection = hasModelSelection(selection);
  const selectionError = currentCatalog && hasSelection
    ? !model || model.unavailableReason ? "Select an available model for this connection."
    : selection.reasoningEffort !== null && !model.efforts.some(effort => effort.id === selection.reasoningEffort)
      ? "This model does not support the selected reasoning effort." : null
    : null;
  const error = catalogError ?? selectionError;
  const state = !draft ? "none" : !hasSelection ? "valid" : catalogError ? "invalid"
    : !currentCatalog || draft.inheritSelection ? "loading" : selectionError ? "invalid" : "valid";
  const { modelLabel, effortLabel } = modelSelectionLabels(catalog, selection);
  return { catalog, summary: `${modelLabel} · ${effortLabel}`, state,
    notice: draft?.effortNotice ?? null, error, catalogError, loading, refresh } as const;
}

/** Availability is rechecked on open, observed changes, and focus. */
export function SessionExecutorFields({ session, disabled, blocked, historySeq, draft, onSelect, currentFields, currentModel, target }: Props) {
  const [refresh, setRefresh] = useState(0);
  const key = JSON.stringify([session.id, session.selectionRevision, session.status, session.lastEventSeq, historySeq, blocked, refresh]);
  const [result, setResult] = useState<{ key: string; catalog?: Catalog; error?: string }>();
  const [retained, setRetained] = useState<Catalog>();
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
      if (active) {
        const value = { ...connections, profiles: profiles.profiles, options };
        setRetained(value);
        setResult({ key, catalog: value });
      }
    }
    void read().catch(cause => { if (active) setResult({ key, error: cause instanceof Error ? cause.message : "Could not load agent choices." }); });
    window.addEventListener("focus", reload);
    return () => { active = false; window.removeEventListener("focus", reload); };
  }, [session.id, blocked, key]);

  const replySeq = catalog?.options.replySeq;
  const ready = !blocked && !!replySeq && !catalog?.options.blockedReason;
  const directory = ready ? catalog : retained;
  const options = <>
    {blocked && <p className="text-sm text-muted-foreground">Agent changes are available after the current work settles.</p>}
    {!blocked && !catalog && !error && <p role="status" className="text-sm text-muted-foreground">Loading agent choices…</p>}
    {catalog?.options.blockedReason && <p className="text-sm text-muted-foreground">{catalog.options.blockedReason}</p>}
    {error && <><p role="alert" className="text-sm">{error}</p><Button type="button" variant="outline" onClick={() => setRefresh(n => n + 1)}>Retry agent choices</Button></>}
  </>;
  if (!ready && !draft) return <>{currentFields}{currentModel}{options}</>;

  const selectedProfileId = draft ? draft.choice.profileId : session.agentProfile?.id ?? null;
  const selectedAccount = draft?.choice.connectionId ?? session.connectionId;
  const profiles = directory?.profiles ?? [];
  const connections = directory?.connections ?? [];
  const profile = profiles.find(p => p.id === selectedProfileId);
  const conn = connections.find(c => c.id === selectedAccount);
  const eligible = (c: AgentConnection) => c.available && !!c.bindingRevision;
  const availableAccount = (id: string | null | undefined) =>
    connections.find(c => (c.id === id || c.bindingRevision === id) && eligible(c));
  const updatedAccount = availableAccount(profile?.connectionId ?? selectedAccount);
  function choose(nextProfile: AgentProfile | undefined, targetId: string | null | undefined, usePreset: boolean) {
    if (!ready || !catalog || !replySeq || disabled) return;
    const account = availableAccount(nextProfile?.connectionId ?? targetId);
    if (!account?.bindingRevision) { setChoiceError("Choose an available provider connection for this agent."); return; }
    const sameConnection = session.connectionIdentity ? session.connectionIdentity === account.bindingRevision
      : account.id === session.connectionId && account.revision === session.connectionRevision;
    setChoiceError("");
    if (sameConnection &&
      (nextProfile?.id ?? null) === (session.agentProfile?.id ?? null) && nextProfile?.revision === session.agentProfile?.revision) {
      onSelect(null); return;
    }
    const skills = nextProfile?.skillIds ?? (session.agentProfile ? [] : session.skillIds);
    const fresh = !sameConnection ||
      !sameExecutorRole(session.agentProfile?.instructions, session.skillIds, nextProfile?.instructions, skills);
    const selection = usePreset && nextProfile
      ? { model: nextProfile.model, reasoningEffort: nextProfile.reasoningEffort }
      : draft?.choice ?? session.executionSelection ?? defaultSelection;
    onSelect({ choice: { profileId: nextProfile?.id ?? null, profileRevision: nextProfile?.revision, connectionId: account.id,
      expectedBinding: account.bindingRevision, model: selection.model, reasoningEffort: selection.reasoningEffort,
      replySeq, expectedRevision: catalog.options.selectionRevision }, label: [nextProfile?.name, connectionLabel(account)].filter(Boolean).join(" · "),
      fresh, inheritSelection: (!usePreset || !nextProfile) && hasModelSelection(selection) ? true : undefined });
  }
  const stale = draft && ready && (draft.choice.replySeq !== replySeq || draft.choice.expectedRevision !== catalog?.options.selectionRevision ||
    draft.choice.expectedBinding !== conn?.bindingRevision || !conn?.available || (draft.choice.profileRevision ?? null) !== (profile?.revision ?? null));
  const fallbackAccount = (id?: string | null) => availableAccount(id) ?? availableAccount(directory?.defaultId) ?? connections.find(eligible);
  return <>
    <AgentSettingField label="Agent profile" value={selectedProfileId ?? ""} displayValue={profile?.name
      ?? (selectedProfileId ? session.agentProfile?.id === selectedProfileId ? session.agentProfile.name : "Selected profile" : "No profile")}
      disabled={disabled || !ready}
      options={[{ value: "", label: "No profile" }, ...profiles.map(p => ({
        value: p.id, label: p.name, disabled: !!p.connectionId && !availableAccount(p.connectionId),
      }))]}
      onChange={value => choose(profiles.find(p => p.id === value), fallbackAccount(selectedAccount)?.id, true)} />
    <AgentSettingField label="Provider" value={selectedAccount ?? ""} displayValue={conn ? connectionLabel(conn) : draft && !selectedProfileId
      ? draft.label : ready ? "Unavailable connection" : "Selected connection"}
      disabled={disabled || !ready || !!profile?.connectionId || !!selectedProfileId && !profile}
      description={profile?.connectionId ? "Selected by this profile." : undefined}
      options={connections.map(c => ({ value: c.id, label: connectionLabel(c), disabled: !eligible(c) }))}
      onChange={value => choose(profile, value, false)} />
    {draft ? <ModelEffortFields catalog={target.catalog} selection={draft.choice} disabled={disabled || !ready || !!stale || target.loading || !!target.catalogError || target.state === "loading"}
      loading={target.loading} onModelChange={model => {
        if (!target.catalog) return;
        const selection = reconcileModelSelection({ model, reasoningEffort: draft.choice.reasoningEffort }, target.catalog);
        onSelect({ ...draft, choice: { ...draft.choice, ...selection }, inheritSelection: undefined, effortNotice: effortFallbackNotice(draft.choice.reasoningEffort, selection.reasoningEffort) ?? undefined });
      }}
      onEffortChange={reasoningEffort => onSelect({ ...draft, choice: { ...draft.choice, reasoningEffort }, inheritSelection: undefined, effortNotice: undefined })} /> : currentModel}
    {stale && <div role="status" className="text-sm">The agent selection changed.
      <Button type="button" variant="outline" size="sm" disabled={disabled || !updatedAccount || !!selectedProfileId && !profile}
        onClick={() => choose(profile, updatedAccount?.id, profile?.revision !== draft.choice.profileRevision)}>Use current settings</Button></div>}
    {choiceError && <p role="alert" className="text-sm">{choiceError}</p>}
    {draft && target.loading && <p role="status" className="text-sm text-muted-foreground">
      {target.state === "valid" ? "Loading model choices…" : "Checking model and effort…"}
    </p>}
    {draft && target.error && <p role="alert" className="text-sm">{target.error}</p>}
    {draft && <Button type="button" variant="outline" disabled={disabled || target.loading} onClick={target.refresh}>
      {target.catalogError ? "Retry models" : "Refresh models"}
    </Button>}
    {draft && target.notice && <p role="status" className="text-sm text-muted-foreground">{target.notice}</p>}
    {options}
  </>;
}
