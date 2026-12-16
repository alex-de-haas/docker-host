import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, opendir, readdir, readFile, readlink, realpath, rename, rm, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { durableCreateFile, durableWriteFile, isUncertainWrite, syncDirectory } from "@hosty/agent-provider-runtime/persistence";

export const discoveryCaches = ["remote_plugin_catalog", "codex_apps_tools", "codex_apps_server_info", "codex_app_directory"] as const;
type Catalogue = typeof discoveryCaches[number];
const controlName = ".hosty-discovery-migration-v1";
const maxEntries = 65_536;
const maxBytes = 4 * 1024 ** 3;
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
export const optionalStat = (file: string) => lstat(file, { bigint: true }).catch(error => {
  if (code(error) === "ENOENT") return null;
  throw error;
});
export const linksUnavailable = (error: unknown) => ["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(code(error) ?? "");
export async function pointsTo(entry: string, target: string) {
  const actual = path.resolve(path.dirname(entry), await readlink(entry));
  return process.platform === "win32"
    ? path.toNamespacedPath(actual).toLowerCase() === path.toNamespacedPath(target).toLowerCase()
    : actual === target;
}
export function linkCatalogue(target: string, location: string) {
  const windows = process.platform === "win32";
  return symlink(windows ? target : path.relative(path.dirname(location), target), location, windows ? "junction" : "dir");
}

export type CodexCacheMigrationItem = { name: Catalogue; state: "migrated" | "already-cached" | "absent" | "legacy-recovered" | "cache-cold" | "conflict" | "blocked"; reason?: string };
export type CodexCacheMigrationResult = { session: string; items: CodexCacheMigrationItem[] };
export type CodexNativeStorageFence = <T>(operation: () => Promise<T>) => Promise<T>;

type Identity = { dev: string; ino: string };
type Journal = Identity & { version: 1; operation: string; digest: string; committed: boolean; stage?: Identity };
type FileStat = NonNullable<Awaited<ReturnType<typeof optionalStat>>>;
type Boundary = { device: bigint; mounts: ReadonlySet<string> };
export type CatalogueConflicts = Map<string, { source: string; target: string }>;

const directoryVersion = (stat: FileStat) => `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
export function hasCatalogueConflict(conflicts: CatalogueConflicts, entry: string, source: FileStat, target: FileStat | null) {
  const known = conflicts.get(entry);
  return !!known && !!target?.isDirectory() && known.source === directoryVersion(source) && known.target === directoryVersion(target);
}

function retainConflict(conflicts: CatalogueConflicts, entry: string, source: FileStat, target: FileStat, name: Catalogue): CodexCacheMigrationItem {
  // Equal root versions suppress repeated full reads in this process. An operator can revisit
  // nested changes on the next managed launch. Replacement/removal is picked up during a retry.
  conflicts.delete(entry);
  conflicts.set(entry, { source: directoryVersion(source), target: directoryVersion(target) });
  if (conflicts.size > 1024) {
    const oldest = conflicts.keys().next().value;
    if (oldest) conflicts.delete(oldest);
  }
  return { name, state: "conflict", reason: "catalogue-conflict" };
}

class Blocked extends Error {}

export async function pendingMigration(source: string) {
  const control = path.join(source, controlName);
  const stat = await optionalStat(control);
  if (!stat) return false;
  if (!stat.isDirectory() || await realpath(control) !== control) return true;
  const names = new Set(await readdir(control));
  return discoveryCaches.some(name => names.has(name + ".json") || names.has(name + ".source"));
}

const identity = (stat: FileStat): Identity => ({ dev: String(stat.dev), ino: String(stat.ino) });
const sameIdentity = (expected: Identity, stat: FileStat) => expected.dev === String(stat.dev) && expected.ino === String(stat.ino);
const validIdentity = (value: Identity | undefined) => !!value
  && typeof value.dev === "string" && /^\d+$/.test(value.dev)
  && typeof value.ino === "string" && /^\d+$/.test(value.ino);

async function nestedMounts() {
  if (process.platform !== "linux") return new Set<string>();
  const info = await readFile("/proc/self/mountinfo", "utf8");
  return new Set(info.trimEnd().split("\n").map(line =>
    (line.split(" ", 6)[4] ?? "").replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))));
}

async function physicalDirectory(file: string, boundary: Boundary) {
  const stat = await optionalStat(file);
  if (!stat) return null;
  if (!stat.isDirectory() || boundary.device !== stat.dev || boundary.mounts.has(file) || await realpath(file) !== file)
    throw new Blocked("unexpected-directory-binding");
  return stat;
}

async function validateBindings(root: string, directory: string, mounts: Boundary["mounts"]) {
  const rootStat = await optionalStat(root);
  if (!rootStat?.isDirectory()) throw new Blocked("managed-root-unavailable");
  const boundary = { device: rootStat.dev, mounts };
  const relative = path.relative(root, directory);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes(".."))
    throw new Blocked("unexpected-directory-binding");
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    if (!await physicalDirectory(current, boundary)) await mkdir(current, { mode: 0o700 });
    if (!await physicalDirectory(current, boundary)) throw new Blocked("unexpected-directory-binding");
    await syncDirectory(path.dirname(current));
  }
  return boundary;
}

function checkedStat(stat: FileStat | null, file: string, boundary: Boundary): FileStat {
  if (!stat || stat.dev !== boundary.device || boundary.mounts.has(file) || !stat.isDirectory() && !stat.isFile())
    throw new Blocked("unsupported-catalogue-entry");
  return stat;
}

async function fileHash(file: string, expected: FileStat) {
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await fd.stat({ bigint: true });
    if (!stat.isFile() || !sameIdentity(identity(expected), stat) || stat.size !== expected.size)
      throw new Blocked("catalogue-changed");
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of fd.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      if (BigInt(bytes) > stat.size) throw new Blocked("catalogue-changed");
      hash.update(chunk);
    }
    const final = await fd.stat({ bigint: true });
    if (BigInt(bytes) !== stat.size || final.mtimeNs !== stat.mtimeNs || final.size !== stat.size)
      throw new Blocked("catalogue-changed");
    return hash.digest("hex");
  } finally { await fd.close(); }
}

async function walk(root: string, boundary: Boundary, visit: (file: string, relative: string, stat: FileStat) => Promise<void>) {
  let entries = 1, bytes = 0n;
  async function walkEntry(file: string, relative: string, depth: number) {
    if (depth > 64) throw new Blocked("catalogue-budget-exceeded");
    const stat = checkedStat(await optionalStat(file), file, boundary);
    if (stat.isFile()) {
      bytes += stat.size;
      if (bytes > BigInt(maxBytes)) throw new Blocked("catalogue-budget-exceeded");
    }
    await visit(file, relative, stat);
    if (stat.isDirectory()) {
      const children: string[] = [];
      for await (const child of await opendir(file)) {
        if (++entries > maxEntries) throw new Blocked("catalogue-budget-exceeded");
        children.push(child.name);
      }
      for (const child of children.sort())
        await walkEntry(path.join(file, child), relative ? relative + "/" + child : child, depth + 1);
    }
  }
  await walkEntry(root, "", 0);
}

async function fingerprint(root: string, boundary: Boundary) {
  const hash = createHash("sha256");
  await walk(root, boundary, async (file, relative, stat) => {
    hash.update(JSON.stringify(stat.isDirectory() ? [relative] : [relative, String(stat.size), await fileHash(file, stat)]) + "\n");
  });
  return hash.digest("hex");
}

async function copyTree(source: string, stage: string, boundary: Boundary) {
  const directories: string[] = [];
  await walk(source, boundary, async (file, relative, stat) => {
    const target = path.join(stage, relative);
    if (stat.isDirectory()) {
      if (relative) await mkdir(target, { mode: 0o700 });
      directories.push(target);
    } else {
      // A private staging parent and exclusive creation keep copied bytes private and replayable.
      try { await copyFile(file, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE); }
      catch (error) {
        if (code(error) !== "EXDEV") throw error;
        await copyFile(file, target, constants.COPYFILE_EXCL);
      }
      const output = await open(target, "r+");
      try { await output.sync(); }
      finally { await output.close(); }
    }
  });
  for (const directory of directories.reverse()) await syncDirectory(directory);
}

async function discardOwnedTree(file: string, boundary: Boundary, expected?: Identity) {
  const original = await physicalDirectory(file, boundary);
  if (!original) return;
  if (expected && !sameIdentity(expected, original)) throw new Blocked("catalogue-conflict");
  await walk(file, boundary, async () => {});
  if (expected) {
    const current = await physicalDirectory(file, boundary);
    if (!current || !sameIdentity(expected, current)) throw new Blocked("catalogue-conflict");
  }
  await rm(file, { recursive: true });
  await syncDirectory(path.dirname(file));
}

async function readJournal(file: string, boundary: Boundary): Promise<Journal | null> {
  const stat = await optionalStat(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.dev !== boundary.device || boundary.mounts.has(file) || stat.size > 4096n)
    throw new Blocked("invalid-migration-journal");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let journal: Journal;
  try {
    if (!sameIdentity(identity(stat), await handle.stat({ bigint: true }))) throw new Blocked("invalid-migration-journal");
    journal = JSON.parse(await handle.readFile("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Blocked("invalid-migration-journal");
    throw error;
  } finally { await handle.close(); }
  if (journal?.version !== 1 || typeof journal.committed !== "boolean"
    || typeof journal.operation !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(journal.operation)
    || typeof journal.digest !== "string" || !/^[0-9a-f]{64}$/.test(journal.digest)
    || !validIdentity(journal) || journal.stage !== undefined && !validIdentity(journal.stage))
    throw new Blocked("invalid-migration-journal");
  return journal;
}

async function verify(file: string, boundary: Boundary, digest: string) {
  if (!await physicalDirectory(file, boundary) || await fingerprint(file, boundary) !== digest)
    throw new Blocked("catalogue-conflict");
}

async function renameAndSync(source: string, target: string) {
  await rename(source, target);
  await syncDirectory(path.dirname(target));
  if (path.dirname(source) !== path.dirname(target)) await syncDirectory(path.dirname(source));
}

async function verifyLinkSupport(control: string, target: string) {
  const probe = path.join(control, ".link-" + randomUUID());
  try { await linkCatalogue(target, probe); }
  catch (error) {
    if (linksUnavailable(error)) throw new Blocked("cache-links-unavailable");
    throw error;
  }
  await rm(probe);
}

async function settleJournal(receipt: string) {
  await unlink(receipt);
  await syncDirectory(path.dirname(receipt));
}

async function restoreRetained(retained: string, entry: string, target: string) {
  const source = await optionalStat(entry);
  if (source) {
    if (!source.isSymbolicLink() || !await pointsTo(entry, target)) throw new Blocked("catalogue-conflict");
    await rm(entry);
  }
  await renameAndSync(retained, entry);
}

async function migrateCatalogue(name: Catalogue, source: string, cache: string, control: string,
  dataBoundary: Boundary, cacheBoundary: Boundary, conflicts: CatalogueConflicts): Promise<CodexCacheMigrationItem> {
  const entry = path.join(source, name), target = path.join(cache, name);
  const retained = path.join(control, name + ".source"), receipt = path.join(control, name + ".json");
  const existing = await optionalStat(entry);
  let journal = await readJournal(receipt, dataBoundary);
  const starting = !journal;
  let targetVerified = false;
  const stored = await physicalDirectory(retained, dataBoundary);
  const cached = await physicalDirectory(target, cacheBoundary);
  if (!journal) {
    if (stored) throw new Blocked("orphaned-migration-source");
    if (!existing) return { name, state: "absent" };
    if (existing.isSymbolicLink()) {
      if (!await pointsTo(entry, target)) throw new Blocked("unexpected-directory-binding");
      return { name, state: cached ? "already-cached" : "absent" };
    }
    const original = await physicalDirectory(entry, dataBoundary);
    if (!original) throw new Blocked("catalogue-changed");
    if (hasCatalogueConflict(conflicts, entry, original, cached))
      return { name, state: "conflict", reason: "catalogue-conflict" };
    const digest = await fingerprint(entry, dataBoundary);
    if (cached) {
      if (await fingerprint(target, cacheBoundary) !== digest)
        return retainConflict(conflicts, entry, original, cached, name);
      targetVerified = true;
    }
    conflicts.delete(entry);
    await verifyLinkSupport(control, cache);
    journal = { version: 1, operation: randomUUID(), digest, ...identity(original), committed: false };
    await durableCreateFile(receipt, JSON.stringify(journal));
  }

  const stage = path.join(cache, ".hosty-" + journal.operation + ".staging");
  const discardStage = async () => {
    if (!await optionalStat(stage)) return;
    if (!journal?.stage) throw new Blocked("catalogue-conflict");
    await discardOwnedTree(stage, cacheBoundary, journal.stage);
  };
  const returnRetained = async () => {
    await restoreRetained(retained, entry, target);
    const restored = await physicalDirectory(entry, dataBoundary);
    if (!restored) throw new Blocked("catalogue-changed");
    await discardStage();
    await settleJournal(receipt);
    return restored;
  };
  if (journal.committed && !stored) {
    if (existing && (!existing.isSymbolicLink() || !await pointsTo(entry, target)))
      throw new Blocked("catalogue-conflict");
    // The old payload was fully retired. A restored marker cannot claim or replace a newer
    // disposable cache for this session. Normal preparation reuses a warm target or starts cold.
    await discardStage();
    await settleJournal(receipt);
    return { name, state: cached ? "already-cached" : "cache-cold" };
  }
  if (!cached && stored) {
    // A primary-data restore may have discarded the entire cache volume. Put any retained files
    // back at the legacy path. A committed catalogue with no retained files is an ordinary cold cache.
    await returnRetained();
    return { name, state: "legacy-recovered" };
  }

  if (stored && !sameIdentity(journal, stored)) {
    // ZIP extraction creates new file identities. A retained checkpoint with unrecognized
    // contents is restored to the old path. Only exact bytes can authorize eventual retirement.
    if (await fingerprint(retained, dataBoundary) !== journal.digest) {
      await returnRetained();
      return { name, state: "legacy-recovered" };
    }
    journal = { ...journal, ...identity(stored) };
    await durableWriteFile(receipt, JSON.stringify(journal));
  }

  if (!journal.committed && existing && !existing.isSymbolicLink()) {
    if (stored) throw new Blocked("catalogue-conflict");
    if (!starting) {
      const original = await physicalDirectory(entry, dataBoundary);
      if (!original) throw new Blocked("catalogue-changed");
      const actual = await fingerprint(entry, dataBoundary);
      if (actual !== journal.digest) {
        // The intact native path can be used after a changed source or interrupted rollback.
        const destination = cached ? await fingerprint(target, cacheBoundary) : null;
        await discardStage();
        await settleJournal(receipt);
        if (cached && destination !== actual) return retainConflict(conflicts, entry, original, cached, name);
        throw new Blocked("catalogue-changed");
      }
      if (!sameIdentity(journal, existing)) {
        journal = { ...journal, ...identity(existing) };
        await durableWriteFile(receipt, JSON.stringify(journal));
      }
    }
    if (!cached) {
      // Stage a clone or copy while the entire original still belongs to the primary-data archive.
      await discardStage();
      let ownedStage: FileStat | null = null;
      try {
        await mkdir(stage, { mode: 0o700 });
        ownedStage = await physicalDirectory(stage, cacheBoundary);
        if (!ownedStage) throw new Blocked("catalogue-conflict");
        journal = { ...journal, stage: identity(ownedStage) };
        await durableWriteFile(receipt, JSON.stringify(journal));
        await copyTree(entry, stage, dataBoundary);
        await verify(stage, cacheBoundary, journal.digest);
      } catch (error) {
        const failure = code(isUncertainWrite(error) ? error.cause : error);
        if (failure !== "ENOSPC" && failure !== "EDQUOT") throw error;
        try {
          // The old path has never moved. Cancel only this operation's unpublished copy after
          // proving the original is still intact. Any published or conflicting cache stays put.
          const operation = journal;
          const checkOriginal = async () => {
            const current = await physicalDirectory(entry, dataBoundary);
            const pending = await readJournal(receipt, dataBoundary);
            if (!current || !sameIdentity(operation, current) || await optionalStat(retained)
              || !pending || pending.committed || pending.operation !== operation.operation
              || pending.digest !== operation.digest || !sameIdentity(pending, current)
              || pending.stage && ownedStage && !sameIdentity(pending.stage, ownedStage))
              throw new Blocked("catalogue-changed");
          };
          await checkOriginal();
          await verify(entry, dataBoundary, operation.digest);
          if (ownedStage) await discardOwnedTree(stage, cacheBoundary, identity(ownedStage));
          else if (await optionalStat(stage)) throw new Blocked("catalogue-conflict");
          await checkOriginal();
          await settleJournal(receipt);
        } catch {
          throw new Blocked("cache-space-recovery-pending");
        }
        throw new Blocked("cache-space-unavailable");
      }
      const verifiedStage = await physicalDirectory(stage, cacheBoundary);
      if (!ownedStage || !verifiedStage || !sameIdentity(identity(ownedStage), verifiedStage) || await optionalStat(target))
        throw new Blocked("catalogue-conflict");
      await renameAndSync(stage, target);
      const published = await physicalDirectory(target, cacheBoundary);
      if (!published || !sameIdentity(identity(verifiedStage), published)) throw new Blocked("catalogue-conflict");
      targetVerified = true;
    }
    if (!targetVerified) await verify(target, cacheBoundary, journal.digest);
    await renameAndSync(entry, retained);
  }

  if (journal.committed) await verify(target, cacheBoundary, journal.digest);
  const current = await optionalStat(entry);
  if (!current && !journal.committed) {
    try {
      await linkCatalogue(target, entry);
      await syncDirectory(source);
    } catch (error) {
      if (!linksUnavailable(error) || await optionalStat(entry)) throw error;
      if (!await physicalDirectory(retained, dataBoundary)) throw error;
      await returnRetained();
      throw new Blocked("cache-links-unavailable");
    }
  } else if (!current?.isSymbolicLink() || !await pointsTo(entry, target)) {
    // The compatibility link is excluded from a data restore. The verified cache can be rebound.
    if (!current && journal.committed) {
      await linkCatalogue(target, entry);
      await syncDirectory(source);
    } else throw new Blocked("catalogue-conflict");
  }

  if (!journal.committed) {
    const retainedSource = await physicalDirectory(retained, dataBoundary);
    if (!retainedSource || !sameIdentity(journal, retainedSource)) throw new Blocked("catalogue-conflict");
    const published = await physicalDirectory(target, cacheBoundary);
    if (!published) {
      await returnRetained();
      throw new Blocked("catalogue-changed");
    }
    let publishedDigest: string, retainedDigest: string;
    try {
      publishedDigest = await fingerprint(target, cacheBoundary);
      retainedDigest = await fingerprint(retained, dataBoundary);
    } catch (error) {
      if (error instanceof Blocked) await returnRetained();
      throw error;
    }
    if (retainedDigest !== journal.digest || publishedDigest !== journal.digest) {
      const restored = await returnRetained();
      if (retainedDigest !== publishedDigest) return retainConflict(conflicts, entry, restored, published, name);
      throw new Blocked("catalogue-changed");
    }
    // Only a committed receipt authorizes deletion of the primary-data copy. This closes the
    // restore window even if the provider is stopped abruptly and a data-only backup is taken.
    await durableWriteFile(receipt, JSON.stringify({ ...journal, committed: true }));
  }
  await discardStage();
  await discardOwnedTree(retained, dataBoundary);
  await settleJournal(receipt);
  return { name, state: "migrated" };
}

export async function migrateCatalogues(data: string, source: string, cacheRoot: string, cache: string, conflicts: CatalogueConflicts) {
  const mounts = await nestedMounts();
  const dataBoundary = await validateBindings(data, source, mounts);
  const cacheBoundary = await validateBindings(cacheRoot, cache, mounts);
  const control = path.join(source, controlName);
  if (!await physicalDirectory(control, dataBoundary)) {
    await mkdir(control, { mode: 0o700 });
    await syncDirectory(source);
  }
  const items: CodexCacheMigrationItem[] = [];
  for (const name of discoveryCaches) {
    try { items.push(await migrateCatalogue(name, source, cache, control, dataBoundary, cacheBoundary, conflicts)); }
    catch (error) {
      if (!(error instanceof Blocked)) throw error;
      items.push({ name, state: "blocked", reason: error.message });
    }
  }
  return items;
}
