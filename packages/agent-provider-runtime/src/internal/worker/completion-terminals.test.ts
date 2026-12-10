import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WorkerEngine } from "./engine.js";
import { WorkerJournal } from "./journal.js";
import type { WorkerRunRequest } from "./contracts.js";
import { nativeEventIdentity, type HarnessEvent, type HarnessStartOptions } from "../harness/adapter.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });
const child = { agentId: "child", parentAgentId: "root", parentToolCallId: "spawn" };
async function fixture(suggestions = false, sqlite = false) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "worker-completion-terminals-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const journal = new WorkerJournal(directory, undefined, undefined, "local", sqlite ? path.join(directory, "worker.sqlite") : undefined);
  cleanups.push(async () => journal.close());
  await journal.initialize();
  let options: HarnessStartOptions | undefined;
  const release = vi.fn(), stop = vi.fn(async () => {}), interrupt = vi.fn(async () => {});
  const engine = new WorkerEngine(journal, { reserve: async () => release, validateSelection: async () => {}, cwd: async () => directory,
    adapter: async () => ({ name: "Neutral fixture", capabilities: { questions: true, appMcp: false, liveReconfigure: false, autoAllow: false, denyReason: false, promptSuggestions: true },
      probe: async () => ({ available: true }), start(value) { options = value; return { send() {}, interrupt,
        stop, stopAndWait: stop, resolveApproval: () => false, resolveQuestion: () => false, setMcpServers: async () => false }; } }) }, 1);
  cleanups.push(() => engine.close());
  const runId = randomUUID(), request: WorkerRunRequest = { conversationId: "conversation", operation: "chat", binding: { connectionId: "account", connectionRevision: 1, harnessKind: "neutral.example" },
    selection: { model: null, reasoningEffort: null }, resource: { kind: "conversation", id: "conversation" }, input: "Work", options: { promptSuggestions: suggestions }, autoAllowedPrefixes: [] };
  await engine.submit(runId, request); await vi.waitFor(() => expect(options).toBeDefined());
  const emit = (event: HarnessEvent) => options!.onEvent(event);
  emit({ type: "native_effect", id: "same", state: "started" });
  emit({ type: "tool_use", toolUseId: "same", toolName: "Bash", input: {} });
  emit({ type: "native_effect", id: "same", state: "started", source: child });
  emit({ type: "tool_use", toolUseId: "same", toolName: "Bash", input: {}, source: child });
  emit({ type: "agent_status", ...child, state: "running", stopConfirmed: false, source: child });
  await journal.exclusive(async () => {});
  return { engine, journal, runId, emit, release, stop, interrupt };
}

