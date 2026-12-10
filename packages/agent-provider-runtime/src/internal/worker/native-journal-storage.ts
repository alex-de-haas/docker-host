import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { REPLAY_MS, WorkerApiError, terminal, type WorkerEvent, type WorkerReceipt } from "./contracts.js";
import { sanitizeWorkerCommandFrame, sanitizeWorkerCommandReceipt } from "./command-events.js";
import { projectedEvidence } from "./projected-evidence.js";

export type NativeHead = {
  version: 1;
  hash: string;
  receipt: WorkerReceipt;
  controls: Record<string, { hash: string; applied: boolean }>;
  bytes: number;
  replayExpired?: boolean;
  resultBytes?: number;
};
export type StoredRun = NativeHead & { events: WorkerEvent[] };
export const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function legacyRun(text: string, id: string): StoredRun {
  const run = JSON.parse(text) as StoredRun;
  if (run.version !== 1 || run.receipt.runId !== id || !Array.isArray(run.events) || !run.controls)
    throw new Error("Invalid retained Worker attempt.");
  run.events = run.events.flatMap(frame => {
    const sanitized = sanitizeWorkerCommandFrame(frame);
    return sanitized ? [sanitized] : [];
  });
  run.receipt = sanitizeWorkerCommandReceipt(run.receipt);
  if ("usage" in run.receipt) delete run.receipt.usage;
  run.bytes = run.events.reduce((sum, frame) => sum + Buffer.byteLength(JSON.stringify(frame)), 0);
  return run;
}

