import type { TaskRecord } from "@hosty-sdk/app/tasks";
import { randomUUID } from "node:crypto";
import type { SessionManager } from "../sessions/manager.js";
import { TaskStore, fingerprint, taskError } from "./store.js";
import { TaskPolicies } from "./policy.js";
import type { TaskOrchestrator } from "./orchestrator.js";

type Control = { id: string; taskId: string; executionId: string; sessionId: string; owner: string;
  state: "boundary" | "parked" | "resuming" | "resumed"; reason: string; error?: string };

/** Owner pause and resume use the same native checkpoint. */
export class TaskControls {
  constructor(private readonly store: TaskStore, private readonly manager: SessionManager,
    private readonly policies: TaskPolicies, private readonly orchestration: TaskOrchestrator) {}
  async validateResume(rootId: string, owner: string): Promise<void> {
    await this.policies.get(rootId, owner);
    for (const task of (await this.store.all()).filter(t => t.rootTaskRef.id === rootId && t.owner.userId === owner)) {
      const attempt = task.attempts.at(-1), id = attempt?.receipt?.sessionRef?.id;
      if (!attempt || !id || attempt.receipt?.stopConfirmed || fingerprint(attempt.executor) !== fingerprint(this.store.provider)) continue;
      const session = await this.manager.getSession(id);
      if (!session || session.taskExecutionId !== attempt.executionId) return taskError("checkpoint_unavailable", "The original execution session is unavailable; the root remains paused.");
      if (!session.taskRun?.started && !session.providerExecution?.runId && !session.workerRun) continue;
      const barrier = session.taskBarrier;
      if (!session.taskRun?.exitConfirmed || barrier?.state !== "parked" || !(barrier.checkpointSessionId ?? barrier.nativeSessionId))
        return taskError("boundary_pending", "Wait for every original execution to confirm its retained checkpoint before resuming.");
      await this.orchestration.context(id);
      if (session.providerExecution) {
        const receipt = await this.manager.taskCheckpoint(id);
        if (receipt?.phase !== "parked" || !receipt.stopConfirmed || receipt.ref.id !== barrier.runId || receipt.sessionId !== barrier.checkpointSessionId)
          return taskError("checkpoint_unavailable", "The original native checkpoint cannot be confirmed; the root remains paused.");
      }
    }
  }
  async reconcile(): Promise<void> {
    for (const task of await this.store.all()) {
      try { await this.reconcileTask(task); }
      catch (error) { console.error("[tasks] control recovery failed", task.ref.id, error); }
    }
  }
  private async reconcileTask(task: TaskRecord): Promise<void> {
      const attempt = task.attempts.at(-1), sessionId = attempt?.receipt?.sessionRef?.id;
      if (!attempt || !sessionId || attempt.receipt?.stopConfirmed || attempt.cancelRequested || task.cancelRequested
        || fingerprint(attempt.executor) !== fingerprint(this.store.provider)) return;
      const session = await this.manager.getSession(sessionId);
      if (!session || session.taskExecutionId !== attempt.executionId || !session.taskContext) return;
      const root = await this.policies.get(task.rootTaskRef.id, session.createdBy);
      if (root.stopRequested) return;
      const key = "runtime-control:" + attempt.executionId;
      let control = await this.store.readJournal<Control>(key);
      // A time limit from an earlier version may have requested a checkpoint before
      // actually arming it. Leave unrelated barriers and running work alone.
      if (control && control.state !== "resumed" && (control.reason === "time_budget" || control.reason === "usage_unknown")
        && session.taskBarrier?.id !== control.id) {
        control.state = "resumed";
        await this.store.writeJournal(key, control);
      }
      if (root.paused && (!control || control.state === "resumed")) {
        if (!(session.providerExecution?.runId && !session.taskRun?.exitConfirmed || session.workerRun) || session.taskBarrier && session.taskBarrier.state !== "resuming") return;
        control = { id: randomUUID(), taskId: task.ref.id, executionId: attempt.executionId, sessionId, owner: session.createdBy, state: "boundary", reason: "owner_pause" };
        await this.store.writeJournal(key, control);
      }
      if (!control || control.state === "resumed") return;
      const before = fingerprint(control);
      try {
        await this.orchestration.context(sessionId);
        if (control.state === "boundary") {
          await this.manager.armTaskBarrier(sessionId, control.owner, control.id, "limits", 1, "coordinator");
          await this.manager.advanceTaskBarrier(sessionId);
          const parked = await this.manager.getSession(sessionId);
          if (parked?.taskBarrier?.id !== control.id || parked.taskBarrier.state !== "parked") return;
          control.state = "parked";
        }
        if (!root.paused && ["parked", "resuming"].includes(control.state)) {
          if (this.orchestration.beforeResume && !await this.orchestration.beforeResume(sessionId)) return;
          if (!await this.orchestration.reserveContinuation(sessionId)) return;
          control.state = "resuming"; await this.store.writeJournal(key, control);
          await this.manager.resumeTaskBarrier(sessionId, control.owner, "Continue the same task from its retained checkpoint. The owner pause or execution limit has been resolved; inspect task_execution_get before proceeding.");
          control.state = "resumed";
        }
        delete control.error;
      } catch (error) { control.error = error instanceof Error ? error.message : "The original task checkpoint needs recovery."; }
      finally { if (fingerprint(control) !== before) await this.store.writeJournal(key, control); }
  }
}
