import { transcriptDecisionId } from "../agent-providers/decision-identity.js";
import type { StoredEvent } from "./store.js";
import type { AgentAuthorizationRequest, AgentProviderRef } from "@hosty-sdk/app/agent";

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
