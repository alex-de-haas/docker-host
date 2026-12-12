"use client";

import { useEffect, useRef, useState } from "react";
import { ActionButton } from "./action-feedback";
import { FieldGroup } from "@/components/ui/field";
import { effortFallbackNotice, modelSelectionLabels, ModelEffortFields } from "./agent-setting-fields";
import { reconcileModelSelection } from "../../../shared/model-selection";
import { AssistantApiError, getSessionModels, setSessionModel, type AssistantSession, type ModelCatalog } from "@/lib/assistant-api";
import { rememberManualModel } from "@/lib/browser-agent-preferences";

type ModelProps = {
  catalogRefresh?: number; session: AssistantSession; busy: boolean; onChange(record: AssistantSession): void; onSavingChange(saving: boolean): void;
};
type ModelField = "model" | "effort";

export function useSessionModel({ session, busy, onChange, onSavingChange, catalogRefresh }: ModelProps) {
  const binding = JSON.stringify([session.id, session.connectionId, session.connectionRevision, session.connectionIdentity, catalogRefresh]);
  const [attempt, setAttempt] = useState(0);
  const [catalogResult, setCatalogResult] = useState<{ binding: string; attempt: number; value?: ModelCatalog; error?: Error } | null>(null);
  const currentCatalog = session.connectionId && catalogResult?.binding === binding ? catalogResult : null;
  const catalog = currentCatalog?.value ?? null;
  const loading = !!session.connectionId && currentCatalog?.attempt !== attempt;
  const failure = loading ? undefined : currentCatalog?.error;
  let catalogError = failure?.message ?? "";
  if (failure instanceof AssistantApiError && failure.code === "provider_connection_changed") {
    if (session.taskExecutionId) catalogError = "This task's saved provider connection is unavailable. Select a current connection for a new task attempt.";
    else if (session.providerLocked) catalogError = "This chat's saved provider connection is unavailable. Use Change session context in Agent settings to select a current connection and model.";
  }
  const [error, setError] = useState("");
  const [savingField, setSavingField] = useState<ModelField | null>(null);
  const saving = savingField !== null;
  const [fallback, setFallback] = useState<{ revision: number | undefined; text: string } | null>(null);
  const savingRef = useRef(false);
  useEffect(() => {
    let disposed = false;
    if (session.connectionId) void getSessionModels(session.id).then(value => { if (!disposed) setCatalogResult({ binding, attempt, value }); })
      .catch(cause => { if (!disposed) setCatalogResult({ binding, attempt, error: cause instanceof Error ? cause : new Error("Model choices unavailable.") }); });
    return () => { disposed = true; };
  }, [session.id, session.connectionId, binding, attempt]);
  const selected = session.executionSelection ?? { model: null, reasoningEffort: null };
  const disabled = !!session.taskExecutionId || busy || saving || loading || !session.connectionId || ["running", "awaiting_approval", "awaiting_question"].includes(session.status);
  async function save(next: typeof selected, field: ModelField) {
    if (disabled || savingRef.current || (next.model === selected.model && next.reasoningEffort === selected.reasoningEffort)) return;
    setFallback(null);
    savingRef.current = true; setSavingField(field); onSavingChange(true); setError("");
    try {
      const record = await setSessionModel(session.id, next, session.selectionRevision ?? 0);
      const notice = next.model !== selected.model && effortFallbackNotice(selected.reasoningEffort, next.reasoningEffort);
      if (notice) setFallback({ revision: record.selectionRevision, text: notice });
      rememberManualModel(record); onChange(record);
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save model selection."); }
    finally { savingRef.current = false; setSavingField(null); onSavingChange(false); }
  }
  const { modelLabel, effortLabel } = modelSelectionLabels(catalog, selected);
  const notice = fallback?.revision === session.selectionRevision ? fallback?.text : undefined;
  return { session, catalog, catalogError, error, saving, savingField, selected, disabled, save, modelLabel, effortLabel, notice,
    loading, refresh: () => setAttempt(attempt + 1) };
}

export function SessionModel(props: ModelProps) {
  return <SessionModelFields controller={useSessionModel(props)} />;
}

export function SessionModelFields({ controller }: { controller: ReturnType<typeof useSessionModel> }) {
  const { session, catalog, catalogError, error, saving, savingField, selected, disabled, save, notice, loading, refresh } = controller;
  return <FieldGroup className="gap-4">
    <ModelEffortFields catalog={catalog} selection={selected} disabled={disabled} loading={loading} savingField={savingField}
      modelDescription={session.taskExecutionId ? "Model and effort are fixed for this task." : undefined}
      onModelChange={model => { if (catalog) void save(reconcileModelSelection({ ...selected, model }, catalog), "model"); }}
      onEffortChange={reasoningEffort => void save({ ...selected, reasoningEffort }, "effort")} />
    {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
    {saving && <span role="status" className="sr-only">Saving model…</span>}
    {catalogError && <p role="alert" className="text-xs text-destructive-foreground wrap-anywhere">{catalogError}</p>}
    {session.connectionId && <ActionButton type="button" size="sm" variant="outline" disabled={disabled} busy={loading} busyLabel="Loading models…" onClick={refresh}>
      {catalogError ? "Retry models" : "Refresh models"}
    </ActionButton>}
    {error && <p role="alert" className="text-xs text-destructive-foreground wrap-anywhere">{error}</p>}
  </FieldGroup>;
}
