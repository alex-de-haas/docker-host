import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ProviderError, type MediatedProviderInvocation } from "@hosty-sdk/app/providers";
import type { ProviderClient } from "@hosty-sdk/app/providers/server";
import { json, readCommand } from "./server.js";
import { storageMountPoints } from "./storage-tree.js";

export type StorageCleanupMode = "cache" | "recoverable" | "optional";
export type StorageCleanupCandidate = { id: string; identity: string; bytes: number; files: number; proof?: string };
export type StorageCleanupMutation = {
  requestId: string;
  /** True after the reviewed payload was durably detached by this request. */
  committed: boolean;
  started: boolean;
  begin(): void;
  proof?: unknown;
  authorize(): Promise<void>;
  /** Register that exact payload as detached before reclaiming private quarantine. */
  commit(proof?: unknown, removed?: { bytes: number; files: number }): void;
};
export type StorageCleanupGroup = {
  modes: readonly StorageCleanupMode[];
  inventory(): Promise<StorageCleanupCandidate[]>;
  remove(candidate: StorageCleanupCandidate, mutation: StorageCleanupMutation): Promise<void>;
};

type Scope = { groupId: string; installationId: string; mode: StorageCleanupMode };
type Checkpoint = { candidate: StorageCleanupCandidate; state: "pending" | "working" | "detached" | "removed" | "skipped"; proof?: unknown; removed?: { bytes: number; files: number } };
type Outcome = { groupId: string; requestId: string; removedBytes: number; removedFiles: number; skippedFiles: number };
type Receipt = { binding: string; items: Checkpoint[]; outcome?: Outcome };
type Plan = { binding: string; candidates: StorageCleanupCandidate[] };
const prefix = "/api/storage/v1";
const digest = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const groupId = /^[a-z][a-z0-9-]{0,62}$/;
const modes: readonly StorageCleanupMode[] = ["cache", "recoverable", "optional"];
const planLifetime = 15 * 60_000;
const receiptLifetime = 7 * 24 * 60 * 60_000;
export const collectionLimit = 64;
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException).code;
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const stale = () => new ProviderError("storage_preview_changed", "Review the current cleanup candidates again.", 409);
const unavailable = () => new ProviderError("storage_unavailable", "The cleanup could not finish. Retry with the same request ID.", 503);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function validateCandidates(candidates: StorageCleanupCandidate[]) {
  const ids = new Set<string>();
  let files = 0, bytes = 0;
  if (!Array.isArray(candidates) || candidates.length > collectionLimit) throw unavailable();
  for (const item of candidates) {
    if (!item || !/^[A-Za-z0-9_./:-]{1,384}$/.test(item.id) || !digest.test(item.identity) ||
        (item.proof !== undefined && (typeof item.proof !== "string" || item.proof.length > 1024)) || !count(item.files) || !count(item.bytes) || item.files === 0 || ids.has(item.id)) throw unavailable();
    ids.add(item.id);
    files += item.files;
    bytes += item.bytes;
  }
  if (!count(files) || !count(bytes)) throw unavailable();
  return { files, bytes };
}

function verifyRemoved(item: Checkpoint, removed: Checkpoint["removed"]) {
  if (removed !== undefined && (!removed || !count(removed.bytes) || !count(removed.files)
      || removed.bytes > item.candidate.bytes || removed.files > item.candidate.files || removed.files === 0 && removed.bytes !== 0))
    throw unavailable();
}

async function checkedDatabase(file: string) {
  try { await (await open(file, "wx", 0o600)).close(); }
  catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
  const physical = async (name: string) => {
    const info = await lstat(name, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || await realpath(name) !== name) throw unavailable();
    return info;
  };
  const before = await physical(file);
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try { await physical(file + suffix); }
    catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
  }
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL");
    const after = await physical(file);
    if (after.dev !== before.dev || after.ino !== before.ino || db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") throw unavailable();
    return db;
  } catch (error) { db.close(); throw error; }
}

export class ProviderStorageCleanup {
  private active = false;

  constructor(private readonly dataRoot: string, private readonly groups: Readonly<Record<string, StorageCleanupGroup>>,
    private readonly clock = Date.now) {}

