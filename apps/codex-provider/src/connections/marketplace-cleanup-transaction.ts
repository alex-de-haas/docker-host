import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rename, rmdir } from "node:fs/promises";
import path from "node:path";
import type { StorageCleanupCandidate, StorageCleanupMutation } from "@hosty/agent-provider-runtime";
import { eraseNativeFiles, nativeStat } from "@hosty/agent-provider-runtime/connections/native-context";
import type { NativeContextSnapshot } from "@hosty/agent-provider-runtime/connections/registry";
import {
  catalogDigest, catalogRevision, marketplaceBusy, syncCatalogDirectory, validCatalogTree,
  type CatalogTree,
} from "./marketplace-proof.js";

const notProven = marketplaceBusy;
const requestUuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const nativeWitness = /^\d+:\d+:-?\d+:-?\d+:\d+:\d+$/;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
export type CatalogPair = { kind: "http" | "git"; revision: string; tree: CatalogTree; checkout: string; marker: string; bundles: string };
type VerifyPayload = (checkout: string, pair: Pick<CatalogPair, "kind" | "revision" | "tree">, mounts: Set<string>, signal: AbortSignal, liveCheckout?: string) => Promise<boolean>;
type StageReceipt = { candidate: string; dir: string; snapshot: NativeContextSnapshot };

function witness(stat: BigIntStats) {
  // Renaming changes ctime. This binding remains stable when that exact generation is detached.
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.mode, stat.size].join(":");
}

export async function markerRevision(file: string, mounts: Set<string>) {
  const stat = await nativeStat(file);
  if (mounts.has(file) || !stat?.isFile() || stat.nlink !== 1n || stat.size < 40n || stat.size > 42n) return null;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat({ bigint: true });
    if (!current.isFile() || current.nlink !== 1n || current.ctimeNs !== stat.ctimeNs || witness(current) !== witness(stat)) return null;
    const buffer = Buffer.alloc(43);
    const { bytesRead } = await handle.read(buffer);
    const after = await handle.stat({ bigint: true });
    if (BigInt(bytesRead) !== stat.size || after.nlink !== 1n || after.ctimeNs !== stat.ctimeNs) return null;
    const revision = buffer.toString("utf8", 0, bytesRead).trim();
    return catalogRevision.test(revision) ? { revision, witness: witness(stat) } : null;
  } finally { await handle.close(); }
}

async function directoryWitness(file: string, mounts: Set<string>) {
  const stat = await nativeStat(file);
  if (!stat) return;
  if (mounts.has(file) || !stat.isDirectory() || await realpath(file) !== file) throw notProven();
  return witness(stat);
}

export async function captureCatalogPair(checkout: string, sha: string, mounts: Set<string>, tree: CatalogTree,
  bundles: string, signal: AbortSignal, verify: VerifyPayload): Promise<CatalogPair | undefined> {
  const marker = await markerRevision(sha, mounts), root = await directoryWitness(checkout, mounts);
  if (!marker || !root) return;
  const kind = await nativeStat(path.join(checkout, ".git")) ? "git" : "http";
  if (!await verify(checkout, { kind, revision: marker.revision, tree }, mounts, signal)) return;
  if (await directoryWitness(checkout, mounts) !== root || (await markerRevision(sha, mounts))?.witness !== marker.witness)
    return;
  return { kind, revision: marker.revision, tree, checkout: root, marker: marker.witness, bundles };
}

export function parseCatalogPair(value: string | undefined) {
  if (!value) throw notProven();
  try {
    const pair = JSON.parse(value) as CatalogPair;
    if (!pair || pair.kind !== "http" && pair.kind !== "git" || !catalogRevision.test(pair.revision) || !validCatalogTree(pair.tree) ||
        !nativeWitness.test(pair.checkout) || !nativeWitness.test(pair.marker) || !catalogDigest.test(pair.bundles)) throw notProven();
    return pair;
  } catch { throw notProven(); }
}

function stageReceipt(value: unknown, candidate: StorageCleanupCandidate): StageReceipt {
  const receipt = value as StageReceipt | undefined, snapshot = receipt?.snapshot;
  if (!receipt || receipt.candidate !== candidate.identity || !nativeWitness.test(receipt.dir) ||
      !snapshot || !catalogDigest.test(snapshot.identity) || !snapshot.members || typeof snapshot.members !== "object" ||
      Array.isArray(snapshot.members) || Object.keys(snapshot.members).length > 25_000 ||
      Object.entries(snapshot.members).some(([file, identity]) => !catalogDigest.test(file) || !catalogDigest.test(identity)) ||
      !Number.isSafeInteger(snapshot.files) || snapshot.files < 0 || snapshot.files > candidate.files ||
      !Number.isSafeInteger(snapshot.bytes) || snapshot.bytes < 0 || snapshot.bytes > candidate.bytes) throw notProven();
  return receipt;
}

