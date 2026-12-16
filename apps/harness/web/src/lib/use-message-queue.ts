"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { APP_SESSION_RESTORED } from "@hosty-sdk/app/browser-auth";
import { AssistantApiError, type AssistantEvent, type AssistantSession, type StoredAttachment } from "./assistant-api";
import { readExecutorDraft } from "./executor-draft";
import { readPendingSend } from "./pending-send";
import { commandMessageQueue, getMessageQueue, uploadQueueAttachment, type MessageQueue, type QueueCommand, type QueueCommandInput } from "./message-queue-api";
import { confirmComposerDraft, listOutbox, outboxFiles, outboxScope, OUTBOX_CHANGED, readComposerStorage, recordOutboxAttempt, recoverOutbox, removeOutbox, retireComposerDraft, saveEditedComposerFiles, saveOutbox, stageOutbox, wasComposerAccepted, withOutboxLock, type OutboxEntry, type OutboxFile } from "./message-outbox";

const message = (cause: unknown) => cause instanceof Error && cause.message ? cause.message : "The message queue could not complete this operation.";
const SUBMISSION_TIMEOUT = 60_000;
const EMPTY_COMPOSER_FILES: OutboxFile[] = [];
function submissionDeadline() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUBMISSION_TIMEOUT);
  return { signal: controller.signal, finish: () => clearTimeout(timer) };
}
function checkSubmissionDeadline(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("Message submission timed out.", "AbortError");
}

type ComposerInput = {
  text: string; draftText: string; files: File[]; attachments: StoredAttachment[];
  promptSuggestions?: boolean; withoutAppDetails?: boolean; composerDraftId?: string;
};
type DraftContent = Pick<OutboxEntry, "draftText" | "files" | "attachments">;
function sameDraft(a: DraftContent, b: DraftContent): boolean {
  return a.draftText === b.draftText
    && a.files.length === b.files.length && a.files.every((file, index) => file.id === b.files[index]!.id)
    && a.attachments.length === b.attachments.length && a.attachments.every((file, index) => file.name === b.attachments[index]!.name);
}

function confirmedLegacyEntry(row: OutboxEntry, queue: MessageQueue): boolean {
  // Legacy outbox IDs were generated before submission and are stable through rebases.
  return !row.composer && queue.entries.some(entry => entry.id === row.id);
}
function submissionError(cause: unknown, signal: AbortSignal): Error {
  if (cause instanceof AssistantApiError && cause.status === 401)
    return new Error("Sign in to Hosty before sending this message. Your draft is still here.");
  if (signal.aborted)
    return new Error("Harness did not confirm the message in time. Your draft is still here. Send again to check the original attempt.");
  if (cause instanceof DOMException && cause.name === "QuotaExceededError")
    return new Error("Browser storage is full. Your draft is still here. Free up space and try again.");
  if (cause instanceof DOMException && cause.name === "SecurityError")
    return new Error("Browser storage is blocked. Your draft is still here. Allow storage for Harness and try again.");
  if (cause instanceof TypeError)
    return new Error("Could not reach Harness to confirm the message. Your draft is still here.");
  return cause instanceof Error && cause.message ? cause : new Error("Could not save this message in the queue. Your draft is still here.");
}
// These failures occur after receipt lookup and prove this exact enqueue was not admitted.
const rejectedEnqueue = (cause: unknown) => cause instanceof AssistantApiError && [400, 409, 413].includes(cause.status ?? 0)
  && ["queue_capacity", "queue_text_invalid", "text_required", "queue_attachments_invalid", "queue_attachment_missing", "attachment_too_large", "queue_attachment_capacity"].includes(cause.code ?? "");
type Snapshot = { sessionId: string; queue: MessageQueue };
type Operation = { scope: string; sessionId: string; input: QueueCommandInput };
const operationKey = (scope: string) => `hosty.message-queue.operation.${scope}`;
function readOperation(scope: string): Operation | null {
  const raw = localStorage.getItem(operationKey(scope)); if (!raw) return null;
  const value = JSON.parse(raw) as Operation;
  if (value.scope !== scope || !value.input?.requestId || !Number.isSafeInteger(value.input.expectedRevision) || !value.input.command?.type)
    throw new Error("Queue recovery details are unavailable. Refresh the queue before making another change.");
  return value;
}
function rememberOperation(value: Operation) {
  const key = operationKey(value.scope), raw = JSON.stringify(value);
  localStorage.setItem(key, raw);
  if (localStorage.getItem(key) !== raw) throw new Error("Could not save queue recovery details. The change was not sent.");
}
function forgetOperation(value: Operation) {
  if (readOperation(value.scope)?.input.requestId === value.input.requestId) localStorage.removeItem(operationKey(value.scope));
}

