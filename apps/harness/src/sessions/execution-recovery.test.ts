import { stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { AgentApiError } from "@hosty-sdk/app/agent";
import { AgentClient, prepareAgentControl } from "@hosty-sdk/app/agent/client";
import { publicProviderFixture, type PublicProviderFixture } from "../agent-providers/test-fixture.js";
import { DevelopmentClient } from "./development.js";
import * as appSession from "../app-session.js";

const fixtures: PublicProviderFixture[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const fixture of fixtures.splice(0)) await fixture.close(); });
async function fixture(development?: DevelopmentClient, installationHistory = false) {
  const fixture = await publicProviderFixture(installationHistory); fixtures.push(fixture);
  const f = development ? { ...fixture, ...fixture.makeManager({ development }) } : fixture;
  const session = await f.manager.createSession({ createdBy: f.owner });
  const original = randomUUID();
  await f.manager.postMessage(session.id, "Original immutable input", f.credential, [], { actorUserId: f.owner, clientRequestId: original });
  const runId = f.starts[0]!.runId;
  return { ...f, session, original, runId, async interrupt() {
    f.update(runId, { state: "unknown", phase: "interrupted", stopConfirmed: false, freshness: "last_known",
      effects: { certainty: "unknown", unresolvedCallIds: ["command"] } });
    await vi.waitFor(async () => expect((await f.store.readProviderExecution(session.id))?.run?.state).toBe("unknown"));
  } };
}
it("waits for public admission without holding the lane needed by Stop", async () => {
  const f = await publicProviderFixture(); fixtures.push(f);
  const session = await f.manager.createSession({ createdBy: f.owner });
  let release!: () => void; f.behavior.startGate = new Promise(resolve => { release = resolve; });
  const posted = f.manager.postMessage(session.id, "Admit once", f.credential, [], { actorUserId: f.owner, clientRequestId: randomUUID() });
  await vi.waitFor(() => expect(f.authorizations.some(request => request.operation === "runs.start")).toBe(true));
  expect(f.manager.isSourceAdmissionInFlight((await f.manager.getSession(session.id))!)).toBe(true);
  const stopping = f.manager.cancelSession(session.id);
  release(); await posted; await stopping;
  expect(f.manager.isSourceAdmissionInFlight((await f.manager.getSession(session.id))!)).toBe(false);
  expect(f.starts).toHaveLength(1);
  expect(f.controls.filter(control => control.path.endsWith("/stop"))).toHaveLength(1);
});

it("cancels an admitted lost-response start without retransmitting its immutable input", async () => {
  const f = await publicProviderFixture(); fixtures.push(f);
  const session = await f.manager.createSession({ createdBy: f.owner }), requestId = randomUUID();
  f.behavior.loseNextStartResponse = true;
  await expect(f.manager.postMessage(session.id, "May have started exactly once", f.credential, [], { actorUserId: f.owner, clientRequestId: requestId })).rejects.toThrow();
  expect(f.starts).toHaveLength(1);
  expect(await f.manager.messageReceipt(session.id, requestId, f.owner)).toMatchObject({ state: "unknown" });
  const current = (await f.manager.getSession(session.id))!;
  expect(current.sourceAdmission).toBeDefined();
  expect(f.manager.isSourceAdmissionInFlight(current)).toBe(false);
  await f.manager.cancelSession(session.id);
  expect(f.starts).toHaveLength(1);
  expect(f.controls.filter(control => control.path.endsWith("/stop"))).toHaveLength(1);
  expect((await f.store.readRecord(session.id))?.sourceAdmission).toBeUndefined();
  await expect(f.manager.postMessage(session.id, "May have started exactly once", f.credential, [], { actorUserId: f.owner, clientRequestId: requestId })).resolves.toMatchObject({ state: "accepted" });
  expect(f.starts).toHaveLength(1);
});

it.each([true, false])("recovers exact preauthorized send without a browser, admitted=%s", async admitted => {
  const f = await publicProviderFixture(true); fixtures.push(f);
  const session = await f.manager.createSession({ createdBy: f.owner }), requestId = randomUUID();
  if (admitted) f.behavior.loseNextStartResponse = true;
  else f.behavior.refuseNextStart = true;
  await expect(f.manager.postMessage(session.id, "Exact retained input", f.credential, [],
    { actorUserId: f.owner, clientRequestId: requestId })).rejects.toThrow();
  const requests = f.requests.length;
  await f.manager.shutdown();
  const restarted = f.makeManager();
  await restarted.manager.recoverProviderRuns();
  await vi.waitFor(async () => expect(await restarted.manager.messageReceipt(session.id, requestId, f.owner)).toMatchObject({ state: "accepted" }));
  expect(f.starts).toHaveLength(1);
  expect(f.controls).toEqual([]);
  const recovered = f.requests.slice(requests);
  expect(recovered.some(r => r.path.endsWith("/agent/replay/token"))).toBe(!admitted);
  expect(recovered.every(r => !r.userToken)).toBe(true);
  expect((await restarted.store.readRecord(session.id))?.sourceAdmission).toBeUndefined();
});