  private async withJournal<T>(action: (db: DatabaseSync) => Promise<T>) {
    // Refuse parallel scans early and serialize across provider generations using a separate
    // OS-released lock. Receipt updates below commit independently while this lock is held.
    if (this.active) throw new ProviderError("storage_busy", "Another provider cleanup is in progress.", 429);
    this.active = true;
    let lock: DatabaseSync | undefined, db: DatabaseSync | undefined;
    try {
      const data = await realpath(this.dataRoot);
      if (!(await lstat(this.dataRoot)).isDirectory()) throw unavailable();
      const root = path.join(data, "storage-cleanup");
      await mkdir(root, { mode: 0o700 }).catch(error => { if (errorCode(error) !== "EEXIST") throw error; });
      const physical = await lstat(root);
      if ((await storageMountPoints()).has(root) || !physical.isDirectory() || await realpath(root) !== root || physical.dev !== (await lstat(data)).dev) throw unavailable();
      lock = await checkedDatabase(path.join(root, "writer.sqlite"));
      try { lock.exec("BEGIN EXCLUSIVE"); }
      catch (error) {
        if (((error as { errcode?: number }).errcode ?? 0) % 256 === 5)
          throw new ProviderError("storage_busy", "Another provider cleanup is in progress.", 429);
        throw error;
      }
      db = await checkedDatabase(path.join(root, "receipts.sqlite"));
      db.exec(`CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY, created INTEGER NOT NULL, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, completed INTEGER, body TEXT NOT NULL);`);
      return await action(db);
    } finally {
      try { db?.close(); } finally { try { lock?.close(); } finally { this.active = false; } }
    }
  }

  async execute(scope: Scope, input: { planDigest?: string; requestId?: string }, actor: MediatedProviderInvocation, authorize: () => Promise<void>) {
    const group = Object.hasOwn(this.groups, scope.groupId) ? this.groups[scope.groupId] : undefined;
    if (!group || !group.modes.includes(scope.mode)) throw new ProviderError("storage_group_protected", "Choose an available cleanup group and mode.", 409);
    const binding = hash([scope.groupId, scope.installationId, scope.mode, actor.userId, actor.principalId, actor.callerAppId, actor.callerInstallation, actor.resourceIds[2]]);
    if (input.requestId !== undefined && (!uuid.test(input.requestId) || input.requestId === "00000000-0000-0000-0000-000000000000" || !input.planDigest || !digest.test(input.planDigest)))
      throw new ProviderError("storage_request_invalid", "Use a request UUID and the reviewed digest.", 400);

    return this.withJournal(async db => {
      await authorize();
      const now = this.clock();
      db.prepare("DELETE FROM plans WHERE created < ?").run(now - planLifetime);
      db.prepare("DELETE FROM receipts WHERE completed < ?").run(now - receiptLifetime);
      if (!input.requestId) {
        if (Number(db.prepare("SELECT count(*) AS count FROM plans").get()?.count) >= 128)
          throw new ProviderError("storage_budget_exceeded", "Too many recent cleanup reviews. Try again later.", 429);
        const candidates = await group.inventory();
        const { files, bytes } = validateCandidates(candidates);
        const plan: Plan = { binding, candidates };
        const body = JSON.stringify(plan);
        // Repeated empty reviews should not consume the available review slots.
        if (!candidates.length) {
          const existing = db.prepare("SELECT id FROM plans WHERE body = ? LIMIT 1").get(body);
          if (typeof existing?.id === "string")
            return { groupId: scope.groupId, planDigest: existing.id, eligibleBytes: bytes, eligibleFiles: files };
        }
        const planDigest = hash([binding, randomUUID(), candidates]);
        db.prepare("INSERT INTO plans VALUES(?,?,?)").run(planDigest, now, body);
        return { groupId: scope.groupId, planDigest, eligibleBytes: bytes, eligibleFiles: files };
      }

      const requestId = input.requestId, applyBinding = hash([binding, input.planDigest]);
      const stored = db.prepare("SELECT body FROM receipts WHERE id = ?").get(requestId);
      let receipt: Receipt;
      if (stored) {
        receipt = JSON.parse(String(stored.body)) as Receipt;
        if (receipt.binding !== applyBinding) throw stale();
        validateCandidates(receipt.items.map(item => item.candidate));
        for (const item of receipt.items) verifyRemoved(item, item.removed);
      } else {
        const row = db.prepare("SELECT body FROM plans WHERE id = ? AND created >= ?").get(input.planDigest!, now - planLifetime);
        if (!row) throw stale();
        const plan = JSON.parse(String(row.body)) as Plan;
        if (plan.binding !== binding) throw stale();
        validateCandidates(plan.candidates);
        if (Number(db.prepare("SELECT count(*) AS count FROM receipts").get()?.count) >= 1024)
          throw new ProviderError("storage_budget_exceeded", "The cleanup request limit was reached. Try again later.", 429);
        // One UUID admits each reviewed plan. A different request cannot replay it after a partial result.
        receipt = { binding: applyBinding, items: plan.candidates.map(candidate => ({ candidate, state: "pending" })) };
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("INSERT INTO receipts VALUES(?,NULL,?)").run(requestId, JSON.stringify(receipt));
          db.prepare("DELETE FROM plans WHERE id = ?").run(input.planDigest!);
          db.exec("COMMIT");
        } catch (error) { db.exec("ROLLBACK"); throw error; }
      }
      if (receipt.outcome) return receipt.outcome;
      const save = db.prepare("UPDATE receipts SET completed = ?, body = ? WHERE id = ?");
      const mutationStarted = Date.now();
      for (const item of receipt.items) {
        if (item.state === "removed" || item.state === "skipped") continue;
        if (Date.now() - mutationStarted > 20_000) throw unavailable();
        await group.remove(item.candidate, {
          requestId, get committed() { return item.state === "detached"; }, get started() { return item.state !== "pending"; }, proof: item.proof, authorize,
          begin: () => {
            if (item.state !== "pending") return;
            item.state = "working";
            save.run(null, JSON.stringify(receipt), requestId);
          },
          commit: (proof, removed) => {
            if (item.state === "detached") return;
            if (proof !== undefined && Buffer.byteLength(JSON.stringify(proof)) > 4 * 1024 * 1024) throw unavailable();
            verifyRemoved(item, removed);
            item.state = "detached";
            item.proof = proof;
            item.removed = removed;
            save.run(null, JSON.stringify(receipt), requestId);
          },
        });
        if (item.state === "working") throw unavailable();
        item.state = item.state === "detached" ? "removed" : "skipped";
        delete item.proof;
        save.run(null, JSON.stringify(receipt), requestId);
      }
      const outcome = { groupId: scope.groupId, requestId, removedFiles: 0, removedBytes: 0, skippedFiles: 0 };
      for (const item of receipt.items) {
        if (item.state === "removed") {
          const removed = item.removed ?? item.candidate;
          outcome.removedFiles += removed.files;
          outcome.removedBytes += removed.bytes;
          outcome.skippedFiles += item.candidate.files - removed.files;
        }
        else outcome.skippedFiles += item.candidate.files;
      }
      save.run(this.clock(), JSON.stringify({ ...receipt, items: [], outcome }), requestId);
      return outcome;
    });
  }
}

