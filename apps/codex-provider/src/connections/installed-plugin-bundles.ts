import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { durableWriteFile } from "@hosty/agent-provider-runtime/persistence";

const installedReceipt = ".hosty-installed-plugin-bundles.json";
const maxBytes = 512 * 1024 * 1024;
const maxEntries = 32_000;
const maxMetadata = 512 * 1024;
const sha256 = /^[a-f0-9]{64}$/;
const nativeName = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,239})$/;
const remoteSidecar = ".codex-remote-plugin-install.json";
const manifests = ["plugin.json", ".codex-plugin/plugin.json", ".claude-plugin/plugin.json"];
const agentPluginSchema = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const defaultConfigs = [".mcp.json", ".app.json", "hooks/hooks.json"];
const decoder = new TextDecoder("utf-8", { fatal: true });
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const unverified = () => new Error("Cannot verify that installed Codex plugin bundles are independent of the curated catalog.");
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const stat = (file: string) => lstat(file, { bigint: true }).catch(error => {
  if (errorCode(error) === "ENOENT") return null;
  throw error;
});
type Entry = NonNullable<Awaited<ReturnType<typeof stat>>>;

const sameEntry = (left: Entry, right: Entry | null) => right !== null
  && left.dev === right.dev && left.ino === right.ino && left.mode === right.mode
  && left.nlink === right.nlink && left.size === right.size
  && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

const inside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};

type Bundle = { marketplace: string; plugin: string; version: string; digest: string; files: number; bytes: number };
type Receipt = { version: 1; config: string | null; installed: Bundle[]; remote: [string, string, string][] };

export type InstalledPluginBundleSnapshot = { identity: string; receipt: Receipt; home: string; device: bigint; inode: bigint };

async function readExact(file: string, expected: Entry, signal: AbortSignal, capture?: number) {
  if (!expected.isFile() || expected.nlink !== 1n || expected.size > BigInt(capture ?? maxBytes)) throw unverified();
  const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameEntry(expected, await input.stat({ bigint: true }))) throw unverified();
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, Number(expected.size))));
    const data = capture === undefined ? undefined : Buffer.alloc(Number(expected.size));
    let offset = 0;
    for (;;) {
      signal.throwIfAborted();
      const { bytesRead } = await input.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) break;
      if (offset + bytesRead > Number(expected.size)) throw unverified();
      const chunk = buffer.subarray(0, bytesRead);
      digest.update(chunk);
      data?.set(chunk, offset);
      offset += bytesRead;
    }
    if (offset !== Number(expected.size) || !sameEntry(expected, await input.stat({ bigint: true }))
      || !sameEntry(expected, await stat(file))) throw unverified();
    return { digest: digest.digest("hex"), data };
  } finally { await input.close(); }
}

async function readReceipt(file: string, entry: Entry, signal: AbortSignal) {
  const existing = await readExact(file, entry, signal, maxMetadata);
  const receipt = JSON.parse(decoder.decode(existing.data)) as Partial<Receipt> | null;
  if (!receipt || receipt.version !== 1 || Object.keys(receipt).length !== 4
    || receipt.config !== null && (typeof receipt.config !== "string" || !sha256.test(receipt.config))
    || !Array.isArray(receipt.installed) || !Array.isArray(receipt.remote)) throw unverified();
  return existing.digest;
}

