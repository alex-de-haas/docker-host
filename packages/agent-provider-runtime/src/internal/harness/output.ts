import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AGENT_OUTPUT_MAX_BYTES, AGENT_OUTPUT_MAX_COUNT, type AgentOutput } from "@hosty-sdk/app/agent";

export const MAX_OUTPUT_BYTES = AGENT_OUTPUT_MAX_BYTES;
export const MAX_RUN_OUTPUTS = AGENT_OUTPUT_MAX_COUNT;
const MAX_PENDING_BYTES = 512 * 1024 * 1024;
const RETENTION_MS = 24 * 60 * 60 * 1000;

// The adapter calls the worker in-process. Keep the payload out of the serializable
// event even before admission, and release it when the event is consumed or dropped.
const pending = new WeakMap<AgentOutput, Uint8Array>();
export function readyOutput(meta: Pick<AgentOutput, "id" | "kind"> & { name: string; mimeType: string }, bytes: Uint8Array): AgentOutput {
  if (!bytes.byteLength || bytes.byteLength > MAX_OUTPUT_BYTES) return { id: meta.id, kind: meta.kind, state: "failed" };
  const output: AgentOutput = { ...meta, state: "ready", sizeBytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
  pending.set(output, bytes);
  return output;
}

export function installOutputSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS output_payloads (
    run TEXT NOT NULL, output TEXT NOT NULL, sha256 TEXT NOT NULL, expires INTEGER NOT NULL,
    payload BLOB NOT NULL, PRIMARY KEY(run,output)
  );
  CREATE INDEX IF NOT EXISTS output_expiry ON output_payloads(expires)`);
}

// The insert and the worker's metadata frame share a transaction. A crash can
// never publish an output before the payload is available in the provider.
export function stageOutput(db: DatabaseSync | undefined, run: string, output: AgentOutput): AgentOutput {
  if (output.state !== "ready") return output;
  const bytes = pending.get(output);
  const failed: AgentOutput = { id: output.id, kind: output.kind, state: "failed" };
  if (!db || !bytes) return failed;
  const inserted = db.prepare(`INSERT INTO output_payloads(run,output,sha256,expires,payload)
    SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM output_payloads WHERE run=?) < ?
    AND (SELECT COALESCE(SUM(length(payload)),0) FROM output_payloads) <= ?`)
    .run(run, output.id, output.sha256, Date.now() + RETENTION_MS, bytes, run, MAX_RUN_OUTPUTS, MAX_PENDING_BYTES - bytes.byteLength);
  // Detach the journal entry from the staging key. The caller can still retry
  // the original event if the surrounding transaction rolls back.
  return inserted.changes ? { ...output } : failed;
}