export function useMessageQueue(session: AssistantSession | null, ready: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [outbox, setOutbox] = useState<OutboxEntry[]>([]);
  const [composerFiles, setComposerFiles] = useState<OutboxFile[]>([]);
  const [editedComposerFiles, setEditedComposerFiles] = useState<OutboxFile[]>();
  const localRead = useRef(0);
  const [outboxLoaded, setOutboxLoaded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [operation, setOperation] = useState<Operation | null>(null);
  const current = useRef(session);
  useLayoutEffect(() => { current.current = session; }, [session]);
  const latest = useRef<Snapshot | null>(null);
  const queue = snapshot && snapshot.sessionId === session?.id ? snapshot.queue : null;
  const scope = queue && session ? outboxScope(queue.installationId, queue.ownerId, session.id) : null;
  const activeScope = useRef(scope);
  useLayoutEffect(() => { activeScope.current = scope; }, [scope]);
  const update = useCallback((sessionId: string, next: MessageQueue) => {
    if (current.current?.id !== sessionId || current.current.createdBy && current.current.createdBy !== next.ownerId) return;
    const previous = latest.current;
    if (previous?.sessionId === sessionId && previous.queue.revision > next.revision) return;
    const value = { sessionId, queue: next }; latest.current = value; setSnapshot(value);
  }, []);
  const refresh = useCallback(async () => {
    const id = current.current?.id, owner = current.current?.createdBy; if (!id) return null;
    const active = () => current.current?.id === id && current.current.createdBy === owner;
    try {
      const next = await getMessageQueue(id);
      if (!active()) return null;
      if (current.current?.createdBy && current.current.createdBy !== next.ownerId) throw new AssistantApiError("queue_owner_changed", "Sign in as the conversation owner.", 403);
      update(id, next); return next;
    } catch (cause) {
      if (!active()) return null;
      if (cause instanceof AssistantApiError && [401, 403, 404].includes(cause.status ?? 0)) { latest.current = null; setSnapshot(null); setOutbox([]); setComposerFiles([]); setEditedComposerFiles(undefined); setOutboxLoaded(null); }
      throw cause;
    }
  }, [update]);
  const receive = useCallback((event: AssistantEvent) => {
    if (event.type === "session_message_queue" && event.queue && typeof event.queue === "object" && current.current)
      update(current.current.id, event.queue as MessageQueue);
  }, [update]);
  const context = JSON.stringify([ready, session?.id, session?.createdBy]);
  const [previousContext, setPreviousContext] = useState(context);
  if (previousContext !== context) { setPreviousContext(context); setSnapshot(null); setOutbox([]); setComposerFiles([]); setEditedComposerFiles(undefined); setOutboxLoaded(null); setOperation(null); setError(null); setBusy(false); }
  useLayoutEffect(() => { latest.current = null; }, [context]);
  useEffect(() => {
    const id = current.current?.id;
    if (!ready || !id) return;
    const reload = () => { void refresh().catch(cause => { if (current.current?.id === id) setError(message(cause)); }); };
    reload();
    window.addEventListener(APP_SESSION_RESTORED, reload); window.addEventListener("online", reload);
    return () => { window.removeEventListener(APP_SESSION_RESTORED, reload); window.removeEventListener("online", reload); };
  }, [ready, context, refresh]);

  const loadLocal = useCallback(async (key: string) => {
    if (activeScope.current !== key) return;
    const generation = ++localRead.current;
    const active = () => activeScope.current === key && localRead.current === generation;
    try {
      const { rows, files, editedFiles } = await readComposerStorage(key);
      if (active()) { setOutbox(rows); setComposerFiles(files); setEditedComposerFiles(editedFiles); }
    } catch (cause) {
      if (active()) setError(`Could not read saved local messages: ${message(cause)}`);
    } finally { if (active()) setOutboxLoaded(key); }
  }, []);
  const submit = useCallback(async (row: OutboxEntry, signal: AbortSignal) => {
    const { scope: key, sessionId } = row;
    const observe = async () => {
      const observed = await getMessageQueue(sessionId, signal);
      checkSubmissionDeadline(signal);
      if (outboxScope(observed.installationId, observed.ownerId, sessionId) !== key)
        throw new Error("Sign in as the conversation owner before sending this message.");
      if (activeScope.current === key) update(sessionId, observed);
      return observed;
    };
    try {
      let observed = await observe();
      for (const file of row.files) {
        if (!file.stored) {
          file.stored = await uploadQueueAttachment(sessionId, file.id, file.name, file.bytes, signal);
          await saveOutbox(row);
        }
      }
      // Store the exact request before POST. An unconfirmed reply can only replay that request.
      for (let conflict = 0; ; conflict++) {
        checkSubmissionDeadline(signal);
        row.command ??= { requestId: crypto.randomUUID(), expectedRevision: observed.revision, command: {
          type: "enqueue", entryId: row.id, text: row.text,
          attachments: [...row.attachments, ...row.files.flatMap(file => file.stored ? [file.stored] : [])].map(file => file.name),
          ...(row.promptSuggestions ? { promptSuggestions: true } : {}), ...(row.withoutAppDetails ? { withoutAppDetails: true } : {}),
        } };
        row.recoverable = false;
        await saveOutbox(row);
        checkSubmissionDeadline(signal);
        const transportAttemptId = crypto.randomUUID();
        if (!await recordOutboxAttempt(key, row.id, transportAttemptId))
          throw new Error("This draft changed in another tab. Check the current draft before sending again.");
        try {
          const reply = await commandMessageQueue(sessionId, row.command, signal);
          if (activeScope.current === key) update(sessionId, reply.queue);
          break;
        } catch (cause) {
          if (cause instanceof AssistantApiError && cause.code === "queue_entry_exists") break;
          const revisionConflict = cause instanceof AssistantApiError && cause.code === "queue_revision_conflict";
          if (rejectedEnqueue(cause) || revisionConflict)
            await recordOutboxAttempt(key, row.id, transportAttemptId, true);
          if (!revisionConflict) throw cause;
          row.command = undefined;
          await saveOutbox(row);
          if (conflict >= 2) throw cause;
          observed = await observe();
        }
      }
    } catch (cause) {
      const failure = submissionError(cause, signal);
      row.error = failure.message; row.recoverable = !row.command || rejectedEnqueue(cause);
      await saveOutbox(row);
      throw failure;
    }
  }, [update]);
  useEffect(() => {
    if (!scope) return;
    void Promise.resolve().then(() => loadLocal(scope));
    void Promise.resolve().then(() => readOperation(scope)).then(value => { if (activeScope.current === scope) setOperation(value); })
      .catch(cause => { if (activeScope.current === scope) setError(message(cause)); });
    const changed = (event: Event) => { if ((event as CustomEvent).detail === scope) void loadLocal(scope); };
    window.addEventListener(OUTBOX_CHANGED, changed);
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("hosty.message-queue");
    if (channel) channel.onmessage = event => { if (event.data === scope) { void loadLocal(scope); void refresh().catch(() => {}); } };
    const changedAcrossTabs = () => { channel?.postMessage(scope); };
    window.addEventListener(OUTBOX_CHANGED, changedAcrossTabs);
    return () => { window.removeEventListener(OUTBOX_CHANGED, changed); window.removeEventListener(OUTBOX_CHANGED, changedAcrossTabs); channel?.close(); };
  }, [scope, loadLocal, refresh]);

  useEffect(() => {
    if (!scope || !queue) return;
    const confirmed = outbox.filter(row => row.scope === scope && confirmedLegacyEntry(row, queue));
    if (confirmed.length) void Promise.all(confirmed.map(row => removeOutbox(scope, row.id)))
      .catch(cause => { if (activeScope.current === scope) setError(message(cause)); });
  }, [scope, queue, outbox]);

  const enqueue = useCallback(async (input: ComposerInput) => {
    if (!scope || !session || !queue) throw new Error("Wait for the message queue to connect.");
    const { composerDraftId, files, ...rest } = input;
    const value = { ...rest, files: outboxFiles(files), id: crypto.randomUUID(), scope, sessionId: session.id, composer: true as const };
    const { signal, finish } = submissionDeadline();
    try {
      return await withOutboxLock(scope, async () => {
        if (readExecutorDraft(session.id) || readPendingSend(session.id))
          throw new Error("Review the pending send and agent selection before queueing this message.");
        const rows = await listOutbox(scope);
        if (rows.some(row => !row.composer && !confirmedLegacyEntry(row, queue)))
          throw new Error("Resolve the earlier unsent message before sending this draft.");
        const existing = rows.find(row => row.composer);
        if (composerDraftId && existing?.id !== composerDraftId) {
          if (await wasComposerAccepted(scope, composerDraftId))
            throw new Error("The previous message was added to the queue from another tab. Check your draft before sending again.");
          throw new Error("The draft changed in another tab. Check the conversation before sending again.");
        }
        if (existing && !composerDraftId && !sameDraft(existing, value))
          throw new Error("The draft changed in another tab. Check the conversation before sending again.");
        const changed = !!existing && !sameDraft(existing, value);
        const row = existing && (!changed || existing.accepted || existing.command && !existing.recoverable)
          ? existing : await stageOutbox(value, existing?.id);
        await loadLocal(scope);
        if (!row.accepted) {
          await submit(row, signal);
          row.accepted = true; row.error = undefined;
          // Persist the edited selection with the receipt so a reload cannot restore the original files.
          if (row === existing && changed) row.acceptedDraftFiles = value.files;
        }
        // Keep the receipt marker until the composer has retired its local snapshot.
        const preserveComposerDraft = await confirmComposerDraft(row);
        await loadLocal(scope);
        if (row === existing && changed) throw new Error("The previous message was added to the queue. Send again to submit your edited draft.");
        return { preserveComposerDraft };
      }, signal);
    } catch (cause) { throw submissionError(cause, signal); }
    finally { finish(); }
  }, [scope, session, queue, loadLocal, submit]);

  const saveComposerFileEdits = useCallback(async (id: string, files: OutboxFile[]) => {
    if (!scope) return;
    await saveEditedComposerFiles(scope, id, files);
    await loadLocal(scope);
  }, [scope, loadLocal]);

  const completeComposerDraft = useCallback(async (id: string, retainedFiles?: OutboxFile[]) => {
    if (!scope) return;
    await retireComposerDraft(scope, id, retainedFiles);
    await loadLocal(scope);
  }, [scope, loadLocal]);

  const perform = useCallback(async (command?: QueueCommand) => {
    if (!scope || !session || !queue) throw new Error("Wait for the message queue to connect.");
    const active = () => activeScope.current === scope;
    return withOutboxLock(`command:${scope}`, async () => {
      if (active()) { setBusy(true); setError(null); }
      let pending: Operation | null = null;
      try {
        pending = readOperation(scope);
        if (pending && command) throw new Error("Retry the previous queue change first.");
        if (!pending) {
          if (!command) return null;
          const observed = await getMessageQueue(session.id); if (active()) update(session.id, observed);
          if (outboxScope(observed.installationId, observed.ownerId, session.id) !== scope) throw new Error("Queue owner changed.");
          pending = { scope, sessionId: session.id, input: { requestId: crypto.randomUUID(), expectedRevision: observed.revision, command } };
          rememberOperation(pending); if (active()) setOperation(pending);
        }
        const reply = await commandMessageQueue(session.id, pending.input); if (active()) update(session.id, reply.queue);
        forgetOperation(pending); if (active()) setOperation(null); return reply;
      } catch (cause) {
        if (pending && cause instanceof AssistantApiError && cause.status && cause.status >= 400 && cause.status < 500
          && ![401, 403].includes(cause.status)) {
          forgetOperation(pending); if (active()) { setOperation(null); void refresh().catch(() => {}); }
        }
        if (active()) setError(message(cause)); throw cause;
      } finally { if (active()) setBusy(false); }
    });
  }, [scope, session, queue, refresh, update]);
  const retryLocal = useCallback(async (id: string) => {
    if (!scope || !session) return;
    const { signal, finish } = submissionDeadline();
    let selected = false;
    if (activeScope.current === scope) { setBusy(true); setError(null); }
    try {
      await withOutboxLock(scope, async () => {
        const row = (await listOutbox(scope)).find(row => !row.composer && (!queue || !confirmedLegacyEntry(row, queue)));
        if (!row || row.id !== id) return;
        selected = true;
        try { await submit(row, signal); await removeOutbox(scope, row.id); await loadLocal(scope); }
        catch (cause) { await loadLocal(scope); throw cause; }
      }, signal);
    } catch (cause) {
      const failure = submissionError(cause, signal);
      if (!selected && activeScope.current === scope) setError(failure.message);
      throw failure;
    } finally { finish(); if (activeScope.current === scope) setBusy(false); }
  }, [scope, session, queue, loadLocal, submit]);

  const recoverLocal = useCallback(async (id: string) => {
    if (!scope || !session) return;
    await withOutboxLock(scope, async () => {
      await recoverOutbox(scope, id);
      await loadLocal(scope);
    });
  }, [scope, session, loadLocal]);

  const refreshAll = async () => {
    await refresh();
    const key = activeScope.current;
    if (key) await loadLocal(key);
  };
  const scopedRows = scope ? outbox.filter(row => row.scope === scope) : [];
  return { queue, scope, outbox: scopedRows.filter(row => !row.composer && (!queue || !confirmedLegacyEntry(row, queue))), composerDraft: scopedRows.find(row => row.composer) ?? null,
    composerDraftReady: !!scope && outboxLoaded === scope,
    editedComposerFiles: scope && outboxLoaded === scope ? editedComposerFiles : undefined,
    composerFiles: scope && outboxLoaded === scope ? composerFiles : EMPTY_COMPOSER_FILES, completeComposerDraft, saveComposerFileEdits, error, busy, operation, enqueue, perform,
    retryLocal, recoverLocal, receive, refresh: refreshAll, refreshStatus: refresh };
}
