import { CodexConnections } from "../connections.js";
import { afterEach, expect, test } from "vitest";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexNativeStorage } from "./native-storage.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "hosty-codex-storage-"));
  roots.push(root);
  const data = path.join(root, "data"), cache = path.join(root, "cache");
  await Promise.all([mkdir(data), mkdir(cache)]);
  return { data, cache, storage: new CodexNativeStorage(data, cache) };
}

test("keeps the same legacy paths during preparation and a retained native reader", async () => {
  const { data, cache, storage } = await fixture();
  const home = path.join(data, "native-sessions", "legacy");
  for (const relative of ["cache/remote_plugin_catalog", "cache/codex_apps_tools", "cache/unclassified", "plugins/cache/local/plugin", "sessions"])
    await mkdir(path.join(home, relative), { recursive: true });
  const durableFiles = ["cache/remote_plugin_catalog/catalog.json", "cache/codex_apps_tools/tools.json",
    "cache/unclassified/unknown.json", "plugins/cache/local/plugin/manifest.json", "sessions/thread.jsonl", "state_5.sqlite", "config.toml"];
  for (const relative of durableFiles) await writeFile(path.join(home, relative), relative);

  const legacy = path.join(home, "cache", "remote_plugin_catalog");
  const reader = await open(path.join(legacy, "catalog.json"));
  try {
    const previous = await lstat(legacy, { bigint: true });
    await Promise.all([storage.prepare("legacy", true), storage.prepare("legacy", false)]);
    const current = await lstat(legacy, { bigint: true });
    expect(current.isDirectory()).toBe(true);
    expect(current.ino).toBe(previous.ino);
    expect(current.dev).toBe(previous.dev);
    expect(await reader.readFile("utf8")).toBe("cache/remote_plugin_catalog/catalog.json");
    for (const relative of durableFiles) expect(await readFile(path.join(home, relative), "utf8")).toBe(relative);
    const target = path.join(cache, "codex-native-sessions", "legacy");
    await expect(lstat(path.join(target, "remote_plugin_catalog"))).rejects.toHaveProperty("code", "ENOENT");
    expect((await lstat(path.join(home, "cache", "codex_apps_server_info"))).isSymbolicLink()).toBe(true);
  } finally { await reader.close(); }
});

test("recreates missing cache targets and isolates two sessions", async () => {
  const { cache, storage } = await fixture();
  const first = path.join(await storage.prepare("first", true), "cache", "codex_apps_tools");
  const second = path.join(await storage.prepare("second", true), "cache", "codex_apps_tools");
  await writeFile(path.join(first, "catalog.json"), "first");
  await writeFile(path.join(second, "catalog.json"), "second");
  expect(await readFile(path.join(first, "catalog.json"), "utf8")).toBe("first");

  await rm(path.join(cache, "codex-native-sessions", "first"), { recursive: true });
  await storage.prepare("first", false);

  expect(await readdir(first)).toEqual([]);
  expect(await readFile(path.join(second, "catalog.json"), "utf8")).toBe("second");
});

test("inspection rebuilds omitted links without moving an existing data directory", async () => {
  const { data, cache, storage } = await fixture();
  const home = path.join(data, "native-sessions", "restored");
  const tools = path.join(home, "cache", "codex_apps_tools");
  await mkdir(tools, { recursive: true });
  await writeFile(path.join(tools, "catalog.json"), "restored");
  const discovery = path.join(home, "cache", "remote_plugin_catalog");

  expect(await storage.prepare("restored", false)).toBe(await storage.prepare("restored", false));
  expect((await lstat(discovery)).isSymbolicLink()).toBe(true);
  expect((await lstat(tools)).isDirectory()).toBe(true);
  expect(await readFile(path.join(tools, "catalog.json"), "utf8")).toBe("restored");
  await writeFile(path.join(discovery, "catalog.json"), "new");
  expect(await readFile(path.join(cache, "codex-native-sessions", "restored", "remote_plugin_catalog", "catalog.json"), "utf8")).toBe("new");
});

test("retains an older archive directory beside separate warm cache bytes", async () => {
  const { cache, storage } = await fixture();
  const home = await storage.prepare("cold", true);
  const link = path.join(home, "cache", "codex_apps_tools");
  await writeFile(path.join(link, "catalog.json"), "warm");
  await rm(link, { force: true });
  await mkdir(link);
  await writeFile(path.join(link, "catalog.json"), "restored");

  await storage.prepare("cold", true);

  expect((await lstat(link)).isDirectory()).toBe(true);
  expect(await readFile(path.join(link, "catalog.json"), "utf8")).toBe("restored");
  const target = path.join(cache, "codex-native-sessions", "cold", "codex_apps_tools");
  expect(await readFile(path.join(target, "catalog.json"), "utf8")).toBe("warm");
});