it.each(["resume", "stop"])("retains a queued send at provider capacity, then handles %s with its original identity", async action => {
  const f = await publicProviderFixture(true); fixtures.push(f);
  vi.spyOn(appSession, "resolveAppSession").mockResolvedValue({ status: "active", identity: { userId: f.owner, hostRole: "host.admin" } });
  await f.manager.recoverProviderRuns();
  const session = await f.manager.createSession({ createdBy: f.owner });
  const transitions: unknown[] = [];
  const subscription = await f.manager.subscribe(session.id, 0, event => {
    if (event.type === "session_status") transitions.push(event.waitingForProviderCapacity);
  });
  f.behavior.atCapacity = true;
  const entryId = randomUUID();
  await f.manager.messageQueueCommand(session.id, f.owner, { requestId: randomUUID(), expectedRevision: 0,
    command: { type: "enqueue", entryId, text: "Wait for an execution slot", attachments: [] } }, f.credential);
  await vi.waitFor(() => expect(transitions).toContain(true), { timeout: 5000 });
  const current = (await f.manager.getSession(session.id))!, request = current.sourceAdmission!.clientRequestId!;
  const run = current.providerExecution!.runId!;
  await vi.waitFor(() => expect(f.requests.some(r => r.method === "GET" && r.path.endsWith("/runs/" + run))).toBe(true), { timeout: 5000 });
  expect(f.manager.isWaitingForProviderCapacity(current)).toBe(true);
  expect(await f.manager.messageQueue(session.id, f.owner)).toMatchObject({ paused: false, entries: [{ id: entryId, state: "sending", attempt: { clientRequestId: request } }] });
  expect(f.starts).toHaveLength(0);
  subscription.unsubscribe();
  if (action === "stop") {
    expect(await f.manager.cancelSession(session.id, f.credential)).toBe(true);
    expect(await f.manager.messageReceipt(session.id, request, f.owner)).toMatchObject({ state: "rejected", error: { code: "run_not_admitted" } });
    expect(f.manager.isWaitingForProviderCapacity((await f.manager.getSession(session.id))!)).toBe(false);
    expect(f.starts).toHaveLength(0);
    return;
  }
  const queue = await f.manager.messageQueue(session.id, f.owner);
  await f.manager.messageQueueCommand(session.id, f.owner, { requestId: randomUUID(), expectedRevision: queue.revision, command: { type: "pause" } }, f.credential);
  await f.manager.shutdown();
  const restored = f.makeManager();
  const [summary] = await restored.manager.listSessions();
  expect(restored.manager.isWaitingForProviderCapacity(summary!)).toBe(true);
  const restoredRecord = (await restored.manager.getSession(session.id))!;
  expect(restored.manager.isWaitingForProviderCapacity(restoredRecord)).toBe(true);
  f.behavior.atCapacity = false;
  const previousRequests = f.requests.length;
  await restored.manager.recoverProviderRuns();
  await vi.waitFor(() => expect(f.requests.slice(previousRequests).some(r => r.method === "GET" && r.path.endsWith("/runs/" + run))).toBe(true));
  expect(f.starts).toHaveLength(0);
  const paused = await restored.manager.messageQueue(session.id, f.owner);
  await restored.manager.messageQueueCommand(session.id, f.owner, { requestId: randomUUID(), expectedRevision: paused.revision, command: { type: "resume" } }, f.credential);
  await vi.waitFor(async () => expect(await restored.manager.messageReceipt(session.id, request, f.owner)).toMatchObject({ state: "accepted" }), { timeout: 20000 });
  expect(f.starts).toMatchObject([{ runId: run }]);
  const sends = f.requests.filter(r => r.method === "PUT" && r.path.endsWith("/runs/" + run));
  expect(sends.length).toBeGreaterThanOrEqual(2);
  expect(new Set(sends.map(r => r.body)).size).toBe(1);
  expect((await restored.manager.messageQueue(session.id, f.owner)).entries).toEqual([]);
  expect(restored.manager.isWaitingForProviderCapacity((await restored.manager.getSession(session.id))!)).toBe(false);
  expect((await restored.store.readEvents(session.id)).filter(e => e.type === "user_message")).toHaveLength(1);
}, 30000);

it.each(["committed", "absent"] as const)("recovers a lost Core authorization response whose original grant is %s", async original => {
  const f = await publicProviderFixture(true); fixtures.push(f);
  const session = await f.manager.createSession({ createdBy: f.owner }), requestId = randomUUID();
  if (original === "committed") f.behavior.loseStartAuthorizationResponse = true; else f.behavior.withholdStartAuthorization = true;
  await expect(f.manager.postMessage(session.id, "Exact authorized message", f.credential, [], { actorUserId: f.owner, clientRequestId: requestId })).rejects.toThrow();
  expect(f.starts).toHaveLength(0);
  await f.manager.shutdown();
  const restarted = f.makeManager();
  await restarted.manager.recoverProviderRuns();
  if (original === "absent") {
    await vi.waitFor(async () => expect((await restarted.store.readRecord(session.id))?.sourceAdmission?.needsAuthority).toBe(true));
    expect(f.starts).toHaveLength(0);
    await restarted.manager.authorizePendingMessage(session.id, f.owner, requestId, f.credential);
  }
  await vi.waitFor(async () => expect(await restarted.manager.messageReceipt(session.id, requestId, f.owner)).toMatchObject({ state: "accepted" }));
  expect(f.starts).toHaveLength(1);
  expect(f.requests.filter(r => r.path.endsWith("/agent/replay/token")).every(r => !r.body.includes("Exact authorized message") && !r.userToken)).toBe(true);
});

it("restores the exact paid input as an unsent draft when Harness crashed before preparing a provider start", async () => {
  const f = await publicProviderFixture(true); fixtures.push(f);
  const chat = await f.manager.createSession({ createdBy: f.owner }), request = randomUUID();
  const draft = { text: "Retain this input", attachments: [{ name: "original.txt", size: 42 }] };
  await f.manager.shutdown();
  const record = (await f.store.readRecord(chat.id))!;
  record.status = "running";
  record.sourceAdmission = { clientRequestId: request, runId: randomUUID(), state: "dispatching", draft };
  await f.store.saveRecord(record);
  await f.store.saveMessageReceipt(chat.id, { clientRequestId: request, actorUserId: f.owner, fingerprint: "a".repeat(64), state: "unknown" });
  const restarted = f.makeManager();
  await restarted.manager.recoverProviderRuns();
  expect(await restarted.store.readRecord(chat.id)).toMatchObject({ status: "idle", handoffDraft: draft });
  expect((await restarted.store.readRecord(chat.id))?.sourceAdmission).toBeUndefined();
  expect(await restarted.manager.messageReceipt(chat.id, request, f.owner)).toMatchObject({ state: "rejected", error: { code: "draft_not_accepted" } });
  expect(f.starts).toEqual([]);
});

