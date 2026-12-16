import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import type { CodexConnections } from "../connections.js";
import { startRetainedCacheMigration } from "./retained-cache-migration.js";

vi.mock("./legacy-processes.js", () => ({ legacyProcessesDrained: async () => true }));

test("startup stays responsive and a malformed home does not prevent migration of its neighbor", async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "codex-retained-homes-")));
  const data = path.join(base, "data"), cache = path.join(base, "cache");
  const current = path.join(cache, "provider-runtime", "codex-provider", "g-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
  await Promise.all([current, ...["damaged", "healthy"].map(id => path.join(data, "native-sessions", id))]
    .map(dir => mkdir(dir, { recursive: true })));
  let allowCopy!: () => void;
  const copying = new Promise<void>(resolve => { allowCopy = resolve; });
  let started!: () => void;
  const reachedHealthy = new Promise<void>(resolve => { started = resolve; });
  const migrate = vi.fn(async () => {
    started();
    await copying;
    return { items: [{ state: "migrated" }] };
  });
  const connections = {
    nativeStorage: {
      needsMigration: async (id: string) => { if (id === "damaged") throw new Error("Unreadable"); return true; },
      migrate,
    },
    nativeCustody: {
      withExclusive: async (_id: string, operation: () => Promise<unknown>) => ({ acquired: true, value: await operation() }),
    },
  } as unknown as CodexConnections;
  vi.stubEnv("HOSTY_PROVIDER_GENERATION", current);
  const stop = startRetainedCacheMigration(connections, data, cache, async () => false);
  try {
    expect(typeof stop).toBe("function");
    await reachedHealthy;
    expect(migrate).toHaveBeenCalledWith("healthy", expect.any(Function));
    const drained = vi.fn();
    const stopping = stop().then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    allowCopy();
    await stopping;
    expect(drained).toHaveBeenCalledOnce();
  } finally {
    allowCopy();
    await stop();
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  }
});
