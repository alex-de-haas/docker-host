import { randomUUID } from "node:crypto";
import { agentSelectionId } from "../agent-providers/directory.js";
import type { ProviderExecutionState } from "../agent-providers/execution.js";
import { ConnectionError } from "../connections/errors.js";
import type { SessionActivity } from "../harness/activity.js";
import type { HarnessRun } from "../harness/adapter.js";
import type { DevelopmentWorkspace } from "./development.js";
import { PROVIDER_TRANSCRIPT_VERSION, SessionStorageError, type SessionRecord, type SessionStore, type StoredEvent, type StoredMessageReceipt } from "./store.js";

export class SessionNotFoundError extends Error {
  constructor(id: string) {
    super(`session not found: ${id}`);
  }
}

export function isWorktreeBinding(value: unknown): value is DevelopmentWorkspace {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string"
    && "path" in value && typeof value.path === "string" && value.path.length > 0;
}

export interface SessionListener {
  (event: StoredEvent): void;
}

export interface LiveSession {
  externalOpeningCredential?: string;
  sourceAdmissionInFlight?: { id: string; settled: Promise<void> };
  subagentRunId?: string;
  suggestionAllowed?: boolean;
  suggestionContext?: string;
  suggestion?: { revision: number; attemptId?: string; state: "empty" | "collecting" | "available" | "unavailable"; text?: string; reason?: string };
  activityRunStarted?: boolean;
  toolOutputCalls?: Map<string, string | null>;
  runEpoch?: string;
  activity: SessionActivity;
  mcpSignature?: string;
  mcpTargetSignature?: string;
  mcpNoticeSignature?: string;
  mcpAuthorizationNotice?: boolean;
  record: SessionRecord;
  run: HarnessRun | null;
  listeners: Set<SessionListener>;
  /**
   * The apps whose MCP servers this session was actually given, in the order they were offered.
   * Skills follow this rather than the policy: instructions for tools a session does not have read
   * as a capability rather than as an absence.
   */
  mcpAppIds: string[];
  /** approvalId -> toolName, so approval decisions can be audited with what they approved. */
  pendingApprovals: Map<string, string>;
  /** questionId -> the question texts, which are the keys the answers must come back under. */
  pendingQuestions: Map<string, string[]>;
  /**
   * The gateway's own credential for this session, kept alive by self-refresh so app tokens can be
   * re-minted mid-turn. Null once the chain's absolute lifetime has run out, at which point the
   * session keeps working with its host tools and simply loses app MCP until the operator speaks.
   */
  credential: string | null;
  /** This app's identity for its own apps.sources.full operations; never exchanged for another app. */
  workspaceCredential: string | null;
  credentialRefreshPending?: boolean;
  refreshTimer: NodeJS.Timeout | null;
  workspaceActivityTimer?: NodeJS.Timeout;
  /**
   * Harness-facing names of app tools that may run without an approval card: an app the operator
   * marked trusted, crossed with the tools that app declares read-only. Empty until proven otherwise,
   * which is the only safe default — an unknown tool asks.
   */
  autoAllowed: Set<string>;
}

/** Restore the manager's live state without starting native work or replaying input. */
export class SessionRecovery {
  private readonly loadingSessions = new Map<string, Promise<LiveSession>>();

  constructor(
    private readonly store: SessionStore,
    private readonly live: Map<string, LiveSession>,
    private readonly providerStates: Map<string, ProviderExecutionState>,
    private readonly remote: () => boolean,
    private readonly executionMode?: SessionRecord["executionMode"],
  ) {}

  private assertReadable(record: SessionRecord): void {
    if (record.storageRecovery) throw new SessionStorageError(record.id, record.storageRecovery.code, record.storageRecovery.message);
    if (this.remote() && record.agentConsumerVersion !== PROVIDER_TRANSCRIPT_VERSION)
      throw new ConnectionError(409, "provider_cutover_required", "Legacy conversation history cannot be imported or resumed. Complete the documented clean provider cutover.");
  }

