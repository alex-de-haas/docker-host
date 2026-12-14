"use client";
import { ProviderUsageIndicator } from "@/components/provider-usage";
import { ContextUsageIndicator } from "@/components/context-usage";
import { applyContextUsage, emptyContextUsage } from "@/lib/context-usage";
import { observedMcpActivity, type McpActivity } from "@/lib/mcp-activity";
import { HostyNavigationBoundary } from "@hosty-sdk/app/react";
import { APP_SESSION_ENDED, APP_SESSION_RESTORED } from "@hosty-sdk/app/browser-auth";
import { currentBrowserUserId } from "@/lib/browser-agent-preferences";
import { SessionAgentSettings, type AgentSettingsNotice } from "@/components/session-agent-settings";
import { useExecutorTarget } from "@/components/session-executor-fields";
import { readExecutorDraft, saveExecutorDraft, useExecutorDraft } from "@/lib/executor-draft";
import { ActionButton } from "@/components/action-feedback";
import { recoveryIssue, SessionExecutionRecovery, type RecoveryIssue } from "@/components/session-execution-recovery";
import { StorageRecoveryNotice } from "@/components/storage-recovery-notice";
import { SessionExecutionIndicator } from "@/components/session-execution-indicator";
import { useHostyUi } from "@hosty-sdk/app/ui/react";
import { AssistantActivity } from "@/components/assistant-activity";
import type { SessionActivity } from "../../../src/harness/activity";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { SpeechInput } from "@/components/speech-input";
import { SessionCredentials } from "@/components/session-credentials";
import { SessionSandboxes } from "@/components/session-sandboxes";
import { SessionWorkspaces } from "@/components/session-workspaces";
import { usePromptSuggestions } from "@/lib/prompt-suggestions";
import { MessageQueue, queueFileLabel } from "@/components/message-queue";
import { useMessageQueue } from "@/lib/use-message-queue";
import { uploadQueueAttachment, type QueueEntry } from "@/lib/message-queue-api";
import { clearEditDraft, composerFileId, listOutbox, listPreservedDrafts, outboxFiles, preserveDraft, readComposerAcceptance, readEditDraft, removeComposerFiles, withOutboxLock,
  removePreservedDraft, restoredFiles, saveEditDraft, type EditDraft, type OutboxEntry, type OutboxFile, type PreservedDraft } from "@/lib/message-outbox";
import { AppMentionInput, type AppMentionInputHandle } from "@/components/app-mention-input";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuCheckboxItem } from "@/components/ui/dropdown-menu";
import { AppContextPicker, type AppContextPickerHandle } from "@/components/app-context-picker";
import { ArrowLeft, History, Loader2, MessageSquarePlus, Paperclip, Plus, Blocks, Send, Sparkles, Square, PanelRight, PanelLeft, Diamond, Pencil, TriangleAlert, CircleAlert, X } from "lucide-react";
import { Toast } from "radix-ui";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { InlineError, StatusBadge } from "@/components/status";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Markdown } from "@/components/markdown";
import { ChatAttachment } from "@/components/chat-attachment";
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent,
  MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { SessionSubagents, ChatLink } from "@/components/session-subagents";
import { sessionSubagentTranscript } from "@/lib/session-subagents";
import { orderedHistory, transcriptItems } from "@/lib/transcript-items";
import { nativeAgentTranscript, nativeAgentKey, nativeAgentStatus, nativeSource, receiveTranscriptText, emptyTranscriptStreams } from "@/lib/native-subagents";
import { NativeSubagents } from "./native-subagents";
import { feedbackCardForEvent, useFeedbackTranscript } from "@/lib/feedback-transcript";
import { resolveTranscriptReview, type TranscriptReviewReference } from "@/lib/transcript-edits";
import { InputGroup, InputGroupAddon } from "@/components/ui/input-group";
import { useWorkspaceSessionActions } from "@/lib/use-workspace-session-actions";
import { rememberWorkspaceSession, rememberedWorkspaceSession, workspaceActivityStatus, workspaceSessionIds } from "@/lib/workspace-navigation";
import { readWorkSelection, rememberWorkSelection } from "@/lib/work-selection";
import { ColumnResizeHandle } from "@/components/column-resize-handle";
import { COLUMN_DEFAULTS, COLUMN_MIN, useConversationColumns } from "@/lib/use-conversation-columns";
import { DevelopmentNavigation, WorkspaceDeletionFailures } from "@/components/development-navigation";
import { CreateApp } from "@/components/create-app";
import { RetainedWorkspacePane, useNarrowWorkspace } from "@/components/retained-workspace-pane";
import { WorkspaceReview, type ReviewChoice } from "@/components/workspace-review";
import type { DevelopmentWorkspace, Worktree } from "@/lib/development-api";
import { WorkspaceDetails } from "@/components/workspace-details";
import { useDevelopmentInventory, workflowIsActive } from "@/lib/development-api";
import { SessionList, SessionTitleInput, type SessionListStatus } from "@/components/session-list";
import { hasMessageContent, indexAttachments, takeChosenFiles, takePastedImages } from "@/lib/attachments";
import { approvalDecisions, cancelledQuestions, questionAnswers, transcriptDecisionId, ToolActivity, TranscriptEvent } from "@/components/transcript";
import type { QuestionAnswers } from "../../../src/agent-providers/decision-identity";
import { retryHandoff } from "@/lib/assistant-api";
import { deleteAndReconcileSession } from "@/lib/session-deletion";
import { useWorkspaceDeletion } from "@/lib/workspace-deletion";
import { composeAskDraft } from "@/lib/ask-draft";
import { clearDraft, clearDraftFileSelection, draftStorageText, pruneDrafts, readDraft, readDraftAttachments, readDraftFileSelection,
  writeDraft, writeDraftAttachments } from "@/lib/draft-store";
import { claimPendingSend, dispatchPendingSend, forgetPendingSend, isMessageAdmissionRejection, readPendingSend, PENDING_SEND_PREFIX, PENDING_SEND_CHANGED, withPendingSendLock, retryPendingSend, type PendingSend } from "@/lib/pending-send";
import { useSessionListRefresh } from "@/lib/use-session-list-refresh";
import { activityTime, lastSeenStatus, lastSeenText, latestUserPromptAt, orderSessions, publishAttention, waitingCount, waitingForProviderCapacity } from "@/lib/attention";
import {
  createSession,
  AssistantApiError,
  getMessageReceipt,
  getHealth,
  getExecutorOptions,
  getConversationHistoryPage,
  conversationEventCursor,
  stopSession,
  getSession,
  listAppNames,
  authorizePendingMessage,
  listSessions,
  uploadAttachment,
  type StoredAttachment,
  renameSession,
  resolveApproval,
  resolveQuestion,
  resumeSavedQuestion,
  streamEvents,
  type AssistantEvent,
  type AssistantSession,
  type HarnessHealth,
  type StreamConnection,
} from "@/lib/assistant-api";

// The operator chat, served by the gateway and docked in Shell's right panel.
//
// It used to be a Dialog inside Shell, pinned over the page. Docked, the operator can read the error
// they are asking about while they ask — the close-to-look move that lost drafts is simply gone.
//
// Which session is open lives in storage rather than in the embedder: closing the panel never stops
// the harness run, so a reload that forgot the id would orphan a live run behind a brand-new session.
const SESSION_STORAGE_KEY = "hosty.assistant.session";
const HISTORY_STORAGE_KEY = "hosty.assistant.history";
/** An ask is a prompt fragment, not a payload: anything longer is a page dumping itself into the draft. */
const MAX_ASK_CHARS = 4_000;
const EMPTY_MCP_ACTIVITY: McpActivity = { total: 0, tools: [] };
const EMPTY_COMPOSER_FILES: OutboxFile[] = [];
const HISTORY_CACHE_SIZE = 4;
const HISTORY_CACHE_EVENT_LIMIT = 400;
const HISTORY_CACHE_PAYLOAD_LIMIT = 4 * 1024 * 1024;
const HISTORY_LOAD_THRESHOLD_PX = 96;

type ConversationHistory = {
  id: string;
  owner?: string;
  after: number;
  before: number | null;
  events: AssistantEvent[];
  usage: ReturnType<typeof emptyContextUsage>;
  ready: boolean;
  loadingOlder: boolean;
};
const RECOVERY_NOTICE_CODES = new Set(["storage_uncertain", "storage_unavailable", "provider_admission_unconfirmed", "source_admission_recovery_required"]);

function isProviderRecoveryNotice(event: AssistantEvent) {
  return event.type === "notice" && (typeof event.code === "string"
    ? RECOVERY_NOTICE_CODES.has(event.code)
    : event.message === "Retained provider state requires recovery.");
}

function isExecutionSettled(record: AssistantSession) {
  return ["idle", "cancelled", "failed", "abandoned"].includes(record.status)
    && !record.sourceAdmission && !record.waitingForProviderCapacity && !record.storageRecovery && !record.stopUnconfirmed && !record.workerRun
    && record.workerRecovery?.state !== "pending";
}

