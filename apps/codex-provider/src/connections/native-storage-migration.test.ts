import { afterEach, expect, test, vi } from "vitest";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexNativeStorage } from "./native-storage.js";

const injected = vi.hoisted(() => ({
  rename: undefined as ((source: string, target: string) => string | undefined) | undefined,
  open: undefined as ((file: string, flags?: string | number) => string | undefined) | undefined,
  copyBefore: undefined as ((source: string, target: string, mode?: number) => string | undefined) | undefined,
  unlink: undefined as ((file: string) => string | undefined) | undefined,
  copy: undefined as ((source: string, target: string) => Promise<void>) | undefined,
  link: undefined as ((target: string, location: string) => string | undefined | Promise<string | undefined>) | undefined,
  remove: undefined as ((file: string) => Promise<string | undefined>) | undefined,
}));

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const reject = (code?: string) => {
    if (code) throw Object.assign(new Error("injected file operation failure"), { code });
  };
  return {
    ...fs,
    async rename(source: string, target: string) {
      reject(injected.rename?.(source, target));
      return fs.rename(source, target);
    },
    async open(file: string, flags?: string | number, mode?: number) {
      reject(injected.open?.(file, flags));
      return fs.open(file, flags, mode);
    },
    async copyFile(source: string, target: string, flags?: number) {
      reject(injected.copyBefore?.(source, target, flags));
      await fs.copyFile(source, target, flags);
      await injected.copy?.(source, target);
    },
    async symlink(target: string, location: string, type?: "dir" | "file" | "junction") {
      reject(await injected.link?.(target, location));
      return fs.symlink(target, location, type);
    },
    async unlink(file: string) {
      reject(injected.unlink?.(file));
      return fs.unlink(file);
    },
    async rm(file: string, options?: import("node:fs").RmOptions) {
      reject(await injected.remove?.(file));
      return fs.rm(file, options);
    },
  };
});

const roots: string[] = [];
afterEach(async () => {
  injected.rename = undefined;
  injected.link = undefined;
  injected.copy = undefined;
  injected.copyBefore = undefined;
  injected.open = undefined;
  injected.unlink = undefined;
  injected.remove = undefined;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const fenced = <T>(operation: () => Promise<T>) => operation();

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hosty-cache-migration-")));
  roots.push(root);
  const data = path.join(root, "data"), cache = path.join(root, "cache");
  const home = path.join(data, "native-sessions", "legacy");
  const source = path.join(home, "cache", "remote_plugin_catalog");
  const target = path.join(cache, "codex-native-sessions", "legacy", "remote_plugin_catalog");
  await mkdir(path.join(source, "nested"), { recursive: true });
  await mkdir(cache);
  await writeFile(path.join(source, "catalog.json"), "legacy");
  await writeFile(path.join(source, "nested", "second.json"), "more bytes");
  await mkdir(path.join(home, "plugins", "cache"), { recursive: true });
  await writeFile(path.join(home, "plugins", "cache", "local.json"), "local plugin");
  await writeFile(path.join(home, "state_5.sqlite"), "session state");
  return { storage: new CodexNativeStorage(data, cache), root, data, cache, home, source, target };
}

test("moves only the four named caches inside the supplied home fence", async () => {
  const { storage, home, source, target } = await fixture();
  expect(await storage.needsMigration("legacy")).toBe(true);
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  const otherCatalogues = ["codex_apps_tools", "codex_apps_server_info", "codex_app_directory"];
  for (const name of otherCatalogues) {
    const directory = path.join(path.dirname(source), name);
    await mkdir(directory);
    await writeFile(path.join(directory, "from-legacy.json"), name);
  }

  let ran = false;
  injected.copy = async from => {
    if (!from.startsWith(source + path.sep)) return;
    expect((await lstat(source)).isDirectory()).toBe(true);
    expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("legacy");
  };
  const result = await storage.migrate("legacy", async operation => {
    const outcome = await operation();
    expect((await lstat(source)).isSymbolicLink()).toBe(true);
    ran = true;
    return outcome;
  });
  expect(ran).toBe(true);
  expect(result.items).toEqual(["remote_plugin_catalog", ...otherCatalogues].map(name => ({ name, state: "migrated" })));
  for (const name of otherCatalogues) {
    expect((await lstat(path.join(path.dirname(source), name))).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(path.dirname(target), name, "from-legacy.json"), "utf8")).toBe(name);
  }
  expect(await readFile(path.join(source, "nested", "second.json"), "utf8")).toBe("more bytes");
  expect(await readFile(path.join(home, "plugins", "cache", "local.json"), "utf8")).toBe("local plugin");
  expect(await readFile(path.join(home, "state_5.sqlite"), "utf8")).toBe("session state");
  expect(await storage.needsMigration("legacy")).toBe(false);
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("already-cached");
});

