import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { WorkerEngine } from "@hosty/agent-provider-runtime/worker/engine";
import { WorkerJournal } from "@hosty/agent-provider-runtime/worker/journal";
import type { WorkerRunRequest } from "@hosty/agent-provider-runtime/worker/contracts";
import { CodexHarnessAdapter } from "./codex.js";
import type { HarnessAdapter, HarnessEvent, HarnessStartOptions } from "@hosty/agent-provider-runtime/harness/adapter";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const action of cleanup.splice(0).reverse()) await action();
  delete process.env.HOSTY_HARNESS_CODEX_COMMAND;
});
const request = (input = "Hello"): WorkerRunRequest => {
  const id = randomUUID(); return { conversationId: id,
    binding: { connectionId: randomUUID(), connectionRevision: 1, harnessKind: "codex" },
    selection: { model: null, reasoningEffort: null }, resource: { kind: "conversation", id }, input, options: {}, autoAllowedPrefixes: [] };
};
async function fixture(adapter?: HarnessAdapter) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hosty-healthy-close-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const journal = new WorkerJournal(directory); await journal.initialize();
  let options!: HarnessStartOptions;
  const needsFakeCallback = !adapter;
  const stop = vi.fn(async () => {});
  adapter ??= { name: "isolated-fixture", capabilities: {}, probe: async () => ({ available: true }), start: (value: HarnessStartOptions) => {
    options = value; return { send() {}, stop, stopAndWait: stop };
  } } as unknown as HarnessAdapter;
  const engine = new WorkerEngine(journal, { adapter: async () => adapter!, cwd: async () => directory, validateSelection: async () => {}, reserve: async () => () => {} }, 1);
  cleanup.push(() => engine.close());
  const id = randomUUID();
  return { directory, journal, engine, id, stop, ready: () => !needsFakeCallback || !!options, emit: (event: HarnessEvent) => options.onEvent(event) };
}
async function start(f: Awaited<ReturnType<typeof fixture>>, input?: string) {
  await f.engine.submit(f.id, request(input));
  await vi.waitFor(async () => {
    expect(["running", "awaiting_input"]).toContain((await f.journal.load(f.id)).receipt.state);
    expect(f.ready()).toBe(true);
  });
}
async function proposed(f: Awaited<ReturnType<typeof fixture>>) {
  f.emit({ type: "native_effect", id: "known-call", state: "started" });
  await vi.waitFor(async () => expect((await f.journal.load(f.id)).receipt.effects?.["known-call"]).toBe("started"));
}

it("persists only exact pre-existing settlements during ordinary healthy close", async () => {
  const f = await fixture(); await start(f); await proposed(f);
  f.stop.mockImplementation(async () => {
    f.emit({ type: "native_effect", id: "new-call", state: "started" });
    f.emit({ type: "native_effect", id: "new-call", state: "settled" });
    f.emit({ type: "native_effect", id: "known-call", state: "settled", source: { agentId: "foreign-child", parentAgentId: "root" } });
    f.emit({ type: "tool_use", toolUseId: "late-tool", toolName: "Tool", input: {} });
    f.emit({ type: "approval_request", approvalId: "late-approval", toolName: "Tool", input: {} });
    f.emit({ type: "assistant_text", text: "late output" }); f.emit({ type: "result", status: "success" });
    f.emit({ type: "native_effect", id: "known-call", state: "settled" });
    f.emit({ type: "native_effect", id: "known-call", state: "settled" });
  });
  await f.engine.close();
  const record = await f.journal.load(f.id);
  expect(record.receipt.effects).toEqual({}); expect(record.receipt.state).toBe("failed");
  expect(record.events.map(frame => frame.event)).toEqual([
    { type: "native_effect", id: "known-call", state: "started" }, { type: "native_effect", id: "known-call", state: "settled" },
  ]);
  expect(record.receipt.snapshot?.result).toBeUndefined();
});