test("rebinds a missing path while preserving an older incomplete staging link", async () => {
  const { cache, storage } = await fixture();
  const home = await storage.prepare("retry", true);
  const source = path.join(home, "cache"), target = path.join(cache, "codex-native-sessions", "retry", "codex_apps_tools");
  const link = path.join(source, "codex_apps_tools"), staged = path.join(source, ".hosty-codex_apps_tools");
  await writeFile(path.join(link, "catalog.json"), "kept");
  await rename(link, staged);

  await storage.prepare("retry", true);

  expect(await readFile(path.join(staged, "catalog.json"), "utf8")).toBe("kept");
  expect(await readFile(path.join(link, "catalog.json"), "utf8")).toBe("kept");
  expect(await readFile(path.join(target, "catalog.json"), "utf8")).toBe("kept");
});

test("refuses a managed cache redirect outside its session", async () => {
  const { cache, storage } = await fixture();
  const home = await storage.prepare("session", true);
  const link = path.join(home, "cache", "codex_apps_tools");
  await rm(link, { force: true });
  await symlink(cache, link, process.platform === "win32" ? "junction" : "dir");

  await expect(storage.prepare("session", false)).rejects.toThrow("redirects");
  await expect(storage.prepare("../outside", true)).rejects.toThrow("Invalid native session");
});


const fenced = <T>(operation: () => Promise<T>) => operation();

test.each(["same-root", "foreign-parent", "missing-parent"] as const)(
  "rejects a %s cache before either native preparation or migration creates directories", async kind => {
    const { data } = await fixture();
    const root = path.dirname(data), other = path.join(root, "other-installation");
    if (kind === "foreign-parent") await mkdir(other);
    const suspect = kind === "same-root" ? data : path.join(other, "cache");
    const storage = new CodexNativeStorage(data, suspect);
    const retained = path.join(data, "native-sessions", "legacy", "cache", "remote_plugin_catalog");
    await mkdir(retained, { recursive: true });
    await writeFile(path.join(retained, "catalog.json"), "legacy bytes");

    await expect(storage.prepare("fresh", true)).rejects.toThrow();
    await expect(storage.prepare("legacy", false)).rejects.toThrow();
    await expect(storage.migrate("legacy", fenced)).rejects.toThrow();
    await expect(lstat(path.join(data, "native-sessions", "fresh"))).rejects.toHaveProperty("code", "ENOENT");
    await expect(lstat(path.join(suspect, "codex-native-sessions"))).rejects.toHaveProperty("code", "ENOENT");
    if (kind !== "same-root") await expect(lstat(suspect)).rejects.toHaveProperty("code", "ENOENT");
    if (kind === "missing-parent") await expect(lstat(other)).rejects.toHaveProperty("code", "ENOENT");
    expect(await readFile(path.join(retained, "catalog.json"), "utf8")).toBe("legacy bytes");
  },
);

test("rejects a redirected cache root after cold loss without modifying its destination", async () => {
  const { data, cache, storage } = await fixture();
  const home = await storage.prepare("retained", true);
  const link = path.join(home, "cache", "remote_plugin_catalog");
  await rm(cache, { recursive: true });
  const foreign = path.join(path.dirname(data), "foreign-cache");
  await mkdir(foreign);
  await symlink(foreign, cache, process.platform === "win32" ? "junction" : "dir");

  await expect(storage.prepare("retained", false)).rejects.toThrow("physical managed storage roots");
  await expect(storage.prepare("fresh", true)).rejects.toThrow("physical managed storage roots");
  await expect(storage.migrate("retained", fenced)).rejects.toThrow("physical managed storage roots");
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await readdir(foreign)).toEqual([]);
});

test("rejects a redirected data root even with a trailing separator", async () => {
  const { data, cache } = await fixture();
  const foreign = path.join(path.dirname(data), "foreign-data");
  const retained = path.join(foreign, "native-sessions", "legacy", "cache", "remote_plugin_catalog");
  await mkdir(retained, { recursive: true });
  await writeFile(path.join(retained, "catalog.json"), "legacy bytes");
  await rm(data, { recursive: true });
  await symlink(foreign, data, process.platform === "win32" ? "junction" : "dir");
  const storage = new CodexNativeStorage(data + path.sep, cache);

  await expect(storage.prepare("fresh", true)).rejects.toThrow("physical managed storage roots");
  await expect(storage.migrate("legacy", fenced)).rejects.toThrow("physical managed storage roots");
  await expect(lstat(path.join(foreign, "native-sessions", "fresh"))).rejects.toHaveProperty("code", "ENOENT");
  expect(await readFile(path.join(retained, "catalog.json"), "utf8")).toBe("legacy bytes");
  expect(await readdir(cache)).toEqual([]);
});

