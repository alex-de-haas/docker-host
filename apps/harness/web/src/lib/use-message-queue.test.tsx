// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { APP_SESSION_RESTORED } from "@hosty-sdk/app/browser-auth";
import { AssistantApiError, type AssistantSession, type StoredAttachment } from "./assistant-api";
import { useMessageQueue } from "./use-message-queue";
import { commandMessageQueue, getMessageQueue, uploadQueueAttachment, type MessageQueue, type QueueCommandInput, type QueueCommandReply } from "./message-queue-api";
import { confirmComposerDraft, listOutbox, outboxScope, readComposerStorage, saveEditedComposerFiles, saveOutbox, stageOutbox, type OutboxEntry, type OutboxFile } from "./message-outbox";

vi.mock("./message-queue-api", () => ({ commandMessageQueue: vi.fn(), getMessageQueue: vi.fn(), uploadQueueAttachment: vi.fn() }));
vi.mock("./message-outbox", () => ({
  OUTBOX_CHANGED: "hosty:test-outbox-changed", listOutbox: vi.fn(), readComposerStorage: vi.fn(), saveOutbox: vi.fn(), stageOutbox: vi.fn(), removeOutbox: vi.fn(), withOutboxLock: vi.fn(),
  confirmComposerDraft: vi.fn(), recordOutboxAttempt: vi.fn(), recoverOutbox: vi.fn(), retireComposerDraft: vi.fn(), saveEditedComposerFiles: vi.fn(), wasComposerAccepted: vi.fn(),
  outboxScope: (installationId: string, ownerId: string, sessionId: string) => JSON.stringify([location.origin, installationId, ownerId, sessionId]),
  outboxFiles: (() => {
    const ids = new WeakMap<File, string>();
    return (files: File[]) => files.map(file => {
      const id = ids.get(file) ?? crypto.randomUUID();
      ids.set(file, id);
      return { id, name: file.name, type: file.type, bytes: file };
    });
  })(),
}));
import { recordOutboxAttempt, recoverOutbox, removeOutbox, retireComposerDraft, wasComposerAccepted, withOutboxLock } from "./message-outbox";

const owner = "actor-a", installation = "installation-a";
const session = (id = "chat-a", createdBy = owner): AssistantSession => ({ id, createdBy, title: null, status: "idle", createdAt: "" });
const queue = (ownerId = owner, installationId = installation, revision = 0): MessageQueue => ({
  version: 1, revision, ownerId, installationId, entries: [], paused: false, updatedAt: "2026-11-09T12:00:00Z",
});
const draft = (text: string, files: File[] = []) => ({ text, draftText: text, files, attachments: [] as StoredAttachment[] });
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
// The mocked persistence boundary returns independent snapshots, as IndexedDB structured cloning
// does. Bytes remain Blobs; their actual browser persistence is covered by the Chromium tests.
function copyEntry(row: OutboxEntry): OutboxEntry {
  return { ...row, files: row.files.map(file => ({ ...file, ...(file.stored ? { stored: { ...file.stored } } : {}) })),
    attachments: row.attachments.map(file => ({ ...file })), ...(row.command ? { command: structuredClone(row.command) } : {}),
    ...(row.acceptedDraftFiles ? { acceptedDraftFiles: row.acceptedDraftFiles.map(file => ({ ...file })) } : {}) };
}
const key = (scope: string, id: string) => JSON.stringify([scope, id]);
const changed = (scope: string) => window.dispatchEvent(new CustomEvent("hosty:test-outbox-changed", { detail: scope }));
let root: Root, element: HTMLDivElement, hook: ReturnType<typeof useMessageQueue>;
let rows: Map<string, OutboxEntry>, servers: Map<string, MessageQueue>, locks: Map<string, Promise<void>>, sequence: number;
let receipts: Map<string, QueueCommandReply["result"]>;
let storedComposerFiles: Map<string, OutboxFile[]>;
function Probe({ value, ready }: { value: AssistantSession | null; ready: boolean }) {
  const observed = useMessageQueue(value, ready);
  useLayoutEffect(() => { hook = observed; });
  return null;
}
const render = (value: AssistantSession | null = session(), ready = true) => act(async () => { root.render(<Probe value={value} ready={ready} />); });
const drain = () => act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
async function until(assertion: () => void) {
  let last: unknown;
  for (let attempt = 0; attempt < 40; attempt++) {
    await drain();
    try { assertion(); return; } catch (cause) { last = cause; }
  }
  throw last;
}
function seed(row: Partial<OutboxEntry> & Pick<OutboxEntry, "id">): OutboxEntry {
  const value: OutboxEntry = { scope: outboxScope(installation, owner, "chat-a"), sessionId: "chat-a", text: "Saved message", draftText: "Saved message",
    sequence: ++sequence, attachments: [], files: [], ...row };
  rows.set(key(value.scope, value.id), copyEntry(value)); return value;
}
function accepted(sessionId: string, input: QueueCommandInput): QueueCommandReply {
  const state = servers.get(sessionId)!;
  const receiptKey = key(sessionId, input.requestId), prior = receipts.get(receiptKey);
  if (prior) return { queue: structuredClone(state), result: prior };
  if (input.expectedRevision !== state.revision) throw new AssistantApiError("queue_revision_conflict", "Queue changed", 409);
  state.revision++;
  if (input.command.type === "enqueue") state.entries.push({ id: input.command.entryId, text: input.command.text,
    attachments: input.command.attachments.map(name => ({ id: name, name, size: 1 })), createdAt: "", state: "queued" });
  if (input.command.type === "pause") state.paused = true;
  const result = { revision: state.revision };
  receipts.set(receiptKey, result); return { queue: structuredClone(state), result };
}