it.each(["unknown", "rejected"] as const)("recovers a stuck attachment-only queue entry with a %s receipt without submitting it", async state => {
  const f = await publicProviderFixture(); fixtures.push(f);
  const chat = await f.manager.createSession({ createdBy: f.owner }), entryId = randomUUID(), request = randomUUID();
  const file = await f.manager.uploadQueueAttachment(chat.id, f.owner, randomUUID(), "screen.png", Readable.from(["image bytes"]));
  const queue = await f.manager.messageQueue(chat.id, f.owner);
  await f.manager.messageQueueCommand(chat.id, f.owner, {
    requestId: randomUUID(), expectedRevision: queue.revision, command: { type: "enqueue", entryId, text: "", attachments: [file.name] },
  });
  await f.manager.shutdown();
  const record = (await f.store.readRecord(chat.id))!;
  const entry = record.messageQueue!.entries[0]!;
  entry.state = "sending";
  entry.attempt = { clientRequestId: request, text: "", attachments: [file.name], appContextRevision: 0, selectionRevision: 0, withoutAppDetails: false };
  record.status = "running";
  record.sourceAdmission = { runId: randomUUID(), clientRequestId: request, state: "dispatching", draft: { text: "", attachments: [file] } };
  await f.store.saveRecord(record);
  await f.store.saveMessageReceipt(chat.id, { clientRequestId: request, actorUserId: f.owner, fingerprint: "a".repeat(64), state,
    ...(state === "rejected" ? { error: { code: "draft_not_accepted", message: "Ready to review." } } : {}) });

  const { manager } = f.makeManager();
  await manager.recoverProviderRuns();
  const recovered = (await manager.getSession(chat.id))!;
  expect(recovered.status).toBe("idle");
  expect(recovered.sourceAdmission).toBeUndefined();
  expect(await manager.messageQueue(chat.id, f.owner)).toMatchObject({
    paused: true, entries: [{ id: entryId, state: "failed", text: "", attachments: [file] }],
  });
  expect((await manager.queuedAttachment(chat.id, f.owner, file.id)).bytes.toString()).toBe("image bytes");
  expect(f.starts).toHaveLength(0);
});

it("marks a revoked scope on the retained send without dispatch or a replacement UUID", async () => {
  const f = await publicProviderFixture(true); fixtures.push(f);
  const session = await f.manager.createSession({ createdBy: f.owner }), requestId = randomUUID();
  f.behavior.refuseNextStart = true;
  await expect(f.manager.postMessage(session.id, "Private input", f.credential, [], { actorUserId: f.owner, clientRequestId: requestId })).rejects.toThrow();
  await f.manager.shutdown();
  f.behavior.revokeReplay = true;
  const restarted = f.makeManager();
  await restarted.manager.recoverProviderRuns();
  await vi.waitFor(async () => expect((await restarted.store.readRecord(session.id))?.sourceAdmission).toMatchObject({ clientRequestId: requestId, needsAuthority: true }));
  expect(f.starts).toEqual([]);
  expect(f.requests.filter(r => r.path.endsWith("/agent/replay/token")).every(r => !r.body.includes("Private input") && !r.userToken)).toBe(true);
  await expect(restarted.manager.authorizePendingMessage(session.id, f.owner, randomUUID(), f.credential)).rejects.toMatchObject({ code: "message_changed" });
  await restarted.manager.authorizePendingMessage(session.id, f.owner, requestId, f.credential);
  expect(f.starts).toHaveLength(1);
  expect(await restarted.manager.messageReceipt(session.id, requestId, f.owner)).toMatchObject({ state: "accepted" });
});

it("returns to the capacity queue when the operator renews authorization and the provider is full", async () => {
  const f = await publicProviderFixture(true); fixtures.push(f);
  const session = await f.manager.createSession({ createdBy: f.owner }), request = randomUUID();
  f.behavior.withholdStartAuthorization = true;
  await expect(f.manager.postMessage(session.id, "Original input", f.credential, [], { actorUserId: f.owner, clientRequestId: request })).rejects.toThrow();
  await f.manager.shutdown();
  const restored = f.makeManager();
  await restored.manager.recoverProviderRuns();
  await vi.waitFor(async () => expect((await restored.manager.getSession(session.id))?.sourceAdmission?.needsAuthority).toBe(true));
  f.behavior.atCapacity = true;
  await restored.manager.authorizePendingMessage(session.id, f.owner, request, f.credential);
  const current = (await restored.manager.getSession(session.id))!;
  expect(current.sourceAdmission?.needsAuthority).toBeUndefined();
  expect(restored.manager.isWaitingForProviderCapacity(current)).toBe(true);
  expect(f.starts).toHaveLength(0);
});