/** This proof recognizes literal config strings. Complex string encodings retain the checkout. */
function tomlLiterals(text: string) {
  const literals: string[] = [];
  let uncommented = "";
  for (let start = 0; start < text.length; start++) {
    const character = text[start]!;
    if (character === "#") {
      const end = text.indexOf("\n", start);
      if (end < 0) break;
      start = end - 1;
    } else if (character === '"' || character === "'") {
      if (text.slice(start, start + 3) === character.repeat(3)) throw unverified();
      const end = text.indexOf(character, start + 1);
      if (end < 0) throw unverified();
      const value = text.slice(start + 1, end);
      if (/\\|[\n\r]/.test(value)) throw unverified();
      literals.push(value);
      uncommented += text.slice(start, end + 1);
      start = end;
    } else {
      uncommented += character;
    }
  }
  if (/^\s*includes?\s*=/im.test(uncommented)) throw unverified();
  const selected = new Set<string>();
  const selectionName = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/;
  let pluginTable = false;
  for (const line of uncommented.split("\n")) {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      pluginTable = /^\[\s*(?:plugins|"plugins"|'plugins')\s*\]$/.test(trimmed);
      const namespace = /^\[\s*["']?plugins["']?\s*\./.test(trimmed);
      if (!namespace) continue;
      const name = /^\[\s*["']?plugins["']?\s*\.\s*(?:"([^"]+)"|'([^']+)')\s*\]$/.exec(trimmed);
      const id = name?.[1] ?? name?.[2];
      if (!id || !selectionName.test(id)) throw unverified();
      selected.add(id);
    } else if (trimmed && pluginTable) {
      const name = /^(?:"([^"]+)"|'([^']+)')\s*=/.exec(trimmed);
      const id = name?.[1] ?? name?.[2];
      if (!id || !selectionName.test(id)) throw unverified();
      selected.add(id);
    } else if (/^["']?plugins["']?\s*[.=]/.test(trimmed)) {
      // Unknown inline or dotted selection shapes cannot prove that a selected bundle exists.
      throw unverified();
    }
  }
  return { literals, selected };
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]);
  return [];
}

async function canonicalMissing(file: string) {
  for (let candidate = file; ; ) {
    try { return path.resolve(await realpath(candidate), path.relative(candidate, file)); }
    catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

function safeCatalogReference(home: string, mounts: Set<string>) {
  const catalog = path.join(home, ".tmp", "plugins");
  const marker = catalog + ".sha";
  const seen = new Set<string>();
  return async (value: string, root: string, rootedInBundle = false) => {
    const normalized = value.replaceAll("\\", "/");
    if (/(?:^|\/)\.tmp(?:\/+[^/]+)*\/+plugins(?:\.sha)?(?:\/|$)/i.test(normalized)) throw unverified();
    const tokens = new Set([value.trim(), ...value.split(/[\s=,;"'|&]+/)]);
    for (const token of tokens) {
      if (!token || /^(?:https?|wss?):\/\//i.test(token)) continue;
      if (!token.includes("/") && !token.includes("\\")) continue;
      if (/[~\x60$%{}]/.test(token) || token.split(/[\\/]/).includes("..")
        || (!rootedInBundle && token.startsWith("./"))) throw unverified();
      const resolved = token.startsWith("file:") ? fileURLToPath(token) : path.resolve(root, token);
      if (inside(catalog, resolved) || resolved === marker) throw unverified();
      if (seen.has(resolved)) continue;
      if (seen.size >= 512 || mounts.has(resolved)) throw unverified();
      seen.add(resolved);
      const canonical = await canonicalMissing(resolved);
      if (inside(catalog, canonical) || canonical === marker) throw unverified();
    }
  };
}

const nativeManifest = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && "name" in value;

export async function inspectInstalledPluginBundles(home: string, mounts: Set<string>, signal: AbortSignal): Promise<InstalledPluginBundleSnapshot> {
  const homeStat = await stat(home);
  if (!homeStat?.isDirectory() || await realpath(home) !== home || mounts.has(home)) throw unverified();
  let entries = 0, bytes = 0;
  const protectReference = safeCatalogReference(home, mounts);
  const cache = path.join(home, "plugins", "cache");
  const receipt: Receipt = { version: 1, config: null, installed: [], remote: [] };
  const consume = (size: number) => {
    bytes += size;
    if (!Number.isSafeInteger(bytes) || bytes > maxBytes) throw unverified();
  };
  const checkEntry = async (file: string) => {
    signal.throwIfAborted();
    if (++entries > maxEntries || mounts.has(file)) throw unverified();
    const info = await stat(file);
    if (info && (info.dev !== homeStat.dev || info.isSymbolicLink())) throw unverified();
    return info;
  };
  async function children(directory: string, info: Entry, visit: (name: string) => Promise<void>) {
    if (!info.isDirectory() || await realpath(directory) !== directory) throw unverified();
    const names: string[] = [], distinct = new Set<string>();
    for await (const entry of await opendir(directory)) {
      signal.throwIfAborted();
      const folded = entry.name.normalize("NFC").toLowerCase();
      if (entries + names.length >= maxEntries || distinct.has(folded) || /[\\\u0000-\u001f\u007f\ufffd]/u.test(entry.name)) throw unverified();
      distinct.add(folded);
      names.push(entry.name);
    }
    for (const name of names.sort()) await visit(name);
    if (!sameEntry(info, await stat(directory))) throw unverified();
  }
  const receiptFile = path.join(home, installedReceipt);
  const existing = await checkEntry(receiptFile);
  if (existing) await readReceipt(receiptFile, existing, signal);
  const configuration = path.join(home, "config.toml");
  const configStat = await checkEntry(configuration);
  if (configStat && await realpath(configuration) !== configuration) throw unverified();
  const config = configStat ? await readExact(configuration, configStat, signal, maxMetadata) : null;
  receipt.config = config?.digest ?? null;
  if (configStat) consume(Number(configStat.size));
  const settings = tomlLiterals(config?.data ? decoder.decode(config.data) : "");
  for (const literal of settings.literals) await protectReference(literal, home);

  async function bundle(directory: string, info: Entry, marketplace: string, plugin: string, version: string) {
    const identity = createHash("sha256");
    let files = 0, size = 0, manifestCount = 0;
    const configs = new Set(defaultConfigs);
    const verified = new Map<string, { path: string; info: Entry }>();
    await visit(directory, "", info, 0);
    if (!manifestCount || files === 0) throw unverified();
    for (const relative of configs) {
      const member = verified.get(relative);
      if (member) {
        consume(Number(member.info.size));
        const result = await readExact(member.path, member.info, signal, maxMetadata);
        for (const literal of strings(JSON.parse(decoder.decode(result.data)))) await protectReference(literal, directory);
      } else if (!defaultConfigs.includes(relative)) throw unverified();
    }
    receipt.installed.push({ marketplace, plugin, version, digest: identity.digest("hex"), files, bytes: size });

    async function visit(file: string, relative: string, entry: Entry, depth: number) {
      if (depth > 32) throw unverified();
      if (entry.isDirectory()) {
        identity.update(JSON.stringify(["directory", relative, String(entry.mode & 0o777n)]) + "\n");
        await children(file, entry, async name => {
          const child = path.join(file, name), childInfo = await checkEntry(child);
          if (!childInfo) throw unverified();
          await visit(child, relative ? relative + "/" + name : name, childInfo, depth + 1);
        });
        return;
      }
      const length = Number(entry.size);
      consume(length);
      const manifest = manifests.includes(relative);
      const inspected = await readExact(file, entry, signal, manifest ? maxMetadata : undefined);
      if (manifest) {
        const value: unknown = JSON.parse(decoder.decode(inspected.data));
        if (!nativeManifest(value) || value.name !== plugin
          || relative === "plugin.json" && value.$schema !== agentPluginSchema) throw unverified();
        manifestCount++;
        for (const key of ["hooks", "mcpServers", "apps"]) {
          const declaration = value[key];
          for (const member of Array.isArray(declaration) ? declaration : [declaration]) {
            if (typeof member !== "string") continue;
            if (!member.startsWith("./") || member.slice(2).split("/").some(part => !part || part === "." || part === "..")) throw unverified();
            configs.add(member.slice(2));
          }
        }
        for (const literal of strings(value)) await protectReference(literal, directory, true);
      }
      verified.set(relative, { path: file, info: entry });
      identity.update(JSON.stringify(["file", relative, String(entry.mode & 0o777n), length, inspected.digest]) + "\n");
      files++;
      size += length;
    }
  }

  const plugins = path.dirname(cache), pluginsInfo = await checkEntry(plugins);
  if (pluginsInfo && (!pluginsInfo.isDirectory() || await realpath(plugins) !== plugins)) throw unverified();
  // Native MCP and hook processes receive these writable roots even without a literal
  // reference in config. Check their bindings without opening plugin user data.
  async function physicalDirectory(directory: string) {
    const info = await checkEntry(directory);
    if (info && (!info.isDirectory() || await realpath(directory) !== directory)) throw unverified();
    return info;
  }
  const pluginData = path.join(plugins, "data");
  const pluginDataInfo = pluginsInfo && await physicalDirectory(pluginData);
  const agentData = path.join(pluginData, "agent-plugins");
  const agentDataInfo = pluginDataInfo && await physicalDirectory(agentData);
  const cacheInfo = pluginsInfo && await checkEntry(cache);
  if (cacheInfo) await children(cache, cacheInfo, async marketplace => {
    if (!nativeName.test(marketplace)) throw unverified();
    const directory = path.join(cache, marketplace), directoryInfo = await checkEntry(directory);
    if (!directoryInfo) throw unverified();
    await children(directory, directoryInfo, async plugin => {
      if (!nativeName.test(plugin)) throw unverified();
      const slot = path.join(directory, plugin), slotInfo = await checkEntry(slot);
      if (!slotInfo) throw unverified();
      let versions = 0;
      await children(slot, slotInfo, async version => {
        const installed = path.join(slot, version), installedInfo = await checkEntry(installed);
        if (!installedInfo) throw unverified();
        if (version === remoteSidecar) {
          consume(Number(installedInfo.size));
          const proof = await readExact(installed, installedInfo, signal, maxMetadata);
          const marker: unknown = JSON.parse(decoder.decode(proof.data));
          if (marker === null || typeof marker !== "object" || Array.isArray(marker)) throw unverified();
          receipt.remote.push([marketplace, plugin, proof.digest]);
        } else {
          if (!nativeName.test(version) || !installedInfo.isDirectory()) throw unverified();
          await bundle(installed, installedInfo, marketplace, plugin, version);
          versions++;
        }
      });
      if (!versions) throw unverified();
      if (pluginDataInfo) await physicalDirectory(path.join(pluginData, plugin + "-" + marketplace));
      if (agentDataInfo) await physicalDirectory(path.join(agentData, hash(marketplace + "\0" + plugin)));
      settings.selected.delete(plugin + "@" + marketplace);
    });
  });
  if (settings.selected.size || pluginsInfo && !sameEntry(pluginsInfo, await stat(plugins)) || !sameEntry(homeStat, await stat(home)))
    throw unverified();
  const serialized = JSON.stringify(receipt);
  if (serialized.length > maxMetadata) throw unverified();
  return { identity: hash(serialized), receipt, home, device: homeStat.dev, inode: homeStat.ino };
}

/** Called under the same exclusive home custody, after cleanup authorization and before detaching the catalog. */
export async function persistInstalledPluginBundleIdentity(snapshot: InstalledPluginBundleSnapshot) {
  const { home, receipt, identity, device, inode } = snapshot;
  const current = await stat(home);
  if (!current?.isDirectory() || current.dev !== device || current.ino !== inode || await realpath(home) !== home) throw unverified();
  const target = path.join(home, installedReceipt);
  const previous = await stat(target);
  const serialized = JSON.stringify(receipt);
  if (serialized.length > maxMetadata || hash(serialized) !== identity) throw unverified();
  if (previous) {
    if (previous.dev !== device) throw unverified();
    if (await readReceipt(target, previous, AbortSignal.timeout(1000)) === identity) return;
  } else if (!receipt.installed.length) {
    // An empty home needs no receipt. After a native uninstall, existing evidence is updated
    // to the empty set and the operation never re-creates a native plugin or its selection.
    return;
  }
  await durableWriteFile(target, serialized);
}