beforeEach(() => {
  vi.resetAllMocks(); localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("indexedDB", {}); vi.stubGlobal("BroadcastChannel", undefined);
  rows = new Map(); servers = new Map([["chat-a", queue()], ["chat-b", queue("actor-b")]]); locks = new Map(); receipts = new Map(); storedComposerFiles = new Map(); sequence = 0;
  vi.mocked(listOutbox).mockImplementation(async scope => [...rows.values()].filter(row => row.scope === scope).map(copyEntry).sort((a, b) => a.sequence - b.sequence));
  const edited = new Map<string, OutboxFile[]>();
  vi.mocked(readComposerStorage).mockImplementation(async scope => {
    const rows = await listOutbox(scope);
    const composer = rows.find(row => row.composer);
    return { rows, files: storedComposerFiles.get(scope) ?? [], editedFiles: composer && edited.get(key(scope, composer.id)) };
  });
  vi.mocked(stageOutbox).mockImplementation(async (value, replaceId) => {
    if (replaceId) { rows.delete(key(value.scope, replaceId)); edited.delete(key(value.scope, replaceId)); }
    const previous = rows.get(key(value.scope, value.id)); if (previous) return copyEntry(previous);
    const row = copyEntry({ ...value, sequence: ++sequence }); rows.set(key(row.scope, row.id), row); changed(row.scope); return copyEntry(row);
  });
  vi.mocked(saveOutbox).mockImplementation(async row => { if (rows.has(key(row.scope, row.id))) rows.set(key(row.scope, row.id), copyEntry(row)); changed(row.scope); });
  vi.mocked(removeOutbox).mockImplementation(async (scope, id) => { rows.delete(key(scope, id)); changed(scope); });
  vi.mocked(recordOutboxAttempt).mockResolvedValue(true);
  const composerReceipts = new Map<string, boolean>();
  vi.mocked(saveEditedComposerFiles).mockImplementation(async (scope, id, files) => {
    edited.set(key(scope, id), files); changed(scope);
  });
  vi.mocked(confirmComposerDraft).mockImplementation(async row => {
    const identity = key(row.scope, row.id);
    const current = rows.get(identity);
    const preserve = current?.composer ? edited.has(identity) || row.acceptedDraftFiles !== undefined : composerReceipts.get(identity) ?? false;
    if (current?.composer && !current.accepted) rows.set(identity, copyEntry({ ...row, accepted: true }));
    changed(row.scope);
    return preserve;
  });
  vi.mocked(retireComposerDraft).mockImplementation(async (scope, id, retainedFiles) => {
    const identity = key(scope, id);
    const row = rows.get(identity);
    if (!row?.accepted) return;
    const editedFiles = edited.get(identity) ?? row.acceptedDraftFiles;
    const retained = editedFiles ?? retainedFiles;
    if (retained) {
      const consumed = row.files.map(file => file.id);
      const kept = (storedComposerFiles.get(scope) ?? []).filter(file => !consumed.includes(file.id));
      storedComposerFiles.set(scope, [...kept, ...retained]);
    }
    composerReceipts.set(identity, editedFiles !== undefined);
    rows.delete(identity); edited.delete(identity); changed(scope);
  });
  vi.mocked(wasComposerAccepted).mockImplementation(async (scope, id) => composerReceipts.has(key(scope, id)));
  vi.mocked(recoverOutbox).mockImplementation(async (scope, id) => {
    const row = rows.get(key(scope, id));
    if (row && (row.composer || row.command && !row.recoverable)) throw new Error("Server acceptance is not confirmed.");
    rows.delete(key(scope, id)); changed(scope);
  });
  vi.mocked(withOutboxLock).mockImplementation((scope, action) => {
    const result = (locks.get(scope) ?? Promise.resolve()).then(action);
    locks.set(scope, result.then(() => {}, () => {})); return result;
  });
  vi.mocked(getMessageQueue).mockImplementation(async id => structuredClone(servers.get(id)!));
  vi.mocked(commandMessageQueue).mockImplementation(async (id, input) => accepted(id, input));
  vi.mocked(uploadQueueAttachment).mockImplementation(async (_id, uploadId, name, bytes) => ({ name: `q-${uploadId}-${name}`, size: bytes.size }));
  element = document.createElement("div"); document.body.append(element); root = createRoot(element);
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("awaits the uploaded attachment and the queue receipt before resolving Send", async () => {
  const upload = deferred<StoredAttachment>();
  const post = deferred<QueueCommandReply>();
  vi.mocked(uploadQueueAttachment).mockReturnValueOnce(upload.promise);
  vi.mocked(commandMessageQueue).mockReturnValueOnce(post.promise);
  await render(); await drain();
  let completed = false;
  let sending!: Promise<void>;
  await act(async () => { sending = hook.enqueue(draft("First", [new File(["file bytes"], "notes.txt")])).then(() => { completed = true; }); });
  await until(() => expect(uploadQueueAttachment).toHaveBeenCalledOnce());
  expect(hook.composerDraft?.draftText).toBe("First"); expect(hook.outbox).toEqual([]);
  expect(commandMessageQueue).not.toHaveBeenCalled(); expect(completed).toBe(false);
  await act(async () => upload.resolve({ name: "stored-notes.txt", size: 10 }));
  await until(() => expect(commandMessageQueue).toHaveBeenCalledOnce());
  expect(completed).toBe(false);
  const input = vi.mocked(commandMessageQueue).mock.calls[0]![1];
  expect(input.command).toMatchObject({ type: "enqueue", text: "First", attachments: ["stored-notes.txt"] });
  await act(async () => { post.resolve(accepted("chat-a", input)); await sending; });
  expect(completed).toBe(true);
  expect(hook.composerDraft).toMatchObject({ draftText: "First", accepted: true });
  await act(async () => { await hook.completeComposerDraft(hook.composerDraft!.id); });
  expect(rows.size).toBe(0);
});

it("keeps an uncertain draft across reload and auth restoration until Send replays its exact request", async () => {
  vi.mocked(commandMessageQueue).mockImplementationOnce(async (id, input) => { accepted(id, input); throw new Error("Reply lost"); });
  await render(); await drain();
  const input = { ...draft("Keep this snapshot"), promptSuggestions: true, withoutAppDetails: true };
  await act(async () => { await expect(hook.enqueue(input)).rejects.toThrow("Reply lost"); });
  await until(() => expect(hook.composerDraft?.error).toBe("Reply lost"));
  const row = hook.composerDraft!, original = structuredClone(vi.mocked(commandMessageQueue).mock.calls[0]![1]);
  expect(rows.get(key(row.scope, row.id))?.command).toEqual(original);
  expect(original.expectedRevision).toBe(0); expect(servers.get("chat-a")!.revision).toBe(1);

  await act(async () => root.unmount()); root = createRoot(element); await render();
  await until(() => expect(hook.composerDraft?.id).toBe(row.id));
  await act(async () => {
    window.dispatchEvent(new Event(APP_SESSION_RESTORED));
    window.dispatchEvent(new Event("online"));
  });
  await drain(); expect(commandMessageQueue).toHaveBeenCalledOnce();

  await act(async () => { await hook.enqueue({ ...input, composerDraftId: row.id }); });
  expect(vi.mocked(commandMessageQueue).mock.calls[1]![1]).toEqual(original);
  expect(servers.get("chat-a")!.entries).toHaveLength(1);
  expect(hook.composerDraft).toMatchObject({ id: row.id, accepted: true });
});

it("restores a staged draft left before its first POST and waits for an explicit Send", async () => {
  const row = seed({ id: crypto.randomUUID(), composer: true });
  await render(); await until(() => expect(hook.composerDraft?.id).toBe(row.id));
  await act(async () => {
    window.dispatchEvent(new Event(APP_SESSION_RESTORED));
    window.dispatchEvent(new Event("online"));
  });
  await drain(); expect(commandMessageQueue).not.toHaveBeenCalled();
  await act(async () => { await hook.enqueue({ ...draft(row.draftText), composerDraftId: row.id }); });
  expect(commandMessageQueue).toHaveBeenCalledOnce();
});

it("retains a confirmed marker on reload until the composer clears the draft", async () => {
  await render(); await drain();
  await act(async () => { await hook.enqueue(draft("Accepted before reload")); });
  const row = hook.composerDraft!;
  await act(async () => root.unmount()); root = createRoot(element); await render();
  await until(() => expect(hook.composerDraft).toMatchObject({ id: row.id, accepted: true }));
  expect(hook.composerDraft?.acceptedDraftFiles).toBeUndefined();
  expect(commandMessageQueue).toHaveBeenCalledOnce();
  await act(async () => { await hook.completeComposerDraft(row.id); });
  expect(hook.composerDraft).toBeNull();
  await act(async () => {
    await expect(hook.enqueue({ ...draft("Accepted before reload"), composerDraftId: row.id })).rejects.toThrow("added to the queue from another tab");
  });
  expect(commandMessageQueue).toHaveBeenCalledOnce();
});

it("recognizes an older accepted ID after a different draft receipt has retired", async () => {
  await render(); await drain();
  await act(async () => { await hook.enqueue(draft("First acceptance")); });
  const first = hook.composerDraft!;
  await act(async () => { await hook.completeComposerDraft(first.id); await hook.enqueue(draft("Second acceptance")); });
  const second = hook.composerDraft!;
  await act(async () => { await hook.completeComposerDraft(second.id); });
  await act(async () => {
    await expect(hook.enqueue({ ...draft(first.draftText), composerDraftId: first.id })).rejects.toThrow("added to the queue from another tab");
  });
  expect(commandMessageQueue).toHaveBeenCalledTimes(2);
});

it.each([false, true])("preserves shared edited raw selection across a failed send and unchanged retry (added a file: %s)", async added => {
  vi.mocked(commandMessageQueue).mockImplementationOnce(async (id, input) => { accepted(id, input); throw new Error("Reply lost"); });
  await render(); await drain();
  const original = new File(["original bytes"], "original.txt");
  const input = draft("Original draft", [original]);
  await act(async () => { await expect(hook.enqueue(input)).rejects.toThrow("Reply lost"); });
  const row = hook.composerDraft!;
  const newFile = new File(["new raw bytes"], "new.txt");
  const sharedSelection = added ? [{ id: crypto.randomUUID(), name: newFile.name, type: newFile.type, bytes: newFile }] : [];
  await act(async () => { await hook.saveComposerFileEdits(row.id, sharedSelection); });
  expect(saveEditedComposerFiles).toHaveBeenCalledWith(row.scope, row.id, sharedSelection);
  await act(async () => root.unmount()); root = createRoot(element); await render();
  await until(() => expect(hook.editedComposerFiles).toEqual(sharedSelection));
  expect(hook.composerDraft?.command).toEqual(row.command);
  expect(commandMessageQueue).toHaveBeenCalledOnce();
  await act(async () => {
    await expect(hook.enqueue({ ...input, composerDraftId: row.id })).resolves.toEqual({ preserveComposerDraft: true });
    await hook.completeComposerDraft(row.id, []);
  });
  expect(vi.mocked(commandMessageQueue).mock.calls[1]![1]).toEqual(vi.mocked(commandMessageQueue).mock.calls[0]![1]);
  expect(uploadQueueAttachment).toHaveBeenCalledOnce();
  expect(storedComposerFiles.get(row.scope)).toEqual(sharedSelection);
});

it("passes attachments retained by the edited draft into atomic receipt cleanup", async () => {
  const attached = new File(["retained bytes"], "retained.txt");
  await render(); await drain();
  await act(async () => { await hook.enqueue(draft("Accepted with attachment", [attached])); });
  const row = hook.composerDraft!;
  const selected = row.files;
  await act(async () => { await hook.completeComposerDraft(row.id, selected); });
  expect(retireComposerDraft).toHaveBeenCalledWith(row.scope, row.id, selected);
  expect(hook.composerDraft).toBeNull();
  expect(hook.composerFiles).toMatchObject([{ name: attached.name, bytes: attached }]);
  await act(async () => root.unmount()); root = createRoot(element); await render();
  await until(() => expect(hook.composerFiles).toMatchObject([{ name: attached.name, bytes: attached }]));
});

it.each([false, true])("keeps the edited attachment selection with the confirmed original receipt across reload (added a file: %s)", async added => {
  vi.mocked(commandMessageQueue).mockImplementationOnce(async (id, input) => { accepted(id, input); throw new Error("Reply lost"); });
  await render(); await drain();
  const removed = new File(["original bytes"], "original.txt");
  await act(async () => { await expect(hook.enqueue(draft("Before edit", [removed]))).rejects.toThrow("Reply lost"); });
  const row = hook.composerDraft!;
  const replacement = new File(["replacement bytes"], "replacement.txt");
  const edit = draft("After edit", added ? [replacement] : []);
  await act(async () => {
    await expect(hook.enqueue({ ...edit, composerDraftId: row.id })).rejects.toThrow("Send again to submit your edited draft");
  });
  expect(vi.mocked(commandMessageQueue).mock.calls[1]![1]).toEqual(vi.mocked(commandMessageQueue).mock.calls[0]![1]);
  expect(servers.get("chat-a")!.entries.map(entry => entry.text)).toEqual(["Before edit"]);
  expect(uploadQueueAttachment).toHaveBeenCalledOnce();
  const acceptedDraftFiles = added ? [{ name: replacement.name, bytes: replacement }] : [];
  expect(rows.get(key(row.scope, row.id))).toMatchObject({ accepted: true, acceptedDraftFiles });
  await act(async () => root.unmount()); root = createRoot(element); await render();
  await until(() => expect(hook.composerDraft).toMatchObject({ id: row.id, accepted: true, acceptedDraftFiles }));
  expect(commandMessageQueue).toHaveBeenCalledTimes(2);
  await act(async () => { await hook.completeComposerDraft(row.id, hook.composerDraft?.acceptedDraftFiles); await hook.enqueue(edit); });
  expect(servers.get("chat-a")!.entries.map(entry => entry.text)).toEqual(["Before edit", "After edit"]);
});

it.each(["queue_capacity", "queue_text_invalid", "queue_attachments_invalid"])("permits edits to a definitively rejected composer draft (%s)", async code => {
  vi.mocked(commandMessageQueue).mockRejectedValueOnce(new AssistantApiError(code, "Definitive rejection", 413));
  await render(); await drain();
  await act(async () => { await expect(hook.enqueue(draft("Rejected snapshot"))).rejects.toThrow("Definitive rejection"); });
  const row = hook.composerDraft!;
  expect(row.recoverable).toBe(true);
  const attempt = vi.mocked(recordOutboxAttempt).mock.calls[0]![2];
  expect(attempt).not.toBe(row.command!.requestId);
  expect(recordOutboxAttempt).toHaveBeenCalledWith(row.scope, row.id, attempt, true);
  await act(async () => { await hook.enqueue({ ...draft("Edited snapshot"), composerDraftId: row.id }); });
  expect(hook.composerDraft).toMatchObject({ draftText: "Edited snapshot", accepted: true });
  expect(hook.composerDraft?.acceptedDraftFiles).toBeUndefined();
  expect(hook.composerDraft!.id).not.toBe(row.id);
});

it.each([
  new TypeError("Reply lost"), new AssistantApiError("unauthorized", "Sign in", 401),
  new AssistantApiError("queue_request_conflict", "Changed identity", 409), new AssistantApiError("queue_entry_conflict", "Changed entry", 409),
  new AssistantApiError("queue_corrupt", "Needs recovery", 503),
])("retains an uncertain admission and the exact command after %s", async cause => {
  vi.mocked(commandMessageQueue).mockRejectedValueOnce(cause);
  await render(); await drain();
  await act(async () => { await expect(hook.enqueue(draft("Do not duplicate"))).rejects.toThrow(); });
  const row = hook.composerDraft!, request = structuredClone(row.command);
  expect(row.recoverable).toBe(false);
  expect(rows.get(key(row.scope, row.id))?.command).toEqual(request);
  expect(vi.mocked(recordOutboxAttempt).mock.calls.every(call => call[3] !== true)).toBe(true);
});

it("bounds a stalled request and retains its exact command", async () => {
  vi.mocked(commandMessageQueue).mockImplementationOnce(async (_id, _input, signal) =>
    new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true })));
  await render(); await drain();
  vi.useFakeTimers();
  try {
    let sending!: Promise<unknown>;
    await act(async () => { sending = hook.enqueue(draft("Timed out")).catch(cause => cause); });
    expect(commandMessageQueue).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await sending).toMatchObject({ message: expect.stringContaining("did not confirm") });
    });
    expect(hook.composerDraft).toMatchObject({ error: expect.stringContaining("did not confirm"), command: vi.mocked(commandMessageQueue).mock.calls[0]![1] });
  } finally { vi.useRealTimers(); }
});

