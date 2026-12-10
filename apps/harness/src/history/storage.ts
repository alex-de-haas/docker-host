import { open, readFile, readdir, rm, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HistoryDatabase, type HistoryDirty } from "./history-database.js";
import { ProviderError } from "@hosty-sdk/app/providers";
import type { Conversation, HistoryEntry, HistoryShare, HistoryShareReceipt } from "@hosty-sdk/app/history";
import { DurableWriteError, durableCreateFile, durableMkdir, durableWriteFile, isUncertainWrite, syncDirectory } from "../persistence.js";

export const fail = (code: string, message: string, status = 400): never => { throw new ProviderError(code, message, status); };
export const missing = (): never => fail("not_found", "The requested history is unavailable.", 404);
export const id = (value: unknown): string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value) ? value : fail("invalid_input", "A bounded resource ID is required.");
export function uuid(value: unknown): string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : fail("invalid_input", "A stable request UUID is required.");
}
export function revision(value: unknown): string {
  return typeof value === "string" && /^[0-9]{1,40}$/.test(value) ? value : fail("invalid_input", "A decimal-string revision is required.");
}
export type SourceConversation = { metadata: Conversation; entries: HistoryEntry[]; fingerprint: string; acl: number };
export type Change = { sequence: string; at: string; owner: string; conversation: string; entry?: string; revision: string; type: "upsert" | "delete" | "access_reset"; reason?: string };
export type ShareReceipt = { principal: string; user: string; requestId: string; fingerprint: string; result: HistoryShareReceipt };
export type Partition = { hash: string; owner: string; revision: string; acl: number };
export type HistoryState = { version: 1; sequence: number; floor: number; conversations: Record<string, SourceConversation>; shares: HistoryShare[]; receipts: ShareReceipt[]; changes: Change[];
  /** Read-local recovery evidence, never serialized as authority or sent to a client. */
  storageGeneration?: number; storageIdentity?: string; storageScope?: string; partitions?: Record<string, Partition>; unavailable?: string[] };
