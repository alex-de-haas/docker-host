import { fixtureCapabilities } from "./test-support/provider.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { AgentClient, prepareAgentCancel } from "@hosty-sdk/app/agent/client";
import type { AgentAuthorizationRequest, AgentRunInput, AgentSessionCreate } from "@hosty-sdk/app/agent";
import type { AgentConnections } from "./internal/connections/registry.js";
import type { ProviderAuthority } from "./core.js";
import { ProviderController, type ExecutionDriver } from "./controller.js";
import { ProviderStore, bytesHash, type VerifiedOperation } from "./store.js";
import { AttachmentStore } from "./attachments.js";
import { agentRoutes, json } from "./server.js";
import { projectEvent, projectReceipt } from "./projection.js";
import { readyOutput } from "./internal/harness/output.js";
import { WorkerJournal } from "./internal/worker/journal.js";


const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const provider = { appId: "third.party.agent", installationId: "opaque-provider-installation", key: "independent" };
const actor: VerifiedOperation = { userId: "user", principalId: "original-principal", callerAppId: "unrelated.consumer", callerInstallation: "consumer-installation", admissionRef: "admission-ref", operation: "runs.start", provider };
const configuration = { connection: { id: "connection", revision: "1" }, skills: [{ skillId: "f".repeat(64) }] };
const create: AgentSessionCreate = { configuration };
const input = (revision: string): AgentRunInput => ({ expectedSessionRevision: revision, configurationRevision: "1", continuation: "start", input: { text: "Hello" } });
async function fixture(capacity = 4, sessionId: string = randomUUID()) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hosty-provider-test-")); directories.push(dir); const skillsPath = path.join(dir, "skills"); await mkdir(skillsPath);
  const store = new ProviderStore(path.join(dir, "sessions"), provider); await store.initialize();
  const authority = { skills: vi.fn(async () => ({ id: "a".repeat(64), path: skillsPath, digest: "a".repeat(64), skills: [] })), admit: vi.fn(), renew: vi.fn() } as unknown as ProviderAuthority;
  const connections = { binding: vi.fn(async () => ({ connectionId: "connection", connectionRevision: 1, harnessKind: "fixture-engine" })) } as unknown as AgentConnections;
  const controller = new ProviderController(store, authority, connections, fixtureCapabilities, capacity);
  const driver: ExecutionDriver = { start: vi.fn(async () => {}), cancel: vi.fn(async () => {}), respond: vi.fn(async () => {}), control: vi.fn(async () => {}), synchronize: vi.fn(async () => {}), close: vi.fn(async () => {}) }; controller.driver = driver;
  await controller.createSession(sessionId, create, JSON.stringify(create), actor);
  return { dir, store, authority, connections, controller, driver, sessionId };
}
it("requires a fresh configuration before launching native tools for a legacy Normal session", async () => {
  const { controller, driver } = await fixture();
  const sessionId = randomUUID();
  const oldCreate = { configuration: { ...configuration, approvalMode: "normal" as const } };
  await controller.createSession(sessionId, oldCreate, JSON.stringify(oldCreate), actor);
  const start = input("1");
  await expect(controller.startRun(sessionId, randomUUID(), start, JSON.stringify(start), actor))
    .rejects.toMatchObject({ code: "unsupported_capability" });
  expect(driver.start).not.toHaveBeenCalled();

  const change = { requestId: randomUUID(), expectedSessionRevision: "1", configuration };
  const session = await controller.configureSession(sessionId, change, JSON.stringify(change), actor);
  const updated = { ...input(session.revision), configurationRevision: session.configurationRevision };
  await controller.startRun(sessionId, randomUUID(), updated, JSON.stringify(updated), actor);
  expect(driver.start).toHaveBeenCalledOnce();
});

