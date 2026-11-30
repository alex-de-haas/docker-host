import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { CodexNativeCustody } from "./native-custody.js";
import { inspectInstalledPluginBundles, persistInstalledPluginBundleIdentity } from "./installed-plugin-bundles.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hosty-codex-bundle-proof-")));
  roots.push(root);
  const data = path.join(root, "data"), home = path.join(data, "native-sessions", "stable");
  const plugin = path.join(home, "plugins", "cache", "local-fixture", "private-skill");
  const installed = path.join(plugin, "1.0.0"), config = path.join(home, "config.toml");
  const manifest = path.join(installed, ".codex-plugin", "plugin.json");
  const skill = path.join(installed, "skills", "example", "SKILL.md");
  const catalog = path.join(home, ".tmp", "plugins"), receipt = path.join(home, ".hosty-installed-plugin-bundles.json");
  await mkdir(path.dirname(manifest), { recursive: true });
  await mkdir(path.dirname(skill), { recursive: true });
  await mkdir(catalog, { recursive: true });
  await writeFile(manifest, JSON.stringify({ name: "private-skill", version: "1.0.0", skills: "./skills" }));
  await writeFile(skill, "A local skill with no network source.\n");
  await writeFile(config, '[plugins."private-skill@local-fixture"]\nenabled = true\n');
  const inspect = (mounts = new Set<string>(), signal = AbortSignal.timeout(3000)) => inspectInstalledPluginBundles(home, mounts, signal);
  return { root, data, home, installed, plugin, manifest, skill, config, catalog, receipt, inspect };
}

test("records a local bundle, reuses unchanged evidence, and never alters native bytes or selection", async () => {
  const { inspect, receipt, skill, config, catalog } = await fixture();
  const originalSkill = await readFile(skill), originalConfig = await readFile(config);
  const first = await inspect();
  expect(first.receipt.installed).toEqual([{
    marketplace: "local-fixture", plugin: "private-skill", version: "1.0.0",
    bytes: expect.any(Number), files: 2, digest: expect.stringMatching(/^[a-f0-9]{64}$/),
  }]);
  await persistInstalledPluginBundleIdentity(first);
  const before = await lstat(receipt, { bigint: true });
  const second = await inspect();
  await persistInstalledPluginBundleIdentity(second);
  expect(second.identity).toBe(first.identity);
  const after = await lstat(receipt, { bigint: true });
  expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
  await rm(catalog, { recursive: true });
  expect(await readFile(skill)).toEqual(originalSkill);
  expect(await readFile(config)).toEqual(originalConfig);
  expect((await inspect()).identity).toBe(first.identity);
});

test("identity changes when native Codex replaces content under the same plugin name and version", async () => {
  const { inspect, skill, receipt } = await fixture();
  const first = await inspect();
  await persistInstalledPluginBundleIdentity(first);
  await writeFile(skill, "A different local skill.");
  const second = await inspect();
  expect(second.receipt.installed[0]?.version).toBe(first.receipt.installed[0]?.version);
  expect(second.identity).not.toBe(first.identity);
  if (process.platform !== "win32") {
    await chmod(skill, 0o700);
    expect((await inspect()).identity).not.toBe(second.identity);
  }
  expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual(first.receipt);
});

test("an explicit native uninstall remains absent and replaces stale proof only after selection is gone", async () => {
  const { inspect, plugin, config, receipt } = await fixture();
  await persistInstalledPluginBundleIdentity(await inspect());
  await rm(plugin, { recursive: true });
  await expect(inspect()).rejects.toThrow("installed Codex plugin bundles");
  await writeFile(config, 'model = "fixture"\n[feedback]\nenabled = false\n');
  const removed = await inspect();
  expect(removed.receipt.installed).toEqual([]);
  await persistInstalledPluginBundleIdentity(removed);
  expect(JSON.parse(await readFile(receipt, "utf8")).installed).toEqual([]);
  await expect(lstat(plugin)).rejects.toHaveProperty("code", "ENOENT");
});

test("a configured catalog path, a TOML-escaped path, and a custom runtime config protect the catalog", async () => {
  const { inspect, catalog, installed, config, manifest } = await fixture();
  const original = await readFile(config);
  await writeFile(config, '[marketplaces.fixture]\nsource_type = "local"\nsource = ' + JSON.stringify(catalog));
  await expect(inspect()).rejects.toThrow("installed Codex plugin bundles");
  await writeFile(config, 'path = "\\u002etmp/plugins"\n');
  await expect(inspect()).rejects.toThrow("installed Codex plugin bundles");
  await writeFile(config, original);
  await writeFile(manifest, JSON.stringify({ name: "private-skill", mcpServers: "./custom-runtime.config" }));
  await writeFile(path.join(installed, "custom-runtime.config"), JSON.stringify({
    example: { command: "node", args: [path.join(catalog, "bin", "tool.js")] },
  }));
  await expect(inspect()).rejects.toThrow("installed Codex plugin bundles");
});