it("does not POST a row removed before its atomic admission claim", async () => {
  vi.mocked(recordOutboxAttempt).mockResolvedValueOnce(false);
  await render(); await drain();
  await act(async () => { await expect(hook.enqueue(draft("Recovered elsewhere"))).rejects.toThrow("changed in another tab"); });
  expect(commandMessageQueue).not.toHaveBeenCalled();
});

it("loads legacy rows without replay and retries only the explicitly selected head", async () => {
  const head = seed({ id: crypto.randomUUID(), error: "Upload failed" });
  const next = seed({ id: crypto.randomUUID(), text: "Later" });
  await render(); await drain();
  expect(hook.outbox.map(row => row.id)).toEqual([head.id, next.id]);
  expect(commandMessageQueue).not.toHaveBeenCalled();
  await act(async () => { await expect(hook.enqueue(draft("Ordinary draft"))).rejects.toThrow("earlier unsent message"); });
  await act(async () => { await hook.retryLocal(head.id); });
  expect(commandMessageQueue).toHaveBeenCalledOnce();
  expect(hook.outbox.map(row => row.id)).toEqual([next.id]);
  await act(async () => { await hook.recoverLocal(next.id); });
  expect(recoverOutbox).toHaveBeenCalledWith(next.scope, next.id);
  expect(commandMessageQueue).toHaveBeenCalledOnce(); expect(hook.outbox).toEqual([]);
});