it.each([
  { suggestions: false, compact: false },
  { suggestions: true, compact: false },
  { suggestions: false, compact: true },
])("persists matched cleanup terminals before completion (suggestions=$suggestions, projected=$compact)", async ({ suggestions, compact }) => {
  const f = await fixture(suggestions, compact);
  if (compact) await f.journal.compactProjected(f.runId, (await f.journal.metadata(f.runId)).receipt.revision);
  let terminalCommitted!: (state: string) => void, suggestionsReady!: () => void;
  const terminal = new Promise<string>(resolve => { terminalCommitted = resolve; });
  const suggesting = new Promise<void>(resolve => { suggestionsReady = resolve; });
  const atCompletion: Array<{ effects: unknown; outputs: number }> = [];
  const update = f.journal.update.bind(f.journal);
  vi.spyOn(f.journal, "update").mockImplementation(async (...args) => {
    if (args[1] === "completed") {
      const retained = await f.journal.load(f.runId);
      atCompletion.push({ effects: retained.receipt.effects, outputs: retained.events.filter(frame => frame.event.type === "tool_result").length });
    }
    const receipt = await update(...args);
    if (receipt.state === "suggesting") suggestionsReady();
    if (["completed", "cancelled", "failed", "interrupted"].includes(receipt.state)) terminalCommitted(receipt.state);
    return receipt;
  });
  f.stop.mockImplementation(async () => {
    f.emit({ type: "native_effect", id: "same", state: "settled", source: { ...child, parentToolCallId: "foreign-parent" } });
    f.emit({ type: "agent_status", ...child, parentToolCallId: "foreign-parent", state: "failed", stopConfirmed: false, source: child });
    for (const source of [undefined, child]) {
      f.emit({ type: "native_effect", id: "same", state: "settled", ...(source ? { source } : {}) });
      f.emit({ type: "command_result", toolUseId: "same", status: "completed", exitCode: 0, ...(source ? { source } : {}) });
      f.emit({ type: "tool_result", toolUseId: "same", status: "completed", output: source ? "Child result" : "Root result", ...(source ? { source } : {}) });
      f.emit({ type: "tool_result", toolUseId: "same", status: "failed", output: "Conflicting duplicate", ...(source ? { source } : {}) });
    }
    f.emit({ type: "agent_status", ...child, state: "succeeded", stopConfirmed: false, source: child });
    f.emit({ type: "tool_use", toolUseId: "new", toolName: "Bash", input: {}, source: child });
    f.emit({ type: "native_effect", id: "new", state: "started", source: child });
    f.emit({ type: "native_effect", id: "new", state: "settled", source: child });
    f.emit({ type: "tool_result", toolUseId: "new", status: "completed", output: "Unregistered", source: child });
    f.emit({ type: "tool_result", toolUseId: "same", status: "completed", output: "Wrong child", source: { ...child, agentId: "foreign" } });
    f.emit({ type: "approval_request", approvalId: "late-permission", toolName: "Write", input: {}, source: child });
    f.emit({ type: "result", status: "failed" });
    f.emit({ type: "assistant_text", text: "Late new answer" });
  });
  f.emit({ type: "result", status: "success" });
  if (suggestions) {
    await suggesting;
    f.emit({ type: "prompt_suggestion", text: "Next step" });
  }
  expect(await terminal).toBe("completed");
  await f.journal.exclusive(async () => {});
  const retained = await f.journal.load(f.runId), events = retained.events.map(frame => frame.event);
  expect(atCompletion).toEqual([{ effects: {}, outputs: 2 }]);
  expect(retained.receipt).toMatchObject({ state: "completed", exitConfirmed: true, effects: {}, pending: [] });
  if (!compact) expect(retained.receipt.snapshot?.result).toMatchObject({ type: "result", status: "success" });
  expect(events.filter(event => event.type === "tool_result")).toEqual([
    { type: "tool_result", toolUseId: "same", status: "completed", output: "Root result" },
    { type: "tool_result", toolUseId: "same", status: "completed", output: "Child result", source: child },
  ]);
  expect(events.filter(event => event.type === "command_result")).toHaveLength(2);
  expect(events.filter(event => event.type === "agent_status")).toMatchObject([{ ...child, state: "running" }, { ...child, state: "succeeded" }]);
  expect(events.filter(event => event.type === "native_effect" && event.state === "settled")).toEqual([
    { type: "native_effect", id: "same", state: "settled" }, { type: "native_effect", id: "same", state: "settled", source: child },
  ]);
  expect(events.some(event => event.type === "approval_request" || event.type === "assistant_text")).toBe(false);
  expect(events.filter(event => event.type === "tool_use")).toHaveLength(2);
  expect(f.release).toHaveBeenCalledOnce(); expect(f.stop).toHaveBeenCalledOnce();
  f.emit({ type: "native_effect", id: "same", state: "unknown", source: child });
  f.emit({ type: "tool_result", toolUseId: "same", status: "failed", output: "Too late", source: child });
  await f.journal.exclusive(async () => {});
  expect((await f.journal.load(f.runId)).events).toEqual(retained.events);
});

it("drains a terminal already queued behind the root result before native cleanup starts", async () => {
  const f = await fixture();
  f.emit({ type: "result", status: "success" });
  f.emit({ type: "native_effect", id: "same", state: "settled", source: child });
  f.emit({ type: "tool_result", toolUseId: "same", status: "completed", output: "Queued child terminal", source: child });
  await vi.waitFor(async () => expect((await f.journal.load(f.runId)).receipt.state).toBe("completed"));
  const retained = await f.journal.load(f.runId);
  expect(retained.receipt.effects).toEqual({ same: "started" });
  expect(retained.events.filter(frame => frame.event.type === "tool_result")).toMatchObject([{ event: { output: "Queued child terminal", source: child } }]);
});

it("preserves unresolved effects and capacity when native cleanup is unconfirmed", async () => {
  const f = await fixture(); f.stop.mockRejectedValue(new Error("Native exit unconfirmed"));
  f.emit({ type: "result", status: "success" });
  await vi.waitFor(async () => expect((await f.journal.load(f.runId)).receipt.state).toBe("interrupted"));
  expect((await f.journal.load(f.runId)).receipt).toMatchObject({ exitConfirmed: false, effects: { same: "started", [nativeEventIdentity(child, "same")]: "started" } });
  expect(f.release).not.toHaveBeenCalled(); expect(f.engine.occupied).toBe(1);
  f.stop.mockResolvedValue();
});