test("unknown inline selectors and missing bundles under a quoted native table are unsafe", async () => {
  const { inspect, config } = await fixture();
  await writeFile(config, '["plugins"]\n"missing@local-fixture" = { enabled = true }\n');
  await expect(inspect()).rejects.toThrow();
  await writeFile(config, 'plugins = { "private-skill@local-fixture" = { enabled = true } }\n');
  await expect(inspect()).rejects.toThrow();
});

test.skipIf(process.platform === "win32")("rejects installed links, configuration aliases, and redirected proof files", async () => {
  const { inspect, root, installed, config, catalog, receipt } = await fixture();
  const payloadAlias = path.join(installed, "catalog-alias");
  await symlink(catalog, payloadAlias, "dir");
  await expect(inspect()).rejects.toThrow();
  await rm(payloadAlias);
  const hostAlias = path.join(root, "other-marketplace-name");
  await symlink(catalog, hostAlias, "dir");
  const original = await readFile(config);
  await writeFile(config, '[marketplaces.fixture]\nsource_type = "local"\nsource = ' + JSON.stringify(hostAlias));
  await expect(inspect()).rejects.toThrow();
  await writeFile(config, original);
  const snapshot = await inspect();
  const originalFile = path.join(root, "unrelated.txt");
  await writeFile(originalFile, "preserve");
  await symlink(originalFile, receipt, "file");
  await expect(persistInstalledPluginBundleIdentity(snapshot)).rejects.toThrow();
  expect(await readFile(originalFile, "utf8")).toBe("preserve");
});

test.skipIf(process.platform === "win32")("protects redirected implicit legacy and modern plugin data bindings", async () => {
  const { inspect, home, catalog } = await fixture();
  const pluginData = path.join(home, "plugins", "data");
  const legacy = path.join(pluginData, "private-skill-local-fixture");
  const modernId = createHash("sha256").update("local-fixture\0private-skill").digest("hex");
  const modern = path.join(pluginData, "agent-plugins", modernId);
  await mkdir(path.dirname(modern), { recursive: true });
  for (const state of [legacy, modern]) {
    await symlink(catalog, state, "dir");
    await expect(inspect()).rejects.toThrow("installed Codex plugin bundles");
    await rm(state);
    await mkdir(state);
  }
  await expect(inspect()).resolves.toHaveProperty("identity");
});

test("malformed manifests, hard links, special bindings, and aggregate limits preserve the checkout", async () => {
  const { inspect, root, installed, manifest, skill } = await fixture();
  const original = await readFile(manifest);
  await writeFile(manifest, "not-json");
  await expect(inspect()).rejects.toThrow();
  await writeFile(manifest, original);
  await expect(inspect(new Set([installed]))).rejects.toThrow();
  const linked = path.join(root, "other-name");
  await link(skill, linked);
  await expect(inspect()).rejects.toThrow();
  await rm(linked);
  const tooLarge = path.join(installed, "large");
  await writeFile(tooLarge, "");
  await truncate(tooLarge, 512 * 1024 * 1024);
  await expect(inspect()).rejects.toThrow();
  await rm(tooLarge);
  await expect(inspect(new Set(), AbortSignal.abort())).rejects.toThrow();
});

test("preserves an unrecognized existing file at the receipt name", async () => {
  const { inspect, receipt } = await fixture();
  const snapshot = await inspect();
  await writeFile(receipt, '{"version":2,"note":"unowned"}');
  await expect(inspect()).rejects.toThrow("installed Codex plugin bundles");
  await expect(persistInstalledPluginBundleIdentity(snapshot)).rejects.toThrow("installed Codex plugin bundles");
  expect(await readFile(receipt, "utf8")).toBe('{"version":2,"note":"unowned"}');
});

test("replaying evidence after replacing the native home cannot write into the replacement", async () => {
  const { inspect, root, home, receipt } = await fixture();
  const snapshot = await inspect();
  await rename(home, path.join(root, "previous-home"));
  await mkdir(home);
  await expect(persistInstalledPluginBundleIdentity(snapshot)).rejects.toThrow();
  await expect(lstat(receipt)).rejects.toHaveProperty("code", "ENOENT");
});

test("a native reader delays installed evidence until it has released exclusive custody", async () => {
  const { data, inspect, receipt } = await fixture();
  const custody = new CodexNativeCustody(data, async () => undefined);
  const reader = await custody.acquireReader("stable");
  const verify = () => custody.withExclusive("stable", async () => persistInstalledPluginBundleIdentity(await inspect()));
  try {
    expect(await verify()).toEqual({ acquired: false });
    await expect(lstat(receipt)).rejects.toHaveProperty("code", "ENOENT");
  } finally { await reader.finish(true); }
  expect(await verify()).toMatchObject({ acquired: true });
  expect(await lstat(receipt)).toBeDefined();
});

