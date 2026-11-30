import { opendir } from "node:fs/promises";
import { ProviderError } from "@hosty-sdk/app/providers";
import { storageCleanupCollectionLimit, type StorageCleanupCandidate, type StorageCleanupGroup } from "@hosty/agent-provider-runtime";
import type { ProviderEngine } from "@hosty/agent-provider-runtime/engine";
import { describeStorageTree, needsSupervisor, removeStorageTree, storageMountPoints } from "@hosty/agent-provider-runtime/engine";
import type { CodexConnections } from "../connections.js";
import { discoveryCaches } from "./native-storage-migration.js";

type Context = Parameters<NonNullable<NonNullable<ProviderEngine<CodexConnections>["storageMaintenance"]>["groups"]>>[1];
type Catalogue = typeof discoveryCaches[number];
const sessionPattern = /^[A-Za-z0-9-]{1,100}$/;
const deny = () => new ProviderError("storage_owner_busy", "The Codex native home is in use or its ownership is uncertain.", 503);
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException).code;

export function codexDiscoveryCleanup(connections: Pick<CodexConnections, "nativeStorage" | "nativeCustody">, { store, gate }: Context): StorageCleanupGroup {
  const busy = async (id: string) => {
    try {
      const session = await store.load(id);
      return !!session.session.activeRun || Object.values(session.runs).some(needsSupervisor);
    } catch (error) {
      if (errorCode(error) === "session_not_found") return false;
      throw error;
    }
  };
  return {
    modes: ["cache", "recoverable", "optional"],
    async inventory() {
      const result = await gate(async () => {
        const root = await connections.nativeStorage.discoveryCleanupRoot();
        if (!root) return [];
        const candidates: StorageCleanupCandidate[] = [];
        const names: string[] = [];
        let inspected = 0;
        for await (const entry of await opendir(root)) {
          if (++inspected > 4096) throw deny();
          if (entry.isDirectory() && sessionPattern.test(entry.name)) names.push(entry.name);
        }
        const mounts = await storageMountPoints();
        for (const id of names.sort()) {
          if (await busy(id)) continue;
          await connections.nativeCustody.withExclusive(id, async () => {
            if (await busy(id)) return;
            for (const name of discoveryCaches) {
              if (candidates.length >= storageCleanupCollectionLimit) break;
              const bound = await connections.nativeStorage.discoveryCleanupBinding(id, name);
              if (!bound) continue;
              const contents = await describeStorageTree(bound.root, bound.target, mounts).catch(error => {
                if (error instanceof ProviderError && error.code === "storage_owner_busy") return null;
                throw error;
              });
              if (contents?.files) candidates.push({ id: `${id}/${name}`, ...contents });
            }
          });
          if (candidates.length >= storageCleanupCollectionLimit) break;
        }
        return candidates;
      });
      return result.acquired ? result.value : [];
    },
    async remove(candidate, mutation) {
      const [id, name, extra] = candidate.id.split("/");
      if (!id || !sessionPattern.test(id) || !discoveryCaches.includes(name as Catalogue) || extra !== undefined || !candidate.proof) throw deny();
      const result = await gate(async () => connections.nativeCustody.withExclusive(id, async () => {
        // The lock excludes new readers, including app-server probes. Check the durable
        // attempt slot again for an admission published before the home was locked.
        if (await busy(id)) return false;
        const binding = await connections.nativeStorage.discoveryCleanupBinding(id, name as Catalogue);
        if (!binding) return false;
        return removeStorageTree(binding.root, binding.target, await storageMountPoints(), candidate, mutation);
      }));
      if (mutation.started && (!result.acquired || !result.value.acquired || !result.value.value)) throw deny();
    },
  };
}
