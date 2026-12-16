import { createHash } from "node:crypto";
import { lstat, mkdir, open, opendir, readFile, readlink, realpath, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { ProviderError } from "@hosty-sdk/app/providers";
import type { StorageCleanupCandidate, StorageCleanupMutation } from "./storage-cleanup.js";

const deny = () => new ProviderError("storage_owner_busy", "The storage tree is in use or its ownership is uncertain.", 503);
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException).code;
const optionalStat = (file: string) => lstat(file, { bigint: true }).catch(error => { if (errorCode(error) === "ENOENT") return null; throw error; });

export async function storageMountPoints() {
  // Device checks alone cannot detect Linux bind mounts on the same filesystem.
  if (process.platform !== "linux") return new Set<string>();
  const file = await readFile("/proc/self/mountinfo", "utf8");
  if (file.length > 8 * 1024 * 1024) throw deny();
  return new Set(file.trimEnd().split("\n").map(row => {
    const mount = row.split(" ", 6)[4];
    if (!mount?.startsWith("/")) throw deny();
    return mount.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  }));
}

export async function describeStorageTree(root: string, directory: string, mounts: Set<string>, allowLinks = false, budget = 24_000) {
  const rootStat = await lstat(root, { bigint: true });
  const parent = path.dirname(directory);
  if (!rootStat.isDirectory() || mounts.has(root) || !inside(root, directory)) throw deny();
  for (let current = parent; current !== root; current = path.dirname(current)) {
    const stat = await optionalStat(current);
    if (!stat) return null;
    if (!stat.isDirectory() || stat.dev !== rootStat.dev || mounts.has(current) || await realpath(current) !== current) throw deny();
  }
  const top = await optionalStat(directory);
  if (!top) return null;
  const hash = createHash("sha256"), proof = `${top.dev}:${top.ino}:${top.birthtimeNs}`;
  let entries = 0, bytes = 0, files = 0;
  async function visit(file: string, relative: string, depth: number) {
    if (depth > 32 || ++entries > budget) throw deny();
    const stat = await lstat(file, { bigint: true });
    if (stat.dev !== rootStat.dev || mounts.has(file)) throw deny();
    if (stat.isDirectory() && await realpath(file) === file) {
      hash.update(JSON.stringify([relative, String(stat.ino), String(stat.birthtimeNs), String(stat.mode)]) + "\n");
      const names: string[] = [];
      for await (const child of await opendir(file)) {
        if (entries + names.length >= budget) throw deny();
        names.push(child.name);
      }
      for (const name of names.sort()) await visit(path.join(file, name), relative ? relative + "/" + name : name, depth + 1);
    } else if (stat.isSymbolicLink() && allowLinks) {
      // Package-manager symlinks are cache entries. Count ownership of the link only.
      hash.update(JSON.stringify([relative, String(stat.ino), String(stat.birthtimeNs), String(stat.ctimeNs), await readlink(file)]) + "\n");
      files++;
    } else if (stat.isFile() && stat.nlink === 1n) {
      hash.update(JSON.stringify([relative, String(stat.ino), String(stat.birthtimeNs), String(stat.ctimeNs), String(stat.mtimeNs), String(stat.size), String(stat.mode)]) + "\n");
      files++;
      bytes += Number(stat.size);
      if (!Number.isSafeInteger(bytes)) throw deny();
    } else throw deny();
  }
  if (!top.isDirectory()) throw deny();
  await visit(directory, "", 0);
  return { proof, identity: hash.digest("hex"), files, bytes };
}

function inside(root: string, item: string) {
  const relative = path.relative(root, item);
  return !!relative && !path.isAbsolute(relative) && !relative.split(path.sep).includes("..");
}

async function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** The caller holds the factory/reader fences for this exact physical tree. */
export async function removeStorageTree(root: string, target: string, mounts: Set<string>, candidate: StorageCleanupCandidate,
  mutation: StorageCleanupMutation, allowLinks = false, budget = 24_000) {
  const folder = path.dirname(target);
  const stage = path.join(folder, `.${path.basename(target)}.hosty-cleanup-${mutation.requestId}`);
  const staged = path.join(stage, "tree");
  let pending = await describeStorageTree(root, staged, mounts, allowLinks, budget);
  if (pending && (pending.proof !== candidate.proof || !mutation.committed && pending.identity !== candidate.identity)) throw deny();
  if (!pending && !mutation.committed) {
    const reviewed = await describeStorageTree(root, target, mounts, allowLinks, budget);
    if (!reviewed || reviewed.proof !== candidate.proof || reviewed.identity !== candidate.identity) return false;
    await mutation.authorize();
    mutation.begin();
    await mkdir(stage, { mode: 0o700 }).catch(error => { if (errorCode(error) !== "EEXIST") throw error; });
    const empty = await lstat(stage, { bigint: true });
    if (!empty.isDirectory() || mounts.has(stage) || await realpath(stage) !== stage || empty.dev !== (await lstat(folder, { bigint: true })).dev) throw deny();
    if (await optionalStat(staged)) throw deny();
    await rename(target, staged);
    pending = await describeStorageTree(root, staged, mounts, allowLinks, budget);
    if (pending?.proof !== candidate.proof || pending.identity !== candidate.identity) throw deny();
    await syncDirectory(stage);
    await syncDirectory(folder);
  }
  if (!mutation.committed) {
    await mutation.authorize();
    mutation.commit();
  }
  if (pending) await rm(staged, { recursive: true });
  await rmdir(stage).catch(error => { if (errorCode(error) !== "ENOENT") throw error; });
  await syncDirectory(folder);
  return true;
}