it.each([false, true])("retires an old local row already confirmed in the server queue without replay (retained command: %s)", async retainedCommand => {
  const id = crypto.randomUUID();
  const command: QueueCommandInput = { requestId: crypto.randomUUID(), expectedRevision: 0,
    command: { type: "enqueue", entryId: id, text: "Previously accepted", attachments: [] } };
  accepted("chat-a", command);
  const old = seed({ id, text: "Previously accepted", command: retainedCommand ? command : undefined });
  await render(); await until(() => expect(rows.has(key(old.scope, id))).toBe(false));
  expect(hook.outbox).toEqual([]); expect(commandMessageQueue).not.toHaveBeenCalled();
  await act(async () => { await hook.enqueue(draft("Next draft")); });
  expect(commandMessageQueue).toHaveBeenCalledOnce();
});

it("rebases only a definite revision conflict, preserving the entry identity and content", async () => {
  vi.mocked(commandMessageQueue).mockImplementationOnce(async () => {
    servers.get("chat-a")!.revision = 4;
    throw new AssistantApiError("queue_revision_conflict", "Queue changed", 409);
  });
  await render(); await drain(); await act(async () => { await hook.enqueue(draft("Same message")); });
  const [first, next] = vi.mocked(commandMessageQueue).mock.calls.map(([, input]) => input);
  expect(first!.requestId).not.toBe(next!.requestId); expect(first!.expectedRevision).toBe(0); expect(next!.expectedRevision).toBe(4);
  expect(next!.command).toEqual(first!.command); expect(servers.get("chat-a")!.entries).toHaveLength(1);
});

