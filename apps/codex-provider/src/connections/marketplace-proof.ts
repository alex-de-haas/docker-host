import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, opendir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ProviderError } from "@hosty-sdk/app/providers";
import { nativeStat } from "@hosty/agent-provider-runtime/connections/native-context";

export type PublicTree = Map<string, { sha: string; size: number; executable: boolean }>;
export type CatalogTree = { digest: string; bytes: number; files: number; treeId?: string };
export const catalogRevision = /^[a-f0-9]{40}$/;
export const catalogDigest = /^[a-f0-9]{64}$/;
export const marketplaceBusy = () => new ProviderError("storage_owner_busy", "The original Codex marketplace snapshot or lock is unavailable.", 503);
const maximumEntries = 24_000;
const maximumBytes = 256 * 1024 * 1024;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

function portable(member: string) {
  return member.length <= 512 && member.split("/").every(part =>
    !!part && part !== "." && part !== ".." && part !== ".git" && !/[\\\u0000-\u001f\uFFFD]/.test(part));
}

export function catalogTree(tree: PublicTree): CatalogTree {
  const hash = createHash("sha256");
  let bytes = 0;
  for (const name of [...tree.keys()].sort()) {
    const file = tree.get(name)!;
    hash.update(JSON.stringify([name, file.sha, file.size, file.executable]) + "\n");
    bytes += file.size;
  }
  return { digest: hash.digest("hex"), bytes, files: tree.size };
}

export function validCatalogTree(value: unknown): value is CatalogTree {
  const tree = value as CatalogTree | undefined;
  return !!tree && typeof tree.digest === "string" && catalogDigest.test(tree.digest) &&
    Number.isSafeInteger(tree.bytes) && tree.bytes >= 0 && tree.bytes <= maximumBytes &&
    Number.isSafeInteger(tree.files) && tree.files > 0 && tree.files <= maximumEntries &&
    (tree.treeId === undefined || typeof tree.treeId === "string" && catalogRevision.test(tree.treeId));
}

const sameCatalogContents = (left: CatalogTree, right: CatalogTree) =>
  left.digest === right.digest && left.bytes === right.bytes && left.files === right.files;

async function readGitHub(resource: string, signal: AbortSignal) {
  const response = await fetch(`https://api.github.com/repos/openai/plugins/${resource}`, {
    redirect: "error", headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }, signal,
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > 4 * 1024 * 1024) throw marketplaceBusy();
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const buffers: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      length += value.length;
      if (length > 4 * 1024 * 1024) { await reader.cancel(); throw marketplaceBusy(); }
      buffers.push(Buffer.from(value));
    }
  } finally { signal.removeEventListener("abort", cancel); reader.releaseLock(); }
  return JSON.parse(Buffer.concat(buffers).toString("utf8")) as unknown;
}

