import { ProviderError } from "@hosty-sdk/app/providers";
import type { TaskExecutionReceipt, TaskProviderRef, TaskRecord, TaskRef } from "@hosty-sdk/app/tasks";
import type { TaskState } from "./store.js";
import { TaskStore, fingerprint, uuid } from "./store.js";

export type TaskLimits = {
  maxConcurrentExecutions: number; maxDelegationDepth: number; maxDescendants: number;
  maxRetriesPerTask: number;
  maxCost: { currency: "USD"; micros: number } | null;
};
export const defaultTaskLimits: TaskLimits = {
  maxConcurrentExecutions: 4, maxDelegationDepth: 3, maxDescendants: 50, maxRetriesPerTask: 2,
  maxCost: null,
};
export type TaskRootState = {
  rootTaskRef: TaskRef; owner: string; generation: number; revision: number;
  limits: TaskLimits; limitsRevision: number; descendantCount: number;
  paused: boolean; stopRequested: boolean;
  reservations: Record<string, { held: boolean; taskId: string }>;
};
type Defaults = { revision: number; values: TaskLimits };
type PolicyMutation = { requestId: string; expectedRevision: number; values: TaskLimits };
const error = (code: string, message: string, status = 409): never => { throw new ProviderError(code, message, status); };
const rootKey = (id: string) => "root:" + id;

export function taskLimits(value: unknown): TaskLimits {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return error("limits_invalid", "Supply task limits.", 400);
  const { maxActiveSeconds, ...limits } = value as TaskLimits & { maxActiveSeconds?: unknown };
  if (maxActiveSeconds != null)
    return error("unsupported_budget", "Execution time limits are no longer supported.", 422);
  if (Object.keys(limits).length !== Object.keys(defaultTaskLimits).length || !Object.hasOwn(limits, "maxCost")
    || !(["maxConcurrentExecutions", "maxDelegationDepth", "maxDescendants", "maxRetriesPerTask"] as const).every(key =>
      Number.isSafeInteger(limits[key]) && limits[key] >= (key === "maxConcurrentExecutions" ? 1 : 0)))
    return error("limits_invalid", "Supply nonnegative integer limits and concurrency of at least one.", 400);
  if (limits.maxCost !== null) return error("unsupported_budget", "The installed providers cannot enforce an exact monetary cap.", 422);
  return limits;
}

// Older defaults, roots and saved request receipts include a clock limit and per-run counters.
function discardRetiredClock<T extends Defaults | TaskRootState>(policy: T): T {
  const limits = "values" in policy ? policy.values : policy.limits;
  if ("maxActiveSeconds" in limits) {
    delete limits.maxActiveSeconds;
    if ("reservations" in policy) {
      for (const [id, { held, taskId }] of Object.entries(policy.reservations))
        policy.reservations[id] = { held, taskId };
    }
  }
  return policy;
}

