import { describe, expect, it } from "vitest";
import type { AgentCapabilities, AgentRunSnapshot } from "@hosty-sdk/app/agent";
import { applyProviderHistoryContent } from "../agent-providers/history-content.js";
import type { ChildLaunch, SessionFamily } from "../subagents/types.js";
import { childExecutorPending, executorCandidate, executorFamilyPending, executorReadiness as checkReply } from "./executor-readiness.js";
import type { SessionRecord, StoredEvent } from "./store.js";

const provider = { appId: "provider", installationId: "one", key: "agent" };
const selection = { provider, connection: { id: "connection", revision: "1" } };
const now = new Date(0).toISOString();
function executorReadiness(record: SessionRecord, events: StoredEvent[], busy = false, capabilities?: AgentCapabilities) {
  const candidate = executorCandidate(record, busy);
  return candidate.ready ? checkReply(record, events, candidate, capabilities) : candidate;
}
function fixture() {
  const run: AgentRunSnapshot = {
    ref: { provider, id: "run" }, sessionId: "session", generation: "generation", revision: "12", lastSequence: "12",
    configurationRevision: "1", cursor: "here", pending: [], effects: { certainty: "known", unresolvedCallIds: [] },
    state: "succeeded", phase: "terminal", stopConfirmed: true, writerScopeClosed: true, freshness: "current", observedAt: now,
    result: { status: "succeeded", messageId: "final", text: "Progress\n\nFinal" },
    messages: [{ role: "assistant", id: "progress", state: "complete", text: "Progress" }, { role: "assistant", id: "final", state: "complete", text: "Final" }],
  };
  const record: SessionRecord = { id: "chat", title: null, context: null, status: "idle", createdAt: now, updatedAt: now,
    createdBy: "owner", harnessSessionId: "session", selection, lastEventSeq: 5, providerExecution: { version: 1, sessionId: run.sessionId, selection, runId: run.ref.id, run } };
  const source = { provider, runId: run.ref.id, generation: run.generation, agentId: "root" };
  const events: StoredEvent[] = [
    { type: "user_message", text: "Review", seq: 1, ts: now },
    { type: "assistant_text", text: "Progress", providerEventId: "run:message:root:progress", providerSource: source, seq: 2, ts: now },
    { type: "assistant_text", text: "Final", providerEventId: "run:message:root:final", providerSource: source, seq: 3, ts: now },
    { type: "assistant_text", text: "Child", providerEventId: "run:message:child:final", providerSource: { ...source, agentId: "child", parentAgentId: "root" }, seq: 4, ts: now },
    { type: "result", status: "success", providerEventId: "run:terminal", providerSource: source, seq: 5, ts: now },
  ];
  return { record, run, events, source };
}
const full = { capabilities: ["subagents.native"], subagents: { observation: "full", policy: "observed", defaultEnabled: true } } as AgentCapabilities;
const partial = { ...full, subagents: { ...full.subagents!, observation: "partial" as const } };

