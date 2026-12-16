import { transcriptDecisionId } from "../agent-providers/decision-identity.js";
import type { StoredEvent } from "./store.js";
import type { AgentAuthorizationRequest, AgentProviderRef } from "@hosty-sdk/app/agent";

export const MAX_TRANSCRIPT_PAGE_SIZE = 200;
const TRANSCRIPT_PAGE_BYTES = 2 * 1024 * 1024;
export type TranscriptWindow = number | "turn";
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

export function parseTranscriptWindow(value?: string | null): TranscriptWindow | undefined {
  if (value === "turn") return value;
  if (value && /^[1-9]\d{0,2}$/.test(value) && Number(value) <= MAX_TRANSCRIPT_PAGE_SIZE) return Number(value);
}

export function isUserPrompt(event: StoredEvent): boolean {
  if (event.type !== "user_message") return false;
  if (typeof event.lastUserPromptAt === "string" || event.queuedPrompt === true) return true;
  // Older journals also represented coordinator continuations as user messages.
  return !event.feedback && event.text !== "Continue the task with its saved child results."
    && event.text !== "Continue with the saved answer.";
}

export function transcriptPage(events: readonly StoredEvent[], window: TranscriptWindow, before: number | null = null, opening?: OpeningHistory): TranscriptPage {
  const end = before === null ? events.length : events.findLastIndex(event => event.seq < before) + 1;
  let start = end;
  if (window === "turn") {
    for (let i = end - 1; i >= 0; i--) {
      const event = events[i]!;
      if (event.type === "subagent_assignment" || isUserPrompt(event)) { start = i; break; }
    }
  }
  if (start === end) {
    const limit = window === "turn" ? 100 : window;
    let bytes = 0;
    while (start > 0 && end - start < limit) {
      const size = Buffer.byteLength(JSON.stringify(events[start - 1]));
      if (start < end && bytes + size > TRANSCRIPT_PAGE_BYTES) break;
      bytes += size;
      start--;
    }
  }
  const recent = events.slice(start, end);
  return {
    events: opening && start > 0 ? openingTranscriptEvents(events, start, recent, opening) : recent,
    before: start > 0 ? recent[0]!.seq : null,
  };
}

/** A recent window also carries earlier attachment metadata, context and still-pending controls. */
function openingTranscriptEvents(events: readonly StoredEvent[], start: number, recent: StoredEvent[], options: OpeningHistory): StoredEvent[] {
  const approvals = new Set(options.approvalIds), questions = new Set(options.questionIds), waits = new Set(options.decisionWaitIds);
  const attachments = new Set<string>();
  for (const event of recent) if (event.type === "user_message" && Array.isArray(event.attachments)) {
    for (const name of event.attachments) if (typeof name === "string") attachments.add(name);
  }
  let awaitingApproval = options.awaitingApproval && !approvals.size;
  let awaitingQuestion = options.awaitingQuestion && !questions.size && !waits.size;
  let usage = options.includeContextUsage, context = options.includeContextChange;
  const decided = new Set<string>(), support: StoredEvent[] = [];
  const consider = (event: StoredEvent) => {
    if (event.type === "attachment_added" && typeof event.name === "string") return attachments.delete(event.name);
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
  const needsSupport = () => usage || context || awaitingApproval || awaitingQuestion || approvals.size || questions.size || waits.size || attachments.size;
  if (!needsSupport()) return recent;
  for (let i = start - 1; i >= 0; i--) {
    const event = events[i]!;
    if (consider(event)) support.push(event);
    if (!needsSupport()) break;
  }
  return [...support.reverse(), ...recent];
}


/** Exactly-once provider command receipts. Commands are rare, so the file is replaced whole. */
export type CommandReceipts = {
  version: 1;
  authorizations: { key: string; reference: string; request: AgentAuthorizationRequest }[];
  admissions: { runId: string; reference: string }[];
  deliveryOrigins: { runId: string; provider: AgentProviderRef; sessionId: string; admissionRef: string }[];
};

export const emptyCommandReceipts = (): CommandReceipts => ({ version: 1, authorizations: [], admissions: [], deliveryOrigins: [] });

const authorizationKey = (request: AgentAuthorizationRequest) => JSON.stringify([request.method, request.path, request.bodyHash]);

export function decodeCommandReceipts(raw: string): CommandReceipts {
  const value = JSON.parse(raw) as CommandReceipts;
  if (!value || value.version !== 1 || !Array.isArray(value.authorizations) || !Array.isArray(value.admissions) || !Array.isArray(value.deliveryOrigins))
    throw new Error("invalid command receipts");
  return value;
}

/** Record an authorized command; a Start also binds its admission and delivery origin. Returns whether anything changed. */
export function authorizeCommand(receipts: CommandReceipts, request: AgentAuthorizationRequest, reference: string, provider: AgentProviderRef): boolean {
  const key = authorizationKey(request);
  const { operation, method, path, bodyHash, sessionId, runId } = request;
  const stored = { key, reference, request: { operation, method, path, bodyHash, sessionId, runId } as AgentAuthorizationRequest };
  const index = receipts.authorizations.findIndex(item => item.key === key);
  let changed = false;
  if (index < 0) { receipts.authorizations.push(stored); changed = true; }
  else if (receipts.authorizations[index]!.reference !== reference) { receipts.authorizations[index] = stored; changed = true; }
  if (operation === "runs.start" && runId && sessionId) {
    if (!receipts.admissions.some(item => item.runId === runId)) { receipts.admissions.push({ runId, reference }); changed = true; }
    if (!receipts.deliveryOrigins.some(item => item.runId === runId)) {
      receipts.deliveryOrigins.push({ runId, provider, sessionId, admissionRef: reference }); changed = true;
    }
  }
  return changed;
}

export function commandAuthorization(receipts: CommandReceipts, request: AgentAuthorizationRequest) {
  const found = receipts.authorizations.find(item => item.key === authorizationKey(request));
  return found && { reference: found.reference, request: found.request };
}
