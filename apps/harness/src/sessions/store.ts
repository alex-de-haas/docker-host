import { AsyncLocalStorage } from "node:async_hooks";
import { authorizeCommand, commandAuthorization, decodeCommandReceipts, emptyCommandReceipts, isUserPrompt, transcriptPage,
  type CommandReceipts, type OpeningHistory, type TranscriptPage, type TranscriptWindow } from "./chat-transcript.js";
import type { AgentAuthorizationRequest } from "@hosty-sdk/app/agent";
import { lstat, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { constants, type BigIntStats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { durableWriteFile, durableAppendFile, durableCreateFile, durableMkdir, syncDirectory, DurableWriteError, isUncertainWrite } from "../persistence.js";
import path from "node:path";
import type { AgentProviderRef, AgentRunSnapshot } from "@hosty-sdk/app/agent";
import type { HistoryProjectionClock } from "../agent-providers/history-projection.js";
import { providerIdentityParts, sameProviderRef } from "../../shared/provider-reference.js";
import type { AgentConnectionSelection } from "../agent-providers/types.js";
import { applyProviderHistoryContent } from "../agent-providers/history-content.js";

// Session records and transcripts live in the gateway's app data directory (decision 2026-08-08):
// standard app backup/removal semantics apply, Core audit never receives transcript content.
// Layout: {dataDir}/sessions/{id}/record.json + transcript.ndjson (append-only, one record per line).
// Provider-backed chats (consumer version 3) keep only finalized records; streaming fragments stay in memory.
// Earlier local chats use events.ndjson. Consumer version 2 chats (chat.sqlite) are no longer opened.

// "awaiting_question" is deliberately its own status rather than a flavor of awaiting_approval: the
// two pauses look identical from the outside but resolve through different routes with different
// payloads, and a client that cannot tell them apart cannot render the right card.
export type SessionStatus =
  | "idle"
  | "running"
  | "suggesting"
  | "awaiting_approval"
  | "awaiting_question"
  | "cancelled"
  /**
   * Waited for a person long enough that nobody is coming.
   *
   * Distinct from `cancelled`, which the operator chose, and from `failed`, which the harness caused.
   * Collapsing it into either would misreport who decided — and the transcript is kept precisely so
   * the operator can still read what it was waiting to ask.
   */
  | "abandoned"
  | "failed";

export interface SessionRecord {
  parentSessionId?: string;
  subagents?: import("../subagents/types.js").SessionSubagent[];
  subagentStartPending?: boolean;
  subagentAssignmentRunId?: string;
  subagentsPending?: boolean;
  agentConsumerVersion?: 2 | 3;
  /** Immutable admitted input versions remain available independently of working-file cache. */
  sourceAttachments?: import("./message-queue.js").StoredQueueAttachment[];
  /** Unsettled durable input never authorizes a new physical execution after reopening. */
  sourceAdmission?: { clientRequestId?: string; subagentRunId?: string; previousProviderRunId?: string; needsAuthority?: true; draft?: { text: string; attachments: { name: string; size: number }[] }; runId: string; state: "preparing" | "dispatching" };
  storageRecovery?: { state: "required"; code: SessionStorageError["code"]; message: string };
  messageQueue?: import("./message-queue.js").MessageQueueRecord;
  suggestionHistoryVersion?: 1;
  /** Provider-owned execution attempt identity; distinct from chat and native session IDs. */
  agentRunId?: string;
  externalStart?: true;
  externalOpeningRejected?: true;
  providerObservedRunId?: string;
  providerStatusContact?: { runId: string; observedAt: string; reason: "unavailable" | "denied" | "invalid" };
  providerHistoryContact?: { runId: string; observedAt: string; reason: import("../agent-providers/history.js").HistoryContactIssue };
  /** Harness's explicit caller guidance is stable with this conversation's provider configuration. */
  providerPlatformContext?: import("../skills.js").PlatformSkillContext;
  taskExecutionId?: string;
  taskDispatch?: import("@hosty-sdk/app/providers").TaskDispatchRef;
  autonomyRevision?: number;
  taskAdoptionApplied?: { id: string; executionId: string; before: string; after: string };
  taskInputGeneration?: number;
  taskCancellationRequested?: string;
  taskBarrier?: {
    id: string; kind: import("../agent-providers/compatibility.js").WorkerBarrier["kind"]; generation: number; owner: string;
    snapshot: string; runId: string; state: "armed" | "parked" | "resuming"; commandId: string;
    origin?: "coordinator"; acknowledgedSequence?: number | string; nativeSessionId?: string; sourceBefore?: SessionRecord["taskWorkspace"]; control?: import("../agent-providers/compatibility.js").WorkerBarrier;
    checkpointSessionId?: string; providerControl?: import("@hosty-sdk/app/agent").AgentRunControlInput;
  };
  taskContext?: {
    taskRef: import("@hosty-sdk/app/tasks").TaskRef;
    rootTaskRef: import("@hosty-sdk/app/tasks").TaskRef;
    parentTaskRef: import("@hosty-sdk/app/tasks").TaskRef | null;
    executor: { kind: "option" | "configuration"; id: string; revision: number; name: string; rationale?: string };
  };
  taskConfiguration?: { id: string; revision: number; rationale: string };
  taskDecisionReference?: import("@hosty-sdk/app/decisions").DecisionReference;
  taskRun?: { started: boolean; exitConfirmed: boolean; error?: string };
  agentProfile?: import("../profiles/types.js").AgentProfile | null;
  profileLocked?: boolean;
  /** Standing instructions captured once; skill package contents remain current. */
  instructionSnapshot?: string;
  skillIds?: string[];
  skillExportId?: string;
  executionSelection?: import("../agent-providers/compatibility.js").ExecutionSelection;
  selectionRevision?: number;
  /** The latest receipt selects the active provider outbox. Previous outboxes remain attributed to their original runs. */
  contextChanges?: Array<{
    requestId: string; fingerprint: string;
    previousProvider: AgentConnectionSelection["provider"]; previousConnection: AgentConnectionSelection["connection"];
    previousSessionId: string; previousRunId?: string;
  }>;
  /** Binds a checkpointed selection to the owner send that requested it, before provider admission. */
  executorChanges?: Array<{
    requestId: string; fingerprint: string; revision: number; sourceRunId: string; eventSeq: number;
    reply?: { seq: number; digest: string; deliveryRequestId?: string | null };
  }>;

  workerRun?: { id: string; sequence: number; generation?: string };
  workerRecovery?: { runId: string; input: import("../agent-providers/compatibility.js").WorkerRecovery; state: "pending" | "completed" };
  /** Exact owner-confirmed Delete control, retained until the conversation is removed. */
  providerRetirement?: {
    runId: string;
    request: import("@hosty-sdk/app/agent").AgentPreparedRequest<import("@hosty-sdk/app/agent").AgentControlReceipt>;
    state: "pending" | "completed";
  };
  providerRecovery?: { runId: string; input: import("@hosty-sdk/app/agent").AgentRunControlInput; state: "pending" | "completed" };
  retentionVersion?: 1;
  retention?: import("./retention.js").RetentionStatus;
  retentionCleanup?: { requestId: string; expectedRevision: number };
  /** Recorded execution mode for legacy data and recovery; the selected application profile governs idle sessions. */
  executionMode?: "native" | "docker";
  /** Read only to match snapshots and queued submissions saved before mode selection was removed. */
  autonomy?: "normal" | "autonomous";
  developmentWorkspaces?: import("./development.js").DevelopmentWorkspace[];
  developmentLease?: string;
  taskWorkspace?: { source?: import("@hosty-sdk/app/providers").TaskSourceReference; dispatch: import("@hosty-sdk/app/providers").TaskDispatchRef; executionId: string; workspaceId: string; leaseId: string };
  developmentLeaseState?: "admitting" | "stopped";
  taskHistoryAssociation?: { workspaceId: string; associatedAt: string };
  workspaceAssociation?: { id: string; revision: number } | null;
  associationRequests?: { id: string; action: "attach" | "detach"; input: Record<string, unknown>; state: "pending" | "succeeded" | "rejected" }[];
  /** Freeze omitted prepare names before dispatch so a mutable conversation title cannot change replay. */
  developmentPreparationNames?: { requestId: string; name?: string }[];
  workspaceActivation?: { action: "execution-select" | "activation-apply" | "activation-return" | "activation-resume"; input: Record<string, unknown>; state: "queued" | "blocked" | "dispatched"; error?: string };
  workflowCompletion?: { requestId: string; expectedRevision: number; state: "queued" | "blocked"; error?: string };
  coreEnvironments?: import("@hosty-sdk/app/sandbox/server").CoreEnvironment[];
  appCreations?: { input: Record<string, unknown>; state: "pending" | "observed" | "rejected"; prompt?: string }[];
  coreEnvironmentOperations?: { action: string; input: Record<string, unknown>; state: "pending" | "observed" | "rejected" }[];
  handoffPending?: boolean;
  handoffDraft?: { text: string; attachments: { name: string; size: number }[] };
  handoffDispatch?: { id: string; state: "queued" | "running" | "completed" | "failed" | "unknown"; error?: string };

  id: string;
  decisionGeneration?: number;
  decisionRunIds?: Record<string, string>;
  decisionWaitIds?: string[];
  parkedQuestionRun?: { id: string; confirmedAt: string };
  mcpPendingApprovals?: { id: string; tool: string }[];
  publicationReferences?: { workspaceId: string; repository: string; url: string; head?: string }[];
  connectionId?: string;
  connectionRevision?: string | number;
  connectionIdentity?: string;
  harnessKind?: "claude" | "codex" | "ollama" | "agent";
  /** Exact public provider/account binding; no native identity or credentials are stored here. */
  selection?: AgentConnectionSelection;
  providerExecution?: import("../agent-providers/execution.js").ProviderExecutionState;
  providerUploads?: Record<string, string>;
  providerStopProof?: { runId: string; generation: string; revision: string; observedAt: string };
  providerStopRequestedRunId?: string;
  providerStopRetry?: { runId: string; failures: number; due: number; code: string };
  providerLocked?: boolean;
  title: string | null;
  /**
   * Who chose the title. An operator's own name is never overwritten by a derived one — a session
   * renamed to "disk pressure" must not become the first line of the next message. Absent on records
   * written before titles existed, which read as `auto`: nobody had typed one.
   */
  titleSource?: "auto" | "operator";
  /** Structured page context from the client (app id, route) — seeds the first prompt, never parsed. */
  context: Record<string, string> | null;
  appIds?: string[];
  appContextRevision?: number;
  appContextRequests?: import("./app-context-tools.js").ContextReceipt[];
  /** Durable outbox committed atomically with the selection and replay receipt. */
  appContextEvent?: StoredEvent;
  creationRequest?: { id: string; fingerprint: string };
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  lastUserPromptAt?: string | null;
  createdBy: string;
  harnessSessionId: string | null;
  lastEventSeq: number;
  workspaceActivitySequence?: number;
}

/** A dispatch receipt is admission evidence, not a promise that the model completed successfully. */
export interface MessageReceipt {
  clientRequestId: string;
  state: "unknown" | "accepted" | "rejected";
  eventSeq?: number;
  error?: { code: string; message: string };
}

export interface StoredMessageReceipt extends MessageReceipt {
  actorUserId: string;
  fingerprint: string;
}

export function messageRequestId(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value))
    throw new Error("invalid message request id");
  return value.toLowerCase();
}

