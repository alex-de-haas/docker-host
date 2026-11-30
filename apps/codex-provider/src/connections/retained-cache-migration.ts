import { lstat, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withOtherGenerationsDrained } from "@hosty/agent-provider-runtime/generation-use";
import type { CodexConnections } from "../connections.js";
import { legacyProcessesDrained } from "./legacy-processes.js";

const sessionId = /^[A-Za-z0-9-]{1,100}$/;

async function retainedHomes(data: string, connections: CodexConnections) {
  const root = path.join(await realpath(data), "native-sessions");
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const homes: string[] = [];
  let unreadable = 0;
  if (!info) return { homes, unreadable };
  if (!info.isDirectory() || await realpath(root) !== root) throw new Error("Unexpected native storage root.");
  for await (const entry of await opendir(root)) {
    if (!entry.isDirectory() || !sessionId.test(entry.name)) continue;
    try {
      if (await connections.nativeStorage.needsMigration(entry.name)) homes.push(entry.name);
    } catch { unreadable++; }
  }
  return { homes, unreadable };
}

type IsBusy = (id: string) => Promise<boolean>;

// Core stops the local service before taking its own checkpoints. Shutdown waits for
// the active pass, and an interrupted pass has a data-side recovery journal.
async function migrateRetainedCaches(connections: CodexConnections, data: string, cache: string, isBusy: IsBusy, signal: AbortSignal) {
  try {
    const { homes, unreadable } = await retainedHomes(data, connections);
    if (signal.aborted) return false;
    if (unreadable) console.warn(`[codex-provider] Cannot inspect ${unreadable} native homes. Their discovery caches remain in place.`);
    if (!homes.length) return unreadable > 0;
    const selected = process.env.HOSTY_PROVIDER_GENERATION;
    const current = selected && await realpath(selected);
    const store = path.join(await realpath(cache), "provider-runtime", "codex-provider");
    if (!current || path.dirname(current) !== store || await realpath(store) !== store ||
        !/^g-[a-f0-9-]{36}$/.test(path.basename(current)) || !(await lstat(selected!)).isDirectory()) {
      console.warn("[codex-provider] Legacy cache migration requires the managed runtime launcher.");
      return false;
    }
    let moved = 0, conflicts = 0, deferred = 0;
    const drained = await withOtherGenerationsDrained(current, async () => {
      if (!await legacyProcessesDrained(store, current)) { deferred = homes.length; return; }
      for (const id of homes) {
        if (signal.aborted) return;
        try {
          if (await isBusy(id)) { deferred++; continue; }
          const result = await connections.nativeCustody.withExclusive(id, async () => {
            // Admission can race the first status read during a deferred online retry.
            if (await isBusy(id)) return null;
            return connections.nativeStorage.migrate(id, operation => operation());
          });
          if (!result.acquired || !result.value) { deferred++; continue; }
          moved += result.value.items.filter(item => item.state === "migrated").length;
          conflicts += result.value.items.filter(item => item.state === "conflict").length;
          if (result.value.items.some(item => item.state === "blocked" || item.state === "legacy-recovered")) deferred++;
        } catch { deferred++; }
      }
    });
    if (!drained) deferred = homes.length;
    console.info(`[codex-provider] Legacy discovery caches: ${moved} directories moved, ${deferred} homes deferred.`);
    if (conflicts) console.warn(`[codex-provider] Kept both copies of ${conflicts} conflicting discovery directories. The original data stays in backups.`);
    return deferred > 0 || unreadable > 0;
  } catch {
    // Unsupported/incomplete ownership information cannot authorize a move. A later
    // managed retry can resume after the relevant owner becomes available.
    console.warn("[codex-provider] Legacy cache migration deferred: ownership or storage inventory unavailable.");
    return true;
  }
}

export function startRetainedCacheMigration(connections: CodexConnections, data: string, cache: string, isBusy: IsBusy) {
  const controller = new AbortController();
  const pass = () => migrateRetainedCaches(connections, data, cache, isBusy, controller.signal);
  // A large first copy can take longer than the service health deadline. Per-home
  // custody fences each move while unrelated requests and health probes remain available.
  const task = (async () => {
    let interval = 15_000;
    while (!controller.signal.aborted && await pass()) {
      try { await delay(interval, undefined, { signal: controller.signal, ref: false }); }
      catch (error) { if (controller.signal.aborted) return; throw error; }
      interval = Math.min(interval * 2, 300_000);
    }
  })();
  return async () => { controller.abort(); await task; };
}