test("keeps legacy and warm bytes when a pre-existing cache differs", async () => {
  const { storage, source, target } = await fixture();
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, "catalog.json"), "different");
  const result = await storage.migrate("legacy", fenced);
  expect(result.items[0]).toEqual({ name: "remote_plugin_catalog", state: "conflict", reason: "catalogue-conflict" });
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  expect((await lstat(source)).isDirectory()).toBe(true);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("legacy");
  expect(await readFile(path.join(target, "catalog.json"), "utf8")).toBe("different");
});

test("does not reopen stable conflicted contents; a replaced directory can be reviewed", async () => {
  const { storage, source, target } = await fixture();
  await cp(source, target, { recursive: true });
  const nested = path.join(target, "nested", "second.json");
  await writeFile(nested, "different");
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("conflict");
  expect(await storage.needsMigration("legacy")).toBe(false);

  await writeFile(nested, "more bytes");
  // Nested writes leave the compared root identity/version unchanged. A repeated scheduler
  // pass can report this known conflict without rereading and hashing either tree.
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("conflict");
  await rm(target, { recursive: true });
  await cp(source, target, { recursive: true });
  expect(await storage.needsMigration("legacy")).toBe(true);
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("migrated");
});

test.each(["source", "target"] as const)("preserves both catalogue versions when the %s changes after staging", async (changed) => {
  const { storage, source, target } = await fixture();
  const originalIdentity = (await lstat(path.join(source, "catalog.json"), { bigint: true })).ino;
  const retained = path.join(path.dirname(source), ".hosty-discovery-migration-v1", "remote_plugin_catalog.source");
  injected.link = async (_, location) => {
    if (location === source) {
      const file = path.join(changed === "source" ? retained : target, "catalog.json");
      const before = await lstat(file, { bigint: true });
      await writeFile(file, "changed in place");
      expect((await lstat(file, { bigint: true })).ino).toBe(before.ino);
    }
    return undefined;
  };

  expect((await storage.migrate("legacy", fenced)).items[0]).toEqual({
    name: "remote_plugin_catalog", state: "conflict", reason: "catalogue-conflict",
  });
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  expect(await storage.needsMigration("legacy")).toBe(false);
  expect((await lstat(source)).isDirectory()).toBe(true);
  expect((await lstat(path.join(source, "catalog.json"), { bigint: true })).ino).toBe(originalIdentity);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe(changed === "source" ? "changed in place" : "legacy");
  expect(await readFile(path.join(target, "catalog.json"), "utf8")).toBe(changed === "target" ? "changed in place" : "legacy");
  await expect(lstat(retained)).rejects.toHaveProperty("code", "ENOENT");
});

test("resumes a conflict rollback interrupted after recovering the original pathname", async () => {
  const { storage, source, target } = await fixture();
  const retained = path.join(path.dirname(source), ".hosty-discovery-migration-v1", "remote_plugin_catalog.source");
  injected.link = async (_, location) => {
    if (location === source) await writeFile(path.join(retained, "catalog.json"), "protected mutation");
    return undefined;
  };
  injected.unlink = file => file.endsWith("remote_plugin_catalog.json") ? "EIO" : undefined;
  await expect(storage.migrate("legacy", fenced)).rejects.toThrow("injected");
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("protected mutation");
  expect(await storage.hasPendingMigration("legacy")).toBe(true);

  injected.unlink = undefined;
  injected.link = undefined;
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("conflict");
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("protected mutation");
  expect(await readFile(path.join(target, "catalog.json"), "utf8")).toBe("legacy");
});

