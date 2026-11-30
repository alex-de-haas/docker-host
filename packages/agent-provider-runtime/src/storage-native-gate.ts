import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { withOtherGenerationsDrained } from "../scripts/generation-use.mjs";
import { verifyLegacyQuiescence } from "./provider-cutover.js";
import { acquireAttemptScope, needsSupervisor } from "./attempt-supervisor.js";
import { TrackedNativeProcesses } from "./tracked-process.js";
import type { SessionRecord } from "./store.js";
import { nativeDirectory } from "./internal/connections/native-context.js";

export type StorageNativeGate = <T>(operation: () => Promise<T>) => Promise<{ acquired: true; value: T } | { acquired: false }>;

/** A destructive native operation needs the installed launcher and a stable generation boundary. */
export function createStorageNativeGate(data: string, cache: string | null, runtimeName: string,
  checkLegacy?: (store: string, current: string) => Promise<boolean>): StorageNativeGate {
  return async operation => {
    const generation = process.env.HOSTY_PROVIDER_GENERATION;
    if (!cache || !generation) return { acquired: false };
    let current: string, store: string;
    try {
      current = await realpath(generation);
      store = path.join(await realpath(cache), "provider-runtime", runtimeName);
      if (path.dirname(current) !== store || await realpath(store) !== store ||
          !/^g-[a-f0-9-]{36}$/.test(path.basename(current)) || !(await lstat(generation)).isDirectory()) return { acquired: false };
    } catch { return { acquired: false }; }
    let result: { acquired: true; value: Awaited<ReturnType<typeof operation>> } | { acquired: false } = { acquired: false };
    let failure: { cause: unknown } | undefined;
    try {
      const drained = await withOtherGenerationsDrained(current, async () => {
        await verifyLegacyQuiescence(data);
        if (checkLegacy && !await checkLegacy(store, current)) return;
        // Keep inventory errors conservative without concealing any error after mutation begins.
        try { result = { acquired: true, value: await operation() }; }
        catch (cause) { failure = { cause }; }
      });
      if (!drained) return { acquired: false };
    } catch (cause) {
      if (result.acquired) throw cause;
      return { acquired: false };
    }
    if (failure) throw failure.cause;
    return result;
  };
}

/** The caller holds the cross-process execution writer until its filesystem operation ends. */
export async function verifyClosedStorageAttempts(data: string, session: SessionRecord, readerCustody?: true, confirmedDeletion = false): Promise<boolean> {
  if (session.session.activeRun) return false;
  try {
    for (const run of Object.values(session.runs)) {
      const snapshot = run.snapshot;
      const unknownEffects = snapshot.effects.certainty !== "known" || snapshot.effects.unresolvedCallIds.length > 0 ||
        snapshot.tools?.some(tool => tool.state === "running" || tool.state === "unknown") ||
        snapshot.agents?.some(agent => agent.stopConfirmed !== true);
      const nativeAttempt = !!run.startIntent || !!run.nativeGeneration || run.nativeRevision >= 0;
      if (needsSupervisor(run) || run.reservedFor || snapshot.phase !== "terminal" || !snapshot.stopConfirmed ||
          snapshot.writerScopeClosed === false || snapshot.pending.length ||
          snapshot.pendingContinuations?.some(item => item.state === "pending" || item.state === "awaiting_authorization") ||
          unknownEffects && (!confirmedDeletion || !nativeAttempt) || run.historyOutbox?.length) return false;
      // NativeExecution commits startIntent before WorkerEngine can prepare an adapter or spawn.
      if (!nativeAttempt) continue;
      const lock = acquireAttemptScope(path.join(data, "attempt-scopes-v2"), snapshot.ref.id);
      if (!lock) return false;
      try {
        const evidence = await TrackedNativeProcesses.readEvidence(data, snapshot.ref.id, snapshot.generation);
        if (!evidence.stopped || !evidence.allClosed || evidence.spawnCount > 0 && evidence.writerScopeClosed !== true && !readerCustody) return false;
      } finally {
        // No supervisor owned this immutable terminal attempt. A stale wake acquires the
        // same scope and reloads needsSupervisor before initialization. New admissions
        // and decisions require the execution writer already held by this operation.
        lock.close();
      }
    }
    return true;
  } catch { return false; }
}

/** Old delivery-only receipts have lost their run row. Require their retained, unambiguous
 * generation and passive native exit evidence before admitting physical context cleanup. */
export async function verifyDiscardedStorageAttempts(data: string, ids: string[], readerCustody?: true): Promise<boolean> {
  try {
    for (const id of ids) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return false;
      const root = await nativeDirectory(data, ["native-processes", id]);
      if (!root) return false;
      const entries = await readdir(root, { withFileTypes: true });
      if (entries.length !== 1 || !entries[0]!.isDirectory() || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(entries[0]!.name))
        return false;
      const generation = entries[0]!.name;
      if (!await nativeDirectory(root, [generation])) return false;
      const lock = acquireAttemptScope(path.join(data, "attempt-scopes-v2"), id);
      if (!lock) return false;
      try {
        const evidence = await TrackedNativeProcesses.readEvidence(data, id, generation);
        if (!evidence.stopped || !evidence.allClosed || evidence.spawnCount > 0 && evidence.writerScopeClosed !== true && !readerCustody) return false;
      } finally { lock.close(); }
    }
    return true;
  } catch { return false; }
}
