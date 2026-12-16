"use client";

import type { AgentConnection } from "@/lib/agent-connection";
import { appFetch, APP_SESSION_RESTORED } from "@hosty-sdk/app/browser-auth";
import { openEventStream } from "./event-stream";
import { loadBrowserAgentDefaults, type BrowserAgentDefaults } from "./browser-agent-preferences";
import type { QuestionAnswers } from "../../../src/agent-providers/decision-identity";
import type { SessionSubagent } from "../../../src/subagents/types";
import type { ExecutorChoice } from "../../../shared/executor-choice";

// App-local requests carry this document's app grant or same-origin cookie.
// MCP delegation requires separate authority on the server.

export type AssistantEvent = {
  child?: SessionSubagent;
  subagents?: SessionSubagent[];
  seq: number;
  ts: string;
  type: string;
  message?: string;
  [key: string]: unknown;
};

export type AssistantQuestion = {
  id?: string;
  allowText?: boolean;
  question: string;
  header: string;
  multiSelect: boolean;
  options: Array<{ id?: string; label: string; description: string; preview?: string }>;
};

export type AssistantSession = {
  recoverableQuestionIds?: string[];
  parentSessionId?: string;
  waitingForProviderCapacity?: true;
  subagents?: SessionSubagent[];
  providerStatusContact?: { runId: string; observedAt: string; reason: "unavailable" | "denied" | "invalid" };
  providerHistoryContact?: { runId: string; observedAt: string; reason: "denied" | "invalid" | "unavailable" };
  workerRun?: { id: string; sequence: number; generation?: string };
  workerRecovery?: { state: "pending" | "completed" };
  stopUnconfirmed?: true;
  storageRecovery?: { state: "required"; code: string; message: string };
  sourceAdmission?: { needsAuthority?: true; clientRequestId?: string; runId?: string; state: "preparing" | "dispatching" };
  sourceAdmissionInFlight?: true;
  agentProfile?: import("../../../src/profiles/types").AgentProfile | null;
  skillIds?: string[];
  profileLocked?: boolean;
  taskExecutionId?: string;
  workspaceAssociation?: { id: string; revision: number } | null;
  developmentWorkspaces?: { state: string; workspaceId?: string | null }[];
  executionSelection?: { model: string | null; reasoningEffort: string | null };
  selectionRevision?: number;
  appCreations?: { input: Record<string, unknown>; state: "pending" | "observed" | "rejected"; prompt?: string }[];
  executionMode?: "native" | "docker";
  handoffDraft?: { text: string; attachments: StoredAttachment[] };
  handoffDispatch?: { id: string; state: string; error?: string };
  id: string;
  connectionId?: string;
  connectionRevision?: string | number;
  connectionIdentity?: string;
  harnessKind?: "agent" | "claude" | "codex" | "ollama";
  providerLocked?: boolean;
  title: string | null;
  status: string;
  createdAt: string;
  updatedAt?: string;
  lastUserPromptAt?: string | null;
  lastEventSeq?: number;
  createdBy?: string;
  appIds?: string[];
  appContextRevision?: number;
  contextApps?: ContextApp[];
};

export type HarnessHealth = {
  name: string;
  available: boolean;
  reason?: string;
  /** Absent on an older gateway; treated as "cannot", so nothing is over-promised. */
  capabilities?: { appContext?: boolean; questions?: boolean; liveReconfigure?: boolean; denyReason?: boolean };
};

export type ContextApp = { id: string; displayName: string; available: boolean; runtimeState?: string; icon?: string; iconUrl?: string };
export class AssistantApiError extends Error {
  constructor(public readonly code: string | undefined, message: string, public readonly status?: number) { super(message); }
}
export async function listContextApps(search = "", offset = 0): Promise<{ apps: ContextApp[]; nextOffset: number | null }> {
  return (await call(`/session-apps?search=${encodeURIComponent(search)}&offset=${offset}`)).json();
}
export async function selectedContextApps(ids: string[], signal?: AbortSignal): Promise<ContextApp[]> {
  if (!ids.length) return [];
  return ((await (await call(`/session-apps?ids=${encodeURIComponent(ids.join(","))}`, { signal })).json()) as { apps: ContextApp[] }).apps;
}
export async function setSessionApps(id: string, appIds: string[], expectedRevision: number): Promise<AssistantSession> {
  return (await call(`/sessions/${encodeURIComponent(id)}/apps`, { method: "PUT", body: JSON.stringify({ appIds, expectedRevision }) })).json();
}

