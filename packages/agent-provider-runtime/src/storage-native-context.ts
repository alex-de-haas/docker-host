import { AgentApiError } from "@hosty-sdk/app/agent";
import { ProviderError } from "@hosty-sdk/app/providers";
import { collectionLimit, type StorageCleanupCandidate, type StorageCleanupGroup } from "./storage-cleanup.js";
import { verifyClosedStorageAttempts, type StorageNativeGate } from "./storage-native-gate.js";
import type { NativeContextRemoval, NativeContextSnapshot, NativeContextTarget } from "./internal/connections/registry.js";
import { increment, valueHash, type ProviderStore, type SessionRecord } from "./store.js";

const blocked = () => new ProviderError("storage_owner_busy", "The exact native session is still in use or its ownership is uncertain.", 503);
const digest = /^[a-f0-9]{64}$/;

function target(session: SessionRecord): NativeContextTarget | null {
  if (!session.nativeId || !/^[a-zA-Z0-9-]{1,100}$/.test(session.nativeId)) return null;
  const bindings = Object.values(session.configurations).flatMap(config => config.binding ? [config.binding] : []);
  if (!bindings.length || !session.configurations[session.session.configurationRevision]?.binding) return null;
  return { sessionId: session.id, nativeId: session.nativeId, bindings };
}

function snapshotProof(value: unknown, expected: string): NativeContextSnapshot {
  const proof = value as NativeContextSnapshot;
  if (!proof || proof.identity !== expected || !proof.members || Array.isArray(proof.members) || typeof proof.members !== "object" ||
      !Number.isSafeInteger(proof.files) || proof.files < 0 || !Number.isSafeInteger(proof.bytes) || proof.bytes < 0) throw blocked();
  const members = Object.entries(proof.members);
  if (members.length > 25_000 || members.some(([key, hash]) => !digest.test(key) || typeof hash !== "string" || !digest.test(hash))) throw blocked();
  return proof;
}

export function nativeContextCleanup(data: string, store: ProviderStore, gate: StorageNativeGate, erase: NativeContextRemoval, readerCustody?: true): StorageCleanupGroup {
  const provider = store.provider;
  const installation = JSON.stringify([provider.appId, provider.installationId, provider.key, provider.implementationId ?? null]);
  const deliveryPending = (id: string) => store.history.database(db => !!db.prepare("SELECT 1 FROM history_backlog WHERE session=? AND bytes>0 LIMIT 1").get(id));
  async function sessionFor(id: string, retry: boolean) {
    const exists = store.history.database(db => db.prepare("SELECT 1 FROM execution_sessions WHERE installation=? AND id=?").get(installation, id));
    if (!exists) return null;
    const session = await store.load(id);
    if (session.deleted || session.retirement || session.nativeRemoval || session.session.nativeState !== "available" && !(retry && session.session.nativeState === "missing") ||
        !session.nativeId || store.hasOtherNativeOwner(session) || (!readerCustody && store.hasActiveNativePeer(id)) || deliveryPending(id)) return null;
    const owned = target(session);
    return owned ? { session, owned } : null;
  }
  return {
    modes: ["optional"],
    async inventory() {
      const drained = await gate(async () => {
        const candidates: StorageCleanupCandidate[] = [];
        const rows = store.history.database(db => db.prepare(`SELECT id FROM execution_sessions
          WHERE installation=? AND occupied=0 AND json_extract(body,'$.session.nativeState')='available'
          ORDER BY id LIMIT 1024`).all(installation));
        const start = Date.now();
        for (const row of rows) {
          await store.exclusive(async () => {
            const found = await sessionFor(String(row.id), false);
            if (!found) return;
            const { session, owned } = found;
            if (!await verifyClosedStorageAttempts(data, session, readerCustody)) return;
            try {
              const snapshot = await erase(owned, "preview");
              if (!snapshot.files) return;
              const proof = `${session.session.revision}:${valueHash(owned)}:${snapshot.identity}`;
              candidates.push({ id: session.id, identity: valueHash(proof), proof, bytes: snapshot.bytes, files: snapshot.files });
            } catch (error) {
              if (!(error instanceof AgentApiError) || !(error.status === 409 || error.code === "native_home_busy")) throw error;
            }
          });
          if (candidates.length >= collectionLimit || Date.now() - start > 8000) break;
        }
        return candidates;
      });
      return drained.acquired ? drained.value : [];
    },
    async remove(candidate, mutation) {
      const [revision, binding, expected, extra] = candidate.proof?.split(":") ?? [];
      if (!revision || !binding || !expected || !/^[0-9]{1,24}$/.test(revision) || !digest.test(binding) || !digest.test(expected) || extra !== undefined ||
          candidate.identity !== valueHash(candidate.proof) || !/^[a-zA-Z0-9-]{1,100}$/.test(candidate.id)) throw blocked();
      const resumed = mutation.committed ? snapshotProof(mutation.proof, expected) : undefined;
      const drained = await gate(async () => store.exclusive(async () => {
        const found = await sessionFor(candidate.id, mutation.committed);
        if (!found) return false;
        const { session, owned } = found;
        const sameNative = valueHash(owned) === binding && (session.session.revision === revision && session.session.nativeState === "available" ||
          mutation.committed && session.session.revision === increment(revision) && session.session.nativeState === "missing");
        if (!sameNative) return false;
        if (!await verifyClosedStorageAttempts(data, session, readerCustody)) return false;
        try {
          await erase(owned, "apply", expected, async snapshot => {
            await mutation.authorize();
            // The reviewed receipt exists before changing resumability. A lost response or
            // interrupted unlink resumes against this exact member witness and session binding.
            if (!mutation.committed) mutation.commit(snapshotProof(snapshot, expected));
            if (session.session.nativeState !== "missing") {
              session.session = { ...session.session, nativeState: "missing", revision: increment(session.session.revision) };
              await store.save(session);
            }
          }, resumed);
          return true;
        } catch (error) {
          if (!mutation.committed && error instanceof AgentApiError && (error.status === 409 || error.code === "native_home_busy")) return false;
          throw error;
        }
      }));
      if (mutation.committed && (!drained.acquired || !drained.value)) throw blocked();
    },
  };
}