export interface StoredEvent {
  seq: number;
  ts: string;
  type: string;
  [key: string]: unknown;
}

export function latestUserPromptAt(current: string | null | undefined, candidate: unknown): string | null {
  if (typeof candidate !== "string") return current ?? null;
  const time = Date.parse(candidate);
  if (!Number.isFinite(time)) return current ?? null;
  return current && Date.parse(current) >= time ? current : candidate;
}

function promptTime(event: StoredEvent): unknown {
  if (event.type !== "user_message") return null;
  if (event.lastUserPromptAt !== undefined) return event.lastUserPromptAt;
  return isUserPrompt(event) ? event.ts : null;
}

export class SessionStorageError extends Error {
  readonly status = 503;
  constructor(readonly sessionId: string, readonly code: "session_storage_corrupt" | "session_storage_uncertain" | "session_format_unsupported", message: string, options?: ErrorOptions) {
    super(message, options); this.name = "SessionStorageError";
  }
}
type AcceptedAttachmentMetadata = { name: string; size: number; digest: string; revision: string };
type AcceptedAttachment = AcceptedAttachmentMetadata & { bytes: Buffer };
const attachmentGeneration = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
const MAX_VERIFIED_ATTACHMENT_GENERATIONS = 256;

interface JournalRead { missing?: boolean; events: StoredEvent[]; raw: Buffer; keepBytes: number; repair: boolean; needsNewline: boolean }
interface JournalTail { high: number; bytes: number; needsNewline: boolean; lastUserPromptAt?: string | null; generation?: string; identity?: string; repair?: JournalRead }
const MAX_CACHED_TRANSCRIPTS = 32;
const fileIdentity = (info: BigIntStats) => [info.dev, info.ino].join(":");
const absent = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const statuses = new Set<SessionStatus>(["idle", "running", "suggesting", "awaiting_approval", "awaiting_question", "cancelled", "abandoned", "failed"]);
function decodeSessionRecord(id: string, raw: string): SessionRecord {
  const record = JSON.parse(raw) as SessionRecord;
  if (!record || record.id !== id || typeof record.createdBy !== "string" || !record.createdBy
    || !statuses.has(record.status) || !Number.isSafeInteger(record.lastEventSeq) || record.lastEventSeq < 0
    || typeof record.createdAt !== "string" || typeof record.updatedAt !== "string") throw new Error("invalid session record");
  // Older consumers could retain a contact warning alongside the same attempt's confirmed exit.
  const execution = record.providerExecution, run = execution?.run, contact = record.providerStatusContact;
  if (contact && contact.runId === execution?.runId && run?.ref.id === contact.runId && run.stopConfirmed
    && run.sessionId === execution.sessionId && sameProviderRef(run.ref.provider, execution.selection.provider))
    delete record.providerStatusContact;
  return record;
}

/** Only a syntactically valid JSON prefix at EOF, or an all-NUL suffix, is repairable. */
function incompleteTail(line: string): boolean {
  const prefix = line.replace(/\0+$/, "");
  if (prefix !== line && !prefix.trim()) return true;
  if (!prefix.trimStart().startsWith("{")) return false;
  try { JSON.parse(prefix); return prefix !== line; }
  catch (error) {
    const message = error instanceof Error ? error.message : "";
    const position = /at position (\d+)/.exec(message);
    return /Unexpected end of JSON input/.test(message) || !!position && Number(position[1]) === prefix.length;
  }
}

/** Recognize only an unfinished valid UTF-8 scalar at physical EOF. Invalid interior bytes stay corrupt. */
function utf8TailStart(raw: Buffer): number | null {
  let start = raw.length - 1;
  while (start >= 0 && (raw[start]! & 0xc0) === 0x80) start--;
  if (start < 0) return null;
  const lead = raw[start]!, count = raw.length - start;
  const width = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
  if (!width || count >= width) return null;
  for (let index = start + 1; index < raw.length; index++) if ((raw[index]! & 0xc0) !== 0x80) return null;
  const second = raw[start + 1];
  if (second !== undefined && (lead === 0xe0 && second < 0xa0 || lead === 0xed && second > 0x9f
    || lead === 0xf0 && second < 0x90 || lead === 0xf4 && second > 0x8f)) return null;
  return start;
}