it("does not admit settlement through a storage-failure quarantine", async () => {
  const f = await fixture(); await start(f); await proposed(f);
  f.stop.mockImplementation(async () => { f.emit({ type: "native_effect", id: "known-call", state: "settled" }); });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const append = f.journal.append.bind(f.journal);
  vi.spyOn(f.journal, "append").mockImplementation(async (id, event) => {
    if (event.type === "assistant_text") throw new Error("synthetic persistence failure");
    return append(id, event);
  });
  f.emit({ type: "assistant_text", text: "cannot persist" });
  await vi.waitFor(async () => expect((await f.journal.load(f.id)).receipt.state).toBe("failed"));
  await f.engine.close();
  expect((await f.journal.load(f.id)).receipt.effects).toEqual({ "known-call": "started" });
  expect((await f.journal.load(f.id)).events.some(frame => frame.event.type === "native_effect" && frame.event.state === "settled")).toBe(false);
});

it("drains the real Codex file-change terminal into its durable journal on healthy shutdown", async () => {
  process.env.HOSTY_HARNESS_CODEX_COMMAND = path.join(import.meta.dirname, "../../test/fake-codex-server.mjs");
  const directory = await mkdtemp(path.join(os.tmpdir(), "hosty-real-codex-close-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const adapter = new CodexHarnessAdapter({ dataDir: directory, isolated: true });
  // This unit owns no account. Exercise the actual CLI protocol without its separate login probe.
  vi.spyOn(adapter, "probe").mockResolvedValue({ available: true });
  const f = await fixture(adapter);
  await start(f, "write-shutdown");
  await vi.waitFor(async () => expect(Object.keys((await f.journal.load(f.id)).receipt.effects ?? {})).toHaveLength(1), { timeout: 8000 });
  const before = await f.journal.load(f.id), effect = Object.keys(before.receipt.effects ?? {});
  expect(effect).toHaveLength(1);
  await f.engine.close();
  const stopped = await f.journal.load(f.id);
  expect(stopped.receipt.effects).toEqual({});
  expect(stopped.events).toContainEqual(expect.objectContaining({ event: { type: "native_effect", id: effect[0], state: "settled" } }));
  expect(stopped.events.some(frame => frame.event.type === "tool_use" && frame.event.toolName === "FileChange")).toBe(false);
  expect(stopped.receipt.state).toBe("failed"); expect(stopped.receipt.exitConfirmed).toBe(true);
});


it("keeps an ordinary running turn quiet on disk while waiting for the model", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const f = await fixture(); await start(f);
  const reads = vi.spyOn(f.journal, "load"), writes = vi.fn();
  const unsubscribe = f.journal.subscribe(f.id, writes);
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    await f.journal.exclusive(async () => {});
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  } finally { unsubscribe(); }
  f.emit({ type: "assistant_text", text: "Done" });
  f.emit({ type: "result", status: "success" });
  await vi.waitFor(async () => expect((await f.journal.load(f.id)).receipt.state).toBe("completed"));
  expect((await f.journal.load(f.id)).events.map(frame => frame.event)).toContainEqual({ type: "assistant_text", text: "Done" });
});


it("retains pre-close queued effect uncertainty while rejecting starts admitted after close", async () => {
  const f = await fixture(); await start(f);
  let entered!: () => void, release!: () => void, stopEntered!: () => void, releaseStop!: () => void;
  const locked = new Promise<void>(resolve => { entered = resolve; });
  const unlock = new Promise<void>(resolve => { release = resolve; });
  const stopping = new Promise<void>(resolve => { stopEntered = resolve; });
  const stopped = new Promise<void>(resolve => { releaseStop = resolve; });
  f.stop.mockImplementation(async () => { stopEntered(); await stopped; });
  const blocker = f.journal.exclusive(async () => { entered(); await unlock; });
  await locked;
  f.emit({ type: "native_effect", id: "pre-close-call", state: "started" });
  const closing = f.engine.close();
  f.emit({ type: "native_effect", id: "new-after-close", state: "started" });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    release(); await blocker; await stopping; releaseStop(); await closing;
    expect((await f.journal.load(f.id)).receipt.effects).toEqual({ "pre-close-call": "started" });
  } finally { release(); releaseStop(); await closing; }
});
