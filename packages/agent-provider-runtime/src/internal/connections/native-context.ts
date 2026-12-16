import { createHash } from "node:crypto";
import { lstat, opendir, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { storageMountPoints } from "../../storage-tree.js";
import { AgentApiError } from "@hosty-sdk/app/agent";
import type { NativeContextSnapshot } from "./registry.js";

export const nativeConflict = () => new AgentApiError("native_context_conflict", "Native context ownership or contents changed.", 409, true);
export function nativeSegment(value: string): string {
  if (!/^[a-zA-Z0-9-]{1,100}$/.test(value)) throw nativeConflict();
  return value;
}
export async function nativeStat(file: string) {
  return lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}
/** Traverse only provider-selected physical directories on the same filesystem as the managed root. */
export async function nativeDirectory(root: string, segments: string[]): Promise<string | undefined> {
  let current = await realpath(root);
  const device = (await lstat(current, { bigint: true })).dev;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || path.basename(segment) !== segment) throw nativeConflict();
    current = path.join(current, segment);
    const stat = await nativeStat(current);
    if (!stat) return;
    if (!stat.isDirectory() || stat.dev !== device || await realpath(current) !== current) throw nativeConflict();
  }
  return current;
}

type Entry = { file: string; directory: boolean; dev: bigint; ino: bigint; stamp: bigint; size: bigint };
/** The provider holds both the admission and physical owner fences throughout inspection and deletion. */
export async function eraseNativeFiles(data: string, selected: string[], mode: "preview" | "apply", expectedIdentity?: string,
  beforeDelete?: (snapshot: NativeContextSnapshot) => Promise<void>, resume?: NativeContextSnapshot): Promise<NativeContextSnapshot> {
  const root = await realpath(data), mounts = await storageMountPoints();
  if (!(await lstat(data)).isDirectory()) throw nativeConflict();
  const leaves: Entry[] = [];
  const digest = createHash("sha256");
  const members: Record<string, string> = {};
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  let bytes = 0, files = 0, inspected = 0;
  async function visit(file: string, device: bigint, depth = 0): Promise<void> {
    const info = await nativeStat(file);
    if (depth > 48 || mounts.has(file) || !info || info.dev !== device || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1n))) throw nativeConflict();
    if (++inspected > 25_000) throw new AgentApiError("native_context_budget", "The owned context exceeds the inspection budget.", 409);
    const key = JSON.stringify([file, String(info.dev), String(info.ino), String(info.ctimeNs), String(info.size)]);
    digest.update(key);
    // Parent directory timestamps legitimately change as its reviewed children are removed.
    members[hash(file)] = hash(info.isDirectory() ? JSON.stringify(["dir", String(info.dev), String(info.ino)]) : key);
    if (info.isDirectory()) {
      const names: string[] = [];
      for await (const entry of await opendir(file)) {
        if (inspected + names.length >= 25_000) throw nativeConflict();
        names.push(entry.name);
      }
      for (const name of names.sort()) await visit(path.join(file, name), device, depth + 1);
    } else {
      files++;
      bytes += Number(info.size);
      if (!Number.isSafeInteger(bytes)) throw nativeConflict();
    }
    leaves.push({ file, directory: info.isDirectory(), dev: info.dev, ino: info.ino, stamp: info.ctimeNs, size: info.size });
  }
  for (const file of [...new Set(selected)].sort()) {
    if (!file.startsWith(root + path.sep)) throw nativeConflict();
    for (let parent = path.dirname(file); parent !== root; parent = path.dirname(parent)) {
      if (mounts.has(parent) || await realpath(parent) !== parent) throw nativeConflict();
    }
    const info = await nativeStat(file);
    if (info) await visit(file, (await lstat(path.dirname(file), { bigint: true })).dev);
  }
  const result = { bytes, files, identity: digest.digest("hex"), members };
  if (expectedIdentity !== undefined && result.identity !== expectedIdentity) {
    if (!resume || resume.identity !== expectedIdentity || Object.entries(members).some(([file, key]) => resume.members[file] !== key))
      throw nativeConflict();
  }
  if (mode === "apply") {
    await beforeDelete?.(result);
    for (const entry of leaves) {
      const current = await nativeStat(entry.file);
      if (await realpath(path.dirname(entry.file)) !== path.dirname(entry.file) || !current || current.dev !== entry.dev || current.ino !== entry.ino ||
          (entry.directory ? !current.isDirectory() : !current.isFile() || current.nlink !== 1n || current.ctimeNs !== entry.stamp || current.size !== entry.size))
        throw nativeConflict();
      if (entry.directory) await rmdir(entry.file);
      else await unlink(entry.file);
    }
  }
  return result;
}