it("settles a lost decision response from the original receipt after a consumer restart", async () => {
  const f = await fixture(undefined, true), decision = { id: "permission", revision: "1", kind: "approval" as const, delivery: "continue_run" as const,
    toolName: "Bash", toolCallId: "cmd", source: { agentId: "root" } };
  f.runs.get(f.runId)!.pending = [decision];
  f.emit(f.runId, "decision.requested", { decisionId: decision.id, decision });
  const card = await vi.waitFor(async () => {
    const row = (await f.store.readEvents(f.session.id)).find(item => item.type === "approval_request");
    expect(row).toBeDefined(); return String(row!.approvalId);
  });
  f.behavior.loseNextResponse = true;
  await expect(f.manager.resolveApproval(f.session.id, card, "allow", undefined, f.owner)).rejects.toThrow();
  const sent = f.controls.filter(c => c.path.endsWith("/responses"));
  expect(sent).toHaveLength(1);
  await f.manager.shutdown();
  const restarted = f.makeManager(), requests = f.requests.length;
  await restarted.manager.recoverProviderRuns();
  await vi.waitFor(async () => expect((await restarted.store.readEvents(f.session.id)).filter(row => row.type === "approval_decision"))
    .toMatchObject([{ approvalId: card, decision: "allow" }]));
  expect(f.controls.filter(c => c.path.endsWith("/responses"))).toHaveLength(1);
  expect(f.requests.slice(requests).every(r => !r.userToken)).toBe(true);
});

it.each([false, true])("projects each superseded decision before root closure through history=%s", async installationHistory => {
  const f = await fixture(undefined, installationHistory);
  const approval = { id: "permission", revision: "1", kind: "approval" as const, delivery: "continue_run" as const,
    toolName: "Bash", source: { agentId: "root" } };
  const question = { id: "question", revision: "1", kind: "question" as const, delivery: "continue_run" as const,
    questions: [{ id: "item", text: "Continue?", allowText: true }], source: { agentId: "root" } };
  f.runs.get(f.runId)!.pending = [approval, question];
  for (const decision of [approval, question]) f.emit(f.runId, "decision.requested", { decisionId: decision.id, decision });

  const replay = () => f.store.readEvents(f.session.id);
  const original = await vi.waitFor(async () => {
    const events = await replay();
    const prompt = events.find(event => event.type === "approval_request");
    const ask = events.find(event => event.type === "question_request");
    expect(prompt).toBeDefined(); expect(ask).toBeDefined();
    return { approvalId: prompt!.approvalId, questionId: ask!.questionId };
  });
  f.runs.get(f.runId)!.pending = [];
  for (const decision of [approval, question]) f.emit(f.runId, "decision.resolved", {
    decisionId: decision.id, decision, state: "superseded",
  });
  await vi.waitFor(async () => {
    const events = await replay();
    expect(events.filter(event => event.type === "approval_decision")).toMatchObject([
      { approvalId: original.approvalId, decision: "cancelled" },
    ]);
    expect(events.filter(event => event.type === "question_cancelled")).toMatchObject([{ questionId: original.questionId }]);
    expect(events.some(event => event.type === "session_status" && event.status === "cancelled")).toBe(false);
  });
  expect(f.snapshot(f.runId).stopConfirmed).toBe(false);
});

it("keeps an unadmitted send uncertain until the same Stop request durably fences it", async () => {
  const f = await publicProviderFixture(); fixtures.push(f);
  const session = await f.manager.createSession({ createdBy: f.owner }), requestId = randomUUID();
  f.behavior.refuseNextStart = true;
  await expect(f.manager.postMessage(session.id, "Never admitted", f.credential, [],
    { actorUserId: f.owner, clientRequestId: requestId })).rejects.toThrow();
  expect(f.controls).toEqual([]);
  f.behavior.cancel = "unavailable";
  await expect(f.manager.cancelSession(session.id, f.credential)).resolves.toBe(false);
  expect(await f.manager.messageReceipt(session.id, requestId, f.owner)).toMatchObject({ state: "unknown" });
  f.behavior.cancel = "confirmed";
  await expect(f.manager.cancelSession(session.id, f.credential)).resolves.toBe(true);
  expect(f.controls).toHaveLength(2);
  expect(f.controls[1]).toEqual(f.controls[0]);
  expect(await f.manager.messageReceipt(session.id, requestId, f.owner)).toMatchObject({
    state: "rejected", error: { code: "run_not_admitted" },
  });
  expect((await f.store.readRecord(session.id))?.sourceAdmission).toBeUndefined();
  expect(f.requests.filter(request => /\/sessions\/[^/]+\/runs\/[^/]+$/.test(request.path))).toHaveLength(1);
  expect(f.starts).toEqual([]);
});

it("keeps the automatic Stop retry deadline and reason across Harness restart", async () => {
  const f = await fixture(undefined, true);
  f.behavior.cancel = "unavailable";
  await f.manager.cancelSession(f.session.id, f.credential);
  await f.manager.reconcilePendingStops();
  const retry = (await f.store.readRecord(f.session.id))!.providerStopRetry!;
  expect(retry).toMatchObject({ runId: f.runId, failures: 1 });
  expect(retry.code).toBeTruthy(); expect(retry.due).toBeGreaterThan(Date.now());
  const attempts = () => f.controls.filter(control => control.path.endsWith("/stop")).length;
  const before = attempts();
  await f.manager.shutdown();
  const restarted = f.makeManager();
  await restarted.manager.recoverProviderRuns();
  await restarted.manager.reconcilePendingStops();
  expect(attempts()).toBe(before);
  f.behavior.cancel = "confirmed";
  await vi.waitFor(() => expect(Date.now()).toBeGreaterThanOrEqual(retry.due), { timeout: 5000 });
  await restarted.manager.reconcilePendingStops();
  expect((await restarted.store.readRecord(f.session.id))?.providerStopRetry).toBeUndefined();
  expect(f.snapshot(f.runId)).toMatchObject({ state: "cancelled", stopConfirmed: true });
}, 10000);

