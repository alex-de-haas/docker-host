import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  discoveryCaches, hasCatalogueConflict, linkCatalogue, linksUnavailable, migrateCatalogues, optionalStat, pendingMigration, pointsTo,
  type CatalogueConflicts, type CodexCacheMigrationResult, type CodexNativeStorageFence,
} from "./native-storage-migration.js";

const validSession = /^[a-zA-Z0-9-]{1,100}$/;

function directory(parent: string, name: string, create?: true): Promise<string>;
function directory(parent: string, name: string, create: boolean): Promise<string | null>;
async function directory(parent: string, name: string, create = true): Promise<string | null> {
  const target = path.join(parent, name);
  if (!await optionalStat(target)) {
    if (!create) return null;
    await mkdir(target, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  if (!(await lstat(target)).isDirectory() || await realpath(target) !== target)
    throw new Error("Codex managed storage has an unexpected location.");
  return target;
}

/** The real Codex home stays durable. Only caches with a known remote source use these links. */
export class CodexNativeStorage {
  private readonly conflicts: CatalogueConflicts = new Map();

  constructor(private readonly data: string, private readonly cache: string | null) {}

  private async managedRoots(configuredCache: string) {
    const configuredData = path.resolve(this.data);
    const primary = await optionalStat(configuredData);
    if (!primary?.isDirectory()) throw new Error("Codex requires physical managed storage roots.");
    const data = await realpath(configuredData);
    const requested = path.resolve(configuredCache);
    const parent = await realpath(path.dirname(requested));
    const cache = path.join(parent, path.basename(requested));
    if (parent !== path.dirname(data) || data === parent || cache === parent || cache === data)
      throw new Error("Codex requires separate managed data and cache siblings.");

    const sibling = await optionalStat(cache);
    if (sibling) {
      if (!sibling.isDirectory() || await realpath(cache) !== cache)
        throw new Error("Codex requires physical managed storage roots.");
      if (sibling.dev === primary.dev && sibling.ino === primary.ino)
        throw new Error("Codex requires separate managed data and cache siblings.");
    }
    return { data, cache };
  }

  private async existingSource(session: string) {
    if (!validSession.test(session)) throw new Error("Invalid native session directory.");
    const data = await realpath(this.data);
    const root = await directory(data, "native-sessions", false);
    const home = root && await directory(root, session, false);
    return home ? await directory(home, "cache", false) : null;
  }

  async hasPendingMigration(session: string) {
    const source = await this.existingSource(session);
    return source ? await pendingMigration(source) : false;
  }

  async needsMigration(session: string) {
    if (!this.cache) return false;
    const source = await this.existingSource(session);
    if (!source) return false;
    if (await pendingMigration(source)) return true;
    for (const name of discoveryCaches) {
      const entry = path.join(source, name);
      const stat = await optionalStat(entry);
      if (!stat || stat.isSymbolicLink()) continue;
      if (this.conflicts.has(entry)) {
        const target = path.join(this.cache, "codex-native-sessions", session, name);
        if (hasCatalogueConflict(this.conflicts, entry, stat, await optionalStat(target))) continue;
      }
      return true;
    }
    return false;
  }

  async migrate(session: string, withExclusiveHome: CodexNativeStorageFence): Promise<CodexCacheMigrationResult> {
    if (!validSession.test(session)) throw new Error("Invalid native session directory.");
    return withExclusiveHome(async () => {
      const source = await this.existingSource(session), managedCache = this.cache;
      if (!source || !managedCache) return { session, items: [] };
      const roots = await this.managedRoots(managedCache);
      const cacheRoot = await directory(path.dirname(roots.cache), path.basename(roots.cache));
      const data = roots.data;
      const cache = path.join(cacheRoot, "codex-native-sessions", session);
      return { session, items: await migrateCatalogues(data, source, cacheRoot, cache, this.conflicts) };
    });
  }

  async prepare(session: string, create: true): Promise<string>;
  async prepare(session: string, create: false): Promise<string | null>;
  async prepare(session: string, create: boolean): Promise<string | null> {
    if (!validSession.test(session)) throw new Error("Invalid native session directory.");
    const roots = this.cache ? await this.managedRoots(this.cache) : null;
    const data = roots?.data ?? await realpath(this.data);
    const root = await directory(data, "native-sessions", create);
    if (!root) return null;
    const home = await directory(root, session, create);
    if (!home) return home;
    const existingSource = await directory(home, "cache", false);
    if (existingSource && await pendingMigration(existingSource))
      throw new Error("Codex cache migration requires fenced recovery before opening this home.");
    if (!roots) return home;
    const cache = await directory(path.dirname(roots.cache), path.basename(roots.cache));
    const sessionCache = await directory(await directory(cache, "codex-native-sessions"), session);
    const source = await directory(home, "cache");
    for (const name of discoveryCaches) await this.bind(source, sessionCache, name);
    return home;
  }

  /** A cleanup owner can inspect only the four links assigned by this provider. */
  async discoveryCleanupRoot() {
    if (!this.cache) return null;
    const roots = await this.managedRoots(this.cache);
    const cache = await directory(path.dirname(roots.cache), path.basename(roots.cache), false);
    return cache && await directory(cache, "codex-native-sessions", false);
  }

  async discoveryCleanupBinding(session: string, name: typeof discoveryCaches[number]) {
    const source = await this.existingSource(session), root = await this.discoveryCleanupRoot();
    if (!source || !root || await pendingMigration(source)) return null;
    const folder = await directory(root, session, false);
    if (!folder) return null;
    const target = path.join(folder, name);
    if (!await pointsTo(path.join(source, name), target)) return null;
    return { root, folder, target };
  }

  private async bind(source: string, cache: string, name: string) {
    const entry = path.join(source, name);
    const target = path.join(cache, name);
    const existing = await optionalStat(entry);
    if (existing?.isSymbolicLink()) {
      if (!await pointsTo(entry, target))
        throw new Error("Codex discovery cache redirects outside its assigned location.");
      await directory(cache, name);
      return;
    }

    // A detached supervisor or a retained-thread probe can still use a legacy directory even
    // after public Stop or an HTTP restart. Keep the same inode until every native reader is fenced.
    if (existing) return;

    await directory(cache, name);
    try { await linkCatalogue(target, entry); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const winner = await lstat(entry);
        if (winner.isDirectory() || winner.isSymbolicLink() && await pointsTo(entry, target)) return;
      }
      if (!linksUnavailable(error)) throw error;
    }
  }

}
