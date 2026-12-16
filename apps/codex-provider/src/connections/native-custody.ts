import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { ConnectionError } from "@hosty/agent-provider-runtime/connections/registry";
import { readBootIdentity, validBootIdentity, type BootIdentity } from "./boot-identity.js";

const sessionIdentity = /^[A-Za-z0-9-]{1,100}$/;
const readerReceipt = /^reader-(?:[a-f0-9-]{36}|unconfirmed(?:-(?:[a-f0-9]{64}|unknown))?)\.json$/;
const maximumReceiptBytes = 256;
const maximumEntries = 4096;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const busy = (error: unknown) => ((error as { errcode?: number }).errcode ?? 0) % 256 === 5;
const locked = () => new ConnectionError(503, "native_home_busy", "The native session storage is being maintained. Retry shortly.");

async function regularFile(file: string) {
  const identity = await lstat(file, { bigint: true });
  if (!identity.isFile() || identity.nlink !== 1n || await realpath(file) !== file)
    throw new Error("The Codex native-home coordination lock is unavailable.");
  return identity;
}

async function directory(parent: string, name: string) {
  const target = path.join(parent, name);
  await mkdir(target, { mode: 0o700 }).catch(error => {
    if (errorCode(error) !== "EEXIST") throw error;
  });
  if (!(await lstat(target)).isDirectory() || await realpath(target) !== target)
    throw new Error("The Codex native-home coordination directory is unavailable.");
  return target;
}

async function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  const file = await open(directory, "r");
  try { await file.sync(); } finally { await file.close(); }
}

function aggregateName(boot?: BootIdentity) {
  return "reader-unconfirmed-" + (boot?.digest ?? "unknown") + ".json";
}

async function recordReader(pathname: string, boot?: BootIdentity) {
  const file = await open(pathname, "wx", 0o600);
  try { await file.writeFile(JSON.stringify({ version: 1, boot })); await file.sync(); }
  finally { await file.close(); }
}

async function receiptBoot(directory: string, name: string): Promise<BootIdentity | undefined> {
  try {
    const pathname = path.join(directory, name);
    const identity = await regularFile(pathname);
    if (identity.size <= 0n || identity.size > BigInt(maximumReceiptBytes)) return;
    const file = await open(pathname, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const current = await file.stat({ bigint: true });
      if (current.ino !== identity.ino || current.dev !== identity.dev || current.nlink !== 1n) return;
      const bytes = Buffer.alloc(maximumReceiptBytes + 1);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead > maximumReceiptBytes || BigInt(bytesRead) !== current.size) return;
      const record = JSON.parse(bytes.toString("utf8", 0, bytesRead)) as { version?: unknown; boot?: unknown };
      if (record?.version !== 1 || !validBootIdentity(record.boot)) return;
      if (name.startsWith("reader-unconfirmed") && aggregateName(record.boot) !== name) return;
      return record.boot;
    } finally { await file.close(); }
  } catch { /* Unrecognized, unreadable or linked receipts are not evidence of closure. */ }
}

async function retainedReaders(directory: string): Promise<string[] | undefined> {
  const readerNames: string[] = [];
  let visited = 0;
  const entries = await opendir(directory);
  for await (const entry of entries) {
    if (++visited > maximumEntries) return;
    if (!entry.name.startsWith("reader-")) continue;
    if (!entry.isFile() || !readerReceipt.test(entry.name)) return;
    readerNames.push(entry.name);
  }
  return readerNames;
}

export interface CodexNativeReader {
  /** Keep the receipt when physical native process closure is uncertain. */
  finish(confirmedClosed: boolean): Promise<void>;
}

/** Shared native use and exclusive mutation are coordinated by a SQLite lock on managed data. */
export class CodexNativeCustody {
  private boot?: Promise<BootIdentity | undefined>;
  constructor(private readonly data: string,
    private readonly queryBoot: () => Promise<BootIdentity | undefined> = () => readBootIdentity(data)) {}

  private bootIdentity() {
    return this.boot ??= this.queryBoot().then(identity => validBootIdentity(identity) ? identity : undefined, () => undefined);
  }