it("releases a queued message for explicit retry when the provider start was never prepared", async () => {
  const f = await publicProviderFixture(); fixtures.push(f);
  const session = await f.manager.createSession({ createdBy: f.owner }), entryId = randomUUID();
  vi.spyOn(appSession, "resolveAppSession").mockResolvedValue({ status: "active",
    identity: { userId: f.owner, hostRole: "host.admin" } });
  vi.spyOn(AgentClient.prototype, "session").mockRejectedValueOnce(new AgentApiError("provider_unavailable", "Cannot read session.", 503));
  const readQueue = () => f.manager.messageQueue(session.id, f.owner);
  const text = "Keep this queued input";
  await f.manager.messageQueueCommand(session.id, f.owner, {
    requestId: randomUUID(), expectedRevision: (await readQueue()).revision,
    command: { type: "enqueue", entryId, text, attachments: [] },
  }, f.credential);
  await vi.waitFor(async () => expect(await readQueue()).toMatchObject({
    paused: true, entries: [{ id: entryId, state: "failed", text, error: { code: "draft_not_accepted" } }],
  }));
  const queue = await readQueue(), requestId = queue.entries[0]!.attempt!.clientRequestId;
  expect(await f.manager.messageReceipt(session.id, requestId, f.owner)).toMatchObject({ state: "rejected" });
  const record = (await f.manager.getSession(session.id))!;
  expect(record.status).toBe("idle");
  expect(record.sourceAdmission).toBeUndefined();
  expect((await f.store.readEvents(session.id)).filter(event => event.type === "session_status").at(-1)?.status).toBe("idle");
  expect(f.starts).toHaveLength(0);
  await f.manager.messageQueueCommand(session.id, f.owner, {
    requestId: randomUUID(), expectedRevision: queue.revision, command: { type: "retry", entryId },
  }, f.credential);
  await vi.waitFor(async () => expect((await readQueue()).entries).toEqual([]));
  expect(f.starts).toHaveLength(1);
});

it("shows an unconfirmed Stop in a paused queue and enables retry after admission is fenced", async () => {
  const f = await publicProviderFixture(); fixtures.push(f);
  const session = await f.manager.createSession({ createdBy: f.owner }), entryId = randomUUID();
  vi.spyOn(appSession, "resolveAppSession").mockResolvedValue({ status: "active",
    identity: { userId: f.owner, hostRole: "host.admin" } });
  f.behavior.refuseNextStart = true;
  await f.manager.messageQueueCommand(session.id, f.owner, {
    requestId: randomUUID(), expectedRevision: (await f.manager.messageQueue(session.id, f.owner)).revision,
    command: { type: "enqueue", entryId, text: "Keep the original queue message", attachments: [] },
  }, f.credential);
  await vi.waitFor(() => expect(f.behavior.refuseNextStart).toBeUndefined());
  expect((await f.manager.messageQueue(session.id, f.owner)).entries[0]?.state).toBe("sending");
  f.behavior.cancel = "unavailable";
  await expect(f.manager.cancelSession(session.id, f.credential)).resolves.toBe(false);
  expect(await f.manager.messageQueue(session.id, f.owner)).toMatchObject({
    paused: true, reason: "Waiting for the provider to confirm Stop.",
    entries: [{ id: entryId, state: "sending" }],
  });
  await expect(f.manager.messageQueueCommand(session.id, f.owner, {
    requestId: randomUUID(), expectedRevision: (await f.manager.messageQueue(session.id, f.owner)).revision,
    command: { type: "resume" },
  }, f.credential)).rejects.toMatchObject({ code: "stop_unconfirmed" });
  f.behavior.cancel = "confirmed";
  await f.manager.cancelSession(session.id, f.credential);
  expect(await f.manager.messageQueue(session.id, f.owner)).toMatchObject({
    paused: true, entries: [{ id: entryId, state: "failed", error: { code: "run_not_admitted" } }],
  });
});

it("restarts an outstanding Stop without a user credential or another browser request", async () => {
  const f = await fixture();
  f.behavior.cancel = "unavailable";
  await expect(f.manager.cancelSession(f.session.id, f.credential)).resolves.toBe(false);
  expect((await f.store.readRecord(f.session.id))?.providerStopRequestedRunId).toBe(f.runId);
  await f.manager.shutdown();
  f.behavior.cancel = "confirmed";
  const restarted = f.makeManager();
  const requests = f.requests.length;
  await restarted.manager.recoverProviderRuns();
  await vi.waitFor(async () => expect((await restarted.store.readRecord(f.session.id))?.providerStopProof?.runId).toBe(f.runId));
  expect(f.requests.slice(requests).every(r => !r.userToken)).toBe(true);
  expect(new Set(f.controls.filter(c => c.path.endsWith("/stop")).map(c => c.path + JSON.stringify(c.input))).size).toBe(1);
  expect(f.starts).toHaveLength(1);
});

it("clears the Stop request when the provider already confirmed exit at a parked checkpoint", async () => {
  const f = await fixture();
  f.update(f.runId, { state: "waiting_for_input", phase: "parked", stopConfirmed: true });
  await expect(f.manager.cancelSession(f.session.id, f.credential)).resolves.toBe(true);
  const stopped = (await f.manager.getSession(f.session.id))!;
  expect(stopped.providerStopRequestedRunId).toBeUndefined();
  expect(f.manager.isProviderStopUnconfirmed(stopped)).toBe(false);
  await expect(f.manager.postMessage(f.session.id, "Continue after confirmed Stop", f.credential, [],
    { actorUserId: f.owner, clientRequestId: randomUUID() })).resolves.toMatchObject({ state: "accepted" });
});

