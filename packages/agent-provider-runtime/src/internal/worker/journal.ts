import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { isAgentDisplayName } from "@hosty-sdk/app/agent";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { MAX_EVENT_BYTES, REPLAY_MS, WorkerApiError, safeIdentity, terminal, type WorkerEvent, type WorkerReceipt, type WorkerRecovery, type WorkerRunRequest } from "./contracts.js";
import { readHarnessEventSource, nativeEventIdentity } from "../harness/adapter.js";
import type { HarnessEvent } from "../harness/adapter.js";
import { sanitizeToolResult, shouldRetainToolOutput } from "../harness/tool-result.js";
import { MAX_TOKENIZE_BYTES, toolInput } from "../harness/tool-metrics.js";
import { installOutputSchema, stageOutput } from "../harness/output.js";
import { sanitizeCommandResult } from "../harness/command-result.js";
import { compactProjected, digest, installNativeSchema, legacyRun, readFrames, readHead, transaction, writeHead, type NativeHead, type StoredRun } from "./native-journal-storage.js";
export { digest } from "./native-journal-storage.js";
import { durableMkdir, durableWriteFile, isUncertainWrite, retrySharingViolation } from "../persistence.js";

function normalizedWorkerEvent(event: HarnessEvent): HarnessEvent | null {
  const source = readHarnessEventSource(event.source);
  if (event.type === "command_result" || event.type === "tool_result") {
    const normalized = event.type === "tool_result" ? sanitizeToolResult(event) : sanitizeCommandResult(event);
    if (!normalized) return null;
    event = { ...normalized, ...(source ? { source } : {}) };
  }
  if (event.type === "agent_status") {
    event = { ...event };
    if (!isAgentDisplayName(event.displayName)) delete event.displayName;
    for (const field of ["prompt", "response"] as const) {
      const text = event[field];
      if (typeof text === "string" && Buffer.byteLength(text) > 64 * 1024) {
        event[field] = new TextDecoder().decode(Buffer.from(text).subarray(0, 64 * 1024), { stream: true });
        event[field === "prompt" ? "promptTruncated" : "responseTruncated"] = true;
      }
    }
  }
  // Match coordinator transcript privacy before any durable Worker copy is written.
  if ((event.type === "approval_request" || event.type === "tool_use")
    && ["hosty:development: environment_setup", "mcp__hosty-workspaces__environment_setup"].includes(event.toolName)
    && event.input && typeof event.input === "object" && !Array.isArray(event.input))
    event = { ...event, input: { ...event.input, password: "[redacted]" } };
  if (event.type === "tool_use") {
    // Keep huge patches out of native frames too. Measure after redaction, and
    // never accept adapter-supplied previews alongside a different argument.
    const { inputPreview: _preview, inputMetrics: _metrics, ...call } = event;
    const json = JSON.stringify(call.input);
    if (json && Buffer.byteLength(json) > MAX_TOKENIZE_BYTES)
      return { ...call, ...(shouldRetainToolOutput(call.toolName) ? toolInput(call.input) : { input: { truncated: true } }) };
    return call;
  }
  return event;
}

