import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionStore, type SessionRecord } from "../sessions/store.js";
import { HistoryService } from "./service.js";

const provider = { appId: "hosty.harness", installationId: "one", key: "history" };
const owner = { userId: "owner", principalId: "manual:owner", hostRole: "host.admin" } as const;
const ts = "2026-10-10T09:00:00Z";
const record: SessionRecord = { id: "chat", createdBy: owner.userId, status: "running", title: "Test", context: null, harnessSessionId: null,
  createdAt: ts, updatedAt: ts, lastEventSeq: 0 };
const entry = { id: "event-1", conversation: { id: record.id, provider } };
let dir: string, sessions: SessionStore, history: HistoryService;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "harness-projection-generation-"));
  sessions = new SessionStore(dir);
  await sessions.createSession({ ...record });
  await sessions.appendEvent(record.id, { seq: 1, type: "assistant_text", text: "first", providerEventId: "draft", ts });
  history = new HistoryService(sessions, provider);
});
afterEach(async () => {
  history.close();
  await history.storage.locked(async () => {});
  await rm(dir, { recursive: true, force: true });
});

it("reuses a verified generation and detects a replacement with unchanged length and sequence", async () => {
  const reads = vi.spyOn(sessions, "readEvents");
  const get = () => history.get(owner, { entry });
  const first = await get();
  expect((await get()).revision).toBe(first.revision);
  expect(reads).toHaveBeenCalledTimes(1);
  const target = path.join(dir, "sessions", record.id, "events.ndjson");
  const original = await readFile(target, "utf8");
  await writeFile(target + ".new", original.replace('"first"', '"other"'));
  await rename(target + ".new", target);
  expect(await get()).toMatchObject({ revision: "2", data: { parts: [{ text: "other" }] } });
  expect(reads).toHaveBeenCalledTimes(2);
});

it("reprojects older entries when delayed provider content or the current session status changes", async () => {
  const get = () => history.get(owner, { entry });
  expect((await get()).data).toMatchObject({ state: "streaming", parts: [{ text: "first" }] });
  await sessions.appendEvent(record.id, { type: "provider_history_order", seq: 2, target: "draft", messageText: "recovered", ts });
  expect(await get()).toMatchObject({ revision: "2", data: { state: "streaming", parts: [{ text: "recovered" }] } });
  await sessions.saveRecord({ ...(await sessions.readRecord(record.id))!, status: "cancelled" });
  expect(await get()).toMatchObject({ revision: "3", data: { state: "interrupted", parts: [{ text: "recovered" }] } });
});
