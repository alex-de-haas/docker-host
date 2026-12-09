"use client";

import { useEffect, useRef, useState } from "react";
import { listSessions } from "./assistant-api";
import { developmentRequest, DevelopmentRequestError } from "./development-api";
import { subscribeWorkspaceEvents } from "./workspace-events";

export type DeleteCommand = { requestId: string; captureSessions?: true; returnTargets?: string[] };
export type DeleteProgress = {
  workspaceId: string; requestId: string; state: "pending" | "removed" | "review-required"; error?: string;
  trees: { id: string; state: string }[]; resources: { id: string; kind: string; state: string }[];
  activity?: { kind: string; reference: string; state: string; detail?: string }[];
  attachedChatDelivery?: "pending" | "accepted" | null;
};

const deletePrefix = "hosty.workspace.delete.";
const prefixes = [deletePrefix, "hosty.workspace.discard."];

export function storedCommand(workspaceId: string): DeleteCommand | null {
  for (const prefix of prefixes) {
    try {
      const value = JSON.parse(localStorage.getItem(prefix + workspaceId) ?? "null");
      if (typeof value?.requestId === "string" && /^[a-f0-9-]{36}$/i.test(value.requestId)) {
        return { requestId: value.requestId, ...(value.captureSessions === true ? { captureSessions: true } : {}),
          ...(Array.isArray(value.returnTargets) && value.returnTargets.every((key: unknown) => typeof key === "string" && /^[a-f0-9]{64}$/.test(key)) ? { returnTargets: value.returnTargets } : {}) };
      }
    } catch { /* A corrupt or unavailable browser receipt does not override Core. */ }
  }
  return null;
}

function storeDeleteCommand(workspaceId: string, command: DeleteCommand) {
  try { localStorage.setItem(deletePrefix + workspaceId, JSON.stringify(command)); }
  catch { /* The in-memory command can still be retried in this page. */ }
}

export function clearDeleteCommand(workspaceId: string) {
  try { for (const prefix of prefixes) localStorage.removeItem(prefix + workspaceId); }
  catch { /* Core preserves the deletion receipt independently. */ }
}

type Failure = { label: string; error: string; retry: DeleteCommand; sessionIds: readonly string[] };
type ChatDeliveryResult = { progress: DeleteProgress; removed: string[] };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const requestRefused = (error: unknown) => error instanceof DevelopmentRequestError && error.status &&
  error.status < 500 && ![408, 429].includes(error.status);

async function reconcileChatDelivery(statusPath: string, progress: DeleteProgress, candidates: readonly string[], signal: AbortSignal):
  Promise<ChatDeliveryResult> {
  const check = async (checkSignal: AbortSignal) => {
    checkSignal.throwIfAborted();
    if (progress.attachedChatDelivery === "pending") {
      const observed = await developmentRequest<DeleteProgress>(
        statusPath, undefined, AbortSignal.any([checkSignal, AbortSignal.timeout(8_000)]),
      );
      checkSignal.throwIfAborted();
      progress = observed;
    }
    if (progress.attachedChatDelivery === "pending" && progress.state !== "review-required") return;
    // A fresh list after delivery also restores chats detached before Core captured its selection.
    const visible = progress.attachedChatDelivery === "accepted" && progress.state !== "review-required"
      ? await listSessions(AbortSignal.any([checkSignal, AbortSignal.timeout(8_000)])) : null;
    checkSignal.throwIfAborted();
    const visibleIds = new Set(visible?.map(row => row.id));
    return { progress, removed: visible ? candidates.filter(id => !visibleIds.has(id)) : [] };
  };
  if (progress.attachedChatDelivery === "accepted") {
    try {
      const result = await check(signal);
      if (result) return result;
    } catch (error) {
      if (signal.aborted || requestRefused(error)) throw error;
      // A transient read failure can recover through the existing stream's retry.
    }
  }
  const waitSignal = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  try {
    return await new Promise<ChatDeliveryResult>((resolve, reject) => {
      waitSignal.throwIfAborted();
      const cleanup = () => { waitSignal.removeEventListener("abort", abort); unsubscribe(); };
      const abort = () => { cleanup(); reject(waitSignal.reason); };
      const unsubscribe = subscribeWorkspaceEvents("/api/development-workspaces/events", async () => {
        try {
          const result = await check(waitSignal);
          if (waitSignal.aborted || !result) return;
          cleanup();
          resolve(result);
        } catch (error) {
          if (waitSignal.aborted) return;
          if (!requestRefused(error)) throw error;
          cleanup();
          reject(error);
        }
      }, () => {});
      waitSignal.addEventListener("abort", abort, { once: true });
    });
  } catch (error) {
    if (!waitSignal.aborted || signal.aborted) throw error;
    // Hidden tabs pause workspace events. Check the original receipt before reporting a timeout.
    const result = await check(signal);
    if (result) return result;
    throw error;
  }
}