it.each(["succeeded", "failed", "cancelled"] as const)("deletes a %s conversation after provider reinstall without contacting its replacement", async outcome => {
  const f = await fixture();
  if (outcome === "succeeded") f.complete(f.runId);
  else if (outcome === "failed") f.update(f.runId, { state: "failed", phase: "terminal", stopConfirmed: true, result: { status: "failed" } });
  else await f.manager.cancelSession(f.session.id);
  await vi.waitFor(async () => expect(await f.store.readRecord(f.session.id)).toMatchObject({
    status: outcome === "succeeded" ? "idle" : outcome, providerStopProof: { runId: f.runId },
  }));
  await f.manager.shutdown();
  f.provider.installationId = "replacement-installation";
  const { manager, store } = f.makeManager();
  const authorizations = f.authorizations.length, controls = f.controls.length;
  await expect(manager.deleteSession(f.session.id, "another-owner", f.credential)).rejects.toMatchObject({ code: "session_not_found" });
  await expect(manager.deleteSession(f.session.id, f.owner, f.credential)).resolves.toBe(true);
  expect(await store.readRecord(f.session.id)).toBeNull();
  expect(f.authorizations).toHaveLength(authorizations);
  expect(f.controls).toHaveLength(controls);
});

it("uses retained physical closure for Stop and Delete when the original provider is unavailable", async () => {
  const f = await fixture();
  f.complete(f.runId);
  await vi.waitFor(async () => expect((await f.store.readRecord(f.session.id))?.providerStopProof?.runId).toBe(f.runId));
  await f.manager.shutdown();
  const { manager, store } = f.makeManager();
  await manager.refreshSessionCredentials(f.session.id, f.owner, f.credential);
  const before = await store.readProviderExecution(f.session.id);
  const reads = vi.spyOn(AgentClient.prototype, "run").mockRejectedValue(
    new AgentApiError("provider_unavailable", "The provider installation changed.", 503));
  await expect(manager.cancelSession(f.session.id)).resolves.toBe(false);
  expect(await store.readProviderExecution(f.session.id)).toEqual(before);
  const calls = reads.mock.calls.length;
  await expect(manager.deleteSession(f.session.id, f.owner, f.credential)).resolves.toBe(true);
  expect(reads).toHaveBeenCalledTimes(calls);
  expect(f.controls).toEqual([]);
  expect(await store.readRecord(f.session.id)).toBeNull();
});

it("retains the original terminal proof across restart and applies retention without owner sign-in", async () => {
  const f = await fixture();
  f.complete(f.runId);
  await vi.waitFor(async () => expect((await f.store.readRecord(f.session.id))?.providerStopProof?.runId).toBe(f.runId));
  await f.manager.shutdown();
  f.provider.installationId = "replacement-installation";
  const { manager, store } = f.makeManager();
  const authorizations = f.authorizations.length;
  expect(await manager.sweepRetention(new Date("2100-01-01T00:00:00Z"), f.session.id)).toEqual([f.session.id]);
  expect(f.authorizations).toHaveLength(authorizations);
  expect(f.controls).toEqual([]);
  expect(await store.readRecord(f.session.id)).toBeNull();
});

it.each(["control", "continuation", "snapshot reservation", "admission"] as const)("retains a completed conversation with a pending %s after provider reinstall", async pending => {
  const f = await fixture();
  f.complete(f.runId);
  await vi.waitFor(async () => expect((await f.store.readRecord(f.session.id))?.providerStopProof?.runId).toBe(f.runId));
  await f.manager.shutdown();
  const state = (await f.store.readProviderExecution(f.session.id))!;
  const snapshot = state.run!, requestId = randomUUID();
  if (pending === "control") {
    const request = prepareAgentControl(f.runId, { command: "predictions", enabled: false, requestId,
      expectedGeneration: snapshot.generation, expectedRevision: snapshot.revision });
    state.mutations = { [request.bodyHash]: request };
  } else if (pending === "continuation") {
    state.continuations = { [requestId]: { requestId, sourceRunId: f.runId, state: "awaiting_authorization",
      run: { provider: snapshot.ref.provider, id: randomUUID() }, input: state.lastRunInput!.input } };
  } else if (pending === "snapshot reservation") {
    snapshot.pendingContinuations = [{ requestId, state: "pending", run: { provider: snapshot.ref.provider, id: randomUUID() } }];
  } else {
    const record = (await f.store.readRecord(f.session.id))!;
    record.sourceAdmission = { clientRequestId: requestId, previousProviderRunId: f.runId, runId: randomUUID(), state: "dispatching" };
    await f.store.saveRecord(record);
  }
  await f.store.saveProviderExecution(f.session.id, state);
  f.provider.installationId = "replacement-installation";
  const { manager, store } = f.makeManager();
  await expect(manager.deleteSession(f.session.id, f.owner, f.credential)).rejects.toMatchObject({ code: "provider_changed" });
  expect(await store.readRecord(f.session.id)).toBeTruthy();
  expect(await store.readProviderExecution(f.session.id)).toMatchObject(state);
  expect(f.controls).toEqual([]);
});