export async function publicCatalogTree(revision: string, signal: AbortSignal): Promise<CatalogTree> {
  if (!catalogRevision.test(revision)) throw marketplaceBusy();
  // A by-SHA lookup alone may resolve fork-only objects. Prove membership in the
  // official default branch at its verified head, including for idle, older homes.
  type Commit = { sha?: string; commit?: { tree?: { sha?: string } } };
  const listing = await readGitHub("commits?per_page=1", signal) as Commit[];
  const commit = Array.isArray(listing) ? listing[0] : undefined;
  const officialHead = commit?.sha;
  if (!officialHead || !catalogRevision.test(officialHead)) throw marketplaceBusy();
  let treeId = commit.commit?.tree?.sha;
  if (officialHead !== revision) {
    const comparison = await readGitHub(`compare/${revision}...${officialHead}?per_page=1`, signal) as {
      status?: string; base_commit?: Commit; merge_base_commit?: Commit;
    };
    if (!comparison || comparison.status !== "ahead" && comparison.status !== "identical" ||
        comparison.base_commit?.sha !== revision || comparison.merge_base_commit?.sha !== revision)
      throw marketplaceBusy();
    treeId = comparison.base_commit.commit?.tree?.sha;
  }
  if (!treeId || !catalogRevision.test(treeId)) throw marketplaceBusy();
  const body = await readGitHub(`git/trees/${treeId}?recursive=1`, signal) as { sha?: string; truncated?: boolean; tree?: Record<string, unknown>[] };
  if (body?.sha !== treeId || body.truncated !== false || !Array.isArray(body.tree) || body.tree.length > maximumEntries) throw marketplaceBusy();
  const result: PublicTree = new Map();
  let bytes = 0;
  for (const entry of body.tree) {
    if (entry.type === "tree") continue;
    if (entry.type !== "blob" || entry.mode !== "100644" && entry.mode !== "100755" ||
        typeof entry.path !== "string" || !portable(entry.path) || typeof entry.sha !== "string" || !catalogRevision.test(entry.sha) ||
        typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0 || result.has(entry.path)) throw marketplaceBusy();
    if ((bytes += entry.size) > maximumBytes) throw marketplaceBusy();
    result.set(entry.path, { sha: entry.sha, size: entry.size, executable: entry.mode === "100755" });
  }
  if (!result.has(".agents/plugins/marketplace.json")) throw marketplaceBusy();
  return { ...catalogTree(result), treeId };
}

export async function inspectCatalogTree(root: string, mounts: Set<string>, signal: AbortSignal, expected: CatalogTree, verifiedGit = false) {
  const rootInfo = await lstat(root, { bigint: true });
  if (!rootInfo.isDirectory()) throw marketplaceBusy();
  const device = rootInfo.dev;
  let entries = 0, bytes = 0;
  const tree: PublicTree = new Map();
  async function visit(file: string, relative: string, depth: number): Promise<void> {
    signal.throwIfAborted();
    if (++entries > maximumEntries || depth > 32 || mounts.has(file) || relative && !portable(relative)) throw marketplaceBusy();
    const stat = await lstat(file, { bigint: true });
    if (stat.dev !== device) throw marketplaceBusy();
    if (stat.isDirectory() && await realpath(file) === file) {
      let children = 0;
      for await (const child of await opendir(file)) {
        children++;
        if (verifiedGit && !relative && child.name === ".git") continue;
        await visit(path.join(file, child.name), relative ? `${relative}/${child.name}` : child.name, depth + 1);
      }
      if (relative && !children) throw marketplaceBusy(); // Git has no empty directories.
      const after = await lstat(file, { bigint: true });
      if (after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs) throw marketplaceBusy();
      return;
    }
    const mode = stat.mode & 0o7777n, size = Number(stat.size);
    if (!stat.isFile() || stat.nlink !== 1n || mode !== 0o644n && mode !== 0o755n || !Number.isSafeInteger(size) ||
        (bytes += size) > expected.bytes || tree.size >= expected.files) throw marketplaceBusy();
    const input = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await input.stat({ bigint: true });
      if (!before.isFile() || before.dev !== device || before.ino !== stat.ino || before.nlink !== 1n || before.ctimeNs !== stat.ctimeNs) throw marketplaceBusy();
      const hash = createHash("sha1").update(`blob ${size}\0`);
      let length = 0;
      for await (const chunk of input.createReadStream({ autoClose: false })) {
        signal.throwIfAborted();
        if ((length += chunk.length) > size) throw marketplaceBusy();
        hash.update(chunk);
      }
      const after = await input.stat({ bigint: true });
      if (length !== size || after.ctimeNs !== before.ctimeNs || after.nlink !== 1n) throw marketplaceBusy();
      tree.set(relative, { sha: hash.digest("hex"), size, executable: mode === 0o755n });
    } finally { await input.close(); }
  }
  await visit(root, "", 0);
  return tree.has(".agents/plugins/marketplace.json") && sameCatalogContents(catalogTree(tree), expected);
}