it("fails closed when a cleanup callback has malformed source instead of settling a root effect", async () => {
  const f = await fixture();
  f.stop.mockImplementation(async () => {
    f.emit({ type: "native_effect", id: "same", state: "settled", source: { agentId: "" } });
  });
  f.emit({ type: "result", status: "success" });
  await vi.waitFor(async () => expect((await f.journal.load(f.runId)).receipt.state).toBe("failed"));
  const retained = await f.journal.load(f.runId);
  expect(retained.receipt.effects).toEqual({ same: "started", [nativeEventIdentity(child, "same")]: "started" });
  expect(retained.events.some(frame => frame.event.type === "native_effect" && frame.event.state === "settled")).toBe(false);
});


it.each([["root", undefined], ["child", child]] as const)(
  "preserves an accepted Stop when the %s agent asks for a decision during interruption", async (_label, source) => {
    const f = await fixture(true);
    f.emit({ type: "approval_request", approvalId: "before", toolName: "Command", input: {}, source });
    await f.journal.exclusive(async () => {});
    let interrupted: Awaited<ReturnType<WorkerJournal["load"]>> | undefined;
    f.interrupt.mockImplementation(async () => {
      f.emit({ type: "approval_request", approvalId: "late", toolName: "Command", input: {}, source });
      f.emit({ type: "question_request", questionId: "late", questions: [], blocking: true, source });
      f.emit({ type: "native_effect", id: "same", state: "settled", source: { agentId: "" } });
      f.emit({ type: "native_effect", id: "unseen", state: "unknown", source });
      f.emit({ type: "tool_result", toolUseId: "same", status: "failed", output: "Wrong lineage", source: { ...child, parentToolCallId: "other" } });
      f.emit({ type: "native_effect", id: "same", state: "settled", source });
      f.emit({ type: "tool_result", toolUseId: "same", status: "cancelled", output: "Observed cancellation", source });
      f.emit({ type: "native_effect", id: "racing-call", state: "started", source });
      f.emit({ type: "result", status: "success" });
      f.emit({ type: "error", message: "Native interrupt" });
      interrupted = await f.journal.exclusive(() => f.journal.load(f.runId));
    });
    const receipt = await f.engine.cancel(f.runId, "stop");
    expect(interrupted?.receipt).toMatchObject({ state: "cancelling", pending: [] });
    expect(interrupted?.receipt.snapshot?.result).toBeUndefined();
    expect(receipt).toMatchObject({ state: "cancelled", exitConfirmed: true, pending: [] });
    expect(receipt.effects).toEqual({
      [nativeEventIdentity(source ? undefined : child, "same")]: "started",
      [nativeEventIdentity(source, "racing-call")]: "started",
    });
    const events = (await f.journal.load(f.runId)).events.map(frame => frame.event);
    expect(events.filter(event => event.type === "approval_request" || event.type === "question_request"))
      .toEqual([expect.objectContaining({ approvalId: "before" })]);
    expect(events.filter(event => event.type === "tool_result")).toEqual([
      expect.objectContaining({ toolUseId: "same", output: "Observed cancellation" }),
    ]);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
  },
);

it("parks using the exact tool acknowledgement after its transcript payload was projected", async () => {
  const f = await fixture(false, true);
  for (const source of [undefined, child]) {
    f.emit({ type: "native_effect", id: "same", state: "settled", source });
    f.emit({ type: "tool_result", toolUseId: "same", status: "completed", output: "unrelated output", source });
  }
  f.emit({ type: "harness_session", harnessSessionId: "native-session" });
  f.emit({ type: "tool_use", toolUseId: "wait", toolName: "mcp__tasks__task_wait", input: { note: "private input" } });
  f.emit({ type: "tool_result", toolUseId: "wait", status: "completed", output: "private output hosty_task_barrier:parent:12" });
  await f.journal.exclusive(async () => {});
  const { receipt } = await f.journal.metadata(f.runId);
  const acknowledgedSequence = receipt.revision;
  await f.journal.compactProjected(f.runId, acknowledgedSequence);
  const compact = (await f.journal.load(f.runId)).events.find(frame => frame.sequence === acknowledgedSequence);
  expect(compact?.event).toMatchObject({ type: "tool_result", output: "hosty_task_barrier:parent:12" });
  const input = { kind: "child_wait" as const, expectedRevision: receipt.revision, barrierId: "parent", acknowledgedSequence };
  await expect(f.engine.barrier(f.runId, { ...input, controlId: "wrong-generation", generation: 1 }))
    .rejects.toMatchObject({ code: "barrier_pending" });
  await expect(f.engine.barrier(f.runId, { ...input, controlId: "right-generation", generation: 12 }))
    .resolves.toMatchObject({ state: "parked", exitConfirmed: true });
});