it("keeps a confirmed chat hidden across provider loss and Harness restart, then finishes without the browser", async () => {
  const f = await fixture();
  const sibling = await f.manager.createSession({ createdBy: f.owner });
  await f.interrupt();
  f.behavior.cancel = "unavailable";
  const requestId = randomUUID();
  expect(await f.manager.confirmSessionRemoval(f.session.id, "another-owner", requestId)).toBe(false);
  expect(await f.manager.confirmSessionRemoval(f.session.id, f.owner, requestId, f.credential)).toBe(true);
  expect(await f.manager.getSession(f.session.id)).toBeNull();
  expect(await f.manager.listSessions()).toEqual([expect.objectContaining({ id: sibling.id })]);
  expect(f.manager.removalStatus(f.session.id, "another-owner")).toBeUndefined();
  await vi.waitFor(() => expect(f.manager.removalStatus(f.session.id, f.owner)).toMatchObject({ state: "pending", reason: "exit_unconfirmed", requestId }));
  await f.manager.shutdown();
  const next = f.makeManager();
  expect(await next.manager.confirmSessionRemoval(f.session.id, f.owner, randomUUID())).toBe(true);
  f.emit(f.runId, "message.completed", { messageId: "late", text: "Late provider delivery" });
  expect(await next.store.readEvents(f.session.id)).toEqual([]);
  f.behavior.cancel = "confirmed";
  f.behavior.snapshotIssue = "denied";
  await vi.waitFor(() => {
    next.manager.wakeRemovalCleanup();
    expect(next.manager.removalStatus(f.session.id, f.owner)).toMatchObject({ state: "removed", requestId });
  }, { timeout: 5000, interval: 50 });
  expect(f.requests.some(request => request.path.endsWith(`/runs/${f.runId}/closure`))).toBe(true);
  expect(f.requests.filter(request => request.path.endsWith("/agent/cleanup/token")).every(request => request.userToken === null)).toBe(true);
  expect(await next.store.readRecord(sibling.id)).not.toBeNull();
  expect(f.starts).toHaveLength(1);
});

it("probes a busy context once and replays every admission with the same removal request", async () => {
  const f = await fixture();
  f.complete(f.runId);
  await vi.waitFor(async () => expect((await f.store.readRecord(f.session.id))?.providerStopProof?.runId).toBe(f.runId));
  await f.manager.postMessage(f.session.id, "Second input", f.credential);
  const request = randomUUID();
  const discard = vi.spyOn(AgentClient.prototype, "discardDelivery")
    .mockRejectedValueOnce(new AgentApiError("native_context_busy", "Inventory unavailable.", 409));
  await f.manager.confirmSessionRemoval(f.session.id, f.owner, request, f.credential);
  await vi.waitFor(() => expect(f.manager.removalStatus(f.session.id, f.owner)?.reason).toBe("native_context_busy"));
  expect(discard).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => {
    f.manager.wakeRemovalCleanup();
    expect(f.manager.removalStatus(f.session.id, f.owner)?.state).toBe("removed");
  }, { timeout: 5000 });
  expect(discard.mock.calls.slice(1).map(([id]) => id)).toEqual(f.starts.map(start => start.runId));
  expect(discard.mock.calls.every(([, id]) => id === request)).toBe(true);
});

it("tries every admission on first loss, then probes the unavailable provider once per job", async () => {
  const f = await fixture();
  f.complete(f.runId);
  await vi.waitFor(async () => expect((await f.store.readRecord(f.session.id))?.providerStopProof?.runId).toBe(f.runId));
  await f.manager.postMessage(f.session.id, "Second input", f.credential);
  const request = randomUUID();
  const unavailable = new AgentApiError("provider_unavailable", "Offline", 503);
  const discard = vi.spyOn(AgentClient.prototype, "discardDelivery")
    .mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
  await f.manager.confirmSessionRemoval(f.session.id, f.owner, request, f.credential);
  await vi.waitFor(() => expect(f.manager.removalStatus(f.session.id, f.owner)?.reason).toBe("provider_unavailable"));
  expect(discard).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => {
    f.manager.wakeRemovalCleanup();
    expect(f.manager.removalStatus(f.session.id, f.owner)?.state).toBe("removed");
  }, { timeout: 7000 });
  const [first, second] = f.starts;
  expect(discard.mock.calls.map(([id]) => id)).toEqual([
    first!.runId, second!.runId, first!.runId, first!.runId, second!.runId,
  ]);
  expect(discard.mock.calls.every(([, id]) => id === request)).toBe(true);
}, 12_000);

it("erases the local payload and other deliveries before an unavailable original delivery retries after restart", async () => {
  const f = await fixture();
  f.complete(f.runId);
  await vi.waitFor(async () => expect((await f.store.readRecord(f.session.id))?.providerStopProof?.runId).toBe(f.runId));
  await f.manager.postMessage(f.session.id, "Second immutable input", f.credential);
  const second = f.starts[1]!.runId, request = randomUUID();
  const originalDiscard = AgentClient.prototype.discardDelivery;
  let originalAvailable = false;
  const discard = vi.spyOn(AgentClient.prototype, "discardDelivery").mockImplementation(function (this: AgentClient, run, id, options) {
    if (run === f.runId && !originalAvailable) return Promise.reject(new AgentApiError("provider_unavailable", "Original delivery is offline.", 503));
    return originalDiscard.call(this, run, id, options);
  });
  await f.manager.confirmSessionRemoval(f.session.id, f.owner, request, f.credential);
  await vi.waitFor(() => expect(f.manager.removalStatus(f.session.id, f.owner)).toMatchObject({
    localErased: true, state: "pending", reason: "provider_unavailable", requestId: request,
  }));
  await expect(stat(path.join(f.store.dataDir, "sessions", f.session.id))).rejects.toMatchObject({ code: "ENOENT" });
  expect(discard.mock.calls.filter(([run]) => run === second)).toHaveLength(1);
  await f.manager.shutdown();
  const next = f.makeManager(); originalAvailable = true;
  await vi.waitFor(() => {
    next.manager.wakeRemovalCleanup();
    expect(next.manager.removalStatus(f.session.id, f.owner)?.state).toBe("removed");
  }, { timeout: 5000 });
  expect(discard.mock.calls.filter(([run]) => run === second)).toHaveLength(1);
  expect(discard.mock.calls.every(([, id]) => id === request)).toBe(true);
  expect(f.starts).toHaveLength(2);
});

