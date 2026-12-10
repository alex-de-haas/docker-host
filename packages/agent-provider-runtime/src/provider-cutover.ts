import { readdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { acquireAttemptScope } from "./attempt-supervisor.js";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { TrackedNativeProcesses } from "./tracked-process.js";

const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
async function* oldRecords(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.name.endsWith(".json") || !id.test(entry.name.slice(0, -5))) continue;
    if (!entry.isFile()) throw new Error("Invalid legacy execution record.");
    const file = path.join(directory, entry.name);
    if (!(await lstat(file)).isFile()) throw new Error("Invalid legacy execution file.");
    yield { id: entry.name.slice(0, -5), data: JSON.parse(await readFile(file, "utf8")) };
  }
}

/** The installed v1 service must be quiesced by Core before replacing its binary. No old bytes are adopted. */
export async function verifyLegacyQuiescence(data: string) {
  const generations = new Map<string, string>();
  for await (const session of oldRecords(path.join(data, "agent-sessions"))) {
    if (session.data?.version !== 1 || session.data.id !== session.id || !session.data.runs
        || typeof session.data.runs !== "object" || Array.isArray(session.data.runs)) throw new Error("Unreadable legacy execution inventory.");
    for (const [runId, unknownRun] of Object.entries(session.data.runs)) {
      const run = unknownRun as {
        snapshot?: { ref?: { id?: string }; generation?: string; stopConfirmed?: boolean; pendingContinuations?: { state?: string }[] };
        controls?: Record<string, { receipt?: { continuation?: { state?: string } } }>;
        workspaces?: unknown[]; workspaceRelease?: { state?: string }; reservedFor?: unknown;
      };
      if (!id.test(runId) || run.snapshot?.ref?.id !== runId || !id.test(run.snapshot?.generation ?? ""))
        throw new Error("Invalid legacy attempt identity.");
      const pending = (item?: { state?: string }) => item?.state === "pending" || item?.state === "awaiting_authorization";
      if (run.reservedFor || run.snapshot.pendingContinuations?.some(pending) ||
          Object.values(run.controls ?? {}).some(control => pending(control.receipt?.continuation)))
        throw new Error("Cancel the previous provider's continuation before changing execution protocol.");
      if (run.workspaces?.length && run.workspaceRelease?.state !== "released")
        throw new Error("Release the previous provider's workspace lease before changing execution protocol.");
      if (run.snapshot.stopConfirmed !== true
          && !(await TrackedNativeProcesses.readEvidence(data, runId, run.snapshot.generation!)).stopped)
        throw new Error("The previous provider has an unclosed execution. Drain the previous release before starting v2.");
      generations.set(runId, run.snapshot.generation!);
    }
  }
  // A lost aggregate cannot turn an orphaned native journal into evidence of physical closure.
  for await (const record of oldRecords(path.join(data, "execution-journal"))) {
    const receipt = record.data?.receipt;
    if (record.data?.version !== 1 || receipt?.runId !== record.id)
      throw new Error("The previous provider has an unconfirmed native execution.");
    // The public snapshot and the native journal can disagree after an interrupted write.
    // Only physical scope evidence for the same public generation can settle that discrepancy.
    const generation = generations.get(record.id);
    if (receipt.exitConfirmed !== true && (!generation || !(await TrackedNativeProcesses.readEvidence(data, record.id, generation)).stopped))
      throw new Error("The previous provider has an unconfirmed native execution.");
  }
}

/** Called inside the schema upgrade transaction after Core replaces the old HTTP service.
 * Detached supervisors can outlive that service and still use the old replay layout.
 */
export function withDrainedAttemptScopes<T>(db: DatabaseSync, sessionDirectory: string, migrate: () => T): T {
  const directory = path.join(path.dirname(sessionDirectory), "attempt-scopes-v2");
  let files;
  try { files = readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return migrate();
    throw error;
  }
  // Hold runnable IDs, including attempts which have yet to create their scope file.
  const due = new Set<string>();
  for (const row of db.prepare("SELECT id FROM execution_runs WHERE due=1").iterate()) {
    if (typeof row.id === "string" && id.test(row.id)) due.add(row.id);
  }
  const lockRun = (run: string) => {
    const lock = acquireAttemptScope(directory, run);
    if (!lock) throw new Error("An earlier provider supervisor is still running. Let its attempt finish before upgrading event storage.");
    return lock;
  };
  const locks: DatabaseSync[] = [];
  try {
    for (const entry of files) {
      if (!entry.name.endsWith(".scope") || !id.test(entry.name.slice(0, -6))) continue;
      if (!entry.isFile()) throw new Error("Invalid provider attempt scope.");
      const run = entry.name.slice(0, -6);
      // A completed attempt cannot become runnable while the migration holds the database writer.
      if (!due.has(run)) lockRun(run).close();
    }
    for (const run of due) locks.push(lockRun(run));
    return migrate();
  } finally {
    for (const lock of locks) lock.close();
  }
}