export function providerStorageCleanupRoutes(storage: ProviderStorageCleanup, client: Pick<ProviderClient, "validateMediated">, installationId: string) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (!url.pathname.startsWith(prefix + "/")) return false;
    const operation = url.pathname.slice(prefix.length + 1);
    if (request.method !== "POST" || (operation !== "preview" && operation !== "apply"))
      throw new ProviderError("not_found", "Unknown storage operation.", 404);
    const token = request.headers.authorization?.match(/^Bearer (hosty_provider\.2\.[^\s]+)$/)?.[1];
    if (!token || request.headers.cookie || url.search)
      throw new ProviderError("token_invalid", "An exact Core storage credential is required.", 401);
    if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json")
      throw new ProviderError("unsupported_media_type", "Send application/json.", 415);
    const body = await readCommand(request, 16_384);
    const lookup = () => client.validateMediated(token, "storage-maintenance", { operation, method: "POST", path: "/" + operation, body });
    const actor = await lookup();
    let data: Scope & { planDigest?: unknown; requestId?: unknown };
    try { data = JSON.parse(body); }
    catch { throw new ProviderError("invalid_input", "Use a JSON object.", 400); }
    if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.groupId !== "string" || !groupId.test(data.groupId) || !modes.includes(data.mode))
      throw new ProviderError("invalid_input", "Choose a storage group and mode.", 400);
    const expected = operation === "apply" ? ["groupId", "installationId", "mode", "planDigest", "requestId"] : ["groupId", "installationId", "mode"];
    if (Object.keys(data).sort().join("/") !== expected.join("/") || operation === "apply" &&
        (typeof data.planDigest !== "string" || typeof data.requestId !== "string"))
      throw new ProviderError("invalid_input", "Provide the exact storage command.", 400);
    if (data.installationId !== installationId) throw new ProviderError("storage_installation_changed", "Refresh the installed provider.", 409);
    const verify = (value: MediatedProviderInvocation) => {
      if (value.hostRole !== "host.admin" || value.resourceIds.length !== 3 || value.resourceIds[0] !== data.groupId || value.resourceIds[1] !== data.mode ||
          !digest.test(value.resourceIds[2] ?? "") || value.resourceIds[2] !== actor.resourceIds[2] || value.userId !== actor.userId || value.principalId !== actor.principalId ||
          value.callerAppId !== actor.callerAppId || value.callerInstallation !== actor.callerInstallation)
        throw new ProviderError("permission_denied", "An administrator must select this exact installed storage group.", 403);
    };
    verify(actor);
    const result = await storage.execute(data, { requestId: data.requestId as string | undefined, planDigest: data.planDigest as string | undefined }, actor,
      async () => { verify(await lookup()); });
    json(response, 200, result);
    return true;
  };
}
