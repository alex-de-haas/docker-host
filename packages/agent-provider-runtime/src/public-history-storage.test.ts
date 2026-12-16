import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ProviderController } from "./controller.js";
import { fixtureCapabilities } from "./test-support/provider.js";
import { ProviderStore, type VerifiedOperation } from "./store.js";

const provider = { appId: "fixture.provider", installationId: "installation", key: "default" };
const actor: VerifiedOperation = { userId: "owner", principalId: "owner", callerAppId: "fixture.consumer",
  callerInstallation: "original-consumer", operation: "runs.start", admissionRef: "private-admission", provider };
const directories: string[] = [];
const stores: ProviderStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.history.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function open(directory?: string) {
  if (!directory) {
    directory = await mkdtemp(path.join(os.tmpdir(), "provider-public-history-"));
    directories.push(directory);
  }
  const store = new ProviderStore(directory, provider);
  await store.initialize();
  stores.push(store);
  return store;
}

async function start(store: ProviderStore) {
  const id = randomUUID(), runId = randomUUID(), configuration = { connection: { id: "connection", revision: "1" } };
  await store.create(id, actor, "original session", { configuration }, { configuration, digest: "a".repeat(64), resolvedSkills: [] });
  const session = await store.load(id, actor);
  const run = store.makeRun(session, runId, actor, "original run");
  session.runs[runId] = run;
  store.lifecycle(run);
  await store.save(session);
  return { session, run, runId };
}

function payloadCopies(store: ProviderStore, text: string) {
  return store.history.database(db => {
    const row = db.prepare(`SELECT
      (SELECT COUNT(*) FROM history_facts WHERE instr(body, ?) > 0) AS delivery,
      (SELECT COUNT(*) FROM public_replay WHERE instr(body, ?) > 0) AS replay,
      (SELECT COUNT(*) FROM execution_runs WHERE instr(body, ?) > 0) AS runs`).get(text, text, text)!;
    return { delivery: Number(row.delivery), replay: Number(row.replay), runs: Number(row.runs) };
  });
}

it("stores the same public event once for live replay and installation delivery across a failed commit and retry", async () => {
  const store = await open(), { session, run, runId } = await start(store);
  const before = store.history.currentBoundary(actor);
  const text = randomUUID();
  const event = store.emit(run, "message.delta", { messageId: "answer", text });
  store.history.database(db => db.exec("CREATE TRIGGER fail_delivery BEFORE INSERT ON history_facts BEGIN SELECT RAISE(ABORT, 'I/O error'); END"));
  await expect(store.save(session)).rejects.toMatchObject({ code: "storage_unavailable" });
  expect(store.history.page(actor, before).observations).toHaveLength(0);
  expect((await store.run(runId)).record.snapshot.lastSequence).not.toBe(event.sequence);
  store.history.database(db => db.exec("DROP TRIGGER fail_delivery"));
  await store.save(session);
  await store.save(session);

  const reopened = await open(store.directory);
  const page = reopened.history.page(actor, before);
  expect(page.observations.map(row => row.item)).toEqual([{ kind: "event", event, cursor: run.snapshot.cursor }]);
  const record = (await reopened.run(runId, actor)).record;
  expect(reopened.replayAfter(record, "1", 1)).toEqual([event]);
  expect(reopened.replayAfter(record, "0", 1)[0]?.data.snapshot).toHaveProperty("admissionRef", actor.admissionRef);
  expect(reopened.history.page(actor).observations[0]!.item).not.toHaveProperty("event.data.snapshot.admissionRef");
  expect(payloadCopies(reopened, text)).toEqual({ delivery: 1, replay: 0, runs: 0 });
  const body = reopened.history.database(db => db.prepare("SELECT body FROM execution_runs WHERE id=?").get(runId)!.body);
  expect(JSON.parse(String(body))).not.toHaveProperty("events");
});

it("reclaims payloads after their last replay or delivery reader releases them", async () => {
  const store = await open(), { session, run, runId } = await start(store);
  const text = randomUUID(), first = store.emit(run, "message.delta", { messageId: "answer", text });
  for (let i = 0; i < 256; i++) store.emit(run, "message.delta", { messageId: "answer", text: "x" });
  const lastText = randomUUID();
  store.emit(run, "message.delta", { messageId: "answer", text: lastText });
  await store.save(session);
  const page = store.history.states(actor), state = page.sessions[0]!;
  store.history.acknowledgeThrough(actor, session.id, state.epoch, state.head);
  expect(() => store.history.range(actor, page.through, session.id, state.epoch, 2, 2, 1))
    .toThrowError(expect.objectContaining({ code: "history_range_unavailable" }));
  const reopened = await open(store.directory);
  const loaded = await reopened.run(runId, actor);
  expect(loaded.record.events.find(event => event.sequence === first.sequence)).toEqual(first);
  expect(payloadCopies(reopened, text)).toEqual({ delivery: 0, replay: 1, runs: 0 });
  expect(payloadCopies(reopened, lastText)).toEqual({ delivery: 1, replay: 0, runs: 0 });
  const checkpoint = loaded.record.snapshot;
  checkpoint.state = "succeeded"; checkpoint.phase = "terminal"; checkpoint.stopConfirmed = true;
  reopened.lifecycle(loaded.record);
  const past = new Date(Date.now() - 8 * 86400000).toISOString();
  loaded.record.completedAt = past; checkpoint.observedAt = past;
  await reopened.save(loaded.session);
  await reopened.pruneReplay(runId, actor);
  expect((await reopened.run(runId, actor)).record.firstSequence).toBe(String(BigInt(checkpoint.lastSequence) + 1n));
  expect(payloadCopies(reopened, text)).toEqual({ delivery: 0, replay: 0, runs: 0 });
  expect(payloadCopies(reopened, lastText)).toEqual({ delivery: 1, replay: 0, runs: 0 });
  const tail = reopened.history.states(actor);
  expect(reopened.history.range(actor, tail.through, session.id, state.epoch, state.head, state.head, 1).observations).toHaveLength(1);

  const cleanup = { ...actor, operation: "runs.discard", cleanupOnly: true, runId, sessionId: session.id };
  const request = randomUUID();
  const controller = new ProviderController(reopened, {} as never, {} as never, fixtureCapabilities);
  const receipt = await controller.discardDelivery(runId, request, cleanup);
  expect(receipt.state).toBe("discarded");
  expect(await controller.discardDelivery(runId, request, cleanup)).toEqual(receipt);
  expect(payloadCopies(reopened, lastText)).toEqual({ delivery: 0, replay: 0, runs: 0 });
});