it("confirms queue_entry_exists using the saved entry identity", async () => {
  const saved = seed({ id: crypto.randomUUID(), composer: true });
  vi.mocked(commandMessageQueue).mockRejectedValue(new AssistantApiError("queue_entry_exists", "Already accepted", 409));
  await render(); await drain();
  await act(async () => { await hook.enqueue({ ...draft(saved.text), composerDraftId: saved.id }); });
  expect(commandMessageQueue).toHaveBeenCalledOnce();
  expect(vi.mocked(commandMessageQueue).mock.calls[0]![1].command).toMatchObject({ type: "enqueue", entryId: saved.id, text: saved.text });
  expect(hook.composerDraft).toMatchObject({ id: saved.id, accepted: true });
});

it.each(["actor", "installation"])("does not replay rows or operation journals from another %s namespace", async change => {
  const original = seed({ id: crypto.randomUUID() });
  storedComposerFiles.set(original.scope, [{ id: crypto.randomUUID(), name: "prior.txt", type: "text/plain", bytes: new Blob(["prior owner bytes"]) }]);
  localStorage.setItem(`hosty.message-queue.operation.${original.scope}`, JSON.stringify({ scope: original.scope, sessionId: "chat-a",
    input: { requestId: crypto.randomUUID(), expectedRevision: 0, command: { type: "pause" } } }));
  const newOwner = change === "actor" ? "actor-b" : owner, newInstallation = change === "installation" ? "installation-b" : installation;
  servers.set("chat-a", queue(newOwner, newInstallation));
  await render(session("chat-a", newOwner)); await drain();
  expect(hook.scope).toBe(outboxScope(newInstallation, newOwner, "chat-a")); expect(hook.outbox).toEqual([]); expect(hook.composerFiles).toEqual([]); expect(hook.operation).toBeNull();
  await act(async () => { expect(await hook.perform()).toBeNull(); });
  expect(commandMessageQueue).not.toHaveBeenCalled(); expect(rows.has(key(original.scope, original.id))).toBe(true);
  expect(localStorage.getItem(`hosty.message-queue.operation.${original.scope}`)).not.toBeNull();
});