/** Terminal for a stream: retrying cannot fix a revoked role or a session that is gone. */
const TERMINAL_STREAM_STATUSES = new Set([401, 403, 404, 410]);

/** Same-origin app identity; the server obtains any MCP delegation without exposing it to script. */
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await appFetch(`/api${path}`, {
    ...init,
    headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { message?: string; code?: string } | null;
    throw new AssistantApiError(body?.code, body?.message || `Request failed (${response.status}).`, response.status);
  }
  return response;
}

export async function getHealth(sessionId?: string, signal?: AbortSignal): Promise<HarnessHealth> {
  // The route answers an envelope; the harness is the part that matters here.
  const body = (await (await call(sessionId ? `/health?sessionId=${encodeURIComponent(sessionId)}` : "/health", { signal })).json()) as { harness: HarnessHealth };
  return body.harness;
}

/** The display name behind each MCP server name, so a transcript can say "Media Server". */
export async function listAppNames(): Promise<Record<string, string>> {
  const body = (await (await call("/apps")).json()) as { apps?: Array<{ server: string; displayName: string }> };
  return Object.fromEntries((body.apps ?? []).map((app) => [app.server, app.displayName]));
}

export async function listSessions(signal?: AbortSignal): Promise<AssistantSession[]> {
  const body = (await (await call("/sessions", { cache: "no-store", signal })).json()) as { sessions?: AssistantSession[] };
  return body.sessions ?? [];
}

export type StorageRecoveryIssue = { sessionId: string; code: string; message: string };
export type StorageRecoveryReport = { issues: StorageRecoveryIssue[]; projectionIssues?: StorageRecoveryIssue[] };
/** Missing on older Harness versions; unavailable status is never interpreted as an empty inventory. */
export async function getStorageRecovery(signal?: AbortSignal): Promise<StorageRecoveryReport | null> {
  let response: Response;
  try { response = await call("/storage-recovery", { cache: "no-store", signal }); }
  catch (error) {
    if (error instanceof AssistantApiError && [404, 405, 501].includes(error.status ?? 0)) return null;
    throw error;
  }
  const value = await response.json() as Partial<StorageRecoveryReport> | null;
  const readIssues = (items: unknown): StorageRecoveryIssue[] => {
    if (!Array.isArray(items)) throw new AssistantApiError("invalid_storage_recovery", "Storage recovery status could not be verified.");
    return items.slice(0, 50).map(item => {
      if (!item || typeof item.sessionId !== "string" || !/^[a-zA-Z0-9-]{1,256}$/.test(item.sessionId)
        || typeof item.code !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(item.code) || typeof item.message !== "string")
        throw new AssistantApiError("invalid_storage_recovery", "Storage recovery status could not be verified.");
      return { sessionId: item.sessionId, code: item.code, message: item.message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 500) };
    });
  };
  return { issues: readIssues(value?.issues), ...(value?.projectionIssues === undefined ? {} : { projectionIssues: readIssues(value.projectionIssues) }) };
}

export async function createWorkspaceSession(input: { workspaceId: string; requestId: string; expectedRevision: number }): Promise<AssistantSession> {
  return (await call("/workspace-sessions", { method: "POST", body: JSON.stringify({ ...input, browserDefaults: await loadBrowserAgentDefaults() }) })).json();
}
export async function refreshProviderHistory(id: string): Promise<void> {
  await call(`/sessions/${encodeURIComponent(id)}/history/refresh`, { method: "POST" });
}
export async function createSession(input: { profileId?: string | null; profileRevision?: number; connectionId?: string; title?: string; context?: Record<string, string>; appIds?: string[]; clientRequestId?: string;
  executionSelection?: NonNullable<AssistantSession["executionSelection"]>; browserDefaults?: BrowserAgentDefaults } = {}): Promise<AssistantSession> {
  return (await call("/sessions", { method: "POST", body: JSON.stringify({ ...input, browserDefaults: input.browserDefaults ?? await loadBrowserAgentDefaults() }) })).json() as Promise<AssistantSession>;
}

