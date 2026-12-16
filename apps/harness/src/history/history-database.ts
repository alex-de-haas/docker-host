import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { HistoryEntry } from "@hosty-sdk/app/history";
import { DurableWriteError } from "../persistence.js";
import { authoritySchema, readAuthority, verifyAuthority, writeAuthority } from "./history-authority.js";
import { fail, recovery, validSource, type HistoryState, type Partition, type SourceConversation } from "./storage.js";

export type HistoryDirty = {
  conversations: ReadonlyMap<string, ReadonlySet<string> | "all">;
  shares?: boolean;
  receipts?: boolean;
};
type LocalState = HistoryState & { storageGeneration?: number; storageIdentity?: string; storageScope?: string };
type Row = Record<string, SQLOutputValue>;
type Head = { generation: number; sequence: number; floor: number; count: number; pointerBytes: number; aggregate: string };
type EntryStamp = { hash: string; position: string; bytes: number };
type Saved = { source: SourceConversation; stamps: Map<string, EntryStamp>; weight: number };
const zero = "0".repeat(64), limit = 64 * 1024 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = (value: unknown) => hash(JSON.stringify(value));
const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const counter = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const safeId = (id: string) => /^[a-zA-Z0-9-]{1,256}$/.test(id);
const pointer = (row: Row): Partition => ({ owner: String(row.owner), revision: String(row.revision), acl: Number(row.acl), hash: String(row.hash) });
function validPointer(id: string, value: Partition): boolean {
  return safeId(id) && typeof value.owner === "string" && value.owner.length > 0 && value.owner.length <= 512
    && /^[0-9]{1,40}$/.test(value.revision) && counter(value.acl) && isHash(value.hash);
}
function xor(a: string, b: string): string {
  if (!isHash(a) || !isHash(b)) return recovery();
  const result = Buffer.from(a, "hex"), other = Buffer.from(b, "hex");
  for (let i = 0; i < result.length; i++) result[i] = result[i]! ^ other[i]!;
  return result.toString("hex");
}
const pointerBytes = (id: string, ref: Partition) => Buffer.byteLength(JSON.stringify(id)) + Buffer.byteLength(JSON.stringify(ref)) + 2;
const pointerHash = (id: string, ref: Partition, payload: string | null) =>
  digest([id, ref.owner, ref.revision, ref.acl, ref.hash, payload]);
const contentHash = (id: string, metadata: string, fingerprint: string, acl: number, sum: string, count: number, bytes: number) =>
  digest([id, hash(metadata), fingerprint, acl, sum, count, bytes]);
const entryHash = (conversation: string, id: string, position: string, body: string) =>
  createHash("sha256").update(JSON.stringify([conversation, id, position])).update(body).digest("hex");
const headHash = (identity: string, h: Head) => digest([identity, h.generation, h.sequence, h.floor, h.count, h.pointerBytes, h.aggregate]);
const refColumns = "id,owner,revision,acl,hash,payload_hash";
const schema = `
  CREATE TABLE history_meta (id INTEGER PRIMARY KEY CHECK(id=1),identity TEXT NOT NULL,generation INTEGER NOT NULL,
    sequence INTEGER NOT NULL,floor INTEGER NOT NULL,conversation_count INTEGER NOT NULL,pointer_bytes INTEGER NOT NULL,aggregate TEXT NOT NULL,checksum TEXT NOT NULL);
  CREATE TABLE history_conversations (id TEXT PRIMARY KEY,owner TEXT NOT NULL,revision TEXT NOT NULL,acl INTEGER NOT NULL,
    hash TEXT NOT NULL,payload_hash TEXT,metadata TEXT,fingerprint TEXT,entry_sum TEXT,entry_count INTEGER,entry_bytes INTEGER);
  CREATE TABLE history_entries (conversation TEXT NOT NULL,id TEXT NOT NULL,position TEXT NOT NULL,body TEXT NOT NULL,
    hash TEXT NOT NULL,PRIMARY KEY(conversation,id));
  CREATE INDEX history_entry_order ON history_entries(conversation,position);
`;