/** Called while provider home custody and the native curated-sync lock are both held. */
export async function removeCatalogPair(data: string, tmp: string, checkout: string, sha: string, mounts: Set<string>,
  candidate: StorageCleanupCandidate, pair: CatalogPair, mutation: StorageCleanupMutation,
  beforeDetach: (signal: AbortSignal) => Promise<boolean>, verify: VerifyPayload) {
  if (!requestUuid.test(mutation.requestId)) throw notProven();
  const stage = path.join(tmp, ".hosty-catalog-cleanup-" + mutation.requestId);
  const stagedCheckout = path.join(stage, "plugins"), stagedMarker = path.join(stage, "plugins.sha");
  const paths = [stagedCheckout, stagedMarker];
  const signal = AbortSignal.timeout(16_000);
  let approved = false;
  async function admit() {
    if (approved) return true;
    await mutation.authorize();
    approved = await beforeDetach(signal);
    return approved;
  }
  let receipt = mutation.committed ? stageReceipt(mutation.proof, candidate) : undefined;
  const resuming = mutation.started;
  async function stageIdentity() {
    const stat = await nativeStat(stage);
    if (!stat) return;
    if (mounts.has(stage) || !stat.isDirectory() || stat.dev !== (await lstat(tmp, { bigint: true })).dev ||
        (stat.mode & 0o077n) !== 0n || process.getuid && stat.uid !== BigInt(process.getuid()) || await realpath(stage) !== stage) throw notProven();
    // Deleting staged children changes directory times and size; they are covered separately.
    return witness(stat).split(":").slice(0, 3).join(":") + ":0:0:0";
  }
  async function checkStageChildren() {
    for await (const entry of await opendir(stage))
      if (entry.name !== "plugins" && entry.name !== "plugins.sha") throw notProven();
  }
  let privateStage = await stageIdentity();

  if (!mutation.committed) {
    if (!mutation.started) {
      if (privateStage) return false;
      const original = await eraseNativeFiles(data, [checkout, sha], "preview");
      if (original.identity !== candidate.identity || original.files !== candidate.files || original.bytes !== candidate.bytes
          || !(await admit())) return false;
      await mutation.authorize();
      mutation.begin();
    }

    if (!privateStage) {
      if (!(await admit())) return false;
      await mkdir(stage, { mode: 0o700 });
      privateStage = await stageIdentity();
      if (!privateStage) throw notProven();
      await syncCatalogDirectory(tmp);
    }
    await checkStageChildren();
    const localMarker = await markerRevision(sha, mounts), heldMarker = await markerRevision(stagedMarker, mounts);
    const localCheckout = await directoryWitness(checkout, mounts), heldCheckout = await directoryWitness(stagedCheckout, mounts);
    if (await nativeStat(stagedMarker) && (!heldMarker || heldMarker.witness !== pair.marker || heldMarker.revision !== pair.revision)
        || heldCheckout && heldCheckout !== pair.checkout) throw notProven();

    const canMoveMarker = !heldMarker && (!localCheckout || localCheckout === pair.checkout)
      && localMarker?.witness === pair.marker && localMarker.revision === pair.revision;
    const canMoveCheckout = !heldCheckout && localCheckout === pair.checkout;
    if (canMoveMarker || canMoveCheckout) {
      if (!(await admit())) return false;
      if (canMoveCheckout && resuming && !await verify(checkout, pair, mounts, signal)) return false;
      await mutation.authorize();
      signal.throwIfAborted();
      // Removing the marker first makes native HTTP sync revalidate even if Core stops before the
      // checkout is detached. No destructive recursive removal happens at either native live path.
      if (canMoveMarker) await rename(sha, stagedMarker);
      if (canMoveCheckout) await rename(checkout, stagedCheckout);
      await syncCatalogDirectory(stage);
      await syncCatalogDirectory(tmp);
    }
    signal.throwIfAborted();
    const sealed = await eraseNativeFiles(data, paths, "preview");
    const detachedMarker = await markerRevision(stagedMarker, mounts);
    const detachedCheckout = await directoryWitness(stagedCheckout, mounts);
    if (await nativeStat(stagedMarker) && (!detachedMarker || detachedMarker.witness !== pair.marker || detachedMarker.revision !== pair.revision)
        || detachedCheckout && (detachedCheckout !== pair.checkout || !await verify(stagedCheckout, pair, mounts, signal, checkout)))
      throw notProven();
    // A native sync can supersede the other half of an interrupted detachment. Never target
    // those replacement paths: only the stage's extant, confirmed original members remain.
    const snapshot = await eraseNativeFiles(data, paths, "preview");
    if (snapshot.identity !== sealed.identity || privateStage !== await stageIdentity() ||
        snapshot.files > candidate.files || snapshot.bytes > candidate.bytes) throw notProven();
    await mutation.authorize();
    signal.throwIfAborted();
    receipt = { candidate: candidate.identity, dir: privateStage, snapshot };
    mutation.commit(receipt, { files: snapshot.files, bytes: snapshot.bytes });
  }

  if (!receipt) throw notProven();
  if (!privateStage) return true; // The original stage was already reaped before the last receipt write.
  if (privateStage !== receipt.dir) throw notProven();
  await checkStageChildren();
  await eraseNativeFiles(data, paths, "apply", receipt.snapshot.identity, async () => {
    if (await stageIdentity() !== receipt.dir) throw notProven();
    await mutation.authorize();
  }, receipt.snapshot);
  await rmdir(stage).catch(error => { if (errorCode(error) !== "ENOENT") throw error; });
  await syncCatalogDirectory(tmp);
  return true;
}
