import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { acquireAttemptScope, AttemptSupervisors, needsAttemptProcess, needsSupervisor } from "./attempt-supervisor.js";
import { ProviderController } from "./controller.js";
import type { ProviderAuthority } from "./core.js";
import { maintainDecisions } from "./decision-continuation.js";
import { ProviderStore, type RunRecord, type VerifiedOperation } from "./store.js";
import { fixtureCapabilities } from "./test-support/provider.js";

const provider = { appId: "fixture.provider", installationId: "test", key: "default" };
const owner: VerifiedOperation = { userId: "user", principalId: "actor", callerAppId: "chat", callerInstallation: "test",
  operation: "runs.start", provider, admissionRef: "original" };
const close: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of close.splice(0).reverse()) await dispose();
});

async function fixture() {
  const data = await mkdtemp(path.join(os.tmpdir(), "idle-decisions-"));
  const store = new ProviderStore(path.join(data, "agent-sessions"), provider);
  await store.initialize();
  const client = {
    get: vi.fn(async (id: string) => ({ id, state: "pending" })),
    withdraw: vi.fn(async () => ({})), acknowledge: vi.fn(async () => ({})),
  };
  const authority = { decisions: () => client } as unknown as ProviderAuthority;
  const erase = vi.fn();
  const controller = new ProviderController(store, authority, { eraseNativeContext: erase } as never, fixtureCapabilities);
  const driver = new AttemptSupervisors(store, data);
  controller.driver = driver;
  const poll = vi.fn((record: RunRecord) => maintainDecisions(store, controller, authority, record));
  close.push(async () => { await controller.close(); store.history.close(); await rm(data, { recursive: true, force: true }); });
  async function seed() {
    const sid = randomUUID(), id = randomUUID(), coreId = randomUUID();
    const configuration = { connection: { id: "fixture", revision: "1" } };
    await store.create(sid, owner, "{}", { configuration }, { configuration, digest: "fixture", resolvedSkills: [] });
    const session = await store.load(sid), run = store.makeRun(session, id, owner, "{}", {
      expectedSessionRevision: "1", configurationRevision: "1", continuation: "start", input: { text: "Question" },
    });
    session.runs[id] = run;
    run.snapshot.state = "succeeded"; run.snapshot.phase = "terminal"; run.snapshot.stopConfirmed = true;
    run.workspaceRelease = { state: "released", requestId: randomUUID() };
    run.snapshot.pending.push({ id: "question", kind: "question", revision: "1", delivery: "next_turn",
      questions: [{ id: "q", text: "Continue?", allowText: true }] });
    run.decisionLinks = { question: coreId };
    store.lifecycle(run);
    await store.save(session);
    return { sid, id, coreId, run };
  }
  return { store, client, controller, driver, poll, erase, seed };
}

it("recovers seven stopped questions without spawning children and skips unchanged rows between polls", async () => {
  const { store, client, driver, poll, seed } = await fixture();
  const rows = [];
  for (let i = 0; i < 7; i++) rows.push(await seed());
  const wake = vi.spyOn(driver as unknown as { wake(id: string): void }, "wake").mockImplementation(() => {});
  await driver.initialize(false, poll);
  await vi.waitFor(() => expect(client.get).toHaveBeenCalledTimes(7));
  await vi.waitFor(() => expect(driver["polling"].size).toBe(0));
  const load = vi.spyOn(store, "load");
  await driver["reconcile"]();
  expect(load).not.toHaveBeenCalled();
  expect(wake).not.toHaveBeenCalled();
  expect(store.occupiedSlots()).toBe(0);
  const { session, record } = await store.run(rows[0]!.id);
  expect(needsSupervisor(record)).toBe(true);
  expect(needsAttemptProcess(record)).toBe(false);
  record.workspaceRelease!.state = "pending";
  await store.save(session);
  await driver["reconcile"]();
  expect(wake).toHaveBeenCalledExactlyOnceWith(rows[0]!.id, record.snapshot.generation);
});

it("respects an older supervisor's lock and retries after a Core outage without losing the question", async () => {
  const { store, client, driver, poll, seed } = await fixture();
  await driver.initialize(false, poll);
  const { id } = await seed();
  const held = acquireAttemptScope(driver.directory, id)!;
  try { await driver["reconcile"](); expect(poll).not.toHaveBeenCalled(); } finally { held.close(); }
  const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now + 16_000);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  client.get.mockRejectedValueOnce(new Error("offline"));
  await driver["reconcile"]();
  await vi.waitFor(() => expect(driver["polling"].size).toBe(0));
  expect((await store.run(id)).record.snapshot.pending).toHaveLength(1);
  clock.mockReturnValue(now + 32_000);
  await driver["reconcile"]();
  await vi.waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
});

it.each(["expired", "withdrawn", "stale"])("settles a %s decision only if it still names the same question", async state => {
  const { store, client, poll, seed } = await fixture();
  const { id, coreId, run } = await seed();
  client.get.mockResolvedValueOnce({ id: randomUUID(), state }).mockResolvedValueOnce({ id: coreId, state });
  await poll(run);
  expect((await store.run(id)).record.snapshot.pending).toHaveLength(1);
  await poll(run);
  const { record } = await store.run(id);
  expect(record.snapshot.pending).toEqual([]);
  expect(record.snapshot.decisions?.[0]?.state).toBe("superseded");
  expect(record.snapshot.state).toBe("succeeded");
  expect(await store.recordsDue()).toEqual([]);
  expect(client.withdraw).not.toHaveBeenCalled();
});

