import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import type { HarnessEvent } from "../harness/adapter.js";
import { readyOutput } from "../harness/output.js";
import { projectEvent, projectReceipt } from "../../projection.js";
import { ProviderStore, type VerifiedOperation } from "../../store.js";
import type { WorkerEvent, WorkerReceipt, WorkerRunRequest } from "./contracts.js";
import { digest, WorkerJournal } from "./journal.js";

const request: WorkerRunRequest = {
  conversationId: "chat", binding: { connectionId: "account", connectionRevision: 1, harnessKind: "codex" },
  selection: { model: null, reasoningEffort: null }, resource: { kind: "conversation", id: "chat" },
  input: "test", options: {}, autoAllowedPrefixes: [],
};
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "hosty-worker-sqlite-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const filename = path.join(root, "attempts.sqlite");
  const db = new DatabaseSync(filename);
  cleanups.push(() => db.close());
  function open(replayMs?: number) {
    const journal = new WorkerJournal(root, replayMs, undefined, "local", filename);
    cleanups.push(() => journal.close());
    return journal;
  }
  return { db, open };
}

it("appends one event without rewriting retained frames, and resumes replay in order", async () => {
  const { db, open } = await fixture();
  const writer = open();
  await writer.accept("run", request);
  const first = await writer.append("run", { type: "assistant_delta", text: "retained output ".repeat(4096) });
  const reader = open();
  expect((await reader.load("run")).events).toEqual([first]);
  // Distinguish an append from UPDATE or delete-and-reinsert of the entire replay.
  db.exec(`CREATE TABLE emitted_rows (value INTEGER);
    CREATE TRIGGER count_new_frames AFTER INSERT ON native_frames
      BEGIN INSERT INTO emitted_rows VALUES (1); END;
    CREATE TRIGGER reject_frame_rewrites BEFORE UPDATE ON native_frames
      BEGIN SELECT RAISE(ABORT, 'committed frame was rewritten'); END;
    CREATE TRIGGER reject_frame_deletes BEFORE DELETE ON native_frames
      BEGIN SELECT RAISE(ABORT, 'committed frame was deleted'); END;`);
  const second = await writer.append("run", { type: "assistant_delta", text: "more" });
  await writer.update("run", "completed");
  expect(db.prepare("SELECT COUNT(*) AS n FROM emitted_rows").get()?.n).toBe(1);
  const header = db.prepare("SELECT payload FROM native_attempts WHERE id='run'").get()?.payload;
  expect(String(header)).not.toContain("retained output");
  expect((await reader.load("run")).events).toEqual([first, second]);
  writer.close(); reader.close();
  const reopened = open();
  await reopened.initialize();
  expect(await reopened.load("run")).toMatchObject({ receipt: { state: "completed" }, events: [first, second] });
  expect((await reopened.accept("run", request)).fresh).toBe(false);
});

it("upgrades older inline replay without changing sequence gaps, controls or accepted request identity", async () => {
  const { db, open } = await fixture();
  const now = new Date().toISOString();
  const receipt: WorkerReceipt = { runId: "old", conversationId: "chat", generation: "g1", state: "completed",
    revision: 6, createdAt: now, updatedAt: now, selection: request.selection, exitConfirmed: true };
  const frames: WorkerEvent[] = [2, 5].map(sequence => ({ runId: "old", generation: "g1", sequence,
    event: { type: "assistant_delta", text: "original frame " + sequence } }));
  const controls = { approved: { hash: digest({ decision: "allow" }), applied: true } };
  db.exec("CREATE TABLE native_attempts (id TEXT PRIMARY KEY, payload TEXT NOT NULL)");
  db.prepare("INSERT INTO native_attempts VALUES (?,?)").run("old", JSON.stringify({
    version: 1, hash: digest(request), receipt, controls, events: frames,
    bytes: frames.reduce((sum, frame) => sum + Buffer.byteLength(JSON.stringify(frame)), 0),
  }));
  const journal = open(); await journal.initialize();
  expect(await journal.load("old")).toMatchObject({ receipt, controls, events: frames });
  await expect(journal.accept("old", { ...request, input: "different" })).rejects.toMatchObject({ code: "run_conflict" });
  expect((await journal.accept("old", request)).fresh).toBe(false);
  expect(await journal.controlOutcome("old", "approved")).toEqual({ state: "applied" });
  expect(String(db.prepare("SELECT payload FROM native_attempts WHERE id='old'").get()?.payload)).not.toContain("original frame");
  journal.close();
  const reopened = open(); await reopened.initialize();
  expect((await reopened.load("old")).events).toEqual(frames);
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_frames").get()?.n).toBe(frames.length);
});