describe("attempt command interleavings", () => {
  // The small reference machine has two durable facts: first submission and monotonic stop intent.
  // Duplicates include lost HTTP replies, and each step uses a newly reopened provider database.
  for (const sequence of ["stop start start stop", "start stop start stop", "stop stop start", "start start stop"]) {
    it(sequence, async () => {
      const f = await fixture(), id = randomUUID(), command = input("1"), bytes = JSON.stringify(command);
      const stop = { requestId: randomUUID() };
      let submitted = false, stopped = false, dispatches = 0, generation: string | undefined;
      for (const operation of sequence.split(" ")) {
        const store = new ProviderStore(f.store.directory, provider);
        await store.initialize();
        const controller = new ProviderController(store, f.authority, f.connections, fixtureCapabilities, 4);
        controller.driver = f.driver;
        if (operation === "start") {
          const snapshot = await controller.startRun(f.sessionId, id, command, bytes, actor);
          if (!submitted && !stopped) dispatches++;
          submitted = true;
          if (generation) expect(snapshot.generation).toBe(generation);
          generation = snapshot.generation;
          if (!dispatches) expect(snapshot).toMatchObject({ state: "cancelled", stopConfirmed: true });
        } else {
          const receipt = await controller.cancel(id, stop, JSON.stringify(stop), actor);
          stopped = true;
          if (generation) expect(receipt.generation).toBe(generation);
          generation = receipt.generation;
          if (!dispatches) expect(receipt.state).toBe("applied");
        }
        expect(f.driver.start).toHaveBeenCalledTimes(dispatches);
        expect(store.occupiedSlots()).toBe(dispatches);
      }
    });
  }
  it("can close an authorized but undelivered start by run ID without exposing a foreign writer", async () => {
    const f = await fixture(), id = randomUUID(), command = input("1"), bytes = JSON.stringify(command);
    const stop = { requestId: randomUUID() };
    await f.controller.cancel(id, stop, JSON.stringify(stop), { ...actor, userId: "foreign" });
    const binding = { ...actor, sessionId: f.sessionId, originalStartDigest: bytesHash(bytes) };
    const receipt = await f.controller.cancel(id, stop, JSON.stringify(stop), binding);
    expect(await f.controller.startRun(f.sessionId, id, command, bytes, actor)).toMatchObject({ generation: receipt.generation, state: "cancelled", stopConfirmed: true });
    expect(f.driver.start).not.toHaveBeenCalled();
    await expect(f.store.run(id, { ...actor, userId: "foreign" })).rejects.toMatchObject({ status: 404 });
    const other = randomUUID();
    await f.controller.cancel(other, stop, JSON.stringify(stop), { ...actor, userId: "foreign" });
    await f.controller.startRun(f.sessionId, other, command, bytes, actor);
    expect(f.driver.start).toHaveBeenCalledTimes(1);
  });
});