it("checks the server owner again before uploading or posting a retained row", async () => {
  const saved = seed({ id: crypto.randomUUID(), files: [{ id: crypto.randomUUID(), name: "private.txt", type: "text/plain", bytes: new Blob(["private"]) }] });
  vi.mocked(getMessageQueue).mockResolvedValueOnce(queue()).mockResolvedValue(queue("actor-b"));
  await render(); await until(() => expect(hook.outbox).toHaveLength(1));
  await act(async () => { await expect(hook.retryLocal(saved.id)).rejects.toThrow("conversation owner"); });
  expect(hook.outbox[0]?.error).toContain("conversation owner");
  expect(uploadQueueAttachment).not.toHaveBeenCalled(); expect(commandMessageQueue).not.toHaveBeenCalled();
  expect(rows.has(key(saved.scope, saved.id))).toBe(true);
});

it.each(["success", "forbidden", "missing"])("ignores a stale A refresh %s after B is selected", async outcome => {
  const old = deferred<MessageQueue>(); vi.mocked(getMessageQueue).mockReturnValueOnce(old.promise);
  await render(); expect(hook.queue).toBeNull();
  await render(session("chat-b", "actor-b")); await drain();
  const expectedScope = outboxScope(installation, "actor-b", "chat-b"); expect(hook.scope).toBe(expectedScope);
  await act(async () => {
    if (outcome === "success") old.resolve(queue());
    else old.reject(new AssistantApiError(outcome, "Old request failed", outcome === "forbidden" ? 403 : 404));
  });
  await drain(); expect(hook.scope).toBe(expectedScope); expect(hook.queue?.ownerId).toBe("actor-b"); expect(hook.error).toBeNull();
});