describe("executor readiness", () => {
  it("uses the attributed final root message even when the result contains commentary and a child replies last", () => {
    const { record, events } = fixture();
    expect(executorReadiness(record, events)).toEqual({ ready: true, reply: { seq: 3, text: "Final", runId: "run" } });
  });

  it("requires a saved terminal, settled history and matching native context", () => {
    const { record, events, run } = fixture();
    expect(executorReadiness(record, events.slice(0, -1)).ready).toBe(false);
    expect(executorReadiness(record, events, true).ready).toBe(false);
    run.freshness = "last_known";
    expect(executorReadiness(record, events).ready).toBe(false);
    run.freshness = "current";
    record.providerExecution!.historyClock = { runId: "run", generation: "generation", lifecycle: "12", details: "11", changes: {} };
    expect(executorReadiness(record, events).ready).toBe(false);
    delete record.providerExecution!.historyClock;
    record.providerExecution!.contextId = "fresh";
    expect(executorReadiness(record, events).ready).toBe(false);
  });

  it("keeps every queued entry, pending continuation and still-running child as a barrier", () => {
    const { record, events, run } = fixture();
    record.messageQueue = { entries: [{ state: "editing" }], paused: true } as SessionRecord["messageQueue"];
    expect(executorReadiness(record, events).ready).toBe(false);
    delete record.messageQueue;
    run.pendingContinuations = [{ requestId: "other", state: "awaiting_authorization", run: run.ref }];
    expect(executorReadiness(record, events).ready).toBe(false);
    delete run.pendingContinuations;
    record.subagents = [{ status: "running" }] as SessionRecord["subagents"];
    expect(executorReadiness(record, events).ready).toBe(false);
  });

  it("does not mistake partial inventory or a missing observed native child for confirmed exit", () => {
    const { record, events, run, source } = fixture();
    delete run.writerScopeClosed;
    expect(executorReadiness(record, events, false, partial).ready).toBe(false);
    events.push({ type: "native_agent_status", providerSource: { ...source, agentId: "child", parentAgentId: "root" },
      state: "unknown", freshness: "last_known", stopConfirmed: false, seq: 6, ts: now });
    expect(executorReadiness(record, events, false, full).ready).toBe(false);
    run.agents = [{ agentId: "child", parentAgentId: "root", state: "succeeded", stopConfirmed: true }];
    expect(executorReadiness(record, events, false, full).ready).toBe(true);
    expect(executorReadiness(record, events, false, partial).ready).toBe(false);
    run.writerScopeClosed = true;
    expect(executorReadiness(record, events, false, partial).ready).toBe(true);
  });

  it("does not transfer a clipped summary, an interrupted message or a reply outside the latest operator turn", () => {
    const { record, events, run } = fixture();
    run.coverage = { messages: "truncated", tools: "complete" };
    expect(executorReadiness(record, events).ready).toBe(false);
    const original = { type: "provider_history_order", seq: 6, ts: now, target: "run:message:root:final", messageText: "Final in full" };
    // Older positioned rows did not record whether their assembled stream included its start.
    expect(executorReadiness(record, applyProviderHistoryContent([...events, original])).ready).toBe(false);
    const recovered = applyProviderHistoryContent<StoredEvent>([...events, { ...original, providerMessageComplete: true }]);
    expect(executorReadiness(record, recovered)).toMatchObject({ ready: true, reply: { text: "Final in full", seq: 3 } });
    expect(executorReadiness(record, applyProviderHistoryContent([...events, { ...original, providerMessageComplete: false }])).ready).toBe(false);
    recovered[2]!.incomplete = true;
    expect(executorReadiness(record, recovered).ready).toBe(false);
    delete recovered[2]!.incomplete;
    recovered.push({ type: "user_message", text: "Another turn", seq: 7, ts: now });
    expect(executorReadiness(record, recovered).ready).toBe(false);
  });

  it("reads pending descendants beyond a completed direct child", async () => {
    const families = new Map<string, SessionFamily>([
      ["root", { launches: [{ child: { id: "child", profileId: "profile", profileName: "Agent", prompt: "Work", status: "completed" },
        requestId: "launch", runId: "assignment", profileRevision: 1, dispatched: true, appIds: [] }], waits: [] }],
      ["child", { launches: [], waits: [{ requestId: "wait", childSessionIds: ["grandchild"], mode: "all", runId: "resume", state: "ready" }] }],
    ]);
    const store = { readSessionFamily: async (id: string) => families.get(id)! };
    const settled = async () => false;
    expect(await executorFamilyPending(store, "root", settled)).toBe(true);
    families.get("child")!.waits = [];
    expect(await executorFamilyPending(store, "root", async () => true)).toBe(true);
    expect(await executorFamilyPending(store, "root", settled)).toBe(false);
  });

  it("checks native agents of a completed child even after that child starts a later turn", async () => {
    const { record, events, run } = fixture(), assigned = structuredClone(run);
    assigned.ref.id = "assignment";
    delete assigned.writerScopeClosed;
    const launch = { runId: assigned.ref.id, dispatched: true } as ChildLaunch;
    const store = { readHistoryRun: async () => ({ snapshot: assigned, principalId: "owner" }), readEvents: async () => events };
    const pending = () => childExecutorPending(launch, record, store, async () => partial);
    expect(await pending()).toBe(true);
    assigned.writerScopeClosed = true;
    expect(await pending()).toBe(false);
    run.phase = "executing"; run.stopConfirmed = false;
    expect(await pending()).toBe(true);
    delete record.providerExecution;
    launch.dispatched = false;
    expect(await pending()).toBe(false);
  });
});
