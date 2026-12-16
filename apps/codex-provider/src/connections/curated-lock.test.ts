import { link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { curatedLockSupported, withCuratedLock } from "./curated-lock.js";

test.skipIf(!curatedLockSupported)("the native sync lock stays held throughout cleanup and releases after failure", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hosty-curated-lock-"));
  try {
    await writeFile(path.join(tmp, "plugins.sync.lock"), "");
    await expect(withCuratedLock(tmp, async () => {
      expect(await withCuratedLock(tmp, async () => "entered")).toBeUndefined();
      throw new Error("cleanup interrupted");
    })).rejects.toThrow("cleanup interrupted");
    expect(await withCuratedLock(tmp, async () => "retried")).toBe("retried");
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test.skipIf(!curatedLockSupported)("missing and aliased lock files protect the catalog", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hosty-curated-alias-"));
  const lock = path.join(tmp, "plugins.sync.lock"), other = path.join(tmp, "other");
  try {
    const attempt = () => withCuratedLock(tmp, async () => "entered");
    expect(await attempt()).toBeUndefined();
    await writeFile(other, "");
    await symlink(other, lock);
    expect(await attempt()).toBeUndefined();
    await rm(lock);
    await link(other, lock);
    expect(await attempt()).toBeUndefined();
  } finally { await rm(tmp, { recursive: true, force: true }); }
});
