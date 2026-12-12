import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createStorageNativeGate } from "./storage-native-gate.js";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "storage-gate-"));
  roots.push(root);
  const store = path.join(root, "provider-runtime", "test");
  const current = path.join(store, "g-" + randomUUID());
  await mkdir(current, { recursive: true });
  vi.stubEnv("HOSTY_PROVIDER_GENERATION", current);
  const check = vi.fn(async () => true);
  return { root, lock: path.join(store, "prepare.lock"), check, gate: createStorageNativeGate(root, root, "test", check) };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

it("checks concurrent work once under a live lock, keeps errors separate and always rechecks a later request", async () => {
  const { lock, check, gate } = await fixture();
  const order: number[] = [];
  const first = gate(async () => {
    expect((await stat(lock)).isDirectory()).toBe(true);
    order.push(1);
    throw new Error("operation failed");
  });
  const second = gate(async () => {
    expect((await stat(lock)).isDirectory()).toBe(true);
    order.push(2);
    return 42;
  });
  await expect(first).rejects.toThrow("operation failed");
  await expect(second).resolves.toEqual({ acquired: true, value: 42 });
  expect(order).toEqual([1, 2]);
  expect(check).toHaveBeenCalledTimes(1);
  await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(gate(async () => "fresh")).resolves.toEqual({ acquired: true, value: "fresh" });
  expect(check).toHaveBeenCalledTimes(2);
});

it("defers a burst of failed checks without leaking inventory errors, backs off and recovers", async () => {
  const { check, gate } = await fixture();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const mutate = vi.fn(async () => 1);
  check.mockRejectedValueOnce(new Error("private command line")).mockResolvedValueOnce(false);
  const burst = async () => {
    const results = await Promise.all(Array.from({ length: 179 }, () => gate(mutate)));
    expect(results.every(result => !result.acquired)).toBe(true);
  };
  await burst();
  clock.mockReturnValue(14_999);
  await burst();
  expect(check).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls).toEqual([["[agent-provider] Storage maintenance deferred", { reason: "process_inventory_unavailable" }]]);
  clock.mockReturnValue(15_000);
  await burst();
  clock.mockReturnValue(44_999);
  await burst();
  expect(check).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenLastCalledWith("[agent-provider] Storage maintenance deferred", { reason: "legacy_process_present" });
  expect(mutate).not.toHaveBeenCalled();
  clock.mockReturnValue(45_000);
  await expect(gate(mutate)).resolves.toEqual({ acquired: true, value: 1 });
  expect(check).toHaveBeenCalledTimes(3);
  expect(mutate).toHaveBeenCalledTimes(1);
});

it("preserves the legacy journal fence and never admits an unbounded batch", async () => {
  const { root, check, gate } = await fixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const mutate = vi.fn(async () => true);
  const batch = await Promise.all(Array.from({ length: 10 }, () => gate(mutate)));
  expect(batch.filter(result => result.acquired)).toHaveLength(4);
  await mkdir(path.join(root, "agent-sessions"));
  await writeFile(path.join(root, "agent-sessions", randomUUID() + ".json"), "{}");
  await expect(gate(mutate)).resolves.toEqual({ acquired: false });
  expect(check).toHaveBeenCalledTimes(1);
  expect(mutate).toHaveBeenCalledTimes(4);
  expect(warn).toHaveBeenCalledWith("[agent-provider] Storage maintenance deferred", { reason: "legacy_execution_unconfirmed" });
});
