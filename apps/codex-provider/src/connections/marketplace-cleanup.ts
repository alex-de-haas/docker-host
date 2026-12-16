import { opendir } from "node:fs/promises";
import path from "node:path";
import { AgentApiError } from "@hosty-sdk/app/agent";
import { ProviderError } from "@hosty-sdk/app/providers";
import { storageCleanupCollectionLimit, type StorageCleanupCandidate, type StorageCleanupGroup } from "@hosty/agent-provider-runtime";
import { needsSupervisor, storageMountPoints, type ProviderEngine } from "@hosty/agent-provider-runtime/engine";
import { eraseNativeFiles, nativeDirectory } from "@hosty/agent-provider-runtime/connections/native-context";
import type { CodexConnections } from "../connections.js";
import { verifyCuratedGit } from "./curated-git.js";
import { curatedLockSupported, withCuratedLock } from "./curated-lock.js";
import { inspectInstalledPluginBundles, persistInstalledPluginBundleIdentity } from "./installed-plugin-bundles.js";
import { captureCatalogPair, markerRevision, parseCatalogPair, removeCatalogPair, type CatalogPair } from "./marketplace-cleanup-transaction.js";
import {
  catalogTree, inspectCatalogTree, marketplaceBusy, publicCatalogTree, readCatalogProof, saveCatalogProof,
  type CatalogTree, type PublicTree,
} from "./marketplace-proof.js";

type Context = Parameters<NonNullable<NonNullable<ProviderEngine<CodexConnections>["storageMaintenance"]>["groups"]>>[1];
const sessionId = /^[A-Za-z0-9-]{1,100}$/;
const notProven = marketplaceBusy;

export async function verifyCuratedHttpTree(root: string, expected: PublicTree, mounts: Set<string>, signal: AbortSignal) {
  if (!await inspectCatalogTree(root, mounts, signal, catalogTree(expected))) throw notProven();
  return true;
}

async function verifyPayload(checkout: string, pair: Pick<CatalogPair, "kind" | "revision" | "tree">, mounts: Set<string>,
  signal: AbortSignal, liveCheckout = checkout) {
  const git = pair.kind === "git";
  if (git && (!pair.tree.treeId || !await verifyCuratedGit(checkout, pair.revision, pair.tree.treeId, mounts, signal, liveCheckout)))
    return false;
  return inspectCatalogTree(checkout, mounts, signal, pair.tree, git);
}

export function codexMarketplaceCleanup(connections: Pick<CodexConnections, "nativeCustody">, { data, store, gate }: Context): StorageCleanupGroup {
  const busy = async (id: string) => {
    try {
      const known = await store.load(id);
      return !!known.session.activeRun || Object.values(known.runs).some(needsSupervisor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "session_not_found") return false;
      throw error;
    }
  };
  const inHome = async <T>(id: string, action: (tmp: string, checkout: string, sha: string, mounts: Set<string>) => Promise<T>) => {
    const custody = await connections.nativeCustody.withExclusive(id, async () => {
      if (await busy(id)) return undefined;
      const tmp = await nativeDirectory(data, ["native-sessions", id, ".tmp"]);
      if (!tmp) return undefined;
      const checkout = path.join(tmp, "plugins"), sha = path.join(tmp, "plugins.sha"), lock = path.join(tmp, "plugins.sync.lock");
      const mounts = await storageMountPoints();
      if ([tmp, path.dirname(tmp), path.dirname(path.dirname(tmp)), checkout, sha, lock].some(item => mounts.has(item))) return undefined;
      return withCuratedLock(tmp, () => action(tmp, checkout, sha, mounts));
    });
    return custody.acquired ? custody.value : undefined;
  };
  return {
    modes: ["cache", "recoverable", "optional"],
    async inventory() {
      if (!curatedLockSupported) return [];
      const result = await gate(async () => {
        const signal = AbortSignal.timeout(14_000);
        const catalogs = new Map<string, Promise<CatalogTree>>();
        const lookupOfficial = (revision: string) => {
          let pending = catalogs.get(revision);
          if (!pending) {
            pending = publicCatalogTree(revision, signal);
            catalogs.set(revision, pending);
          }
          return pending;
        };
        const root = await nativeDirectory(data, ["native-sessions"]);
        if (!root) return [];
        const candidates: StorageCleanupCandidate[] = [];
        let examined = 0;
        for await (const entry of await opendir(root)) {
          if (++examined > 512 || signal.aborted || candidates.length >= storageCleanupCollectionLimit) break;
          if (!entry.isDirectory() || !sessionId.test(entry.name)) continue;
          try {
            await inHome(entry.name, async (tmp, checkout, sha, mounts) => {
              const marker = await markerRevision(sha, mounts);
              if (!marker) return;
              const before = await eraseNativeFiles(data, [checkout, sha], "preview");
              const installed = await inspectInstalledPluginBundles(path.dirname(tmp), mounts, signal);
              const inspect = (tree: CatalogTree) =>
                captureCatalogPair(checkout, sha, mounts, tree, installed.identity, signal, verifyPayload);
              // This cache is optional. A damaged or inaccessible record grants no authority,
              // but the official source can still prove the exact catalog during this review.
              const stored = await readCatalogProof(data, marker.revision, mounts).catch(() => undefined);
              const cachedPair = stored ? await inspect(stored).catch(() => undefined) : undefined;
              const pair = cachedPair ?? await inspect(await lookupOfficial(marker.revision));
              if (!pair || pair.revision !== marker.revision) return;
              const after = await eraseNativeFiles(data, [checkout, sha], "preview");
              if (before.identity !== after.identity || !after.files || signal.aborted) return;
              if (!cachedPair) {
                // The durable request retains the verified pair independently of this cache.
                // Never repair or replace a suspicious record to make future offline reviews work.
                await saveCatalogProof(data, pair.revision, pair.tree, mounts).catch(() => {});
              }
              candidates.push({ id: entry.name, proof: JSON.stringify(pair), identity: after.identity, bytes: after.bytes, files: after.files });
            });
          } catch { /* An unproven or contested home does not disqualify the other reviewed homes. */ }
        }
        return candidates;
      });
      return result.acquired ? result.value : [];
    },
    async remove(candidate, mutation) {
      if (!sessionId.test(candidate.id)) throw notProven();
      const pair = parseCatalogPair(candidate.proof);
      const result = await gate(() => inHome(candidate.id, async (tmp, checkout, sha, mounts) => {
        try {
          return await removeCatalogPair(data, tmp, checkout, sha, mounts, candidate, pair, mutation, async signal => {
            const installed = await inspectInstalledPluginBundles(path.dirname(tmp), mounts, signal).catch(() => undefined);
            if (!installed || installed.identity !== pair.bundles) return false;
            await persistInstalledPluginBundleIdentity(installed);
            return true;
          }, verifyPayload);
        } catch (error) {
          if (!mutation.started && (error instanceof AgentApiError && error.code === "native_context_conflict"
              || error instanceof ProviderError && error.code === "storage_owner_busy")) return false;
          throw error;
        }
      }));
      if (mutation.started && (!result.acquired || !result.value)) throw notProven();
    },
  };
}
