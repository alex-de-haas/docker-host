import { createHash, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { StorageCleanupMutation } from "@hosty/agent-provider-runtime";
import { ProviderStore } from "@hosty/agent-provider-runtime/store";
import { expect, test, vi } from "vitest";
import { curatedLockSupported } from "./curated-lock.js";
import { codexMarketplaceCleanup, verifyCuratedHttpTree } from "./marketplace-cleanup.js";
import { catalogTree } from "./marketplace-proof.js";
import { CodexNativeCustody } from "./native-custody.js";

const canonical = { ".agents/plugins/marketplace.json": '{"plugins":[]}', "README.md": "canonical content" };
const tree = new Map(Object.entries(canonical).map(([name, content]) => [name, {
  executable: false, size: Buffer.byteLength(content), sha: createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest("hex"),
}]));

test("canonical HTTP catalogue proof rejects local modifications, extras, Git metadata and symlinks", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hosty-curated-proof-")));
  const inspect = () => verifyCuratedHttpTree(root, tree, new Set(), new AbortController().signal);
  try {
    await mkdir(path.join(root, ".agents", "plugins"), { recursive: true });
    for (const [file, data] of Object.entries(canonical)) await writeFile(path.join(root, file), data);
    expect(await inspect()).toBe(true);
    if (process.platform !== "win32") {
      await chmod(path.join(root, "README.md"), 0o755);
      await expect(inspect()).rejects.toHaveProperty("code", "storage_owner_busy");
      await chmod(path.join(root, "README.md"), 0o644);
    }
    await writeFile(path.join(root, "README.md"), "untrustedly typed");
    await expect(inspect()).rejects.toHaveProperty("code", "storage_owner_busy");
    await writeFile(path.join(root, "README.md"), canonical["README.md"]);
    await mkdir(path.join(root, "local-empty"));
    await expect(inspect()).rejects.toHaveProperty("code", "storage_owner_busy");
    await rm(path.join(root, "local-empty"), { recursive: true });
    await mkdir(path.join(root, ".git"));
    await expect(inspect()).rejects.toHaveProperty("code", "storage_owner_busy");
    await rm(path.join(root, ".git"), { recursive: true });
    await rm(path.join(root, "README.md"));
    await symlink(path.join(root, ".agents/plugins/marketplace.json"), path.join(root, "README.md"), "file");
    await expect(inspect()).rejects.toHaveProperty("code", "storage_owner_busy");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.skipIf(!curatedLockSupported).each(["linked", "corrupt", "mismatched", "full", "blocked-directory"] as const)(
  "online review does not require a usable %s catalog proof cache", async issue => {
    const data = await realpath(await mkdtemp(path.join(os.tmpdir(), "hosty-catalog-proof-recovery-")));
    const tmp = path.join(data, "native-sessions", "reviewed-session", ".tmp");
    const checkout = path.join(tmp, "plugins"), marker = checkout + ".sha";
    const revision = "1".repeat(40), treeId = "2".repeat(40);
    const proofDirectory = path.join(data, "codex-marketplace-proofs"), proofPath = path.join(proofDirectory, revision + ".json");
    const goodProof = JSON.stringify({ version: 1, revision, tree: { ...catalogTree(tree), treeId } });
    const store = new ProviderStore(path.join(data, "agent-sessions"), {
      appId: "fixture.provider", installationId: "storage-install", key: "default",
    });
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("commits?per_page=1")) return Response.json([{ sha: revision, commit: { tree: { sha: treeId } } }]);
      if (url.endsWith(`git/trees/${treeId}?recursive=1`)) return Response.json({
        sha: treeId, truncated: false, tree: [...tree].map(([path, member]) =>
          ({ type: "blob", mode: "100644", path, sha: member.sha, size: member.size })),
      });
      throw new Error("Unreviewed fixture request");
    });
    vi.stubGlobal("fetch", fetch);
    try {
      await store.initialize();
      await mkdir(path.join(checkout, ".agents", "plugins"), { recursive: true });
      for (const [file, bytes] of Object.entries(canonical)) await writeFile(path.join(checkout, file), bytes, { mode: 0o644 });
      await writeFile(marker, revision + "\n");
      await writeFile(path.join(tmp, "plugins.sync.lock"), "");

      let guarded = proofPath;
      let expected = goodProof;
      if (issue === "blocked-directory") {
        guarded = proofDirectory;
        expected = "Unrelated file reserving the directory name";
      } else {
        await mkdir(proofDirectory, { mode: 0o700 });
        if (issue === "corrupt") expected = "{incomplete";
        if (issue === "mismatched") expected = JSON.stringify({
          version: 1, revision, tree: { ...catalogTree(tree), treeId, digest: "7".repeat(64) },
        });
        if (issue === "full") {
          // Exercise the production cap without an unbounded fixture or descriptor fan-out.
          for (let start = 0; start < 4096; start += 64)
            await Promise.all(Array.from({ length: 64 }, (_, index) => writeFile(path.join(proofDirectory, String(start + index)), "reserved")));
          guarded = path.join(proofDirectory, "4095");
          expected = "reserved";
        }
      }
      if (issue !== "full") await writeFile(guarded, expected, { mode: 0o600 });
      if (issue === "linked") await link(proofPath, path.join(proofDirectory, ".crashed-write.tmp"));
      const before = await lstat(guarded, { bigint: true });

      const owner = codexMarketplaceCleanup({ nativeCustody: new CodexNativeCustody(data) }, {
        data, cache: data, store, gate: async action => ({ acquired: true, value: await action() }),
      });
      const reviewed = await owner.inventory();
      expect(reviewed).toHaveLength(1);
      expect(reviewed[0]).toMatchObject({ id: "reviewed-session", files: 3 });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(await readFile(guarded, "utf8")).toBe(expected);
      const after = await lstat(guarded, { bigint: true });
      expect(after.ino).toBe(before.ino);
      expect(after.nlink).toBe(before.nlink);

      vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Offline"); }));
      expect(await owner.inventory()).toEqual([]);
      let started = false, committed = false;
      const operation: StorageCleanupMutation = {
        requestId: randomUUID(), get started() { return started; }, get committed() { return committed; },
        authorize: async () => {}, begin: () => { started = true; }, commit: () => { committed = true; },
      };
      await owner.remove(reviewed[0]!, operation);
      expect(committed).toBe(true);
      await expect(lstat(checkout)).rejects.toHaveProperty("code", "ENOENT");
      await expect(lstat(marker)).rejects.toHaveProperty("code", "ENOENT");
      expect(await readFile(guarded, "utf8")).toBe(expected);
    } finally {
      vi.unstubAllGlobals();
      store.history?.close();
      await rm(data, { recursive: true, force: true });
    }
  },
);