/** All execution slot reservations share the task aggregate transaction. */
export class TaskPolicies {
  constructor(private readonly store: TaskStore) {}
  defaultsIn(s: TaskState): Defaults {
    const saved = s.journal?.["task-settings"] as Defaults | undefined;
    return saved ? discardRetiredClock(saved) : { revision: 1, values: { ...defaultTaskLimits } };
  }
  defaults(): Promise<Defaults> { return this.store.transaction(s => this.defaultsIn(s)); }
  rootIn(s: TaskState, id: string): TaskRootState | undefined {
    const root = s.journal?.[rootKey(id)] as TaskRootState | undefined;
    return root && discardRetiredClock(root);
  }
  ensure(s: TaskState, task: TaskRecord, executor: TaskProviderRef): TaskRootState | undefined {
    const root = this.store.find(s, task.rootTaskRef.id);
    const existing = this.rootIn(s, root.ref.id); if (existing) return existing;
    // Independent execution apps own their own admission policy.
    if (fingerprint(executor) !== fingerprint(this.store.provider) || !root.owner.userId) return undefined;
    const value: TaskRootState = {
      rootTaskRef: root.ref, owner: root.owner.userId, generation: 1, revision: 1,
      limits: structuredClone(this.defaultsIn(s).values), limitsRevision: 1,
      descendantCount: s.tasks.filter(t => t.rootTaskRef.id === root.ref.id && t.ref.id !== root.ref.id).length,
      paused: false, stopRequested: false, reservations: {},
    };
    (s.journal ??= {})[rootKey(root.ref.id)] = value; return value;
  }
  reopen(s: TaskState, task: TaskRecord): void {
    const root = this.rootIn(s, task.ref.id);
    if (!root || task.parentTaskRef || task.status === "Draft" || !task.attempts.length) return;
    if (s.tasks.filter(t => t.rootTaskRef.id === task.ref.id).some(t => t.attempts.some(a => !a.receipt?.stopConfirmed)))
      return error("execution_active", "Confirm all retained native attempts stopped before reopening this root.");
    root.generation++; root.revision++; root.stopRequested = false; root.paused = false;
  }
  child(s: TaskState, parent: TaskRecord): void {
    const root = this.rootIn(s, parent.rootTaskRef.id); if (!root) return;
    this.open(root);
    if (parent.depth + 1 > root.limits.maxDelegationDepth || root.descendantCount >= root.limits.maxDescendants)
      return error("limit_exceeded", "This root's delegation depth or descendant limit is exhausted.");
    root.descendantCount++; root.revision++;
  }
  attempt(s: TaskState, task: TaskRecord): void {
    if (task.assignee?.kind !== "app") return;
    const root = this.ensure(s, task, task.assignee.executor); if (!root) return;
    this.open(root);
    if (task.depth > root.limits.maxDelegationDepth || root.descendantCount > root.limits.maxDescendants)
      return error("limit_exceeded", "The current tree exceeds this root's limits.");
    if (task.attempts.length > root.limits.maxRetriesPerTask)
      return error("limit_exceeded", "This task's retry allowance is exhausted. Its attempt history is retained.");
  }
  private open(root: TaskRootState) {
    if (root.stopRequested) return error("root_stopped", "This root has been stopped.");
    if (root.paused) return error("root_paused", "This root is paused by its owner.");
  }
  async get(id: string, owner: string): Promise<TaskRootState> {
    return this.store.transaction(s => this.owned(s, id, owner));
  }
  private owned(s: TaskState, id: string, owner: string) {
    const root = this.rootIn(s, uuid(id));
    if (!root || root.owner !== owner) return error("task_not_found", "No execution root is visible with this ID.", 404);
    return root;
  }
  private replay<T extends Defaults | TaskRootState>(s: TaskState, owner: string, input: unknown, requestId: string, operation: () => T): T {
    const key = "policy-request:" + owner + ":" + uuid(requestId), hash = fingerprint(input);
    const prior = s.journal?.[key] as { hash: string; result: T } | undefined;
    if (prior) { if (prior.hash !== hash) return error("request_conflict", "Recover the original policy request without changing its input."); return discardRetiredClock(prior.result); }
    const result = operation(); (s.journal ??= {})[key] = { hash, result: structuredClone(result) }; return result;
  }
  updateDefaults(owner: string, input: PolicyMutation): Promise<Defaults> {
    return this.store.transaction(s => this.replay(s, owner, { operation: "defaults", input }, input.requestId, () => {
      const current = this.defaultsIn(s);
      if (input.expectedRevision !== current.revision) return error("revision_conflict", "Task defaults changed. Reload before saving.");
      const next = { revision: current.revision + 1, values: taskLimits(input.values) };
      (s.journal ??= {})["task-settings"] = next; return next;
    }));
  }
  updateRoot(id: string, owner: string, input: PolicyMutation): Promise<TaskRootState> {
    return this.store.transaction(s => {
      const root = this.owned(s, id, owner);
      return this.replay(s, owner, { operation: "limits", id, input }, input.requestId, () => {
        if (root.limitsRevision !== input.expectedRevision) return error("revision_conflict", "Root limits changed. Reload before saving.");
        root.limits = taskLimits(input.values); root.limitsRevision++; root.revision++; return root;
      });
    });
  }
  async control(id: string, owner: string, input: { requestId: string; expectedRevision: number; action: "pause" | "resume" | "stop" }, validateResume?: () => Promise<void>): Promise<TaskRootState> {
    await this.get(id, owner);
    const key = "policy-request:" + owner + ":" + uuid(input.requestId);
    if (input.action === "resume" && validateResume && !await this.store.readJournal(key)) {
      try { await validateResume(); }
      catch (error) { if (!await this.store.readJournal(key)) throw error; }
    }
    return this.store.transaction(s => {
      const root = this.owned(s, id, owner);
      return this.replay(s, owner, { operation: "control", id, input }, input.requestId, () => {
        if (root.revision !== input.expectedRevision) return error("revision_conflict", "Root execution changed. Reload before applying this control.");
        if (!["pause", "resume", "stop"].includes(input.action)) return error("invalid_input", "Choose pause, resume or stop.", 400);
        if (input.action === "resume" && root.stopRequested) return error("root_stopped", "Resume cannot undo a stopped root.");
        root.paused = input.action !== "resume";
        if (input.action === "stop") {
          root.stopRequested = true;
          for (const task of s.tasks.filter(t => t.rootTaskRef.id === id && t.status !== "Done")) {
            task.armed = false; const attempt = task.attempts.at(-1);
            if (attempt && (!attempt.receipt?.stopConfirmed || !["completed", "failed", "cancelled", "interrupted"].includes(attempt.receipt.state))) {
              attempt.cancelRequested = true; task.cancelRequested = true;
            } else { task.status = "Cancelled"; task.cancelRequested = false; delete task.blocked; }
            this.store.touch(task);
          }
        }
        root.revision++; return root;
      });
    });
  }
  reserve(taskId: string, executionId: string): Promise<boolean> {
    return this.store.transaction(s => this.reserveIn(s, taskId, executionId));
  }
  reserveIn(s: TaskState, taskId: string, executionId: string): boolean {
      const task = s.tasks.find(t => t.ref.id === taskId); if (!task) return true;
      const root = this.rootIn(s, task.rootTaskRef.id); if (!root) return true;
      if (root.paused || root.stopRequested) return false;
      if (root.reservations[executionId]?.held) return true;
      if (Object.values(root.reservations).filter(r => r.held).length >= root.limits.maxConcurrentExecutions) return false;
      const attempt = task.attempts.at(-1);
      if (attempt?.executionId !== executionId || attempt.cancelRequested || task.cancelRequested) return false;
      root.reservations[executionId] = { held: true, taskId };
      root.revision++; return true;
  }
  observe(taskId: string, executionId: string, receipt: TaskExecutionReceipt): Promise<void> {
    return this.store.transaction(s => {
      const task = s.tasks.find(t => t.ref.id === taskId); if (!task) return;
      const root = this.rootIn(s, task.rootTaskRef.id), reservation = root?.reservations[executionId];
      if (!root || !reservation) return;
      if (reservation.held && (receipt.stopConfirmed || receipt.nativeStopConfirmed)) { reservation.held = false; root.revision++; }
    });
  }
}
