import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AgentApiError, type AgentHistoryObservation, type AgentHistorySessionState } from "@hosty-sdk/app/agent";
import { CoreAgentBackend } from "./core.js";
import { ChatDelivery, type ChatDeliveryHost, type HistoryReceipt } from "./chat-delivery.js";
import { followLiveHistory } from "./live-history.js";

const folders: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }); });
const provider = { appId: "other.provider", installationId: "test-installation", key: "agent" };
const epoch = "session-history-1";
const chats = [
  { sessionId: "primary", userId: "alice" },
  { sessionId: "secondary", userId: "alice" },
  { sessionId: "separate", userId: "bob" },
];
const primary = chats[0]!;

function event(chat: typeof chats[number], n: number, type: string, data: Record<string, unknown>): AgentHistoryObservation {
  const { sessionId, userId } = chat, runId = "run-" + sessionId;
  return { sessionId, userId, principalId: userId, epoch, sessionPosition: n, cursor: sessionId + "-" + n,
    runId, generation: "run-1", item: { kind: "event", cursor: "run-cursor-" + n, event: {
      schemaVersion: "agent-event.1", runId, generation: "run-1", revision: "1", sequence: String(n),
      occurredAt: new Date(0).toISOString(), source: { agentId: "root" }, type: type as never, data,
    } } };
}
const record = (chat: typeof chats[number], n: number) => event(chat, n, "message.completed", { messageId: "m-" + n, text: "Message " + n });
function state(chat: typeof chats[number], head: number): AgentHistorySessionState {
  return { ...chat, principalId: chat.userId, epoch, head, snapshot: {
    ref: { provider, id: "run-" + chat.sessionId }, sessionId: chat.sessionId,
    generation: "run-1", revision: "1", state: "running", phase: "executing",
    stopConfirmed: false, freshness: "current", observedAt: new Date(0).toISOString(),
    configurationRevision: "1", lastSequence: String(head), cursor: "run-cursor-" + head,
    pending: [], effects: { certainty: "known", unresolvedCallIds: [] },
  } };
}
function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

/** An in-memory chat destination that records what would be written and shown. */
function host(resume: Record<string, number> = {}) {
  const written = new Map<string, HistoryReceipt[]>(), shown: Array<{ id: string; offset: number; text: string }> = [], notices: Array<[string, number, number]> = [];
  const value: ChatDeliveryHost = {
    importFact: async (id, _provider, fact) => {
      const list = written.get(id) ?? [];
      // A repeated position of the same archive generation must never reach the writer twice.
      expect(list.some(item => item.sessionPosition === fact.sessionPosition && item.recoveryGeneration === fact.recoveryGeneration)).toBe(false);
      list.push(fact); written.set(id, list);
    },
    fragment: (id, _provider, _draft, offset, text) => { shown.push({ id, offset, text }); },
    unavailable: async (id, _provider, _scope, from, to) => { notices.push([id, from, to]); },
    resumePosition: async id => resume[id] ?? 0,
    blocked: async () => {},
  };
  const positions = (id: string) => (written.get(id) ?? []).map(fact => fact.sessionPosition);
  return { value, written, shown, notices, positions };
}

it("catches each chat up in position order while a slow chat never holds back the others", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "harness-live-ranges-")); folders.push(root);
  const destination = host({ primary: 140 }), delivery = new ChatDelivery(destination.value);
  const anchor = path.join(root, "ancestry.json");
  await writeFile(anchor, JSON.stringify({ cursor: "validated-140", generation: "archive-1" }));
  const stop = new AbortController(), slow = gate(), live = gate(), requested: Array<[string, number, number]> = [];
  const backend = new CoreAgentBackend({ coreOrigin: "http://core.test", appId: "consumer", serviceToken: "test" });
  vi.spyOn(backend, "liveHistory").mockResolvedValue({
    observe: async function* (cursor, onReady, signal) {
      expect(cursor).toBe("validated-140");
      await onReady("fixed-boundary");
      await live.promise;
      yield record(primary, 211);
      yield record(primary, 140); // Already written before the restart.
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
    states: async through => ({ through, nextSession: null, sessions: chats.map(chat => state(chat, chat === primary ? 210 : 2)) }),
    range: async (through, sessionId, sourceEpoch, from, to) => {
      expect(through).toBe("fixed-boundary");
      expect(sourceEpoch).toBe(epoch);
      requested.push([sessionId, from, to]);
      if (sessionId === primary.sessionId) await slow.promise;
      const chat = chats.find(entry => entry.sessionId === sessionId)!;
      return { observations: Array.from({ length: to - from + 1 }, (_, index) => record(chat, from + index)), nextPosition: null };
    },
  });
  const done = followLiveHistory(backend, provider, anchor, stop.signal, delivery, {
    match: (session, user) => chats.find(chat => chat.sessionId === session && chat.userId === user)?.sessionId,
    ready: async () => {}, state: async () => {}, invalid: async () => {},
  }).catch(error => { if (!stop.signal.aborted) throw error; });
  try {
    await vi.waitFor(() => expect(requested).toHaveLength(3));
    expect(requested.find(([id]) => id === primary.sessionId)).toEqual(["primary", 141, 210]);
    live.open();
    // The other chats are complete while the primary chat's catch-up is still held.
    await vi.waitFor(() => { expect(destination.positions("secondary")).toEqual([1, 2]); expect(destination.positions("separate")).toEqual([1, 2]); });
    expect(destination.positions("primary")).toEqual([]);
    expect(delivery.busyFor("primary", provider, primary.sessionId)).toBe(true);
    slow.open();
    await vi.waitFor(() => expect(destination.positions("primary")).toHaveLength(71), { timeout: 10000 });
    // The live record waited for the gap; the file order is the provider order.
    expect(destination.positions("primary")).toEqual(Array.from({ length: 71 }, (_, i) => 141 + i));
  } finally {
    live.open(); slow.open(); stop.abort(); await done; await delivery.close();
  }
}, 60000);

