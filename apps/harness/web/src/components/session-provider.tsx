"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { HostyLoader } from "../../../../../shared/web/hosty-states";
import { APP_SESSION_RESTORED } from "@hosty-sdk/app/browser-auth";
import { Button } from "@/components/ui/button";
import { FieldDescription } from "@/components/ui/field";
import { AgentSettingField, effortFallbackNotice } from "./agent-setting-fields";
import { listAgentConnections, setSessionProvider, type AssistantSession } from "@/lib/assistant-api";
import type { AgentConnection } from "@/lib/agent-connection";
import { rememberManualProvider } from "@/lib/browser-agent-preferences";

type ProviderProps = {
  session: AssistantSession;
  busy: boolean;
  onChange(record: AssistantSession): void;
  onSavingChange?(saving: boolean): void;
  onFallback?(record: AssistantSession, notice: string | null): void;
  enabled?: boolean;
};

export function useSessionProvider({ session, busy, onChange, onSavingChange, onFallback, enabled = true }: ProviderProps) {
  const [connections, setConnections] = useState<AgentConnection[]>([]);
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const [selected, setSelected] = useState(session.connectionId ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const refreshRef = useRef<() => void>(() => {});
  const savingRef = useRef(false);
  const attemptedDefault = useRef<string | null>(null);
  const locked = (session.providerLocked === true || Boolean(session.agentProfile) || !!session.taskExecutionId) && Boolean(session.connectionId);
  const legacy = session.providerLocked === true && !session.connectionId;
  const callbacks = useRef({ onChange, onSavingChange, onFallback, session });
  useEffect(() => { callbacks.current = { onChange, onSavingChange, onFallback, session }; }, [onChange, onSavingChange, onFallback, session]);

  const save = useCallback(async (id: string, confirmLegacy = false, manual = true) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    callbacks.current.onSavingChange?.(true);
    try {
      const current = callbacks.current.session;
      const record = await setSessionProvider(session.id, id, confirmLegacy, current.selectionRevision ?? 0);
      if (manual) {
        rememberManualProvider(record);
        const previous = current.executionSelection;
        const next = record.executionSelection;
        const notes = [
          previous?.model && next?.model === null ? `Model ${previous.model} is unavailable on this connection. Using the default model.` : null,
          next && effortFallbackNotice(previous?.reasoningEffort, next.reasoningEffort),
        ];
        callbacks.current.onFallback?.(record, notes.filter(Boolean).join(" ") || null);
      }
      setSelected(record.connectionId ?? "");
      callbacks.current.onChange(record);
    } catch (cause) {
      setSelected(session.connectionId ?? "");
      setError(cause instanceof Error ? cause.message : "Could not select provider.");
    } finally {
      savingRef.current = false;
      setSaving(false);
      callbacks.current.onSavingChange?.(false);
    }
  }, [session.id, session.connectionId]);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let revision = 0;
    const refresh = (adoptInitialDefault = false) => {
      const request = ++revision;
      setLoading(true);
      void listAgentConnections().then(result => {
        if (disposed || request !== revision) return;
        setConnections(result.connections);
        setDefaultId(result.defaultId);
        setReadError(null);
        const defaultConnection = result.connections.find(c => c.id === result.defaultId && c.available);
        // Recovery refreshes only read choices; they never select an account on the user's behalf.
        if (adoptInitialDefault && !busy && !session.connectionId && !legacy && defaultConnection && attemptedDefault.current !== defaultConnection.id) {
          attemptedDefault.current = defaultConnection.id;
          void save(defaultConnection.id, false, false);
        }
      }).catch(cause => {
        if (!disposed && request === revision) setReadError(cause instanceof Error ? cause.message : "Could not load providers.");
      }).finally(() => { if (!disposed && request === revision) setLoading(false); });
    };
    const recover = () => refresh();
    refreshRef.current = recover;
    refresh(true);
    window.addEventListener("focus", recover);
    window.addEventListener(APP_SESSION_RESTORED, recover);
    return () => {
      disposed = true;
      refreshRef.current = () => {};
      window.removeEventListener("focus", recover);
      window.removeEventListener(APP_SESSION_RESTORED, recover);
    };
  }, [session.id, session.connectionId, busy, legacy, save, enabled]);

  const current = connections.find(c => c.id === session.connectionId);
  const credentialNotice = session.taskExecutionId ? "This task's saved credentials changed. Select a current connection for a new task attempt."
    : session.providerLocked ? "These credentials changed. Use Change session context in Agent settings to select a current connection."
    : "The credentials selected by this profile have changed.";
  const notice = error || readError || (legacy ? "Legacy conversations cannot be resumed. Complete the documented provider cutover and start a new chat." :
    locked && current && current.revision !== session.connectionRevision ? credentialNotice : null);
  return { session, busy, connections, defaultId, selected, setSelected,
    saving, error, readError, loading, locked, legacy, save, refresh: () => refreshRef.current(), current, notice, credentialNotice };
}

export function SessionProvider(props: ProviderProps) {
  return <SessionProviderField controller={useSessionProvider(props)} />;
}

export function SessionProviderField({ controller }: { controller: ReturnType<typeof useSessionProvider> }) {
  const { session, busy, connections, defaultId, selected,
    saving, error, readError, loading, locked, legacy, save, refresh, current, credentialNotice } = controller;
  return (
    <>
      <AgentSettingField label="Provider" triggerLabel={`Provider: ${connections.find(c => c.id === selected)?.name ?? session.harnessKind ?? "Choose provider"}`}
        readOnlyLabel="Current provider" value={selected}
        displayValue={locked ? current?.name ?? session.harnessKind ?? "Unavailable provider"
          : connections.find(c => c.id === selected)?.name ?? (selected ? session.harnessKind ?? "Unavailable provider" : "Choose provider")}
        disabled={busy || saving || legacy} loading={saving || loading}
        description={locked ? session.taskExecutionId ? "Fixed for this task." : session.providerLocked ? "Selected for the current context." : "Selected by the agent profile." : undefined}
        onChange={locked ? undefined : id => {
          const connection = connections.find(c => c.id === id);
          if (!legacy && connection?.available && (id !== session.connectionId || connection.revision !== session.connectionRevision)) void save(id);
        }}
        options={connections.map(c => ({ value: c.id, disabled: !c.available, label: <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate">{c.name}</span>
            {c.id === defaultId && <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">Default</span>}
          </div>
          <p className="text-xs text-muted-foreground">{c.provider?.name ?? "Agent provider"}{c.available ? "" : " · reconnect required"}</p>
        </div> }))}
        menuStatus={loading ? <p role="status" className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground"><HostyLoader label={null} className="size-4 shrink-0" />Loading providers…</p>
          : !readError && !connections.length ? <p className="px-2 py-1.5 text-xs text-muted-foreground">Install and configure a provider application in Shell Settings.</p> : undefined} />
      {saving && <span role="status" className="sr-only">Saving provider…</span>}
      {locked && current && current.revision !== session.connectionRevision &&
        <p className="text-muted-foreground">{credentialNotice}</p>}
      {legacy && <FieldDescription>Legacy conversations cannot be resumed. Complete the documented provider cutover and start a new chat.</FieldDescription>}
      {readError && <div className="space-y-1"><p role="alert" className="text-destructive-foreground wrap-anywhere">{readError}</p>
        <Button type="button" size="sm" variant="outline" disabled={loading} onClick={refresh}>Retry providers</Button>
      </div>}
      {error && <p role="alert" className="text-destructive-foreground wrap-anywhere">{error}</p>}
    </>
  );
}