describe("independent provider admission", () => {
  it("creates durable metadata without starting an SDK and pins one immutable configuration", async () => {
    const f = await fixture(); expect(f.driver.start).not.toHaveBeenCalled(); expect(f.authority.admit).not.toHaveBeenCalled();
    const again = await f.controller.createSession(f.sessionId, create, JSON.stringify(create), actor);
    expect(again.nativeState).toBe("not_created"); expect(f.authority.skills).toHaveBeenCalledTimes(1);
    const restarted = new ProviderStore(f.store.directory, provider); await restarted.initialize(); expect((await restarted.load(f.sessionId, actor)).session).toEqual(again);
  });
  it("deduplicates exact run bytes before the busy/revision checks and rejects changed bytes", async () => {
    const f = await fixture(), runId = randomUUID(), command = input("1"), bytes = JSON.stringify(command);
    const first = await f.controller.startRun(f.sessionId, runId, command, bytes, actor);
    expect(await f.controller.startRun(f.sessionId, runId, command, bytes, actor)).toEqual(first);
    expect(f.driver.start).toHaveBeenCalledTimes(1);
    await expect(f.controller.startRun(f.sessionId, runId, command, bytes + " ", actor)).rejects.toMatchObject({ code: "request_conflict", status: 409 });
    await expect(f.controller.startRun(f.sessionId, randomUUID(), command, bytes, actor)).rejects.toMatchObject({ code: "session_busy" });
    await expect(f.store.run(runId, { ...actor, callerInstallation: "replacement" })).rejects.toMatchObject({ status: 404 });
    expect(first.cursor).toBe(f.store.cursor(first.generation, first.lastSequence));
    expect((await f.store.run(runId)).record.events.at(-1)?.data.snapshot).toEqual(first);
  });
  it("rolls back admission and capacity if history cannot commit, and admits the exact retry once", async () => {
    const f = await fixture(1), id = randomUUID(), command = input("1"), body = JSON.stringify(command);
    const cursor = f.store.history.page(actor).through;
    f.store.history.database(db => db.exec("CREATE TRIGGER fail_fact BEFORE INSERT ON history_facts BEGIN SELECT RAISE(ABORT,'disk full'); END"));
    await expect(f.controller.startRun(f.sessionId, id, command, body, actor)).rejects.toMatchObject({ code: "storage_unavailable" });
    await expect(f.store.run(id, actor)).rejects.toMatchObject({ code: "run_not_found" });
    expect(f.store.history.page(actor, cursor).observations).toEqual([]);
    expect(f.store.occupiedSlots()).toBe(0);
    expect(f.driver.start).not.toHaveBeenCalled();
    f.store.history.database(db => db.exec("DROP TRIGGER fail_fact"));
    const run = await f.controller.startRun(f.sessionId, id, command, body, actor);
    expect(await f.controller.startRun(f.sessionId, id, command, body, actor)).toEqual(run);
    expect(f.driver.start).toHaveBeenCalledOnce();
  });
  it("uses a changed installation limit for new admissions while preserving existing runs and exact retries", async () => {
    const { controller, driver, sessionId, store } = await fixture();
    let limit = 1;
    controller.connections.concurrencyLimit = { read: async () => limit, update: async value => { limit = value; } };
    const second = randomUUID(), third = randomUUID(), firstRun = randomUUID(), secondRun = randomUUID();
    for (const id of [second, third]) await controller.createSession(id, create, JSON.stringify(create), actor);
    const command = input("1"), bytes = JSON.stringify(command);
    await controller.startRun(sessionId, firstRun, command, bytes, actor);
    await expect(controller.startRun(second, secondRun, command, bytes, actor)).rejects.toMatchObject({ status: 409, code: "provider_busy" });
    limit = 2;
    const admitted = await controller.startRun(second, secondRun, command, bytes, actor);
    limit = 1;
    expect(await controller.startRun(second, secondRun, command, bytes, actor)).toEqual(admitted);
    await expect(controller.startRun(third, randomUUID(), command, bytes, actor)).rejects.toMatchObject({ code: "provider_busy" });
    expect(store.occupiedSlots()).toBe(2);
    expect(driver.start).toHaveBeenCalledTimes(2);
    expect(driver.cancel).not.toHaveBeenCalled();
  });
  it("a before-admission cancellation fences a delayed identical start without a native effect", async () => {
    const f = await fixture(), id = randomUUID(), command = input("1"), body = JSON.stringify(command);
    const cancel = { requestId: randomUUID(), fenceIfNotAdmitted: { sessionId: f.sessionId, startDigest: bytesHash(body) } };
    const receipt = await f.controller.cancel(id, cancel, JSON.stringify(cancel), actor);
    expect(receipt.state).toBe("applied");
    const delayed = await f.controller.startRun(f.sessionId, id, command, body, actor);
    expect(delayed).toMatchObject({ state: "cancelled", stopConfirmed: true,
      result: { status: "cancelled", error: { code: "run_not_admitted" } } });
    expect(f.driver.start).not.toHaveBeenCalled();
    expect((await f.store.load(f.sessionId)).session.activeRun).toBeNull();
  });
  it("keeps a healthy conversation writable while a different session's transaction fails", async () => {
    const f = await fixture(2), other = randomUUID(), command = input("1"), body = JSON.stringify(command);
    await f.controller.createSession(other, create, JSON.stringify(create), actor);
    f.store.history.database(db => db.exec("CREATE TRIGGER fail_one BEFORE INSERT ON execution_runs WHEN NEW.session='" + f.sessionId + "' BEGIN SELECT RAISE(ABORT,'locked'); END"));
    const id = randomUUID();
    await expect(f.controller.startRun(f.sessionId, id, command, body, actor)).rejects.toMatchObject({ code: "storage_unavailable" });
    const { client, close } = await httpClient(f);
    try {
      const attachment = await client.uploadAttachment(randomUUID(), Buffer.from("Independent attachment"), { mediaType: "text/plain" });
      const healthy = await client.startRun(other, randomUUID(), { ...command, input: { text: "another chat", attachments: [attachment] } });
      expect((await client.run(healthy.ref.id)).ref).toEqual(healthy.ref);
      await expect(client.run(id)).rejects.toMatchObject({ code: "run_not_found" });
      f.store.history.database(db => db.exec("DROP TRIGGER fail_one"));
      const admitted = await client.startRun(f.sessionId, id, command);
      expect(await client.startRun(f.sessionId, id, command)).toEqual(admitted);
      expect(f.store.occupiedSlots()).toBe(2);
      expect(f.driver.start).toHaveBeenCalledTimes(2);
    } finally { await close(); }
  });

  it("recovers the original Stop after its ownership store becomes unreadable", async () => {
    const f = await fixture(), { client, close } = await httpClient(f);
    const id = randomUUID(), stop = prepareAgentCancel(id, { requestId: randomUUID() });
    const database = f.store.databasePath, saved = database + ".offline";
    f.driver.stopOwnedOnStorageFailure = vi.fn();
    try {
      await client.startRun(f.sessionId, id, input("1"));
      await rename(database, saved);
      try {
        await mkdir(database);
        await expect(client.execute(stop)).rejects.toMatchObject({ status: 503, code: "storage_unavailable", retryable: true });
        expect(f.driver.cancel).not.toHaveBeenCalled();
        expect(f.driver.stopOwnedOnStorageFailure).not.toHaveBeenCalled();
      } finally {
        await rm(database, { recursive: true, force: true });
        await rename(saved, database);
      }
      expect(await client.execute(stop)).toMatchObject({ state: "accepted" });
      await vi.waitFor(() => expect(f.driver.cancel).toHaveBeenCalledOnce());
    } finally { await f.controller.close(); await close(); }
  });

  it("retries the same HTTP Stop exactly once after a full database cannot commit its intent", async () => {
    const f = await fixture(), { client, close } = await httpClient(f);
    const id = randomUUID(), sibling = randomUUID(), otherSession = randomUUID(), request = randomUUID();
    const command = prepareAgentCancel(id, { requestId: request });
    const release = f.store.history.subscribe(actor, () => {}); // Keep connection-local SQLite limits across HTTP requests.
    const acceptedAtDispatch: string[] = [];
    vi.mocked(f.driver.cancel).mockImplementation(async (run, requestId) => {
      await f.store.exclusive(async () => {
        const { session, record } = await f.store.run(run);
        acceptedAtDispatch.push(record.controls[requestId]!.receipt.state);
        Object.assign(record.snapshot, { state: "cancelled", phase: "terminal", stopConfirmed: true });
        f.store.lifecycle(record); await f.store.save(session);
      });
    });
    try {
      await client.createSession(otherSession, create);
      for (const [sessionId, runId] of [[f.sessionId, id], [otherSession, sibling]] as const) {
        await client.startRun(sessionId, runId, input("1"));
        const { session, record } = await f.store.run(runId);
        Object.assign(record.snapshot, { state: "running", phase: "executing" });
        f.store.lifecycle(record); await f.store.save(session);
      }
      const before = await client.run(id), other = await client.run(sibling);
      const originalLimit = f.store.history.database(db => {
        db.exec("CREATE TABLE test_pressure(payload BLOB)");
        const previous = Number(db.prepare("PRAGMA max_page_count").get()!.max_page_count);
        const pages = Number(db.prepare("PRAGMA page_count").get()!.page_count);
        db.exec("PRAGMA max_page_count=" + (pages + 16));
        const demand = (pages + 32) * Number(db.prepare("PRAGMA page_size").get()!.page_size);
        const fill = "INSERT INTO test_pressure VALUES(zeroblob(" + demand + "))";
        expect(() => db.exec(fill)).toThrowError(expect.objectContaining({ errcode: 13 })); // SQLITE_FULL
        db.exec("CREATE TEMP TRIGGER stop_pressure BEFORE UPDATE ON execution_runs WHEN NEW.id='" + id
          + "' BEGIN " + fill + "; END");
        return previous;
      });
      await expect(client.execute(command)).rejects.toMatchObject({ status: 503, code: "storage_unavailable", retryable: true });
      await expect(client.control(id, request)).rejects.toMatchObject({ status: 404, code: "control_not_found" });
      expect(await client.run(id)).toEqual(before);
      expect(f.driver.cancel).not.toHaveBeenCalled();
      // The other active run keeps its own identity and can still publish new output.
      const independent = await f.store.run(sibling);
      f.store.emit(independent.record, "message.completed", { messageId: "independent", text: "still working" });
      await f.store.save(independent.session);
      expect(await client.run(sibling)).toMatchObject({ generation: other.generation, state: "running", stopConfirmed: false });
      expect((await f.store.run(sibling)).record.events.at(-1)?.data.text).toBe("still working");
      f.store.history.database(db => db.exec("DROP TRIGGER stop_pressure; PRAGMA max_page_count=" + originalLimit));
      expect(await client.execute(command)).toMatchObject({ requestId: request, generation: before.generation, state: "accepted" });
      await expect.poll(async () => (await client.control(id, request)).state).toBe("applied");
      const settled = await client.control(id, request);
      expect(await client.execute(command)).toEqual(settled);
      expect(f.driver.cancel).toHaveBeenCalledExactlyOnceWith(id, request);
      expect(acceptedAtDispatch).toEqual(["accepted"]);
      expect((await client.run(id)).stopConfirmed).toBe(true);
    } finally { await f.controller.close(); release(); await close(); }
  });

  it("rejects a stale write from an independently opened store and preserves the committed snapshot", async () => {
    const f = await fixture(), other = new ProviderStore(f.store.directory, provider);
    await other.initialize();
    const stale = await other.load(f.sessionId);
    const id = randomUUID(), command = input("1");
    await f.controller.startRun(f.sessionId, id, command, JSON.stringify(command), actor);
    await expect(other.save(stale)).rejects.toMatchObject({ code: "state_changed" });
    expect((await other.run(id, actor)).record.snapshot.state).toBe("queued");
    expect(other.occupiedSlots()).toBe(1);
    other.history.close();
  });

  it("retains unknown-stop capacity after process restart", async () => {
    const f = await fixture(1), command = input("1"), id = randomUUID(); await f.controller.startRun(f.sessionId, id, command, JSON.stringify(command), actor);
    await f.store.exclusive(async () => { const { session, record } = await f.store.run(id); record.snapshot.state = "unknown"; record.snapshot.phase = "interrupted"; await f.store.save(session); });
    const another = randomUUID(); await f.controller.createSession(another, create, JSON.stringify(create), actor);
    await expect(f.controller.startRun(another, randomUUID(), command, JSON.stringify(command), actor)).rejects.toMatchObject({ code: "provider_busy" });
  });
  it("does not advance the control revision for text deltas", async () => {
    const f = await fixture(), command = input("1"), id = randomUUID(); await f.controller.startRun(f.sessionId, id, command, JSON.stringify(command), actor);
    const { session, record } = await f.store.run(id), revision = record.snapshot.revision, sequence = record.snapshot.lastSequence;
    projectEvent(f.store, session, record, { runId: id, generation: "native", sequence: 1, event: { type: "assistant_delta", text: "Chunk" } });
    expect(record.snapshot.revision).toBe(revision); expect(BigInt(record.snapshot.lastSequence)).toBeGreaterThan(BigInt(sequence));
    expect(record.snapshot.messages?.[0]?.text).toBe("Chunk");
  });
  it("reserves cancellation after the ordinary control quota", async () => {
    const f = await fixture(), command = input("1"), id = randomUUID(); const run = await f.controller.startRun(f.sessionId, id, command, JSON.stringify(command), actor);
    await f.store.exclusive(async () => { const { session, record } = await f.store.run(id); for (let n = 0; n < 10000; n++) record.controls[String(n)] = { hash: "x", receipt: { requestId: String(n), run: run.ref, state: "applied", revision: run.revision } }; await f.store.save(session); });
    const cancel = { requestId: randomUUID(), expectedGeneration: run.generation, expectedRevision: run.revision };
    expect((await f.controller.cancel(id, cancel, JSON.stringify(cancel), actor)).state).toBe("accepted"); expect(f.driver.cancel).toHaveBeenCalledTimes(1);
    await f.controller.close();
  });
});
async function httpClient(f: Awaited<ReturnType<typeof fixture>>) {
  const proofs = new Map<string, AgentAuthorizationRequest>();
  f.authority.introspect = vi.fn(async (token, operation, method, route, hash) => {
    const proof = proofs.get(token); expect(proof).toMatchObject({ operation, method, path: route, bodyHash: hash });
    return { ...actor, operation, sessionId: proof?.sessionId, runId: proof?.runId };
  });
  const route = agentRoutes(f.controller, new AttachmentStore(path.join(f.dir, "assets"), provider));
  const server = createServer((req, res) => { void route(req, res, new URL(req.url!, "http://test.invalid"))
    .catch(error => json(res, error.status ?? 500, { error: { code: error.code, message: error.message, retryable: error.retryable ?? error.status >= 500 } })); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/agent/v2`;
  const client = new AgentClient({ provider, authorize: async request => {
    const token = randomUUID(); proofs.set(token, request);
    return { provider, baseUrl, token, expiresAt: new Date(Date.now() + 120000).toISOString() };
  } });
  return { client, baseUrl, close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
describe("provider-owned assets and transport", () => {
  it("replays metadata only, transfers owner-scoped output bytes after restart and collects acknowledged, expired and discarded payloads", async () => {
    const f = await fixture(), runId = randomUUID(), command = input("1");
    const snapshot = await f.controller.startRun(f.sessionId, runId, command, JSON.stringify(command), actor);
    expect(snapshot.outputs).toBeUndefined();
    const bytes = Buffer.from("private sample bytes"), images = Array.from({ length: 3 }, () =>
      readyOutput({ id: randomUUID(), name: "sample.png", kind: "image", mimeType: "image/png" }, bytes));
    const first = images[0]!;
    if (first.state !== "ready") throw new Error("Missing test payload");
    const journal = new WorkerJournal(f.dir, undefined, undefined, "local", f.store.databasePath);
    try {
      await journal.accept(runId, { conversationId: "chat", binding: { connectionId: "account", connectionRevision: 1, harnessKind: "codex" },
        selection: { model: null, reasoningEffort: null }, resource: { kind: "conversation", id: "chat" },
        input: "test", options: {}, autoAllowedPrefixes: [] });
      await journal.append(runId, { type: "output", output: { id: first.id, kind: "image", state: "generating" } });
      for (const output of images) await journal.append(runId, { type: "output", output });
      await journal.append(runId, { type: "result", status: "success" });
      await journal.update(runId, "completed");
      const native = await journal.load(runId), { session, record } = await f.store.run(runId);
      for (const frame of native.events) projectEvent(f.store, session, record, frame);
      projectReceipt(f.store, session, record, native.receipt);
      expect(record.snapshot).toMatchObject({ outputs: images, state: "succeeded", result: { status: "succeeded" } });
      expect(JSON.stringify(native.events)).not.toContain(bytes.toString("base64"));
      expect(JSON.stringify(record.events)).not.toContain(bytes.toString("base64"));
      expect(JSON.stringify(native.events)).not.toContain(JSON.stringify(Array.from(bytes)));
      delete record.input; delete record.startIntent;
      await f.store.save(session);
    } finally { journal.close(); f.store.history.close(); }
    const store = new ProviderStore(f.store.directory, provider);
    await store.initialize();
    const controller = new ProviderController(store, f.authority, f.connections, fixtureCapabilities, 4);
    const http = await httpClient({ ...f, store, controller });
    const count = () => store.history.database(db => db.prepare("SELECT COUNT(*) AS n FROM output_payloads").get()?.n);
    try {
      expect((await store.run(runId, actor)).record.snapshot.outputs).toEqual(images);
      expect(count()).toBe(3);
      vi.mocked(f.authority.introspect).mockResolvedValueOnce({ ...actor, operation: "runs.outputs.read", runId, callerInstallation: "another" });
      await expect(http.client.output(runId, first)).rejects.toMatchObject({ status: 404 });
      vi.mocked(f.authority.introspect).mockResolvedValueOnce({ ...actor, operation: "runs.outputs.ack", runId, cleanupOnly: true });
      await expect(http.client.ackOutput(runId, first.id, first.sha256)).rejects.toMatchObject({ status: 403 });
      await expect(http.client.ackOutput(runId, first.id, "0".repeat(64))).rejects.toMatchObject({ status: 409 });
      expect(Buffer.from(await http.client.output(runId, first))).toEqual(bytes);
      for (let i = 0; i < 2; i++) expect(await http.client.ackOutput(runId, first.id, first.sha256)).toEqual({ acknowledged: true });
      expect(count()).toBe(2);
      await expect(http.client.output(runId, first)).rejects.toMatchObject({ status: 410 });
      store.history.database(db => db.prepare("UPDATE output_payloads SET expires=0 WHERE output=?").run(images[1]!.id));
      await expect(http.client.output(runId, { ...first, id: images[1]!.id })).rejects.toMatchObject({ status: 410 });
      await store.recordsDue();
      expect(count()).toBe(1);
      await controller.discardDelivery(runId, randomUUID(), { ...actor, operation: "runs.discard", sessionId: f.sessionId, runId, cleanupOnly: true });
      expect(count()).toBe(0);
    } finally { await http.close(); store.history.close(); }
  });

  it("publishes immutable exact attachment bytes and hides another consumer's assets", async () => {
    const f = await fixture(), store = new AttachmentStore(path.join(f.dir, "assets"), provider), id = randomUUID(), bytes = Buffer.from("A user-owned document");
    const chunk = { digest: bytesHash(bytes), sizeBytes: bytes.length, mediaType: "text/plain", count: 1, data: bytes.toString("base64") };
    const result = await store.chunk(id, 0, chunk, actor); expect(result.attachment).not.toBeNull(); expect(await store.chunk(id, 0, chunk, actor)).toEqual(result);
    await expect(store.chunk(id, 0, { ...chunk, data: Buffer.from("B user-owned document").toString("base64") }, actor)).rejects.toMatchObject({ code: "request_conflict" });
    await expect(store.resolve(result.attachment!, { ...actor, userId: "another" })).rejects.toMatchObject({ status: 404 });
    const file = await store.resolve(result.attachment!, actor); await writeFile(file, "corrupted"); await expect(store.resolve(result.attachment!, actor)).rejects.toMatchObject({ code: "attachment_unavailable" });
  });
  it("keeps partial attachments and accepts exact chunk replay after finalized staging is reclaimed", async () => {
    const f = await fixture(), directory = path.join(f.dir, "assets"), store = new AttachmentStore(directory, provider);
    const id = randomUUID(), first = Buffer.alloc(512 * 1024, 1), last = Buffer.from([2]);
    const bytes = Buffer.concat([first, last]);
    const metadata = { digest: bytesHash(bytes), sizeBytes: bytes.length, mediaType: "application/octet-stream", count: 2 };
    const one = { ...metadata, data: first.toString("base64") }, two = { ...metadata, data: last.toString("base64") };
    const staged = path.join(directory, id);
    expect(await store.chunk(id, 0, one, actor)).toEqual({ attachment: null, received: [0] });
    expect(await readFile(path.join(staged, "0.chunk"))).toEqual(first);

    const finalized = await store.chunk(id, 1, two, actor);
    await expect(readFile(path.join(staged, "0.chunk"))).rejects.toHaveProperty("code", "ENOENT");
    await expect(readFile(path.join(staged, "1.chunk"))).rejects.toHaveProperty("code", "ENOENT");
    const restarted = new AttachmentStore(directory, provider);
    expect(await restarted.chunk(id, 0, one, actor)).toEqual(finalized);
    expect(await readFile(await restarted.resolve(finalized.attachment!, actor))).toEqual(bytes);
    await expect(restarted.chunk(id, 1, { ...two, data: Buffer.from([3]).toString("base64") }, actor)).rejects.toMatchObject({ code: "request_conflict" });
  });
  it("reclaims retained legacy chunks only when their accepted content verifies", async () => {
    const f = await fixture(), directory = path.join(f.dir, "assets"), store = new AttachmentStore(directory, provider);
    const id = randomUUID(), bytes = Buffer.from("valid");
    const chunk = { digest: bytesHash(bytes), sizeBytes: bytes.length, mediaType: "text/plain", count: 1, data: bytes.toString("base64") };
    const finalized = await store.chunk(id, 0, chunk, actor);
    const staged = path.join(directory, id, "0.chunk"), content = path.join(directory, id, "content");
    await writeFile(staged, bytes);
    await writeFile(content, "broke");
    expect(await store.chunk(id, 0, chunk, actor)).toEqual(finalized);
    expect(await readFile(staged)).toEqual(bytes);
    await writeFile(content, bytes);

    expect(await store.chunk(id, 0, chunk, actor)).toEqual(finalized);
    await expect(readFile(staged)).rejects.toHaveProperty("code", "ENOENT");
    expect(await readFile(await store.resolve(finalized.attachment!, actor))).toEqual(bytes);
  });
  it.each(["sessions", "connections"] as const)("paginates mixed-case %s identities through HTTP without omissions or duplicates", async kind => {
    const ids = kind === "sessions" ? [
      "0000000a-0000-4000-8000-000000000001",
      "0000000B-0000-4000-8000-000000000002",
      "0000000c-0000-4000-8000-000000000003",
      "0000000D-0000-4000-8000-000000000004",
      "0000000b-0000-4000-8000-000000000005",
    ] : ["account_a", "account_B", "account_c", "account_D", "account_b"];
    const f = await fixture(4, kind === "sessions" ? ids[0]! : randomUUID());
    f.connections.list = vi.fn(async () => ({ connections: ids.map(id => ({ id, revision: 1, name: id,
      kind: "fixture-engine" as const, auth: "api-key" as const, secretKey: "agent.fixture", available: true })),
      defaultId: ids[0]!, defaultBaseUrl: "" })) as typeof f.connections.list;
    const http = await httpClient(f);
    try {
      if (kind === "sessions") for (const id of ids) expect((await http.client.createSession(id, create)).ref.id).toBe(id);
      const list = async (query: { cursor?: string; limit?: number }) => {
        if (kind === "sessions") { const page = await http.client.sessions(query); return { ids: page.sessions.map(session => session.ref.id), nextCursor: page.nextCursor }; }
        const page = await http.client.connections(query); return { ids: page.connections.map(connection => connection.id), nextCursor: page.nextCursor };
      };
      const seen: string[] = [], cursors = new Set<string>();
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex <= ids.length; pageIndex++) {
        const page = await list({ limit: 1, cursor }); expect(page.ids).toHaveLength(1); seen.push(...page.ids);
        if (page.nextCursor === null) { cursor = undefined; break; }
        expect(cursors.has(page.nextCursor)).toBe(false); cursors.add(page.nextCursor); cursor = page.nextCursor;
      }
      expect(cursor).toBeUndefined();
      expect(seen).toEqual([ids[1], ids[3], ids[0], ids[4], ids[2]]);
      expect(new Set(seen).size).toBe(ids.length);
      for (const malformed of ["not-json", Buffer.from(JSON.stringify({ id: ids[0] })).toString("base64url")])
        await expect(list({ limit: 1, cursor: malformed })).rejects.toMatchObject({ code: "invalid_cursor", status: 400 });
      const tooLong = await fetch(`${http.baseUrl}/${kind}?limit=1&cursor=${"a".repeat(8193)}`, { headers: { authorization: "Bearer bounded-query" } });
      expect(tooLong.status).toBe(400); expect(await tooLong.json()).toMatchObject({ error: { code: "invalid_input" } });
    } finally { await http.close(); }
  });
  it("serves an unrelated SDK consumer through operation-bound HTTP and replay SSE", async () => {
    const f = await fixture(); const proofs = new Map<string, { method: string; path: string; bodyHash: string; operation: string; sessionId?: string; runId?: string }>();
    f.authority.introspect = vi.fn(async (token, operation, method, route, hash) => { const proof = proofs.get(token); expect(proof).toMatchObject({ operation, method, path: route, bodyHash: hash }); return { ...actor, operation, sessionId: proof?.sessionId, runId: proof?.runId }; });
    f.connections.list = vi.fn(async () => ({ connections: [{ id: "connection", revision: 1, name: "Configured", kind: "fixture-engine" as const, auth: "api-key" as const, secretKey: "agent.fixture", available: true }], defaultId: "connection", defaultBaseUrl: "" })) as typeof f.connections.list;
    const route = agentRoutes(f.controller, new AttachmentStore(path.join(f.dir, "assets"), provider));
    const server = createServer((req, res) => { void route(req, res, new URL(req.url!, "http://test.invalid")).catch(error => json(res, error.status ?? 500, { error: { code: error.code, message: error.message, retryable: false } })); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); const address = server.address() as { port: number };
    const statuses: Array<{ method?: string; path: string; status: number }> = [];
    const client = new AgentClient({ provider, fetch: async (url, init) => { const response = await fetch(url, init); statuses.push({ method: init?.method, path: new URL(String(url)).pathname, status: response.status }); return response; }, authorize: async request => { const token = randomUUID(); proofs.set(token, request); return { provider, baseUrl: `http://127.0.0.1:${address.port}/api/agent/v2`, token, expiresAt: new Date(Date.now() + 120000).toISOString() }; } });
    const abort = new AbortController();
    try {
      expect((await client.capabilities()).version).toBe(2); expect((await client.connections()).connections[0]?.name).toBe("Configured");
      const createdId = randomUUID(); await client.createSession(createdId, create); await client.createSession(createdId, create);
      const id = randomUUID(), command = input("1"), snapshot = await client.startRun(f.sessionId, id, command);
      await client.startRun(f.sessionId, id, command);
      expect(statuses.filter(value => value.method === "PUT").map(value => value.status)).toEqual([201, 200, 202, 200]);
      const stream = client.events(id, { signal: abort.signal }); const event = await stream.next();
      expect(event.value?.event).toMatchObject({ type: "run.updated", data: { snapshot: { ref: { id } } } });
      expect(snapshot.lastSequence).toBe("1"); abort.abort(); await stream.return(undefined);
      await f.store.exclusive(async () => { const { session, record } = await f.store.run(id); f.store.clearReplay(record); await f.store.save(session); });
      const expired = client.events(id, { cursor: f.store.cursor(snapshot.generation, "0") });
      await expect(expired.next()).rejects.toMatchObject({ status: 410, code: "replay_expired" });
    } finally { abort.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});

async function asyncQuestion(f: Awaited<ReturnType<typeof fixture>>) {
  const id = randomUUID(), command = input("1"); await f.controller.startRun(f.sessionId, id, command, JSON.stringify(command), actor);
  await f.store.exclusive(async () => {
    const { session, record } = await f.store.run(id); session.nativeId = "native-session"; session.session.nativeState = "available"; session.session.activeRun = null; session.session.revision = "3";
    record.snapshot.state = "succeeded"; record.snapshot.phase = "terminal"; record.snapshot.stopConfirmed = true;
    record.snapshot.pending = [{ id: "async-question", revision: "1", kind: "question", delivery: "next_turn", questions: [{ id: "choice", text: "Continue?", allowText: false, options: [{ id: "yes", label: "Yes" }] }] }];
    f.store.lifecycle(record); await f.store.save(session);
  });
  const snapshot = await f.controller.snapshot(id);
  const response = { requestId: randomUUID(), expectedGeneration: snapshot.generation, expectedRevision: snapshot.revision, decisionId: "async-question", decisionRevision: "1", response: { kind: "question" as const, answers: { choice: ["yes"] } } };
  return { id, snapshot, response };
}
describe("durable next-turn decisions", () => {
  it.each([undefined, "normal"] as const)("reserves its own run and requires fresh admission for an answer with stored policy %s", async legacyMode => {
    const f = await fixture(), q = await asyncQuestion(f);
    if (legacyMode) {
      const session = await f.store.load(f.sessionId);
      session.configurations["1"]!.configuration.approvalMode = legacyMode;
      await f.store.save(session);
    }
    const receipt = await f.controller.respond(q.id, q.response, JSON.stringify(q.response), actor);
    expect(receipt.continuation?.state).toBe("awaiting_authorization"); expect(f.driver.start).toHaveBeenCalledTimes(1);
    const runId = receipt.continuation!.run.id, reserved = await f.controller.snapshot(runId);
    expect(reserved).toMatchObject({ state: "queued", stopConfirmed: true });
    const restarted = new ProviderStore(f.store.directory, provider); await restarted.initialize();
    expect((await restarted.run(q.id, actor)).record.snapshot.pendingContinuations).toContainEqual({ requestId: q.response.requestId, ...receipt.continuation });
    const command: AgentRunInput = { expectedSessionRevision: "3", configurationRevision: "1", continuation: "resume", input: { decisionResponseRef: { runId: q.id, requestId: q.response.requestId } } };
    await expect(f.controller.startRun(f.sessionId, randomUUID(), command, JSON.stringify(command), actor)).rejects.toMatchObject({ code: "decision_continuation_missing" });
    const started = await f.controller.startRun(f.sessionId, runId, command, JSON.stringify(command), actor);
    expect(started.generation).toBe(reserved.generation); expect(started.stopConfirmed).toBe(false); expect(f.driver.start).toHaveBeenCalledTimes(2);
    expect((await f.store.run(q.id)).record.controls[q.response.requestId]?.receipt.continuation?.state).toBe("admitted");
    expect(await f.controller.startRun(f.sessionId, runId, command, JSON.stringify(command), actor)).toEqual(started);
  });
  it("fences a delayed response after Stop even when no continuation was reserved yet", async () => {
    const f = await fixture(), q = await asyncQuestion(f), cancel = { requestId: randomUUID(), expectedGeneration: q.snapshot.generation, expectedRevision: q.snapshot.revision };
    await f.controller.cancel(q.id, cancel, JSON.stringify(cancel), actor);
    await expect(f.controller.respond(q.id, q.response, JSON.stringify(q.response), actor)).rejects.toMatchObject({ code: "run_fenced" });
    expect((await f.store.run(q.id)).record.snapshot.pending).toEqual([]); expect(f.driver.start).toHaveBeenCalledTimes(1);
  });
  it("cancels the reserved attempt without a native process and blocks its delayed start", async () => {
    const f = await fixture(), q = await asyncQuestion(f), receipt = await f.controller.respond(q.id, q.response, JSON.stringify(q.response), actor), id = receipt.continuation!.run.id;
    const reserved = await f.controller.snapshot(id), cancel = { requestId: randomUUID(), expectedGeneration: reserved.generation, expectedRevision: reserved.revision };
    await f.controller.cancel(id, cancel, JSON.stringify(cancel), actor);
    expect((await f.controller.snapshot(id)).state).toBe("cancelled");
    const command: AgentRunInput = { expectedSessionRevision: "3", configurationRevision: "1", continuation: "resume", input: { decisionResponseRef: { runId: q.id, requestId: q.response.requestId } } };
    await expect(f.controller.startRun(f.sessionId, id, command, JSON.stringify(command), actor)).rejects.toMatchObject({ code: "request_conflict" });
    expect(f.driver.start).toHaveBeenCalledTimes(1);
  });
  it("rejects undeclared question choices before allocating a response intent", async () => {
    const f = await fixture(), q = await asyncQuestion(f), invalid = { ...q.response, response: { kind: "question" as const, answers: { choice: ["undeclared"] } } };
    await expect(f.controller.respond(q.id, invalid, JSON.stringify(invalid), actor)).rejects.toMatchObject({ code: "invalid_response" });
    expect((await f.store.run(q.id)).record.controls).not.toHaveProperty(q.response.requestId);
  });
});