export function transaction<T>(db: DatabaseSync, action: () => T, readOnly = false): T {
  db.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
  try { const result = action(); db.exec("COMMIT"); return result; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}

const tableExists = (db: DatabaseSync, table: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);

export function installNativeSchema(db: DatabaseSync): void {
  const hasTrigger = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
  if (!hasTrigger("native_attempts_reject_old_writers") || (tableExists(db, "discarded_deliveries") && !hasTrigger("native_frames_discard_fence"))) {
    transaction(db, () => {
      db.exec(`CREATE TABLE IF NOT EXISTS native_attempts (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS native_observations (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS native_frames (
          id TEXT NOT NULL, sequence INTEGER NOT NULL, payload TEXT NOT NULL,
          event_hash TEXT, projected INTEGER NOT NULL, PRIMARY KEY(id,sequence)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS native_recovery_events ON native_frames(id,event_hash) WHERE event_hash IS NOT NULL`);
      if (!db.prepare("PRAGMA table_info(native_attempts)").all().some(column => column.name === "storage_revision")) {
        db.exec(`ALTER TABLE native_attempts ADD COLUMN storage_revision INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE native_attempts ADD COLUMN retained_bytes INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE native_attempts ADD COLUMN projected_through INTEGER NOT NULL DEFAULT 0;
          CREATE INDEX native_inline_attempts ON native_attempts(id) WHERE storage_revision=0`);
      }
      // Older supervisors use an UPSERT of the complete transcript. Fail closed if one outlives the upgrade gate.
      db.exec(`CREATE TRIGGER IF NOT EXISTS native_attempts_reject_old_writers BEFORE INSERT ON native_attempts
        WHEN NEW.storage_revision=0 BEGIN SELECT RAISE(ABORT, 'Worker journal schema requires an upgraded writer'); END`);
      if (tableExists(db, "discarded_deliveries")) {
        for (const table of ["native_attempts", "native_observations", "native_frames"])
          db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_discard_fence BEFORE INSERT ON ${table}
            WHEN EXISTS(SELECT 1 FROM discarded_deliveries WHERE run=NEW.id)
            BEGIN SELECT RAISE(ABORT, 'The original attempt was discarded'); END`);
      }
    });
  }
  // Each legacy attempt is converted atomically. A corrupt run keeps its identity and cannot prevent unrelated runs opening.
  for (const row of db.prepare("SELECT id FROM native_attempts WHERE storage_revision=0").all()) {
    const id = String(row.id);
    try {
      transaction(db, () => {
        const old = db.prepare("SELECT payload FROM native_attempts WHERE id=? AND storage_revision=0").get(id);
        if (old) migrateRun(db, legacyRun(String(old.payload), id));
      });
    } catch (error) {
      // Only malformed retained data is quarantined. SQLite failures must reach the caller.
      if ((error as NodeJS.ErrnoException).code) throw error;
      console.warn("[worker] Retained execution requires storage recovery.", { runId: id });
    }
  }
}

function insertFrame(db: DatabaseSync, original: WorkerEvent, projected?: WorkerEvent): number {
  const { event } = original;
  // Recovering a child can replay its root-side spawn tool and incomplete-observation notice.
  const replayable = (event.source && event.source.agentId !== "root") || event.type === "tool_use"
    || event.type === "tool_result" || (event.type === "notice" && event.incomplete?.includes("tools"));
  const payload = JSON.stringify(projected ?? original);
  db.prepare("INSERT INTO native_frames(id,sequence,payload,event_hash,projected) VALUES(?,?,?,?,?)")
    .run(original.runId, original.sequence, payload, replayable ? digest(event) : null, projected ? 1 : 0);
  return Buffer.byteLength(payload);
}

function headPayload(run: NativeHead): string {
  return JSON.stringify({ version: run.version, hash: run.hash, receipt: run.receipt, controls: run.controls,
    ...(run.resultBytes === undefined ? {} : { resultBytes: run.resultBytes }),
    ...(run.replayExpired ? { replayExpired: true } : {}) });
}

function migrateRun(db: DatabaseSync, run: StoredRun): void {
  const { receipt } = run, id = receipt.runId;
  const owner = tableExists(db, "execution_runs") ? db.prepare(`SELECT json_extract(body,'$.nativeSequence') AS through,
      json_extract(body,'$.nativeRevision') AS revision, json_extract(body,'$.snapshot.result') AS result,
      json_extract(body,'$.snapshot.result.text') AS text, json_extract(body,'$.snapshot.latestContext') AS context FROM execution_runs
      WHERE id=? AND json_extract(body,'$.nativeGeneration')=?`).get(id, receipt.generation) : undefined;
  const expired = run.replayExpired || (terminal(receipt.state) && receipt.state !== "parked"
    && Date.now() - Date.parse(receipt.updatedAt) > REPLAY_MS);
  if (expired) run.replayExpired = true;
  const through = owner && Number.isSafeInteger(owner.through) ? Number(owner.through) : 0;
  if (receipt.snapshot) {
    run.resultBytes = Buffer.byteLength(receipt.snapshot.text ?? "");
    // A terminal receipt whose public handoff never committed may contain the only final answer.
    const retainedSnapshot = terminal(receipt.state) && (!owner || Number(owner.revision) < receipt.revision
      || (receipt.snapshot.text && owner.text !== receipt.snapshot.text)
      || (receipt.snapshot.result && !owner.result) || (receipt.snapshot.contextUsage && !owner.context));
    if (!retainedSnapshot) {
      const { nativeSessionId } = receipt.snapshot;
      receipt.snapshot = nativeSessionId ? { nativeSessionId } : undefined;
    }
  }
  let previousSequence = 0, bytes = 0;
  for (const frame of run.events) {
    if (frame.runId !== id || frame.generation !== receipt.generation || !Number.isSafeInteger(frame.sequence)
      || frame.sequence <= previousSequence || frame.sequence > receipt.revision) throw new Error("Invalid retained Worker frame.");
    previousSequence = frame.sequence;
    if (frame.sequence > through) bytes += insertFrame(db, frame);
    else if (!expired) {
      const evidence = projectedEvidence(frame);
      if (evidence) bytes += insertFrame(db, frame, evidence);
    }
  }
  db.prepare(`UPDATE native_attempts SET payload=?,storage_revision=1,retained_bytes=?,projected_through=? WHERE id=?`)
    .run(headPayload(run), bytes, through, id);
}

// Keep storage revisions outside the serialized receipt: two-phase controls also change the head without advancing its public revision.
const revisions = new WeakMap<NativeHead, number>();

export function readHead(db: DatabaseSync, id: string): NativeHead | undefined {
  const row = db.prepare("SELECT payload,storage_revision,retained_bytes FROM native_attempts WHERE id=?").get(id);
  if (!row) return;
  if (!Number(row.storage_revision)) throw new Error("Unconverted Worker attempt requires recovery.");
  const head = JSON.parse(String(row.payload)) as NativeHead;
  if (head.version !== 1 || head.receipt.runId !== id || !head.controls) throw new Error("Invalid retained Worker attempt.");
  head.bytes = Number(row.retained_bytes);
  revisions.set(head, Number(row.storage_revision));
  return head;
}

export function writeHead(db: DatabaseSync, head: NativeHead, frame?: WorkerEvent): void {
  const id = head.receipt.runId, previous = revisions.get(head);
  if (previous === undefined) {
    db.prepare("INSERT INTO native_attempts(id,payload,storage_revision,retained_bytes) VALUES(?,?,1,?)")
      .run(id, headPayload(head), head.bytes);
  } else {
    const delta = frame ? insertFrame(db, frame) : 0;
    const updated = db.prepare(`UPDATE native_attempts SET payload=?,storage_revision=storage_revision+1,
      retained_bytes=retained_bytes+? WHERE id=? AND storage_revision=?`)
      .run(headPayload(head), delta, id, previous);
    if (!updated.changes) throw new WorkerApiError(409, "run_storage_changed", "Reload the retained attempt before writing.");
  }
  if (head.replayExpired) {
    // Uncommitted native output can be a run's only surviving copy after an extended outage.
    // Expire only correlation evidence whose public delivery already committed.
    const freed = db.prepare("SELECT coalesce(sum(length(CAST(payload AS BLOB))),0) AS bytes FROM native_frames WHERE id=? AND projected=1").get(id);
    if (Number(freed?.bytes)) {
      db.prepare("DELETE FROM native_frames WHERE id=? AND projected=1").run(id);
      db.prepare("UPDATE native_attempts SET retained_bytes=retained_bytes-? WHERE id=?").run(Number(freed!.bytes), id);
    }
  }
  revisions.set(head, (previous ?? 0) + 1);
}

export function readFrames(db: DatabaseSync, id: string, after?: number): WorkerEvent[] {
  if (after !== undefined) {
    const row = db.prepare("SELECT projected_through FROM native_attempts WHERE id=?").get(id);
    if (Number(row?.projected_through) > after)
      throw new WorkerApiError(409, "cursor_stale", "Reload the committed public cursor before projecting native frames.");
  }
  const sql = after === undefined
    ? "SELECT payload FROM native_frames WHERE id=? ORDER BY sequence"
    : "SELECT payload FROM native_frames WHERE id=? AND sequence>? AND projected=0 ORDER BY sequence";
  return db.prepare(sql).all(id, ...(after === undefined ? [] : [after])).map(row => JSON.parse(String(row.payload)) as WorkerEvent);
}

/** Run in the transaction that durably publishes the projected public events and cursor. */
export function compactProjected(db: DatabaseSync, id: string, through: number): void {
  const head = db.prepare(`SELECT projected_through, json_extract(payload,'$.replayExpired') AS expired
    FROM native_attempts WHERE id=? AND storage_revision>0`).get(id);
  if (!head || Number(head.projected_through) >= through) return;
  let freed = 0;
  const rows = db.prepare("SELECT sequence,payload FROM native_frames WHERE id=? AND sequence>? AND sequence<=? AND projected=0 ORDER BY sequence")
    .all(id, Number(head.projected_through), through);
  for (const row of rows) {
    const raw = String(row.payload);
    const evidence = head.expired ? undefined : projectedEvidence(JSON.parse(raw) as WorkerEvent);
    freed += Buffer.byteLength(raw);
    if (evidence) {
      const payload = JSON.stringify(evidence);
      freed -= Buffer.byteLength(payload);
      db.prepare("UPDATE native_frames SET payload=?,projected=1 WHERE id=? AND sequence=?").run(payload, id, row.sequence!);
    } else {
      db.prepare("DELETE FROM native_frames WHERE id=? AND sequence=?").run(id, row.sequence!);
    }
  }
  db.prepare("UPDATE native_attempts SET projected_through=?,retained_bytes=retained_bytes-? WHERE id=?").run(through, freed, id);
}
