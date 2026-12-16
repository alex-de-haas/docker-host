import { spawn, type ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentResponseInput, AgentRunControlInput } from "@hosty-sdk/app/agent";
import type { ExecutionDriver } from "./controller.js";
import type { ProviderStore, RunRecord } from "./store.js";

/** This database holds only an OS file lock. SQLite releases it if the owning process dies. */
export function acquireAttemptScope(directory: string, id: string): DatabaseSync | undefined {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new Error("Invalid execution attempt ID.");
  const db = new DatabaseSync(path.join(directory, id + ".scope"));
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    if (((error as { errcode?: number }).errcode ?? 0) % 256 === 5) return undefined;
    throw error;
  }
}

/** Native work requires a detached process. Answer delivery alone can use the HTTP service. */
export function needsAttemptProcess(run: RunRecord): boolean {
  if (Object.values(run.controls).some(control => control.receipt.state === "accepted")) return true;
  if (!run.input || run.reservedFor) return false;
  return !run.snapshot.stopConfirmed || run.workspaceRelease?.state !== "released";
}

/** Durable work, including decisions. Also fences cleanup and drives the existing due index. */
export function needsSupervisor(run: RunRecord): boolean {
  if (needsAttemptProcess(run)) return true;
  if (!run.input || run.reservedFor) return false;
  return run.snapshot.pending.some(decision => decision.delivery === "next_turn")
    || Object.values(run.decisionLinks ?? {}).some(id => !run.retiredDecisionIds?.includes(id))
    || Object.values(run.decisionDeliveries ?? {}).some(delivery => !delivery.done);
}

/**
 * The public service commits its desired state and commands to the attempt database.
 * The child owns the execution, MCP listener and native credentials independently of HTTP clients.
 */
export class AttemptSupervisors implements ExecutionDriver {
  readonly durableCommands = true;
  private readonly launches = new Map<string, number>();
  private readonly children = new Map<string, { generation: string; process: ChildProcess }>();
  private timer?: NodeJS.Timeout;
  private scan?: Promise<void>;
  private readonly deferred = new Map<string, number>();
  private nextPoll = 0;
  private readonly waiting = new Set<string>();
  private readonly polling = new Map<string, Promise<void>>();
  private poll?: (record: RunRecord) => Promise<void>;
  private readonly unavailable = new Set<string>();
  private closed = false;
  private windowsJobAvailable = false;
  readonly directory: string;
  constructor(private readonly store: ProviderStore, data: string, private readonly entry = process.env.HOSTY_PROVIDER_ENTRY ?? process.argv[1]!) {
    this.directory = path.join(data, "attempt-scopes-v2");
  }
  async initialize(windowsJobAvailable: boolean, poll: (record: RunRecord) => Promise<void>): Promise<void> {
    this.poll = poll;
    this.windowsJobAvailable = windowsJobAvailable;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.reconcile();
    this.timer = setInterval(() => { void this.reconcile(); }, 2000);
    this.timer.unref();
  }
  private reconcile(): Promise<void> {
    return this.scan ??= (async () => {
      let sessions;
      try {
        if (Date.now() >= this.nextPoll) {
          this.deferred.clear();
          this.nextPoll = Date.now() + 15_000;
        }
        sessions = await this.store.recordsDue(this.deferred);
        this.unavailable.delete("inventory");
      } catch {
        this.reportUnavailable("inventory");
        return;
      }
      for (const session of sessions) {
        let idle = true;
        for (const run of Object.values(session.runs)) {
          const id = run.snapshot.ref.id;
          if (needsAttemptProcess(run)) {
            idle = false;
            this.waiting.delete(id);
            this.wake(id, run.snapshot.generation);
          } else if (needsSupervisor(run) && !this.polling.has(id)) this.waiting.add(id);
        }
        // A new control, Stop or admission changes the persisted session revision immediately.
        if (idle) this.deferred.set(session.id, this.store.loadedRevision(session));
      }
      this.drain();
      for (const [id, until] of this.launches) if (until <= Date.now()) this.launches.delete(id);
    })().finally(() => { this.scan = undefined; });
  }
  private drain(): void {
    // Slow or unavailable Core requests must not block admission of other native runs.
    for (const id of this.waiting) {
      if (this.closed || this.polling.size >= 4) return;
      this.waiting.delete(id);
      const task = this.inspect(id).catch(() => this.reportUnavailable(id)).finally(() => {
        this.polling.delete(id);
        this.drain();
      });
      this.polling.set(id, task);
    }
  }
  private async inspect(id: string): Promise<void> {
    // A previous bundle may still be delivering this decision. Never race that owner.
    const scope = acquireAttemptScope(this.directory, id);
    if (!scope) return;
    try {
      const { record } = await this.store.run(id);
      if (needsSupervisor(record) && !needsAttemptProcess(record)) await this.poll!(record);
      this.unavailable.delete(id);
    } finally { scope.close(); }
  }
  private reportUnavailable(id: string): void {
    if (!this.unavailable.has(id)) {
      this.unavailable.add(id);
      console.warn("[agent-provider] supervisor scheduling will retry", { target: id });
    }
  }
  private wake(id: string, generation?: string): void {
    if (this.closed || (this.launches.get(id) ?? 0) > Date.now()) return;
    let available;
    try {
      available = acquireAttemptScope(this.directory, id);
      this.unavailable.delete(id);
    } catch {
      // The command is committed. Its scope can recover independently of other runs and HTTP.
      this.reportUnavailable(id);
      return;
    }
    if (!available) return;
    available.close();
    this.launches.set(id, Date.now() + 2000);
    const loader = this.entry.endsWith(".ts") ? process.execArgv : [];
    const args = [...loader, this.entry, "--hosty-attempt", id];
    if (this.windowsJobAvailable) args.push("--windows-job");
    const child = spawn(process.execPath, args, {
      detached: true, stdio: "ignore", windowsHide: true,
    });
    if (generation) {
      this.children.set(id, { generation, process: child });
      child.once("close", () => { if (this.children.get(id)?.process === child) this.children.delete(id); });
    }
    child.once("error", () => { this.launches.delete(id); });
    child.unref();
  }
  stopOwnedOnStorageFailure(id: string, generation: string): void {
    const owned = this.children.get(id);
    if (owned?.generation !== generation || owned.process.exitCode !== null || owned.process.signalCode !== null || owned.process.killed) return;
    // The single-attempt supervisor owns its SDK and private native-runner channels.
    // Its exit closes them. An unrelated process or a successor is never signalled by a recorded PID.
    try { owned.process.kill("SIGTERM"); } catch { /* The original storage failure stays retryable. */ }
  }
  async start(_sessionId: string, id: string, generation?: string): Promise<void> { this.wake(id, generation); }
  async cancel(id: string, _requestId: string): Promise<void> { this.wake(id); }
  async respond(id: string, _input: AgentResponseInput): Promise<void> { this.wake(id); }
  async control(id: string, _input: AgentRunControlInput): Promise<void> { this.wake(id); }
  async retirementEvidence(run: RunRecord): Promise<{ nativeGeneration: string; nativeRevision: number }> {
    if (!run.snapshot.stopConfirmed || !run.nativeGeneration || run.nativeRevision < 0)
      throw new Error("The native execution target has not confirmed exit.");
    return { nativeGeneration: run.nativeGeneration, nativeRevision: run.nativeRevision };
  }
  async releaseRetired(id: string): Promise<void> { this.wake(id); }
  async synchronize(_id: string): Promise<void> { /* reads use the supervisor's committed cursor */ }
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await this.scan;
    this.waiting.clear();
    await Promise.allSettled(this.polling.values());
  }
}