type ManifestData = Omit<HistoryState, "version" | "conversations" | "unavailable" | "partitions"> & { partitions: Record<string, Partition> };
type Manifest = { version: 2; checksum: string; data: ManifestData };
export type Snapshot = { id: string; user: string; principal: string; query: string; expires: number; highWater: string; acls: Record<string, number>; disclosures?: Record<string, string>;
  items: Array<{ conversation: string; entry?: HistoryEntry; metadata?: Conversation }>; offset: number };

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512;
const decimal = (value: unknown): value is string => typeof value === "string" && /^[0-9]{1,40}$/.test(value);
const safeId = (value: string) => /^[a-zA-Z0-9-]{1,256}$/.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const counter = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
export const recovery = (): never => fail("history_recovery_required", "Conversation history storage requires recovery. Saved source and access evidence are retained.", 503);
export function validSource(value: unknown, conversationId: string): value is SourceConversation {
  if (!object(value) || !object(value.metadata) || !object(value.metadata.ref) || value.metadata.ref.id !== conversationId
    || !text(value.metadata.ownerUserId) || !decimal(value.metadata.revision) || !counter(value.acl)
    || !digest(value.fingerprint) || !Array.isArray(value.entries)) return false;
  return value.entries.every(entry => object(entry) && object(entry.ref) && object(entry.ref.conversation)
    && entry.ref.conversation.id === conversationId && text(entry.ref.id) && decimal(entry.revision) && decimal(entry.sequence)
    && typeof entry.createdAt === "string" && typeof entry.updatedAt === "string" && object(entry.data));
}
export function validShare(value: unknown): value is HistoryShare {
  return object(value) && text(value.id) && object(value.ref) && text(value.ref.id) && decimal(value.revision)
    && text(value.ownerUserId) && Array.isArray(value.recipientUserIds) && value.recipientUserIds.every(text)
    && object(value.selection) && typeof value.includeAttachments === "boolean" && Array.isArray(value.extensions)
    && value.extensions.every(text) && (value.state === "active" || value.state === "revoked");
}
export function validReceipt(value: unknown): value is ShareReceipt {
  return object(value) && text(value.principal) && text(value.user) && text(value.requestId)
    && digest(value.fingerprint) && object(value.result) && value.result.requestId === value.requestId
    && decimal(value.result.conversationRevision) && validShare(value.result.grant);
}
export function validChange(value: unknown): value is Change {
  return object(value) && decimal(value.sequence) && decimal(value.revision) && text(value.owner)
    && text(value.conversation) && typeof value.at === "string" && ["upsert", "delete", "access_reset"].includes(String(value.type));
}
function validManifest(value: unknown): value is Manifest {
  if (!object(value) || value.version !== 2 || !digest(value.checksum) || !object(value.data)
    || hash(JSON.stringify(value.data)) !== value.checksum) return false;
  const data = value.data;
  if (!counter(data.sequence) || !counter(data.floor) || data.floor > data.sequence || !object(data.partitions)
    || !Object.entries(data.partitions).every(([id, ref]) => safeId(id) && object(ref) && digest(ref.hash) && text(ref.owner) && decimal(ref.revision) && counter(ref.acl))
    || !Array.isArray(data.shares) || !data.shares.every(validShare) || !Array.isArray(data.receipts)
    || !data.receipts.every(validReceipt) || !Array.isArray(data.changes)) return false;
  let previous = data.floor;
  return data.changes.every(change => {
    if (!validChange(change)) return false;
    const sequence = Number(change.sequence);
    if (!counter(sequence) || sequence <= previous || sequence > Number(data.sequence)) return false;
    previous = sequence; return true;
  });
}
const empty = (): HistoryState => ({ version: 1, sequence: 0, floor: 0, changes: [], shares: [], receipts: [], conversations: {}, partitions: {}, unavailable: [] });
type Cutover = { identity: string; phase: "pending" | "ready"; source: string };
type OpenHistory = { database: HistoryDatabase; handle: DatabaseSync; identity: string; legacy: boolean; inode: string; markerStamp: string };
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export class HistoryStorage {
  readonly root: string;
  readonly snapshotRoot: string;
  private pending: Promise<unknown> = Promise.resolve();
  private opening?: Promise<OpenHistory>;
  private active?: OpenHistory;
  private sealed = false;
  private users = 0;
  private closed = false;
  constructor(dataDir: string, cacheRoot?: string | null) {
    this.root = path.join(dataDir, "conversation-history-v2");
    this.snapshotRoot = cacheRoot ? path.join(cacheRoot, "history-query-pages") : this.root;
  }
  private get marker(): string { return path.join(this.root, "sqlite-authority"); }
  private get filename(): string { return path.join(this.root, "history.sqlite"); }
  private get oldManifest(): string { return path.join(this.root, "manifest.json"); }
  private partitionFile(ref: Pick<Partition, "hash">): string { return path.join(this.root, "partitions", ref.hash + ".json"); }
  private async manifest(): Promise<Manifest> {
    const raw = await readFile(this.oldManifest);
    if (raw.length > MAX_FILE_BYTES) return recovery();
    const value: unknown = JSON.parse(raw.toString("utf8"));
    return validManifest(value) ? value : recovery();
  }
  private async partition(key: string, ref: Partition): Promise<SourceConversation | undefined> {
    try {
      const raw = await readFile(this.partitionFile(ref));
      if (raw.length > MAX_FILE_BYTES || hash(raw) !== ref.hash) return;
      const value: unknown = JSON.parse(raw.toString("utf8"));
      if (object(value) && value.version === 1 && validSource(value.conversation, key)
        && value.conversation.metadata.ownerUserId === ref.owner && value.conversation.metadata.revision === ref.revision
        && value.conversation.acl === ref.acl) return value.conversation;
    } catch { /* Leave the exact committed reference quarantined for repair. */ }
  }
  private async readMarker(): Promise<Cutover | undefined> {
    let raw: string;
    try { raw = await readFile(this.marker, "utf8"); }
    catch (error) { if (absent(error)) return; throw error; }
    const match = /^(pending|ready) ([a-f0-9-]{36}) (empty|[a-f0-9]{64})\n$/.exec(raw);
    if (!match) return recovery();
    return { phase: match[1] as Cutover["phase"], identity: uuid(match[2]), source: match[3]! };
  }
  private async claim(): Promise<Cutover> {
    const existing = await this.readMarker();
    if (existing) return existing;
    const files = await readdir(this.root);
    if (files.includes("sqlite-authority")) return (await this.readMarker()) ?? recovery();
    // A missing marker beside an existing database is damaged authority. Never consult an older grant set.
    if (files.some(file => file.startsWith("history.sqlite"))) return recovery();
    const source = files.includes("manifest.json") ? (await this.manifest()).checksum : !files.length ? "empty" : recovery();
    const claim: Cutover = { identity: randomUUID(), phase: "pending", source };
    try { await durableCreateFile(this.marker, `pending ${claim.identity} ${claim.source}\n`); return claim; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return (await this.readMarker()) ?? recovery();
    }
  }
  private async legacy(claim: Cutover): Promise<HistoryState> {
    if (claim.source === "empty") return empty();
    const { checksum, data } = await this.manifest();
    if (checksum !== claim.source) return recovery();
    const state: HistoryState = { version: 1, ...data, conversations: Object.create(null), unavailable: [] };
    for (const [key, ref] of Object.entries(data.partitions)) {
      const value = await this.partition(key, ref);
      if (value) state.conversations[key] = value;
      else state.unavailable!.push(key);
    }
    return state;
  }
  private async publish(db: DatabaseSync, claim: Cutover): Promise<void> {
    if (!HistoryDatabase.identity(db)) {
      const state = await this.legacy(claim).catch(error => {
        if (HistoryDatabase.identity(db) === claim.identity) return undefined;
        throw error;
      });
      db.exec("BEGIN IMMEDIATE");
      try {
        if (!HistoryDatabase.identity(db)) HistoryDatabase.initialize(db, state ?? recovery(), claim.identity);
        try { db.exec("COMMIT"); } catch (error) { throw new DurableWriteError(this.filename, error); }
      } catch (error) {
        try { if (db.isTransaction) db.exec("ROLLBACK"); }
        catch (rollback) { throw new DurableWriteError(this.filename, rollback); }
        throw error;
      }
    }
    if (HistoryDatabase.identity(db) !== claim.identity) return recovery();
    // An interrupted install is repeatable only for this exact input and SQL identity.
    // The marker is durable before any later mutations can be accepted.
    await syncDirectory(this.root);
    await durableWriteFile(this.marker, `ready ${claim.identity} ${claim.source}\n`);
  }
  private async cleanupLegacy(claim: Cutover, database: HistoryDatabase): Promise<void> {
    if (claim.source === "empty") return;
    let legacy: Manifest | undefined;
    try { legacy = await this.manifest(); }
    catch (error) { if (!absent(error)) { console.warn("[history] Legacy cleanup requires recovery."); return; } }
    if (legacy && legacy.checksum !== claim.source) return;
    try {
      const { keep, damaged } = database.legacyCleanup(legacy?.data.partitions);
      const retained = new Set(keep.map(hash => hash + ".json"));
      const directory = path.join(this.root, "partitions");
      const generations = await readdir(directory).catch(error => { if (!absent(error)) throw error; return []; });
      for (const name of generations) if (/^[a-f0-9]{64}\.json$/.test(name) && !retained.has(name))
        await rm(path.join(directory, name), { force: true });
      if (generations.length) await syncDirectory(directory);
      // Keep the original authority map with the last repairable copy if imported SQL content was damaged.
      if (legacy && !damaged) {
        await rm(this.oldManifest, { force: true });
        await syncDirectory(this.root);
      }
    } catch { console.warn("[history] Legacy file cleanup will be retried on reopen."); }
  }
  private async open(): Promise<OpenHistory> {
    await durableMkdir(this.root);
    const claim = await this.claim();
    if (claim.phase === "pending") {
      // Preserve the private mode used for v2 payloads when SQLite creates its journal alongside this database.
      try { await (await open(this.filename, "wx", 0o600)).close(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const before = await stat(this.filename, { bigint: true }); // Opening a ready store may never create it.
    const handle = new DatabaseSync(this.filename);
    try {
      handle.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON");
      if (claim.phase === "pending") await this.publish(handle, claim);
      const database = new HistoryDatabase(handle, claim.identity);
      if (HistoryDatabase.identity(handle) !== claim.identity) return recovery();
      await this.cleanupLegacy(claim, database);
      const [databaseFile, marker] = await Promise.all([stat(this.filename, { bigint: true }), stat(this.marker, { bigint: true })]);
      const current = await this.readMarker();
      if (current?.phase !== "ready" || current.identity !== claim.identity || databaseFile.dev !== before.dev || databaseFile.ino !== before.ino) return recovery();
      return this.active = { handle, database, identity: claim.identity, legacy: claim.source !== "empty", inode: `${databaseFile.dev}:${databaseFile.ino}`,
        markerStamp: `${marker.dev}:${marker.ino}:${marker.size}:${marker.mtimeNs}` };
    } catch (error) { handle.close(); throw error; }
  }
  private async connection(): Promise<HistoryDatabase> {
    if (this.sealed) return recovery();
    try {
      if (!this.active) {
        this.opening ??= this.open().finally(() => { this.opening = undefined; });
        return (await this.opening).database;
      }
      const active = this.active;
      const [file, marker] = await Promise.all([stat(this.filename, { bigint: true }), stat(this.marker, { bigint: true })]);
      if (active.inode !== `${file.dev}:${file.ino}`) return recovery();
      const stamp = `${marker.dev}:${marker.ino}:${marker.size}:${marker.mtimeNs}`;
      if (stamp !== active.markerStamp) {
        const claim = await this.readMarker();
        if (claim?.phase !== "ready" || claim.identity !== active.identity) return recovery();
        active.markerStamp = stamp;
      }
      return active.database;
    } catch (error) {
      if (isUncertainWrite(error)) this.sealed = true;
      return recovery();
    }
  }
  private async use<T>(action: (database: HistoryDatabase) => T | Promise<T>): Promise<T> {
    if (this.closed || this.sealed) return recovery();
    this.users++;
    try { return await action(await this.connection()); }
    catch (error) {
      if (isUncertainWrite(error)) this.sealed = true;
      if (error instanceof ProviderError) throw error;
      return recovery();
    } finally {
      if (--this.users === 0 && this.closed) this.release();
    }
  }
  read(key?: string, pruneBefore?: number): Promise<HistoryState> {
    return this.use(async database => {
      const state = database.read(key, pruneBefore);
      for (const id of [...state.unavailable ?? []]) {
        const ref = state.partitions?.[id];
        if (!ref || !this.active!.handle.prepare("SELECT 1 FROM history_conversations WHERE id=? AND hash=? AND payload_hash IS NULL").get(id, ref.hash)) continue;
        const restored = await this.partition(id, ref);
        if (!restored) continue;
        state.conversations[id] = restored;
        state.unavailable = state.unavailable!.filter(other => other !== id);
        // Reconfirm the backing file and let the database compare the original generation before restoring.
        const current = await this.connection();
        current.write(state, { conversations: new Map([[id, "all"]]) });
        await this.removeUnreferenced(this.active!.handle, ref);
      }
      return state;
    });
  }
  write(state: HistoryState, dirty?: HistoryDirty): Promise<void> {
    return this.use(async database => {
      const active = this.active!;
      let obsolete: Pick<Partition, "hash">[] = [];
      if (active.legacy) {
        // Unreadable v2 payloads are kept for manual repair until their conversation is deliberately removed.
        const removed = dirty ? [...dirty.conversations.keys()].filter(id => !state.conversations[id] && !state.unavailable?.includes(id)) : undefined;
        if (!removed || removed.length) {
          const rows = active.handle.prepare("SELECT id,hash FROM history_conversations WHERE payload_hash IS NULL").all();
          const files = rows.filter(row => (!removed || removed.includes(String(row.id)))
            && (state.storageScope === undefined || state.storageScope === row.id)
            && !state.conversations[String(row.id)] && !state.unavailable?.includes(String(row.id)));
          obsolete = files.map(row => ({ hash: String(row.hash) }));
        }
      }
      database.write(state, dirty);
      for (const ref of obsolete) await this.removeUnreferenced(active.handle, ref);
    });
  }
  private async removeUnreferenced(db: DatabaseSync, ref: Pick<Partition, "hash">): Promise<void> {
    if (db.prepare("SELECT 1 FROM history_conversations WHERE hash=? AND payload_hash IS NULL LIMIT 1").get(ref.hash)) return;
    await rm(this.partitionFile(ref), { force: true }).catch(() => {
      console.warn("[history] Legacy file cleanup will be retried on reopen.");
    });
  }
  private release(): void {
    this.active?.handle.close();
    this.active = undefined;
  }
  close(): void {
    this.closed = true;
    if (!this.users) this.release();
  }
  async writeFile(name: string, value: unknown): Promise<void> {
    if (!/^snapshot-[a-f0-9]{32}\.json$/.test(name)) throw new Error("Invalid history snapshot filename");
    await durableMkdir(this.snapshotRoot);
    await durableWriteFile(path.join(this.snapshotRoot, name), JSON.stringify({ version: 1, checksum: hash(JSON.stringify(value)), data: value }));
  }
  async locked<T>(action: () => Promise<T>): Promise<T> {
    const result = this.pending.catch(() => undefined).then(action); this.pending = result;
    return result;
  }
}