/** Atomic per-run records retain acceptance tombstones independently from bounded replay data. */
export class WorkerJournal {
  readonly generation = randomUUID();
  private tail: Promise<unknown> = Promise.resolve();
  private readonly uncertain = new Set<string>();
  private listeners = new Map<string, Set<() => void>>();
  constructor(private readonly directory: string, private readonly replayMs = REPLAY_MS, private readonly maxBytes = MAX_EVENT_BYTES, private readonly boundary: "container" | "local" = "local", private readonly databasePath?: string) {}
  private database?: DatabaseSync;
  close(): void { this.database?.close(); this.database = undefined; }
  static discardPayload(db: DatabaseSync, run: string): void {
    for (const table of ["native_frames", "native_attempts", "native_observations"]) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
        db.prepare(`DELETE FROM ${table} WHERE id=?`).run(run);
    }
  }

  private get db(): DatabaseSync | undefined {
    if (!this.databasePath) return;
    if (!this.database) {
      const database = new DatabaseSync(this.databasePath);
      try {
        database.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON");
        installNativeSchema(database);
        installOutputSchema(database);
      } catch (error) { database.close(); throw error; }
      this.database = database;
    }
    return this.database;
  }
  observations(id: string): import("../harness/adapter.js").NativeObservationCheckpoint | undefined {
    const db = this.db;
    if (!db) return;
    return {
      flush: () => this.exclusive(async () => {}),
      read: () => JSON.parse(String(db.prepare("SELECT payload FROM native_observations WHERE id = ?").get(id)?.payload ?? "null")),
      write: value => {
        const data = JSON.stringify(value);
        if (Buffer.byteLength(data) > 2 * 1024 * 1024) throw new Error("Native correlation checkpoint exceeds its bound.");
        db.prepare("INSERT INTO native_observations VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload").run(id, data);
      },
    };
  }
  private async entries(only?: string): Promise<string[]> {
    if (only) return [only + ".json"];
    if (this.db) return this.db.prepare("SELECT id FROM native_attempts").all().map(row => String(row.id) + ".json");
    return readdir(this.directory);
  }
  exclusive<T>(action: () => Promise<T>): Promise<T> {
    const next = this.tail.catch(() => {}).then(action); this.tail = next; return next;
  }
  private file(id: string): string {
    if (!safeIdentity(id)) throw new WorkerApiError(400, "invalid_run_id", "Invalid run identity.");
    return path.join(this.directory, id + ".json");
  }
  private expired(record: NativeHead): boolean {
    return terminal(record.receipt.state) && record.receipt.state !== "parked"
      && Date.now() - Date.parse(record.receipt.updatedAt) > this.replayMs;
  }
  private async read(id: string, frames: "none" | "all" | number, normalizeReplay: boolean): Promise<StoredRun> {
    if (this.uncertain.has(id)) throw new WorkerApiError(503, "run_storage_uncertain", "Reopen the Worker to reconcile the retained execution before reporting its admission.");
    try {
      const db = this.db;
      let record: StoredRun;
      if (db) {
        const get = () => {
          const head = readHead(db, id);
          if (!head) return;
          const events = frames === "none" ? [] : readFrames(db, id, frames === "all" ? undefined : frames);
          return Object.assign(head, { events });
        };
        const found = frames === "none" ? get() : transaction(db, get, true);
        if (!found) throw new WorkerApiError(404, "run_not_found", "Run not found.");
        record = found;
      } else {
        record = legacyRun(await retrySharingViolation(() => readFile(this.file(id), "utf8")), id);
        if (typeof frames === "number") record.events = record.events.filter(frame => frame.sequence > frames);
      }
      if (!db && normalizeReplay && this.expired(record)) { record.events = []; record.bytes = 0; record.replayExpired = true; }
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new WorkerApiError(404, "run_not_found", "Run not found.");
      if (error instanceof WorkerApiError) throw error;
      throw new WorkerApiError(503, "run_storage_unavailable", "The retained execution record requires storage recovery. Its identity cannot be resubmitted.");
    }
  }
  load(id: string, normalizeReplay = true): Promise<StoredRun> { return this.read(id, "all", normalizeReplay); }
  metadata(id: string): Promise<NativeHead> { return this.read(id, "none", true); }
  loadAfter(id: string, afterSequence: number): Promise<StoredRun> { return this.read(id, afterSequence, true); }
  static compactProjected(db: DatabaseSync, id: string, through: number): void { compactProjected(db, id, through); }
  async compactProjected(id: string, through: number): Promise<void> {
    const db = this.db;
    if (db) transaction(db, () => compactProjected(db, id, through));
  }
  async hasEvent(id: string, event: HarnessEvent): Promise<boolean> {
    const normalized = normalizedWorkerEvent(event);
    if (!normalized) return false;
    const hash = digest(normalized);
    if (this.db) return !!this.db.prepare("SELECT 1 FROM native_frames WHERE id=? AND event_hash=? LIMIT 1").get(id, hash);
    return (await this.load(id)).events.some(frame => digest(frame.event) === hash);
  }
  private notify(id: string): void {
    for (const listener of this.listeners.get(id) ?? []) {
      try { listener(); } catch { console.warn("[worker] A retained event observer failed after commit."); }
    }
  }
  private async save(record: StoredRun): Promise<void> {
    const id = record.receipt.runId;
    if (this.uncertain.has(id)) throw new WorkerApiError(503, "run_storage_uncertain", "Reopen the Worker to reconcile the retained execution before another write.");
    try {
      if (this.db) transaction(this.db, () => writeHead(this.db!, record));
      else await durableWriteFile(this.file(id), JSON.stringify(record));
      this.notify(id);
    } catch (error) {
      if (isUncertainWrite(error)) this.uncertain.add(id);
      throw error;
    }
  }
  private historicalRuns: Pick<ReadonlySet<string>, "has"> = new Set();
  async initialize(historicalRuns: Pick<ReadonlySet<string>, "has"> = new Set(), only?: string): Promise<void> {
    this.historicalRuns = historicalRuns;
    if (!this.databasePath) await durableMkdir(this.directory);
    for (const file of await this.entries(only)) {
      if (!file.endsWith(".json")) continue;
      if (!safeIdentity(file.slice(0, -5)) || this.historicalRuns.has(file.slice(0, -5))) continue;
      let record: StoredRun;
      try { record = await this.read(file.slice(0, -5), "none", false); }
      catch (error) {
        if (only && error instanceof WorkerApiError && error.status === 404) continue;
        if (!(error instanceof WorkerApiError) || error.code !== "run_storage_unavailable") throw error;
        // Keep the file at its identity: moving it away would allow the same ID to be admitted.
        console.warn("[worker] Retained execution requires storage recovery.", { runId: file.slice(0, -5), code: error.code });
        continue;
      }
      let dirty = false;
      if (!terminal(record.receipt.state)) {
        dirty = true;
        record.receipt.exitConfirmed = this.boundary === "container" && record.receipt.boundary === "container";
        const calls = new Set<string>(); let unknownCall = false;
        for (const { event } of this.db ? (await this.load(record.receipt.runId)).events : record.events) {
          if (event.type === "native_effect" && event.state === "settled") calls.delete(nativeEventIdentity(event.source, event.id));
          if (event.type === "tool_use") {
            if (event.toolUseId) calls.add(nativeEventIdentity(event.source, event.toolUseId));
            else if (event.toolName !== "FileChange") unknownCall = true;
          }
          if (event.type === "tool_result" || event.type === "command_result") {
            if (event.status === "unknown") unknownCall = true;
            else calls.delete(nativeEventIdentity(event.source, event.toolUseId));
          }
        }
        const parked = !calls.size && !unknownCall && record.receipt.exitConfirmed && record.receipt.state === "parking"
          && (record.receipt.barrier && record.receipt.snapshot?.nativeSessionId || record.receipt.pending?.length && record.receipt.pending.every(frame => frame.event.type === "question_request" && frame.event.blocking !== false))
          && !Object.keys(record.receipt.effects ?? {}).length
          && Object.values(record.controls).every(control => control.applied);
        record.receipt.state = parked ? "parked" : "interrupted";
        record.receipt.error = parked ? undefined : "Worker restarted; the previous run was not repeated.";
        if (!parked) record.receipt.pending = [];
        record.receipt.revision++; record.receipt.updatedAt = new Date().toISOString();
      }
      if (!record.replayExpired && this.expired(record)) { record.events = []; record.bytes = 0; record.replayExpired = true; dirty = true; }
      // The legacy file backend also rewrites records on reopen to scrub old command envelopes.
      if (dirty || !this.db) await this.save(record);
    }
  }
  async prune(): Promise<void> {
    await this.exclusive(async () => {
      for (const file of await this.entries()) {
        if (!file.endsWith(".json")) continue;
        if (!safeIdentity(file.slice(0, -5)) || this.historicalRuns.has(file.slice(0, -5))) continue;
        let record: StoredRun;
        try { record = await this.read(file.slice(0, -5), "none", false); }
        catch (error) {
          if (error instanceof WorkerApiError && error.code === "run_storage_unavailable") continue;
          throw error;
        }
        if (!record.replayExpired && terminal(record.receipt.state) && record.receipt.state !== "parked" && Date.now() - Date.parse(record.receipt.updatedAt) > this.replayMs) {
          record.events = []; record.bytes = 0; record.replayExpired = true; await this.save(record);
        }
      }
    });
  }
  async accept(id: string, request: WorkerRunRequest): Promise<{ receipt: WorkerReceipt; fresh: boolean }> {
    const hash = digest(request);
    const previous = await this.read(id, "none", true).catch(error => { if (error instanceof WorkerApiError && error.status === 404) return null; throw error; });
    if (previous) {
      if (previous.hash !== hash) throw new WorkerApiError(409, "run_conflict", "Run identity already has different input.");
      return { receipt: previous.receipt, fresh: false };
    }
    const time = new Date().toISOString();
    const receipt: WorkerReceipt = { runId: id, conversationId: request.conversationId, generation: this.generation,
      boundary: this.boundary, state: "accepted", revision: 0, selection: request.selection, createdAt: time, updatedAt: time };
    // Provider credentials and MCP callback configuration are never retained in the journal.
    try { await this.save({ version: 1, hash, receipt, events: [], bytes: 0, controls: {} }); }
    catch (error) {
      if (!this.db || (error as { errcode?: number }).errcode !== 1555) throw error;
      const accepted = await this.metadata(id);
      if (accepted.hash !== hash) throw new WorkerApiError(409, "run_conflict", "Run identity already has different input.");
      return { receipt: accepted.receipt, fresh: false };
    }
    return { receipt, fresh: true };
  }
  async update(id: string, state: WorkerReceipt["state"], error?: string): Promise<WorkerReceipt> {
    const record = await this.read(id, "none", true); record.receipt.state = state;
    if (terminal(state)) { if (state !== "parked") record.receipt.pending = []; record.receipt.exitConfirmed = state !== "interrupted"; }
    record.receipt.revision++; record.receipt.updatedAt = new Date().toISOString();
    if (error) record.receipt.error = error;
    await this.save(record); return record.receipt;
  }
  async recordWriterScope(id: string, closed: boolean): Promise<void> {
    await this.exclusive(async () => {
      const record = await this.read(id, "none", true);
      if (record.receipt.writerScopeClosed === closed || record.receipt.writerScopeClosed === true) return;
      record.receipt.writerScopeClosed = closed;
      record.receipt.revision++;
      record.receipt.updatedAt = new Date().toISOString();
      await this.save(record);
    });
  }
  /** Operator attestation and its replay receipt commit together; no native action is replayed. */
  async recover(id: string, input: WorkerRecovery): Promise<WorkerReceipt> {
    if (!input || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.requestId)
      || !safeIdentity(input.generation) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
      || input.consumerExitConfirmed !== true || typeof input.actorId !== "string" || !input.actorId.trim() || input.actorId.length > 512)
      throw new WorkerApiError(400, "recovery_invalid", "Review the exact run and confirm that its agent and commands have stopped.");
    const hash = digest({ kind: "recover", ...input });
    let record = await this.read(id, "none", true).catch(error => {
      if (error instanceof WorkerApiError && error.code === "run_not_found") return null;
      throw error;
    });
    if (!record) {
      if (!safeIdentity(input.conversationId) || input.generation !== this.generation || input.expectedRevision !== 0)
        throw new WorkerApiError(409, "recovery_stale", "The missing run review changed. Refresh its recovery review.");
      const now = new Date().toISOString();
      // Explicit operator exit attestation is required even when a legacy admission never reached
      // the journal. A tombstone prevents a delayed PUT from executing after recovery.
      record = { version: 1, hash: digest({ kind: "recovered_missing_run", id }), events: [], bytes: 0,
        receipt: { runId: id, conversationId: input.conversationId, generation: this.generation, state: "cancelled", revision: 1,
          boundary: this.boundary, exitConfirmed: true, selection: { model: null, reasoningEffort: null }, createdAt: now, updatedAt: now,
          recovery: { requestId: input.requestId, actorId: input.actorId, confirmedAt: now } },
        controls: { [input.requestId]: { hash, applied: true } } };
      await this.save(record); return record.receipt;
    }
    if (input.conversationId !== undefined && input.conversationId !== record.receipt.conversationId)
      throw new WorkerApiError(409, "recovery_stale", "The run does not belong to this conversation.");
    const prior = record.controls[input.requestId];
    if (prior) {
      if (prior.hash !== hash || !prior.applied) throw new WorkerApiError(409, "recovery_conflict", "Reuse the original recovery request.");
      return record.receipt;
    }
    if (record.receipt.state !== "interrupted" || record.receipt.exitConfirmed || record.receipt.generation !== input.generation
      || record.receipt.revision !== input.expectedRevision)
      throw new WorkerApiError(409, "recovery_stale", "The run changed. Refresh its recovery review.");
    if (Object.keys(record.controls).length >= 10000) throw new WorkerApiError(413, "control_limit", "Run control limit exceeded.");
    const now = new Date().toISOString();
    record.receipt = { ...record.receipt, state: "cancelled", exitConfirmed: true, pending: [],
      revision: record.receipt.revision + 1, updatedAt: now,
      recovery: { requestId: input.requestId, actorId: input.actorId, confirmedAt: now } };
    record.controls[input.requestId] = { hash, applied: true };
    await this.save(record);
    return record.receipt;
  }
  async append(id: string, input: HarnessEvent): Promise<WorkerEvent | null> {
    const event = normalizedWorkerEvent(input);
    if (!event) return null;
    const db = this.db;
    if (db) {
      const frame = transaction(db, () => {
        const head = readHead(db, id);
        if (!head) throw new WorkerApiError(404, "run_not_found", "Run not found.");
        delete head.replayExpired;
        const frame = this.applyEvent(head, event);
        writeHead(db, head, frame);
        return frame;
      });
      this.notify(id);
      return frame;
    }
    const record = await this.load(id);
    const frame = this.applyEvent(record, event);
    record.events.push(frame);
    await this.save(record);
    return frame;
  }
  private applyEvent(record: NativeHead, event: HarnessEvent): WorkerEvent {
    const id = record.receipt.runId;
    if (event.type === "output") event = { ...event, output: stageOutput(this.database, id, event.output) };
    const source = readHarnessEventSource(event.source), child = source && source.agentId !== "root";
    const frame: WorkerEvent = { runId: id, generation: record.receipt.generation, sequence: record.receipt.revision + 1, event };
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    if (bytes > 1024 * 1024 || record.bytes + bytes > this.maxBytes) throw new WorkerApiError(413, "event_limit", "Run event retention limit exceeded.");
    const snapshot = record.receipt.snapshot ??= {};
    if (event.type === "assistant_text" && !child) {
      const previous = this.databasePath ? record.resultBytes ?? 0 : Buffer.byteLength(snapshot.text ?? "");
      const size = previous + (previous ? 2 : 0) + Buffer.byteLength(event.text);
      if (size > 1024 * 1024) throw new WorkerApiError(413, "result_limit", "Final response exceeds the snapshot limit.");
      if (this.databasePath) record.resultBytes = size;
      else snapshot.text = snapshot.text ? snapshot.text + "\n\n" + event.text : event.text;
    }
    if (event.type === "native_effect") {
      const identity = nativeEventIdentity(source, event.id);
      if (event.state === "settled") delete record.receipt.effects?.[identity];
      else (record.receipt.effects ??= {})[identity] = event.state;
    }
    if (!this.databasePath && event.type === "context_usage" && !child) snapshot.contextUsage = frame;
    if (event.type === "harness_session" && !child) snapshot.nativeSessionId = event.harnessSessionId;
    if (!this.databasePath && (event.type === "result" || event.type === "error") && !child) snapshot.result = event;
    // A message-delivered question has no native callback left to answer.
    if (event.type === "approval_request" || event.type === "question_request" && event.delivery !== "message") (record.receipt.pending ??= []).push(frame);
    record.bytes += bytes; record.receipt.revision = frame.sequence;
    record.receipt.updatedAt = new Date().toISOString(); return frame;
  }
  async control(id: string, controlId: string, value: unknown, apply: (record: StoredRun) => Promise<void>, validate?: () => void): Promise<boolean> {
    if (!safeIdentity(controlId)) throw new WorkerApiError(400, "invalid_control", "Invalid control identity.");
    const record = await this.read(id, "none", true), hash = digest(value), previous = record.controls[controlId];
    if (previous) { if (previous.hash !== hash) throw new WorkerApiError(409, "control_conflict", "Control identity has different input."); if (!previous.applied) throw new WorkerApiError(409, "control_uncertain", "Decision delivery is uncertain; inspect the run before another decision."); return false; }
    validate?.();
    // Persist intent before touching a native process. An uncertain control is never replayed.
    if (Object.keys(record.controls).length >= 10000) throw new WorkerApiError(413, "control_limit", "Run control limit exceeded.");
    record.controls[controlId] = { hash, applied: false }; await this.save(record); await apply(record);
    record.controls[controlId]!.applied = true;
    const eventId = (value as { eventId?: number }).eventId;
    if (eventId !== undefined && (value as { kind?: string }).kind !== "park") record.receipt.pending = record.receipt.pending?.filter(event => event.sequence !== eventId);
    await this.save(record); return true;
  }
  async controlOutcome(id: string, controlId: string): Promise<{ state: "missing" | "unknown" | "applied" }> {
    const control = (await this.read(id, "none", true)).controls[controlId];
    return { state: control ? control.applied ? "applied" : "unknown" : "missing" };
  }
  subscribe(id: string, listener: () => void): () => void {
    const listeners = this.listeners.get(id) ?? new Set(); listeners.add(listener); this.listeners.set(id, listeners);
    return () => { listeners.delete(listener); if (!listeners.size) this.listeners.delete(id); };
  }
}