  async requireLive(id: string): Promise<LiveSession> {
    const existing = this.live.get(id);
    if (existing) {
      this.assertReadable(existing.record);
      await this.reconcileSourceAdmission(existing.record);
      await this.reconcileRuntime(existing.record);
      await this.hydrateProviderState(existing.record);
      return existing;
    }

    const loading = this.loadingSessions.get(id);
    if (loading) return loading;
    const first = this.loadLive(id);
    this.loadingSessions.set(id, first);
    try { return await first; } finally { if (this.loadingSessions.get(id) === first) this.loadingSessions.delete(id); }
  }

  private async loadLive(id: string): Promise<LiveSession> {
    // A session created before the last gateway restart: rehydrate the record; the harness run
    // itself restarts lazily on the next message (with resume when possible).
    const record = await this.store.readRecord(id);
    if (!record) {
      throw new SessionNotFoundError(id);
    }

    this.assertReadable(record);
    await this.hydrateProviderState(record);
    const loaded = this.live.get(id);
    if (loaded) return loaded;
    await this.reconcileSourceAdmission(record);
    await this.reconcileRuntime(record);

    if (record.workspaceActivation?.state === "queued") {
      record.workspaceActivation = { ...record.workspaceActivation, state: "blocked", error: "Harness restarted before dispatch. Review Core state and retry the original operation explicitly." };
      await this.store.saveRecord(record);
    }
    if (record.workflowCompletion?.state === "queued") {
      record.workflowCompletion = { ...record.workflowCompletion, state: "blocked", error: "Harness restarted before completion was confirmed. Refresh Core state and retry explicitly." };
      await this.store.saveRecord(record);
    }
    const session: LiveSession = {
      activity: { epoch: randomUUID(), revision: 0, activity: null },
      record,
      run: null,
      listeners: new Set(),
      mcpAppIds: [],
      pendingApprovals: new Map(),
      pendingQuestions: new Map(),
      credential: null,
      workspaceCredential: null,
      refreshTimer: null,
      autoAllowed: new Set(),
    };
    this.live.set(id, session);
    return session;
  }

  private async hydrateProviderState(record: SessionRecord): Promise<void> {
    if (!record.selection) return;
    const state = this.providerStates.get(record.id) ?? await this.store.readProviderExecution(record.id);
    if (!state) return;
    if (agentSelectionId(state.selection) !== agentSelectionId(record.selection))
      throw new ConnectionError(409, "provider_connection_changed", "The retained execution belongs to a different provider installation or account.");
    this.providerStates.set(record.id, state);
    record.providerExecution = state; record.harnessSessionId = state.sessionId;
  }

  private async reconcileRuntime(record: SessionRecord): Promise<void> {
    let changed = false;
    // Older records may contain participation or commit-review metadata in the source cache.
    // Remove only non-worktree entries; lease identities remain conservative recovery evidence.
    const bindings = record.developmentWorkspaces?.filter(isWorktreeBinding);
    if (bindings && bindings.length !== record.developmentWorkspaces!.length) {
      record.developmentWorkspaces = bindings;
      changed = true;
    }
    if (this.executionMode !== undefined && record.executionMode !== this.executionMode) {
      record.executionMode = this.executionMode;
      changed = true;
    }
    if (changed) await this.store.saveRecord(record);
  }

  private async reconcileSourceAdmission(record: SessionRecord): Promise<void> {
    const admission = record.sourceAdmission;
    if (!admission?.clientRequestId) return;
    let receipt: StoredMessageReceipt | null;
    try { receipt = await this.store.readMessageReceipt(record.id, admission.clientRequestId); }
    catch { return; } // Keep the fence and allow read-only recovery/queue diagnostics.
    if (receipt && receipt.state !== "unknown" && record.sourceAdmission === admission) {
      // Older versions saved this rejection before restoring the draft or queue and idle status.
      // Leave the fence for recoverUnpreparedDraft to verify the start journal and finish those writes.
      if (receipt.state === "rejected" && receipt.error?.code === "draft_not_accepted" && admission.draft) return;
      if (record.externalStart && admission.clientRequestId === record.id && receipt.state === "rejected") {
        record.externalOpeningRejected = true;
        if (receipt.error?.code === "draft_not_accepted" && record.status === "running") record.status = "idle";
      }
      // Settling source metadata cannot replay input; native exit remains governed by its run.
      delete record.sourceAdmission; await this.store.saveRecord(record);
    }
  }
}
