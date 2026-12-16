"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { FieldGroup } from "@/components/ui/field";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AssistantApiError, changeSessionContext, getSessionContextOptions, type AssistantSession, type ModelCatalog,
  type SessionContextOptions, type SessionContextRequest } from "@/lib/assistant-api";
import { rememberManualModel, rememberManualProvider } from "@/lib/browser-agent-preferences";
import { connectionModels } from "@/lib/profiles-api";
import { reconcileModelSelection } from "../../../shared/model-selection";
import { AgentSettingField, effortFallbackNotice, ModelEffortFields, modelSelectionLabels } from "./agent-setting-fields";

type Props = {
  session: AssistantSession; busy: boolean; onChange(session: AssistantSession): void;
  onSavingChange(saving: boolean): void; onClose(): void; focusTrigger(): void;
};
type Review = { input: SessionContextRequest; connectionName: string; modelName: string; effortName?: string };
type Choice = SessionContextOptions["connections"][number];
const ready = (c: Choice) => c.available !== false && !!c.bindingRevision;

function pendingReview(key: string): Review | null {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null") as Review | null;
    const input = saved?.input;
    if (input && typeof input.requestId === "string" && typeof input.connectionId === "string" &&
      Number.isSafeInteger(input.expectedRevision) && (input.mode === "fresh" || input.mode === "resume")) return saved;
  } catch { /* A user can still review a change if browser storage is unavailable. */ }
  return null;
}

export function SessionContextDialog({ session, busy, onChange, onSavingChange, onClose, focusTrigger }: Props) {
  const storageKey = "hosty.session-context.v1." + JSON.stringify([session.createdBy ?? "", session.id]);
  const [pending, setPending] = useState(() => pendingReview(storageKey));
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const shown = pending ?? review;
  const locked = busy || !!session.taskExecutionId;

  async function confirm(change: Review) {
    if (locked || inFlight.current) return;
    inFlight.current = true;
    setError("");
    try {
      const existing = pendingReview(storageKey);
      if (existing && existing.input.requestId !== change.input.requestId) {
        setPending(existing);
        inFlight.current = false;
        return;
      }
      localStorage.setItem(storageKey, JSON.stringify(change));
    } catch {
      setError("Allow browser storage so this change can be retried if the response is lost.");
      inFlight.current = false;
      return;
    }
    setPending(change); setSaving(true); onSavingChange(true);
    try {
      const record = await changeSessionContext(session.id, change.input);
      try { localStorage.removeItem(storageKey); } catch { /* A later replay still returns this confirmed receipt. */ }
      rememberManualProvider(record); rememberManualModel(record);
      onChange(record); onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not confirm the context change.");
      if (cause instanceof AssistantApiError && [400, 403, 404, 409, 422].includes(cause.status ?? 0)) {
        try { localStorage.removeItem(storageKey); } catch { /* The server still rejects this stale request on replay. */ }
        setPending(null); setReview(null);
      }
    } finally { inFlight.current = false; setSaving(false); onSavingChange(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !inFlight.current) onClose(); }}>
    <DialogContent showCloseButton={!saving} onCloseAutoFocus={event => { event.preventDefault(); focusTrigger(); }}>
      <DialogHeader>
        <DialogTitle>{shown ? shown.input.mode === "resume" ? "Resume the verified context?" : "Start a new context?" : "Change session context"}</DialogTitle>
        <DialogDescription>{shown
          ? [shown.connectionName, shown.modelName, shown.effortName ?? shown.input.reasoningEffort ?? "Default effort"].join(" · ")
          : "Choose a provider connection and review the context your next message will use."}</DialogDescription>
      </DialogHeader>
      {shown ? <>
        <DialogBody>
          <p className="text-sm">{shown.input.mode === "resume" ? "The provider verified this chat’s previous context. Your next message will continue it."
            : "Your earlier messages stay visible in this chat. The model will receive your next message and the files you attach to it. It will have no prior conversation history."}</p>
          {pending && !saving && <p className="text-sm text-muted-foreground">Retry to check the outcome of your confirmed change.</p>}
          {error && <p role="alert" className="text-sm text-destructive-foreground">{error}</p>}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{pending ? "Close" : "Cancel"}</Button>
          <Button type="button" disabled={locked || saving} onClick={() => void confirm(shown)}>
            {saving ? "Saving…" : pending ? "Retry confirmed change" : shown.input.mode === "resume" ? "Resume context" : "Start new context"}
          </Button>
        </DialogFooter>
      </> : <ContextChoices session={session} disabled={locked} error={error} onClose={onClose}
        onReview={value => { setError(""); setReview(value); }} />}
    </DialogContent>
  </Dialog>;
}

