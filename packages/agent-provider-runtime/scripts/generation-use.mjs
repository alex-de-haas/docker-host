import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, readFile, opendir, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function lockGenerationStore(store, timeoutMs = 300_000) {
  const root = lstatSync(store);
  if (!root.isDirectory()) throw new Error('Invalid provider preparation root.');
  store = realpathSync(store);
  const directory = path.join(store, 'prepare.lock'), id = randomUUID();
  const candidate = path.join(store, '.lock-' + id), ownerFile = 'owner-' + id + '.json';
  await mkdir(candidate); await writeFile(path.join(candidate, ownerFile), JSON.stringify({ pid: process.pid }));
  const deadline = Date.now() + timeoutMs;
  async function removeEmpty() { try { await rmdir(directory); } catch (error) { if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code)) throw error; } }
  try {
    while (true) {
      try {
        await rename(candidate, directory);
        return async () => { await rm(path.join(directory, ownerFile), { force: true }); await removeEmpty(); };
      } catch (error) {
        if (!['EEXIST','ENOTEMPTY','EPERM'].includes(error.code)) throw error;
        try {
          const binding = lstatSync(directory);
          if (!binding.isDirectory() || binding.dev !== root.dev || realpathSync(directory) !== directory)
            throw new Error('Invalid provider preparation lock.');
          const entries = await readdir(directory);
          if (!entries.length) await removeEmpty();
          else {
            if (entries.length !== 1 || !/^owner-[a-f0-9-]{36}\.json$/.test(entries[0])) throw new Error('Invalid provider preparation lock.');
            const ownerPath = path.join(directory, entries[0]), info = lstatSync(ownerPath);
            if (!info.isFile() || info.nlink !== 1 || info.dev !== root.dev || info.size > 1024)
              throw new Error('Invalid provider preparation owner.');
            const owner = JSON.parse(await readFile(ownerPath, 'utf8'));
            if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('Invalid provider preparation owner.');
            try { process.kill(owner.pid, 0); }
            catch (probe) { if (probe.code === 'ESRCH') { await rm(ownerPath, { force: true }); await removeEmpty(); } else if (probe.code !== 'EPERM') throw probe; }
          }
        } catch (probe) { if (probe.code !== 'ENOENT') throw probe; }
        if (Date.now() >= deadline) throw new Error('Timed out waiting for provider preparation.');
        await wait(100);
      }
    }
  } finally { await rm(candidate, { recursive: true, force: true }); }
}

const marker = ".generation-use.sqlite";
const held = new Set();

export function initializeGeneration(directory) {
  const db = new DatabaseSync(path.join(directory, marker));
  try { db.exec("CREATE TABLE IF NOT EXISTS generation(id INTEGER PRIMARY KEY); INSERT OR IGNORE INTO generation VALUES(1)"); }
  finally { db.close(); }
}

export function useGeneration(directory) {
  const db = new DatabaseSync(path.join(directory, marker), { readOnly: true });
  try { db.exec("BEGIN; SELECT id FROM generation WHERE id=1"); }
  catch (error) { db.close(); throw error; }
  held.add(db);
  return () => { if (held.delete(db)) db.close(); };
}

// Build subprocesses can outlive the preparing launcher. Each Node process acquires its own reader.
if (process.env.HOSTY_BUILD_GENERATION) useGeneration(process.env.HOSTY_BUILD_GENERATION);

export function generationBuildEnvironment(directory) {
  if (!existsSync(path.join(directory, marker))) return {};
  return { NODE_OPTIONS: "--import=" + import.meta.url, HOSTY_BUILD_GENERATION: directory };
}

export function takeUnusedGeneration(directory) {
  let db;
  try {
    const generation = lstatSync(directory, { bigint: true });
    const file = path.join(realpathSync(directory), marker);
    const before = lstatSync(file, { bigint: true });
    if (!generation.isDirectory() || !before.isFile()
        || before.nlink !== 1n || before.dev !== generation.dev) return;
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      try { lstatSync(file + suffix); return; }
      catch (error) { if (error.code !== "ENOENT") return; }
    }
    db = new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout=0");
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") return;
    db.exec("BEGIN EXCLUSIVE");
    const after = lstatSync(file, { bigint: true });
    if (after.ino !== before.ino || after.dev !== before.dev || after.nlink !== 1n || !after.isFile()
        || !db.prepare("SELECT id FROM generation WHERE id=1").get()) return;
    const lease = db;
    db = undefined;
    return lease;
  } catch { return; }
  finally { db?.close(); }
}