function transaction<T>(db: DatabaseSync, write: boolean, action: () => T): T {
  if (db.isTransaction) return action();
  db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = action();
    try { db.exec("COMMIT"); } catch (error) {
      if (write) throw new DurableWriteError("history.sqlite", error);
      throw error;
    }
    return result;
  } catch (error) {
    try { if (db.isTransaction) db.exec("ROLLBACK"); }
    catch (rollback) { throw new DurableWriteError("history.sqlite", rollback); }
    throw error;
  }
}

/** Row-wise conversation projection. Access pointers and shared authority are verified independently of transcript bodies. */
export class HistoryDatabase {
  private verified?: string;
  // Never expose the cached entries to callers. Reads of a warm conversation do not fetch historical bodies again.
  private readonly cache = new Map<string, Saved>();
  private cacheBytes = 0;
  private forget(id: string): void {
    this.cacheBytes -= this.cache.get(id)?.weight ?? 0;
    this.cache.delete(id);
  }
  private clearCache(): void { this.cache.clear(); this.cacheBytes = 0; }
  private remember(id: string, source: SourceConversation, stamps: Map<string, EntryStamp>, bytes: number, header: number): Saved {
    this.forget(id);
    // Allow room for UTF-16 strings, per-entry objects and lookup maps as well as payload text.
    const weight = 2 * (bytes + header) + stamps.size * 512 + 1024;
    const saved = { source, stamps, weight };
    const budget = 32 * 1024 * 1024;
    if (weight <= budget) {
      while (this.cache.size >= 8 || this.cacheBytes + weight > budget)
        this.forget(this.cache.keys().next().value!);
      this.cache.set(id, saved); this.cacheBytes += weight;
    }
    return saved;
  }
  constructor(private readonly db: DatabaseSync, private readonly expectedIdentity: string) {}

  static identity(db: DatabaseSync): string | undefined {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='history_meta'").get()) return;
    const value = db.prepare("SELECT identity FROM history_meta WHERE id=1").get()?.identity;
    if (typeof value !== "string" || !value) return recovery();
    new HistoryDatabase(db, value).head();
    return value;
  }

  static initialize(db: DatabaseSync, state: HistoryState, identity: string): void {
    transaction(db, true, () => {
      if (!identity || HistoryDatabase.identity(db) !== undefined) return recovery();
      db.exec(schema + authoritySchema);
      const initial: Head = { generation: 0, sequence: 0, floor: 0, count: 0, pointerBytes: 0, aggregate: zero };
      db.prepare("INSERT INTO history_meta VALUES(1,?,0,0,0,0,0,?,?)").run(identity, zero, headHash(identity, initial));
      new HistoryDatabase(db, identity).writeRows(state, initial, undefined, true);
    });
  }

  private head(): Head {
    const row = this.db.prepare("SELECT * FROM history_meta WHERE id=1").get();
    if (!row || row.identity !== this.expectedIdentity || !counter(row.generation) || !counter(row.sequence) ||
        !counter(row.floor) || row.floor > row.sequence || !counter(row.conversation_count) || !counter(row.pointer_bytes) || !isHash(row.aggregate)) return recovery();
    const h = { generation: row.generation, sequence: row.sequence, floor: row.floor, count: row.conversation_count, pointerBytes: row.pointer_bytes, aggregate: row.aggregate };
    if (headHash(this.expectedIdentity, h) !== row.checksum) return recovery();
    return h;
  }
  generation(): number { return this.head().generation; }

  legacyCleanup(partitions?: Readonly<Record<string, Partition>>): { keep: string[]; damaged: boolean } {
    return transaction(this.db, false, () => {
      this.verify(this.head());
      const keep = new Set(this.db.prepare("SELECT hash FROM history_conversations WHERE payload_hash IS NULL").all().map(row => String(row.hash)));
      let damaged = false;
      const matching = this.db.prepare(`SELECT * FROM history_conversations
        WHERE id=? AND hash=? AND owner=? AND revision=? AND acl=? AND payload_hash IS NOT NULL`);
      for (const [id, ref] of Object.entries(partitions ?? {})) {
        const row = matching.get(id, ref.hash, ref.owner, ref.revision, ref.acl);
        if (!row) continue;
        // Before removing a matching legacy payload, verify the rows in this SQLite snapshot.
        this.forget(id);
        if (!this.source(row)) { keep.add(ref.hash); damaged = true; }
      }
      return { keep: [...keep], damaged };
    });
  }