it.each(["rejected", "superseded", "unknown", "applied"] as const)("checks %s responses before expiring a question", async state => {
  const { store, client, poll, seed } = await fixture();
  const { id, coreId } = await seed();
  const { session, record } = await store.run(id), requestId = randomUUID();
  record.controls[requestId] = { hash: "response", decisionId: "question", receipt: {
    requestId, generation: record.snapshot.generation, revision: "1", run: record.snapshot.ref, state,
  } };
  await store.save(session);
  client.get.mockResolvedValueOnce({ id: coreId, state: "expired" });
  await poll(record);
  expect((await store.run(id)).record.snapshot.pending).toHaveLength(state === "rejected" || state === "superseded" ? 0 : 1);
});

it("closes a parked run only when the last unanswered question expires", async () => {
  const { store, client, poll, seed } = await fixture();
  const { id, coreId } = await seed();
  const { session, record } = await store.run(id);
  record.snapshot.phase = "parked";
  record.snapshot.state = "waiting_for_input";
  record.snapshot.pending.push({ ...record.snapshot.pending[0]!, id: "another" });
  const another = randomUUID();
  record.decisionLinks!.another = another;
  await store.save(session);
  client.get.mockResolvedValueOnce({ id: coreId, state: "expired" });
  await poll(record);
  const fresh = await store.run(id);
  expect(fresh.record.snapshot.phase).toBe("parked");
  expect(fresh.record.snapshot.pending).toHaveLength(1);
  client.get.mockResolvedValueOnce({ id: another, state: "expired" });
  await poll(fresh.record);
  expect((await store.run(id)).record.snapshot).toMatchObject({ phase: "terminal", state: "cancelled", pending: [] });
  expect(await store.recordsDue()).toEqual([]);
});

it("persists one reply and waits for fresh authorization without running the native agent", async () => {
  const { store, client, controller, poll, seed } = await fixture();
  const { id, coreId, run } = await seed();
  const answer = { id: coreId, state: "answered", resolution: { revision: 2, answers: { q: { text: "yes" } } },
    continuation: { state: "blocked", reason: "missing_authority", revision: 1 } };
  client.get.mockResolvedValue(answer);
  const respond = vi.spyOn(controller, "respond");
  await poll(run);
  const { record } = await store.run(id);
  expect(Object.values(record.controls)[0]?.receipt.continuation?.state).toBe("awaiting_authorization");
  const save = vi.spyOn(store, "save");
  await poll(record);
  expect(respond).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
  expect(needsAttemptProcess(record)).toBe(false);
});

it("covers a superseded reservation with its original attempt during confirmed removal", async () => {
  const { store, controller, poll, erase, seed } = await fixture();
  const { sid, id, run } = await seed();
  const input = { requestId: randomUUID(), expectedGeneration: run.snapshot.generation, expectedRevision: run.snapshot.revision,
    decisionId: "question", decisionRevision: "1", response: { kind: "question" as const, answers: { q: "yes" } } };
  const receipt = await controller.respond(id, input, JSON.stringify(input), { ...owner, operation: "runs.respond" });
  expect(receipt.continuation?.state).toBe("awaiting_authorization");
  controller.storageNativeGate = async action => ({ acquired: true, value: await action() });
  const actor = { ...owner, cleanupOnly: true, operation: "runs.discard", sessionId: sid, runId: id };
  const request = randomUUID();
  await expect(controller.discardDelivery(id, request, actor, true)).rejects.toMatchObject({ code: "discard_pending" });
  await controller.cancel(id, { requestId: id }, "{}", { ...actor, operation: "runs.cancel" });
  await poll((await store.run(id)).record);
  await expect(controller.discardDelivery(id, request, actor, true)).resolves.toMatchObject({ nativeContextDeleted: true });
  expect(erase).toHaveBeenCalledOnce();
});

it("asks the original consumer to stop a pending question before probing context removal", async () => {
  const { store, client, controller, poll, erase, seed } = await fixture();
  const { sid, id, coreId } = await seed();
  const gate = vi.fn(async () => ({ acquired: false as const }));
  controller.storageNativeGate = gate;
  const actor = { ...owner, cleanupOnly: true, operation: "runs.discard", sessionId: sid, runId: id };
  const request = randomUUID();
  await expect(controller.discardDelivery(id, request, { ...actor, admissionRef: "other" }, true)).rejects.toMatchObject({ code: "permission_denied" });
  await expect(controller.discardDelivery(id, request, actor, true)).rejects.toMatchObject({ code: "discard_pending" });
  expect(gate).not.toHaveBeenCalled();
  expect((await store.run(id)).record.snapshot.pending).toHaveLength(1);
  await controller.cancel(id, { requestId: id }, "{}", { ...actor, operation: "runs.cancel" });
  await poll((await store.run(id)).record);
  expect(client.withdraw).toHaveBeenCalledWith(coreId, expect.anything());
  expect(await store.recordsDue()).toEqual([]);
  await expect(controller.discardDelivery(id, request, actor, true)).rejects.toMatchObject({ code: "native_context_busy" });
  expect(gate).toHaveBeenCalledTimes(1);
  expect(erase).not.toHaveBeenCalled();
});
