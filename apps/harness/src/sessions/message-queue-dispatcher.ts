import { createHash, randomUUID } from "node:crypto";
import type { AgentObservations } from "../agent-sessions/observations.js";
import { resolveAppSession } from "../app-session.js";
import { ConnectionError } from "../connections/errors.js";
import { WorkerError } from "../runtime/errors.js";
import { AppContextError } from "./app-context.js";
import type { MessageQueue, MessageQueueRecord, QueueAttempt } from "./message-queue.js";
import type { LiveSession } from "./session-recovery.js";
import { SessionStorageError, type MessageReceipt, type SessionRecord, type SessionStore, type StoredMessageReceipt } from "./store.js";

export const QUEUE_STOP_UNCONFIRMED = "Waiting for the provider to confirm Stop.";

export function queueBinding(record: SessionRecord): string {
  return createHash("sha256").update(JSON.stringify([record.connectionId, record.connectionRevision, record.connectionIdentity, record.harnessKind,
    record.executionMode, record.autonomyRevision, record.autonomy, record.agentProfile?.id, record.agentProfile?.revision, record.skillIds,
    record.workspaceAssociation, record.developmentWorkspaces?.map(tree => [tree.id, tree.state, tree.observation?.head])])).digest("hex");
}

export function queueAttemptFingerprint(attempt: QueueAttempt): string {
  const { payloadFingerprint: _stored, ...payload } = attempt;
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

type Dispatch = { entryId: string; attempt: QueueAttempt; credential: string };
type Action = Dispatch | "again" | "stop-suggestions" | undefined;

interface DispatchHost {
  serialize<T>(id: string, action: () => Promise<T>): Promise<T>;
  requireLive(id: string): Promise<LiveSession>;
  stopping(): boolean;
  removing(id: string): boolean;
  isProviderStopUnconfirmed(record: SessionRecord): boolean;
  assertQueueSession(record: SessionRecord): void;
  publish(session: LiveSession): void;
  endSuggestions(id: string): Promise<boolean>;
  post(id: string, dispatch: Dispatch): Promise<MessageReceipt | void>;
  publicReceipt(receipt: StoredMessageReceipt, owner: string): MessageReceipt;
  observations: Pick<AgentObservations, "change">;
  inFlight: Set<Promise<void>>;
}

/** Only one dispatch per session can be between claim and settlement at a time. */
export class MessageQueueDispatcher {
  private readonly running = new Set<string>();
  private readonly requested = new Set<string>();

  constructor(
    private readonly queue: MessageQueue,
    private readonly store: Pick<SessionStore, "listRecords" | "readMessageReceipt">,
    private readonly host: DispatchHost,
  ) {}

  async recover(): Promise<void> {
    for (const record of await this.store.listRecords()) {
      if (this.host.stopping()) return;
      if (!record.messageQueue?.entries.length || record.storageRecovery) continue;
      try {
        await this.host.serialize(record.id, () => this.host.requireLive(record.id));
        this.wake(record.id);
      } catch { /* Isolate unavailable source sessions. */ }
    }
  }

  wake(id: string): void {
    if (this.host.stopping()) return;
    if (this.running.has(id)) { this.requested.add(id); return; }
    this.running.add(id);
    const work = new Promise<void>(resolve => setImmediate(resolve)).then(() => this.advance(id));
    this.host.inFlight.add(work);
    void work.catch(() => { /* Preserve the durable claim for recovery. */ }).finally(() => {
      this.running.delete(id);
      this.host.inFlight.delete(work);
      if (this.requested.delete(id)) this.wake(id);
    });
  }

  private async advance(id: string): Promise<void> {
    const action = await this.host.serialize(id, () => this.claim(id));
    if (action === "stop-suggestions") await this.host.endSuggestions(id);
    if (action === "stop-suggestions" || action === "again") return this.wake(id);
    if (!action || this.host.stopping()) return;

    // Admission acquires the session lock itself. Holding it across post would deadlock.
    try {
      const receipt = await this.host.post(id, action);
      if (!receipt) throw new Error("Missing queued admission receipt.");
      await this.host.serialize(id, async () => this.settle(await this.host.requireLive(id), action.entryId, receipt));
    } catch (error) {
      await this.host.serialize(id, () => this.reconcileFailure(id, action, error));
    }
  }

  private async claim(id: string): Promise<Action> {
    if (this.host.stopping()) return;
    const session = await this.host.requireLive(id), queue = this.queue.state(session.record), entry = queue.entries[0];
    if (!entry || queue.paused || this.host.removing(session.record.id) || session.record.providerRetirement || entry.state === "editing" || entry.state === "failed") return;
    if (this.host.isProviderStopUnconfirmed(session.record)) {
      await this.queue.change(session.record, next => { next.paused = true; next.reason = QUEUE_STOP_UNCONFIRMED; });
      this.host.publish(session);
      return;
    }
    if (entry.attempt && ["sending", "unknown"].includes(entry.state)) {
      const receipt = await this.readReceipt(session, entry.attempt.clientRequestId);
      if (receipt === undefined) return;
      if (receipt) {
        await this.settle(session, entry.id, receipt);
        return receipt.state === "accepted" ? "again" : undefined;
      }
    }
    if (session.record.sourceAdmission) {
      await this.waiting(session, "source_admission_recovery_required", "An earlier message has an unresolved admission. Inspect execution recovery before continuing the queue."); return;
    }
    if (session.record.status === "suggesting") return "stop-suggestions";
    if (!session.run && !session.record.workerRun && session.record.agentRunId
      && await this.host.observations.change(state => state.runs.some(run => run.id === session.record.agentRunId && !run.stopConfirmed))) {
      await this.waiting(session, "worker_recovery_required", "The previous native execution has no confirmed exit. Inspect execution recovery before continuing the queue."); return;
    }
    if (session.record.workerRun || ["running", "awaiting_approval", "awaiting_question"].includes(session.record.status)) return;
    const credential = session.workspaceCredential ?? session.credential;
    if (!credential || credential.startsWith("hosty_delegated.")) {
      await this.waiting(session, "queue_sign_in_required", "Sign in to Harness to continue this saved queue."); return;
    }
    const identity = await resolveAppSession(credential, AbortSignal.timeout(5_000));
    if (identity.status !== "active" || identity.identity.userId !== session.record.createdBy || identity.identity.hostRole !== "host.admin") {
      await this.waiting(session, "queue_sign_in_required", identity.status === "unavailable" ? "Hosty identity is unavailable. Refresh the queue when Core is ready." : "Sign in to Harness to continue this saved queue."); return;
    }
    if (this.host.stopping()) return;
    return this.freeze(session, queue, credential);
  }

  private async freeze(session: LiveSession, queue: MessageQueueRecord, credential: string): Promise<Dispatch | undefined> {
    try {
      this.host.assertQueueSession(session.record);
      if (session.record.workerRecovery?.state === "pending" || session.record.developmentLeaseState === "admitting")
        throw new AppContextError(409, "worker_recovery_required", "Confirm the prior execution has stopped before continuing the queue.");
      const next = structuredClone(queue), head = next.entries[0]!;
      if (!head.attempt) {
        head.attempt = { clientRequestId: randomUUID(), text: head.text, attachments: [], appContextRevision: session.record.appContextRevision ?? 0,
          selectionRevision: session.record.selectionRevision ?? 0, withoutAppDetails: head.withoutAppDetails === true,
          bindingKey: queueBinding(session.record),
          ...(head.promptSuggestions ? { promptSuggestions: true } : {}) };
        head.attempt.attachments = await this.queue.materialize(session.record, head);
      } else {
        const materialized = await this.queue.materialize(session.record, head);
        if (JSON.stringify(materialized) !== JSON.stringify(head.attempt.attachments)) throw new Error("Retained attachment identities changed.");
      }
      if (head.attempt?.bindingKey && head.attempt.bindingKey !== queueBinding(session.record))
        throw new AppContextError(409, "queue_settings_conflict", "Agent settings or workspace changed after this send was claimed. Review it before retrying.");
      const previousFingerprint = head.attempt.payloadFingerprint;
      const payloadFingerprint = queueAttemptFingerprint(head.attempt);
      if (previousFingerprint && previousFingerprint !== payloadFingerprint)
        throw new AppContextError(409, "queue_claim_conflict", "The frozen send details changed. Preserve this attempt for recovery.");
      head.attempt.payloadFingerprint = payloadFingerprint;
      head.state = "sending"; delete head.error; delete next.waiting;
      await this.queue.save(session.record, next);
      this.host.publish(session);
      return { entryId: head.id, attempt: structuredClone(head.attempt), credential };
    } catch (error) {
      const message = error instanceof AppContextError ? error.message : "The queued message could not be prepared. Reattach unavailable files or retry.";
      await this.queue.change(session.record, next => {
        const head = next.entries[0]!; head.state = "failed"; head.error = { code: error instanceof AppContextError ? error.code : "queue_prepare_failed", message };
        next.paused = true; next.reason = message;
      });
      this.host.publish(session);
    }
  }

  private async waiting(session: LiveSession, code: string, message: string): Promise<void> {
    if (session.record.messageQueue?.waiting?.code === code && session.record.messageQueue.waiting.message === message) return;
    await this.queue.change(session.record, next => { next.waiting = { code, message }; });
    this.host.publish(session);
  }

  /** A missing receipt (null) allows preparation. Unreadable evidence (undefined) blocks it. */
  private async readReceipt(session: LiveSession, requestId: string): Promise<MessageReceipt | null | undefined> {
    let receipt: StoredMessageReceipt | null;
    try {
      receipt = await this.store.readMessageReceipt(session.record.id, requestId);
    } catch {
      const unavailable = (next: MessageQueueRecord) => {
        const head = next.entries[0]!;
        head.state = "unknown";
        head.error = { code: "queue_receipt_unavailable", message: "The saved admission receipt is unavailable. Preserve this message and inspect execution recovery." };
        next.paused = true;
        next.reason = head.error.message;
      };
      try { await this.queue.change(session.record, unavailable); }
      catch (error) {
        if (!(error instanceof SessionStorageError)) throw error;
        // Corrupt evidence seals durable writes. Keep a read-only diagnostic in the live view.
        const next = structuredClone(this.queue.state(session.record));
        unavailable(next);
        session.record.messageQueue = next;
      }
      this.host.publish(session);
      return;
    }
    return receipt && this.host.publicReceipt(receipt, session.record.createdBy);
  }

  private async reconcileFailure(id: string, dispatch: Dispatch, error: unknown): Promise<void> {
    const session = await this.host.requireLive(id);
    const head = session.record.messageQueue?.entries[0];
    const { clientRequestId } = dispatch.attempt;
    if (head?.id !== dispatch.entryId || head.attempt?.clientRequestId !== clientRequestId || !["sending", "unknown"].includes(head.state)) return;
    const existing = await this.readReceipt(session, clientRequestId);
    if (existing === undefined) return;
    const known = error instanceof AppContextError || error instanceof ConnectionError || error instanceof WorkerError;
    await this.settle(session, dispatch.entryId, existing ?? {
      clientRequestId, state: "rejected", error: {
        code: known ? error.code : "queue_dispatch_failed",
        message: known ? error.message : "The queued message was not admitted. Review it and retry.",
      },
    });
  }

  private async settle(session: LiveSession, entryId: string, receipt: MessageReceipt): Promise<void> {
    await this.queue.settle(session.record, entryId, receipt);
    this.host.publish(session);
  }
}