/** A raw multibyte scalar is legal only inside a JSON string, outside an escape sequence. */
function utf8StringPosition(text: string): boolean {
  let string = false, escaped = false, unicode = 0;
  for (const char of text) {
    if (!string) { if (char === '"') string = true; continue; }
    if (unicode) { unicode--; continue; }
    if (escaped) { escaped = false; if (char === "u") unicode = 4; continue; }
    if (char === "\\") escaped = true; else if (char === '"') string = false;
  }
  return string && !escaped && !unicode;
}

/** Provider-backed chats store finalized records in transcript.ndjson. */
export const PROVIDER_TRANSCRIPT_VERSION = 3 as const;
const UNSUPPORTED_FORMAT = "This conversation uses a previous Harness storage format and can no longer be opened. Delete it to release its storage.";
export type DeliveryCursorRecord = { provider: AgentProviderRef; sessionId: string; epoch: string; generation: string; through: number };
const cursorKey = (cursor: Omit<DeliveryCursorRecord, "through">) =>
  JSON.stringify([providerIdentityParts(cursor.provider), cursor.sessionId, cursor.epoch, cursor.generation]);
type ObserverState = { delayMs: number; failures: Set<string>; lanes: Map<string, { again: boolean; urgent: boolean; done: Promise<void> }> };

export class SessionStore {
  constructor(readonly dataDir: string, readonly workspaceRoot: string | null = null, readonly preferencesDir = dataDir) {}
  private isRemoving?: (id: string) => boolean;
  private readonly removalScope = new AsyncLocalStorage<string>();
  setRemovalFence(check: (id: string) => boolean): void { this.isRemoving = check; }

  /** Cleanup retains private access to only the selected payload while all public paths see its tombstone. */
  withRemoval<T>(id: string, work: () => Promise<T>): Promise<T> { return this.removalScope.run(id, work); }

  private sessionsRoot(): string { return path.join(this.dataDir, "sessions"); }
  private readonly providerTranscripts = new Set<string>();
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly sealed = new Map<string, SessionStorageError>();
  private readonly issues = new Map<string, SessionStorageError>();
  // Cache only an integrity-checked physical generation, never attachment payload buffers.
  private readonly verifiedAttachments = new Map<string, string>();
  // One payload-free summary per retained conversation. A fixed-size LRU thrashes
  // when the inventory walks more sessions than it can hold in the same order.
  private readonly journalTails = new Map<string, JournalTail>();
  private readonly recordOwners = new Map<string, { owner: string; generation: string }>();
  private readonly observers = new Map<(id: string) => Promise<void>, ObserverState>();
  // Parsed transcripts of recently used chats, keyed by their physical generation.
  private readonly eventCache = new Map<string, { generation: string; events: StoredEvent[] }>();
  private readonly unsupported = new Set<string>();
  private readonly transcriptGenerations = new WeakMap<SessionRecord | StoredEvent[], string>();

  /** Physical generation verified at this read. A concurrent append can give two snapshots different stamps. */
  transcriptGeneration(snapshot: SessionRecord | StoredEvent[]): string | undefined { return this.transcriptGenerations.get(snapshot); }