it("migrates inline replay with an already-reclaimed delivery fact without republishing acknowledged positions", async () => {
  const store = await open(), { session, run, runId } = await start(store);
  const reclaimed = store.emit(run, "message.delta", { messageId: "answer", text: randomUUID() });
  for (let i = 0; i < 256; i++) store.emit(run, "message.delta", { messageId: "answer", text: "x" });
  const retained = store.emit(run, "message.delta", { messageId: "answer", text: randomUUID() });
  const requestId = randomUUID();
  const receipt = { requestId, state: "accepted", run: run.snapshot.ref, revision: run.snapshot.revision };
  const accepted = store.emit(run, "control.updated", { requestId, receipt });
  await store.save(session);
  const states = store.history.states(actor), state = states.sessions[0]!;
  store.history.acknowledgeThrough(actor, session.id, state.epoch, state.head);
  const legacyEvents = structuredClone(run.events);
  legacyEvents.at(-1)!.data.receipt = { ...receipt, state: "applied" };
  store.history.database(db => {
    db.exec(`DROP TRIGGER IF EXISTS reject_inline_replay_insert;
      DROP TRIGGER IF EXISTS reject_inline_replay_update;
      DROP TABLE public_replay;`);
    db.prepare("UPDATE execution_runs SET body=json_set(body, '$.events', json(?)) WHERE id=?")
      .run(JSON.stringify(legacyEvents), runId);
  });
  const recovered = await open(store.directory);
  const recoveredRun = (await recovered.run(runId, actor)).record;
  expect(recoveredRun.events).toEqual(legacyEvents);
  expect(recovered.replayAfter(recoveredRun, "9", 2)).toEqual(legacyEvents.slice(9, 11));
  expect(recovered.history.states(actor)).toEqual(states);
  const delivery = recovered.history.range(actor, states.through, session.id, state.epoch, state.head, state.head, 1);
  expect(delivery.observations[0]!.item).toMatchObject({ kind: "event", event: accepted });
  expect(recovered.history.page(actor, states.through).observations).toEqual([]);
  expect(payloadCopies(recovered, String(reclaimed.data.text))).toEqual({ delivery: 0, replay: 1, runs: 0 });
  expect(payloadCopies(recovered, String(retained.data.text))).toEqual({ delivery: 1, replay: 0, runs: 0 });
  recovered.history.database(db => {
    const inline = JSON.stringify({ events: legacyEvents });
    expect(() => db.prepare("INSERT INTO execution_runs(id,session,due,body) VALUES(?,?,0,?)")
      .run(randomUUID(), session.id, inline)).toThrow(/outdated provider/);
    expect(() => db.prepare("UPDATE execution_runs SET body=? WHERE id=?").run(inline, runId)).toThrow(/outdated provider/);
    expect(db.prepare("SELECT id,json_type(body,'$.events') AS inline FROM execution_runs").all()).toEqual([{ id: runId, inline: null }]);
  });
  const again = await open(store.directory);
  expect((await again.run(runId, actor)).record.events).toEqual(legacyEvents);
  expect(again.history.states(actor)).toEqual(states);
});

it("retires the replay index on installation replacement without copying replay into the archive", async () => {
  const store = await open(), { session, run, runId } = await start(store);
  const marker = randomUUID();
  store.emit(run, "message.delta", { messageId: "answer", text: marker });
  run.snapshot.state = "succeeded"; run.snapshot.phase = "terminal"; run.snapshot.stopConfirmed = true;
  store.lifecycle(run);
  await store.save(session);
  await store.archiveInstallation(session);
  session.runs = {};
  await store.save(session);
  const archive = store.history.database(db => db.prepare("SELECT body FROM archived_sessions WHERE id=?").get(session.id));
  expect(archive).toBeDefined();
  expect(String(archive!.body)).not.toContain(marker);
  expect(store.history.database(db => db.prepare("SELECT 1 FROM public_replay WHERE run=?").get(runId))).toBeUndefined();
  expect(payloadCopies(store, marker)).toEqual({ delivery: 1, replay: 0, runs: 0 });
});
