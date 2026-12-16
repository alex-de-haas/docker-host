import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { HistoryShare } from "@hosty-sdk/app/history";
import { fail, validChange, validReceipt, validShare, type Change, type HistoryState, type ShareReceipt } from "./storage.js";

type Authority = Pick<HistoryState, "shares" | "receipts" | "changes">;
type Bounds = Pick<HistoryState, "sequence" | "floor">;
type Collection = keyof Authority;
type Row = Record<string, SQLOutputValue>;
type Key = (string | number)[];
type Seal = { count: number; bytes: number; xor: bigint };
const names = ["changes", "shares", "receipts"] as const;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const empty = (): Seal => ({ count: 0, bytes: 0, xor: 0n });
const hex = (n: bigint) => n.toString(16).padStart(64, "0");
const checksum = (name: Collection, seal: Seal) => digest(JSON.stringify([name, seal.count, seal.bytes, hex(seal.xor)]));
const validCount = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const corrupt = (): never => fail("history_recovery_required", "Conversation history authority requires recovery.", 503);
const MAX_BYTES = 64 * 1024 * 1024;

export const authoritySchema = `
  CREATE TABLE history_changes(sequence INTEGER PRIMARY KEY,body TEXT NOT NULL,hash TEXT NOT NULL);
  CREATE TABLE history_shares(id TEXT PRIMARY KEY,body TEXT NOT NULL,hash TEXT NOT NULL,conversation TEXT NOT NULL,position INTEGER NOT NULL);
  CREATE INDEX history_shares_order ON history_shares(position);
  CREATE INDEX history_shares_scope ON history_shares(conversation,position);
  CREATE TABLE history_receipts(principal TEXT NOT NULL,user TEXT NOT NULL,request TEXT NOT NULL,body TEXT NOT NULL,hash TEXT NOT NULL,
    position INTEGER NOT NULL,PRIMARY KEY(principal,user,request));
  CREATE INDEX history_receipts_order ON history_receipts(position);
  CREATE TABLE history_authority_seals(collection TEXT PRIMARY KEY,count INTEGER NOT NULL,bytes INTEGER NOT NULL,xor TEXT NOT NULL,checksum TEXT NOT NULL);
  INSERT INTO history_authority_seals VALUES ${names.map(name => `('${name}',0,0,'${hex(0n)}','${checksum(name, empty())}')`).join(",")};
`;

function loadSeal(db: DatabaseSync, name: Collection): Seal {
  const row = db.prepare("SELECT * FROM history_authority_seals WHERE collection=?").get(name);
  if (!row || !validCount(row.count) || !validCount(row.bytes) || typeof row.xor !== "string" || !/^[0-9a-f]{64}$/.test(row.xor)) return corrupt();
  const seal = { count: row.count, bytes: row.bytes, xor: BigInt("0x" + row.xor) };
  return row.checksum === checksum(name, seal) ? seal : corrupt();
}
function updateSeal(seal: Seal, hash: string, bytes: number, sign: 1 | -1) {
  seal.count += sign;
  seal.bytes += sign * bytes;
  seal.xor ^= BigInt("0x" + hash);
}
function rowHash(name: Collection, key: Key, body: string): string {
  return createHash("sha256").update(JSON.stringify([name, ...key])).update("\0").update(body).digest("hex");
}

function readBody(body: string): unknown {
  try { return JSON.parse(body); } catch { return corrupt(); }
}
function change(dbRow: Row): Change {
  const body = String(dbRow.body), value = readBody(body);
  if (!validChange(value) || Number(value.sequence) !== dbRow.sequence || !validCount(dbRow.sequence)
    || dbRow.hash !== rowHash("changes", [dbRow.sequence], body)) return corrupt();
  return value;
}
function share(row: Row): HistoryShare {
  const body = String(row.body), value = readBody(body);
  if (!validShare(value) || row.id !== value.id || row.conversation !== value.ref.id || !validCount(row.position)
    || row.hash !== rowHash("shares", [value.id, value.ref.id, row.position], body)) return corrupt();
  return value;
}
function receipt(row: Row): ShareReceipt {
  const body = String(row.body), value = readBody(body);
  if (!validReceipt(value) || row.principal !== value.principal || row.user !== value.user || row.request !== value.requestId || !validCount(row.position)
    || row.hash !== rowHash("receipts", [value.principal, value.user, value.requestId, row.position], body)) return corrupt();
  return value;
}

