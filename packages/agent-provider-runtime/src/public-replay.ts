import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import type { AgentEvent, AgentRunSnapshot } from "@hosty-sdk/app/agent";
import { withDrainedAttemptScopes } from "./provider-cutover.js";
import { historyScope, type InstallationHistory } from "./history.js";
import type { RunRecord, SessionRecord } from "./store.js";

const next = (sequence: string) => (BigInt(sequence) + 1n).toString();
const order = "(length(sequence),sequence)";
const key = "(?,?)";
const bounds = (sequence: string): [number, string] => [sequence.length, sequence];
const admissionOf = (event: AgentEvent) => event.type === "run.updated"
  ? (event.data.snapshot as AgentRunSnapshot).admissionRef ?? null : null;
function directEvent(body: string, admission: string | null): AgentEvent {
  const event = JSON.parse(body) as AgentEvent;
  if (admission !== null) (event.data.snapshot as AgentRunSnapshot).admissionRef = admission;
  return event;
}
type Entry = { event: AgentEvent; bytes: number };
type Window = { durableLast: string; durableFirst: string; pending: Map<string, Entry> };

/** Direct run replay and installation delivery share their payload until either owner's retention expires. */
export class PublicReplay {
  private readonly windows = new WeakMap<RunRecord, Window>();
  constructor(private readonly history: InstallationHistory, private readonly budget: number) {}