it("rolls back output bytes when metadata cannot commit, allowing a retry", async () => {
  const { db, open } = await fixture();
  const journal = open(); await journal.accept("run", request);
  const bytes = Buffer.from("file bytes");
  const output = readyOutput({ id: randomUUID(), kind: "file", name: "result.txt", mimeType: "text/plain" }, bytes);
  db.exec("CREATE TRIGGER reject_output BEFORE INSERT ON native_frames BEGIN SELECT RAISE(ABORT, 'rejected'); END;");
  await expect(journal.append("run", { type: "output", output })).rejects.toThrow();
  expect(db.prepare("SELECT COUNT(*) AS n FROM output_payloads").get()?.n).toBe(0);
  db.exec("DROP TRIGGER reject_output");
  expect((await journal.append("run", { type: "output", output }))?.event).toEqual({ type: "output", output });
  expect(db.prepare("SELECT payload FROM output_payloads").get()?.payload).toEqual(new Uint8Array(bytes));
});

it("retains the original receipt and sequence when an event insert fails", async () => {
  const { db, open } = await fixture();
  const journal = open(); await journal.accept("run", request);
  await journal.append("run", { type: "assistant_text", text: "first" });
  const before = await journal.load("run");
  db.exec(`CREATE TRIGGER reject_new_frame BEFORE INSERT ON native_frames
    BEGIN SELECT RAISE(ABORT, 'event write failed'); END;`);
  await expect(journal.append("run", { type: "assistant_text", text: "next" })).rejects.toThrow();
  db.exec("DROP TRIGGER reject_new_frame");
  journal.close();
  const reopened = open();
  expect(await reopened.load("run")).toEqual(before);
  const retried = await reopened.append("run", { type: "assistant_text", text: "next" });
  expect(retried?.sequence).toBe(before.receipt.revision + 1);
  expect((await reopened.load("run")).events).toEqual([...before.events, retried]);
});

it("isolates malformed legacy replay without partially migrating it or blocking other runs", async () => {
  const { db, open } = await fixture();
  const now = new Date().toISOString();
  const receipt: WorkerReceipt = { runId: "broken", conversationId: "chat", generation: "g1", state: "completed",
    revision: 3, createdAt: now, updatedAt: now, selection: request.selection };
  const frame: WorkerEvent = { runId: "broken", generation: "g1", sequence: 1, event: { type: "assistant_delta", text: "legacy" } };
  const inline = JSON.stringify({ version: 1, hash: digest(request), receipt, controls: {}, events: [frame, frame], bytes: 0 });
  db.exec("CREATE TABLE native_attempts (id TEXT PRIMARY KEY, payload TEXT NOT NULL)");
  db.prepare("INSERT INTO native_attempts VALUES (?,?)").run("broken", inline);
  const journal = open(); await journal.initialize();
  await expect(journal.load("broken")).rejects.toMatchObject({ code: "run_storage_unavailable" });
  expect(db.prepare("SELECT payload FROM native_attempts WHERE id='broken'").get()?.payload).toBe(inline);
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_frames WHERE id='broken'").get()?.n).toBe(0);
  expect((await journal.accept("unrelated", request)).fresh).toBe(true);
});