it("preserves visible saved rows and reports IndexedDB read failures", async () => {
  const saved = seed({ id: crypto.randomUUID(), error: "Offline" });
  await render(); await until(() => expect(hook.outbox).toHaveLength(1));
  vi.mocked(listOutbox).mockRejectedValue(new Error("Transaction aborted"));
  await act(async () => { await hook.refresh(); });
  expect(hook.outbox[0]?.id).toBe(saved.id); expect(hook.error).toContain("Could not read saved local messages");
  expect(commandMessageQueue).not.toHaveBeenCalled(); expect(rows.size).toBe(1);
});

it("refuses a queue mutation before POST when its localStorage recovery journal cannot be written", async () => {
  await render(); await drain();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage denied"); });
  await act(async () => { await expect(hook.perform({ type: "pause" })).rejects.toThrow("Storage denied"); });
  expect(commandMessageQueue).not.toHaveBeenCalled(); expect(hook.error).toBe("Storage denied"); expect(hook.busy).toBe(false);
});

it("retains the composer and does not send without a durable retry record", async () => {
  vi.mocked(stageOutbox).mockRejectedValue(new Error("Storage denied"));
  await render(); await drain();
  await act(async () => { await expect(hook.enqueue(draft("Keep my composer"))).rejects.toThrow("Storage denied"); });
  expect(commandMessageQueue).not.toHaveBeenCalled(); expect(hook.composerDraft).toBeNull();
});