  initialize(db: DatabaseSync, directory: string, existingLayout: boolean): void {
    const installed = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='public_replay'");
    if (installed.get()) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (installed.get()) { db.exec("COMMIT"); return; }
      const upgrade = () => {
        db.exec(`
          CREATE TABLE public_replay (
            run TEXT NOT NULL, generation TEXT NOT NULL, sequence TEXT NOT NULL, bytes INTEGER NOT NULL,
            scope TEXT, position INTEGER, admission TEXT, body TEXT,
            PRIMARY KEY(run,generation,sequence),
            CHECK ((body IS NULL AND scope IS NOT NULL AND position IS NOT NULL)
                OR (body IS NOT NULL AND scope IS NULL AND position IS NULL))
          );
          CREATE INDEX public_replay_order ON public_replay(run,generation,length(sequence),sequence);
          CREATE UNIQUE INDEX public_replay_fact ON public_replay(scope,position) WHERE position IS NOT NULL;
          CREATE TRIGGER IF NOT EXISTS preserve_public_replay BEFORE DELETE ON history_facts WHEN OLD.kind='event'
          BEGIN
            UPDATE public_replay SET body=json_extract(OLD.body,'$.item.event'),scope=NULL,position=NULL
              WHERE scope=OLD.scope AND position=OLD.position;
          END;
        `);
        this.migrate(db);
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS reject_inline_replay_insert BEFORE INSERT ON execution_runs
          WHEN json_type(NEW.body,'$.events') IS NOT NULL
          BEGIN SELECT RAISE(ABORT,'An outdated provider cannot write inline replay.'); END;
          CREATE TRIGGER IF NOT EXISTS reject_inline_replay_update BEFORE UPDATE OF body ON execution_runs
          WHEN json_type(NEW.body,'$.events') IS NOT NULL
          BEGIN SELECT RAISE(ABORT,'An outdated provider cannot write inline replay.'); END;
        `);
        db.exec("COMMIT");
      };
      if (existingLayout) withDrainedAttemptScopes(db, directory, upgrade);
      else upgrade();
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  private migrate(db: DatabaseSync): void {
    const find = db.prepare("SELECT position,json_extract(body,'$.item.event') AS event FROM history_facts WHERE scope=? AND session=? AND run=? AND generation=? AND sequence=? AND kind='event'");
    const put = db.prepare("INSERT INTO public_replay(run,generation,sequence,bytes,scope,position,admission,body) VALUES(?,?,?,?,?,?,?,?)");
    const save = db.prepare("UPDATE execution_runs SET body=? WHERE id=?");
    // Ordered primary keys remain stable while the transaction replaces the legacy run bodies.
    for (const row of db.prepare("SELECT r.id,r.body,s.body AS session FROM execution_runs r JOIN execution_sessions s ON s.id=r.session ORDER BY r.id").iterate()) {
      const run = JSON.parse(String(row.body)) as RunRecord;
      const { events, ...compact } = run;
      if (!Array.isArray(events)) throw new Error("Unrecognized legacy public replay.");
      const session = JSON.parse(String(row.session)) as SessionRecord;
      const scope = historyScope(session.session.ref.provider, session.owner);
      compact.replayBytes = 0;
      for (const event of events) {
        const body = JSON.stringify(event), bytes = Buffer.byteLength(body);
        const fact = find.get(scope, session.id, event.runId, event.generation, event.sequence);
        // Old writers could update a mutable receipt in the run array after its delivery fact was committed.
        // Keep both historical views if a legacy pair genuinely differs.
        const admission = admissionOf(event);
        const shared = fact && typeof fact.event === "string" && isDeepStrictEqual(event, directEvent(fact.event, admission));
        put.run(String(row.id), event.generation, event.sequence, bytes, shared ? scope : null, shared ? fact.position! : null,
          admission, shared ? null : body);
        compact.replayBytes += bytes + 1;
      }
      save.run(JSON.stringify(compact), String(row.id));
    }
  }

  attach(state: Omit<RunRecord, "events">): RunRecord {
    const run = state as RunRecord;
    this.windows.set(run, { durableFirst: run.firstSequence, durableLast: run.snapshot.lastSequence, pending: new Map() });
    // The full array is an on-demand projection only. Neither serialization nor normal state loads traverse it.
    Object.defineProperty(run, "events", { enumerable: false, configurable: true,
      get: () => this.after(run, "0", Number.MAX_SAFE_INTEGER) });
    return run;
  }

  append(run: RunRecord, event: AgentEvent, bytes: number): void {
    const window = this.windows.get(run)!;
    window.pending.set(event.sequence, { event, bytes });
    run.replayBytes += bytes + 1;
    // The serialized array has an additional byte for its brackets after charging one separator per entry.
    if (run.replayBytes + 1 <= this.budget) return;
    const evict = (sequence: string, size: number) => {
      run.firstSequence = next(sequence);
      run.replayBytes -= size + 1;
    };
    if (BigInt(run.firstSequence) <= BigInt(window.durableLast)) this.history.database(db => {
      const rows = db.prepare(`SELECT sequence,bytes FROM public_replay WHERE run=? AND generation=?
        AND ${order}>=${key} AND ${order}<=${key} ORDER BY length(sequence),sequence`)
        .iterate(run.snapshot.ref.id, run.snapshot.generation, ...bounds(run.firstSequence), ...bounds(window.durableLast));
      for (const row of rows) {
        evict(String(row.sequence), Number(row.bytes));
        if (run.replayBytes + 1 <= this.budget) break;
      }
    });
    for (const [sequence, entry] of window.pending) {
      if (run.replayBytes + 1 <= this.budget) break;
      window.pending.delete(sequence);
      evict(sequence, entry.bytes);
    }
  }

  clear(run: RunRecord): void {
    this.windows.get(run)!.pending.clear();
    run.replayBytes = 0;
    run.firstSequence = next(run.snapshot.lastSequence);
  }

  after(run: RunRecord, sequence: string, limit: number): AgentEvent[] {
    const window = this.windows.get(run)!;
    const start = BigInt(sequence) + 1n, floor = BigInt(run.firstSequence);
    const first = (start > floor ? start : floor).toString();
    const events = BigInt(first) <= BigInt(window.durableLast) ? this.history.database(db => {
      const rows = db.prepare(`SELECT COALESCE(r.body,json_extract(f.body,'$.item.event')) AS event,r.admission
        FROM public_replay AS r LEFT JOIN history_facts AS f ON f.scope=r.scope AND f.position=r.position
        WHERE r.run=? AND r.generation=? AND (length(r.sequence),r.sequence)>=${key} AND (length(r.sequence),r.sequence)<=${key}
        ORDER BY length(r.sequence),r.sequence LIMIT ?`)
        .iterate(run.snapshot.ref.id, run.snapshot.generation, ...bounds(first), ...bounds(window.durableLast), limit);
      const result: AgentEvent[] = [];
      for (const row of rows) {
        if (typeof row.event !== "string") throw new Error("Retained public replay is missing its event.");
        result.push(directEvent(row.event, row.admission === null ? null : String(row.admission)));
      }
      return result;
    }) : [];
    for (const [id, entry] of window.pending) {
      if (events.length >= limit) break;
      if (BigInt(id) >= BigInt(first)) events.push(entry.event);
    }
    return events;
  }

  at(run: RunRecord, sequence: string): AgentEvent | undefined {
    if (BigInt(sequence) < BigInt(run.firstSequence)) return undefined;
    const event = this.after(run, (BigInt(sequence) - 1n).toString(), 1)[0];
    return event?.sequence === sequence ? event : undefined;
  }

  commit(db: DatabaseSync, scope: string, run: RunRecord): void {
    const window = this.windows.get(run)!;
    if (window.durableFirst !== run.firstSequence)
      db.prepare(`DELETE FROM public_replay WHERE run=? AND generation=? AND ${order}<${key}`)
        .run(run.snapshot.ref.id, run.snapshot.generation, ...bounds(run.firstSequence));
    if (!window.pending.size) return;
    const put = db.prepare(`INSERT INTO public_replay(run,generation,sequence,bytes,scope,position,admission)
      SELECT run,generation,sequence,?,scope,position,? FROM history_facts
      WHERE scope=? AND session=? AND run=? AND generation=? AND sequence=? AND kind='event'`);
    for (const { event, bytes } of window.pending.values()) {
      if (!put.run(bytes, admissionOf(event), scope, run.snapshot.sessionId, event.runId, event.generation, event.sequence).changes)
        throw new Error("Cannot publish public replay without its delivery fact.");
    }
  }

  committed(run: RunRecord): void {
    const window = this.windows.get(run)!;
    window.durableFirst = run.firstSequence;
    window.durableLast = run.snapshot.lastSequence;
    window.pending.clear();
  }
}