test("resumes a published copy without admitting an unfenced native open", async () => {
  const { storage, source, target } = await fixture();
  injected.link = (_, location) => location === source ? "EIO" : undefined;
  await expect(storage.migrate("legacy", fenced)).rejects.toThrow("injected");
  expect(await storage.hasPendingMigration("legacy")).toBe(true);
  expect(await readFile(path.join(target, "catalog.json"), "utf8")).toBe("legacy");
  await expect(storage.prepare("legacy", true)).rejects.toThrow("fenced recovery");

  injected.link = undefined;
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("migrated");
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("legacy");
});

test("copies and verifies across volumes and can resume after partial retirement", async () => {
  const { storage, source, target } = await fixture();
  const retained = path.join(path.dirname(source), ".hosty-discovery-migration-v1", "remote_plugin_catalog.source");
  injected.copyBefore = (_, __, mode) => mode === (constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE) ? "EXDEV" : undefined;
  injected.remove = async file => {
    if (!file.endsWith("remote_plugin_catalog.source")) return;
    await rm(path.join(file, "catalog.json"));
    return "EIO";
  };
  await expect(storage.migrate("legacy", fenced)).rejects.toThrow("injected");
  expect(await storage.hasPendingMigration("legacy")).toBe(true);
  expect(await readFile(path.join(target, "catalog.json"), "utf8")).toBe("legacy");
  expect(await readFile(path.join(source, "nested", "second.json"), "utf8")).toBe("more bytes");
  await expect(lstat(path.join(retained, "catalog.json"))).rejects.toHaveProperty("code", "ENOENT");

  injected.remove = undefined;
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("migrated");
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  expect(await readdir(path.dirname(target))).toEqual(["remote_plugin_catalog"]);
  await expect(lstat(retained)).rejects.toHaveProperty("code", "ENOENT");
});

test.each([["copy", "ENOSPC"], ["verify", "EDQUOT"]] as const)(
  "reopens the original catalogue after %s hits %s, then retries migration", async (phase, failure) => {
    const { storage, home, source, target } = await fixture();
    const original = await lstat(source, { bigint: true });
    if (phase === "copy") injected.copyBefore = file => path.basename(file) === "second.json" ? failure : undefined;
    else injected.open = (file, flags) => typeof flags === "number" && file.includes(".staging" + path.sep) ? failure : undefined;

    expect((await storage.migrate("legacy", fenced)).items[0]).toEqual({
      name: "remote_plugin_catalog", state: "blocked", reason: "cache-space-unavailable",
    });
    expect(await storage.hasPendingMigration("legacy")).toBe(false);
    expect(await storage.needsMigration("legacy")).toBe(true);
    expect(await storage.prepare("legacy", false)).toBe(home);
    expect((await lstat(source, { bigint: true })).ino).toBe(original.ino);
    expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("legacy");
    expect((await readdir(path.dirname(target))).some(name => name.endsWith(".staging"))).toBe(false);

    injected.copyBefore = undefined;
    injected.open = undefined;
    expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("migrated");
    expect(await readFile(path.join(target, "nested", "second.json"), "utf8")).toBe("more bytes");
  });

test.each(["stage", "journal"] as const)("retains recovery evidence when the %s cannot be removed", async which => {
  const { storage, source, target } = await fixture();
  injected.copyBefore = file => path.basename(file) === "second.json" ? "ENOSPC" : undefined;
  if (which === "stage") injected.remove = async file => file.endsWith(".staging") ? "EPERM" : undefined;
  else injected.unlink = file => file.endsWith("remote_plugin_catalog.json") ? "EIO" : undefined;

  expect((await storage.migrate("legacy", fenced)).items[0]).toEqual({
    name: "remote_plugin_catalog", state: "blocked", reason: "cache-space-recovery-pending",
  });
  expect(await storage.hasPendingMigration("legacy")).toBe(true);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("legacy");
  expect((await readdir(path.dirname(target))).some(name => name.endsWith(".staging"))).toBe(which === "stage");

  injected.copyBefore = undefined;
  injected.remove = undefined;
  injected.unlink = undefined;
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("migrated");
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
});