it("continues an ordinary chat after agent Stop and records later writer closure against only the original attempt", async () => {
  const f = await fixture(undefined, true);
  f.update(f.runId, { writerScopeClosed: false });
  await vi.waitFor(async () => expect((await f.store.readProviderExecution(f.session.id))?.run?.writerScopeClosed).toBe(false));
  const firstObservation = (await f.manager.getSession(f.session.id))!.agentRunId!;
  const observed = (id: string) => f.manager.observations.change(state => state.runs.find(run => run.id === id));
  expect(await observed(firstObservation)).toMatchObject({ stopConfirmed: false, writerScopeClosed: false });

  f.behavior.cancel = "unresolved";
  expect(await f.manager.cancelSession(f.session.id, f.credential)).toBe(true);
  expect(await observed(firstObservation)).toMatchObject({ stopConfirmed: true, writerScopeClosed: false });
  expect(f.manager.isProviderStopUnconfirmed((await f.manager.getSession(f.session.id))!)).toBe(false);
  await expect(f.manager.postMessage(f.session.id, "Ordinary follow-up", f.credential, [], {
    actorUserId: f.owner, clientRequestId: randomUUID(),
  })).resolves.toMatchObject({ state: "accepted" });
  const second = f.starts.at(-1)!;
  expect(second.runId).not.toBe(f.runId);
  expect(second.sessionId).toBe(f.starts[0]!.sessionId);
  await vi.waitFor(async () => expect((await f.manager.getSession(f.session.id))?.agentRunId).not.toBe(firstObservation));

  f.update(f.runId, { writerScopeClosed: true });
  await vi.waitFor(async () => expect((await observed(firstObservation))?.writerScopeClosed).toBe(true));
  const secondObservation = (await f.manager.getSession(f.session.id))!.agentRunId!;
  expect((await observed(secondObservation))?.writerScopeClosed).toBeUndefined();
});

it("removes a confirmed chat after agent Stop with unresolved tool effects and no retirement control", async () => {
  const f = await fixture();
  f.capabilities.capabilities = f.capabilities.capabilities.filter(value => value !== "runs.retire");
  f.behavior.cancel = "unresolved";
  expect(await f.manager.confirmSessionRemoval(f.session.id, f.owner, randomUUID(), f.credential)).toBe(true);
  expect(await f.manager.getSession(f.session.id)).toBeNull();
  await vi.waitFor(() => expect(f.manager.removalStatus(f.session.id, f.owner)?.state).toBe("removed"));
  expect(f.controls.map(control => control.path)).toEqual([`/runs/${f.runId}/stop`]);
  expect(await f.store.readRecord(f.session.id)).toBeNull();
  expect(f.starts).toHaveLength(1);
});

it("deletes through confirmed Stop when the original provider lacks retirement support", async () => {
  const f = await fixture(); await f.interrupt();
  f.capabilities.capabilities = f.capabilities.capabilities.filter(value => value !== "runs.retire");
  expect(await f.manager.deleteSession(f.session.id, f.owner, f.credential)).toBe(true);
  expect(f.controls.map(control => control.input.command ?? "cancel")).toEqual(["cancel"]);
});

it("removes a session when provider reads fail after its Stop was confirmed", async () => {
  const core = new DevelopmentClient("http://core.invalid", "unrelated.consumer", "fixture-service");
  vi.spyOn(core, "call").mockResolvedValue({});
  const f = await fixture(core);
  const retention = vi.spyOn(core, "retention").mockImplementation(async () => {
    expect(f.snapshot(f.runId)).toMatchObject({ state: "cancelled", stopConfirmed: true });
    f.behavior.snapshotIssue = "timeout";
    return { kind: "chat", workflow: null, resourcesFinished: true };
  });

  await expect(f.manager.deleteSession(f.session.id, f.owner, f.credential)).resolves.toBe(true);
  expect(retention).toHaveBeenCalledOnce();
  expect(f.controls.filter(control => control.path.endsWith("/stop"))).toHaveLength(1);
  expect(await f.store.readRecord(f.session.id)).toBeNull();
});

it("keeps the physical payload while a run has unverified exit", async () => {
  const f = await fixture(); await f.interrupt(); f.behavior.cancel = "unavailable";
  await expect(f.manager.deleteSession(f.session.id, f.owner, f.credential)).rejects.toMatchObject({ code: "exit_unconfirmed" });
  expect(f.controls.filter(control => control.input.command === "retire")).toHaveLength(0);
  expect(f.controls.filter(control => control.path.endsWith("/stop"))).toHaveLength(1);
  expect((await f.store.readRecord(f.session.id))?.providerRetirement).toBeUndefined();
  expect((await f.store.readEvents(f.session.id)).some(event => event.text === "Original immutable input")).toBe(true);
});

it.each(["admitting", undefined] as const)("retains a separate Harness lease with %s stop evidence", async state => {
  const f = await fixture(); await f.interrupt();
  f.behavior.cancel = "unavailable";
  const existing = (await f.manager.getSession(f.session.id))!;
  existing.developmentLease = randomUUID();
  existing.developmentLeaseState = state;
  await f.store.saveRecord(existing);
  await f.manager.shutdown();
  const { manager } = f.makeManager();
  await expect(manager.deleteSession(f.session.id, f.owner, f.credential)).rejects.toMatchObject({ code: "exit_unconfirmed" });
  expect(f.controls.map(control => control.input.command ?? "cancel")).toEqual(["cancel"]);
  expect((await f.store.readRecord(f.session.id))?.developmentLease).toBe(existing.developmentLease);
});
