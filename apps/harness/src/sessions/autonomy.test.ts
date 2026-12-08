import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "./manager.js";
import { SessionStore } from "./store.js";
import { AuditReporter } from "../audit.js";
import type { HarnessAdapter, HarnessStartOptions } from "../harness/adapter.js";
let dir: string, store: SessionStore, manager: SessionManager;
let starts: HarnessStartOptions[];
const stop = vi.fn(async () => {});
const adapter: HarnessAdapter = {
  name: "recording", capabilities: { questions: false, appMcp: false, liveReconfigure: false, autoAllow: false, denyReason: false },
  probe: async () => ({ available: true }),
  start: options => { starts.push(options); return { send: () => {}, stop, interrupt: async () => {}, setMcpServers: async () => false, resolveApproval: () => false, resolveQuestion: () => false }; },
};
const build = () => new SessionManager(store, adapter, new AuditReporter(null, null, "harness"), dir);
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "hosty-autonomy-")); store = new SessionStore(dir); starts = []; stop.mockClear(); manager = build(); });
afterEach(async () => { await manager.shutdown(); await rm(dir, { recursive: true, force: true }); });
it("resumes a pre-upgrade Normal chat with the same native history and no selectable command policy", async () => {
  const record = await manager.createSession({ createdBy: "admin" });
  await manager.postMessage(record.id, "inspect");
  expect(starts[0]).not.toHaveProperty("autonomy");
  starts[0]!.onEvent({ type: "harness_session", harnessSessionId: "native-history" });
  starts[0]!.onEvent({ type: "result", status: "success" });
  await vi.waitFor(async () => expect((await manager.getSession(record.id))?.status).toBe("idle"));
  await manager.shutdown();
  store = new SessionStore(dir);
  const saved = (await store.readRecord(record.id))!;
  await store.saveRecord({ ...saved, autonomy: "normal", autonomyRevision: 3 });
  manager = build();
  await manager.postMessage(record.id, "continue");
  expect(starts[1]?.resumeHarnessSessionId).toBe("native-history");
  expect(starts[1]).not.toHaveProperty("autonomy");
});
