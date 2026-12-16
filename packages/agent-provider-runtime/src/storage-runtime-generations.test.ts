import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { providerRuntimeCleanup } from "./storage-runtime-generations.js";
import { ProviderStorageCleanup } from "./storage-cleanup.js";

afterEach(() => vi.unstubAllEnvs());

it("removes only the reviewed unused generation and keeps current, two fallbacks, and a detached lease", async () => {
  const cache = await realpath(await mkdtemp(path.join(os.tmpdir(), "hosty-provider-generations-")));
  const runtime = "fixture-provider", root = path.join(cache, "provider-runtime", runtime);
  let live: DatabaseSync | undefined;
  try {
    await mkdir(root, { recursive: true });
    async function generation(when: number, format: "current" | "legacy" | "unmarked" | "malformed" = "current") {
      const key = "a".repeat(64);
      const id = `${format === "legacy" || format === "unmarked" ? key : "g"}-${randomUUID()}`, directory = path.join(root, id);
      await mkdir(directory);
      await writeFile(path.join(directory, "bundle.json"), format === "malformed" ? "fixture unrecognized bundle" :
        JSON.stringify({ key, slug: runtime, files: [["payload.bin", 5]] }));
      await writeFile(path.join(directory, "payload.bin"), "cache");
      if (format !== "unmarked") {
        const db = new DatabaseSync(path.join(directory, ".generation-use.sqlite"));
        try { db.exec("CREATE TABLE generation(id INTEGER PRIMARY KEY); INSERT INTO generation VALUES(1)"); }
        finally { db.close(); }
      }
      await utimes(directory, when, when);
      return { id, directory };
    }
    const current = await generation(5), newest = await generation(4), next = await generation(3), old = await generation(2, "legacy"), held = await generation(1);
    const unmarked = await generation(0, "unmarked"), malformed = await generation(100, "malformed");
    const marker = path.join(held.directory, ".generation-use.sqlite");
    live = new DatabaseSync(marker, { readOnly: true });
    live.exec("BEGIN; SELECT id FROM generation");
    vi.stubEnv("HOSTY_PROVIDER_GENERATION", current.directory);
    const owner = providerRuntimeCleanup(cache, runtime), [candidate] = await owner.inventory();
    expect(candidate).toMatchObject({ id: old.id, files: 3 });
    const actor = { version: 2 as const, kind: "storage-maintenance" as const, key: "default", operation: "apply", principalId: "admin", userId: "fixture",
      hostRole: "host.admin", callerAppId: null, callerInstallation: null, resourceIds: ["provider-runtime", "cache", "c".repeat(64)] };
    const scope = { groupId: "provider-runtime", installationId: "fixture-installation", mode: "cache" as const };
    const data = path.join(cache, "fixture-data");
    await mkdir(data);
    const storage = new ProviderStorageCleanup(data, { [scope.groupId]: owner }), authorize = async () => {};
    const preview = await storage.execute(scope, {}, actor, authorize);
    expect(preview).toMatchObject({ eligibleFiles: 3 });
    await expect(storage.execute(scope, { requestId: randomUUID(), planDigest: (preview as { planDigest: string }).planDigest }, actor, authorize))
      .resolves.toMatchObject({ removedFiles: 3, skippedFiles: 0 });
    await expect(lstat(old.directory)).rejects.toHaveProperty("code", "ENOENT");
    for (const left of [current, newest, next, held, unmarked, malformed]) expect(await readFile(path.join(left.directory, "payload.bin"), "utf8")).toBe("cache");
    expect(await owner.inventory()).toEqual([]);
  } finally { live?.close(); await rm(cache, { recursive: true, force: true }); }
});
