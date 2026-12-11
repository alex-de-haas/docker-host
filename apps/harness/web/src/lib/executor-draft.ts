"use client";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { ExecutorChoice } from "../../../shared/executor-choice";

export type ExecutorDraft = { choice: ExecutorChoice; label: string; fresh: boolean; inheritSelection?: boolean; effortNotice?: string };
export const EXECUTOR_DRAFT_PREFIX = "hosty.assistant.executor-draft.";
const changed = "hosty:executor-draft";

export function validExecutorChoice(value: unknown): value is ExecutorChoice {
  const c = value as ExecutorChoice | null;
  return !!c && typeof c.connectionId === "string" && !!c.connectionId && /^[a-f0-9]{64}$/.test(c.expectedBinding)
    && (c.profileId === null || typeof c.profileId === "string" && !!c.profileId && Number.isSafeInteger(c.profileRevision))
    && (c.model === null || typeof c.model === "string") && (c.reasoningEffort === null || typeof c.reasoningEffort === "string")
    && Number.isSafeInteger(c.replySeq) && c.replySeq > 0 && Number.isSafeInteger(c.expectedRevision) && c.expectedRevision >= 0;
}

function decode(raw: string | null): ExecutorDraft | null {
  if (raw === null) return null;
  const item = JSON.parse(raw) as ExecutorDraft;
  if (!validExecutorChoice(item?.choice) || typeof item.label !== "string" || typeof item.fresh !== "boolean"
    || item.inheritSelection !== undefined && typeof item.inheritSelection !== "boolean"
    || item.effortNotice !== undefined && typeof item.effortNotice !== "string") throw new Error("Review or clear the saved agent selection before sending.");
  return item;
}
export function readExecutorDraft(id: string): ExecutorDraft | null {
  return decode(localStorage.getItem(EXECUTOR_DRAFT_PREFIX + id));
}
export function saveExecutorDraft(id: string, value: ExecutorDraft | null) {
  if (value) localStorage.setItem(EXECUTOR_DRAFT_PREFIX + id, JSON.stringify(value));
  else localStorage.removeItem(EXECUTOR_DRAFT_PREFIX + id);
  window.dispatchEvent(new Event(changed));
}
export function useExecutorDraft(id?: string) {
  const [writeFailed, setWriteFailed] = useState<string>();
  const snapshot = useCallback(() => {
    try { return id ? localStorage.getItem(EXECUTOR_DRAFT_PREFIX + id) : null; }
    catch { return "unavailable"; }
  }, [id]);
  const subscribe = useCallback((refresh: () => void) => {
    const storage = (e: StorageEvent) => { if (!e.key || e.key === EXECUTOR_DRAFT_PREFIX + id) refresh(); };
    window.addEventListener("storage", storage); window.addEventListener(changed, refresh);
    return () => { window.removeEventListener("storage", storage); window.removeEventListener(changed, refresh); };
  }, [id]);
  const raw = useSyncExternalStore(subscribe, snapshot, () => null);
  const stored = useMemo(() => {
    try { return { draft: decode(raw) }; }
    catch { return { error: "Could not read the agent selection. Clear it before sending." }; }
  }, [raw]);
  const select = useCallback((value: ExecutorDraft | null) => {
    if (!id) return;
    try { saveExecutorDraft(id, value); setWriteFailed(undefined); }
    catch { setWriteFailed(id); }
  }, [id]);
  return { draft: stored.draft, error: id && writeFailed === id ? "Could not save the agent selection. Allow browser storage before sending." : stored.error, select };
}