/** Renames a session. An empty title clears the name, and the next message derives one again. */
export async function renameSession(sessionId: string, title: string): Promise<AssistantSession> {
  return (
    await call(`/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    })
  ).json() as Promise<AssistantSession>;
}

/** Deletes a session and everything it kept: its record, its transcript, and any run still going. */
export async function deleteSession(sessionId: string, signal?: AbortSignal): Promise<void> {
  await call(`/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE", signal });
}

export async function getSession(sessionId: string, signal?: AbortSignal): Promise<AssistantSession> {
  return (await call(`/sessions/${encodeURIComponent(sessionId)}`, { cache: "no-store", signal })).json() as Promise<AssistantSession>;
}

export type MessageReceipt = { clientRequestId: string; state: "accepted" | "unknown" | "rejected"; eventSeq?: number; error?: { code: string; message: string } };
function readMessageReceipt(value: unknown, requestId: string): MessageReceipt {
  const receipt = value as MessageReceipt | null;
  if (!receipt || receipt.clientRequestId !== requestId || !["accepted", "unknown", "rejected"].includes(receipt.state))
    throw new AssistantApiError("message_outcome_unknown", "The send outcome could not be verified. Check its status before sending again.");
  return receipt;
}
export async function getMessageReceipt(sessionId: string, requestId: string): Promise<MessageReceipt> {
  return readMessageReceipt(await (await call(`/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(requestId)}`, { cache: "no-store" })).json(), requestId);
}
export async function postMessage(sessionId: string, text: string, attachments: string[] = [], appContextRevision = 0, withoutAppDetails = false, selectionRevision = 0, clientRequestId?: string, promptSuggestions?: boolean, executorChange?: ExecutorChoice): Promise<MessageReceipt | void> {
  const response = await call(`/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ text, attachments, appContextRevision, withoutAppDetails, selectionRevision, ...(promptSuggestions === true ? { promptSuggestions: true } : {}), ...(clientRequestId ? { clientRequestId } : {}), ...(executorChange ? { executorChange } : {}) }),
  });
  if (clientRequestId) return readMessageReceipt(await response.json(), clientRequestId);
}

export async function getSuggestionPreference(): Promise<{ enabled: boolean; revision: number }> {
  return (await call("/preferences/prompt-suggestions", { cache: "no-store" })).json();
}
export async function setSuggestionPreference(enabled: boolean, revision: number): Promise<{ enabled: boolean; revision: number }> {
  return (await call("/preferences/prompt-suggestions", { method: "PUT", body: JSON.stringify({ enabled, revision }) })).json();
}
export async function resolvePromptSuggestion(sessionId: string, suggestionId: string, input: { requestId: string; expectedRevision: number; action: "selected-for-draft" | "dismissed" }): Promise<import("./prompt-suggestions").PromptSuggestion> {
  return (await call(`/sessions/${encodeURIComponent(sessionId)}/suggestions/${encodeURIComponent(suggestionId)}/actions`, { method: "POST", body: JSON.stringify(input) })).json();
}
export async function getPromptSuggestions(sessionId: string): Promise<import("./prompt-suggestions").PromptSuggestion[]> {
  return (await call(`/sessions/${encodeURIComponent(sessionId)}/suggestions`)).json();
}

export type StoredAttachment = { name: string; size: number; displayName?: string };

/**
 * Hands the gateway a file for this session. The body is the file itself — no multipart, no
 * encoding — with the operator's name for it in the path; what comes back is the stored name, which
 * may differ (sanitised, de-duplicated) and is the one a message refers to.
 */
export async function uploadAttachment(sessionId: string, file: File): Promise<StoredAttachment> {
  const response = await call(
    `/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(file.name)}`,
    {
      method: "PUT",
      body: file,
      // `call` labels any body as JSON; this one is bytes.
      headers: { "content-type": "application/octet-stream" },
    },
  );
  return ((await response.json()) as { attachment: StoredAttachment }).attachment;
}

/** Decides a pending approval. A deny may carry the operator's reason, which reaches the model. */
export async function resolveApproval(
  sessionId: string,
  approvalId: string,
  decision: "allow" | "deny",
  message?: string,
): Promise<void> {
  await call(`/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`, {
    method: "POST",
    body: JSON.stringify({ decision, ...(message ? { message } : {}) }),
  });
}

/**
 * Answers use stable question/option IDs when supplied by the provider. Legacy text keys remain valid.
 */
export async function resolveQuestion(
  sessionId: string,
  questionId: string,
  answers: QuestionAnswers,
): Promise<void> {
  await call(`/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}`, {
    method: "POST",
    body: JSON.stringify({ answers }),
  });
}

export async function resumeSavedQuestion(sessionId: string, questionId: string): Promise<void> {
  await call(`/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}`, {
    method: "POST", body: JSON.stringify({ resumeSaved: true }),
  });
}

export async function cancelSession(sessionId: string): Promise<void> {
  await call(`/sessions/${encodeURIComponent(sessionId)}/cancel`, { method: "POST", body: JSON.stringify({}) });
}

/**
 * Follows one session's event log until aborted.
 *
 * Resumes from a sequence cursor rather than replaying: a dropped connection reattaches where it
 * left off, which is what makes the hourly bound the gateway puts on a cookie-authenticated stream
 * invisible to the operator. A torn frame is dropped for the same reason — the cursor heals it.
 */
export type StreamConnection = "connecting" | "connected" | "reconnecting" | "disconnected";

export type ConversationHistoryPage = { events: AssistantEvent[]; before: number | null };

export async function getConversationHistoryPage(sessionId: string, before: number, signal: AbortSignal): Promise<ConversationHistoryPage> {
  const search = new URLSearchParams({ before: String(before), limit: "100" });
  return (await call("/sessions/" + encodeURIComponent(sessionId) + "/history-page?" + search, { signal })).json();
}

const TRANSIENT_CONVERSATION_EVENTS = new Set([
  "conversation_history_window", "session_activity", "session_suggestion", "session_message_queue", "assistant_delta",
]);

export function conversationEventCursor(event: AssistantEvent): number {
  if (event.transient === true || TRANSIENT_CONVERSATION_EVENTS.has(event.type)) return 0;
  const cursor = event.type === "session_status" && typeof event.replayAfter === "number" ? event.replayAfter : event.seq;
  return Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
}

export async function streamEvents(
  sessionId: string,
  onEvent: (event: AssistantEvent) => void,
  signal: AbortSignal,
  onConnection?: (state: StreamConnection) => void,
  history?: { after: number; recent: number | "turn" },
): Promise<void> {
  let lastSeq = history?.after ?? 0;
  let identityRevision = 0;
  let expiredRevision: number | undefined;
  const identity = typeof window === "undefined" ? undefined : window;
  const page = typeof document === "undefined" ? undefined : document;
  let attempt: AbortController | undefined;
  let wake: (() => void) | undefined;
  const visible = () => page?.visibilityState !== "hidden";
  const readable = () => visible() && (expiredRevision === undefined || identityRevision > expiredRevision);
  const restored = () => { identityRevision++; wake?.(); };
  const visibility = () => {
    if (!visible()) attempt?.abort();
    wake?.();
  };
  const aborted = () => { attempt?.abort(); wake?.(); };
  // Both waits can be interrupted without retaining a timer or a document listener per retry.
  const wait = (delay?: number) => new Promise<void>(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      if (wake === finish) wake = undefined;
      resolve();
    };
    wake = finish;
    if (signal.aborted || (delay === undefined ? readable() : !readable())) finish();
    else if (delay !== undefined) timer = setTimeout(finish, delay);
  });
  page?.addEventListener("visibilitychange", visibility);
  identity?.addEventListener(APP_SESSION_RESTORED, restored);
  signal.addEventListener("abort", aborted);
  try {
    onConnection?.("connecting");
    // Keep the cursor and mounted conversation while a background tab releases its connection.
    // Resuming replays only missed durable events, followed by the authoritative current status.
    while (!signal.aborted) {
      if (!readable()) { await wait(); continue; }
      if (expiredRevision !== undefined) { expiredRevision = undefined; onConnection?.("reconnecting"); }
      const startedIdentityRevision = identityRevision;
      const current = new AbortController(); attempt = current;
      let response: Response | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let cancellation: Promise<void> | undefined;
      const cancelReader = () => cancellation ??= reader?.cancel().catch(() => {}) ?? Promise.resolve();
      const cancelRead = () => { void cancelReader(); };
      try {
        const search = new URLSearchParams({ after: String(lastSeq) });
        if (lastSeq === 0 && history) search.set("recent", String(history.recent));
        response = await openEventStream(
          "/api/sessions/" + encodeURIComponent(sessionId) + "/events?" + search,
          { signal: current.signal },
        );
        if (current.signal.aborted || signal.aborted || !visible()) continue;
        if (response.status === 401 && identity) {
          // The coordinator owns sign-in. Resume this read only after it validates the same
          // actor; never turn an expired credential into a new conversation or mutation replay.
          expiredRevision = startedIdentityRevision;
          onConnection?.("disconnected");
          continue;
        }
        if (TERMINAL_STREAM_STATUSES.has(response.status)) {
          onConnection?.("disconnected");
          // A terminal authority refusal never retries or changes the selected conversation.
          onEvent({
            seq: -1,
            ts: new Date().toISOString(),
            type: "error",
            message: `The event stream ended (${response.status}) — the session may be gone or access was revoked. Start a new session.`,
          });
          return;
        }
        if (!response.ok || !response.body) throw new Error(`stream failed (${response.status})`);

        reader = response.body.getReader();
        current.signal.addEventListener("abort", cancelRead, { once: true });
        if (current.signal.aborted) cancelRead();
        const decoder = new TextDecoder();
        let buffer = "";
        let windowStart = 0;
        const openingContext: AssistantEvent[] = [];
        while (!current.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          // SSE frames are separated by a blank line; heartbeats are comment lines (":hb").
          while (!current.signal.aborted) {
            const boundary = buffer.indexOf("\n\n");
            if (boundary < 0) break;
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = frame.split("\n").filter(line => line.startsWith("data: "))
              .map(line => line.slice("data: ".length)).join("\n");
            if (!data) continue;
            try {
              const event = JSON.parse(data) as AssistantEvent;
              if (event.type === "conversation_history_window") windowStart = Number(event.before) || 0;
              else if (windowStart && event.seq > 0 && event.seq < windowStart) {
                // Earlier pending decisions/context precede the contiguous opening window. Resuming
                // from one of them would replay the intervening older turns after a disconnect.
                openingContext.push(event);
                continue;
              } else if (windowStart) {
                for (const context of openingContext) onEvent(context);
                openingContext.length = 0;
                windowStart = 0;
              }
              onEvent(event);
              lastSeq = Math.max(lastSeq, conversationEventCursor(event));
              // Replay is historical until the server reports its authoritative current status.
              if (event.type === "session_status" && event.historical !== true) onConnection?.("connected");
              if (event.type === "session_deleted") { onConnection?.("disconnected"); return; }
            } catch {
              // A torn frame is dropped; the seq cursor makes the reconnect self-healing.
            }
          }
        }
      } catch {
        if (signal.aborted) return;
      } finally {
        current.signal.removeEventListener("abort", cancelRead);
        if (reader) { await cancelReader(); reader.releaseLock(); }
        else await response?.body?.cancel().catch(() => {});
        if (attempt === current) attempt = undefined;
      }
      if (signal.aborted) return;
      onConnection?.("reconnecting");
      // Visibility restoration resumes immediately; only an actual transport failure backs off.
      if (!current.signal.aborted && visible()) await wait(2_000);
    }
  } finally {
    page?.removeEventListener("visibilitychange", visibility);
    identity?.removeEventListener(APP_SESSION_RESTORED, restored);
    signal.removeEventListener("abort", aborted);
    attempt?.abort(); wake?.();
  }
}

export async function listAgentConnections(): Promise<{ connections: AgentConnection[]; defaultId: string | null }> {
  return (await call("/connections")).json();
}
export async function setSessionProvider(id: string, connectionId: string, confirmLegacy = false, expectedRevision?: number): Promise<AssistantSession> {
  return (await call(`/sessions/${encodeURIComponent(id)}/provider`, { method: "PUT", body: JSON.stringify({ connectionId, confirmLegacy, expectedRevision }) })).json();
}
export async function authorizePendingMessage(id: string, clientRequestId: string): Promise<void> {
  await call("/sessions/" + encodeURIComponent(id) + "/authorize-pending", { method: "POST", body: JSON.stringify({ clientRequestId }) });
}

export async function stopSession(id: string): Promise<void> {
  await call(`/sessions/${encodeURIComponent(id)}/cancel`, { method: "POST" });
}

/** Retry the same accepted dispatch; this never creates a new request or conversation. */
export async function retryHandoff(id: string): Promise<AssistantSession> {
  const session = await getSession(id);
  const creation = session.appCreations?.find(o => o.input.requestId === session.handoffDispatch?.id);
  if (creation?.prompt) return dispatchAppCreation(id, String(creation.input.requestId), creation.prompt);
  const record = await (await call(`/assistant/v1/handoffs/${encodeURIComponent(id)}`)).json() as { attachments: { attachmentId: string }[] };
  await call(`/assistant/v1/handoffs/${encodeURIComponent(id)}/finalize`, { method: "POST", body: JSON.stringify({ attachmentIds: record.attachments.map(a => a.attachmentId) }) });
  return getSession(id);
}

export type Workspace = {
  id: string; path: string; repository: string; branch: string; state: string; originalBase: string;
  targetBranch: string; leases: string[]; apps: { appId: string; subpath?: string | null }[];
  pullRequests: string[]; operations: { id: string; state: string; error?: string }[];
  observation?: { state: string; at: string; head?: string; ahead?: number; behind?: number; error?: string;
    sessionFiles?: string[]; local?: { files: { path: string; status: string }[] } };
};
export async function workspaceAction<T>(sessionId: string, action: string, input: Record<string, unknown> = {}): Promise<T> {
  return (await call(`/sessions/${encodeURIComponent(sessionId)}/workspaces`, { method: "POST", body: JSON.stringify({ ...input, action }) })).json();
}

export interface Publication {
  workspaceId: string; repository: string; branch: string; targetBranch: string; number?: number; url?: string;
  outcome?: string; completedAt?: string; cleanupRequested: boolean; dependencies: string[];
  observation?: { at: string; state: string; head?: string; mergeCommit?: string; draft: boolean; mergeState?: string;
    reviewDecision?: string; unresolvedThreads: number; complete: boolean; checks?: { name: string; state: string }[]; error?: string };
  history: { number: number; url: string }[];
  operations: { id: string; kind: string; state: string; error?: string }[];
}

export async function dispatchAppCreation(sessionId: string, requestId: string, prompt: string): Promise<AssistantSession> {
  return (await call("/sessions/" + encodeURIComponent(sessionId) + "/app-creations/dispatch", {
    method: "POST", body: JSON.stringify({ requestId, prompt }),
  })).json() as Promise<AssistantSession>;
}

export type ModelCatalog = { revision: string; defaultModel?: string; models: { id: string; label: string; unavailableReason?: string; defaultEffort?: string; efforts: { id: string; label: string }[] }[] };
export type SessionContextOptions = {
  connections: { id: string; name: string; available?: boolean; reason?: string; canResume?: boolean; bindingRevision?: string }[];
  currentConnectionId: string | null;
  selectionRevision: number;
  blockedReason?: string;
};
export type SessionContextRequest = {
  requestId: string; expectedRevision: number; connectionId: string; expectedBinding: string;
  model: string | null; reasoningEffort: string | null; mode: "fresh" | "resume";
};
export type ExecutorOptions = { blockedReason: string | null; selectionRevision: number; replySeq?: number };
export async function getExecutorOptions(id: string): Promise<ExecutorOptions> {
  return (await call(`/sessions/${encodeURIComponent(id)}/executor-options`, { cache: "no-store" })).json();
}
export async function getSessionContextOptions(id: string): Promise<SessionContextOptions> {
  return (await call(`/sessions/${encodeURIComponent(id)}/context-options`, { cache: "no-store" })).json();
}
export async function changeSessionContext(id: string, input: SessionContextRequest): Promise<AssistantSession> {
  return (await call(`/sessions/${encodeURIComponent(id)}/context`, { method: "POST", body: JSON.stringify(input) })).json();
}
export async function getSessionModels(id: string): Promise<ModelCatalog> {
  return (await call(`/sessions/${encodeURIComponent(id)}/models`, { cache: "no-store" })).json() as Promise<ModelCatalog>;
}
export async function setSessionModel(id: string, selection: NonNullable<AssistantSession["executionSelection"]>, expectedRevision: number): Promise<AssistantSession> {
  return (await call(`/sessions/${encodeURIComponent(id)}/model`, { method: "PUT", body: JSON.stringify({ selection, expectedRevision }) })).json() as Promise<AssistantSession>;
}