it("keeps streaming text in memory and writes the message once with its assembled text", async () => {
  const destination = host(), delivery = new ChatDelivery(destination.value), id = "primary";
  delivery.attach(provider, async () => ({ observations: [], nextPosition: null }), "archive-1");
  const delta = (n: number, text: string) => event(primary, n, "message.delta", { messageId: "answer", text });
  await delivery.receive(id, provider, event(primary, 1, "message.started", { messageId: "answer", text: "" }));
  await delivery.receive(id, provider, delta(2, "Hel"));
  await delivery.receive(id, provider, event(primary, 3, "tool.started", { toolCallId: "t1", name: "Read" }));
  await delivery.receive(id, provider, delta(4, "lo"));
  await delivery.idle(id);
  // Fragments are shown with their offsets and never written.
  expect(destination.shown.map(({ offset, text }) => [offset, text])).toEqual([[0, "Hel"], [3, "lo"]]);
  expect(destination.positions(id)).toEqual([1, 3]);
  expect(delivery.drafts(id).map(draft => draft.text)).toEqual(["Hello"]);
  expect(delivery.busyFor(id, provider, primary.sessionId)).toBe(true);
  // The delivered position never passes the first record of a message that is still streaming.
  expect(delivery.cursors(id, provider).map(cursor => cursor.through)).toEqual([0]);
  // An oversized completion carries no text; the record gets the assembled draft.
  await delivery.receive(id, provider, event(primary, 5, "message.completed", { messageId: "answer" }));
  await delivery.idle(id);
  const completed = destination.written.get(id)!.at(-1)!;
  // The validated public event stays text-less; the assembled draft travels beside it.
  expect(completed.item.kind === "event" && completed.item.event.data.text).toBeUndefined();
  expect(completed.assembled).toBe("Hello");
  expect(completed.assembledIncomplete).toBeUndefined();
  expect(delivery.busyFor(id, provider, primary.sessionId)).toBe(false);
  expect(delivery.drafts(id)).toEqual([]);
  expect(delivery.cursors(id, provider).map(cursor => cursor.through)).toEqual([5]);
  await delivery.close();
});

it("preserves streamed fragments after a lost range without certifying a partial reply as complete", async () => {
  const destination = host(), delivery = new ChatDelivery(destination.value);
  delivery.attach(provider, async () => { throw new AgentApiError("history_range_unavailable", "Released.", 410); }, "archive-1");
  const send = (n: number, type: string, data: Record<string, unknown>) =>
    delivery.receive("primary", provider, event(primary, n, type, { messageId: "answer", ...data }));
  await send(1, "message.started", { text: "" });
  await send(2, "message.delta", { text: "first" });
  await send(4, "message.delta", { text: "last" });
  await send(5, "message.completed", {});
  await delivery.idle("primary");
  expect(destination.written.get("primary")?.at(-1)).toMatchObject({ assembled: "firstlast", assembledIncomplete: true });
  await delivery.close();
});

it("fills a live gap before newer records of the same chat and records an unavailable range once", async () => {
  const destination = host(), delivery = new ChatDelivery(destination.value), id = "primary";
  const reads: Array<[number, number]> = [];
  delivery.attach(provider, async (_through, _session, _epoch, from, to) => {
    reads.push([from, to]);
    if (from < 3) throw new AgentApiError("history_range_unavailable", "Released.", 410);
    return { observations: Array.from({ length: to - from + 1 }, (_, i) => record(primary, from + i)), nextPosition: null };
  }, "archive-1");
  await delivery.receive(id, provider, record(primary, 1));
  await delivery.receive(id, provider, record(primary, 5));
  await delivery.idle(id);
  expect(reads).toEqual([[2, 4]]);
  expect(destination.notices).toEqual([["primary", 2, 4]]);
  expect(destination.positions(id)).toEqual([1, 5]);
  reads.length = 0;
  await delivery.receive(id, provider, record(primary, 8));
  await delivery.idle(id);
  expect(reads).toEqual([[6, 7]]);
  expect(destination.positions(id)).toEqual([1, 5, 6, 7, 8]);
  await delivery.close();
});