test("recreates a missing physical cache sibling but leaves an unconfigured cache alone", async () => {
  const { data, cache, storage } = await fixture();
  const home = await storage.prepare("retained", true);
  await rm(cache, { recursive: true });
  expect(await storage.prepare("absent", false)).toBeNull();
  await expect(lstat(cache)).rejects.toHaveProperty("code", "ENOENT");
  expect(await storage.prepare("retained", false)).toBe(home);
  expect((await lstat(cache)).isDirectory()).toBe(true);

  const local = new CodexNativeStorage(data, null);
  const location = await local.prepare("local-only", true);
  expect(location).toBe(path.join(await realpath(data), "native-sessions", "local-only"));
  expect(await local.prepare("local-only", false)).toBe(location);
  expect((await local.migrate("local-only", fenced)).items).toEqual([]);
  await expect(lstat(path.join(location, "cache"))).rejects.toHaveProperty("code", "ENOENT");
});

test("physically erases reviewed resume files under home custody and preserves offline plugins, credentials, local content and siblings", async () => {
  const { data, cache } = await fixture();
  const provider = new CodexConnections(data, cache, { get: async () => null, set: async () => {}, delete: async () => {} });
  const target = { sessionId: "owned", nativeId: "thread", bindings: [] };
  const home = path.join(data, "native-sessions", "owned"), sibling = path.join(data, "native-sessions", "sibling");
  const privateFiles = ["sessions/thread.jsonl", "archived_sessions/previous.jsonl", "generated_images/thread/image.png",
    "generated_images/thread/animation.gif", "state_5.sqlite", "state_5.sqlite-wal", "history.jsonl"];
  const protectedFiles = ["plugins/cache/local/offline-plugin", "auth.json", "config.toml", "unrecognized-file"];
  for (const relative of [...privateFiles, ...protectedFiles]) {
    await mkdir(path.dirname(path.join(home, relative)), { recursive: true });
    await writeFile(path.join(home, relative), relative);
  }
  await mkdir(sibling); await writeFile(path.join(sibling, "history.jsonl"), "sibling");
  const reader = await provider.nativeCustody.acquireReader("owned");
  await expect(provider.eraseNativeContext(target, "apply")).rejects.toMatchObject({ code: "native_context_conflict" });
  await reader.finish(true);
  const review = await provider.eraseNativeContext(target, "preview");
  expect(review.files).toBe(privateFiles.length);
  const file = path.join(home, privateFiles[0]!); await writeFile(file, "replacement");
  await expect(provider.eraseNativeContext(target, "apply", review.identity)).rejects.toMatchObject({ code: "native_context_conflict" });
  const recent = await provider.eraseNativeContext(target, "preview");
  await rm(path.join(home, "history.jsonl"));
  const removed = await provider.eraseNativeContext(target, "apply", recent.identity, undefined, recent);
  expect(removed.files).toBe(privateFiles.length - 1);
  for (const relative of privateFiles) await expect(lstat(path.join(home, relative))).rejects.toMatchObject({ code: "ENOENT" });
  for (const relative of protectedFiles) expect(await readFile(path.join(home, relative), "utf8")).toBe(relative);
  expect(await readFile(path.join(sibling, "history.jsonl"), "utf8")).toBe("sibling");
  expect((await provider.eraseNativeContext(target, "apply")).bytes).toBe(0);
  await provider.shutdown();
});

test("rejects a native payload redirect before touching any reviewed or external file", async () => {
  const { data, cache } = await fixture(), home = path.join(data, "native-sessions", "owned");
  const external = path.join(cache, "outside"); await mkdir(external);
  const sentinel = path.join(external, "private"); await writeFile(sentinel, "outside");
  await mkdir(home, { recursive: true }); await writeFile(path.join(home, "history.jsonl"), "held");
  await symlink(external, path.join(home, "sessions"), process.platform === "win32" ? "junction" : "dir");
  const provider = new CodexConnections(data, cache, { get: async () => null, set: async () => {}, delete: async () => {} });
  try {
    await expect(provider.eraseNativeContext({ sessionId: "owned", bindings: [] }, "apply")).rejects.toMatchObject({ code: "native_context_conflict" });
    expect(await readFile(sentinel, "utf8")).toBe("outside");
    expect(await readFile(path.join(home, "history.jsonl"), "utf8")).toBe("held");
  } finally { await provider.shutdown(); }
});