export function unusedGeneration(directory) {
  const lease = takeUnusedGeneration(directory);
  lease?.close();
  return !!lease;
}

/** Keep previous HTTP generations and detached supervisors out for the whole maintenance action. */
export async function withOtherGenerationsDrained(generation, action) {
  const store = path.dirname(generation);
  const release = await lockGenerationStore(store, 0);
  const locks = [];
  try {
    for (const entry of await readdir(store, { withFileTypes: true })) {
      if (!/^(?:g-[a-f0-9-]{36}|[a-f0-9]{64}(?:-[a-f0-9-]{36})?)$/.test(entry.name)) continue;
      if (!entry.isDirectory()) return false;
      const directory = path.join(store, entry.name);
      if (directory === generation) continue;
      const file = path.join(directory, marker);
      // Pre-supervisor releases did not carry the marker. Their launcher is stopped
      // by the managed lifecycle and the application's legacy process check covers survivors.
      let stat;
      try { stat = lstatSync(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isFile() || stat.nlink !== 1) return false;
      const db = takeUnusedGeneration(directory);
      if (!db) return false;
      locks.push(db);
    }
    await action();
    return true;
  } finally {
    try { for (const db of locks.reverse()) db.close(); }
    finally { await release(); }
  }
}

async function managedTree(root, target) {
  const rootInfo = lstatSync(root);
  if (!rootInfo.isDirectory()) return false;
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || relative.startsWith(".." + path.sep) || relative === "..") return false;
  root = realpathSync(root);
  target = path.join(root, relative);
  const mounts = new Set();
  if (process.platform === "linux") {
    const raw = await readFile("/proc/self/mountinfo", "utf8");
    if (raw.length > 8 * 1024 * 1024) return false;
    for (const line of raw.trim().split("\n")) {
      const name = line.split(" ", 6)[4];
      if (!name?.startsWith("/")) return false;
      mounts.add(name.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))));
    }
  }
  if (mounts.has(root)) return false;
  let entries = 0;
  async function check(file, depth) {
    if (++entries > 100_000 || depth > 32 || mounts.has(file)) return false;
    const entry = lstatSync(file);
    if (entry.dev !== rootInfo.dev) return false;
    if (!entry.isDirectory()) return entry.isFile() && entry.nlink === 1 || entry.isSymbolicLink();
    if (realpathSync(file) !== file) return false;
    for await (const child of await opendir(file)) if (!await check(path.join(file, child.name), depth + 1)) return false;
    return true;
  }
  try { return await check(target, 0); }
  catch { return false; }
}

/** Called under the preparation lock. New runtime readers acquire the same lock before selecting a bundle. */
export async function reclaimGenerations(store, current) {
  const entries = await readdir(store, { withFileTypes: true });
  const complete = [], partial = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(store, entry.name);
    if (dir === current || !existsSync(path.join(dir, marker))) continue;
    if (/^(?:g-[a-f0-9-]{36}|[a-f0-9]{64}(?:-[a-f0-9-]{36})?)$/.test(entry.name)) {
      complete.push({ dir, time: (await stat(dir)).mtimeMs });
    } else if (/^(?:\.build-|[a-f0-9]{64}\.incomplete-)[a-f0-9-]{36}$/.test(entry.name)) partial.push(dir);
  }
  complete.sort((a,b) => b.time - a.time || a.dir.localeCompare(b.dir));
  const removed = new Set();
  for (const dir of [...partial, ...complete.slice(2).map(item => item.dir)]) {
    let original;
    try { original = lstatSync(dir, { bigint: true }); } catch { continue; }
    const lease = takeUnusedGeneration(dir);
    if (!lease) continue;
    try {
      if (await managedTree(store, dir)) {
        const current = lstatSync(dir, { bigint: true });
        if (current.dev !== original.dev || current.ino !== original.ino || current.ctimeNs !== original.ctimeNs) continue;
        // Windows cannot unlink the open database. Launchers still hold the publication
        // fence, so retain that platform's existing close-before-remove behavior.
        if (process.platform === "win32") lease.close();
        await rm(dir, { recursive: true, force: true });
        removed.add(path.basename(dir));
      }
    } catch (error) {
      if (!["EBUSY","EPERM","ENOTEMPTY"].includes(error.code)) throw error;
    } finally { if (lease.isOpen) lease.close(); }
  }
  if (!removed.size) return;
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const file = path.join(store, entry.name);
    let pointer;
    try { pointer = JSON.parse(await readFile(file, "utf8")); } catch { continue; }
    if (entry.name === pointer.key + ".json" && removed.has(pointer.directory)) await rm(file, { force: true });
  }
}