it("retries a failing record in its own chat without delaying another chat", async () => {
  let failures = 1;
  const destination = host(), blocked: Array<[string, boolean]> = [];
  const delivery = new ChatDelivery({ ...destination.value,
    importFact: async (id, provider, fact) => {
      if (id === "primary" && failures-- > 0) throw new Error("disk full");
      await destination.value.importFact(id, provider, fact);
    },
    blocked: async (id, failed) => { blocked.push([id, failed]); },
  });
  await delivery.receive("primary", provider, record(primary, 1));
  await delivery.receive("secondary", provider, record(chats[1]!, 1));
  await delivery.idle("secondary");
  expect(destination.positions("secondary")).toEqual([1]);
  await delivery.idle("primary");
  expect(destination.positions("primary")).toEqual([1]);
  expect(blocked).toEqual([["primary", true], ["primary", false]]);
  await delivery.close();
}, 10000);

it("reads a restored archive generation from its beginning instead of trusting the earlier frontier", async () => {
  const destination = host(), delivery = new ChatDelivery(destination.value), id = "primary";
  const reads: Array<[number, number]> = [];
  const reader = async (_through: string, _session: string, _epoch: string, from: number, to: number) => {
    reads.push([from, to]);
    return { observations: Array.from({ length: to - from + 1 }, (_, i) => record(primary, from + i)), nextPosition: null };
  };
  delivery.attach(provider, reader, "archive-1");
  for (const n of [1, 2, 3]) await delivery.receive(id, provider, { ...record(primary, n), recoveryGeneration: "archive-1" });
  await delivery.idle(id);
  // The provider restored an archive that reuses the session and epoch; the stream starts a new generation.
  delivery.attach(provider, reader, "archive-2");
  await delivery.receive(id, provider, { ...record(primary, 2), recoveryGeneration: "archive-2" });
  await delivery.idle(id);
  expect(reads).toEqual([[1, 1]]);
  expect(destination.written.get(id)!.map(fact => [fact.recoveryGeneration, fact.sessionPosition]))
    .toEqual([["archive-1", 1], ["archive-1", 2], ["archive-1", 3], ["archive-2", 1], ["archive-2", 2]]);
  expect(delivery.cursors(id, provider).map(cursor => [cursor.generation, cursor.through])).toEqual([["archive-2", 2]]);
  await delivery.close();
});

it("replaces pending catch-up and live gap reads when a provider restores its archive", async () => {
  const destination = host(), blocked = vi.fn(destination.value.blocked);
  const delivery = new ChatDelivery({ ...destination.value, blocked }), id = primary.sessionId;
  const reading = gate(), release = gate(), restoredReads: string[] = [];
  delivery.attach(provider, async () => {
    reading.open();
    await release.promise;
    throw new AgentApiError("history_cursor_invalid", "The archive was replaced.", 410);
  }, "old");
  try {
    await delivery.receive(id, provider, event(primary, 1, "message.delta", { messageId: "m-1", text: "old draft" }));
    await delivery.idle(id);
    delivery.catchUp(id, provider, id, epoch, 4, "old-boundary");
    await reading.promise;
    delivery.catchUp(id, provider, id, epoch, 5, "old-queued-boundary");
    await delivery.receive(id, provider, record(primary, 7));
    delivery.attach(provider, async (through, _session, _epoch, from, to) => {
      restoredReads.push(through);
      if (through !== "new-boundary") throw new AgentApiError("history_cursor_invalid", "Obsolete boundary.", 410);
      expect([from, to]).toEqual([1, 2]);
      return { observations: [event(primary, 1, "message.completed", { messageId: "m-1" }), record(primary, 2)], nextPosition: null };
    }, "new");
    expect(delivery.drafts(id)).toEqual([]);
    expect(delivery.cursors(id, provider)).toEqual([]);
    delivery.catchUp(id, provider, id, epoch, 2, "new-boundary");
    await delivery.receive(id, provider, { ...record(primary, 3), recoveryGeneration: "new" });
    release.open();
    await vi.waitFor(() => expect(destination.positions(id)).toEqual([1, 2, 3]));
    expect(destination.written.get(id)!.map(fact => fact.recoveryGeneration)).toEqual(["new", "new", "new"]);
    expect(destination.written.get(id)![0]!.assembled).toBeUndefined();
    expect(restoredReads).toEqual(["new-boundary"]);
    expect(blocked).not.toHaveBeenCalled();
    expect(destination.notices).toEqual([]);
  } finally {
    release.open();
    await delivery.close();
  }
});

it("lets a stream paused on a full backlog stop with its feed or with delivery shutdown", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const destination = host();
  const delivery = new ChatDelivery({ ...destination.value, importFact: async () => { await held; } });
  // One failing chat fills the instance backlog.
  for (let n = 1; n <= 20_000; n++) await delivery.receive("primary", provider, record(primary, n));
  const feed = new AbortController();
  const paused = delivery.receive("secondary", provider, record(chats[1]!, 1), feed.signal);
  const unsignalled = delivery.receive("separate", provider, record(chats[2]!, 1));
  feed.abort(new Error("feed stopped"));
  await expect(paused).rejects.toThrow("feed stopped");
  delivery.stop();
  await expect(unsignalled).resolves.toBeUndefined();
  release();
  await delivery.close();
}, 20000);