export function AssistantConversation({ fullPage = false }: { fullPage?: boolean }) {
  const ui = useHostyUi();
  const [viewerUserId, setViewerUserId] = useState<string>();
  useEffect(() => {
    let request: AbortController;
    let retryNeeded = false;
    const refresh = () => {
      request?.abort();
      retryNeeded = false;
      const current = new AbortController();
      request = current;
      void currentBrowserUserId(current.signal).then(id => {
        if (current.signal.aborted) return;
        retryNeeded = !id;
        setViewerUserId(id);
      });
    };
    const retry = () => { if (retryNeeded) refresh(); };
    const clear = () => {
      request.abort();
      retryNeeded = false;
      setViewerUserId(undefined);
    };
    refresh();
    window.addEventListener("focus", retry);
    window.addEventListener("online", retry);
    window.addEventListener(APP_SESSION_ENDED, clear);
    window.addEventListener(APP_SESSION_RESTORED, refresh);
    return () => {
      request.abort();
      window.removeEventListener("focus", retry);
      window.removeEventListener("online", retry);
      window.removeEventListener(APP_SESSION_ENDED, clear);
      window.removeEventListener(APP_SESSION_RESTORED, refresh);
    };
  }, []);
  const [health, setHealth] = useState<HarnessHealth | null>(null);
  const [sessions, setSessions] = useState<AssistantSession[]>([]);
  const [sessionListStatus, setSessionListStatus] = useState<SessionListStatus>("loading");
  const acceptSessionList = useCallback<typeof setSessions>(records => {
    setSessions(records);
    setSessionListStatus("ready");
  }, []);
  // Hold an embedder's session request until authentication finishes. Resolve it directly through
  // the API: a session Shell just created may not appear in this tab's initial list.
  const requestedSessionRef = useRef<string | null>(null);
  // Workspace-only and cleared selections have no session ID. Keep their intent through late
  // startup reads just as we do for an explicitly requested conversation.
  const selectionIntent = useRef(0);
  const requestedDraftRef = useRef<{ sessionId: string; text: string; sourceAppId: string } | null>(null);
  const [requestedSession, setRequestedSession] = useState<string | AssistantSession | null>(null);
  const requestedSessionId = typeof requestedSession === "string" ? requestedSession : requestedSession?.id;
  // Retain the expected message-selected session even if fetching it fails.
  const [surfaceSessionId, setSurfaceSessionId] = useState<string | null>(null);
  const [session, setSession] = useState<AssistantSession | null>(null);
  const executor = useExecutorDraft(session?.id);
  const executorTarget = useExecutorTarget(session?.id ?? "", executor.draft, executor.select);
  const [subagentSnapshotThrough, setSubagentSnapshotThrough] = useState<number | null>(null);
  const sessionSnapshot = useRef<AssistantSession | null>(null);
  const titleChanges = useRef(new Map<string, number>());
  const refreshActiveHealth = useRef<((sessionId: string) => void) | null>(null);
  useLayoutEffect(() => { sessionSnapshot.current = session; }, [session]);
  useEffect(() => {
    const route = new URL(window.location.href);
    const expected = route.searchParams.get("session");
    if (!session?.id || (expected && session.id !== expected)
      || (surfaceSessionId && session.id !== surfaceSessionId)) return;
    for (const key of ["hosty_launch", "hosty_theme", "hosty_theme_preference"]) route.searchParams.delete(key);
    ui.reportSurfaceState({ route: `${route.pathname}${route.search}${route.hash}`, state: "ready" });
  }, [ui, session?.id, surfaceSessionId]);
  const [status, setStatus] = useState("idle");
  const [contextUsage, setContextUsage] = useState(() => emptyContextUsage(""));
  const [contextDetailsOpen, setContextDetailsOpen] = useState(false);
  const [contextNotice, setContextNotice] = useState<{ sessionId: string; seq: number } | null>(null);
  const [agentNotice, setAgentNotice] = useState<AgentSettingsNotice | null>(null);
  const [activity, setActivity] = useState<SessionActivity | null>(null);
  const [connection, setConnection] = useState<StreamConnection>("connecting");
  const [historyReadyFor, setHistoryReadyFor] = useState<string | null>(null);
  const historyLoading = !!session && historyReadyFor !== session.id;
  const [events, setEvents] = useState<AssistantEvent[]>([]);
  const [historyBefore, setHistoryBefore] = useState<number | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderHistoryError, setOlderHistoryError] = useState<string | null>(null);
  const activeHistory = useRef<ConversationHistory | null>(null);
  const historyCache = useRef(new Map<string, ConversationHistory>());
  const historyScrollAnchor = useRef<{ viewport: HTMLElement; top: number; height: number } | null>(null);
  const scrollTop = useRef(0);

  const transcriptRequestIds = useMemo(() => new Set(events.flatMap(event => event.type === "user_message" && typeof event.clientRequestId === "string" ? [event.clientRequestId] : [])), [events]);
  const [streams, setStreams] = useState(emptyTranscriptStreams);
  const streamed = streams.root;
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [deletionNotice, setDeletionNotice] = useState<{ id: number; sessionId: string; message: string } | null>(null);
  const nextDeletionNoticeId = useRef(0);
  const [sending, setSending] = useState(false);
  const [stoppingSession, setStoppingSession] = useState<string | null>(null);
  const [hiddenHistoryNotice, setHiddenHistoryNotice] = useState<string>();
  const historyNotice = JSON.stringify([session?.id, session?.providerHistoryContact?.runId, session?.providerHistoryContact?.reason]);
  const [stopFailure, setStopFailure] = useState<{ sessionId: string; issue: RecoveryIssue }>();
  const sendingRef = useRef(false);
  const [queueingDraftFor, setQueueingDraftFor] = useState<string | null>(null);
  const queueingDraft = useRef<{ sessionId: string; generation: number } | null>(null);
  const displayedDrafts = useRef(new Map<string, { entry: OutboxEntry; generation: number; externallyClearedAt?: number }>());
  const displayedComposerFiles = useRef(new Map<string, Set<string>>());
  const draftFileWrites = useRef(new Map<string, { id: string; selected: OutboxFile[]; saved: Promise<void> }>());
  const [draftSendFailure, setDraftSendFailure] = useState<{ sessionId: string; message: string } | null>(null);
  const [pendingSend, setPendingSend] = useState<PendingSend | null>(null);
  const [sendRecoveryBlocked, setSendRecoveryBlocked] = useState(false);
  const [providerSaving, setProviderSaving] = useState(false);
  const providerSavingRef = useRef(false);
  const onProviderSaving = useCallback((saving: boolean) => {
    providerSavingRef.current = saving;
    setProviderSaving(saving);
  }, []);
  const stoppingRef = useRef<string | null>(null);
  const running = ["running", "awaiting_approval", "awaiting_question"].includes(status);
  const stopping = session?.id === stoppingSession;
  const [contextSaving, setContextSaving] = useState(false);
  const [mentionSaving, setMentionSaving] = useState(false);
  const mentionSavingRef = useRef(false);
  const onMentionSaving = useCallback((busy: boolean) => { mentionSavingRef.current = busy; setMentionSaving(busy); }, []);
  const contextPickerRef = useRef<AppContextPickerHandle>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const openContextAfterMenu = useRef(false);
  const openTemplatesAfterMenu = useRef(false);
  const onSessionChange = useCallback((record: AssistantSession, titlePolicy: "snapshot" | "preserve" | { renameFrom: string | null } = "snapshot") => {
    const merge = (current: AssistantSession) => current.id !== record.id ? current : {
      ...((record.appContextRevision ?? 0) >= (current.appContextRevision ?? 0)
        && (record.selectionRevision ?? 0) >= (current.selectionRevision ?? 0) && activityTime(record) >= activityTime(current)
        && (record.lastEventSeq === undefined || current.lastEventSeq === undefined || record.lastEventSeq >= current.lastEventSeq) ? record : current),
      ...(titlePolicy === "preserve" ? { title: current.title } : typeof titlePolicy === "object" ? {
        // A newer status does not undo a successful rename. A newer independently observed
        // title does: the delayed reply must not overwrite another window's accepted name.
        title: current.title === titlePolicy.renameFrom || activityTime(record) > activityTime(current) ? record.title : current.title,
      } : {}),
      lastEventSeq: Math.max(record.lastEventSeq ?? 0, current.lastEventSeq ?? 0) || undefined,
      updatedAt: activityTime(record) >= activityTime(current) ? record.updatedAt : current.updatedAt,
      lastUserPromptAt: latestUserPromptAt(current.lastUserPromptAt, record.lastUserPromptAt),
      ...(record.recoverableQuestionIds === undefined && current.recoverableQuestionIds !== undefined
        ? { recoverableQuestionIds: current.recoverableQuestionIds } : {}),
      // Admission is permanent even if a pre-admission mutation reply arrives before its status event.
      ...(current.profileLocked === true ? { profileLocked: true } : {}),
      ...(current.providerLocked === true ? { providerLocked: true } : {}),
    };
    setSession(current => current ? merge(current) : current);
    setSessions(current => current.map(merge));
  }, []);
  const [contextUnavailable, setContextUnavailable] = useState(false);
  const [withoutAppDetails, setWithoutAppDetails] = useState(false);
  // Chosen but not yet sent. Uploaded only when the message goes, so a file picked and then
  // reconsidered never reaches the gateway.
  const [pending, setPending] = useState<File[]>([]);
  const pendingBySession = useRef(new Map<string, File[]>());
  useEffect(() => { if (session) pendingBySession.current.set(session.id, pending); }, [session, pending]);
  // Fetched once: the roster changes when apps are installed, not between messages, and a failed
  // read leaves every label as the wire name — which is what the transcript showed before.
  const [appNames, setAppNames] = useState<Record<string, string>>({});
  // Already stored for this message but not yet sent — kept across a failed send, so a retry names
  // them instead of uploading them again under de-duplicated names.
  const [uploaded, setUploaded] = useState<StoredAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [historyOpen, setShowSessions] = useState(false);
  const historyListPending = useRef(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const newSessionRequest = useRef<{ intent: number; result: Promise<AssistantSession | undefined> } | null>(null);
  const showSessions = !fullPage && historyOpen;
  const navigationTitle = "Sessions";
  const [openAppCreation, setOpenAppCreation] = useState(false);
  const setHistoryOpen = useCallback((open: boolean) => {
    setShowSessions(open);
    try {
      window.localStorage.setItem(HISTORY_STORAGE_KEY, String(open));
    } catch {
      // Storage refusal only prevents restoring the current view after a reload.
    }
  }, []);
  const [ready, setReady] = useState(false);
  const openSessionHistory = async () => {
    setHistoryOpen(true);
    if (historyListPending.current) return;
    historyListPending.current = true;
    setSessionListStatus("loading");
    try { acceptSessionList(await listSessions()); }
    catch (cause) {
      setSessionListStatus("unavailable");
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { historyListPending.current = false; }
  };
  const inventory = useDevelopmentInventory(ready);
  const acceptSelectedSummary = useCallback((summary: AssistantSession) => {
    const selected = sessionSnapshot.current;
    if (!selected || selected.id !== summary.id) return;
    const fresh = (summary.lastEventSeq ?? 0) >= (selected.lastEventSeq ?? 0) && activityTime(summary) >= activityTime(selected);
    const lastUserPromptAt = latestUserPromptAt(selected.lastUserPromptAt, summary.lastUserPromptAt);
    if (!fresh && lastUserPromptAt === selected.lastUserPromptAt) return;
    const next = { ...selected, lastUserPromptAt, ...(fresh ? {
      status: summary.status, providerStatusContact: summary.providerStatusContact, stopUnconfirmed: summary.stopUnconfirmed,
      waitingForProviderCapacity: summary.waitingForProviderCapacity,
      sourceAdmission: summary.sourceAdmission, sourceAdmissionInFlight: summary.sourceAdmissionInFlight,
      ...(summary.recoverableQuestionIds !== undefined ? { recoverableQuestionIds: summary.recoverableQuestionIds } : {}),
      updatedAt: summary.updatedAt, lastEventSeq: summary.lastEventSeq,
    } : {}) };
    sessionSnapshot.current = next;
    setSession(next);
    setStatus(next.status);
  }, []);
  const sessionDirectory = useSessionListRefresh(fullPage && ready, sessions, session?.id, acceptSessionList, acceptSelectedSummary);
  const navigationListStatus = sessionListStatus === "unavailable" || inventory.error ? "unavailable"
    : !ready || inventory.loading ? "loading" : sessionListStatus;
  const attachmentDirectory = { workspaces: inventory.workspaces, loading: inventory.loading,
    error: inventory.error || sessionDirectory.error, refresh: () => { sessionDirectory.refresh(); inventory.refresh(); } };
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [workspaceToResolve, setWorkspaceToResolve] = useState<string | null>(null);
  const [workspaceVisible, setWorkspaceVisible] = useState(true);
  const questionCard = useRef<HTMLDivElement | null>(null);
  const [resumingQuestion, setResumingQuestion] = useState<string | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [mobileDetails, setMobileDetails] = useState(false);
  const narrowViewport = useNarrowWorkspace();
  const [mobileSessions, setMobileSessions] = useState(fullPage && !requestedSessionId);
  const [review, setReview] = useState<{ workspaceId: string; tree: Worktree; sessionId?: string; transcriptChoice?: ReviewChoice } | null>(null);
  const [reviewChoices, setReviewChoices] = useState<Record<string, ReviewChoice>>({});
  const reviewOpener = useRef<HTMLElement | null>(null);
  const conversationRef = useRef<HTMLElement | null>(null);
  const openReview = (workspaceId: string, tree: Worktree, sessionId?: string, choice?: ReviewChoice) => {
    reviewOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (choice) setReviewChoices(previous => ({ ...previous, [tree.id]: choice }));
    setReview({ workspaceId, tree, sessionId }); setMobileDetails(false);
  };
  const openTranscriptReview = (reference: TranscriptReviewReference) => {
    const target = resolveTranscriptReview(reference, session?.id, inventory.workspaces);
    if (!target) return;
    reviewOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setReview({ workspaceId: target.workspace.id, tree: target.tree, sessionId: session?.id,
      transcriptChoice: { view: "session", path: reference.path } });
    setMobileDetails(false);
  };
  const transcriptReviewContext = session ? { sessionId: session.id, workspaces: inventory.workspaces, onOpen: openTranscriptReview } : undefined;
  const closeReview = () => { if (review?.sessionId) setMobileSessions(false); setReview(null); requestAnimationFrame(() => {
    if (reviewOpener.current?.isConnected && reviewOpener.current.getClientRects().length) reviewOpener.current.focus();
    else (composerRef.current ?? conversationRef.current)?.focus();
  }); };
  const sessionWorkspace = inventory.workspaces.find(w => w.participation ? w.participation.sessions.some(binding => binding.attached && binding.canOpen && binding.sessionId === session?.id) : w.owner.kind === "assistant" && w.owner.appId === "hosty.harness" && w.owner.reference === session?.id);
  const selectedWorkspace = selectedWorkspaceId ? inventory.workspaces.find(w => w.id === selectedWorkspaceId) : sessionWorkspace;
  const workspace = selectedWorkspace?.workflow.state === "deleted" ? undefined : selectedWorkspace;
  const columnsRef = useRef<HTMLDivElement>(null);
  const columns = useConversationColumns(fullPage && !!workspace && workspaceVisible && !narrowViewport, columnsRef);
  const narrowWorkspace = narrowViewport || columns.narrow;
  const workspaceModal = narrowWorkspace && mobileDetails;
  const chatVisible = !fullPage || !selectedWorkspaceId || !!workspace && !!session && workspaceSessionIds(workspace).includes(session.id);
  useEffect(() => {
    if (workspace && session && chatVisible) rememberWorkspaceSession(workspace, session.id);
  }, [workspace, session, chatVisible]);
  const observedWorkspaceFence = !!sessionWorkspace && (!!sessionWorkspace.workflow.closure || ["completed", "deferred", "deleting", "deleted"].includes(sessionWorkspace.workflow.state));
  const observedWorkspaceActive = !!sessionWorkspace && workflowIsActive(sessionWorkspace.workflow);
  const workspaceSessionId = sessionWorkspace ? session?.id : undefined;
  const [fencedWorkspaceSessions, setFencedWorkspaceSessions] = useState<Set<string>>(() => new Set());
  if (workspaceSessionId && (observedWorkspaceFence || observedWorkspaceActive) && fencedWorkspaceSessions.has(workspaceSessionId) !== observedWorkspaceFence) {
    const next = new Set(fencedWorkspaceSessions);
    if (observedWorkspaceFence) next.add(workspaceSessionId); else next.delete(workspaceSessionId);
    setFencedWorkspaceSessions(next);
  }
  // A failed inventory read cannot reopen known closed source; only an observed active workflow can.
  const workspaceReadOnly = observedWorkspaceFence || (!observedWorkspaceActive && !!session && fencedWorkspaceSessions.has(session.id));
  const composerHidden = workspaceReadOnly || inventory.loading;
  const localStopIssue = stopFailure?.sessionId === session?.id ? stopFailure?.issue : undefined;
  const stopIssue = localStopIssue ?? (session?.stopUnconfirmed ? { message: "Waiting for the provider to confirm that the response stopped." } : undefined);
  const capacityWait = !!session && waitingForProviderCapacity(session) && !stopIssue && !stopping;
  const storageBlocked = !!session?.storageRecovery || !!session?.sourceAdmission || !!session?.waitingForProviderCapacity;
  const storageBlocker = session?.storageRecovery ?? (session?.sourceAdmission && !session.sourceAdmissionInFlight && !capacityWait
    ? { message: session.sourceAdmission.needsAuthority ? "Sign in again to authorize this message." : "Harness is checking whether the provider accepted this message." } : undefined);
  const recoveryVisible = capacityWait || !!storageBlocker || !!stopIssue || session?.workerRecovery?.state === "pending";
  const observedActivity = !!activity?.activity && connection === "connected" && !storageBlocker && !capacityWait
    && !session?.stopUnconfirmed && session?.workerRecovery?.state !== "pending";
  const activityUnconfirmed = recoveryVisible && !observedActivity;
  const displayedStatus = capacityWait ? "queued" : session?.providerStatusContact ? "unknown" : workspaceActivityStatus(status, sessionWorkspace);
  const lastSeen = session && lastSeenStatus({ ...session, status });
  const composerBlocked = composerHidden || storageBlocked;
  const composerBlockedRef = useRef(composerBlocked);
  useLayoutEffect(() => { composerBlockedRef.current = composerBlocked; }, [composerBlocked]);
  const activeSessionId = useRef<string | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  // Reach the current deletion handler from the stream without stale state.
  const deletedSessionRef = useRef<(sessionId: string) => void>(() => {});
  // A terminal stream event can confirm a local deletion before its HTTP response arrives.
  const pendingDeletes = useRef(new Map<string, { confirmation: AbortController; result: Promise<void> }>());
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());

  const mentionInputRef = useRef<AppMentionInputHandle>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const messageQueue = useMessageQueue(session, ready);
  const { queue: queueSnapshot, scope: queueScope, perform: performQueue, operation: queueOperation,
    composerDraft, composerDraftReady, composerFiles = EMPTY_COMPOSER_FILES, editedComposerFiles, saveComposerFileEdits, completeComposerDraft } = messageQueue;
  const capacityHead = capacityWait && !!session?.sourceAdmission?.clientRequestId
    && queueSnapshot?.entries[0]?.attempt?.clientRequestId === session.sourceAdmission.clientRequestId;
  const canChangeCapacityPause = capacityHead && !composerHidden && !messageQueue.busy
    && (!queueOperation || queueOperation.input.command.type === "pause" || queueOperation.input.command.type === "resume");
  const addingToQueue = !!session && queueingDraftFor === session.id;
  const submissionError = draftSendFailure?.sessionId === session?.id ? draftSendFailure?.message : composerDraft?.error;
  const editedUnconfirmedDraft = !!composerDraft?.command && !composerDraft.accepted && !composerDraft.recoverable
    && (input !== composerDraft.draftText || pending.length !== composerDraft.files.length || uploaded.length !== composerDraft.attachments.length
      || pending.some((file, index) => composerFileId(file) !== composerDraft.files[index]?.id)
      || uploaded.some((file, index) => file.name !== composerDraft.attachments[index]?.name));
  const queueReceive = messageQueue.receive;
  const refreshQueueStatus = messageQueue.refreshStatus;
  // A new document gets a new view. Reload/duplicated tabs recover a reservation explicitly.
  const [viewId] = useState(() => crypto.randomUUID());
  const [editTransition, setEditTransition] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [preserved, setPreserved] = useState<{ scope: string; drafts: PreservedDraft[] } | null>(null);
  const [composerEpoch, setComposerEpoch] = useState(0);
  const editFiles = useRef(new WeakMap<File, OutboxFile>());
  const restoredEdit = useRef("");
  const currentDraft = useRef({ input, pending, uploaded });
  useLayoutEffect(() => { currentDraft.current = { input, pending, uploaded }; }, [input, pending, uploaded]);
  const editing = editDraft?.scope === queueScope ? editDraft : null;
  const sendOriginalMessage = !editing && editedUnconfirmedDraft;
  const sendLabel = editing ? "Save queued message" : sendOriginalMessage ? "Send original message" : "Send";
  const savedDrafts = preserved?.scope === queueScope ? preserved.drafts : [];
  const editRow = queueSnapshot?.entries.find(entry => entry.id === editing?.entryId);
  const editOwnershipLost = !!editing && !!queueSnapshot && (editRow?.edit?.reservationId !== editing.reservationId || editRow.edit.viewId !== viewId);
  const suggestions = usePromptSuggestions(session, ready, !!input || pending.length > 0 || uploaded.length > 0 || !!editing, {
    insert: text => mentionInputRef.current?.insertPlainText(text) ?? false, scope: queueSnapshot?.installationId,
  });
  const suggestionsReceive = suggestions.receive;
  const draftGeneration = useRef(new Map<string, number>());
  const suggestionInteracted = suggestions.interact;
  const draftInteracted = useCallback(() => {
    const id = activeSessionId.current;
    if (id) draftGeneration.current.set(id, (draftGeneration.current.get(id) ?? 0) + 1);
    suggestionInteracted();
  }, [suggestionInteracted]);
  const editLocked = editSaving || editOwnershipLost || editTransition === session?.id || !!queueOperation && ["reserve_edit", "recover_edit", "save_edit", "cancel_edit"].includes(queueOperation.input.command.type);
  const executorBlocked = running || stopping || recoveryVisible || historyLoading || connection !== "connected" ||
    !queueSnapshot || !!queueSnapshot.entries.length || !!queueOperation || !!composerDraft || !!messageQueue.outbox.length ||
    !composerDraftReady || !!editing || editLocked || messageQueue.busy || !!pendingSend;
  const executorSendBlocked = !!executor.draft && (executorBlocked || executorTarget.state !== "valid");
  // The provider can finish synchronizing its reply or child agents after the idle status event.
  const executorHistorySeq = useMemo(() => events.findLast(event =>
    event.type === "assistant_text" && !event.incomplete && !nativeSource(event) || event.type === "result" ||
    event.type === "provider_history_order" && typeof event.messageText === "string" ||
    event.type === "provider_fragment" && event.messageBoundary === "complete" ||
    event.type === "session_subagent" || event.type === "native_agent_status")?.seq, [events]);
  const contextBoundary = useMemo(() => events.reduce((seq, event) =>
    event.type === "notice" && event.contextChanged === true ? Math.max(seq, event.seq) : seq, 0), [events]);
  const visibleSuggestion = !running && !sending && !pendingSend && !contextSaving && !mentionSaving && !providerSaving
    && !composerBlocked && queueSnapshot && connection === "connected"
    && (!contextBoundary || (suggestions.suggestion?.answerSeq ?? 0) > contextBoundary) ? suggestions.suggestion : null;
  const acceptSuggestion = () => { if (visibleSuggestion) void suggestions.select(visibleSuggestion.suggestionId); };
  const fileSnapshots = useCallback((files: File[]) => files.map(file => {
    let stored = editFiles.current.get(file);
    if (!stored) { stored = outboxFiles([file])[0]!; editFiles.current.set(file, stored); }
    return stored;
  }), []);
  const applyComposerFiles = useCallback((selected: OutboxFile[]) => {
    const visible = currentDraft.current.pending;
    const byId = new Map(visible.map(file => [composerFileId(file), file]));
    const restored = selected.map(file => {
      const current = byId.get(file.id);
      if (current) return current;
      const reconstructed = restoredFiles([file])[0]!;
      editFiles.current.set(reconstructed, file);
      return reconstructed;
    });
    if (restored.length !== visible.length || restored.some((file, index) => file !== visible[index])) {
      currentDraft.current = { ...currentDraft.current, pending: restored };
      setPending(restored);
    }
  }, []);
  const restoreComposer = useCallback((draft: { text: string; attachments: StoredAttachment[]; files: OutboxFile[] }, persist = true) => {
    draftInteracted();
    const files = restoredFiles(draft.files);
    files.forEach((file, index) => editFiles.current.set(file, draft.files[index]!));
    setInput(draft.text); setUploaded(draft.attachments); setPending(files);
    if (persist && activeSessionId.current) { writeDraft(activeSessionId.current, draft.text); writeDraftAttachments(activeSessionId.current, draft.attachments); }
  }, [draftInteracted]);
  useEffect(() => {
    const id = session?.id;
    if (!queueScope || !id || !composerDraftReady || editing || editLocked) return;
    let active = true;
    void Promise.resolve().then(async () => {
      const shown = displayedDrafts.current.get(queueScope);
      const row = composerDraft ?? shown?.entry;
      if (!active || !row || row.sessionId !== id || activeSessionId.current !== id) return;
      if (queueingDraft.current?.sessionId === id) {
        if (composerDraft && shown?.entry.id !== row.id)
          displayedDrafts.current.set(queueScope, { entry: row, generation: queueingDraft.current.generation });
        return;
      }
      const retired = !composerDraft ? await readComposerAcceptance(queueScope, row.id).catch(() => undefined) : undefined;
      const accepted = row.accepted || !!retired;
      if (!active || activeSessionId.current !== id || (!composerDraft && !accepted)) return;
      const localWrite = draftFileWrites.current.get(queueScope);
      if (localWrite?.id === row.id) {
        if (!accepted) return;
        await localWrite.saved.catch(() => {});
        if (!active || activeSessionId.current !== id) return;
      }
      const draft = currentDraft.current;
      const savedText = draftStorageText(row.draftText);
      const storedTextMatches = readDraft(id, savedText) === savedText;
      const sameAttachments = (files: StoredAttachment[]) => files.length === row.attachments.length
        && files.every((file, index) => file.name === row.attachments[index]?.name);
      const visibleMatches = draftStorageText(draft.input) === savedText && sameAttachments(draft.uploaded);
      const generation = draftGeneration.current.get(id) ?? 0;
      const selection = readDraftFileSelection(id, queueScope, row.id);
      if (accepted) {
        const sharedEditedFiles = localWrite?.id === row.id ? localWrite.selected : editedComposerFiles;
        const editedReplayFiles = sharedEditedFiles ?? row.acceptedDraftFiles;
        const filesMatch = (!shown && draft.pending.length === 0) || (draft.pending.length === row.files.length
          && fileSnapshots(draft.pending).every((file, index) => file.id === row.files[index]?.id));
        const originalFileSelection = !selection || row.files.every(file => selection.includes(file.id));
        const externallyCleared = shown?.externallyClearedAt === generation && !draft.input && readDraft(id) === ""
          && (!draft.uploaded.length || sameAttachments(draft.uploaded));
        const unchanged = editedReplayFiles === undefined && !retired?.preserveComposerDraft && originalFileSelection
          && (!shown || shown.generation === generation || externallyCleared);
        const matchingDraft = unchanged && filesMatch && (visibleMatches || externallyCleared);
        const emptyComposer = !draft.input && !draft.pending.length && !draft.uploaded.length;
        const clearStoredDraft = unchanged && storedTextMatches && sameAttachments(readDraftAttachments(id) ?? draft.uploaded)
          && (matchingDraft || emptyComposer);
        if (matchingDraft && (clearStoredDraft || externallyCleared)) {
          pendingBySession.current.set(id, []);
          setInput(""); setUploaded([]); setPending([]);
        }
        if (clearStoredDraft) {
          writeDraft(id, "");
          const attachmentsCleared = writeDraftAttachments(id, []);
          if (readDraft(id, savedText) !== "" || !attachmentsCleared) {
            setDraftSendFailure({ sessionId: id, message: "The message was queued, but its local draft could not be cleared." });
            return;
          }
        }
        displayedDrafts.current.delete(queueScope);
        try {
          if (composerDraft) {
            // Preserve files still selected for an edited draft before dropping the accepted copy.
            const cleared = matchingDraft && (clearStoredDraft || externallyCleared);
            const selected = selection ? row.files.filter(file => selection.includes(file.id)) : row.files;
            const restoredEdit = !shown && (!originalFileSelection || !storedTextMatches && !!readDraft(id)) ? selected : [];
            let retainedFiles = cleared ? [] : draft.pending.length ? fileSnapshots(draft.pending) : restoredEdit;
            if (sharedEditedFiles !== undefined) {
              retainedFiles = sharedEditedFiles;
              applyComposerFiles(retainedFiles);
            } else if (editedReplayFiles !== undefined) {
              // Older acknowledgements carry only the replaying view's files. Keep independent local additions.
              const originalIds = new Set(row.files.map(file => file.id));
              const replayIds = new Set(editedReplayFiles.map(file => file.id));
              retainedFiles = [...editedReplayFiles, ...fileSnapshots(draft.pending).filter(file => !originalIds.has(file.id) && !replayIds.has(file.id))];
              applyComposerFiles(retainedFiles);
            }
            await completeComposerDraft(row.id, retainedFiles);
          }
          clearDraftFileSelection(id, queueScope, row.id);
        } catch {
          if (active && activeSessionId.current === id) setDraftSendFailure({ sessionId: id, message: "The message was queued, but its local draft could not be cleared." });
        }
        if (!composerDraft && retired?.preserveComposerDraft) {
          const originalIds = new Set(row.files.map(file => file.id));
          const retainedIds = new Set(composerFiles.map(file => file.id));
          const newerFiles = fileSnapshots(draft.pending).filter(file => !originalIds.has(file.id) && !retainedIds.has(file.id));
          applyComposerFiles([...composerFiles, ...newerFiles]);
        }
        return;
      }
      if (editedComposerFiles !== undefined) applyComposerFiles(editedComposerFiles);
      if (shown?.entry.id === row.id) return;
      displayedDrafts.current.set(queueScope, { entry: row, generation });
      // Restore the original selection only for a draft that has no separately saved file edits.
      if (editedComposerFiles === undefined && !draft.pending.length) {
        applyComposerFiles(selection ? row.files.filter(file => selection.includes(file.id)) : row.files);
      }
      if (storedTextMatches && (visibleMatches || !draft.input && !draft.uploaded.length)) {
        setInput(row.draftText);
        setUploaded(readDraftAttachments(id) ?? row.attachments);
      }
    });
    return () => { active = false; };
  }, [queueScope, composerDraft, composerDraftReady, composerFiles, editedComposerFiles, session?.id, editing, editLocked,
    addingToQueue, applyComposerFiles, fileSnapshots, completeComposerDraft]);
  useEffect(() => {
    const id = session?.id;
    if (!queueScope || !id || !composerDraftReady || composerDraft || editing || editLocked) return;
    let active = true;
    queueMicrotask(() => {
      if (!active || activeSessionId.current !== id || queueingDraft.current?.sessionId === id) return;
      const previous = displayedComposerFiles.current.get(queueScope) ?? new Set<string>();
      const current = new Set(composerFiles.map(file => file.id));
      displayedComposerFiles.current.set(queueScope, current);
      const visible = currentDraft.current.pending;
      const kept = visible.filter(file => {
        const fileId = composerFileId(file);
        return !fileId || !previous.has(fileId) || current.has(fileId);
      });
      const visibleIds = new Set(kept.map(composerFileId));
      const added = composerFiles.filter(file => !previous.has(file.id) && !visibleIds.has(file.id));
      const restored = restoredFiles(added);
      if (kept.length !== visible.length || restored.length) setPending([...kept, ...restored]);
    });
    return () => { active = false; };
  }, [queueScope, session?.id, composerDraftReady, composerDraft, composerFiles, editing, editLocked, addingToQueue]);
  useEffect(() => {
    if (!queueScope) return;
    let active = true;
    void listPreservedDrafts(queueScope).then(drafts => { if (active) setPreserved({ scope: queueScope, drafts }); })
      .catch(cause => { if (active && typeof indexedDB !== "undefined") setError(String(cause)); });
    return () => { active = false; };
  }, [queueScope]);
  useEffect(() => {
    const key = queueScope;
    if (!key) { restoredEdit.current = ""; return; }
    const entry = queueSnapshot?.entries.find(entry => entry.edit?.viewId === viewId);
    if (!entry?.edit || restoredEdit.current === `${key}:${entry.edit.reservationId}`) return;
    let active = true;
    void Promise.all([readEditDraft(key, entry.id, entry.edit.reservationId), readEditDraft(key, entry.id, `pending:${viewId}`), readEditDraft(key, entry.id)])
      .then(([exact, pending, current]) => {
      const local = exact ?? pending ?? current;
      if (!active || !entry.edit) return;
      const reusable = local?.entryId === entry.id && local.viewId === viewId;
      const saved: EditDraft = { scope: key, entryId: entry.id, viewId, reservationId: entry.edit.reservationId,
        originalDraft: reusable ? local.originalDraft ?? { text: local.stash.text, attachments: local.stash.attachments }
          : { text: readDraft(session!.id), attachments: readDraftAttachments(session!.id) ?? [] },
        stash: reusable ? { ...local.stash,
          ...(local.stash.text === entry.edit.stashedDraft.text ? { attachments: entry.edit.stashedDraft.attachments } : {}) }
          : { ...entry.edit.stashedDraft, files: [] },
        buffer: reusable && local.buffer ? local.buffer : { text: entry.edit.text, attachments: entry.edit.attachments, files: [] } };
      restoredEdit.current = `${key}:${entry.edit.reservationId}`; setEditDraft(saved); restoreComposer(saved.buffer!, false);
      void saveEditDraft(saved).catch(cause => setError(String(cause)));
    }).catch(cause => setError(String(cause)));
    return () => { active = false; };
  }, [queueScope, queueSnapshot, viewId, restoreComposer, session]);
  useEffect(() => {
    if (!editing || editSaving) return;
    const value = { ...editing, buffer: { text: input, attachments: uploaded, files: fileSnapshots(pending) } };
    void saveEditDraft(value).catch(cause => setError(String(cause)));
    const row = queueSnapshot?.entries.find(entry => entry.id === editing.entryId);
    if (storageBlocked || queueOperation || row?.edit?.reservationId !== editing.reservationId
      || row.edit.text === (mentionInputRef.current?.serialize() ?? input) && JSON.stringify(row.edit.attachments.map(file => file.name)) === JSON.stringify(uploaded.map(file => file.name))) return;
    const timer = setTimeout(() => {
      if (composerBlockedRef.current) return;
      void performQueue({ type: "update_edit", entryId: editing.entryId, reservationId: editing.reservationId,
        viewId, text: mentionInputRef.current?.serialize() ?? input, attachments: uploaded.map(file => file.name) }).catch(() => {});
    }, 800);
    return () => clearTimeout(timer);
  }, [editing, input, pending, uploaded, editSaving, fileSnapshots, queueSnapshot, queueOperation, performQueue, viewId, storageBlocked]);
  const beginQueueEdit = async (entry: QueueEntry, recover = false) => {
    if (!queueScope || !session || editing || sendingRef.current || editLocked || composerBlockedRef.current) return;
    const id = session.id; setEditTransition(id);
    try {
      const draft = currentDraft.current;
      const previous = recover ? await readEditDraft(queueScope, entry.id) : null;
      const keepStash = previous?.entryId === entry.id && previous.stash.text === draft.input && !draft.pending.length;
      if (previous && !keepStash) await preserveDraft(queueScope, { id: `${previous.reservationId}:stash`, draft: previous.stash });
      const saved: EditDraft = { scope: queueScope, entryId: entry.id, viewId, reservationId: `pending:${viewId}`,
        originalDraft: { text: draft.input, attachments: draft.uploaded },
        stash: keepStash
          ? previous.stash : { text: draft.input, attachments: draft.uploaded, files: fileSnapshots(draft.pending) },
        ...(previous?.entryId === entry.id && previous.buffer ? { buffer: previous.buffer } : {}) };
      await saveEditDraft(saved);
      await performQueue(recover ? { type: "recover_edit", entryId: entry.id, viewId }
        : { type: "reserve_edit", entryId: entry.id, viewId, stashedDraft: { text: draft.input, attachments: draft.uploaded.map(file => file.name) } });
    } catch (cause) { if (activeSessionId.current === id) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setEditTransition(current => current === id ? null : current); }
  };
  const completeQueueEdit = useCallback(async (edit: EditDraft, id: string) => {
    const original = edit.originalDraft ?? edit.stash;
    const readShared = () => ({ text: readDraft(id), attachments: readDraftAttachments(id) ?? [], files: [] as OutboxFile[] });
    const names = (files: StoredAttachment[]) => files.map(file => file.name).sort().join("\n");
    const changedFrom = (draft: ReturnType<typeof readShared>) => draft.text !== draftStorageText(original.text) || names(draft.attachments) !== names(original.attachments);
    let shared = readShared(), changed = changedFrom(shared);
    if (changed) await preserveDraft(edit.scope, { id: edit.reservationId, draft: edit.stash });
    let drafts = await listPreservedDrafts(edit.scope);
    // A different tab may have typed while the browser storage transaction completed.
    shared = readShared();
    if (!changed && changedFrom(shared)) {
      await preserveDraft(edit.scope, { id: edit.reservationId, draft: edit.stash });
      drafts = await listPreservedDrafts(edit.scope); shared = readShared();
    }
    changed = changedFrom(shared);
    if (activeSessionId.current === id) {
      restoreComposer(changed ? shared : edit.stash);
      setEditDraft(current => current?.reservationId === edit.reservationId ? null : current); restoredEdit.current = "";
      setPreserved({ scope: edit.scope, drafts });
    } else if (!changed) { writeDraft(id, edit.stash.text); writeDraftAttachments(id, edit.stash.attachments); pendingBySession.current.set(id, restoredFiles(edit.stash.files)); }
    await clearEditDraft(edit.scope, edit.entryId, edit.reservationId);
  }, [restoreComposer]);
  useEffect(() => {
    if (!editing || !session || !editOwnershipLost || editSaving || editTransition || queueOperation) return;
    const id = session.id, scope = editing.scope;
    const draft = currentDraft.current;
    let active = true;
    // A recovery in another tab invalidates this reservation. Freeze and retain the local buffer
    // before returning to the ordinary draft; stale saves must never overwrite the new editor.
    void preserveDraft(scope, { id: `${editing.reservationId}:buffer`, draft: {
      text: draft.input, attachments: draft.uploaded, files: fileSnapshots(draft.pending),
    } }).then(async () => {
      if (!active) return;
      await completeQueueEdit(editing, id);
      const drafts = await listPreservedDrafts(scope);
      if (active && activeSessionId.current === id) setPreserved({ scope, drafts });
    }).catch(cause => { if (active && activeSessionId.current === id) setError(String(cause)); });
    return () => { active = false; };
  }, [editing, session, editOwnershipLost, editSaving, editTransition, queueOperation, fileSnapshots, completeQueueEdit]);
  const retryQueueOperation = async () => {
    if (composerBlockedRef.current && !canChangeCapacityPause) return;
    const command = queueOperation?.input.command, edit = editing, id = session?.id;
    if (edit && command && ["save_edit", "cancel_edit"].includes(command.type)) setEditSaving(true);
    try {
      await performQueue();
      if (edit && id && command && (command.type === "save_edit" || command.type === "cancel_edit") && command.reservationId === edit.reservationId) await completeQueueEdit(edit, id);
    } catch { /* The exact operation remains in its recovery row. */ }
    finally { setEditSaving(false); }
  };
  const rememberDraftFiles = (selection?: OutboxFile[]) => {
    if (!session || !queueScope || !composerDraft || editing) return;
    const id = session.id;
    const draftId = composerDraft.id;
    const visible = currentDraft.current.pending;
    const shown = displayedDrafts.current.get(queueScope)?.entry.id === draftId;
    const selected = selection ?? (shown || visible.length ? fileSnapshots(visible) : editedComposerFiles ?? composerDraft.files);
    const pending = draftFileWrites.current.get(queueScope);
    const last = pending?.id === draftId ? pending.selected : editedComposerFiles;
    if (last && last.length === selected.length && last.every((file, index) => file.id === selected[index]?.id)) return;
    const saved = saveComposerFileEdits(draftId, selected);
    const write = { id: draftId, selected, saved };
    draftFileWrites.current.set(queueScope, write);
    void saved.catch(() => {
      if (activeSessionId.current === id) setDraftSendFailure({ sessionId: id, message: "Could not save this draft change in this browser." });
    }).finally(() => {
      if (draftFileWrites.current.get(queueScope) === write) draftFileWrites.current.delete(queueScope);
    });
  };
  const changeComposerText = (text: string) => {
    draftInteracted();
    if (text === currentDraft.current.input) return;
    currentDraft.current = { ...currentDraft.current, input: text };
    setInput(text);
    if (session && !editing) writeDraft(session.id, text);
    rememberDraftFiles();
  };
  const changeComposerFiles = (files: File[]) => {
    currentDraft.current = { ...currentDraft.current, pending: files };
    setPending(files);
    rememberDraftFiles(fileSnapshots(files));
  };
  const forgetComposerFiles = (files: OutboxFile[]) => {
    if (!session || !queueScope || editing || !files.length) return;
    const persisted = displayedComposerFiles.current.get(queueScope);
    const removed = files.filter(file => persisted?.has(file.id)).map(file => file.id);
    if (!removed.length) return;
    const id = session.id;
    void removeComposerFiles(queueScope, removed).catch(() => {
      if (activeSessionId.current === id) setDraftSendFailure({ sessionId: id, message: "Could not save this attachment change in this browser." });
    });
  };
  const restorePreservedDraft = async (saved: PreservedDraft) => {
    if (!queueScope || !session || editing || editLocked || sendingRef.current) return;
    const scope = queueScope, id = session.id, draft = currentDraft.current;
    setEditTransition(id);
    try {
      // Restoring an older draft never discards the one currently in the composer.
      if (draft.input || draft.pending.length || draft.uploaded.length) await preserveDraft(scope, {
        id: crypto.randomUUID(), draft: { text: draft.input, attachments: draft.uploaded, files: fileSnapshots(draft.pending) },
      });
      if (activeSessionId.current !== id) return;
      const latest = { text: readDraft(id), attachments: readDraftAttachments(id) ?? [], files: [] as OutboxFile[] };
      if (latest.text !== draftStorageText(draft.input)
        || JSON.stringify(latest.attachments.map(file => file.name).sort()) !== JSON.stringify(draft.uploaded.map(file => file.name).sort())) {
        restoreComposer(latest, false);
        setPreserved({ scope, drafts: await listPreservedDrafts(scope) });
        setError("Another tab changed the draft. Its latest text was kept; restore the saved draft again when ready.");
        return;
      }
      restoreComposer(saved.draft);
      rememberDraftFiles(saved.draft.files);
      const restoredIds = new Set(saved.draft.files.map(file => file.id));
      forgetComposerFiles(fileSnapshots(draft.pending).filter(file => !restoredIds.has(file.id)));
      await removePreservedDraft(scope, saved.id);
      const drafts = await listPreservedDrafts(scope);
      if (activeSessionId.current === id) setPreserved({ scope, drafts });
    } catch (cause) { if (activeSessionId.current === id) setError(String(cause)); }
    finally { setEditTransition(current => current === id ? null : current); }
  };
  const finishQueueEdit = async (save: boolean) => {
    if (!editing || !session || sendingRef.current || composerBlockedRef.current) return;
    sendingRef.current = true; setEditSaving(true); setSending(true); setError(null);
    try {
      const draft = currentDraft.current, files = fileSnapshots(draft.pending);
      const text = mentionInputRef.current?.serialize() ?? draft.input;
      const saved = { ...editing, buffer: { text: draft.input, attachments: draft.uploaded, files } };
      await saveEditDraft(saved);
      if (save) for (const file of files) {
        file.stored ??= await uploadQueueAttachment(session.id, file.id, file.name, file.bytes);
        await saveEditDraft(saved);
      }
      await performQueue(save ? { type: "save_edit", entryId: editing.entryId, reservationId: editing.reservationId,
        viewId, text, attachments: [...draft.uploaded, ...files.flatMap(file => file.stored ? [file.stored] : [])].map(file => file.name) }
        : { type: "cancel_edit", entryId: editing.entryId, reservationId: editing.reservationId, viewId });
      await completeQueueEdit(editing, session.id);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { sendingRef.current = false; setSending(false); setEditSaving(false); }
  };

  useEffect(() => {
    const ended = () => {
      historyCache.current.clear();
      if (activeHistory.current) activeHistory.current.owner = undefined;
    };
    window.addEventListener(APP_SESSION_ENDED, ended);
    return () => window.removeEventListener(APP_SESSION_ENDED, ended);
  }, []);

  const loadOlderHistory = useCallback(async (viewport: HTMLElement | null) => {
    const history = activeHistory.current;
    const signal = streamAbortRef.current?.signal;
    if (!history || history.before === null || !history.ready || history.loadingOlder || !signal || signal.aborted) return;
    history.loadingOlder = true;
    setLoadingOlder(true);
    setOlderHistoryError(null);
    try {
      const page = await getConversationHistoryPage(history.id, history.before, signal);
      if (signal.aborted || activeHistory.current !== history) return;
      if (page.before !== null && (!Number.isSafeInteger(page.before) || page.before < 1 || page.before >= history.before))
        throw new Error("The older history cursor did not advance.");
      // Recent history can contain supplemental events for pending decisions outside that window.
      const current = new Set(history.events.map(event => event.seq));
      const older = page.events.filter(event => !current.has(event.seq));
      history.before = page.before;
      if (viewport) historyScrollAnchor.current = { viewport, top: viewport.scrollTop, height: viewport.scrollHeight };
      if (older.length) {
        history.events = [...older, ...history.events].sort((a, b) => a.seq - b.seq);
        setEvents(history.events.slice());
      }
      setHistoryBefore(page.before);
    } catch (cause) {
      if (!signal.aborted && activeHistory.current === history)
        setOlderHistoryError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      history.loadingOlder = false;
      if (!signal.aborted && activeHistory.current === history) setLoadingOlder(false);
    }
  }, []);

  useLayoutEffect(() => {
    const anchor = historyScrollAnchor.current;
    historyScrollAnchor.current = null;
    if (!anchor?.viewport.isConnected) return;
    const { viewport, top, height } = anchor;
    // The browser may already have preserved the reading position during the prepend.
    if (viewport.scrollTop === top) viewport.scrollTop = top + (viewport.scrollHeight - height);
    scrollTop.current = viewport.scrollTop;
    // A page of hidden events advances the cursor without producing another scroll event.
    if (historyBefore !== null && viewport.scrollTop <= HISTORY_LOAD_THRESHOLD_PX) void loadOlderHistory(viewport);
  }, [historyBefore, loadOlderHistory]);

  const rememberHistory = useCallback(() => {
    const history = activeHistory.current;
    if (!history?.ready || !history.owner || history.events.length > HISTORY_CACHE_EVENT_LIMIT) return;
    let payloadSize = 0;
    for (const event of history.events) {
      payloadSize += JSON.stringify(event).length;
      if (payloadSize > HISTORY_CACHE_PAYLOAD_LIMIT) return;
    }
    const cache = historyCache.current;
    cache.delete(history.id);
    cache.set(history.id, history);
    if (cache.size > HISTORY_CACHE_SIZE) cache.delete(cache.keys().next().value!);
  }, []);

  /** Attaches to one session and follows its log. Shared by reattach, switch and new. */
  const attach = useCallback((record: AssistantSession) => {
    if (activeSessionId.current !== record.id) setReview(null);
    streamAbortRef.current?.abort();
    rememberHistory();
    const cached = historyCache.current.get(record.id);
    historyCache.current.delete(record.id);
    const history: ConversationHistory =
      cached && cached.owner === record.createdBy && cached.after <= (record.lastEventSeq ?? 0)
        ? { ...cached, ready: false, loadingOlder: false }
        : { id: record.id, owner: record.createdBy, after: 0, before: null, events: [], usage: emptyContextUsage(record.id), ready: false, loadingOlder: false };
    const resumeAfter = history.after;
    activeHistory.current = history;
    activeSessionId.current = record.id;
    historyScrollAnchor.current = null;
    scrollTop.current = 0;
    setHistoryBefore(history.before);
    setLoadingOlder(false);
    setOlderHistoryError(null);
    setContextUsage(history.usage);
    setContextDetailsOpen(false);
    setSession(record);
    sessionSnapshot.current = record;
    if (isExecutionSettled(record)) setStopFailure(value => value?.sessionId === record.id ? undefined : value);
    setSubagentSnapshotThrough(record.lastEventSeq ?? 0);
    setHealth(null);
    setError(null);
    let retainedSend: PendingSend | null = null;
    try { retainedSend = readPendingSend(record.id); setPendingSend(retainedSend); setSendRecoveryBlocked(false); }
    catch (error) { setPendingSend(null); setSendRecoveryBlocked(true); setError(error instanceof Error ? error.message : String(error)); }
    setContextUnavailable(false);
    setWithoutAppDetails(false);
    setStatus(record.status);
    setActivity(null);
    setConnection("connecting");
    setHistoryReadyFor(null);
    setEvents(history.events.slice());
    setStreams(emptyTranscriptStreams());
    // Whatever was left unsent in this session, put back in the box. Per session, so switching away
    // and back returns your own half-written sentence rather than someone else's.
    setInput(readDraft(record.id, retainedSend?.draftText ?? record.handoffDraft?.text ?? ""));
    // Keep unsent files scoped to their conversation during tab switches in this browser.
    setPending(pendingBySession.current.get(record.id) ?? []);
    const savedFiles = readDraftAttachments(record.id) ?? record.handoffDraft?.attachments ?? [];
    const recoveredFiles = [...new Map([...savedFiles, ...(retainedSend?.attachments ?? [])].map(file => [file.name, file])).values()];
    setUploaded(recoveredFiles);
    if (retainedSend) writeDraftAttachments(record.id, recoveredFiles);
    try {
      if (!fullPage) window.localStorage.setItem(SESSION_STORAGE_KEY, record.id);
    } catch {
      // Private-mode storage refusal costs reattachment across reloads, nothing else.
    }

    const abort = new AbortController();
    const appendHistory = (event: AssistantEvent) => {
      history.events.push(event);
      if (history.ready || event.seq < 0) setEvents(history.events.slice());
    };
    let replaying = true;
    let replayFrom = record.lastEventSeq ?? 0;
    let latestModelRevision = record.selectionRevision ?? 0;
    const active = () => !abort.signal.aborted && activeSessionId.current === record.id;
    const refreshForEvent = (event: AssistantEvent) => !replaying || event.seq > replayFrom;
    // Replay can contain many revisions. Fold them into the first read after the stream
    // catches up. A newer live revision queues one replacement and invalidates the old reply.
    const queueRefresh = <T,>(read: () => Promise<T>, apply: (value: T) => void) => {
      let requested = 0;
      let started = 0;
      let inFlight = false;
      const flush = (duringReplay = false) => {
        if (!active() || replaying && !duringReplay || inFlight || requested === started) return;
        const revision = started = requested;
        inFlight = true;
        void read().then(value => { if (active() && requested === revision) apply(value); }).catch(() => {}).finally(() => {
          inFlight = false;
          flush();
        });
      };
      return {
        get pending() { return inFlight || requested !== started; },
        request(duringReplay = false) { requested++; flush(duringReplay); },
        flush,
      };
    };
    const settingsRefresh = queueRefresh(async () => ({
      titleRevision: titleChanges.current.get(record.id) ?? 0,
      value: await getSession(record.id, abort.signal),
    }), ({ value, titleRevision }) => {
      onSessionChange(value, titleRevision === (titleChanges.current.get(record.id) ?? 0) ? "snapshot" : "preserve");
    });
    const healthRefresh = queueRefresh(() => getHealth(record.id, abort.signal), setHealth);
    refreshActiveHealth.current = id => { if (id === record.id) healthRefresh.request(true); };
    streamAbortRef.current = abort;
    // Health also controls the composer while the first replay is still loading.
    healthRefresh.request(true);
    void streamEvents(
      record.id,
      (event) => {
        if (abort.signal.aborted) return;
        if (event.type === "conversation_history_window") {
          history.before = typeof event.before === "number" && Number.isSafeInteger(event.before) && event.before > 0 ? event.before : null;
          setHistoryBefore(history.before);
          return;
        }
        history.after = Math.max(history.after, conversationEventCursor(event));
        if (event.seq === -1 && event.type === "error") {
          // Show the terminal error without revealing an incomplete or previously authorized replay.
          history.ready = false;
          history.before = null;
          history.events = [];
          historyCache.current.delete(record.id);
          setHistoryBefore(null);
          setSubagentSnapshotThrough(null);
          setHistoryReadyFor(record.id);
        }
        suggestionsReceive(event);
        queueReceive(event);
        if ((event.type === "user_message" || event.type === "session_message_queue") && typeof event.lastUserPromptAt === "string") {
          const observed = event.lastUserPromptAt;
          const applyPrompt = (item: AssistantSession) => {
            if (item.id !== record.id) return item;
            const lastUserPromptAt = latestUserPromptAt(item.lastUserPromptAt, observed);
            return lastUserPromptAt === item.lastUserPromptAt ? item : { ...item, lastUserPromptAt };
          };
          if (sessionSnapshot.current) sessionSnapshot.current = applyPrompt(sessionSnapshot.current);
          setSession(current => current ? applyPrompt(current) : current);
          setSessions(current => {
            const index = current.findIndex(item => item.id === record.id);
            if (index < 0) return current;
            const updated = applyPrompt(current[index]);
            if (updated === current[index]) return current;
            const next = [...current];
            next[index] = updated;
            return next;
          });
        }
        if (event.type === "session_message_queue") return;
        if (event.type === "session_suggestion") return;
        if (event.type === "context_usage") {
          history.usage = applyContextUsage(history.usage, record.id, event);
          setContextUsage(history.usage);
          return;
        }
        if (event.type === "session_activity") {
          const update = event as unknown as SessionActivity;
          setActivity(current => current?.epoch === update.epoch && current.revision >= update.revision ? current : update);
          return;
        }
        if (event.type === "notice" && event.contextChanged === true) {
          // Replayed context boundaries also fence transient output left by the preceding run.
          history.usage = applyContextUsage(history.usage, record.id, { ...event, type: "context_usage", usage: null });
          setContextUsage(history.usage);
          setStreams(emptyTranscriptStreams());
          setActivity(null);
          if (event.seq > (record.lastEventSeq ?? 0)) {
            setContextNotice({ sessionId: record.id, seq: event.seq });
            if (refreshForEvent(event)) {
              settingsRefresh.request();
              healthRefresh.request();
            }
          }
        }
        if (event.type === "session_profile_changed" || event.type === "session_provider_changed") {
          const selectionRevision = typeof event.selectionRevision === "number" ? event.selectionRevision : undefined;
          const executionSelection = event.executionSelection as AssistantSession["executionSelection"] | null;
          const settings: Partial<AssistantSession> = typeof event.connectionId === "string" && (typeof event.connectionRevision === "number" || typeof event.connectionRevision === "string")
              && ["agent", "codex", "claude", "ollama"].includes(String(event.harnessKind)) && typeof event.providerLocked === "boolean"
              ? { connectionId: event.connectionId, connectionRevision: event.connectionRevision, harnessKind: event.harnessKind as AssistantSession["harnessKind"], providerLocked: event.providerLocked,
                ...(typeof event.connectionIdentity === "string" ? { connectionIdentity: event.connectionIdentity } : {}),
                ...(selectionRevision !== undefined ? { selectionRevision, executionSelection: executionSelection ?? undefined } : {}) } : {};
          const applySettings = (current: AssistantSession) => current.id === record.id && event.seq >= (current.lastEventSeq ?? 0)
            && (selectionRevision === undefined || selectionRevision >= (current.selectionRevision ?? 0))
            && activityTime({ updatedAt: event.ts }) >= activityTime(current)
            ? { ...current, ...settings, updatedAt: event.ts, lastEventSeq: event.seq } : current;
          // Profile notifications carry only a revision. Apply the fetched configuration atomically;
          // their later event timestamp must not make the saved record appear stale.
          if (event.type !== "session_profile_changed") {
            setSessions(current => current.map(applySettings));
            setSession(current => current ? applySettings(current) : current);
          }
          if (refreshForEvent(event)) {
            settingsRefresh.request();
            healthRefresh.request();
          }
          return;
        }
        if (event.type === "model_selection_changed") {
          const revision = Number(event.revision);
          const selection = event.selection as AssistantSession["executionSelection"];
          const apply = (current: AssistantSession) => current.id === record.id && revision > (current.selectionRevision ?? 0)
            ? { ...current, executionSelection: selection, selectionRevision: revision } : current;
          setSession(current => current ? apply(current) : current); setSessions(current => current.map(apply));
          // Keep the latest full profile snapshot aligned with the fast model event.
          if (revision > latestModelRevision) {
            latestModelRevision = revision;
            if (refreshForEvent(event)) settingsRefresh.request();
          }
          if (event.executor && event.message) appendHistory(event);
          return;
        }
        // A status/context update can make an in-flight snapshot too old to merge. A live
        // status also rechecks any admission fence captured before normal dispatch settled.
        const liveStatus = event.type === "session_status" && event.historical !== true;
        const capacityChanged = typeof event.waitingForProviderCapacity === "boolean"
          && event.waitingForProviderCapacity !== !!sessionSnapshot.current?.waitingForProviderCapacity;
        const unnamedMessage = event.type === "user_message" && !sessionSnapshot.current?.title
          && event.seq > (record.lastEventSeq ?? 0);
        if (liveStatus && (sessionSnapshot.current?.sourceAdmission || sessionSnapshot.current?.stopUnconfirmed || capacityChanged
          || (event.status === "idle" || event.status === "failed") && history.events.some(item => item.type === "question_answered"))
          || refreshForEvent(event) && (
            settingsRefresh.pending && (event.type === "user_message" || event.type === "app_context_changed" || liveStatus)
            || unnamedMessage || event.historical !== true && isProviderRecoveryNotice(event)
          )) settingsRefresh.request();
        if (event.type === "user_message") {
          const lock = (current: AssistantSession) => current.id === record.id
            ? { ...current, ...(current.providerLocked !== undefined ? { providerLocked: true } : {}), ...(current.profileLocked !== undefined ? { profileLocked: true } : {}) } : current;
          setSession(current => current ? lock(current) : current);
          setSessions(current => current.map(lock));
        }
        if (event.type === "app_context_changed") {
          const revision = Number(event.appContextRevision);
          setSessions(current => current.map(item => item.id === record.id && revision > (item.appContextRevision ?? 0)
            ? { ...item, appIds: event.appIds as string[], appContextRevision: revision, lastEventSeq: event.seq, updatedAt: activityTime({ updatedAt: event.ts }) > activityTime(item) ? event.ts : item.updatedAt } : item));
          setSession(current => current?.id === record.id && revision > (current.appContextRevision ?? 0)
            ? { ...current, appIds: event.appIds as string[], appContextRevision: revision, lastEventSeq: event.seq, updatedAt: activityTime({ updatedAt: event.ts }) > activityTime(current) ? event.ts : current.updatedAt } : current);
        }
        if (event.type === "assistant_delta") {
          setStreams(current => receiveTranscriptText(current, event));
          return;
        }
        if (event.type === "assistant_text" && !event.providerHistoryRecovered) {
          setStreams(current => receiveTranscriptText(current, event));
        }
        if (event.type === "session_status") {
          // Cancellation closes earlier approval cards, including when replaying a stopped turn.
          if (event.status === "cancelled") appendHistory(event);
          if (event.historical === true || event.seq < (sessionSnapshot.current?.lastEventSeq ?? 0)) return;
          const value = String(event.status ?? "idle");
          const previousStatus = sessionSnapshot.current?.status;
          setStatus(value);
          const recoverable = event.recoverableQuestionIds;
          const applyStatus = (item: AssistantSession) => item.id === record.id ? { ...item, status: value,
            ...("waitingForProviderCapacity" in event ? { waitingForProviderCapacity: event.waitingForProviderCapacity === true ? true as const : undefined } : {}),
            ...(Array.isArray(recoverable) && recoverable.every(id => typeof id === "string") ? { recoverableQuestionIds: recoverable } : {}),
            ...("providerStatusContact" in event ? { providerStatusContact: event.providerStatusContact as AssistantSession["providerStatusContact"] ?? undefined } : {}),
            ...("providerHistoryContact" in event ? { providerHistoryContact: event.providerHistoryContact as AssistantSession["providerHistoryContact"] ?? undefined } : {}),
            lastEventSeq: Math.max(item.lastEventSeq ?? 0, event.seq),
            updatedAt: activityTime({ updatedAt: event.ts }) > activityTime(item) ? event.ts : item.updatedAt } : item;
          setSessions(current => current.map(applyStatus));
          setSession(current => current ? applyStatus(current) : current);
          if (sessionSnapshot.current) {
            sessionSnapshot.current = applyStatus(sessionSnapshot.current);
            if (isExecutionSettled(sessionSnapshot.current)) setStopFailure(issue => issue?.sessionId === record.id ? undefined : issue);
          }
          if (!["running", "awaiting_approval", "awaiting_question"].includes(String(event.status))) {
            setActivity(null);
            setStreams(emptyTranscriptStreams());
            // A recovered Docker stop can clear a previously unavailable generation without
            // changing the selected provider or session. Refresh from its terminal event.
            if (refreshForEvent(event) || value !== previousStatus) healthRefresh.request();
          }
          return;
        }
        if (event.type === "session_deleted") {
          pendingDeletes.current.get(record.id)?.confirmation.abort();
          // Always detach immediately, even when this tab initiated the request. The HTTP response
          // may never arrive; a confirmed terminal event is already sufficient evidence of success.
          deletedSessionRef.current(record.id);
          return;
        }
        appendHistory(event);
      },
      abort.signal,
      (state) => {
        if (abort.signal.aborted) return;
        setConnection(state);
        // The stream reports connected only after its initial historical replay.
        // Keep this boundary through reconnects so an existing reader is not remounted.
        if (state === "connected") {
          if (!history.ready) setEvents(history.events.slice());
          history.ready = true;
          replaying = false;
          setHistoryReadyFor(record.id);
          settingsRefresh.flush();
          healthRefresh.flush();
        } else if (!replaying) {
          replaying = true;
          replayFrom = sessionSnapshot.current?.lastEventSeq ?? replayFrom;
        }
        if (state !== "connected") setActivity(null);
        if (state === "disconnected") setStreams(emptyTranscriptStreams());
      },
      { after: resumeAfter, recent: "turn" },
    );
  }, [onSessionChange, suggestionsReceive, queueReceive, fullPage, rememberHistory]);

  // A full-page selection is also a navigation: Shell must restore that exact session on reload.
  const navigateSelection = useCallback(async (sessionId: string | null, workspaceId?: string | null, replace = false) => {
    if (!fullPage) return;
    rememberWorkSelection(sessionId ? { sessionId } : workspaceId ? { workspaceId } : {});
    const route = new URL(window.location.href);
    route.searchParams.delete("workspace");
    if (!sessionId && workspaceId) route.searchParams.set("workspace", workspaceId);
    if (sessionId) route.searchParams.set("session", sessionId);
    else route.searchParams.delete("session");
    if (route.href !== window.location.href) window.history[replace ? "replaceState" : "pushState"](window.history.state, "", route);
    // Report an in-place selection to the host; opening a main surface reloads this document.
    for (const key of ["hosty_launch", "hosty_theme", "hosty_theme_preference"]) route.searchParams.delete(key);
    ui.reportSurfaceState({ route: `${route.pathname}${route.search}${route.hash}`, state: "ready" });
  }, [fullPage, ui]);
  const selectedRoute = useRef<string | null>(null);

  // Deletion clears the active conversation without creating or selecting another one.
  const detachDeleted = useCallback((sessionId: string) => {
    historyCache.current.delete(sessionId);
    setDeletionNotice(current => current?.sessionId === sessionId ? null : current);
    if (activeSessionId.current !== sessionId) return;
    activeHistory.current = null;
    streamAbortRef.current?.abort();
    activeSessionId.current = null;
    setSession(null);
    setError(null);
    setStatus("idle");
    setEvents([]);
    setStreams(emptyTranscriptStreams());
    setInput("");
    setPending([]);
    setUploaded([]);
    setContextUnavailable(false);
    setWithoutAppDetails(false);
    requestedSessionRef.current = null;
    selectedRoute.current = null;
    setRequestedSession(null);
    setSurfaceSessionId(null);
    setMobileDetails(false);
    setHistoryOpen(!fullPage);
    const retainedWorkspaceId = workspace?.id;
    setSelectedWorkspaceId(retainedWorkspaceId ?? null);
    void inventory.refresh();
    void navigateSelection(null, retainedWorkspaceId).catch(cause => setError(cause instanceof Error ? cause.message : String(cause)));
    try {
      if (!fullPage) window.localStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // An obsolete stored id is harmless: reattachment resolves it through the API.
    }
  }, [setHistoryOpen, fullPage, navigateSelection, workspace, inventory]);

  const remove = useCallback((sessionId: string, notifyFailure = true) => {
    const existing = pendingDeletes.current.get(sessionId);
    if (existing) return existing.result;
    if (notifyFailure) setDeletionNotice(current => current?.sessionId === sessionId ? null : current);
    const confirmation = new AbortController();
    setDeletingIds(current => new Set(current).add(sessionId));
    const result = deleteAndReconcileSession(sessionId, confirmation.signal).then(() => {
      clearDraft(sessionId);
      setSessions(current => current.filter(entry => entry.id !== sessionId));
      detachDeleted(sessionId);
    }).catch(cause => {
      if (notifyFailure) {
        setDeletionNotice({ id: ++nextDeletionNoticeId.current, sessionId, message: cause instanceof Error ? cause.message : String(cause) });
      }
      throw cause;
    }).finally(() => {
      pendingDeletes.current.delete(sessionId);
      setDeletingIds(current => {
        const next = new Set(current);
        next.delete(sessionId);
        return next;
      });
    });
    pendingDeletes.current.set(sessionId, { confirmation, result });
    return result;
  }, [detachDeleted]);
  const workspaceDeletion = useWorkspaceDeletion(inventory.refresh);
  const deletingSessionIds = deletingIds;

  const selectSession = (selection: string | AssistantSession) => {
    const id = typeof selection === "string" ? selection : selection.id;
    if (deletingSessionIds.has(id)) return;
    selectionIntent.current++;
    setSelectedWorkspaceId(null); setWorkspaceToResolve(null);
    selectedRoute.current = fullPage ? id : null;
    requestedSessionRef.current = id;
    setSurfaceSessionId(null);
    setRequestedSession(selection);
    setMobileSessions(false); setMobileDetails(false); setReview(null);
  };
  const pickSession = (record: Pick<AssistantSession, "id">) => selectSession(record.id);

  const clearActiveConversation = useCallback(() => {
    selectionIntent.current++;
    streamAbortRef.current?.abort(); activeSessionId.current = null;
    rememberHistory();
    activeHistory.current = null;
    requestedSessionRef.current = null; selectedRoute.current = null;
    setRequestedSession(null); setSurfaceSessionId(null); setSession(null);
    setStatus("idle"); setEvents([]); setStreams(emptyTranscriptStreams()); setInput(""); setPending([]); setUploaded([]);
    setPendingSend(null); setError(null);
  }, [rememberHistory]);
  const pickWorkspace = (target: DevelopmentWorkspace, matched?: AssistantSession) => {
    if (workspaceDeletion.pending.has(target.id) || target.workflow.state === "deleting") return;
    const record = matched && !deletingSessionIds.has(matched.id) ? matched
      : rememberedWorkspaceSession(target, sessions.filter(entry => !deletingSessionIds.has(entry.id)));
    setMobileSessions(false); setMobileDetails(false); setReview(null); setWorkspaceVisible(true);
    if (record) pickSession(record);
    else {
      clearActiveConversation(); setSelectedWorkspaceId(target.id); setWorkspaceToResolve(null);
      void navigateSelection(null, target.id);
    }
  };
  const workspaceActions = useWorkspaceSessionActions(workspace, inventory.refresh, selectSession, () => selectionIntent.current);
  const creatingWorkspaceSession = workspaceActions.busy && workspaceActions.pending?.kind === "new";
  useEffect(() => {
    if (!fullPage) return;
    const onPop = () => {
      clearActiveConversation();
      const params = new URLSearchParams(window.location.search);
      const id = params.get("session"), target = params.get("workspace");
      rememberWorkSelection(id ? { sessionId: id } : target ? { workspaceId: target } : {});
      setSelectedWorkspaceId(target); setWorkspaceToResolve(target); setMobileSessions(!id && !target);
      if (id) { requestedSessionRef.current = id; setRequestedSession(id); }
      else if (!target) void navigateSelection(null);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [fullPage, clearActiveConversation, navigateSelection]);
  useEffect(() => {
    if (!workspaceToResolve || !ready || inventory.loading || inventory.error) return;
    const target = inventory.workspaces.find(w => w.id === workspaceToResolve && w.workflow.state !== "deleted");
    let cancelled = false;
    void listSessions().then(records => {
      if (cancelled) return;
      setWorkspaceToResolve(null);
      if (!target) { setError("This workspace is unavailable."); return; }
      acceptSessionList(records);
      const record = rememberedWorkspaceSession(target, records);
      if (record) {
        requestedSessionRef.current = record.id; setRequestedSession(record.id);
      }
      const route = new URL(window.location.href);
      for (const key of ["hosty_launch", "hosty_theme", "hosty_theme_preference"]) route.searchParams.delete(key);
      ui.reportSurfaceState({ route: `${route.pathname}${route.search}${route.hash}`, state: "ready" });
    }).catch(cause => { if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { cancelled = true; };
  }, [workspaceToResolve, ready, inventory.loading, inventory.error, inventory.workspaces, ui, acceptSessionList]);

  const startNew = useCallback(() => {
    const pending = newSessionRequest.current;
    if (pending?.intent === selectionIntent.current) return pending.result;
    const intent = ++selectionIntent.current;
    setError(null);
    setCreatingSession(true);
    const request = createSession({}).then(async record => {
      setSessions((current) => [record, ...current]);
      if (selectionIntent.current !== intent) return;
      setHistoryOpen(false);
      setSelectedWorkspaceId(null); setWorkspaceToResolve(null);
      attach(record); setReview(null); setMobileSessions(false);
      await navigateSelection(record.id);
      return record;
    }).catch(cause => {
      if (selectionIntent.current === intent) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setMobileSessions(false);
      }
      return undefined;
    }).finally(() => {
      if (newSessionRequest.current?.intent !== intent) return;
      newSessionRequest.current = null;
      setCreatingSession(false);
    });
    newSessionRequest.current = { intent, result: request };
    return request;
  }, [attach, setHistoryOpen, navigateSelection]);

  // The session before the data, as on the settings page: a launch code that has not been spent yet
  // means every request below is answered 401 by a gateway that is working correctly.
  useEffect(() => {
    let cancelled = false;
    const startupIntent = selectionIntent.current;
    void (async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const requestedWorkspace = fullPage ? params.get("workspace") : null;
        if (requestedWorkspace) { setSelectedWorkspaceId(requestedWorkspace); setWorkspaceToResolve(requestedWorkspace); setMobileSessions(false); }
        const requested = params.get("session");
        if (requested && /^[a-zA-Z0-9-]+$/.test(requested)) {
          requestedSessionRef.current = requested;
          setRequestedSession(requested); setMobileSessions(false);
        }
        // Listed separately from the health probe because a failure means different things: no
        // harness is a state to show, while no *list* is not knowledge of an empty fleet of sessions.
        const harness = await getHealth();
        const list = await listSessions().catch(() => null);
        if (list) {
          // Only after a successful listing. A transient failure answered as "no sessions" would have
          // this delete every saved draft — turning a network blip into permanent loss of exactly the
          // text this feature exists to protect.
          pruneDrafts(list.map((record) => record.id));
        }
        if (cancelled) {
          return;
        }
        setHealth(harness);
        // An unavailable listing leaves the list as it was rather than emptying it: "we could not
        // ask" and "there are none" are different statements, and only one of them is knowledge.
        if (list) acceptSessionList(list);
        else setSessionListStatus("unavailable");
        if (selectionIntent.current !== startupIntent) return;

        // Reattach first: the stream replays from seq 0, which rebuilds unresolved approval cards.
        let stored: string | null = null;
        let storedWorkspace: string | undefined;
        let restoreHistory = false;
        try {
          if (fullPage) {
            const selection = readWorkSelection(window.location.pathname);
            stored = selection?.sessionId ?? null;
            storedWorkspace = selection?.workspaceId;
          } else stored = window.localStorage.getItem(SESSION_STORAGE_KEY);
          restoreHistory = window.localStorage.getItem(HISTORY_STORAGE_KEY) === "true";
        } catch {
          // Private-mode storage can refuse reads as well as writes; that costs reattachment, and
          // must not take the whole page down with it.
        }
        // URL and embedder requests win without even fetching an unrelated saved conversation.
        if (requestedSessionRef.current || requestedWorkspace) {
          if (fullPage) rememberWorkSelection(requestedSessionRef.current ? { sessionId: requestedSessionRef.current } : { workspaceId: requestedWorkspace! });
          return;
        }
        if (storedWorkspace) {
          setSelectedWorkspaceId(storedWorkspace); setWorkspaceToResolve(storedWorkspace); setMobileSessions(false);
          await navigateSelection(null, storedWorkspace, true);
          return;
        }
        const previous = stored ? await getSession(stored).catch(() => null) : null;
        if (cancelled || selectionIntent.current !== startupIntent) {
          return;
        }

        if (requestedSessionRef.current || requestedWorkspace) return;
        setShowSessions(restoreHistory);

        if (previous) {
          attach(previous);
          if (fullPage) { setMobileSessions(false); await navigateSelection(previous.id, null, true); }
          return;
        }

        // Deleting the last session leaves an empty history, including after a reload.
        if (restoreHistory || fullPage) return;

        // Created because nothing was stored — and added to the list, or "Recent sessions" would
        // say there are none while one is open, and switching away would strand it.
        const created = await createSession({});
        if (cancelled || selectionIntent.current !== startupIntent) {
          return;
        }
        setSessions((current) => [created, ...current]);
        attach(created);
      } catch (cause) {
        if (!cancelled) {
          setSessionListStatus(current => current === "loading" ? "unavailable" : current);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (!cancelled) {
          setReady(true);
        }
      }
    })();

    return () => {
      cancelled = true;
      streamAbortRef.current?.abort();
    };
  }, [attach, fullPage, navigateSelection, acceptSessionList]);

  /**
   * An "ask the assistant" handed in by the embedder.
   *
   * It fills the draft and **stops there** — nothing is sent. That is the load-bearing rule, not a
   * nicety: text that originates outside the operator must not become agent behaviour without a
   * human between them, and an error message is exactly the shape a prompt injection arrives in. The
   * provenance line is part of the same rule: the operator has to be able to see everything the
   * model will, including where it came from.
   */
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      // Sender verification against the embedder's origin lands with the *public* message in the
      // routing deliverable, which is where its tests live. Today the only sender is Shell posting
      // into its own panel frame; the rule that actually holds the design up — the operator sends,
      // never the app — is enforced below by filling the draft and stopping.
      if (event.source !== window.parent) {
        return;
      }
      const data = event.data as
        | { type?: unknown; text?: unknown; sourceAppId?: unknown; sessionId?: unknown; draft?: unknown }
        | null;
      if (!data) {
        return;
      }

      if (data.type === "hosty:open-assistant-session" && typeof data.sessionId === "string") {
        selectionIntent.current++;
        // Shell can also hand off an error to a fresh session. Resolve the session through the
        // authenticated API before filling its draft; never submit this untrusted text.
        requestedDraftRef.current = typeof data.draft === "string" ? {
          sessionId: data.sessionId,
          text: data.draft.length > MAX_ASK_CHARS ? `${data.draft.slice(0, MAX_ASK_CHARS)}\n[Error truncated; use Copy in Shell for the full text.]` : data.draft,
          sourceAppId: typeof data.sourceAppId === "string" ? data.sourceAppId : "",
        } : null;
        requestedSessionRef.current = data.sessionId;
        setSurfaceSessionId(data.sessionId);
        setRequestedSession(data.sessionId);
        return;
      }

      if (data.type !== "hosty:ask-assistant" || typeof data.text !== "string") {
        return;
      }

      const text = data.text.slice(0, MAX_ASK_CHARS);
      const sourceAppId = typeof data.sourceAppId === "string" ? data.sourceAppId : "";
      // After deleting the active session, history intentionally has no attached conversation.
      // An explicit ask may start one, but still only fills its draft and never sends a message.
      if (!activeSessionId.current) {
        void startNew().then(record => {
          if (record && activeSessionId.current === record.id) {
            setInput(current => composeAskDraft(current, text, sourceAppId));
          }
        });
        return;
      }
      setHistoryOpen(false);
      setInput((current) => composeAskDraft(current, text, sourceAppId));
      composerRef.current?.focus();
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [startNew, setHistoryOpen]);

  // Shell can create a session after the initial list was fetched. Resolve the requested id
  // through the authenticated API, and never replace a newer request with an older response.
  useEffect(() => {
    if (!requestedSession || !ready) return;
    let cancelled = false;
    const draft = requestedDraftRef.current;
    const details = typeof requestedSession === "string" ? getSession(requestedSession) : Promise.resolve(requestedSession);
    void details.then(async record => {
      if (cancelled) return;
      if (record.id !== requestedSessionId) throw new Error("The requested session is unavailable.");
      setSessions(current => {
        const listed = current.find(item => item.id === record.id);
        const lastUserPromptAt = latestUserPromptAt(listed?.lastUserPromptAt, record.lastUserPromptAt);
        return [{ ...record, lastUserPromptAt }, ...current.filter(item => item.id !== record.id)];
      });
      if (selectedRoute.current === record.id) {
        selectedRoute.current = null;
        await navigateSelection(record.id);
        if (cancelled) return;
      }
      else if (fullPage) {
        const workspaceId = new URLSearchParams(window.location.search).get("workspace");
        rememberWorkSelection(workspaceId ? { workspaceId } : { sessionId: record.id });
      }
      setSelectedWorkspaceId(null);
      attach(record);
      // A repeated delivery/reload must not append the same error or replace an operator's draft.
      if (draft?.sessionId === record.id && !readDraft(record.id)) {
        const text = composeAskDraft("", draft.text, draft.sourceAppId);
        writeDraft(record.id, text);
        setInput(text);
      }
      requestedDraftRef.current = null;
      setHistoryOpen(false);
      requestedSessionRef.current = null;
      setRequestedSession(null);
      composerRef.current?.focus();
    }).catch(cause => {
      if (!cancelled) { requestedSessionRef.current = null; setError(cause instanceof Error ? cause.message : String(cause)); setRequestedSession(null); }
    });
    return () => { cancelled = true; };
  }, [attach, requestedSession, requestedSessionId, ready, setHistoryOpen, navigateSelection, fullPage]);

  // Written on change rather than on unload: a closed laptop, a crashed tab and a navigation away all
  // skip unload handlers, and those are exactly the cases where the text matters most.
  useEffect(() => {
    if (session && !editing && !editLocked && readDraft(session.id) !== draftStorageText(input)) writeDraft(session.id, input);
  }, [input, session, editing, editLocked]);

  useEffect(() => {
    const refreshPending = () => {
      if (!session) return;
      try { setPendingSend(readPendingSend(session.id)); setSendRecoveryBlocked(false); }
      catch (error) { setSendRecoveryBlocked(true); setError(error instanceof Error ? error.message : String(error)); }
    };
    const changed = (event: StorageEvent) => {
      if (session && event.key === PENDING_SEND_PREFIX + session.id) refreshPending();
      if (session && !editing && !editLocked && event.key === `hosty.assistant.draft.${session.id}`) {
        const shown = queueScope ? displayedDrafts.current.get(queueScope) : undefined;
        const generation = draftGeneration.current.get(session.id) ?? 0;
        if (shown?.generation === generation && event.newValue === "" && event.oldValue === draftStorageText(shown.entry.draftText))
          shown.externallyClearedAt = generation + 1;
        draftInteracted(); setInput(event.newValue ?? "");
      }
      if (session && !editing && !editLocked && event.key === `hosty.assistant.attachments.${session.id}`) setUploaded(readDraftAttachments(session.id) ?? []);
    };
    window.addEventListener("storage", changed);
    window.addEventListener(PENDING_SEND_CHANGED, refreshPending);
    return () => { window.removeEventListener("storage", changed); window.removeEventListener(PENDING_SEND_CHANGED, refreshPending); };
  }, [session, draftInteracted, editing, editLocked, queueScope]);

  // Overlay live status while retaining stream updates for previously selected sessions.
  const listedSessions = useMemo(
    () => session ? sessions.map(record => record.id === session.id ? { ...record, status, providerStatusContact: session.providerStatusContact, waitingForProviderCapacity: session.waitingForProviderCapacity } : record) : sessions,
    [sessions, session, status],
  );

  const appIconMetadata = useMemo(() => [...new Map([
    ...listedSessions.flatMap(record => record.contextApps ?? []), ...(session?.contextApps ?? []),
  ].map(app => [app.id, app])).values()], [listedSessions, session?.contextApps]);

  useEffect(() => {
    publishAttention(waitingCount(listedSessions));
  }, [listedSessions]);

  useEffect(() => {
    let cancelled = false;
    listAppNames()
      .then((names) => {
        if (!cancelled) {
          setAppNames(names);
        }
      })
      .catch(() => {
        // Labels stay as the wire names. Not surfaced: an operator cannot act on it, and the
        // transcript is still readable, just less friendly.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const acceptSend = useCallback(async (request: PendingSend) => {
    const sentNames = new Set(request.attachments.map(file => file.name));
    const settled = await withPendingSendLock(request.sessionId, () => {
      if (readPendingSend(request.sessionId)?.clientRequestId !== request.clientRequestId) return false;
      // Retire the original draft before releasing its journal; another view cannot claim it
      // between confirmation and cleanup. Storage failure keeps the original receipt recoverable.
      if (readDraft(request.sessionId) === draftStorageText(request.draftText)) {
        writeDraft(request.sessionId, "");
        if (readDraft(request.sessionId)) throw new Error("The message was accepted, but its saved draft could not be cleared. Retry checks the same receipt.");
      }
      const remaining = readDraftAttachments(request.sessionId)?.filter(file => !sentNames.has(file.name)) ?? [];
      if (!writeDraftAttachments(request.sessionId, remaining)) throw new Error("The message was accepted, but its saved attachments could not be cleared. Retry checks the same receipt.");
      if (request.executorChange && JSON.stringify(readExecutorDraft(request.sessionId)?.choice) === JSON.stringify(request.executorChange))
        saveExecutorDraft(request.sessionId, null);
      forgetPendingSend(request);
      return true;
    });
    if (!settled) return;
    setSessions(current => current.map(item => item.id === request.sessionId ? { ...item, handoffDraft: undefined } : item));
    setSession(current => current?.id === request.sessionId ? { ...current, handoffDraft: undefined } : current);
    if (activeSessionId.current !== request.sessionId) return;
    setPendingSend(current => current?.clientRequestId === request.clientRequestId ? null : current);
    setContextUnavailable(false); setWithoutAppDetails(false);
    setUploaded(current => current.filter(file => !sentNames.has(file.name)));
    setInput(current => current === request.draftText ? "" : current);
    const named = await getSession(request.sessionId).catch(() => null);
    if (named && activeSessionId.current === request.sessionId) onSessionChange(named);
  }, [onSessionChange]);

  const confirmCapacityWait = useCallback(async (cause: unknown, request: PendingSend) => {
    if (!(cause instanceof AssistantApiError) || cause.status !== 409 || cause.code !== "provider_busy") return false;
    const observed = await getSession(request.sessionId).catch(() => null);
    if (!observed?.waitingForProviderCapacity || observed.sourceAdmission?.clientRequestId !== request.clientRequestId) return false;
    if (activeSessionId.current === request.sessionId) onSessionChange(observed);
    return true;
  }, [onSessionChange]);

  const capacitySend = useRef<string | null>(null);
  const capacityRequestId = session?.sourceAdmission?.clientRequestId;
  useEffect(() => {
    if (!pendingSend || session?.id !== pendingSend.sessionId) return;
    if (session.waitingForProviderCapacity && capacityRequestId === pendingSend.clientRequestId) {
      capacitySend.current = pendingSend.clientRequestId;
      return;
    }
    if (capacityRequestId || capacitySend.current !== pendingSend.clientRequestId) return;
    // The server retried this send. Read its receipt before retiring the browser's original draft.
    let active = true;
    void getMessageReceipt(pendingSend.sessionId, pendingSend.clientRequestId).then(receipt => {
      if (active && receipt.state === "accepted") return acceptSend(pendingSend);
    }).catch(() => { /* Keep the journal available for an explicit receipt check. */ });
    return () => { active = false; };
  }, [pendingSend, session?.id, session?.waitingForProviderCapacity, capacityRequestId, acceptSend]);

  const recoverSend = useCallback(async () => {
    if (!pendingSend || sendingRef.current || sendRecoveryBlocked || composerBlockedRef.current) return;
    const request = pendingSend;
    sendingRef.current = true; setSending(true); setError(null);
    try {
      const receipt = await retryPendingSend(request);
      if (receipt?.state === "accepted") await acceptSend(request);
      else if (receipt?.state === "rejected") {
        forgetPendingSend(request);
        if (activeSessionId.current === request.sessionId) setPendingSend(current => current?.clientRequestId === request.clientRequestId ? null : current);
        throw new Error(receipt.error?.message ?? "The message was not sent. Review the draft before sending again.");
      } else throw new Error("This message may already have been sent. Inspect the conversation; this check did not resend it.");
    } catch (error) {
      if (!await confirmCapacityWait(error, request) && activeSessionId.current === request.sessionId)
        setError(error instanceof Error ? error.message : String(error));
    } finally { sendingRef.current = false; setSending(false); }
  }, [pendingSend, sendRecoveryBlocked, acceptSend, confirmCapacityWait]);

  const send = async () => {
    if (editLocked) return;
    if (editing) { await finishQueueEdit(true); return; }
    const text = (mentionInputRef.current?.serialize() ?? input).trim();
    if (!session || (!sendOriginalMessage && !hasMessageContent(text, pending.length, uploaded.length)) || pendingSend || sendRecoveryBlocked || composerBlockedRef.current
      || sendingRef.current || providerSavingRef.current || contextSaving || mentionSavingRef.current || !queueSnapshot || !queueScope || !composerDraftReady) return;
    if (executor.error || executorSendBlocked) return;
    const id = session.id, snapshot = { input, pending, uploaded, generation: draftGeneration.current.get(session.id) ?? 0 };
    const composerDraftId = displayedDrafts.current.get(queueScope)?.entry.id ?? (composerDraft?.accepted ? undefined : composerDraft?.id);
    queueingDraft.current = { sessionId: id, generation: snapshot.generation };
    sendingRef.current = true; setSending(true); setQueueingDraftFor(id); setError(null); setDraftSendFailure(null);
    try {
      const fileEdit = draftFileWrites.current.get(queueScope);
      if (fileEdit && fileEdit.id === composerDraftId) await fileEdit.saved;
      if (executor.draft) {
        const draft = executor.draft;
        const request = await withOutboxLock(queueScope, async () => {
          if (JSON.stringify(readExecutorDraft(id)) !== JSON.stringify(draft) || await listOutbox(queueScope).then(rows => rows.length > 0) || readPendingSend(id))
            throw new Error("The draft or agent selection changed in another view. Review it before sending.");
          const options = await getExecutorOptions(id);
          if (options.blockedReason || options.replySeq !== draft.choice.replySeq || options.selectionRevision !== draft.choice.expectedRevision)
            throw new Error(options.blockedReason || "The reply or agent settings changed. Review the selection before sending.");
          const attachments = [...uploaded];
          for (const file of pending) {
            const stored = await uploadAttachment(id, file);
            // Another tab can edit uploaded references while this transfer is in flight.
            // Retain the successful upload there; claimPendingSend checks the reviewed list.
            const latest = [...(readDraftAttachments(id) ?? []), stored];
            if (!writeDraftAttachments(id, latest)) throw new Error("Could not save uploaded attachments. Allow browser storage before sending.");
            attachments.push(stored);
            pendingBySession.current.set(id, (pendingBySession.current.get(id) ?? []).filter(item => item !== file));
            if (activeSessionId.current === id) { setPending(current => current.filter(item => item !== file)); setUploaded(latest); }
            const removed = composerFileId(file);
            if (removed && displayedComposerFiles.current.get(queueScope)?.has(removed)) await removeComposerFiles(queueScope, [removed]);
          }
          const request: PendingSend = { version: 1, sessionId: id, clientRequestId: crypto.randomUUID(), text, draftText: input, attachments,
            appContextRevision: session.appContextRevision ?? 0, selectionRevision: draft.choice.expectedRevision, withoutAppDetails,
            promptSuggestions: suggestions.preference?.enabled, executorChange: draft.choice };
          await claimPendingSend(request);
          return request;
        });
        let receipt;
        try { receipt = await dispatchPendingSend(request); }
        catch (cause) {
          if (await confirmCapacityWait(cause, request)) return;
          if (isMessageAdmissionRejection(cause, request.executorChange)) forgetPendingSend(request);
          throw cause;
        }
        if (receipt?.state === "accepted") await acceptSend(request);
        else if (receipt?.state === "rejected") {
          forgetPendingSend(request);
          throw new Error(receipt.error?.message ?? "The message was refused. Review your draft and agent selection.");
        } else throw new Error("The send is awaiting confirmation. Check the original request before sending again.");
        return;
      }
      const accepted = await messageQueue.enqueue({ text, draftText: input, files: pending, attachments: uploaded, composerDraftId,
        promptSuggestions: suggestions.preference?.enabled === true, withoutAppDetails });
      if (accepted?.preserveComposerDraft) return;
      // Retire this session's persisted snapshot even if the operator switched away before acknowledgement.
      // Compare before clearing so a newer draft from another view survives the acknowledgement.
      if (readDraft(id) === draftStorageText(snapshot.input)
        && (draftGeneration.current.get(id) ?? 0) === snapshot.generation) writeDraft(id, "");
      writeDraftAttachments(id, (readDraftAttachments(id) ?? snapshot.uploaded).filter(file => !snapshot.uploaded.some(sent => sent.name === file.name)));
      const retained = pendingBySession.current.get(id);
      if (retained) pendingBySession.current.set(id, retained.filter(file => !snapshot.pending.includes(file)));
      // A newer draft from another view survives the accepted submission.
      if (activeSessionId.current === id) {
        setComposerEpoch(current => current + 1);
        setInput(current => (draftGeneration.current.get(id) ?? 0) === snapshot.generation && current === snapshot.input ? "" : current);
        setPending(current => current.filter(file => !snapshot.pending.includes(file)));
        setUploaded(current => current.filter(file => !snapshot.uploaded.includes(file)));
        setWithoutAppDetails(false); setContextUnavailable(false);
      }
    } catch (cause) {
      setDraftSendFailure({ sessionId: id, message: cause instanceof Error && cause.message
        ? cause.message : "Could not confirm the message was queued. Your draft was kept." });
    } finally {
      queueingDraft.current = null;
      sendingRef.current = false; setSending(false); setQueueingDraftFor(null);
    }
  };

  const refreshExecutionStatus = useCallback(async (id: string, includeQueue = false) => {
    if (activeSessionId.current !== id) return;
    await Promise.all([
      getSession(id).then(current => {
        if (activeSessionId.current !== id) return;
        const latest = sessionSnapshot.current;
        onSessionChange(current);
        if (latest && (activityTime(current) < activityTime(latest) || (current.lastEventSeq ?? 0) < (latest.lastEventSeq ?? 0))) return;
        setStatus(current.status);
        if (isExecutionSettled(current)) setStopFailure(value => value?.sessionId === id ? undefined : value);
      }),
      includeQueue ? refreshQueueStatus() : null,
    ]);
  }, [onSessionChange, refreshQueueStatus]);

  const stop = useCallback(async () => {
    if (!session || !running && !session.sourceAdmission && !session.waitingForProviderCapacity && !session.workerRun || (sendingRef.current && !queueingDraft.current) || providerSavingRef.current || stoppingRef.current) return;
    const id = session.id;
    const sequence = sessionSnapshot.current?.lastEventSeq ?? 0;
    stoppingRef.current = id;
    setStoppingSession(id);
    try {
      await stopSession(id);
      setStopFailure(value => value?.sessionId === id ? undefined : value);
      await refreshExecutionStatus(id, true).catch(() => {});
    } catch (cause) {
      const latest = sessionSnapshot.current;
      const settled = latest?.id === id && (latest.lastEventSeq ?? 0) > sequence && isExecutionSettled(latest);
      if (activeSessionId.current === id && !settled) setStopFailure({ sessionId: id, issue: recoveryIssue(cause) });
    } finally {
      stoppingRef.current = null;
      setStoppingSession(null);
    }
  }, [session, running, refreshExecutionStatus]);

  useEffect(() => {
    deletedSessionRef.current = (sessionId: string) => {
      setSessions(current => current.filter(entry => entry.id !== sessionId));
      clearDraft(sessionId);
      detachDeleted(sessionId);
    };
  }, [detachDeleted]);

  const rename = useCallback(async (sessionId: string, title: string) => {
    setError(null);
    const original = sessions.find(record => record.id === sessionId)
      ?? (sessionSnapshot.current?.id === sessionId ? sessionSnapshot.current : null);
    const renameFrom = original?.title ?? null;
    const revision = (titleChanges.current.get(sessionId) ?? 0) + 1;
    titleChanges.current.set(sessionId, revision);
    try {
      const record = await renameSession(sessionId, title);
      if (titleChanges.current.get(sessionId) === revision) onSessionChange(record, { renameFrom });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (titleChanges.current.get(sessionId) === revision) titleChanges.current.set(sessionId, revision + 1);
    }
  }, [onSessionChange, sessions]);

  const decide = useCallback(
    async (approvalId: string, decision: "allow" | "deny", message?: string) => {
      if (!session) {
        return;
      }
      await resolveApproval(session.id, approvalId, decision, message);
    },
    [session],
  );

  const answer = useCallback(
    async (questionId: string, answers: QuestionAnswers) => {
      if (!session) {
        return;
      }
      await resolveQuestion(session.id, questionId, answers);
    },
    [session],
  );

  const resumeAnswer = async (questionId: string) => {
    if (!session || resumingQuestion) return;
    setResumingQuestion(questionId); setError(null);
    try { await resumeSavedQuestion(session.id, questionId); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally {
      await refreshExecutionStatus(session.id).catch(() => {});
      setResumingQuestion(null);
    }
  };

  const decidedApprovals = useMemo(() => approvalDecisions(events), [events]);
  const cancelledQuestionIds = useMemo(() => cancelledQuestions(events), [events]);

  // Answered questions collapse to their chosen values, the same way a resolved approval collapses to
  // a badge — a replayed transcript must not offer buttons for a pause that is already over.
  const answeredQuestions = useMemo(() => questionAnswers(events), [events]);

  // Which message each uploaded file belongs to, so a claimed file is drawn under its message and
  // nowhere else.
  const attachmentIndex = useMemo(() => indexAttachments(events), [events]);
  const orderedEvents = useMemo(() => orderedHistory(events), [events]);
  const nativeTranscript = useMemo(() => nativeAgentTranscript(orderedEvents, streams.children), [orderedEvents, streams.children]);
  const nativeThreads = useMemo(() => {
    if (!session?.id || historyLoading || (requestedSessionId && requestedSessionId !== session.id)) return [];
    return Array.from(nativeTranscript.agents.values(), agent => {
      const observed = nativeAgentStatus(agent, connection === "connected" && agent.source.runId !== session.providerStatusContact?.runId);
      return { key: agent.key, label: agent.label, parent: agent.parentLabel, status: [observed.label, observed.detail].filter(Boolean).join(" · ") };
    });
  }, [nativeTranscript.agents, connection, historyLoading, requestedSessionId, session]);
  const sessionTranscript = useMemo(() => sessionSubagentTranscript(nativeTranscript.events, session?.subagents, subagentSnapshotThrough, historyBefore),
    [nativeTranscript.events, session?.subagents, subagentSnapshotThrough, historyBefore]);
  const admissionRequestId = session?.sourceAdmission?.clientRequestId;
  const recoveryCode = localStopIssue?.code ?? session?.storageRecovery?.code;
  const items = useMemo(() => {
    const activeTurn = recoveryVisible ? sessionTranscript.findLastIndex(event => event.type === "user_message"
      && (!admissionRequestId || admissionRequestId === event.clientRequestId)) : -1;
    const visibleTranscript = activeTurn < 0 ? sessionTranscript : sessionTranscript.filter((event, index) =>
      index <= activeTurn || !(isProviderRecoveryNotice(event) || recoveryCode && event.type === "notice" && event.code === recoveryCode));
    return transcriptItems(visibleTranscript, attachmentIndex.claimed, decidedApprovals, true);
  }, [sessionTranscript, attachmentIndex, decidedApprovals, recoveryVisible, admissionRequestId, recoveryCode]);
  const feedbackTranscript = useFeedbackTranscript(session?.id, events, !historyLoading && !showSessions);
  const mcpActivity = useMemo(() => contextDetailsOpen ? observedMcpActivity(events) : EMPTY_MCP_ACTIVITY, [events, contextDetailsOpen]);

  const pendingQuestion = status === "awaiting_question" ? events.find(event =>
    event.type === "question_request" && event.seq >= contextBoundary && event.providerHistoryEarlier !== true
    && !cancelledQuestionIds.has(transcriptDecisionId(event)) && !answeredQuestions.has(transcriptDecisionId(event))
  ) : undefined;

  const createAppAction = fullPage ? session ? (
    <CreateApp key={`creation-${session.id}`} session={session} openOnMount={openAppCreation}
      onOpened={() => setOpenAppCreation(false)} busy={running || sending || stopping || providerSaving}
      onChange={record => { onSessionChange(record); void inventory.refresh(); }} />
  ) : (
    <Button variant="ghost" size="icon-sm" aria-label="Create app" title="Create app" disabled={!ready || openAppCreation}
      onClick={() => {
        setOpenAppCreation(true);
        void startNew().then(record => { if (!record) setOpenAppCreation(false); });
      }}><Plus aria-hidden /></Button>
  ) : null;

  const navigationToggle = fullPage && <Button className="md:hidden shrink-0" size="icon-sm" variant="ghost"
    aria-label={`Show ${navigationTitle.toLowerCase()}`} title={`Show ${navigationTitle.toLowerCase()}`}
    onClick={() => { setMobileSessions(true); setMobileDetails(false); }}><PanelLeft aria-hidden /></Button>;
  const workspaceToggle = fullPage && workspace && <Button size="icon-sm" variant="ghost" aria-label="Workspace details" title="Workspace details"
    aria-expanded={narrowWorkspace ? mobileDetails : workspaceVisible}
    onClick={() => { if (narrowWorkspace) { setMobileDetails(v => !v); setMobileSessions(false); } else setWorkspaceVisible(v => !v); }}><PanelRight aria-hidden /></Button>;
  // Inventory reads can discover a title changed in another window. Use the same accepted
  // metadata as navigation without replacing this chat's live execution/configuration state.
  const listedSession = session ? sessions.find(record => record.id === session.id) : undefined;
  const sessionTitle = listedSession && activityTime(listedSession) >= activityTime(session!)
    && (listedSession.lastEventSeq ?? 0) >= (session?.lastEventSeq ?? 0) ? listedSession.title : session?.title;

  const failuresInDetails = !!workspace && workspaceModal && !review;
  const deletionFailures = fullPage && <WorkspaceDeletionFailures deletion={workspaceDeletion} className="shrink-0 border-b px-4 py-2" />;

  return (
    <div className={`harness-conversation flex h-full min-h-0 min-w-0 flex-col overflow-hidden ${review ? "harness-review-active" : ""}`}>
      <span role="status" className="sr-only">{creatingSession || creatingWorkspaceSession ? "Session creation in progress." : ""}</span>
      <Toast.Provider duration={8_000} label="Session deletion">
        {deletionNotice && <Toast.Root key={deletionNotice.id} open onOpenChange={open => {
          if (!open) setDeletionNotice(current => current?.id === deletionNotice.id ? null : current);
        }} data-slot="session-deletion-toast">
          <Alert variant="destructive" role="presentation" className="pr-10 shadow-lg">
            <CircleAlert aria-hidden />
            <AlertTitle>Could not delete session</AlertTitle>
            <AlertDescription>{deletionNotice.message}</AlertDescription>
            <Toast.Close asChild><Button type="button" variant="ghost" size="icon-sm" className="absolute top-1.5 right-1.5" aria-label="Dismiss notification"><X aria-hidden /></Button></Toast.Close>
          </Alert>
        </Toast.Root>}
        <Toast.Viewport className="fixed top-4 left-1/2 z-50 w-[calc(100%-2rem)] max-w-96 -translate-x-1/2 rounded-lg outline-none" />
      </Toast.Provider>
      {fullPage && ready && <StorageRecoveryNotice />}
      {fullPage && inventory.error && <div className="shrink-0 px-3 py-2"><InlineError message={inventory.error} /></div>}
      {!failuresInDetails && deletionFailures}
      <div ref={columnsRef} className="flex min-h-0 min-w-0 flex-1">
      {fullPage && <div inert={workspaceModal} style={{ "--navigation-width": `${columns.widths.navigation}px` } as CSSProperties} className={`${review ? "hidden" : mobileSessions ? "block md:block" : "hidden md:block"} relative w-full shrink-0 border-r md:w-[var(--navigation-width)]`}><DevelopmentNavigation removals={inventory.removals} deletingSessionIds={deletingSessionIds} workspaceDeletion={workspaceDeletion} sessions={listedSessions} activeId={session?.id} activeWorkspaceId={workspace?.id} workspaces={inventory.workspaces}
        listStatus={navigationListStatus} userId={viewerUserId} createAppAction={createAppAction} onRefresh={inventory.refresh} onClose={() => setMobileSessions(false)} onWorkspace={pickWorkspace}
        creatingSession={creatingSession} onNew={() => void startNew()} onPick={pickSession} onDelete={remove} />
        <ColumnResizeHandle label={`Resize ${navigationTitle.toLowerCase()} list`} side="right" className="hidden md:block"
          width={columns.widths.navigation} min={COLUMN_MIN.navigation} max={columns.maximum.navigation} defaultWidth={COLUMN_DEFAULTS.navigation}
          onResize={width => columns.resize("navigation", width)} />
      </div>}
      <main ref={conversationRef} tabIndex={-1} inert={workspaceModal} className={`${review ? "hidden" : fullPage && mobileSessions ? "hidden md:flex" : "flex"} min-h-0 min-w-0 flex-1 flex-col`}>

      {fullPage && (!chatVisible || !session) && <div className={`shrink-0 items-center gap-2 border-b px-3 py-2 ${workspace ? "flex" : "flex md:hidden"}`}>{navigationToggle}<div className="ml-auto">{workspaceToggle}</div></div>}
      {fullPage && (!chatVisible || !session) ? <div className="flex min-h-0 flex-1 flex-col" aria-label="Workspace center">
        {error && <div className="shrink-0 px-3 py-2"><InlineError message={error} /></div>}
        {!workspace && <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground">
          <p>Choose a workspace or session, or create an app.</p>
          <ActionButton variant="outline" disabled={!ready} busy={creatingSession} busyLabel="Creating session…" onClick={() => void startNew()}>New session</ActionButton>
        </div>}
        {workspace && <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground">
          <p>No accessible chats in this workspace.</p>
          <ActionButton variant="outline" busy={creatingWorkspaceSession} busyLabel="Creating session…"
            disabled={workspaceActions.busy || workspaceActions.retry || !workspace.participation || !workflowIsActive(workspace.workflow)}
            onClick={() => void workspaceActions.command("new")}>New session in workspace</ActionButton>
        </div>}
      </div> : <div id="workspace-chat" role="region" aria-label={sessionTitle || "Session conversation"} className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-wrap shrink-0 items-center gap-2 border-b px-3 py-2">
        {navigationToggle}
        {showSessions ? (
          <>
            {session && <Button variant="ghost" size="icon-sm" aria-label="Back to conversation" title="Back to conversation" onClick={() => setHistoryOpen(false)}><ArrowLeft /></Button>}
            <h1 className="min-w-0 flex-1 truncate text-sm font-medium">Session history</h1>
            <ActionButton variant="ghost" size="sm" disabled={!ready} busy={creatingSession} busyLabel="Creating session…" onClick={() => void startNew()}>
              <MessageSquarePlus data-icon="inline-start" aria-hidden />New session
            </ActionButton>
          </>
        ) : (
          <>
            <div className={cn("flex min-w-0 flex-1 items-center gap-2", fullPage && "basis-48")}>
              {session?.parentSessionId && <ChatLink id={session.parentSessionId} onOpen={id => pickSession({ id })}><ArrowLeft aria-hidden />Parent chat</ChatLink>}
              {fullPage ? <>{session && renamingSessionId === session.id ? <SessionTitleInput key={session.id} title={sessionTitle ?? ""} onCommit={async title => { setRenamingSessionId(null); await rename(session.id, title); }} onCancel={() => setRenamingSessionId(null)} /> : <><h1 className="min-w-0 truncate text-sm font-medium">{session ? sessionTitle || "Untitled session" : "New session"}</h1>{session && <Button variant="ghost" size="icon-sm" aria-label="Rename session" onClick={() => setRenamingSessionId(session.id)}><Pencil className="size-3.5" /></Button>}</>}</> : <HostyNavigationBoundary><Sparkles className="h-4 w-4 shrink-0" aria-hidden /><span className="text-sm font-medium">Assistant</span></HostyNavigationBoundary>}
            </div>
            <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
              {displayedStatus !== "idle" && <StatusBadge value={displayedStatus} label={capacityWait ? "Queued" : lastSeen ? lastSeenText(lastSeen) : undefined} />}
              {composerBlocked && (running || stopping || session?.sourceAdmission || session?.waitingForProviderCapacity || session?.workerRun) && <Button type="button" variant="ghost" size="icon-sm" disabled={(sending && !queueingDraftFor) || stopping} onClick={() => void stop()} aria-label="Stop" title="Stop response">
                {(sending && !queueingDraftFor) || stopping ? <Loader2 className="motion-safe:animate-spin" /> : <Square className="fill-current" />}
              </Button>}
              {session && <SessionExecutionIndicator harnessKind={session.harnessKind} />}
              {workspaceToggle}
              {session && (
                <AppContextPicker key={session.id} ref={contextPickerRef} opener={addButtonRef} compact side="bottom" session={session} busy={sending || mentionSaving || providerSaving} onBusyChange={setContextSaving} running={running}
                  onChange={onSessionChange} />
              )}
              {!fullPage && <div className="flex items-center gap-1">
                {createAppAction}
                <Button variant="ghost" size="sm" disabled={!session || sending} onClick={async () => {
                  if (!session || sendingRef.current) return;
                  sendingRef.current = true; setSending(true); setError(null);
                  try {
                    writeDraft(session.id, input);
                    const stored = [...uploaded];
                    for (const file of pending) {
                      const attachment = await uploadAttachment(session.id, file);
                      stored.push(attachment);
                      setUploaded(current => [...current, attachment]);
                      setPending(current => current.filter(candidate => candidate !== file));
                    }
                    if (!writeDraftAttachments(session.id, stored)) throw new Error("Browser storage is unavailable. Your draft and attachments remain in this panel.");
                    localStorage.setItem(SESSION_STORAGE_KEY, session.id);
                    const destination = "/chats";
                    const entry = ui.getNavigation().entries.find(e => e.route === destination);
                    if (entry) { const result = await ui.navigate(entry.key, { requestId: crypto.randomUUID(), placement: "main", search: `?session=${encodeURIComponent(session.id)}` }); if (result.status === "accepted") return; }
                    window.open(`${destination}?session=${encodeURIComponent(session.id)}`, "_blank", "noopener");
                  } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
                  finally { sendingRef.current = false; setSending(false); }
                }}>Open in Harness</Button>
                <Button variant="ghost" size="icon-sm" title="Manage sessions" aria-label="Session history" disabled={!ready} onClick={() => void openSessionHistory()}><History /></Button>
                <ActionButton variant="ghost" size="icon-sm" title={creatingSession ? "Creating session…" : "New session"}
                  aria-label="New session" disabled={!ready} busy={creatingSession} onClick={() => void startNew()}>
                  {!creatingSession && <MessageSquarePlus aria-hidden />}
                </ActionButton>
              </div>}
            </div>
          </>
        )}
      </header>
      {!showSessions && !historyLoading && pendingQuestion && <div className="shrink-0 px-3 pt-2">
        <Alert variant="warning" role="status">
          <Diamond aria-hidden />
          <AlertTitle>Needs you · Answer requested</AlertTitle>
          <AlertAction><Button size="sm" variant="outline" onClick={() => { questionCard.current?.scrollIntoView({ block: "center", behavior: "instant" }); questionCard.current?.focus(); }}>Review</Button></AlertAction>
        </Alert>
      </div>}

      {!showSessions && session && <SessionCredentials key={`credentials-${session.id}`} sessionId={session.id} />}
      {!fullPage && !showSessions && session && <SessionSandboxes key={`sandbox-${session.id}`} sessionId={session.id} />}
      {!fullPage && !showSessions && session && <SessionWorkspaces key={`workspaces-${session.id}`} session={session} running={running} />}
      <div role="region" aria-label="Session notices" tabIndex={0} className="max-h-1/2 shrink-0 overflow-y-auto overscroll-contain empty:hidden focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
        {error && <div className="shrink-0 px-3 pt-2"><InlineError message={error} /></div>}
        {session && (storageBlocker || stopIssue || session.workerRun || session.workerRecovery?.state === "pending" || session.sourceAdmission) && <SessionExecutionRecovery key={session.id}
          sessionId={session.id} refreshKey={`${session.workerRun?.id ?? session.sourceAdmission?.runId ?? ""}:${session.sourceAdmission?.state ?? ""}:${status}:${localStopIssue?.code ?? stopIssue?.message ?? ""}`}
          blocker={storageBlocker} stopIssue={stopIssue}
          authorize={!stopIssue && session.sourceAdmission?.needsAuthority && session.sourceAdmission.clientRequestId ? async () => {
            await authorizePendingMessage(session.id, session.sourceAdmission!.clientRequestId!);
            await refreshExecutionStatus(session.id, true);
          } : undefined} />}
      </div>

      {showSessions ? (
        <SessionList
          listStatus={sessionListStatus}
          workspaces={inventory.workspaces}
          userId={viewerUserId}
          sessions={orderSessions(listedSessions)}
          deletingSessionIds={deletingSessionIds}
          activeId={session?.id ?? null}
          onPick={pickSession}
          onRename={rename}
          onDelete={remove}
        />
      ) : (
        <>
          {historyLoading ? <div role="status" aria-label="Loading conversation history" className="flex min-h-0 flex-1 items-center justify-center gap-2 p-4 text-sm text-muted-foreground">
            <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />
            {connection === "reconnecting" || connection === "disconnected" ? "Reconnecting to conversation…" : "Loading conversation history…"}
          </div> : <MessageScrollerProvider key={session?.id ?? "connecting"} autoScroll>
            <MessageScroller className="h-auto flex-1">
              <MessageScrollerViewport aria-label="Assistant conversation" onScroll={event => {
                const viewport = event.currentTarget;
                const currentTop = viewport.scrollTop;
                const previousTop = scrollTop.current;
                scrollTop.current = currentTop;
                if (currentTop < previousTop && currentTop <= HISTORY_LOAD_THRESHOLD_PX && !olderHistoryError) void loadOlderHistory(viewport);
              }}>
                <MessageScrollerContent className="mx-auto w-full max-w-[760px] gap-4 p-3 sm:p-4">

                  {historyBefore !== null && <div className="space-y-2 self-center text-center">
                    <Button type="button" size="sm" variant="ghost" disabled={loadingOlder || connection !== "connected"} onClick={event => {
                      void loadOlderHistory(event.currentTarget.closest<HTMLElement>('[data-slot="message-scroller-viewport"]'));
                    }}>{loadingOlder ? "Loading older messages…" : "Load older messages"}</Button>
                    {olderHistoryError && <p role="status" className="text-sm text-muted-foreground">{olderHistoryError}</p>}
                  </div>}
                  {health && !health.available && (
                    <MessageScrollerItem messageId="unavailable">
                      <Alert variant="warning" role="status">
                        <TriangleAlert aria-hidden />
                        <AlertTitle>Assistant unavailable</AlertTitle>
                        {health.reason && <AlertDescription>{health.reason}</AlertDescription>}
                      </Alert>
                    </MessageScrollerItem>
                  )}
                  {ready && health?.available && events.length === 0 && !streamed && (
                    <MessageScrollerItem messageId="welcome"><p className="px-1 text-xs text-muted-foreground">
                      Operator session on this host — every write asks first.
                    </p></MessageScrollerItem>
                  )}

                  {items.map((item) => item.kind === "activity" ? (
                    <MessageScrollerItem key={item.key} messageId={item.key}>
                      <ToolActivity events={item.events} appNames={appNames} reviewContext={transcriptReviewContext} commandResults={item.commandResults} toolResults={item.toolResults} approvals={item.approvals} />
                    </MessageScrollerItem>
                  ) : item.event.type === "session_subagent_group" && item.event.subagents?.length ? (
                    <MessageScrollerItem key={`children-${item.event.subagents[0]!.id}`} messageId={`children-${item.event.subagents[0]!.id}`}>
                      <SessionSubagents agents={item.event.subagents} connected={connection === "connected"} onOpen={id => pickSession({ id })} />
                    </MessageScrollerItem>
                  ) : item.event.type === "native_agent_group" ? (
                    <MessageScrollerItem key={`native-${nativeTranscript.groups.get(item.event.seq)!.key}`} messageId={`native-${nativeTranscript.groups.get(item.event.seq)!.key}`}>
                      <NativeSubagents group={nativeTranscript.groups.get(item.event.seq)!} unobservedRunId={session?.providerStatusContact?.runId} connected={connection === "connected"} appNames={appNames} reviewContext={transcriptReviewContext} />
                    </MessageScrollerItem>
                  ) : (
                    <MessageScrollerItem key={item.key} messageId={item.key}>
                    <div id={`chat-event-${session?.id}-${item.event.seq}`} ref={item.event === pendingQuestion ? questionCard : undefined} tabIndex={item.event === pendingQuestion ? -1 : undefined}>
                    {nativeSource(item.event) && <p className="mb-1 text-xs text-muted-foreground">From {nativeTranscript.agents.get(nativeAgentKey(nativeSource(item.event)!))?.label ?? "subagent"}</p>}
                    <TranscriptEvent
                      event={item.event.seq < contextBoundary && ["approval_request", "question_request"].includes(item.event.type)
                        ? { ...item.event, providerHistoryEarlier: true } : item.event}
                      appNames={appNames}
                      attachments={attachmentIndex}
                      feedbackCard={feedbackCardForEvent(item.event, feedbackTranscript.cards)}
                      feedbackLoading={feedbackTranscript.loading}
                      reviewContext={transcriptReviewContext}
                      decision={item.event.type === "approval_request" ? decidedApprovals.get(transcriptDecisionId(item.event)) ?? null : null}
                      questionCancelled={item.event.type === "question_request" && cancelledQuestionIds.has(transcriptDecisionId(item.event))}
                      answers={item.event.type === "question_request" ? answeredQuestions.get(transcriptDecisionId(item.event)) ?? null : null}
                      // Absent reads as "cannot": a reason box on a harness whose decline carries nothing
                      // would promise delivery the gateway then refuses.
                      denyReason={health?.capabilities?.denyReason === true}
                      onDecide={decide}
                      onAnswer={answer}
                      suggestions={{ cards: suggestions.cards, canInsert: !!queueSnapshot && !input && !pending.length && !uploaded.length && !editing,
                        actionable: !!queueSnapshot && connection === "connected" && !composerBlocked && item.event.seq >= contextBoundary && item.event.providerHistoryEarlier !== true, busy: suggestions.acting,
                        tabHint: !!visibleSuggestion, onSelect: id => void suggestions.select(id), onDismiss: id => void suggestions.dismiss(id) }}
                    />
                    {item.event.type === "question_request" && !cancelledQuestionIds.has(transcriptDecisionId(item.event))
                      && session?.recoverableQuestionIds?.includes(transcriptDecisionId(item.event))
                      && <ActionButton size="sm" variant="outline" className="mt-1" busy={resumingQuestion === transcriptDecisionId(item.event)}
                        busyLabel="Continuing…" disabled={!!resumingQuestion || connection !== "connected"}
                        onClick={() => void resumeAnswer(transcriptDecisionId(item.event))}>Continue with saved answer</ActionButton>}
                    </div>
                    </MessageScrollerItem>
                  ))}
                  {streamed && (
                    // Formatted while it streams, not once it lands: the parser closes an unfinished block
                    // at the end of what has arrived, so a half-written table is a table with fewer rows
                    // rather than a paragraph of pipes that reflows the moment the turn ends.
                    <MessageScrollerItem messageId="streaming">
                    <div className="rounded-lg bg-muted/60 px-3 py-2">
                      <Markdown text={streamed} streaming />
                    </div>
                    </MessageScrollerItem>
                  )}
                  {session?.providerHistoryContact && hiddenHistoryNotice !== historyNotice && <MessageScrollerItem messageId="provider-contact">
                    <div role="status" className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
                      <span>{session.providerHistoryContact.reason === "denied" ? "History access is unavailable."
                        : "Synchronizing conversation history."}</span>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setHiddenHistoryNotice(historyNotice)}>Dismiss</Button>
                    </div>
                  </MessageScrollerItem>}
                  {!session?.providerStatusContact && !activityUnconfirmed && (running || stopping) && connection !== "disconnected" && <MessageScrollerItem messageId="current-activity">
                    <AssistantActivity status={status} activity={activity?.activity ?? null}
                      connection={connection} stopping={stopping} appNames={appNames} />
                  </MessageScrollerItem>}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton aria-label="Jump to latest message" />
            </MessageScroller>
          </MessageScrollerProvider>}

          {!composerHidden && <>
          {contextUnavailable && (
            <label className="flex gap-2 px-3 py-2 text-xs">
              <Checkbox checked={withoutAppDetails} onCheckedChange={value => setWithoutAppDetails(value === true)} />
              Send without fresh app details for this message
            </label>
          )}
          <form
            className="mx-auto w-full max-w-[760px] shrink-0 p-3 sm:p-4" aria-label="Message composer"
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            {session?.handoffDispatch && ["queued", "unknown"].includes(session.handoffDispatch.state) &&
              <Alert role="status" variant="warning" className="mb-2">
                <TriangleAlert aria-hidden />
                <AlertDescription>{session.handoffDispatch.error || (session.handoffDispatch.state === "queued"
                  ? "This request was accepted but has not started. Configure a provider if needed, then retry."
                  : "The previous execution outcome is unknown. Review the conversation before sending another message.")}</AlertDescription>
                {session.handoffDispatch.state === "queued" && <AlertAction><Button type="button" variant="outline" size="sm" disabled={sending}
                  onClick={() => { setSending(true); void retryHandoff(session.id).then(attach).catch(cause => setError(String(cause))).finally(() => setSending(false)); }}>Retry starting</Button></AlertAction>}
              </Alert>}
            <MessageQueue queue={queueSnapshot} outbox={messageQueue.outbox} transcriptRequestIds={transcriptRequestIds} busy={messageQueue.busy || storageBlocked || !!stopIssue}
              canChangeCapacityPause={canChangeCapacityPause} viewId={viewId}
              editingId={editing?.entryId} pendingOperation={!!queueOperation}
              error={messageQueue.error === stopIssue?.message || messageQueue.error === storageBlocker?.message ? null : messageQueue.error}
              recovery={recoveryVisible ? { requestId: admissionRequestId, waitingForCapacity: capacityWait, capacityPaused: capacityHead && queueSnapshot?.paused } : undefined}
              legacySend={pendingSend} legacyBusy={sending} onLegacyRetry={() => void recoverSend()}
              onCommand={command => {
                if (!composerBlockedRef.current || canChangeCapacityPause && (command.type === "pause" || command.type === "resume"))
                  void performQueue(command).catch(() => {});
              }}
              onEdit={(entry, recover) => { void beginQueueEdit(entry, recover); }}
              onRetryLocal={id => {
                if (!composerBlockedRef.current) void messageQueue.retryLocal(id).catch(() => {});
              }}
              onRecoverLocal={id => {
                const scope = queueScope, sessionId = session?.id;
                if (!scope || !sessionId) return;
                void messageQueue.recoverLocal(id).then(() => listPreservedDrafts(scope)).then(drafts => {
                  if (activeSessionId.current === sessionId) setPreserved({ scope, drafts });
                }).catch(cause => {
                  if (activeSessionId.current === sessionId) setError(cause instanceof Error ? cause.message : "Could not recover the draft from browser storage.");
                });
              }}
              onRetryOperation={() => { void retryQueueOperation(); }} onRefresh={() => { void messageQueue.refresh().catch(() => {}); }} />
            {!!savedDrafts.length && <section aria-label="Saved drafts" className="mx-3 mb-2 max-h-36 overflow-y-auto rounded-lg border px-3 py-2 text-xs">
              <p className="mb-1 text-muted-foreground">Earlier drafts were preserved while another tab changed this conversation.</p>
              {savedDrafts.map(saved => <div key={saved.id} className="flex min-w-0 items-center gap-2 py-1">
                <p className="min-w-0 flex-1 truncate">{saved.draft.text || saved.draft.files.map(file => file.name).join(", ") || "Draft attachments"}</p>
                <Button type="button" size="sm" variant="ghost" disabled={!!editing || editLocked || sending || composerBlocked}
                  onClick={() => void restorePreservedDraft(saved)}>Restore draft</Button>
              </div>)}
            </section>}
            {editing && <div className="mx-3 mb-2 flex items-center justify-between gap-2 text-xs text-muted-foreground" role="status">
              <span>Editing queued message</span><Button type="button" variant="ghost" size="sm" disabled={editSaving || messageQueue.busy || storageBlocked} onClick={() => void finishQueueEdit(false)}>Cancel edit</Button>
            </div>}
            {suggestions.insertionError && <Alert variant="destructive" role="status" className="mb-2">
              <AlertDescription>{suggestions.insertionError}</AlertDescription>
              <AlertAction><Button type="button" size="sm" variant="outline" disabled={suggestions.acting || !!input || !!editing || pending.length > 0 || uploaded.length > 0} onClick={() => void suggestions.retryInsertion()}>Retry insertion</Button></AlertAction>
            </Alert>}
            {(executor.draft || executor.error) && <div className="mx-3 mb-2 flex items-center gap-2 text-sm">
              <p role="status">{executor.error || (executor.draft?.fresh
                ? <>{executor.draft.label} will receive {events.some(e => e.seq === executor.draft?.choice.replySeq)
                    ? <a className="underline" href={`#chat-event-${session?.id}-${executor.draft.choice.replySeq}`}>the previous final reply</a>
                    : "the previous final reply"} with your message.</>
                : `Your next message will use ${executor.draft?.label} in the current context.`)}</p>
              <Button type="button" size="sm" variant="ghost" disabled={sending || !!pendingSend} onClick={() => executor.select(null)}>Clear selection</Button>
            </div>}
            {addingToQueue && <p role="status" className="mx-3 mb-2 text-sm text-muted-foreground">{executor.draft ? "Sending to selected agent…" : "Adding to queue…"}</p>}
            {!addingToQueue && submissionError && <p role="alert" className="mx-3 mb-2 text-sm text-destructive-foreground">{submissionError}</p>}
            {!addingToQueue && sendOriginalMessage && <p role="status" className="mx-3 mb-2 text-sm text-muted-foreground">
              Harness may queue the original text and attachments. Your edited draft stays here for a separate send.
            </p>}
            <InputGroup aria-label="Message and context" className="@container/composer">
              <AppMentionInput
                ref={mentionInputRef}
                key={session?.id ?? "empty"}
                inputRef={composerRef}
                session={session}
                contextBusy={contextSaving || editLocked || providerSaving || storageBlocked || addingToQueue}
                onContextChange={onSessionChange}
                onBusyChange={onMentionSaving}
                value={input}
                onChange={changeComposerText}
                onCompositionStart={draftInteracted}
                onPaste={(event) => {
                  if (queueingDraft.current?.sessionId === activeSessionId.current) { event.preventDefault(); return; }
                  draftInteracted();
                  // Leave native paste intact for every text flavor, including HTML-only clipboards.
                  const images = takePastedImages(event.clipboardData);
                  if (images.length === 0) return;
                  changeComposerFiles([...currentDraft.current.pending, ...images]);
                }}
                onKeyDown={(event) => {
                  if (visibleSuggestion && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    if (event.key === "Escape") { event.preventDefault(); void suggestions.dismiss(visibleSuggestion.suggestionId); return; }
                    if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); acceptSuggestion(); return; }
                  }
                  if (event.key === "Enter" && !sendOriginalMessage && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    event.preventDefault();
                    void send();
                  }
                }}
                rows={2}
                aria-label="Message"
                aria-description={visibleSuggestion ? "Suggested next message. Press Tab to insert or Escape to dismiss." : undefined}
                placeholder={visibleSuggestion?.text ?? (session ? "Ask the operator assistant…" : "Waiting for the gateway…")}
                disabled={!session || editLocked || addingToQueue}
                readOnly={storageBlocked}
                className="max-h-48 min-h-20 w-full px-3"
              />
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                disabled={storageBlocked || addingToQueue}
                onChange={(event) => {
                  if (queueingDraft.current?.sessionId === activeSessionId.current) return;
                  // Read before the state update is scheduled. A functional updater runs when React
                  // flushes, after this handler has returned — and by then the reset on the next line
                  // has already emptied `files`. Written that way first, every selection appended
                  // nothing: no chip, no upload, a message sent without the file the operator chose.
                  const chosen = takeChosenFiles(event.target);
                  if (chosen.length) {
                    draftInteracted();
                    changeComposerFiles([...currentDraft.current.pending, ...chosen]);
                  }
                }}
              />
              <InputGroupAddon align="block-end" className="flex-col items-stretch gap-2 px-2">
                {(pending.length > 0 || uploaded.length > 0) && (
                  <div className="flex max-h-48 shrink-0 flex-col gap-2 overflow-y-auto pb-2" aria-label="Attachments to send">
                    {uploaded.map((attachment) => (
                      <ChatAttachment key={`stored-${attachment.name}`} name={attachment.displayName ?? queueFileLabel(attachment.name)} size={attachment.size}
                        description="Uploaded · ready to send" disabled={editLocked || storageBlocked || addingToQueue} onRemove={() => {
                          draftInteracted();
                          const remaining = uploaded.filter(item => item.name !== attachment.name);
                          setUploaded(remaining);
                          if (session && !editing) writeDraftAttachments(session.id, remaining);
                          rememberDraftFiles();
                        }} />
                    ))}
                    {pending.map((file, index) => (
                      <ChatAttachment key={`${file.name}-${index}`} name={file.name} size={file.size} file={file}
                        state="idle" description="Ready to upload" disabled={editLocked || storageBlocked || addingToQueue}
                        onRemove={() => {
                          draftInteracted();
                          const remaining = currentDraft.current.pending.filter(candidate => candidate !== file);
                          changeComposerFiles(remaining);
                          forgetComposerFiles(fileSnapshots([file]));
                        }} />
                    ))}
                  </div>
                )}
                <div className={cn("flex items-center gap-0.5",
                  "@max-[640px]/composer:[&_:is([data-slot=provider-usage],[data-slot=context-usage])]:h-6 @max-[640px]/composer:[&_:is([data-slot=provider-usage],[data-slot=context-usage])]:min-w-6",
                  "@max-[640px]/composer:[&_:is([data-slot=provider-usage],[data-slot=context-usage])]:gap-0.5 @max-[640px]/composer:[&_:is([data-slot=provider-usage],[data-slot=context-usage])]:px-0",
                  "@max-[640px]/composer:[&_[data-slot=usage-ring]]:size-5 @max-[640px]/composer:[&_[data-slot=usage-ring]>svg]:size-5 @max-[640px]/composer:[&_.font-mono]:text-[11px]",
                  "@max-[640px]/composer:[&_[data-slot=speech-input]]:gap-0.5 @max-[640px]/composer:[&_[data-speech-control]]:size-6 @max-[640px]/composer:[&_[data-speech-control]]:p-0",
                  "@max-[640px]/composer:[&_[data-slot=speech-status]]:h-6 @max-[640px]/composer:[&_[data-slot=speech-status]]:w-4 @max-[640px]/composer:[&_[data-speech-meter]]:gap-[1.5px] @max-[640px]/composer:[&_[data-speech-bar]]:w-0.5")}
                  role="group" aria-label="Message actions">
                  <div className="flex min-w-0 flex-1 items-center gap-0.5">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button ref={addButtonRef} type="button" size="icon" variant="ghost" className="@max-[640px]/composer:size-6" disabled={!session || editLocked || mentionSaving || providerSaving || storageBlocked || addingToQueue} aria-label="Add to message"><Plus /></Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent side="top" align="start" onCloseAutoFocus={event => {
                        if (queueingDraft.current?.sessionId === activeSessionId.current) {
                          openContextAfterMenu.current = false; openTemplatesAfterMenu.current = false;
                          return;
                        }
                        if (openContextAfterMenu.current) {
                          event.preventDefault(); openContextAfterMenu.current = false;
                          contextPickerRef.current?.open();
                        }
                        if (openTemplatesAfterMenu.current) {
                          event.preventDefault(); openTemplatesAfterMenu.current = false;
                          mentionInputRef.current?.openTemplates();
                        }
                      }}>
                        <DropdownMenuGroup>
                          <DropdownMenuItem disabled={contextSaving || addingToQueue} onSelect={() => { openContextAfterMenu.current = true; }}><Blocks />Add app context</DropdownMenuItem>
                          <DropdownMenuItem disabled={addingToQueue} onSelect={() => { draftInteracted(); fileInputRef.current?.click(); }}><Paperclip />Attach files</DropdownMenuItem>
                          <DropdownMenuItem disabled={contextSaving || addingToQueue} onSelect={() => { openTemplatesAfterMenu.current = true; }}><Sparkles />Prompt template</DropdownMenuItem>
                          <DropdownMenuCheckboxItem checked={suggestions.preference?.enabled ?? false} disabled={!suggestions.preference || suggestions.saving || addingToQueue}
                            onCheckedChange={() => void suggestions.toggle()}>Prompt suggestions</DropdownMenuCheckboxItem>
                          {(suggestions.error || suggestions.availability === "unsupported" || suggestions.availability === "unavailable") &&
                            <p className="max-w-64 px-2 py-1 text-xs text-muted-foreground">{suggestions.error ?? (suggestions.availability === "unsupported"
                              ? "This provider version does not support suggestions." : "No suggestion is available for this connection and turn.")}</p>}
                        </DropdownMenuGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                    <div className="contents @max-[640px]/composer:[&_button]:size-6 @max-[640px]/composer:[&_button]:min-w-6 @max-[640px]/composer:[&_button]:p-0 @max-[640px]/composer:[&_button>span:not(.sr-only)]:hidden">
                    {session && <SessionAgentSettings key={`agent:${session.id}`}
                      executorDraft={executor.draft} executorBlocked={executorBlocked} executorHistorySeq={executorHistorySeq} onExecutorSelect={executor.select}
                      executorTarget={executorTarget}
                      catalogRefresh={contextNotice?.sessionId === session.id ? contextNotice.seq : 0}
                      session={{ ...session, status }} busy={sending || stopping || !!pendingSend || sendRecoveryBlocked || mentionSaving || contextSaving || providerSaving || storageBlocked}
                      onSavingChange={onProviderSaving} onNoticeChange={setAgentNotice} onChange={record => {
                        onSessionChange(record);
                        refreshActiveHealth.current?.(record.id);
                      }} />}
                    </div>
                    {session?.connectionId && <ProviderUsageIndicator key={session.connectionId + ":" + session.connectionRevision} connectionId={session.connectionId} revision={session.connectionRevision} model={session.executionSelection?.model} />}
                    {session && <ContextUsageIndicator key={`context:${session.id}`} usage={contextUsage.sessionId === session.id ? contextUsage.usage : null} connected={connection === "connected"} mcpActivity={mcpActivity} onDetailOpenChange={setContextDetailsOpen} />}
                  </div>
                  {session && <SpeechInput key={`${session.id}:${editing?.reservationId ?? "draft"}:${composerEpoch}`} onStart={draftInteracted} disabled={editLocked || storageBlocked || addingToQueue} onText={text => {
                    if (queueingDraft.current?.sessionId === activeSessionId.current) return;
                    const current = currentDraft.current.input;
                    changeComposerText(current ? `${current}${/\s$/.test(current) ? "" : " "}${text}` : text);
                  }} />}
                  {(running || stopping) && <Button type="button" size="icon" variant="ghost" className="shrink-0 @max-[640px]/composer:size-8" disabled={stopping} onClick={() => void stop()} aria-label="Stop" title="Stop response">
                    {stopping ? <Loader2 className="motion-safe:animate-spin" /> : <Square className="fill-current" />}
                  </Button>}
                  <Button type="submit" size={sendOriginalMessage ? "sm" : "icon"} className={cn("shrink-0", !sendOriginalMessage && "@max-[640px]/composer:size-8")}
                    disabled={!session || editLocked || sending || !!pendingSend || sendRecoveryBlocked || composerBlocked || providerSaving || contextSaving || mentionSaving
                      || !!executor.error || executorSendBlocked || !queueSnapshot || (!editing && !composerDraftReady) || (!sendOriginalMessage && !hasMessageContent(input, pending.length, uploaded.length))}
                    aria-label={sendLabel} title={!editing && !sendOriginalMessage && running ? "Add to queue" : sendLabel}>
                    {sending ? <Loader2 className="motion-safe:animate-spin" /> : <Send />}
                    {sendOriginalMessage && <span>{sendLabel}</span>}
                  </Button>
                </div>
                {agentNotice?.sessionId === session?.id && agentNotice?.text && (agentNotice.kind === "status"
                  ? <p role="status" className="text-sm text-muted-foreground">{agentNotice.text}</p>
                  : <InlineError message={agentNotice.text} />)}
              </InputGroupAddon>
            </InputGroup>
          </form>
          </>}
        </>
      )}
      </div>}
      </main>
      {fullPage && workspace && <RetainedWorkspacePane narrow={narrowWorkspace} width={columns.widths.details} resizeHandle={<ColumnResizeHandle label="Resize workspace details" side="left" width={columns.widths.details} min={COLUMN_MIN.details} max={columns.maximum.details} defaultWidth={COLUMN_DEFAULTS.details} onResize={width => columns.resize("details", width)} />} open={mobileDetails} visible={workspaceVisible} reviewing={!!review} onClose={() => setMobileDetails(false)}>
        {failuresInDetails && deletionFailures}
        <WorkspaceDetails attachmentDirectory={attachmentDirectory} nativeThreads={nativeThreads} deletingSessionIds={deletingSessionIds} workspaceDeletion={workspaceDeletion} chats={listedSessions} onSessionPicked={selectSession} onDeleteSession={remove} sessionActions={workspaceActions} key={workspace.id} workspace={workspace} onSessionSelected={selectSession} appMetadata={appIconMetadata} title={workspace.name || sessionTitle || "Workspace"} sessionId={session?.id} running={running} refresh={inventory.refresh} onReview={(tree, choice) => openReview(workspace.id, tree, session?.id, choice)} />
      </RetainedWorkspacePane>}
      {review && <WorkspaceReview key={`${review.workspaceId}:${review.tree.id}`} workspaceId={review.workspaceId} tree={review.tree}
        choice={review.transcriptChoice ?? reviewChoices[review.tree.id] ?? { view: "session", path: "" }} onChoice={choice => {
          if (review.transcriptChoice) setReview(previous => previous ? { ...previous, transcriptChoice: choice } : previous);
          else setReviewChoices(previous => ({ ...previous, [review.tree.id]: choice }));
        }}
        onBack={closeReview} onAsk={!composerBlocked && !addingToQueue && review.sessionId && review.sessionId === session?.id ? reference => {
          if (activeSessionId.current !== review.sessionId || composerBlockedRef.current || queueingDraft.current?.sessionId === activeSessionId.current) return;
          const current = currentDraft.current.input;
          changeComposerText(current ? `${current}\n\n${reference}` : reference);
          closeReview();
          requestAnimationFrame(() => { if (activeSessionId.current === review.sessionId) composerRef.current?.focus(); });
        } : undefined} />}
      </div>
    </div>
  );
}