  private async lock(sessionId: string, exclusive: boolean): Promise<{ directory: string; db: DatabaseSync } | null> {
    if (!sessionIdentity.test(sessionId)) throw new Error("Invalid Codex native session identity.");
    const root = await directory(await realpath(this.data), "codex-native-custody");
    const home = await directory(root, sessionId);
    const file = path.join(home, "gate.sqlite");
    try { await (await open(file, "wx", 0o600)).close(); }
    catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
    const before = await regularFile(file);
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      try { await regularFile(file + suffix); }
      catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
    }

    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=0");
      const requireRollbackJournal = () => {
        if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete")
          throw new Error("The Codex native-home coordination lock requires DELETE journal mode.");
      };
      // With WAL, SQLite lets BEGIN EXCLUSIVE coexist with readers.
      requireRollbackJournal();
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='custody' AND type='table'").get())
        db.exec("CREATE TABLE IF NOT EXISTS custody(id INTEGER PRIMARY KEY); INSERT OR IGNORE INTO custody VALUES(1)");
      db.exec(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN");
      db.prepare("SELECT id FROM custody").all();
      requireRollbackJournal();

      const after = await regularFile(file);
      if (before.dev !== after.dev || before.ino !== after.ino)
        throw new Error("The Codex native-home coordination lock changed.");
      return { directory: home, db };
    } catch (error) {
      db.close();
      if (busy(error)) return null;
      throw error;
    }
  }

  private async readerLock(sessionId: string) {
    for (let remaining = 4; remaining > 0; remaining--) {
      const lease = await this.lock(sessionId, false);
      if (lease) return lease;
      if (remaining > 1) await delay(20);
    }
    throw locked();
  }

  async withAdmission<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
    const lease = await this.readerLock(sessionId);
    try { return await action(); } finally { lease.db.close(); }
  }

  async acquireReader(sessionId: string): Promise<CodexNativeReader> {
    const boot = await this.bootIdentity();
    const lease = await this.readerLock(sessionId);
    const receipt = path.join(lease.directory, "reader-" + randomUUID() + ".json");
    try {
      await recordReader(receipt, boot);
      await syncDirectory(lease.directory);
    } catch (error) {
      lease.db.close();
      throw error;
    }

    let finishing: Promise<void> | undefined;
    return {
      finish: confirmedClosed => finishing ??= (async () => {
        try {
          if (!confirmedClosed) {
            const name = aggregateName(boot), aggregate = path.join(lease.directory, name);
            try { await recordReader(aggregate, boot); }
            catch (error) {
              if (errorCode(error) !== "EEXIST") throw error;
              if (boot) {
                const existing = await receiptBoot(lease.directory, name);
                // An old or half-written aggregate may not represent this reader.
                if (!existing || existing.digest !== boot.digest || existing.platform !== boot.platform) return;
              } else {
                // The unknown aggregate can never establish a prior boot.
                await regularFile(aggregate);
              }
            }
            await syncDirectory(lease.directory);
          }
          await unlink(receipt).catch(error => { if (errorCode(error) !== "ENOENT") throw error; });
          await syncDirectory(lease.directory);
        } finally { lease.db.close(); }
      })(),
    };
  }

  async withExclusive<T>(sessionId: string, action: () => Promise<T>, { legacyReadersDrained = false } = {}):
    Promise<{ acquired: true; value: T } | { acquired: false }> {
    const lease = await this.lock(sessionId, true);
    if (!lease) return { acquired: false };
    try {
      const retained = await retainedReaders(lease.directory);
      if (!retained) return { acquired: false };
      if (retained.length && !legacyReadersDrained) {
        const boot = await this.bootIdentity();
        if (!boot) return { acquired: false };
        for (const name of retained) {
          const previous = await receiptBoot(lease.directory, name);
          if (!previous || previous.platform !== boot.platform || previous.digest === boot.digest)
            return { acquired: false };
        }
      }
      const value = await action();
      // A different boot from the same kernel interface proves that those readers cannot
      // still be running. Same-boot and legacy receipts need independent drainage evidence.
      for (const name of retained) await unlink(path.join(lease.directory, name)).catch(error => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
      if (retained.length) await syncDirectory(lease.directory);
      return { acquired: true, value };
    } finally { lease.db.close(); }
  }
}
