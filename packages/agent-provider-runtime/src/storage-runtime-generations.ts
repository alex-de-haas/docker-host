import { lstat, open, opendir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { ProviderError } from "@hosty-sdk/app/providers";
import { lockGenerationStore, takeUnusedGeneration } from "../scripts/generation-use.mjs";
import { collectionLimit, type StorageCleanupCandidate, type StorageCleanupGroup } from "./storage-cleanup.js";
import { describeStorageTree, removeStorageTree, storageMountPoints } from "./storage-tree.js";

const id = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const completed = new RegExp(`^(?:g-${id}|[a-f0-9]{64}(?:-${id})?)$`);
const incomplete = new RegExp(`^(?:\\.build-|[a-f0-9]{64}\\.incomplete-)${id}$`);
const treeBudget = 100_000;
const stat = (file: string) => lstat(file, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
const unavailable = () => new ProviderError("storage_owner_busy", "The prepared runtime generation is in use or its ownership is uncertain.", 503);

async function reclaimable(root: string, current: string, runtimeName: string, mounts: Set<string>) {
  const prepared: { name: string; created: bigint }[] = [], partial: string[] = [];
  let examined = 0, receiptBytes = 0;
  const rootStat = await stat(root);
  if (!rootStat?.isDirectory() || mounts.has(root)) throw unavailable();
  for await (const entry of await opendir(root)) {
    if (++examined > 1024) throw unavailable();
    if (!entry.isDirectory() || !completed.test(entry.name) && !incomplete.test(entry.name)) continue;
    const dir = path.join(root, entry.name), info = await stat(dir);
    if (!info?.isDirectory() || info.dev !== rootStat.dev || mounts.has(dir) || await realpath(dir) !== dir) continue;
    if (dir === current) continue;
    if (incomplete.test(entry.name)) { partial.push(entry.name); continue; }
    const file = path.join(dir, "bundle.json"), receipt = await stat(file);
    if (!receipt?.isFile() || receipt.nlink !== 1n || receipt.dev !== rootStat.dev || mounts.has(file) || receipt.size > 4_000_000n) continue;
    receiptBytes += Number(receipt.size);
    if (receiptBytes > 32_000_000) throw unavailable();
    const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const observed = await input.stat({ bigint: true });
      if (!observed.isFile() || observed.dev !== receipt.dev || observed.ino !== receipt.ino ||
          observed.nlink !== 1n || observed.size !== receipt.size || observed.ctimeNs !== receipt.ctimeNs) continue;
      const buffer = Buffer.alloc(Number(receipt.size));
      const { bytesRead } = await input.read(buffer);
      if (bytesRead !== buffer.length || (await input.stat({ bigint: true })).ctimeNs !== observed.ctimeNs) continue;
      const bundle = JSON.parse(buffer.toString("utf8"));
      if (bundle?.slug !== runtimeName || !/^[a-f0-9]{64}$/.test(bundle.key) || !Array.isArray(bundle.files) || !bundle.files.length ||
          !entry.name.startsWith("g-") && !entry.name.startsWith(bundle.key)) continue;
      prepared.push({ name: entry.name, created: info.mtimeNs });
    } catch (error) {
      // An unreadable receipt cannot count as a fallback or authorize deletion.
      if (!(error instanceof SyntaxError)) throw error;
    } finally { await input.close(); }
  }
  prepared.sort((a, b) => a.created === b.created ? a.name.localeCompare(b.name) : a.created > b.created ? -1 : 1);
  // Keep the live bundle plus the two newest prepared alternatives, as automatic reclamation does.
  return [...partial.sort(), ...prepared.slice(2).map(entry => entry.name)];
}

export function providerRuntimeCleanup(cache: string | null, runtimeName: string): StorageCleanupGroup {
  async function underPreparationLock<T>(action: (root: string, current: string, mounts: Set<string>) => Promise<T>) {
    const generation = process.env.HOSTY_PROVIDER_GENERATION;
    if (!cache || !generation || !(await stat(cache))?.isDirectory()) return undefined;
    const cacheRoot = await realpath(cache), parent = path.join(cacheRoot, "provider-runtime"), root = path.join(parent, runtimeName);
    const mounts = await storageMountPoints();
    const current = await realpath(generation);
    if (path.dirname(current) !== root || !completed.test(path.basename(current)) || !(await stat(generation))?.isDirectory()) return undefined;
    const device = (await stat(cacheRoot))?.dev;
    for (const directory of [parent, root, current]) {
      const info = await stat(directory);
      if (!info?.isDirectory() || info.dev !== device || mounts.has(directory) || await realpath(directory) !== directory) return undefined;
    }
    let release: (() => Promise<void>) | undefined;
    try { release = await lockGenerationStore(root, 0); }
    catch { return undefined; }
    try { return await action(root, current, mounts); }
    finally { await release(); }
  }
  return {
    modes: ["cache", "recoverable", "optional"],
    async inventory() {
      return await underPreparationLock(async (root, current, mounts) => {
        const candidates: StorageCleanupCandidate[] = [];
        const start = Date.now();
        for (const name of await reclaimable(root, current, runtimeName, mounts)) {
          const target = path.join(root, name);
          const claim = takeUnusedGeneration(target);
          if (!claim) continue;
          try {
            const data = await describeStorageTree(root, target, mounts, true, treeBudget);
            if (data?.files) candidates.push({ id: name, ...data });
          } catch (error) { if (!(error instanceof ProviderError)) throw error; }
          finally { claim.close(); }
          if (candidates.length >= collectionLimit || Date.now() - start > 8000) break;
        }
        return candidates;
      }) ?? [];
    },
    async remove(candidate, mutation) {
      if (!completed.test(candidate.id) && !incomplete.test(candidate.id) || !candidate.proof) throw unavailable();
      const applied = await underPreparationLock(async (root, current, mounts) => {
        const target = path.join(root, candidate.id);
        if (target === current) return false;
        // A resumed live target may now be a rollback choice or have acquired a new
        // reader. A detached target is private to the already reviewed operation.
        const live = !mutation.committed && await stat(target);
        if (live && (!(await reclaimable(root, current, runtimeName, mounts)).includes(candidate.id) || !live.isDirectory())) return false;
        if (!live && !mutation.started) return false;
        const claim = live ? takeUnusedGeneration(target) : undefined;
        if (live && !claim) return false;
        try {
          if (claim && process.platform === "win32") claim.close();
          return await removeStorageTree(root, target, mounts, candidate, mutation, true, treeBudget);
        } finally { if (claim?.isOpen) claim.close(); }
      });
      if (mutation.started && !applied) throw unavailable();
    },
  };
}