test("keeps a conflicting destination when cancelling its own unpublished partial copy", async () => {
  const { storage, source, target } = await fixture();
  injected.copy = async (_, destination) => {
    if (path.basename(destination) !== "catalog.json") return;
    await mkdir(target);
    await writeFile(path.join(target, "catalog.json"), "unrelated warm cache");
    throw Object.assign(new Error("injected quota failure"), { code: "EDQUOT" });
  };
  expect((await storage.migrate("legacy", fenced)).items[0]?.reason).toBe("cache-space-unavailable");
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("legacy");
  expect(await readFile(path.join(target, "catalog.json"), "utf8")).toBe("unrelated warm cache");
  expect(await readdir(path.dirname(target))).toEqual(["remote_plugin_catalog"]);
  injected.copy = undefined;
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("conflict");
});

test("keeps a replacement staging directory and its journal when ownership cannot be reverified", async () => {
  const { storage, source, target } = await fixture();
  injected.copy = async (_, destination) => {
    if (path.basename(destination) !== "catalog.json") return;
    const stage = path.dirname(destination);
    await rename(stage, stage + ".original");
    await mkdir(stage);
    await writeFile(path.join(stage, "foreign.json"), "leave this file alone");
    throw Object.assign(new Error("injected quota failure"), { code: "EDQUOT" });
  };
  expect((await storage.migrate("legacy", fenced)).items[0]?.reason).toBe("cache-space-recovery-pending");
  expect(await storage.hasPendingMigration("legacy")).toBe(true);
  const stage = (await readdir(path.dirname(target))).find(name => name.endsWith(".staging"))!;
  expect(await readFile(path.join(path.dirname(target), stage, "foreign.json"), "utf8")).toBe("leave this file alone");
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("legacy");
  injected.copy = undefined;
  expect((await storage.migrate("legacy", fenced)).items[0]?.reason).toBe("catalogue-conflict");
  expect(await readFile(path.join(path.dirname(target), stage, "foreign.json"), "utf8")).toBe("leave this file alone");
});

test.each(["identity", "contents"] as const)("keeps recovery evidence when the original native path changes %s", async changed => {
  const { storage, source } = await fixture();
  injected.copy = async (_, destination) => {
    if (path.basename(destination) !== "catalog.json") return;
    if (changed === "identity") {
      await rename(source, source + ".original");
      await cp(source + ".original", source, { recursive: true });
    } else await writeFile(path.join(source, "catalog.json"), "updated legacy bytes");
    throw Object.assign(new Error("injected quota failure"), { code: "EDQUOT" });
  };
  expect((await storage.migrate("legacy", fenced)).items[0]?.reason).toBe("cache-space-recovery-pending");
  expect(await storage.hasPendingMigration("legacy")).toBe(true);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe(changed === "identity" ? "legacy" : "updated legacy bytes");
  if (changed === "identity") expect(await readFile(path.join(source + ".original", "catalog.json"), "utf8")).toBe("legacy");
});

test("keeps the source when a cross-volume staged copy fails its integrity check", async () => {
  const { storage, source, target } = await fixture();
  injected.copyBefore = (_, __, mode) => mode === (constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE) ? "EXDEV" : undefined;
  injected.copy = async (_, destination) => {
    if (path.basename(destination) === "catalog.json") await writeFile(destination, "damaged");
  };
  expect((await storage.migrate("legacy", fenced)).items[0]).toEqual({
    name: "remote_plugin_catalog", state: "blocked", reason: "catalogue-conflict",
  });
  expect(await storage.hasPendingMigration("legacy")).toBe(true);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("legacy");
  await expect(lstat(target)).rejects.toHaveProperty("code", "ENOENT");

  injected.copy = undefined;
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("migrated");
  expect(await readFile(path.join(target, "catalog.json"), "utf8")).toBe("legacy");
});