/** Run after opening or observing an external SQLite generation. Individual reads also check each returned row. */
export function verifyAuthority(db: DatabaseSync, bounds?: Bounds): void {
  if (db.prepare("SELECT COUNT(*) AS n FROM history_authority_seals").get()?.n !== names.length) return corrupt();
  let total = 0;
  for (const name of names) {
    const expected = loadSeal(db, name), actual = empty();
    let last = name === "changes" ? bounds?.floor ?? 0 : -1;
    const order = name === "changes" ? "sequence" : "position";
    for (const row of db.prepare(`SELECT * FROM history_${name} ORDER BY ${order}`).iterate()) {
      if (name === "changes") change(row);
      else if (name === "shares") share(row);
      else receipt(row);
      const position = Number(row[order]);
      if (position <= last || name === "changes" && bounds && position > bounds.sequence) return corrupt();
      last = position;
      updateSeal(actual, String(row.hash), Buffer.byteLength(String(row.body)), 1);
    }
    if (expected.count !== actual.count || expected.bytes !== actual.bytes || expected.xor !== actual.xor) return corrupt();
    total += actual.bytes;
  }
  if (total > MAX_BYTES) return corrupt();
}

export function readAuthority(db: DatabaseSync, scope?: string, pruneBefore?: number): Authority {
  const changes: Change[] = [];
  if (scope === undefined || pruneBefore !== undefined) {
    for (const row of db.prepare("SELECT * FROM history_changes ORDER BY sequence").iterate()) {
      const value = change(row);
      if (scope !== undefined && !(Date.parse(value.at) < pruneBefore!)) break;
      changes.push(value);
    }
  }
  const shares = scope === undefined ? db.prepare("SELECT * FROM history_shares ORDER BY position").all()
    : db.prepare("SELECT * FROM history_shares WHERE conversation=? ORDER BY position").all(scope);
  const receipts = scope === undefined ? db.prepare("SELECT * FROM history_receipts ORDER BY position").all() : [];
  return { changes, shares: shares.map(share), receipts: receipts.map(receipt) };
}

function writeChanges(db: DatabaseSync, state: HistoryState, prior: Bounds, seal: Seal, incremental: boolean) {
  if (state.floor < prior.floor || state.sequence < prior.sequence || state.floor > state.sequence
    || !validCount(state.floor) || !validCount(state.sequence)) return corrupt();
  const remove = db.prepare("DELETE FROM history_changes WHERE sequence=?");
  const old = new Map<number, Row>();
  if (incremental) {
    if (state.floor > prior.floor) {
      for (const row of db.prepare("SELECT hash,length(CAST(body AS BLOB)) AS bytes FROM history_changes WHERE sequence<=?").iterate(state.floor))
        updateSeal(seal, String(row.hash), Number(row.bytes), -1);
      db.prepare("DELETE FROM history_changes WHERE sequence<=?").run(state.floor);
    }
  } else {
    for (const row of db.prepare("SELECT sequence,hash,length(CAST(body AS BLOB)) AS bytes FROM history_changes").iterate())
      old.set(Number(row.sequence), row);
  }
  const save = db.prepare("INSERT INTO history_changes(sequence,body,hash) VALUES(?,?,?) ON CONFLICT(sequence) DO UPDATE SET body=excluded.body,hash=excluded.hash");
  let previous = state.floor;
  let appendedThrough = Math.max(prior.sequence, state.floor);
  for (const item of state.changes) {
    const sequence = Number(item.sequence);
    if (!validChange(item) || !validCount(sequence) || sequence <= previous || sequence > state.sequence) return corrupt();
    previous = sequence;
    if (incremental) {
      if (sequence <= prior.sequence) continue;
      if (sequence !== appendedThrough + 1) return corrupt();
      appendedThrough = sequence;
    }
    const body = JSON.stringify(item), hash = rowHash("changes", [sequence], body), existing = old.get(sequence);
    old.delete(sequence);
    if (existing?.hash === hash) continue;
    if (existing) updateSeal(seal, String(existing.hash), Number(existing.bytes), -1);
    save.run(sequence, body, hash);
    updateSeal(seal, hash, Buffer.byteLength(body), 1);
  }
  if (incremental && appendedThrough !== state.sequence) return corrupt();
  for (const [sequence, row] of old) {
    remove.run(sequence);
    updateSeal(seal, String(row.hash), Number(row.bytes), -1);
  }
}