  private token(): string {
    return String(this.db.prepare("PRAGMA data_version").get()?.data_version) + ":" + String(this.db.prepare("SELECT total_changes() AS n").get()?.n);
  }
  private verify(head: Head): void {
    const token = this.token();
    if (this.verified === token) return;
    this.clearCache();
    let aggregate = zero, count = 0, bytes = 0;
    for (const row of this.db.prepare("SELECT " + refColumns + " FROM history_conversations").iterate()) {
      const id = String(row.id), ref = pointer(row);
      if (!validPointer(id, ref) || row.payload_hash !== null && !isHash(row.payload_hash)) return recovery();
      aggregate = xor(aggregate, pointerHash(id, ref, row.payload_hash));
      count++; bytes += pointerBytes(id, ref);
    }
    if (count !== head.count || bytes !== head.pointerBytes || aggregate !== head.aggregate) return recovery();
    verifyAuthority(this.db, head);
    this.verified = token;
  }

  private source(row: Row): Saved | undefined {
    const id = String(row.id), cached = this.cache.get(id);
    if (cached) { this.cache.delete(id); this.cache.set(id, cached); return cached; }
    if (typeof row.metadata !== "string" || typeof row.fingerprint !== "string") return;
    try {
      const source: SourceConversation = { metadata: JSON.parse(row.metadata), entries: [], fingerprint: row.fingerprint, acl: Number(row.acl) };
      if (!validSource(source, id) || source.metadata.ownerUserId !== row.owner || source.metadata.revision !== row.revision) return;
      const stamps = new Map<string, EntryStamp>();
      let sum = zero, bytes = 0;
      for (const entry of this.db.prepare("SELECT id,position,body,hash FROM history_entries WHERE conversation=? ORDER BY position").iterate(id)) {
        const key = String(entry.id), position = String(entry.position), body = String(entry.body), checksum = entryHash(id, key, position, body);
        if (checksum !== entry.hash) return;
        const value = JSON.parse(body);
        if (value?.ref?.id !== key) return;
        source.entries.push(value);
        const size = Buffer.byteLength(body);
        stamps.set(key, { hash: checksum, position, bytes: size });
        sum = xor(sum, checksum); bytes += size;
      }
      if (!validSource(source, id) || sum !== row.entry_sum || stamps.size !== row.entry_count || bytes !== row.entry_bytes ||
          contentHash(id, row.metadata, source.fingerprint, source.acl, sum, stamps.size, bytes) !== row.payload_hash) return;
      return this.remember(id, source, stamps, bytes, Buffer.byteLength(row.metadata));
    } catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }
  }

  read(scope?: string, pruneBefore?: number): HistoryState {
    // A caller-owned transaction could roll back after a mutable snapshot or its cache was published.
    if (this.db.isTransaction) return recovery();
    return transaction(this.db, false, () => {
      const head = this.head();
      this.verify(head);
      const state: LocalState = { version: 1, sequence: head.sequence, floor: head.floor, conversations: Object.create(null),
        partitions: Object.create(null), unavailable: [], storageIdentity: this.expectedIdentity, storageGeneration: head.generation,
        ...(scope === undefined ? {} : { storageScope: scope }), ...readAuthority(this.db, scope, pruneBefore) };
      const rows = scope === undefined ? this.db.prepare("SELECT * FROM history_conversations").iterate()
        : this.db.prepare("SELECT * FROM history_conversations WHERE id=?").iterate(scope);
      for (const row of rows) {
        const id = String(row.id);
        state.partitions![id] = pointer(row);
        const saved = this.source(row);
        if (saved) state.conversations[id] = structuredClone(saved.source);
        else state.unavailable!.push(id);
      }
      return state;
    });
  }

  write(state: LocalState, dirty?: HistoryDirty): void {
    if (this.db.isTransaction) return recovery();
    try {
      const updated = transaction(this.db, true, () => {
        const head = this.head();
        this.verify(head);
        if (state.storageIdentity !== this.expectedIdentity || state.storageGeneration !== head.generation)
          return fail("revision_conflict", "History changed since this projection was read.", 409);
        return this.writeRows(state, head, dirty);
      });
      state.storageGeneration = updated.generation;
      state.partitions = updated.partitions;
    } catch (error) {
      this.clearCache(); this.verified = undefined;
      throw error;
    }
  }

  private writeRows(state: LocalState, head: Head, dirty?: HistoryDirty, importing = false) {
    if (!counter(state.sequence) || !counter(state.floor) || state.floor > state.sequence || state.sequence < head.sequence || state.floor < head.floor)
      return recovery();
    const scope = state.storageScope, partitions = Object.assign(Object.create(null), state.partitions);
    const unavailable = new Set(state.unavailable);
    const ids = dirty ? dirty.conversations.keys() : scope !== undefined ? [scope] : new Set([
      ...Object.keys(state.conversations), ...Object.keys(partitions),
      ...this.db.prepare("SELECT id FROM history_conversations").all().map(row => String(row.id)),
    ]);
    for (const id of ids) {
      if (!safeId(id) || scope !== undefined && scope !== id) return recovery();
      const row = this.db.prepare("SELECT * FROM history_conversations WHERE id=?").get(id);
      const source = state.conversations[id];
      if (!source && unavailable.has(id) && partitions[id]) {
        if (row) {
          if (pointerHash(id, partitions[id], null) !== pointerHash(id, pointer(row), null)) return recovery();
          continue;
        }
        if (!importing || !validPointer(id, partitions[id])) return recovery();
        const ref = partitions[id] as Partition;
        this.db.prepare("INSERT INTO history_conversations(id,owner,revision,acl,hash) VALUES(?,?,?,?,?)").run(id, ref.owner, ref.revision, ref.acl, ref.hash);
        head.aggregate = xor(head.aggregate, pointerHash(id, ref, null)); head.count++; head.pointerBytes += pointerBytes(id, ref);
        continue;
      }
      if (!source && !row) { delete partitions[id]; continue; }
      if (row) {
        head.aggregate = xor(head.aggregate, pointerHash(id, pointer(row), row.payload_hash as string | null));
        head.count--; head.pointerBytes -= pointerBytes(id, pointer(row));
      }
      if (!source) {
        this.db.prepare("DELETE FROM history_entries WHERE conversation=?").run(id);
        this.db.prepare("DELETE FROM history_conversations WHERE id=?").run(id);
        delete partitions[id]; this.forget(id);
        continue;
      }
      const updated = this.writeSource(id, source, row, dirty?.conversations.get(id) ?? "all", importing ? partitions[id] : undefined);
      partitions[id] = updated.ref;
      head.aggregate = xor(head.aggregate, pointerHash(id, updated.ref, updated.payload));
      head.count++; head.pointerBytes += pointerBytes(id, updated.ref);
    }
    writeAuthority(this.db, state, head, dirty, scope);
    head.sequence = state.sequence; head.floor = state.floor; head.generation++;
    if (!counter(head.generation)) return recovery();
    // Preserve the aggregate byte allowance of the historical authority envelope without serializing its log.
    const envelope = { version: 2, checksum: zero, data: { sequence: head.sequence, floor: head.floor,
      partitions: {}, shares: [], receipts: [], changes: [] } };
    const arrays = this.db.prepare("SELECT SUM(bytes + MAX(0,count-1)) AS n FROM history_authority_seals").get();
    if (Buffer.byteLength(JSON.stringify(envelope)) + Math.max(0, head.pointerBytes - 1) + Number(arrays?.n ?? 0) > limit)
      return fail("budget_exceeded", "The history authority manifest exceeds its storage allowance.", 429);
    this.db.prepare("UPDATE history_meta SET generation=?,sequence=?,floor=?,conversation_count=?,pointer_bytes=?,aggregate=?,checksum=? WHERE id=1")
      .run(head.generation, head.sequence, head.floor, head.count, head.pointerBytes, head.aggregate, headHash(this.expectedIdentity, head));
    this.verified = this.token();
    return { generation: head.generation, partitions };
  }

  private writeSource(id: string, source: SourceConversation, row: Row | undefined, dirty: ReadonlySet<string> | "all", legacy?: Partition) {
    if (!validSource({ ...source, entries: [] }, id)) return recovery();
    const previous = row ? this.source(row) : undefined;
    if (row?.payload_hash && !previous) return recovery();
    const metadata = JSON.stringify(source.metadata), stamps = new Map(previous?.stamps);
    const previousEntries = new Map(previous?.source.entries.map(entry => [entry.ref.id, entry]));
    let sum = String(row?.entry_sum ?? zero), bytes = Number(row?.entry_bytes ?? 0);
    const put = this.db.prepare(`INSERT INTO history_entries(conversation,id,position,body,hash) VALUES(?,?,?,?,?)
      ON CONFLICT(conversation,id) DO UPDATE SET position=excluded.position,body=excluded.body,hash=excluded.hash`);
    const remove = this.db.prepare("DELETE FROM history_entries WHERE conversation=? AND id=?");
    const seen = new Set<string>(), entries: HistoryEntry[] = [];
    // Numeric source sequence is stable across middle insertions/deletions. Preserve arbitrary
    // order in legacy or explicitly reordered arrays by using the array positions in that case.
    let numeric = true, last = -1n;
    for (const entry of source.entries) {
      if (!/^[0-9]{1,40}$/.test(entry.sequence)) return recovery();
      const n = BigInt(entry.sequence);
      if (n <= last) numeric = false;
      last = n;
    }
    for (const entry of source.entries) {
      const key = entry.ref.id;
      if (seen.has(key)) return recovery();
      seen.add(key);
      const position = numeric ? "s" + entry.sequence.padStart(40, "0") : "i" + String(seen.size).padStart(16, "0");
      const old = stamps.get(key);
      if (old?.position === position && dirty !== "all" && !dirty.has(key)) {
        entries.push(previousEntries.get(key)!); continue;
      }
      if (!validSource({ ...source, entries: [entry] }, id)) return recovery();
      const body = JSON.stringify(entry), checksum = entryHash(id, key, position, body);
      if (checksum === old?.hash) { entries.push(previousEntries.get(key)!); continue; }
      if (old) { sum = xor(sum, old.hash); bytes -= old.bytes; }
      put.run(id, key, position, body, checksum);
      const size = Buffer.byteLength(body);
      sum = xor(sum, checksum); bytes += size;
      stamps.set(key, { hash: checksum, position, bytes: size });
      entries.push(structuredClone(entry));
    }
    for (const [key, old] of stamps) if (!seen.has(key)) {
      remove.run(id, key); stamps.delete(key); sum = xor(sum, old.hash); bytes -= old.bytes;
    }
    const header = Buffer.byteLength(JSON.stringify({ version: 1, conversation: { ...source, entries: [] } }));
    if (header + bytes + Math.max(0, entries.length - 1) > limit)
      return fail("budget_exceeded", "The conversation history partition exceeds its storage allowance.", 429);
    const payload = contentHash(id, metadata, source.fingerprint, source.acl, sum, entries.length, bytes);
    const ref = { owner: source.metadata.ownerUserId, revision: source.metadata.revision, acl: source.acl,
      hash: legacy?.hash ?? (row?.payload_hash === payload ? String(row.hash) : payload) };
    if (!validPointer(id, ref) || legacy && (legacy.owner !== ref.owner || legacy.revision !== ref.revision || legacy.acl !== ref.acl)) return recovery();
    if (row?.payload_hash !== payload) this.db.prepare(`
      INSERT INTO history_conversations(id,owner,revision,acl,hash,payload_hash,metadata,fingerprint,entry_sum,entry_count,entry_bytes)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,revision=excluded.revision,acl=excluded.acl,
        hash=excluded.hash,payload_hash=excluded.payload_hash,metadata=excluded.metadata,fingerprint=excluded.fingerprint,
        entry_sum=excluded.entry_sum,entry_count=excluded.entry_count,entry_bytes=excluded.entry_bytes`)
      .run(id, ref.owner, ref.revision, ref.acl, ref.hash, payload, metadata, source.fingerprint, sum, entries.length, bytes);
    this.remember(id, { metadata: structuredClone(source.metadata), fingerprint: source.fingerprint, acl: source.acl, entries }, stamps, bytes, Buffer.byteLength(metadata));
    return { ref, payload };
  }
}