export async function syncCatalogDirectory(directory: string) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function proofDirectory(data: string, mounts: Set<string>, create: boolean) {
  const base = await realpath(data), root = path.join(base, "codex-marketplace-proofs");
  if (!(await lstat(data)).isDirectory() || mounts.has(root)) throw marketplaceBusy();
  if (create) {
    const created = await mkdir(root, { mode: 0o700 }).then(() => true, error => {
      if (errorCode(error) !== "EEXIST") throw error;
      return false;
    });
    if (created) await syncCatalogDirectory(base);
  }
  const stat = await nativeStat(root);
  if (!stat) return;
  if (!stat.isDirectory() || stat.dev !== (await lstat(base, { bigint: true })).dev || await realpath(root) !== root ||
      (stat.mode & 0o077n) !== 0n || process.getuid && stat.uid !== BigInt(process.getuid())) throw marketplaceBusy();
  return { root, device: stat.dev };
}

function ownedProof(info: BigIntStats, device: bigint) {
  return info.isFile() && info.dev === device && info.nlink === 1n && info.size > 0n && info.size <= 512n &&
    (info.mode & 0o077n) === 0n && (!process.getuid || info.uid === BigInt(process.getuid()));
}

export async function readCatalogProof(data: string, revision: string, mounts: Set<string>) {
  if (!catalogRevision.test(revision)) throw marketplaceBusy();
  const directory = await proofDirectory(data, mounts, false);
  if (!directory) return;
  const file = path.join(directory.root, revision + ".json"), expected = await nativeStat(file);
  if (!expected) return;
  if (mounts.has(file) || !ownedProof(expected, directory.device)) throw marketplaceBusy();
  const input = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await input.stat({ bigint: true });
    if (!ownedProof(actual, directory.device) || actual.ino !== expected.ino || actual.ctimeNs !== expected.ctimeNs) throw marketplaceBusy();
    const buffer = Buffer.alloc(513);
    const { bytesRead } = await input.read(buffer);
    if (BigInt(bytesRead) !== expected.size || (await input.stat({ bigint: true })).ctimeNs !== expected.ctimeNs) throw marketplaceBusy();
    const proof = JSON.parse(buffer.toString("utf8", 0, bytesRead)) as { version: number; revision: string; tree: unknown };
    if (proof?.version !== 1 || proof.revision !== revision || !validCatalogTree(proof.tree)) throw marketplaceBusy();
    return proof.tree;
  } finally { await input.close(); }
}

export async function saveCatalogProof(data: string, revision: string, tree: CatalogTree, mounts: Set<string>) {
  function check(stored: CatalogTree) {
    if (!sameCatalogContents(stored, tree) || stored.treeId !== tree.treeId) throw marketplaceBusy();
  }
  const stored = await readCatalogProof(data, revision, mounts);
  if (stored) return check(stored);
  const { root } = (await proofDirectory(data, mounts, true))!;
  let visited = 0;
  // Compact immutable witnesses, not downloaded assets. Bound the directory without discarding known revisions.
  for await (const _ of await opendir(root)) { if (++visited >= 4096) throw marketplaceBusy(); }
  const file = path.join(root, revision + ".json"), temporary = path.join(root, "." + randomUUID() + ".tmp");
  const output = await open(temporary, "wx", 0o600);
  let winner = false;
  try {
    try { await output.writeFile(JSON.stringify({ version: 1, revision, tree })); await output.sync(); }
    finally { await output.close(); }
    try { await link(temporary, file); winner = true; }
    catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
  } finally { await unlink(temporary); }
  if (!winner) {
    // ProviderStorageCleanup already serializes reviews with its OS-released writer lock.
    // A second writer (or a recovered publication) must never overwrite the immutable proof.
    for (let attempt = 0; attempt < 3; attempt++) {
      const concurrent = await readCatalogProof(data, revision, mounts).catch(() => undefined);
      if (concurrent) return check(concurrent);
      await delay(10);
    }
    throw marketplaceBusy();
  }
  await syncCatalogDirectory(root);
}