/** Full-array calls preserve the stored order. A scoped call can change only its shares. */
function writeGrants(db: DatabaseSync, name: "shares" | "receipts", items: HistoryShare[] | ShareReceipt[], seal: Seal, scope?: string) {
  const table = "history_" + name, keys = name === "shares" ? ["id"] : ["principal", "user", "request"];
  const fields = name === "shares" ? [...keys, "conversation", "position"] : [...keys, "position"];
  const scoped = name === "shares" && scope !== undefined;
  const rows = db.prepare(`SELECT ${fields.join(",")},hash,length(CAST(body AS BLOB)) AS bytes FROM ${table}${scoped ? " WHERE conversation=?" : ""} ORDER BY position`)
    .all(...(scoped ? [scope!] : []));
  const old = new Map(rows.map(row => [JSON.stringify(keys.map(k => row[k])), row]));
  const seen = new Set<string>();
  const save = db.prepare(`INSERT INTO ${table}(${fields.join(",")},body,hash) VALUES(${fields.map(() => "?").join(",")},?,?)
    ON CONFLICT(${keys.join(",")}) DO UPDATE SET ${fields.slice(keys.length).map(k => k + "=excluded." + k).join(",")},body=excluded.body,hash=excluded.hash`);
  let next = Number(db.prepare(`SELECT COALESCE(MAX(position),-1)+1 AS n FROM ${table}`).get()!.n);
  let previousPosition = -1;
  for (const item of items) {
    let identity: Key, conversation: string | undefined;
    if (name === "shares") {
      if (!validShare(item) || scoped && item.ref.id !== scope) return corrupt();
      identity = [item.id]; conversation = item.ref.id;
    } else {
      if (!validReceipt(item)) return corrupt();
      identity = [item.principal, item.user, item.requestId];
    }
    const key = JSON.stringify(identity), existing = old.get(key);
    if (seen.has(key)) return corrupt();
    seen.add(key); old.delete(key);
    // Deletions leave gaps. Append new or explicitly reordered items above the prior maximum.
    const retained = Number(existing?.position ?? -1);
    const position = retained > previousPosition ? retained : next++;
    if (!validCount(position)) return corrupt();
    previousPosition = position;
    const columns = conversation === undefined ? [...identity, position] : [...identity, conversation, position];
    const body = JSON.stringify(item), hash = rowHash(name, columns, body);
    if (existing?.hash === hash) continue;
    if (existing) updateSeal(seal, String(existing.hash), Number(existing.bytes), -1);
    // New shares in a scoped transaction must never replace a share owned by another conversation.
    if (scoped && !existing && db.prepare("SELECT 1 FROM history_shares WHERE id=?").get(identity[0]!)) return corrupt();
    save.run(...columns, body, hash);
    updateSeal(seal, hash, Buffer.byteLength(body), 1);
  }
  const remove = db.prepare(`DELETE FROM ${table} WHERE ${keys.map(k => k + "=?").join(" AND ")}`);
  for (const row of old.values()) {
    remove.run(...keys.map(k => String(row[k])));
    updateSeal(seal, String(row.hash), Number(row.bytes), -1);
  }
}

export function writeAuthority(db: DatabaseSync, state: HistoryState, previous: Bounds, dirty?: { shares?: boolean; receipts?: boolean }, scope?: string): void {
  const save = db.prepare("UPDATE history_authority_seals SET count=?,bytes=?,xor=?,checksum=? WHERE collection=?");
  let total = 0;
  for (const name of names) {
    const seal = loadSeal(db, name), before = checksum(name, seal);
    if (name === "changes") writeChanges(db, state, previous, seal, dirty !== undefined || scope !== undefined);
    else if (name === "shares" && (dirty === undefined || dirty.shares)) writeGrants(db, name, state.shares, seal, scope);
    else if (name === "receipts" && scope === undefined && (dirty === undefined || dirty.receipts)) writeGrants(db, name, state.receipts, seal);
    total += seal.bytes;
    const after = checksum(name, seal);
    if (after !== before) save.run(seal.count, seal.bytes, hex(seal.xor), after, name);
  }
  if (total > MAX_BYTES) fail("budget_exceeded", "The history authority data exceeds its storage allowance.", 429);
}