test("restores the original directory if the final compatibility link is rejected", async () => {
  const { storage, source, target } = await fixture();
  injected.link = (_, location) => location === source ? "EPERM" : undefined;
  expect((await storage.migrate("legacy", fenced)).items[0]).toEqual({
    name: "remote_plugin_catalog", state: "blocked", reason: "cache-links-unavailable",
  });
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  expect((await lstat(source)).isDirectory()).toBe(true);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("legacy");
  expect(await readFile(path.join(target, "catalog.json"), "utf8")).toBe("legacy");
});

test("rejects redirected catalogue children without claiming or altering their targets", async () => {
  const { storage, home, source, target } = await fixture();
  const unrelated = path.join(home, "plugins", "cache");
  await symlink(unrelated, path.join(source, "foreign"), process.platform === "win32" ? "junction" : "dir");
  expect((await storage.migrate("legacy", fenced)).items[0]).toEqual({
    name: "remote_plugin_catalog", state: "blocked", reason: "unsupported-catalogue-entry",
  });
  expect(await readFile(path.join(unrelated, "local.json"), "utf8")).toBe("local plugin");
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  await expect(lstat(target)).rejects.toHaveProperty("code", "ENOENT");
});

async function restoreDataOnly(root: string, data: string, cache?: string) {
  const backup = path.join(root, "data-archive");
  // The primary-data archive preserves ordinary files and omits the compatibility links to cache.
  await cp(data, backup, { recursive: true, filter: async entry => !(await lstat(entry)).isSymbolicLink() });
  await rm(data, { recursive: true });
  if (cache) await rm(cache, { recursive: true });
  await cp(backup, data, { recursive: true });
}

test("recovers a precommit retained catalogue from a cold primary-data restore", async () => {
  const { storage, root, data, cache, home, source, target } = await fixture();
  injected.link = (_, location) => location === source ? "EIO" : undefined;
  await expect(storage.migrate("legacy", fenced)).rejects.toThrow("injected");
  await restoreDataOnly(root, data, cache);
  injected.link = undefined;

  expect(await storage.hasPendingMigration("legacy")).toBe(true);
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("legacy-recovered");
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  expect(await storage.prepare("legacy", false)).toBe(home);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("legacy");
  expect(await readFile(path.join(source, "nested", "second.json"), "utf8")).toBe("more bytes");
  expect(await readFile(path.join(home, "state_5.sqlite"), "utf8")).toBe("session state");
  await expect(lstat(target)).rejects.toHaveProperty("code", "ENOENT");
});

test("admits cold discovery when a committed restore lost the cache volume", async () => {
  const { storage, root, data, cache, home, source, target } = await fixture();
  injected.unlink = file => file.endsWith("remote_plugin_catalog.json") ? "EIO" : undefined;
  await expect(storage.migrate("legacy", fenced)).rejects.toThrow("injected");
  expect((await lstat(source)).isSymbolicLink()).toBe(true);
  await restoreDataOnly(root, data, cache);
  injected.unlink = undefined;

  expect(await storage.hasPendingMigration("legacy")).toBe(true);
  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("cache-cold");
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  expect(await storage.prepare("legacy", false)).toBe(home);
  expect((await lstat(source)).isSymbolicLink()).toBe(true);
  expect(await readdir(target)).toEqual([]);
  expect(await readFile(path.join(home, "state_5.sqlite"), "utf8")).toBe("session state");
});

test("reuses a newer warm cache when a fully retired receipt appears in a data restore", async () => {
  const { storage, root, data, home, source, target } = await fixture();
  injected.unlink = file => file.endsWith("remote_plugin_catalog.json") ? "EIO" : undefined;
  await expect(storage.migrate("legacy", fenced)).rejects.toThrow("injected");
  await restoreDataOnly(root, data);
  await writeFile(path.join(target, "catalog.json"), "newer cache");
  injected.unlink = undefined;

  expect((await storage.migrate("legacy", fenced)).items[0]?.state).toBe("already-cached");
  expect(await storage.hasPendingMigration("legacy")).toBe(false);
  expect(await storage.prepare("legacy", false)).toBe(home);
  expect(await readFile(path.join(source, "catalog.json"), "utf8")).toBe("newer cache");
});