export function useWorkspaceDeletion(refresh: () => void) {
  const running = useRef(new Map<string, AbortController>());
  const [pending, setPending] = useState<ReadonlyMap<string, readonly string[]>>(() => new Map());
  const [removedSessionIds, setRemovedSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failures, setFailures] = useState<ReadonlyMap<string, Failure>>(() => new Map());
  useEffect(() => {
    const requests = running.current;
    return () => { for (const request of requests.values()) request.abort(); };
  }, []);

  function run(workspaceId: string, label: string, command: DeleteCommand, sessionIds: readonly string[] = []) {
    if (running.current.has(workspaceId)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const candidates = command.captureSessions ? sessionIds : [];
    running.current.set(workspaceId, controller);
    setPending(current => new Map(current).set(workspaceId, candidates));
    setFailures(current => {
      const next = new Map(current);
      next.delete(workspaceId);
      return next;
    });
    storeDeleteCommand(workspaceId, command);
    void (async () => {
      let retry = command;
      try {
        const path = "/" + workspaceId + "/delete";
        const statusPath = (requestId: string) => path + "/status?requestId=" + encodeURIComponent(requestId);
        let progress: DeleteProgress;
        try {
          progress = await developmentRequest<DeleteProgress>(path, { requestId: command.requestId, ...(command.captureSessions ? { removeAttachedSessions: true } : {}), ...(command.returnTargets ? { returnTargets: command.returnTargets } : {}) });
        } catch (error) {
          if (requestRefused(error)) throw error;
          // A lost response can follow a committed removal. Verify the original receipt.
          const observed = await developmentRequest<DeleteProgress>(
            statusPath(command.requestId), undefined, AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
          ).catch(() => null);
          if (!observed || observed.state === "review-required") throw error;
          progress = observed;
        }
        if (progress.requestId !== retry.requestId) {
          // Core may resume an existing deletion admitted for this operator.
          retry = { ...retry, requestId: progress.requestId };
          storeDeleteCommand(workspaceId, retry);
        }
        if (progress.state === "review-required") throw new Error(progress.error || "Workspace deletion needs review.");
        if (candidates.length && progress.attachedChatDelivery) {
          // Keep the sidebar quiet while Core and Harness reconcile their separate inventories.
          const result = await reconcileChatDelivery(statusPath(retry.requestId), progress, candidates, signal);
          progress = result.progress;
          if (progress.state === "review-required") throw new Error(progress.error || "Workspace deletion needs review.");
          const { removed } = result;
          if (!signal.aborted && removed.length) setRemovedSessionIds(current => new Set([...current, ...removed]));
        }
        if (progress.state === "removed") clearDeleteCommand(workspaceId);
      } catch (error) {
        if (!signal.aborted) setFailures(current => new Map(current).set(workspaceId, { label, error: message(error), retry, sessionIds: candidates }));
      } finally {
        running.current.delete(workspaceId);
        if (!signal.aborted) {
          setPending(current => {
            const next = new Map(current);
            next.delete(workspaceId);
            return next;
          });
          refresh();
        }
      }
    })();
  }

  return { run, pending, failures, hiddenSessionIds: new Set([...removedSessionIds, ...[...pending.values()].flat()]) };
}

export type WorkspaceDeletion = ReturnType<typeof useWorkspaceDeletion>;
