import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { WorkerJournal } from "./journal.js";
import type { WorkerRunRequest } from "./contracts.js";

vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(rename).mockReset().mockImplementation((await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename);
  for (const action of cleanup.splice(0).reverse()) await action();
});
const request = (): WorkerRunRequest => ({ conversationId: "chat", binding: { connectionId: "account", connectionRevision: 1, harnessKind: "codex" },
  selection: { model: null, reasoningEffort: null }, resource: { kind: "conversation", id: "chat" }, input: "test", options: {}, autoAllowedPrefixes: [] });
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "harness-journal-io-")); cleanup.push(() => rm(root, { recursive: true, force: true }));
  const journal = new WorkerJournal(root); await journal.initialize();
  return { journal, root };
}
it("retries a temporary Windows sharing violation when saving a state transition", async () => {
  const { journal } = await fixture();
  await journal.accept("run", request());
  const before = vi.mocked(rename).mock.calls.length;
  vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error("sharing violation"), { code: "EPERM" }));
  await journal.update("run", "running");
  expect(vi.mocked(rename).mock.calls.length - before).toBe(2);
  expect((await journal.load("run")).receipt).toMatchObject({ runId: "run", state: "running" });
});
it("fences an uncertain write and recovers a legacy running receipt after restart", async () => {
  const { journal, root } = await fixture();
  await journal.accept("run", request()); await journal.update("run", "running");
  const file = path.join(root, "run.json"), legacy = JSON.parse(await readFile(file, "utf8"));
  legacy.receipt.usage = { sequence: 3, activeMs: 1000, unknown: false };
  await writeFile(file, JSON.stringify(legacy));
  vi.mocked(rename).mockRejectedValue(Object.assign(new Error("disk unavailable"), { code: "ENOSPC" }));
  await expect(journal.update("run", "completed")).rejects.toMatchObject({ uncertain: true, cause: { code: "ENOSPC" } });
  await expect(journal.load("run")).rejects.toMatchObject({ code: "run_storage_uncertain" });
  expect(JSON.parse(await readFile(file, "utf8")).receipt.state).toBe("running");
  vi.mocked(rename).mockImplementation((await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename);
  const reopened = new WorkerJournal(root); await reopened.initialize();
  const { receipt } = await reopened.load("run");
  expect(receipt.state).toBe("interrupted");
  expect(receipt).not.toHaveProperty("usage");
});

it("retains every accepted native event at the per-run byte limit and can still commit a terminal receipt", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "worker-limit-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const journal = new WorkerJournal(root, undefined, 1024, "local", path.join(root, "attempts.sqlite"));
  cleanup.push(async () => journal.close());
  await journal.initialize(); await journal.accept("run", request()); await journal.accept("other", request());
  await journal.append("run", { type: "assistant_delta", text: "a".repeat(600) });
  await expect(journal.append("run", { type: "assistant_delta", text: "b".repeat(600) })).rejects.toMatchObject({ code: "event_limit" });
  expect((await journal.load("run")).events.map(frame => frame.event)).toEqual([{ type: "assistant_delta", text: "a".repeat(600) }]);
  await journal.append("other", { type: "assistant_text", text: "unrelated" });
  await journal.update("run", "cancelled");
  expect((await journal.load("run")).receipt.state).toBe("cancelled");
});