  recoveryIssueFor(id: string): { code: SessionStorageError["code"]; message: string } | undefined {
    const issue = this.issues.get(id);
    return issue && { code: issue.code, message: issue.message };
  }
  recoveryIssues(): { sessionId: string; code: SessionStorageError["code"]; message: string }[] {
    return [...this.issues.values()].map(({ sessionId, code, message }) => ({ sessionId, code, message }));
  }
  projectionIssues(): { sessionId: string; code: "history_projection_unavailable"; message: string }[] {
    const sessions = new Set([...this.observers.values()].flatMap(observer => [...observer.failures]));
    return [...sessions].map(sessionId => ({ sessionId, code: "history_projection_unavailable",
      message: "Derived conversation history is unavailable; source data remains committed." }));
  }
  private problem(id: string, error: unknown, message = "This conversation's retained source needs recovery."): SessionStorageError {
    this.journalTails.delete(id);
    this.recordOwners.delete(id);
    const issue = error instanceof SessionStorageError ? error : new SessionStorageError(id,
      isUncertainWrite(error) ? "session_storage_uncertain" : "session_storage_corrupt", message, { cause: error });
    this.issues.set(id, issue); this.sealed.set(id, issue); return issue;
  }
  private async serialize<T>(id: string, work: () => Promise<T>, mutation = false, deleting = false): Promise<T> {
    this.sessionDir(id);
    const previous = this.writes.get(id) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(async () => {
      if (mutation && this.sealed.has(id)) throw this.sealed.get(id)!;
      if (mutation && !deleting && await this.deleted(id)) throw new SessionStorageError(id, "session_storage_corrupt", "This conversation was deleted; its identity cannot be reused.");
      try { return await work(); }
      catch (error) {
        if (isUncertainWrite(error)) { const issue = this.problem(id, error, "A source write has an uncertain outcome. Reopen and reconcile this conversation before continuing."); this.sealed.set(id, issue); throw issue; }
        throw error;
      }
    });
    this.writes.set(id, task);
    try { return await task; }
    finally { if (this.writes.get(id) === task) this.writes.delete(id); }
  }
  assertWritable(id: string): void { if (this.sealed.has(id)) throw this.sealed.get(id)!; }
  private async settleSourceDirectory(id: string, target: string): Promise<void> {
    await durableMkdir(path.dirname(target));
    // A reopened partial directory chain must also settle its persisted session boundary.
    try { await syncDirectory(this.sessionDir(id)); }
    catch (error) { throw new DurableWriteError(target, error); }
  }
  /** Reconcile an existing byte publication before acknowledging its retained identity. */
  async settleSourcePublication(id: string, target: string): Promise<void> {
    await this.serialize(id, async () => {
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink()) throw this.problem(id, new Error("invalid retained source publication"));
      await this.settleSourceDirectory(id, target);
    }, true);
  }
  /** Authoritative attachment/upload bytes use the same uncertain-write fence as records. */
  async saveSourceFile(id: string, target: string, content: string | Buffer, create = false): Promise<void> {
    await this.serialize(id, async () => {
      await this.settleSourceDirectory(id, target);
      await (create ? durableCreateFile(target, content) : durableWriteFile(target, content));
    }, true);
  }
  /** Derived observers run after the source write settles, never on the delivery path. A change that
   * arrives while an observer is running or waiting coalesces into its next pass for the same chat. */
  observeChanges(observer: (id: string) => Promise<void>, { delayMs = 0 } = {}): () => void {
    if (!this.observers.has(observer)) this.observers.set(observer, { delayMs, failures: new Set(), lanes: new Map() });
    return () => this.observers.delete(observer);
  }

  /** Wait until every scheduled derived observer has caught up with the committed source. */
  async settleObservers(): Promise<void> {
    this.flushing++;
    try {
      for (;;) {
        const pending = [...this.observers.values()].flatMap(state => [...state.lanes.values()].map(lane => lane.done));
        if (!pending.length) return;
        await Promise.all(pending);
      }
    } finally { this.flushing--; }
  }
  private flushing = 0;

  /** Derived failures are diagnostic; they cannot reject an already durable source operation. */
  private async notifyObserver(id: string, observer: (id: string) => Promise<void>, failures: Set<string>): Promise<void> {
    try { await observer(id); failures.delete(id); }
    catch { failures.add(id); }
  }

  /** Schedule derived observers. An urgent change (deletion) skips the delay and is awaited by its caller. */
  private changed(id: string, urgent = false): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const [observer, state] of this.observers) {
      const running = state.lanes.get(id);
      if (running) { running.again = true; running.urgent ||= urgent; waits.push(running.done); continue; }
      const lane = { again: true, urgent, done: Promise.resolve() };
      state.lanes.set(id, lane);
      lane.done = (async () => {
        while (lane.again && this.observers.get(observer) === state) {
          lane.again = false;
          if (state.delayMs && !this.flushing && !lane.urgent) await delay(state.delayMs, undefined, { ref: false });
          if (this.observers.get(observer) !== state) break;
          await this.notifyObserver(id, observer, state.failures);
        }
      })().finally(() => { if (state.lanes.get(id) === lane) state.lanes.delete(id); });
      waits.push(lane.done);
    }
    return urgent ? Promise.all(waits).then(() => {}) : Promise.resolve();
  }

  async ensureWorkspace(id: string): Promise<string | null> {
    if (this.workspaceRoot === null) return null;
    const dir = this.workspaceDir(id); await durableMkdir(dir); return dir;
  }
  private workspaceDir(id: string): string { this.sessionDir(id); return path.join(this.workspaceRoot!, "sessions", id, "workspace"); }
  attachmentPath(id: string, name: string): string | null {
    if (this.workspaceRoot === null) return null;
    if (!name || name !== path.basename(name) || name.startsWith(".")) throw new Error(`invalid attachment name: ${name}`);
    return path.join(this.workspaceDir(id), name);
  }
  private async removeWorkspace(id: string): Promise<void> {
    if (this.workspaceRoot !== null) await rm(path.join(this.workspaceRoot, "sessions", id), { recursive: true, force: true });
  }
  private deletionRoot(): string { return path.join(this.dataDir, "session-deletions"); }
  private async deleted(id: string): Promise<boolean> {
    if (this.removalScope.getStore() !== id && this.isRemoving?.(id)) return true;
    // Only this store writes deletion markers, so a verified answer stays valid until it writes one.
    const known = this.tombstones.get(id);
    if (known !== undefined) return known;
    let raw: string;
    try { raw = await readFile(path.join(this.deletionRoot(), id + ".json"), "utf8"); }
    catch (error) { if (absent(error)) { this.rememberTombstone(id, false); return false; } throw this.problem(id, error); }
    try {
      const marker = JSON.parse(raw) as { version?: unknown; sessionId?: unknown };
      if (!marker || marker.version !== 1 || marker.sessionId !== id) throw new Error("invalid source deletion marker");
      this.rememberTombstone(id, true);
      return true;
    } catch (error) { throw this.problem(id, error, "The source deletion evidence needs recovery. Keep its conversation unavailable."); }
  }
  private readonly tombstones = new Map<string, boolean>();
  private rememberTombstone(id: string, deleted: boolean) {
    this.tombstones.delete(id); this.tombstones.set(id, deleted);
    if (this.tombstones.size > 4096) this.tombstones.delete(this.tombstones.keys().next().value!);
  }
  private sessionDir(id: string): string {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error(`invalid session id: ${id}`);
    return path.join(this.sessionsRoot(), id);
  }
  async createSession(record: SessionRecord): Promise<void> {
    const content = JSON.stringify(record, null, 2);
    await this.serialize(record.id, async () => {
      await durableMkdir(this.sessionDir(record.id));
      if (record.agentConsumerVersion === PROVIDER_TRANSCRIPT_VERSION) {
        await durableCreateFile(path.join(this.sessionDir(record.id), "transcript.ndjson"), "");
        this.providerTranscripts.add(record.id);
      }
      await durableCreateFile(path.join(this.sessionDir(record.id), "record.json"), content);
    }, true);
    this.changed(record.id);
  }
  messageQueueDirectory(id: string): string { return path.join(this.sessionDir(id), "message-queue"); }

  async acceptedAttachment(id: string, nameOrId: string, identity?: string): Promise<AcceptedAttachment | null> {
    return this.loadAcceptedAttachment(id, nameOrId, identity, true);
  }
  async acceptedAttachmentMetadata(id: string, nameOrId: string, identity?: string): Promise<AcceptedAttachmentMetadata | null> {
    return this.loadAcceptedAttachment(id, nameOrId, identity, false);
  }
  /** Internal history projection reuses a source record/journal already reconciled by its caller. */
  async acceptedAttachmentMetadataFromSnapshot(record: SessionRecord, nameOrId: string, identity?: string): Promise<AcceptedAttachmentMetadata | null> {
    this.sessionDir(record.id); this.assertWritable(record.id);
    if (record.storageRecovery) throw new SessionStorageError(record.id, record.storageRecovery.code, record.storageRecovery.message);
    if (await this.deleted(record.id)) return null;
    return this.loadAcceptedAttachment(record.id, nameOrId, identity, false, record);
  }
  private loadAcceptedAttachment(id: string, nameOrId: string, identity: string | undefined, content: true): Promise<AcceptedAttachment | null>;
  private loadAcceptedAttachment(id: string, nameOrId: string, identity: string | undefined, content: false, snapshot?: SessionRecord): Promise<AcceptedAttachmentMetadata | null>;
  private async loadAcceptedAttachment(id: string, nameOrId: string, identity: string | undefined, content: boolean, snapshot?: SessionRecord): Promise<AcceptedAttachmentMetadata | AcceptedAttachment | null> {
    const record = snapshot ?? await this.readRecord(id);
    const revision = (digest: string) => /^[a-f0-9]{64}$/.test(digest) ? BigInt("0x" + digest.slice(0, 32)).toString() : "invalid";
    const file = record?.sourceAttachments?.findLast(candidate => (candidate.name === nameOrId || candidate.id === nameOrId)
      && (!identity || candidate.digest === identity || revision(candidate.digest) === identity));
    if (!file) return null;
    if (!/^[a-f0-9]{64}$/.test(file.digest) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 25 * 1024 * 1024)
      throw this.problem(id, new Error("invalid admitted attachment metadata"));
    const target = path.join(this.messageQueueDirectory(id), "files", file.digest), key = `${id}\0${file.digest}`;
    const metadata = { name: file.name, size: file.size, digest: file.digest, revision: revision(file.digest) };
    try {
      const before = await lstat(target, { bigint: true }), generation = attachmentGeneration(before);
      if (!before.isFile() || before.isSymbolicLink() || before.size !== BigInt(file.size)) throw new Error("invalid admitted attachment file");
      if (!content && this.verifiedAttachments.get(key) === generation) {
        this.verifiedAttachments.delete(key); this.verifiedAttachments.set(key, generation);
        return metadata;
      }
      const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let bytes: Buffer;
      try {
        if (attachmentGeneration(await handle.stat({ bigint: true })) !== generation) throw new Error("admitted attachment generation changed");
        bytes = await handle.readFile();
        if (bytes.length !== file.size || createHash("sha256").update(bytes).digest("hex") !== file.digest
          || attachmentGeneration(await handle.stat({ bigint: true })) !== generation
          || attachmentGeneration(await lstat(target, { bigint: true })) !== generation)
          throw new Error("damaged or changed admitted attachment");
      } finally { await handle.close(); }
      this.verifiedAttachments.delete(key); this.verifiedAttachments.set(key, generation);
      if (this.verifiedAttachments.size > MAX_VERIFIED_ATTACHMENT_GENERATIONS)
        this.verifiedAttachments.delete(this.verifiedAttachments.keys().next().value!);
      return content ? { ...metadata, bytes } : metadata;
    } catch (error) {
      this.verifiedAttachments.delete(key);
      throw this.problem(id, error, "The admitted attachment bytes are unavailable or failed verification. Preserve this conversation for recovery.");
    }
  }

  async saveRecord(record: SessionRecord): Promise<void> {
    // Capture mutable callers before entering the lane; preserve committed journal high water.
    const next = structuredClone(record);
    await this.serialize(record.id, async () => {
      const journal = await this.journalTail(record.id);
      const target = path.join(this.sessionDir(record.id), "record.json");
      let committedHigh = 0;
      let staleContext = false;
      try {
        const committed = decodeSessionRecord(record.id, await readFile(target, "utf8"));
        const lastChange = committed.contextChanges?.at(-1);
        const lastExecutorChange = committed.executorChanges?.at(-1);
        staleContext = Boolean(lastChange && next.contextChanges?.[committed.contextChanges!.length - 1]?.requestId !== lastChange.requestId);
        if (lastExecutorChange && next.executorChanges?.[committed.executorChanges!.length - 1]?.requestId !== lastExecutorChange.requestId) staleContext = true;
        committedHigh = committed.lastEventSeq;
        if (committed.lastUserPromptAt)
          next.lastUserPromptAt = latestUserPromptAt(next.lastUserPromptAt, committed.lastUserPromptAt);
      } catch (error) { if (!absent(error)) throw this.problem(record.id, error); }
      if (staleContext) throw new Error("A newer conversation context has already been committed.");
      const journalHigh = journal.high;
      if (committedHigh > journalHigh && !(committedHigh === journalHigh + 1 && next.appContextEvent?.seq === committedHigh))
        throw this.problem(record.id, new Error("checkpoint exceeds retained transcript"), "The checkpoint references missing transcript input. Preserve this conversation for recovery.");
      next.lastEventSeq = Math.max(next.lastEventSeq, committedHigh, journal.high);
      await durableWriteFile(path.join(this.sessionDir(record.id), "record.json"), JSON.stringify(next, null, 2));
      if (this.recordOwners.get(record.id)?.owner !== next.createdBy) this.recordOwners.delete(record.id);
      record.lastEventSeq = Math.max(record.lastEventSeq, next.lastEventSeq);
      if (next.lastUserPromptAt)
        record.lastUserPromptAt = latestUserPromptAt(record.lastUserPromptAt, next.lastUserPromptAt);
    }, true);
    this.changed(record.id);
  }

  /** The parent's durable workflow outbox contains launch and delivery identities only. */
  async readSessionFamily(id: string): Promise<import("../subagents/types.js").SessionFamily> {
    this.assertWritable(id);
    try {
      const value = JSON.parse(await readFile(path.join(this.sessionDir(id), "session-family.json"), "utf8"));
      if (!Array.isArray(value.launches) || !Array.isArray(value.waits)) throw new Error("Invalid session family.");
      return value;
    } catch (error) {
      if (absent(error)) return { launches: [], waits: [] };
      throw this.problem(id, error, "The retained subagent workflow needs recovery.");
    }
  }

  async saveSessionFamily(id: string, family: import("../subagents/types.js").SessionFamily): Promise<void> {
    const content = JSON.stringify(family);
    await this.serialize(id, async () => {
      if (await this.deleted(id)) throw new Error("The parent chat was deleted.");
      await stat(path.join(this.sessionDir(id), "record.json"));
      await durableWriteFile(path.join(this.sessionDir(id), "session-family.json"), content);
    }, true);
  }

  private executionFile(id: string, contextId?: string): string {
    return path.join(this.sessionDir(id), contextId ? `provider-execution-${messageRequestId(contextId)}.json` : "provider-execution.json");
  }

  /** Independent command outbox: changing its bytes cannot overwrite a concurrent conversation edit. */
  async saveProviderExecution(id: string, state: import("../agent-providers/execution.js").ProviderExecutionState): Promise<void> {
    const content = JSON.stringify(state);
    await this.serialize(id, async () => {
      if (await this.deleted(id)) throw new Error("The conversation was deleted; provider execution metadata is fenced.");
      await stat(path.join(this.sessionDir(id), "record.json"));
      await durableWriteFile(this.executionFile(id, state.contextId), content);
    }, true);
  }
  async readProviderExecution(id: string): Promise<import("../agent-providers/execution.js").ProviderExecutionState | null> {
    this.assertWritable(id);
    if (await this.deleted(id)) return null;
    try {
      const checkpoint = JSON.parse(await readFile(path.join(this.sessionDir(id), "record.json"), "utf8")) as SessionRecord;
      const contextId = checkpoint.contextChanges?.at(-1)?.requestId;
      let raw: string;
      try { raw = await readFile(this.executionFile(id, contextId), "utf8"); }
      catch (error) { if (absent(error) && contextId) throw new Error("The selected provider context is missing."); throw error; }
      const value = JSON.parse(raw) as import("../agent-providers/execution.js").ProviderExecutionState;
      if (value.contextId !== contextId) throw new Error("Invalid provider context identity.");
      if (value.version !== 1 || !value.sessionId || !value.selection) throw new Error("Invalid provider execution outbox.");
      return value;
    } catch (error) { if (absent(error)) return null; throw this.problem(id, error, "The provider execution outbox needs recovery."); }
  }
  private receiptsFile(id: string): string { return path.join(this.sessionDir(id), "receipts.json"); }
  private async readReceipts(id: string): Promise<CommandReceipts> {
    try { return decodeCommandReceipts(await readFile(this.receiptsFile(id), "utf8")); }
    catch (error) {
      if (absent(error)) return emptyCommandReceipts();
      throw this.problem(id, error, "The saved provider command receipts need recovery.");
    }
  }
  private async receipts<T>(id: string, read: (receipts: CommandReceipts) => T): Promise<T | undefined> {
    return this.serialize(id, async () => {
      if (await this.deleted(id) || !await this.hasProviderTranscript(id)) return undefined;
      return read(await this.readReceipts(id));
    });
  }
  /** Commit an authorized provider command before it is sent. A Start also binds its admission and delivery origin. */
  async authorizeCommand(id: string, request: AgentAuthorizationRequest, reference: string, provider: AgentProviderRef): Promise<boolean> {
    return await this.serialize(id, async () => {
      if (await this.deleted(id) || !await this.hasProviderTranscript(id)) return false;
      const receipts = await this.readReceipts(id);
      if (authorizeCommand(receipts, request, reference, provider)) await durableWriteFile(this.receiptsFile(id), JSON.stringify(receipts));
      return true;
    }, true);
  }
  private deliveryFile(id: string): string { return path.join(this.sessionDir(id), "delivery.json"); }
  private async readDeliveryCursors(id: string): Promise<DeliveryCursorRecord[]> {
    try {
      const value = JSON.parse(await readFile(this.deliveryFile(id), "utf8")) as { version?: unknown; cursors?: unknown };
      if (value?.version !== 1 || !Array.isArray(value.cursors)) throw new Error("invalid delivery cursors");
      return value.cursors as DeliveryCursorRecord[];
    } catch (error) {
      if (absent(error)) return [];
      // A damaged cursor only means a longer catch-up; transcript identities prevent duplicates.
      return [];
    }
  }
  /** Save the provider positions this chat has fully handled. They only ever move forward. */
  async saveDeliveryCursors(id: string, cursors: DeliveryCursorRecord[]): Promise<void> {
    await this.serialize(id, async () => {
      if (await this.deleted(id)) return;
      const saved = await this.readDeliveryCursors(id);
      let changed = false;
      for (const cursor of cursors) {
        const key = cursorKey(cursor);
        const existing = saved.find(item => cursorKey(item) === key);
        if (!existing) { saved.push({ ...cursor }); changed = true; }
        else if (cursor.through > existing.through) { existing.through = cursor.through; changed = true; }
      }
      if (changed) await durableWriteFile(this.deliveryFile(id), JSON.stringify({ version: 1, cursors: saved }));
    }, true);
  }
  /** Resume after the saved handled position of this provider session and archive generation. That position never
   * passes a message that was still streaming, and the provider retains every unacknowledged record after it, so a
   * restart rereads at most the records written since the last save; their stable identities prevent duplicates. */
  async providerResumePosition(id: string, provider: AgentProviderRef, sessionId: string, epoch: string, generation: string): Promise<number> {
    return this.serialize(id, async () => {
      if (await this.deleted(id)) return 0;
      const key = cursorKey({ provider, sessionId, epoch, generation });
      return (await this.readDeliveryCursors(id)).find(cursor => cursorKey(cursor) === key)?.through ?? 0;
    });
  }
  commandAuthorization(id: string, request: AgentAuthorizationRequest) { return this.receipts(id, receipts => commandAuthorization(receipts, request)); }
  runAdmission(id: string, runId: string) { return this.receipts(id, receipts => receipts.admissions.find(item => item.runId === runId)?.reference); }
  deliveryOrigins(id: string) { return this.receipts(id, receipts => receipts.deliveryOrigins.map(item => ({ ...item }))); }

  private historyRunDirectory(id: string, runId: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(runId)) throw new Error("Invalid provider run identity.");
    return path.join(this.sessionDir(id), "provider-history", runId);
  }
  private historyScopeKey(scope: { provider: AgentProviderRef; sessionId: string }): string {
    return createHash("sha256").update(JSON.stringify([providerIdentityParts(scope.provider), scope.sessionId])).digest("hex");
  }
  async readHistoryRun(id: string, runId: string, scope?: { provider: AgentProviderRef; sessionId: string }): Promise<{
    principalId: string; snapshot: AgentRunSnapshot; clock?: HistoryProjectionClock;
  } | null> {
    const directory = this.historyRunDirectory(id, runId);
    const read = async (file: string) => {
      try { return JSON.parse(await readFile(file, "utf8")) as { principalId: string; snapshot: AgentRunSnapshot; clock?: HistoryProjectionClock }; }
      catch (error) { if (absent(error)) return null; throw this.problem(id, error); }
    };
    if (scope) {
      const exact = await read(path.join(directory, this.historyScopeKey(scope) + ".json"));
      if (exact) {
        if (exact.snapshot.ref.id !== runId || exact.snapshot.sessionId !== scope.sessionId || !sameProviderRef(exact.snapshot.ref.provider, scope.provider))
          throw this.problem(id, new Error("The retained provider history has a different identity."));
        return exact;
      }
      const legacy = await read(directory + ".json");
      return legacy?.snapshot.ref.id === runId && legacy.snapshot.sessionId === scope.sessionId && sameProviderRef(legacy.snapshot.ref.provider, scope.provider) ? legacy : null;
    }
    // Old workflow receipts can carry only a run UUID. An ambiguous UUID proves no particular admission.
    const files = await readdir(directory).catch(error => { if (absent(error)) return []; throw this.problem(id, error); });
    if (files.length > 1) return null;
    const legacy = await read(directory + ".json");
    if (!files.length) return legacy;
    const retained = await read(path.join(directory, files[0]!));
    if (legacy && retained && (legacy.snapshot.sessionId !== retained.snapshot.sessionId || !sameProviderRef(legacy.snapshot.ref.provider, retained.snapshot.ref.provider))) return null;
    return retained;
  }
  async saveHistoryRun(id: string, principalId: string, snapshot: AgentRunSnapshot, clock?: HistoryProjectionClock): Promise<void> {
    const directory = this.historyRunDirectory(id, snapshot.ref.id);
    const scope = { provider: snapshot.ref.provider, sessionId: snapshot.sessionId };
    await this.serialize(id, async () => {
      if (await this.deleted(id)) throw new Error("Installation history belongs to a deleted chat.");
      await stat(path.join(this.sessionDir(id), "record.json"));
      const previous = await this.readHistoryRun(id, snapshot.ref.id, scope);
      if (previous && (previous.principalId !== principalId || previous.snapshot.generation !== snapshot.generation))
        throw new Error("The provider changed the recorded history owner or execution generation.");
      await durableMkdir(directory);
      await durableWriteFile(path.join(directory, this.historyScopeKey(scope) + ".json"), JSON.stringify({ principalId, snapshot, clock }));
    }, true);
  }

  /** An observer commits only its public projection; concurrent exact command bytes stay intact. */
  async commitProviderObservation(id: string, observed: import("../agent-providers/execution.js").ProviderExecutionState): Promise<import("../agent-providers/execution.js").ProviderExecutionState> {
    return this.serialize(id, async () => {
      if (await this.deleted(id)) throw new Error("The conversation was deleted; provider observation is fenced.");
      const current = await this.readProviderExecution(id);
      if (!current || current.contextId !== observed.contextId || current.runId !== observed.runId || current.sessionId !== observed.sessionId)
        throw new Error("The provider observation belongs to an earlier execution.");
      const next = { ...current, run: observed.run, cursor: observed.cursor, historyClock: observed.historyClock };
      delete next.capacityWaitRunId;
      await durableWriteFile(this.executionFile(id, current.contextId), JSON.stringify(next));
      return next;
    }, true);
  }
  private messageReceiptPath(id: string, requestId: string): string { return path.join(this.sessionDir(id), "message-requests", messageRequestId(requestId) + ".json"); }
  async saveMessageReceipt(id: string, receipt: StoredMessageReceipt): Promise<void> {
    const content = JSON.stringify(receipt), target = this.messageReceiptPath(id, receipt.clientRequestId);
    await this.serialize(id, async () => { await durableMkdir(path.dirname(target)); await durableWriteFile(target, content); }, true);
  }
  async readMessageReceipt(id: string, requestId: string): Promise<StoredMessageReceipt | null> {
    this.sessionDir(id);
    if (await this.deleted(id)) return null;
    let content: string;
    try { content = await readFile(this.messageReceiptPath(id, requestId), "utf8"); }
    catch (error) { if (absent(error)) return null; throw this.problem(id, error); }
    try {
      if (content.length > 4096) throw new Error("invalid message receipt");
      const receipt = JSON.parse(content) as StoredMessageReceipt;
      if (!receipt || receipt.clientRequestId !== messageRequestId(requestId)
        || typeof receipt.actorUserId !== "string" || !receipt.actorUserId || receipt.actorUserId.length > 512
        || typeof receipt.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(receipt.fingerprint)
        || !["unknown", "accepted", "rejected"].includes(receipt.state)
        || (receipt.eventSeq !== undefined && (!Number.isSafeInteger(receipt.eventSeq) || receipt.eventSeq < 1))
        || (receipt.error !== undefined && (typeof receipt.error?.code !== "string" || receipt.error.code.length > 80
          || typeof receipt.error.message !== "string" || receipt.error.message.length > 500))) throw new Error("invalid message receipt");
      return receipt;
    } catch (error) { throw this.problem(id, error, "The saved admission receipt needs recovery; do not submit this request again."); }
  }
  async readRecord(id: string, owner?: string): Promise<SessionRecord | null> {
    return this.serialize(id, async () => {
      if (await this.deleted(id)) return null;
      const file = path.join(this.sessionDir(id), "record.json");
      let raw: string;
      let recordGeneration: string | undefined;
      try {
        // Only use the index to skip a different owner's unchanged record.
        // A returned conversation always comes from a freshly decoded checkpoint.
        const indexed = this.recordOwners.get(id);
        if (owner !== undefined && indexed?.owner !== owner) {
          recordGeneration = attachmentGeneration(await lstat(file, { bigint: true }));
          if (indexed?.generation === recordGeneration) return null;
        }
        raw = await readFile(file, "utf8");
      }
      catch (error) {
        if (absent(error)) {
          try { await stat(this.sessionDir(id)); } catch (directoryError) { if (absent(directoryError)) return null; throw this.problem(id, directoryError); }
        }
        throw this.problem(id, error);
      }
      let record: SessionRecord;
      try {
        record = decodeSessionRecord(id, raw);
      } catch (error) { throw this.problem(id, error); }
      if (recordGeneration) this.recordOwners.set(id, { owner: record.createdBy, generation: recordGeneration });
      if (owner !== undefined && record.createdBy !== owner) return null;
      if (record.agentConsumerVersion === 2) {
        this.unsupported.add(id);
        return { ...record, storageRecovery: { state: "required", code: "session_format_unsupported", message: UNSUPPORTED_FORMAT },
          lastUserPromptAt: latestUserPromptAt(null, record.lastUserPromptAt), appIds: record.appIds ?? [], appContextRevision: record.appContextRevision ?? 0 };
      }
      let generation: string | undefined;
      try {
        if (record.agentConsumerVersion === PROVIDER_TRANSCRIPT_VERSION) this.providerTranscripts.add(id);
        const journal = await this.journalTail(id);
        // A removal accepted while this read was in flight hides the transcript; that is not damage.
        if (await this.deleted(id)) return null;
        if (!journal.repair) generation = journal.generation;
        const journalHigh = journal.high;
        if (record.lastEventSeq > journalHigh && !(record.lastEventSeq === journalHigh + 1 && record.appContextEvent?.seq === record.lastEventSeq))
          throw this.problem(id, new Error("checkpoint exceeds retained transcript"), "The checkpoint references missing transcript input. Preserve this conversation for recovery.");
        record.lastEventSeq = Math.max(record.lastEventSeq, journal.high);
        if (Array.isArray(record.messageQueue?.entries))
          for (const entry of record.messageQueue.entries)
            record.lastUserPromptAt = latestUserPromptAt(record.lastUserPromptAt, entry?.createdAt);
        if (!record.taskExecutionId || record.taskAdoptionApplied)
          record.lastUserPromptAt = latestUserPromptAt(record.lastUserPromptAt, journal.lastUserPromptAt);
        const issue = this.sealed.get(id);
        if (issue) record.storageRecovery = { state: "required", code: issue.code, message: issue.message };
      } catch (error) {
        const issue = this.problem(id, error); record.storageRecovery = { state: "required", code: issue.code, message: issue.message };
      }
      const snapshot = { ...record, lastUserPromptAt: latestUserPromptAt(null, record.lastUserPromptAt), appIds: record.appIds ?? [], appContextRevision: record.appContextRevision ?? 0 };
      if (generation && !record.storageRecovery) this.transcriptGenerations.set(snapshot, generation);
      return snapshot;
    });
  }
  async listRecordInventory(owner?: string): Promise<{ records: SessionRecord[]; unavailableIds: string[] }> {
    const records: SessionRecord[] = [], unavailable = new Set<string>();
    let markers: string[];
    try { markers = await readdir(this.deletionRoot()); }
    catch (error) { if (absent(error)) markers = []; else throw this.problem("inventory", error, "The source deletion inventory is unavailable."); }
    for (const marker of markers) {
      const id = /^([a-zA-Z0-9-]+)\.json$/.exec(marker)?.[1];
      if (id) try { await this.deleted(id); } catch { unavailable.add(id); }
    }
    let entries;
    try { entries = await readdir(this.sessionsRoot(), { withFileTypes: true }); }
    catch (error) {
      if (absent(error)) return { records, unavailableIds: [...unavailable] };
      throw this.problem("inventory", error, "The source conversation inventory is unavailable.");
    }
    const retained = new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name));
    for (const id of this.journalTails.keys()) if (!retained.has(id)) this.journalTails.delete(id);
    for (const id of this.recordOwners.keys()) if (!retained.has(id)) this.recordOwners.delete(id);
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-zA-Z0-9-]+$/.test(entry.name)) continue;
      try {
        const record = await this.readRecord(entry.name, owner);
        if (record) { records.push(record); if (record.storageRecovery) unavailable.add(entry.name); }
      } catch { unavailable.add(entry.name); }
    }
    return { records: records.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), unavailableIds: [...unavailable] };
  }
  async listRecords(owner?: string): Promise<SessionRecord[]> { return (await this.listRecordInventory(owner)).records; }

  private rememberJournalTail(id: string, tail: JournalTail): void {
    if (this.sealed.has(id) || !tail.generation || tail.repair) { this.journalTails.delete(id); return; }
    this.journalTails.set(id, tail);
  }
  private async hasProviderTranscript(id: string) {
    if (this.providerTranscripts.has(id)) return true;
    try {
      const record = JSON.parse(await readFile(path.join(this.sessionDir(id), "record.json"), "utf8")) as SessionRecord;
      if (record.agentConsumerVersion === PROVIDER_TRANSCRIPT_VERSION) this.providerTranscripts.add(id);
    } catch (error) { if (!absent(error)) throw this.problem(id, error); }
    return this.providerTranscripts.has(id);
  }

  /** Whether this chat is in a previous storage format that is no longer opened. */
  isUnsupportedFormat(id: string): boolean { return this.unsupported.has(id); }
  private journalFile(id: string): string {
    return path.join(this.sessionDir(id), this.providerTranscripts.has(id) ? "transcript.ndjson" : "events.ndjson");
  }

  private async journalTail(id: string): Promise<JournalTail> {
    if (await this.deleted(id)) { this.journalTails.delete(id); return { high: 0, bytes: 0, needsNewline: false }; }
    await this.hasProviderTranscript(id);
    const target = this.journalFile(id);
    let before: BigIntStats;
    try { before = await lstat(target, { bigint: true }); }
    catch (error) {
      this.journalTails.delete(id);
      if (absent(error)) return { high: 0, bytes: 0, needsNewline: false };
      throw this.problem(id, error);
    }
    if (!before.isFile() || before.isSymbolicLink()) throw this.problem(id, new Error("invalid transcript source file"));
    const generation = attachmentGeneration(before), cached = this.journalTails.get(id);
    if (cached?.generation === generation) return cached;
    this.journalTails.delete(id);
    const journal = await this.journal(id);
    let after: BigIntStats;
    try { after = await lstat(target, { bigint: true }); }
    catch (error) { throw this.problem(id, error); }
    if (attachmentGeneration(after) !== generation) throw this.problem(id, new Error("transcript changed during reconciliation"));
    const lastUserPromptAt = journal.events.reduce<string | null>((latest, event) => latestUserPromptAt(latest, promptTime(event)), null);
    const tail: JournalTail = { high: journal.events.at(-1)?.seq ?? 0, bytes: journal.raw.length, lastUserPromptAt,
      needsNewline: journal.needsNewline, generation, identity: fileIdentity(after) };
    if (journal.repair) return { ...tail, repair: journal };
    this.rememberJournalTail(id, tail); return tail;
  }
  private async journal(id: string): Promise<JournalRead> {
    if (await this.deleted(id)) return { missing: true, events: [], raw: Buffer.alloc(0), keepBytes: 0, repair: false, needsNewline: false };
    let raw: Buffer;
    await this.hasProviderTranscript(id);
    try { raw = await readFile(this.journalFile(id)); }
    catch (error) { if (absent(error)) return { missing: true, events: [], raw: Buffer.alloc(0), keepBytes: 0, repair: false, needsNewline: false }; throw this.problem(id, error); }
    let text: string, partialUtf8 = false;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); }
    catch (error) {
      const start = utf8TailStart(raw);
      if (start === null) throw this.problem(id, error, "The transcript contains damaged text bytes. Preserve its source for recovery.");
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw.subarray(0, start));
        if (!utf8StringPosition(text)) throw new Error("truncated UTF-8 outside a JSON string");
        partialUtf8 = true;
      }
      catch (prefixError) { throw this.problem(id, prefixError, "The transcript contains damaged interior text bytes. Preserve its source for recovery."); }
    }
    const lines = text.split("\n"), events: StoredEvent[] = [];
    let offset = 0;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!, bytes = Buffer.byteLength(line) + (index < lines.length - 1 ? 1 : 0);
      if (!line.trim()) { offset += bytes; continue; }
      let event: StoredEvent | undefined, tailStart: number | undefined;
      try { event = JSON.parse(line) as StoredEvent; }
      catch (error) {
        if (index === lines.length - 1) {
          const prefix = line.replace(/\0+$/, "");
          if (prefix !== line && prefix.trim()) {
            try { event = JSON.parse(prefix) as StoredEvent; tailStart = offset + Buffer.byteLength(prefix); } catch { /* Only the valid prefix grammar below permits repair. */ }
          }
          if (!event && incompleteTail(line))
            return { events, raw, keepBytes: offset, repair: true, needsNewline: offset > 0 && raw[offset - 1] !== 10 };
        }
        if (!event) throw this.problem(id, error, "This conversation contains an invalid interior or unproven journal record. Preserve its source for recovery.");
      }
      if (partialUtf8 && index === lines.length - 1) throw this.problem(id, new Error("unproven UTF-8 tail"));
      if (!event || !Number.isSafeInteger(event.seq) || event.seq < 1 || typeof event.type !== "string" || !event.type || typeof event.ts !== "string"
        || event.seq <= (events.at(-1)?.seq ?? 0))
        throw this.problem(id, new Error("invalid event sequence"), "This conversation has conflicting or invalid transcript identities. Preserve its source for recovery.");
      events.push(event); offset += bytes;
      if (tailStart !== undefined) return { events, raw, keepBytes: tailStart, repair: true, needsNewline: true };
    }
    if (partialUtf8) throw this.problem(id, new Error("unproven UTF-8 tail"));
    return { events, raw, keepBytes: raw.length, repair: false, needsNewline: raw.length > 0 && raw.at(-1) !== 10 };
  }
  /** Parsed records for reads. The cache is valid only for the exact physical generation it was read from. */
  private async transcriptEvents(id: string): Promise<StoredEvent[]> {
    if (await this.deleted(id)) return [];
    await this.hasProviderTranscript(id);
    const target = this.journalFile(id);
    let before: BigIntStats;
    try { before = await lstat(target, { bigint: true }); }
    catch (error) { if (absent(error)) return []; throw this.problem(id, error); }
    const generation = attachmentGeneration(before), cached = this.eventCache.get(id);
    if (cached?.generation === generation) { this.eventCache.delete(id); this.eventCache.set(id, cached); return cached.events; }
    this.eventCache.delete(id);
    const journal = await this.journal(id);
    let after: BigIntStats;
    try { after = await lstat(target, { bigint: true }); } catch (error) { throw this.problem(id, error); }
    if (!journal.repair && attachmentGeneration(after) === generation) {
      this.eventCache.set(id, { generation, events: journal.events });
      if (this.eventCache.size > MAX_CACHED_TRANSCRIPTS) this.eventCache.delete(this.eventCache.keys().next().value!);
    }
    return journal.events;
  }
  async eventHighWater(id: string): Promise<number> { return this.serialize(id, async () => (await this.journalTail(id)).high); }
  async appendEvent(id: string, event: StoredEvent, allocation?: { after: number }): Promise<void> {
    await this.serialize(id, async () => {
      const journal = await this.journalTail(id), high = journal.high;
      let checkpoint: SessionRecord;
      try {
        checkpoint = JSON.parse(await readFile(path.join(this.sessionDir(id), "record.json"), "utf8")) as SessionRecord;
        if (!checkpoint || checkpoint.id !== id || !Number.isSafeInteger(checkpoint.lastEventSeq) || checkpoint.lastEventSeq < 0) throw new Error("invalid source checkpoint");
      } catch (error) { throw this.problem(id, error); }
      const pendingOutbox = checkpoint.appContextEvent;
      const completingOutbox = !allocation && checkpoint.lastEventSeq === high + 1 && pendingOutbox?.seq === checkpoint.lastEventSeq
        && JSON.stringify(pendingOutbox) === JSON.stringify(event);
      if (checkpoint.lastEventSeq > high && !completingOutbox)
        throw this.problem(id, new Error("checkpoint exceeds retained transcript"), "The checkpoint references missing transcript input. Preserve this conversation for recovery.");
      if (allocation) event.seq = Math.max(high, allocation.after) + 1;
      const encoded = JSON.stringify(event), appended = JSON.parse(encoded) as StoredEvent;
      if (!Number.isSafeInteger(appended.seq) || appended.seq <= high || appended.seq !== event.seq
        || typeof appended.type !== "string" || !appended.type || typeof appended.ts !== "string")
        throw this.problem(id, new Error("event sequence conflict"));
      const target = this.journalFile(id);
      if (journal.repair) {
        const repair = journal.repair, recovery = path.join(this.sessionDir(id), "recovery"); await durableMkdir(recovery);
        await durableWriteFile(path.join(recovery, `events-tail-${randomUUID()}.bin`), repair.raw.subarray(repair.keepBytes));
        await durableWriteFile(target, repair.raw.subarray(0, repair.keepBytes));
      }
      const content = `${journal.needsNewline ? "\n" : ""}${encoded}\n`;
      await durableAppendFile(target, content);
      try {
        const after = await lstat(target, { bigint: true }), bytes = (journal.repair?.keepBytes ?? journal.bytes) + Buffer.byteLength(content);
        if (!after.isFile() || after.isSymbolicLink() || after.size !== BigInt(bytes)
          || !journal.repair && journal.identity && fileIdentity(after) !== journal.identity)
          throw new Error("transcript changed during durable append");
        const lastUserPromptAt = latestUserPromptAt(journal.lastUserPromptAt, promptTime(appended));
        this.rememberJournalTail(id, { high: appended.seq, bytes, lastUserPromptAt, needsNewline: false, generation: attachmentGeneration(after), identity: fileIdentity(after) });
        const cached = this.eventCache.get(id);
        if (cached && !journal.repair && cached.generation === journal.generation) {
          cached.events.push(appended); cached.generation = attachmentGeneration(after);
        } else this.eventCache.delete(id);
      } catch (error) { throw new DurableWriteError(target, error); }
    }, true);
    this.changed(id);
  }
  async readEvents(id: string, afterSeq = 0): Promise<StoredEvent[]> {
    return this.serialize(id, async () => {
      if (await this.deleted(id)) return [];
      const events = await this.transcriptEvents(id);
      // Content recovery records can target an earlier message, so a resumed read folds the complete transcript.
      const result = !events.length || events.at(-1)!.seq <= afterSeq ? [] : applyProviderHistoryContent(events).filter(event => event.seq > afterSeq);
      const cached = this.eventCache.get(id);
      if (afterSeq === 0 && cached?.events === events) this.transcriptGenerations.set(result, cached.generation);
      return result;
    });
  }
  async readSuggestionEvents(id: string): Promise<StoredEvent[]> {
    return this.serialize(id, async () => {
      if (await this.deleted(id)) return [];
      return (await this.transcriptEvents(id)).filter(event => event.type === "prompt_suggestion_created" || event.type === "prompt_suggestion_resolved");
    });
  }

  async readHistoryPage(id: string, before: number | null, window: TranscriptWindow, opening?: OpeningHistory): Promise<TranscriptPage> {
    return this.serialize(id, async () => {
      if (await this.deleted(id)) return { events: [], before: null };
      const events = applyProviderHistoryContent(await this.transcriptEvents(id));
      return transcriptPage(events, window, before, opening);
    });
  }

  async deleteSession(id: string): Promise<void> {
    await this.serialize(id, async () => {
      this.journalTails.delete(id); this.recordOwners.delete(id); this.eventCache.delete(id); this.unsupported.delete(id);
      await durableMkdir(this.deletionRoot());
      this.tombstones.delete(id);
      if (!await this.deleted(id)) await durableCreateFile(path.join(this.deletionRoot(), id + ".json"), JSON.stringify({ version: 1, sessionId: id }));
      this.tombstones.delete(id);
      try {
        await this.removeWorkspace(id);
        const inboxRoot = path.join(this.dataDir, "provider-history-inbox");
        await rm(path.join(inboxRoot, id), { recursive: true, force: true });
        try { await syncDirectory(inboxRoot); } catch (error) { if (!absent(error)) throw error; }
        await rm(this.sessionDir(id), { recursive: true, force: true });
        try { await syncDirectory(this.sessionsRoot()); } catch (error) { if (!absent(error)) throw error; }
        if (this.workspaceRoot) {
          try { await syncDirectory(path.join(this.workspaceRoot, "sessions")); } catch (error) { if (!absent(error)) throw error; }
        }
      } catch (error) { throw new DurableWriteError(this.sessionDir(id), error); }
    }, true, true);
    this.issues.delete(id); await this.changed(id, true);
  }
}
