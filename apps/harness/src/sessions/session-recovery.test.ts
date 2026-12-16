import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionRecovery } from "./session-recovery.js";
import { SessionStore, type SessionRecord } from "./store.js";

let dir: string, store: SessionStore, record: SessionRecord, recovery: SessionRecovery;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "hosty-session-recovery-"));
  store = new SessionStore(dir);
  record = { id: randomUUID(), createdBy: "owner", status: "idle", title: null, context: null, harnessSessionId: null,
    createdAt: "2026-12-14T00:00:00.000Z", updatedAt: "2026-12-14T00:00:00.000Z", lastEventSeq: 0 };
  recovery = new SessionRecovery(store, new Map(), new Map(), () => false);
});
afterEach(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });

it("shares one cold load and blocks interrupted workspace operations before publishing the session", async () => {
  record.workspaceActivation = { state: "queued", action: "activation-apply", input: {} };
  record.workflowCompletion = { state: "queued", requestId: randomUUID(), expectedRevision: 7 };
  await store.createSession(record);
  const read = vi.spyOn(store, "readRecord");
  const [first, second] = await Promise.all([recovery.requireLive(record.id), recovery.requireLive(record.id)]);
  expect(first).toBe(second);
  expect(first.run).toBeNull();
  expect(first.credential).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
  expect(await store.readRecord(record.id)).toMatchObject({
    workspaceActivation: { state: "blocked", action: "activation-apply" },
    workflowCompletion: { state: "blocked", requestId: record.workflowCompletion.requestId },
  });
});

it("retries a failed cold load and keeps an uncertain admission fenced until acceptance is durable", async () => {
  const clientRequestId = randomUUID();
  record.sourceAdmission = { state: "dispatching", runId: randomUUID(), clientRequestId };
  await store.createSession(record);
  const receipt = { clientRequestId, actorUserId: "owner", fingerprint: "a".repeat(64), eventSeq: 2 };
  await store.saveMessageReceipt(record.id, { ...receipt, state: "unknown" });
  vi.spyOn(store, "readRecord").mockRejectedValueOnce(new Error("Transient read failure"));
  await expect(recovery.requireLive(record.id)).rejects.toThrow("Transient read failure");
  const session = await recovery.requireLive(record.id);
  expect(session.record.sourceAdmission).toEqual(record.sourceAdmission);
  await store.saveMessageReceipt(record.id, { ...receipt, state: "accepted" });
  expect(await recovery.requireLive(record.id)).toBe(session);
  expect(session.record.sourceAdmission).toBeUndefined();
  expect((await store.readRecord(record.id))!.sourceAdmission).toBeUndefined();
});