it("recovers an uncertain queue command after remount using the exact saved operation", async () => {
  vi.mocked(commandMessageQueue).mockImplementationOnce(async (id, input) => { accepted(id, input); throw new Error("Reply lost"); });
  await render(); await drain();
  await act(async () => { await expect(hook.perform({ type: "pause" })).rejects.toThrow("Reply lost"); });
  const original = structuredClone(vi.mocked(commandMessageQueue).mock.calls[0]![1]);
  expect(hook.operation?.input).toEqual(original);
  await act(async () => root.unmount()); root = createRoot(element); await render(); await until(() => expect(hook.operation?.input).toEqual(original));
  expect(commandMessageQueue).toHaveBeenCalledOnce();
  await act(async () => { await hook.perform(); });
  expect(vi.mocked(commandMessageQueue).mock.calls[1]![1]).toEqual(original); expect(hook.operation).toBeNull(); expect(hook.queue?.paused).toBe(true);
});

it.each(["success", "failure"])("keeps B's pending mutation isolated while A completes with %s", async outcome => {
  const observedA = deferred<MessageQueue>(), postedA = deferred<QueueCommandReply>(), postedB = deferred<QueueCommandReply>();
  await render(); await drain();
  vi.mocked(getMessageQueue).mockImplementationOnce(() => observedA.promise);
  vi.mocked(commandMessageQueue).mockImplementation(id => id === "chat-a" ? postedA.promise : postedB.promise);
  let completionA!: Promise<unknown>, completionB!: Promise<unknown>;
  await act(async () => { completionA = hook.perform({ type: "pause" }).then(value => value, cause => cause); });
  await until(() => expect(hook.busy).toBe(true)); expect(commandMessageQueue).not.toHaveBeenCalled();
  await render(session("chat-b", "actor-b")); await drain(); expect(hook.busy).toBe(false);
  await act(async () => { completionB = hook.perform({ type: "pause" }); });
  await until(() => expect(hook.operation?.sessionId).toBe("chat-b"));
  const operationB = structuredClone(hook.operation!);
  expect(hook.busy).toBe(true); expect(hook.error).toBeNull();
  await act(async () => observedA.resolve(queue()));
  await until(() => expect(vi.mocked(commandMessageQueue).mock.calls.some(([id]) => id === "chat-a")).toBe(true));
  const inputA = vi.mocked(commandMessageQueue).mock.calls.find(([id]) => id === "chat-a")![1];
  const scopeA = outboxScope(installation, owner, "chat-a");
  expect(JSON.parse(localStorage.getItem(`hosty.message-queue.operation.${scopeA}`)!).input).toEqual(inputA);
  expect(hook.operation).toEqual(operationB); expect(hook.busy).toBe(true); expect(hook.error).toBeNull();
  await act(async () => {
    if (outcome === "success") postedA.resolve(accepted("chat-a", inputA));
    else postedA.reject(new Error("A's old request failed"));
    await completionA;
  });
  expect(hook.operation).toEqual(operationB); expect(hook.busy).toBe(true); expect(hook.error).toBeNull();
  expect(hook.queue?.ownerId).toBe("actor-b"); expect(hook.queue?.paused).toBe(false);
  expect(JSON.parse(localStorage.getItem(`hosty.message-queue.operation.${operationB.scope}`)!).input).toEqual(operationB.input);
  if (outcome === "failure") expect(JSON.parse(localStorage.getItem(`hosty.message-queue.operation.${scopeA}`)!).input).toEqual(inputA);
  else expect(localStorage.getItem(`hosty.message-queue.operation.${scopeA}`)).toBeNull();
  await act(async () => { postedB.resolve(accepted("chat-b", operationB.input)); await completionB; });
  expect(hook.operation).toBeNull(); expect(hook.busy).toBe(false); expect(hook.error).toBeNull(); expect(hook.queue?.paused).toBe(true);
});

it("does not expose A's late background storage failure after switching to B", async () => {
  const pending = deferred<OutboxEntry[]>(), scopeA = outboxScope(installation, owner, "chat-a");
  vi.mocked(listOutbox).mockImplementation(scope => scope === scopeA ? pending.promise : Promise.resolve([]));
  await render(); await until(() => expect(hook.scope).toBe(scopeA));
  await render(session("chat-b", "actor-b")); await drain();
  const scopeB = outboxScope(installation, "actor-b", "chat-b"); expect(hook.scope).toBe(scopeB);
  await act(async () => pending.reject(new Error("A storage unavailable")));
  await drain(); expect(hook.scope).toBe(scopeB); expect(hook.error).toBeNull(); expect(hook.operation).toBeNull(); expect(hook.busy).toBe(false);
});
