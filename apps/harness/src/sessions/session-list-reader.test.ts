import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuditReporter } from "../audit.js";
import { FakeHarnessAdapter } from "../harness/fake.js";
import { SessionManager } from "./manager.js";
import { SessionListReader } from "./session-list-reader.js";
import { SessionStore, type SessionRecord } from "./store.js";

const selection = { provider: { appId: "provider", installationId: "one", key: "agent" },
  connection: { id: "connection", revision: "1" } };
const admission = { selection, sourceAdmission: { runId: "run", state: "dispatching" as const } };
const checkpoint = { version: 1 as const, sessionId: "prior", selection };
let root: string, store: SessionStore, manager: SessionManager;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "hosty-list-"));
  store = new SessionStore(root);
  manager = new SessionManager(store, new FakeHarnessAdapter(), new AuditReporter(null, null, "hosty.harness"), root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await manager.shutdown();
  await rm(root, { recursive: true, force: true });
});
function create(id: string, fields: Partial<SessionRecord> = {}) {
  const time = new Date(0).toISOString();
  return store.createSession({ id, createdBy: "owner", createdAt: time, updatedAt: time, lastEventSeq: 0,
    title: null, context: null, status: "idle", harnessSessionId: null, ...fields });
}

it("filters by owner and handoff before cold reads and preserves checkpoint order and contents", async () => {
  await create("cold", { ...admission, providerExecution: checkpoint });
  await create("newer", { createdAt: new Date(1000).toISOString(), selection });
  await create("other", { ...admission, createdBy: "another" });
  await create("pending", { ...admission, handoffPending: true });
  const next = { ...checkpoint, sessionId: "started", runId: "run" };
  await store.saveProviderExecution("cold", next);
  const read = vi.spyOn(store, "readProviderExecution");
  const summaries = await manager.listSessions("owner");
  expect(summaries.map(record => record.id)).toEqual(["newer", "cold"]);
  expect(read.mock.calls).toEqual([["cold"]]);
  expect(summaries[1]?.providerExecution).toEqual(next);
  expect((await store.readRecord("cold"))?.providerExecution).toEqual(checkpoint);
  expect((await manager.listSessions("another")).map(record => record.id)).toEqual(["other"]);
  expect((await manager.listSessions()).map(record => record.id).sort()).toEqual(["cold", "newer", "other"]);
});

it("skips a warm provider and projects the runtime mode without persisting it", async () => {
  await create("warm", { ...admission, executionMode: "native", providerExecution: checkpoint });
  const read = vi.spyOn(store, "readProviderExecution");
  const reader = new SessionListReader(store, () => false, id => id === "warm", "docker");
  expect(await reader.list("owner")).toMatchObject([{ executionMode: "docker", providerExecution: checkpoint }]);
  expect(read).not.toHaveBeenCalled();
  expect((await store.readRecord("warm"))?.executionMode).toBe("native");
});

it("looks up each visible issue directly, isolates a damaged outbox and keeps the overview unchanged", async () => {
  await create("broken", admission);
  await create("healthy");
  await create("gap", { lastEventSeq: 3 });
  await writeFile(path.join(root, "sessions", "broken", "provider-execution.json"), "{");
  const overview = vi.spyOn(store, "recoveryIssues");
  const lookup = vi.spyOn(store, "recoveryIssueFor");
  const list = await manager.listSessions("owner");
  expect(lookup.mock.calls.map(([id]) => id).sort()).toEqual(["broken", "gap", "healthy"]);
  expect(list.find(record => record.id === "healthy")?.storageRecovery).toBeUndefined();
  expect((await manager.getSession("gap"))?.storageRecovery).toMatchObject({ state: "required", code: "session_storage_corrupt" });
  expect(overview).not.toHaveBeenCalled();
  const issue = { code: "session_storage_corrupt", message: "The provider execution outbox needs recovery." };
  expect(list.find(record => record.id === "broken")?.storageRecovery).toEqual({ state: "required", ...issue });
  const copy = store.recoveryIssueFor("broken")!;
  expect(copy).toEqual(issue);
  copy.message = "mutated by caller";
  expect(store.recoveryIssueFor("broken")).toEqual(issue);
  expect(store.recoveryIssueFor("healthy")).toBeUndefined();
  expect(store.recoveryIssues()).toEqual(expect.arrayContaining([
    { sessionId: "broken", ...issue }, expect.objectContaining({ sessionId: "gap" }),
  ]));
});

it("hides a removal accepted while another session's provider record is being read", async () => {
  await create("removed");
  await create("slow", admission);
  vi.spyOn(manager, "wakeRemovalCleanup").mockImplementation(() => {});
  vi.spyOn(store, "readProviderExecution").mockImplementationOnce(async id => {
    expect(id).toBe("slow");
    expect(await manager.confirmSessionRemoval("removed", "owner", randomUUID())).toBe(true);
    return null;
  });
  expect((await manager.listSessions("owner")).map(record => record.id)).toEqual(["slow"]);
  expect(await manager.getSession("removed")).toBeNull();
  expect(store.recoveryIssues()).toEqual([]);
});

it("hides a single session when removal is accepted during its own provider read", async () => {
  await create("removing", admission);
  vi.spyOn(manager, "wakeRemovalCleanup").mockImplementation(() => {});
  vi.spyOn(store, "readProviderExecution").mockImplementationOnce(async id => {
    expect(await manager.confirmSessionRemoval(id, "owner", randomUUID())).toBe(true);
    return null;
  });
  expect(await manager.getSession("removing")).toBeNull();
  expect(store.recoveryIssues()).toEqual([]);
});
