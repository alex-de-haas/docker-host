import { closeSync, lstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { applyProviderHistoryContent } from "../agent-providers/history-content.js";
import { transcriptDecisionId } from "../agent-providers/decision-identity.js";
import type { StoredEvent } from "./store.js";
import type { HistoryReceipt } from "../agent-providers/history-coverage.js";
import { providerIdentityParts } from "../../shared/provider-reference.js";
import type { AgentAuthorizationRequest, AgentProviderRef } from "@hosty-sdk/app/agent";

export type DeliveryAck = { sessionId: string; epoch: string; through: number };
type Staged = { key: string; ordinal: number; provider: AgentProviderRef; fact: HistoryReceipt };

export const MAX_TRANSCRIPT_PAGE_SIZE = 200;
const TRANSCRIPT_PAGE_BYTES = 2 * 1024 * 1024;
export type TranscriptPage = { events: StoredEvent[]; before: number | null };
export type OpeningHistory = {
  approvalIds: ReadonlySet<string>;
  questionIds: ReadonlySet<string>;
  decisionWaitIds: ReadonlySet<string>;
  awaitingApproval: boolean;
  awaitingQuestion: boolean;
  includeContextUsage: boolean;
  includeContextChange: boolean;
};

export function boundedTranscriptPage(newestFirst: Iterable<StoredEvent>, limit: number): TranscriptPage {
  const events: StoredEvent[] = [];
  let bytes = 0, before: number | null = null;
  for (const event of newestFirst) {
    const size = Buffer.byteLength(JSON.stringify(event));
    if (events.length && (events.length >= limit || bytes + size > TRANSCRIPT_PAGE_BYTES)) {
      before = events.at(-1)!.seq;
      break;
    }
    events.push(event); bytes += size;
  }
  return { events: events.reverse(), before };
}

/** A recent window also carries the context and still-pending controls that precede it. */
export function openingTranscriptEvents(newestFirst: Iterable<StoredEvent>, recent: StoredEvent[], options: OpeningHistory): StoredEvent[] {
  const approvals = new Set(options.approvalIds), questions = new Set(options.questionIds), waits = new Set(options.decisionWaitIds);
  let awaitingApproval = options.awaitingApproval && !approvals.size;
  let awaitingQuestion = options.awaitingQuestion && !questions.size && !waits.size;
  let usage = options.includeContextUsage, context = options.includeContextChange;
  const decided = new Set<string>(), support: StoredEvent[] = [];
  const consider = (event: StoredEvent) => {
    if (event.type === "context_usage" && usage) {
      usage = false;
      return true;
    }
    if (event.type === "notice" && event.contextChanged === true) {
      awaitingApproval = awaitingQuestion = usage = false;
      approvals.clear(); questions.clear(); waits.clear();
      const needed = context;
      context = false;
      return needed;
    }
    if (event.type === "session_status" && event.status === "cancelled") {
      awaitingApproval = awaitingQuestion = false;
      approvals.clear(); questions.clear(); waits.clear();
    }
    if (event.type === "user_message") awaitingApproval = awaitingQuestion = false;
    if (event.type === "approval_decision" || event.type === "question_answered" || event.type === "question_cancelled")
      decided.add(transcriptDecisionId(event));
    if (event.type === "approval_request" || event.type === "question_request") {
      if (event.providerHistoryEarlier === true) return false;
      const key = transcriptDecisionId(event), approval = event.type === "approval_request";
      const pending = approval ? approvals.delete(key) : questions.delete(key);
      const waiting = !approval && typeof event.decisionWaitId === "string" && waits.delete(event.decisionWaitId);
      const fallback = approval ? awaitingApproval : awaitingQuestion && event.blocking !== false && event.delivery !== "message";
      if (!decided.has(key) && (pending || waiting || fallback)) {
        decided.add(key);
        if (approval) awaitingApproval = false; else awaitingQuestion = false;
        return true;
      }
    }
    return false;
  };
  for (let i = recent.length - 1; i >= 0; i--) consider(recent[i]!);
  if (!usage && !context && !awaitingApproval && !awaitingQuestion && !approvals.size && !questions.size && !waits.size) return recent;
  for (const event of newestFirst) {
    if (consider(event)) support.push(event);
    if (!usage && !context && !awaitingApproval && !awaitingQuestion && !approvals.size && !questions.size && !waits.size) break;
  }
  return [...support.reverse(), ...recent];
}


/** The conversation owns this file. Only the browser projection can be rebuilt from its pending inputs. */
export class ChatTranscript {
  constructor(private readonly file: string) {}

  private database<T>(action: (db: DatabaseSync) => T) {
    if (!lstatSync(this.file).isFile())
      throw Object.assign(new Error("The retained conversation database is not a regular file."), { code: "session_storage_corrupt" });
    const db = new DatabaseSync(this.file);
    try {
      db.exec("PRAGMA synchronous=FULL; PRAGMA secure_delete=ON");
      return action(db);
    } finally { db.close(); }
  }

  create() {
    closeSync(openSync(this.file, "wx", 0o600));
    this.database(db => db.exec(`
      CREATE TABLE authorizations (key TEXT PRIMARY KEY, reference TEXT NOT NULL, request TEXT NOT NULL);
      CREATE TABLE admissions (run TEXT PRIMARY KEY, reference TEXT NOT NULL);
      CREATE TABLE delivery_origins (run TEXT PRIMARY KEY, provider TEXT NOT NULL, session TEXT NOT NULL, reference TEXT NOT NULL);
      CREATE TABLE transcript (seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
      CREATE INDEX transcript_content ON transcript(json_extract(body,'$.target'),seq)
        WHERE json_extract(body,'$.type') IN ('provider_fragment','provider_history_order');
      CREATE INDEX transcript_suggestions ON transcript(seq)
        WHERE json_extract(body,'$.type') IN ('prompt_suggestion_created','prompt_suggestion_resolved');
      CREATE TABLE streams (id TEXT PRIMARY KEY, provider TEXT NOT NULL, session TEXT NOT NULL, epoch TEXT NOT NULL,
        received INTEGER NOT NULL DEFAULT 0, acknowledged INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE incoming (stream TEXT NOT NULL, ordinal INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(stream,ordinal));
      CREATE INDEX pending_acks ON streams(received,acknowledged) WHERE received>acknowledged;
    `));
  }

  authorize(request: AgentAuthorizationRequest, reference: string, provider: AgentProviderRef) {
    const key = JSON.stringify([request.method, request.path, request.bodyHash]);
    this.database(db => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const { operation, method, path, bodyHash, sessionId, runId } = request;
        db.prepare("INSERT INTO authorizations(key,reference,request) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET reference=excluded.reference")
          .run(key, reference, JSON.stringify({ operation, method, path, bodyHash, sessionId, runId }));
        if (request.operation === "runs.start" && request.runId && request.sessionId) {
          db.prepare("INSERT OR IGNORE INTO admissions(run,reference) VALUES (?,?)").run(request.runId, reference);
          db.prepare("INSERT OR IGNORE INTO delivery_origins(run,provider,session,reference) VALUES(?,?,?,?)")
            .run(request.runId, JSON.stringify(provider), request.sessionId, reference);
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    });
    return true;
  }

  authorization(request: AgentAuthorizationRequest) {
    const key = JSON.stringify([request.method, request.path, request.bodyHash]);
    return this.database(db => {
      const row = db.prepare("SELECT reference,request FROM authorizations WHERE key=?").get(key);
      return row && { reference: String(row.reference), request: JSON.parse(String(row.request)) as AgentAuthorizationRequest };
    });
  }

  admission(runId: string) {
    return this.database(db => db.prepare("SELECT reference FROM admissions WHERE run=?").get(runId)?.reference as string | undefined);
  }

  deliveryOrigins() {
    return this.database(db => db.prepare("SELECT run,provider,session,reference FROM delivery_origins ORDER BY rowid").all()
      .map(row => ({ runId: String(row.run), provider: JSON.parse(String(row.provider)) as AgentProviderRef,
        sessionId: String(row.session), admissionRef: String(row.reference) })));
  }

  highWater() {
    return this.database(db => Number(db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM transcript").get()!.seq));
  }

  append(event: StoredEvent) {
    this.database(db => db.prepare("INSERT INTO transcript(seq,body) VALUES (?,?)").run(event.seq, JSON.stringify(event)));
  }

  read(after: number) {
    return this.database(db => {
      const decode = (row: { body?: unknown }) => JSON.parse(String(row.body)) as StoredEvent;
      const events = db.prepare("SELECT body FROM transcript WHERE seq>? ORDER BY seq").all(after).map(decode);
      const targets = after > 0 ? events.filter(event => event.type === "assistant_text" || event.type === "tool_result")
        .map(event => event.providerEventId).filter(id => typeof id === "string") : [];
      if (!targets.length) return applyProviderHistoryContent(events);
      // A reconnect cursor can fall within an already stored answer. Read its earlier content by target.
      const prior = db.prepare(`SELECT body FROM transcript WHERE json_extract(body,'$.type') IN ('provider_fragment','provider_history_order')
        AND json_extract(body,'$.target') IN (SELECT value FROM json_each(?)) AND seq<=? ORDER BY seq`).all(JSON.stringify(targets), after).map(decode);
      return applyProviderHistoryContent([...prior, ...events]).slice(prior.length);
    });
  }

  readSuggestionEvents(): StoredEvent[] {
    return this.database(db => db.prepare(`SELECT body FROM transcript
      WHERE json_extract(body,'$.type') IN ('prompt_suggestion_created','prompt_suggestion_resolved') ORDER BY seq`).all()
      .map(row => JSON.parse(String(row.body)) as StoredEvent));
  }

  readPage(before: number | null, limit: number, opening?: OpeningHistory): TranscriptPage {
    return this.database(db => {
      function* decode(rows: Iterable<{ body?: unknown }>) {
        for (const row of rows) yield JSON.parse(String(row.body)) as StoredEvent;
      }
      const rows = before === null
        ? db.prepare("SELECT body FROM transcript ORDER BY seq DESC LIMIT ?").iterate(limit + 1)
        : db.prepare("SELECT body FROM transcript WHERE seq<? ORDER BY seq DESC LIMIT ?").iterate(before, limit + 1);
      const page = boundedTranscriptPage(decode(rows), limit);
      const targets = [...new Set(page.events.map(event => event.providerEventId).filter(id => typeof id === "string"))];
      if (targets.length) {
        const first = page.events[0]!.seq, last = page.events.at(-1)!.seq;
        const related = [...decode(db.prepare(`SELECT body FROM transcript
          WHERE json_extract(body,'$.type') IN ('provider_fragment','provider_history_order')
          AND json_extract(body,'$.target') IN (SELECT value FROM json_each(?))
          AND (seq<? OR seq>?) ORDER BY seq`).iterate(JSON.stringify(targets), first, last))];
        const together = [...page.events, ...related].sort((a, b) => a.seq - b.seq);
        const positions = new Map(together.filter(event => event.type === "provider_history_order")
          .map(event => [event.target, event.providerHistoryPosition]));
        const reconstructed = applyProviderHistoryContent(together).filter(event => event.seq >= first && event.seq <= last).map(event =>
          positions.has(event.providerEventId) ? { ...event, providerHistoryPosition: positions.get(event.providerEventId) } : event);
        const bounded = boundedTranscriptPage(reconstructed.reverse(), limit);
        page.events = bounded.events;
        page.before = bounded.before ?? page.before;
      }
      if (opening && page.before !== null) {
        const prior = db.prepare(`SELECT body FROM transcript WHERE seq<? AND (
          json_extract(body,'$.type') IN ('approval_request','approval_decision','question_request','question_answered','question_cancelled','context_usage','user_message')
          OR json_extract(body,'$.contextChanged')=1 OR json_extract(body,'$.status')='cancelled') ORDER BY seq DESC`).iterate(page.before);
        page.events = openingTranscriptEvents(decode(prior), page.events, opening);
      }
      return page;
    });
  }

  /** Commit the complete incoming transcript item and its contiguous delivery cursor together.
   * Acknowledgement can release the provider's copy even when local display projection is delayed. */
  receive(provider: AgentProviderRef, fact: HistoryReceipt) {
    const { sessionPosition: ordinal, epoch, sessionId } = fact;
    if (!ordinal || !epoch) throw new Error("Durable provider delivery requires an ordinal and epoch.");
    const key = JSON.stringify([providerIdentityParts(provider), sessionId, epoch]);
    return this.database(db => {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT OR IGNORE INTO streams(id,provider,session,epoch) VALUES (?,?,?,?)")
          .run(key, JSON.stringify(provider), sessionId, epoch);
        const current = Number(db.prepare("SELECT received FROM streams WHERE id=?").get(key)!.received);
        if (ordinal > current) db.prepare("INSERT OR IGNORE INTO incoming(stream,ordinal,body) VALUES (?,?,?)")
          .run(key, ordinal, JSON.stringify(fact));
        if (ordinal === current + 1) {
          // Sparse tail inputs remain owned until both the hole and projection have settled.
          let contiguous = current;
          for (const row of db.prepare("SELECT ordinal FROM incoming WHERE stream=? AND ordinal>? ORDER BY ordinal").iterate(key, current)) {
            if (Number(row.ordinal) !== contiguous + 1) break;
            contiguous++;
          }
          db.prepare("UPDATE streams SET received=? WHERE id=?").run(contiguous, key);
          db.prepare("DELETE FROM incoming WHERE stream=? AND ordinal<=? AND body=''").run(key, contiguous);
        }
        const staged = db.prepare("SELECT body FROM incoming WHERE stream=? AND ordinal=? AND body<>''").get(key, ordinal);
        db.exec("COMMIT");
        return staged ? { key, ordinal, provider, fact: JSON.parse(String(staged.body)) as HistoryReceipt } : undefined;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    });
  }

  pending(limit = 32): Staged[] {
    return this.database(db => db.prepare(`SELECT incoming.stream,ordinal,body,provider FROM incoming
      JOIN streams ON streams.id=incoming.stream WHERE body<>'' ORDER BY ordinal LIMIT ?`).all(limit)
      .map(row => ({ key: String(row.stream), ordinal: Number(row.ordinal), provider: JSON.parse(String(row.provider)), fact: JSON.parse(String(row.body)) })));
  }

  projected(item: Staged) {
    this.database(db => {
      // A zero-content marker above the contiguous frontier preserves sparse deduplication.
      db.prepare("UPDATE incoming SET body='' WHERE stream=? AND ordinal=?").run(item.key, item.ordinal);
      db.prepare("DELETE FROM incoming WHERE stream=? AND ordinal=? AND ordinal<=(SELECT received FROM streams WHERE id=?)")
        .run(item.key, item.ordinal, item.key);
    });
  }

  acknowledgements(provider: AgentProviderRef): DeliveryAck[] {
    return this.database(db => db.prepare("SELECT id,session,epoch,received FROM streams WHERE received>acknowledged").all()
      .filter(row => JSON.stringify(JSON.parse(String(row.id))[0]) === JSON.stringify(providerIdentityParts(provider)))
      .map(row => ({ sessionId: String(row.session), epoch: String(row.epoch), through: Number(row.received) })));
  }
  acknowledged(provider: AgentProviderRef, receipt: DeliveryAck) {
    const key = JSON.stringify([providerIdentityParts(provider), receipt.sessionId, receipt.epoch]);
    this.database(db => db.prepare("UPDATE streams SET acknowledged=MAX(acknowledged,?) WHERE id=? AND received>=?")
      .run(receipt.through, key, receipt.through));
  }
}
