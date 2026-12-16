import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { SessionRemovals } from "./removals.js";

it("persists longer delays for stuck cleanup without delaying active stop recovery", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "harness-backoff-"));
  let jobs = new SessionRemovals(directory);
  try {
    jobs.accept("stuck", "alice", "request");
    jobs.readyToErase("stuck");
    jobs.erased("stuck");
    for (let i = 0; i < 12; i++) jobs.defer("stuck", i % 2 ? "discard_pending" : "native_context_busy", 0);
    jobs.close();
    jobs = new SessionRemovals(directory);
    expect(jobs.due(899_999)).toEqual([]);
    expect(jobs.due(900_000)).toMatchObject([{ sessionId: "stuck" }]);
    jobs.defer("stuck", "cleanup_unavailable", 900_000);
    jobs.accept("active", "alice", "stop-request");
    for (let i = 0; i < 12; i++) jobs.defer("active", "exit_unconfirmed", 900_000);
    expect(jobs.due(960_000)).toMatchObject([{ sessionId: "active" }]);
  } finally { jobs.close(); rmSync(directory, { recursive: true, force: true }); }
});

it("resumes the original confirmed removal after restart, retaining ownership and backoff", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "harness-delete-"));
  let jobs = new SessionRemovals(directory);
  try {
    jobs.accept("selected", "alice", "first-request");
    jobs.accept("selected", "alice", "second-request");
    expect(() => jobs.accept("selected", "bob", "stale-request")).toThrow("different owner");
    jobs.defer("selected", "provider_unavailable", 1000);
    jobs.close();
    jobs = new SessionRemovals(directory);
    expect(jobs.due(1999)).toEqual([]);
    expect(jobs.due(2000)).toMatchObject([{ sessionId: "selected", owner: "alice", requestId: "first-request" }]);
    jobs.completed("selected");
    jobs.defer("selected", "stale_callback", 3000);
    jobs.accept("selected", "alice", "another-request");
    expect(jobs.due(99999)).toEqual([]);
    expect(jobs.read("selected")).toMatchObject({ state: "removed", reason: null, requestId: "first-request" });
    expect(jobs.read("sibling")).toBeUndefined();
  } finally {
    jobs.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