it.each(["orphan", "missing final delivery"])("keeps the sole expired legacy final snapshot after migration (%s)", async mode => {
  const { db, open } = await fixture();
  const old = "2001-01-01T00:00:00.000Z";
  const snapshot = { text: "historical final answer", result: { type: "result" as const, status: "success" } };
  const receipt: WorkerReceipt = { runId: "old", conversationId: "chat", generation: "g1", state: "completed",
    revision: 3, createdAt: old, updatedAt: old, selection: request.selection, exitConfirmed: true, snapshot };
  const frame: WorkerEvent = { runId: "old", generation: "g1", sequence: 2, event: { type: "assistant_text", text: snapshot.text } };
  db.exec("CREATE TABLE native_attempts (id TEXT PRIMARY KEY, payload TEXT NOT NULL)");
  if (mode === "missing final delivery") {
    db.exec("CREATE TABLE execution_runs (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
    db.prepare("INSERT INTO execution_runs VALUES (?,?)").run("old", JSON.stringify({
      nativeGeneration: "g1", nativeSequence: 0, nativeRevision: 0, snapshot: { messages: [] },
    }));
  }
  db.prepare("INSERT INTO native_attempts VALUES (?,?)").run("old", JSON.stringify({
    version: 1, hash: digest(request), receipt, controls: {},
    ...(mode === "orphan" ? { events: [frame], bytes: Buffer.byteLength(JSON.stringify(frame)) } : { events: [], bytes: 0, replayExpired: true }),
  }));
  const journal = open(); await journal.initialize();
  if (mode === "missing final delivery") {
    // A terminal status update carries no missing text. Its revision alone cannot prove text delivery.
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE execution_runs SET body=json_set(body,'$.nativeRevision',?) WHERE id=?").run(receipt.revision, "old");
    WorkerJournal.compactProjected(db, "old", 0);
    db.exec("COMMIT");
  }
  expect((await journal.metadata("old")).receipt.snapshot).toEqual(snapshot);
  journal.close();
  expect((await open().metadata("old")).receipt.snapshot).toEqual(snapshot);
});

it("releases projected native text while retaining undelivered frames across reconnect", async () => {
  const { db, open } = await fixture();
  const journal = open(); await journal.accept("run", request);
  const first = await journal.append("run", { type: "assistant_delta", text: "already delivered" });
  const next = await journal.append("run", { type: "assistant_delta", text: "waiting for delivery" });
  const through = first!.sequence;
  db.exec("BEGIN IMMEDIATE");
  WorkerJournal.compactProjected(db, "run", through);
  db.exec("ROLLBACK");
  expect((await journal.loadAfter("run", 0)).events).toEqual([first, next]);
  db.exec("BEGIN IMMEDIATE");
  WorkerJournal.compactProjected(db, "run", through);
  WorkerJournal.compactProjected(db, "run", through);
  db.exec("COMMIT");
  journal.close();
  const reader = open();
  await expect(reader.loadAfter("run", 0)).rejects.toMatchObject({ code: "cursor_stale" });
  expect((await reader.loadAfter("run", through)).events).toEqual([next]);
  const payloads = db.prepare("SELECT payload FROM native_frames WHERE id=? ORDER BY sequence").all("run");
  expect(JSON.stringify(payloads)).not.toContain("already delivered");
  expect(JSON.stringify(payloads)).toContain("waiting for delivery");
});

it("recognizes compacted child observations after reconnect without retaining their output", async () => {
  const { db, open } = await fixture();
  const journal = open(); await journal.accept("run", request);
  const source = { agentId: "child", parentAgentId: "root", parentToolCallId: "spawn" };
  const observed: HarnessEvent = { type: "agent_status", ...source, source, state: "succeeded", response: "child answer" };
  const recovered: HarnessEvent[] = [
    observed,
    { type: "tool_use", toolUseId: "spawn", toolName: "Agent: spawn", input: { operation: "started" } },
    { type: "tool_result", toolUseId: "spawn", status: "completed", output: "Native subagent started observation." },
    { type: "notice", message: "old", incomplete: ["tools"] },
  ];
  for (const event of recovered) await journal.append("run", event);
  db.exec("BEGIN IMMEDIATE");
  WorkerJournal.compactProjected(db, "run", recovered.length);
  db.exec("COMMIT");
  journal.close();
  const reader = open();
  for (const event of recovered) expect(await reader.hasEvent("run", event)).toBe(true);
  expect(await reader.hasEvent("run", { ...observed, response: "new answer" })).toBe(false);
  expect(JSON.stringify(db.prepare("SELECT payload FROM native_frames WHERE id=?").all("run"))).not.toContain("child answer");
});

it("prunes expired frames and discards another run without losing an acceptance tombstone", async () => {
  const { db, open } = await fixture();
  const journal = open(-1);
  for (const id of ["expired", "active"]) {
    await journal.accept(id, request);
    await journal.append(id, { type: "assistant_delta", text: id });
  }
  await journal.compactProjected("expired", 1);
  await journal.update("expired", "completed");
  await journal.prune();
  expect(await journal.load("expired", false)).toMatchObject({ replayExpired: true, events: [], bytes: 0 });
  expect((await journal.accept("expired", request)).fresh).toBe(false);
  expect((await journal.load("active")).events).toHaveLength(1);
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_frames").get()?.n).toBe(1);
  WorkerJournal.discardPayload(db, "active");
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_frames").get()?.n).toBe(0);
  await expect(journal.load("active")).rejects.toMatchObject({ code: "run_not_found" });
});

it("delivers an expired terminal turn after reopening if public storage never committed its tail", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hosty-worker-outage-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const provider = { appId: "test.provider", installationId: "installation", key: "default" };
  const actor: VerifiedOperation = { userId: "test", principalId: "principal", callerAppId: "test.consumer",
    callerInstallation: "harness", operation: "runs.start", admissionRef: "admission", provider };
  const store = new ProviderStore(root, provider);
  cleanups.push(() => store.history.close());
  await store.initialize();
  const chatId = randomUUID(), id = randomUUID(), configuration = { connection: { id: "account", revision: "1" } };
  await store.create(chatId, actor, "create", { configuration }, { configuration, digest: "a".repeat(64), resolvedSkills: [] });
  const session = await store.load(chatId), run = store.makeRun(session, id, actor, "request");
  session.runs[id] = run; store.lifecycle(run); await store.save(session);
  const native = new WorkerJournal(root, -1, undefined, "local", store.databasePath);
  cleanups.push(() => native.close());
  await native.accept(id, { ...request, conversationId: chatId, resource: { kind: "conversation", id: chatId } });
  await native.append(id, { type: "assistant_text", text: "undelivered final answer" });
  await native.append(id, { type: "result", status: "success" });
  await native.update(id, "completed");
  native.close();

  const restarted = new WorkerJournal(root, -1, undefined, "local", store.databasePath);
  cleanups.push(() => restarted.close());
  await restarted.initialize();
  await restarted.prune();
  const pending = await restarted.loadAfter(id, run.nativeSequence);
  expect(pending.events.map(frame => frame.event.type)).toEqual(["assistant_text", "result"]);
  for (const frame of pending.events) projectEvent(store, session, run, frame);
  projectReceipt(store, session, run, pending.receipt);
  await store.save(session, undefined, { runId: id, through: run.nativeSequence });
  await restarted.prune();
  expect((await restarted.loadAfter(id, run.nativeSequence)).events).toEqual([]);
  expect((await store.run(id)).record.snapshot.messages).toEqual(
    expect.arrayContaining([expect.objectContaining({ text: "undelivered final answer" })]));
  expect((await restarted.accept(id, { ...request, conversationId: chatId, resource: { kind: "conversation", id: chatId } })).fresh).toBe(false);
});