function ContextChoices({ session, disabled, error, onReview, onClose }: Pick<Props, "session" | "onClose"> &
  { disabled: boolean; error: string; onReview(value: Review): void }) {
  const [options, setOptions] = useState<SessionContextOptions | null>(null);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState("");
  const [draft, setDraft] = useState(() => session.executionSelection ?? { model: null, reasoningEffort: null });
  const [clearedEffort, setClearedEffort] = useState<string | null>(null);
  const [modelAttempt, setModelAttempt] = useState(0);
  const [modelResult, setModelResult] = useState<{ key: string; catalog?: ModelCatalog; error?: string }>();
  useEffect(() => {
    let active = true;
    void getSessionContextOptions(session.id).then(next => {
      if (!active) return;
      setOptions(next);
      setSelected(current => {
        const id = current || next.currentConnectionId;
        return next.connections.find(c => c.id === id && ready(c))?.id ?? "";
      });
    }).catch(cause => { if (active) setLoadError(cause instanceof Error ? cause.message : "Could not load connections."); });
    return () => { active = false; };
  }, [session.id, attempt]);

  const candidate = options?.connections.find(c => c.id === selected && ready(c));
  const candidateId = candidate?.id;
  const modelKey = JSON.stringify([candidateId, candidate?.bindingRevision, attempt, modelAttempt]);
  const catalog = candidate && modelResult?.key === modelKey ? modelResult.catalog ?? null : null;
  const modelError = candidate && modelResult?.key === modelKey ? modelResult.error : undefined;
  useEffect(() => {
    if (!candidateId) return;
    let active = true;
    void connectionModels(candidateId).then(catalog => {
      if (active) setModelResult({ key: modelKey, catalog });
    }).catch(cause => {
      if (active) setModelResult({ key: modelKey, error: cause instanceof Error ? cause.message : "Could not load models." });
    });
    return () => { active = false; };
  }, [candidateId, modelKey]);

  const modelId = draft.model ?? catalog?.defaultModel ?? null;
  const model = catalog?.models.find(m => m.id === modelId && !m.unavailableReason);
  const selection = { model: modelId, reasoningEffort: draft.reasoningEffort };
  const reviewedSelection = model && catalog ? reconcileModelSelection(selection, catalog) : selection;
  const effort = reviewedSelection.reasoningEffort;
  const effortNotice = model && effortFallbackNotice(clearedEffort ?? draft.reasoningEffort, effort);
  const reviewDisabled = disabled || !!options?.blockedReason || !model;

  function chooseConnection(id: string) {
    if (id === selected) return;
    setSelected(id);
    setClearedEffort(null);
    setModelAttempt(n => n + 1);
  }

  function chooseModel(id: string | null) {
    if (!catalog) return;
    // The effort shown for the current model may be a temporary fallback.
    const previousEffort = draft.reasoningEffort;
    const next = reconcileModelSelection({ model: id, reasoningEffort: previousEffort }, catalog);
    const previousLabel = model?.efforts.find(level => level.id === previousEffort)?.label ?? previousEffort;
    setClearedEffort(previousEffort !== next.reasoningEffort ? previousLabel : null);
    setDraft(next);
  }

  function chooseEffort(reasoningEffort: string | null) {
    setClearedEffort(null);
    setDraft({ ...draft, reasoningEffort });
  }

  function review(mode: SessionContextRequest["mode"]) {
    if (reviewDisabled || !model || !candidate?.bindingRevision || !options) return;
    const { effortLabel } = modelSelectionLabels(catalog, reviewedSelection);
    onReview({
      input: { mode, requestId: crypto.randomUUID(), expectedRevision: options.selectionRevision, connectionId: candidate.id,
        expectedBinding: candidate.bindingRevision, model: model.id, reasoningEffort: effort },
      connectionName: candidate.name, modelName: model.label, effortName: effortLabel,
    });
  }

  return <>
    <DialogBody>
      {error && <p role="alert" className="text-sm text-destructive-foreground">{error}</p>}
      <FieldGroup className="gap-4">
        {(session.profileLocked !== undefined || session.agentProfile) && <AgentSettingField label="Agent profile"
          value={session.agentProfile?.id ?? ""} displayValue={session.agentProfile?.name ?? "No profile"}
          description="Retained for this chat." />}
        <AgentSettingField label="Provider" value={selected} displayValue={candidate?.name ?? "Choose a connection"}
          options={options?.connections.map(connection => ({
            value: connection.id, label: connection.reason ? connection.name + " — " + connection.reason : connection.name,
            disabled: !ready(connection),
          }))} onChange={chooseConnection} disabled={!options || !options.connections.some(ready)} loading={!options && !loadError} />
        <ModelEffortFields catalog={catalog} selection={reviewedSelection} disabled={!catalog} loading={!!candidate && !catalog && !modelError}
          requireModel onModelChange={chooseModel} onEffortChange={chooseEffort} />
      </FieldGroup>
      {effortNotice && <p role="status" className="text-sm">{effortNotice}</p>}
      {candidate?.reason && <p role="status" className="text-sm">{candidate.reason}</p>}
      {options?.blockedReason && <p role="status" className="text-sm">{options.blockedReason}</p>}
      {loadError ? <p role="alert" className="text-sm text-destructive-foreground">{loadError}</p> :
        !options ? <p role="status" className="text-sm">Loading connections…</p> :
        !options.connections.some(ready) && <p className="text-sm">Configure an account for this provider in Shell Settings, then refresh connections.</p>}
      {(loadError || options) && <Button type="button" size="sm" variant="outline" className="self-start" onClick={() => {
        setOptions(null); setLoadError(""); setAttempt(n => n + 1);
      }}>Refresh connections</Button>}
      {modelError ? <>
        <p role="alert" className="text-sm text-destructive-foreground">{modelError}</p>
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setModelAttempt(n => n + 1)}>Retry models</Button>
      </> : candidate && !catalog && <p role="status" className="text-sm">Loading models…</p>}
      {catalog && !catalog.models.some(m => !m.unavailableReason) && <p className="text-sm">This connection has no available models.</p>}
    </DialogBody>
    <DialogFooter>
      <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
      {candidate && <Button type="button" variant={candidate.canResume ? "outline" : "default"} disabled={reviewDisabled} onClick={() => review("fresh")}>Review fresh start</Button>}
      {candidate?.canResume && <Button type="button" disabled={reviewDisabled} onClick={() => review("resume")}>Review verified resume</Button>}
    </DialogFooter>
  </>;
}
