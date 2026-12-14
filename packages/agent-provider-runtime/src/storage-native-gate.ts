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
  // One burst of chat removals can contain hundreds of retained runs. Admit only
  // a bounded batch while probing, and hold the generation locks through every
  // separate ownership check and mutation. Never reuse a successful probe.
  const pending: Array<() => Promise<void>> = [];
  let checking: Promise<void> | undefined, executing = false;
  let retryAt = 0, retryMs = 15_000, lastReason: string | undefined;
  function defer(reason: string) {
    retryAt = performance.now() + retryMs;
    retryMs = Math.min(300_000, retryMs * 2);
    // Inventory errors can contain private paths, arguments and credentials.
    if (reason !== lastReason) console.warn("[agent-provider] Storage maintenance deferred", { reason });
    lastReason = reason;
  }
  async function check() {
    const generation = process.env.HOSTY_PROVIDER_GENERATION;
    if (!cache || !generation) return;
    let reason = "invalid_generation";
    try {
      const current = await realpath(generation);
      const store = path.join(await realpath(cache), "provider-runtime", runtimeName);
      if (path.dirname(current) !== store || await realpath(store) !== store ||
          !/^g-[a-f0-9-]{36}$/.test(path.basename(current)) || !(await lstat(generation)).isDirectory()) return defer(reason);
      reason = "generation_busy";
      await withOtherGenerationsDrained(current, async () => {
        reason = "legacy_execution_unconfirmed";
        await verifyLegacyQuiescence(data);
        if (checkLegacy) {
          reason = "process_inventory_unavailable";
          if (!await checkLegacy(store, current)) { reason = "legacy_process_present"; return; }
        }
        executing = true;
        lastReason = undefined;
        retryMs = 15_000;
        const deadline = performance.now() + 2000;
        for (const run of pending) {
          await run();
          // A slow inventory or operation leaves the remaining callers retryable.
          if (performance.now() >= deadline) break;
        }
      });
    } catch (cause) {
      // Preserve failures releasing the lock once a mutation could have started.
      if (executing) throw cause;
    }
    if (!executing) defer(reason);
  }

  return async operation => {
    if (executing || pending.length >= 4 || performance.now() < retryAt) return { acquired: false };
    let result: { acquired: true; value: Awaited<ReturnType<typeof operation>> } | { acquired: false } = { acquired: false };
    let failure: { cause: unknown } | undefined;
    pending.push(async () => {
      try { result = { acquired: true, value: await operation() }; }
      catch (cause) { failure = { cause }; }
    });
    await (checking ??= check().finally(() => {
      pending.length = 0;
      executing = false;
      checking = undefined;
    }));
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
