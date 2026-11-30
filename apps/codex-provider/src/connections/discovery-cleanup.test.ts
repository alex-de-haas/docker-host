import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProviderStore } from "@hosty/agent-provider-runtime/store";
import { type StorageCleanupMutation } from "@hosty/agent-provider-runtime";
import { expect, test } from "vitest";
import { CodexNativeCustody } from "./native-custody.js";
import { CodexNativeStorage } from "./native-storage.js";
import { codexDiscoveryCleanup } from "./discovery-cleanup.js";

const provider = { appId: "fixture.provider", installationId: "storage-install", key: "default" };

function operation(): StorageCleanupMutation {
  let committed = false, started = false;
  return { requestId: randomUUID(), get committed() { return committed; }, get started() { return started; },
    begin: () => { started = true; }, commit: () => { committed = true; }, authorize: async () => {} };
}

test("only removes reviewed in-cache catalogue files after the last native reader closes", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hosty-discovery-cleanup-")));
  const data = path.join(root, "data"), cache = path.join(root, "cache");
  await mkdir(data);
  await mkdir(cache);
  const store = new ProviderStore(path.join(data, "agent-sessions"), provider);
  try {
    await store.initialize();
    const nativeStorage = new CodexNativeStorage(data, cache), nativeCustody = new CodexNativeCustody(data);
    const owner = codexDiscoveryCleanup({ nativeStorage, nativeCustody }, { data, cache, store, gate: async action => ({ acquired: true, value: await action() }) });
    const home = await nativeStorage.prepare("tested-session", true);
    const payload = path.join(home, "cache", "remote_plugin_catalog", "catalog.json");
    await writeFile(payload, "disposable");
    const bundle = path.join(home, "plugins", "cache", "local", "package.json");
    await mkdir(path.dirname(bundle), { recursive: true });
    await writeFile(bundle, "only local copy");
    const sibling = path.join(cache, "codex-native-sessions", "forged-session", "remote_plugin_catalog");
    await mkdir(sibling, { recursive: true });
    await writeFile(path.join(sibling, "forged.json"), "unknown ownership");
    const [approved] = await owner.inventory();
    expect(approved).toMatchObject({ id: "tested-session/remote_plugin_catalog", files: 1, bytes: 10 });
    const reader = await nativeCustody.acquireReader("tested-session");
    try {
      expect(await owner.inventory()).toEqual([]);
      const busy = operation();
      await owner.remove(approved!, busy);
      expect(busy.started).toBe(false);
      expect(await readFile(payload, "utf8")).toBe("disposable");
    } finally { await reader.finish(true); }
    await writeFile(payload, "changed after review");
    const replaced = operation();
    await owner.remove(approved!, replaced);
    expect(replaced.started).toBe(false);
    const [reviewedAgain] = await owner.inventory();
    const applied = operation();
    await owner.remove(reviewedAgain!, applied);
    expect(applied.committed).toBe(true);
    await expect(lstat(payload)).rejects.toHaveProperty("code", "ENOENT");
    expect(await readFile(path.join(sibling, "forged.json"), "utf8")).toBe("unknown ownership");
    expect(await readFile(bundle, "utf8")).toBe("only local copy");
    expect((await lstat(path.dirname(payload))).isSymbolicLink()).toBe(true);
    await nativeStorage.prepare("tested-session", false);
    await writeFile(payload, "fresh discovery");
    expect(await readFile(payload, "utf8")).toBe("fresh discovery");
  } finally { store.history?.close(); await rm(root, { recursive: true, force: true }); }
});
