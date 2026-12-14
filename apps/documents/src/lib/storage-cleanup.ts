import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, opendir, readFile, rename, rmdir, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import { isStorageMaintenancePolicy, ProviderError, selectStoragePolicyCandidates,
  type StoragePolicyObservation, type StoragePolicyPreview } from "@hosty-sdk/app/providers";
import { DocumentCache } from "./cache";

export type CleanupInput = { groupId: string; installationId: string; mode: string; requestId?: string; planDigest?: string; policy?: unknown; observedAt?: string; availableBytes?: number | null };
type FileStamp = { name: string; identity: string; bytes: number };
type MeasuredFile = FileStamp & { lastUsedAt: number };
type Outcome = { groupId: string; requestId: string; removedBytes: number; removedFiles: number; skippedFiles: number };
type Receipt = { fingerprint: string; files: FileStamp[]; outcome?: Outcome };
type Actor = { userId: string; principalId: string };
const groupId = "parsed-documents";
const filePattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})\.json$/;
const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const limit = 4096;
const hash = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const conflict = (message: string) => new ProviderError("storage_preview_changed", message, 409);

async function stamp(file: string): Promise<MeasuredFile | null> {
  try {
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || info.nlink !== BigInt(1) || info.size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return { name: path.basename(file), bytes: Number(info.size), lastUsedAt: Number(info.mtimeMs), identity: [info.dev, info.ino, info.birthtimeNs, info.mtimeNs, info.size].join("/") };
  } catch (e) { if (missing(e)) return null; throw e; }
}

async function directoryExists(directory: string) {
  try {
    if (!(await lstat(directory)).isDirectory()) throw conflict("A storage directory was replaced.");
    return true;
  } catch (e) { if (missing(e)) return false; throw e; }
}

async function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function save(file: string, receipt: Receipt) {
  const tmp = file + "." + randomUUID() + ".tmp";
  const handle = await open(tmp, "wx", 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(receipt)); await handle.sync(); }
    finally { await handle.close(); }
    await rename(tmp, file);
    await syncDirectory(path.dirname(file));
  } finally { await unlink(tmp).catch(e => { if (!missing(e)) throw e; }); }
}

async function inventory(directory: string) {
  const files: MeasuredFile[] = [];
  if (!await directoryExists(directory)) return files;
  const entries = await opendir(directory);
  let examined = 0;
  for await (const entry of entries) {
    if (++examined > 32_768) throw new ProviderError("storage_budget_exceeded", "The cache directory exceeds its inspection limit.", 409);
    if (!entry.isFile() || !filePattern.test(entry.name)) continue;
    const file = await stamp(path.join(directory, entry.name));
    if (file) files.push(file);
  }
  return files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

// A digest expires before a completed receipt can be collected. Old requests can therefore
// never become fresh mutations after bounded replay retention.
const hour = 3_600_000;
async function admitReceipt(journal: string) {
  let count = 0;
  const now = Date.now();
  const entries = await opendir(journal);
  for await (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || !uuidPattern.test(entry.name.slice(0, -5))) continue;
    if (++count > 1024) throw new ProviderError("storage_budget_exceeded", "The cleanup receipt limit was reached.", 429);
    const file = path.join(journal, entry.name);
    const info = await lstat(file);
    if (!info.isFile() || info.size > 4096 || now - info.mtimeMs <= 7 * 24 * hour) continue;
    const previous = JSON.parse(await readFile(file, "utf8")) as Receipt;
    if (previous.outcome && Array.isArray(previous.files) && previous.files.length === 0) {
      await unlink(file);
      count--;
    }
  }
  if (count >= 1024) throw new ProviderError("storage_budget_exceeded", "The cleanup receipt limit was reached.", 429);
}

const triggers = ["age", "size", "pressure"] as const;
const fileWitness = ({ name, bytes, identity }: FileStamp): FileStamp => ({ name, bytes, identity });

function policyObservation(input: CleanupInput): StoragePolicyObservation {
  if (!isStorageMaintenancePolicy(input.policy, triggers) || typeof input.observedAt !== "string"
    || !Number.isFinite(Date.parse(input.observedAt)) || input.availableBytes !== null
    && (!Number.isSafeInteger(input.availableBytes) || input.availableBytes! < 0))
    throw new ProviderError("storage_policy_invalid", "Use the exact reviewed maintenance policy.", 400);
  return { policy: input.policy, observedAt: input.observedAt, availableBytes: input.availableBytes ?? null };
}

async function policySelection(directory: string, observation: StoragePolicyObservation) {
  const entries = await inventory(directory);
  let availableBytes = observation.availableBytes;
  if (availableBytes !== null && observation.policy.pressureLowBytes != null) {
    // Core observes the admitted managed volume. Verify it still needs relief locally.
    try {
      const fs = await statfs(directory, { bigint: true });
      availableBytes = Math.max(availableBytes, Number(fs.bavail * fs.bsize));
    } catch (error) {
      if (!missing(error)) availableBytes = null;
    }
  }
  const selection = selectStoragePolicyCandidates(entries.map(file => ({ ...file, id: file.name })),
    { ...observation, availableBytes });
  return { selection, files: selection.eligible.map(fileWitness) };
}

export async function cleanDocuments(cache: DocumentCache, dataRoot: string, action: "preview" | "apply" | "policy-preview" | "policy-apply",
  input: CleanupInput, actor: Actor, authorize: () => Promise<unknown>) {
  if (input.groupId !== groupId || !input.installationId || !["cache", "recoverable"].includes(input.mode))
    throw new ProviderError("storage_group_invalid", "Choose the parsed documents cache.", 400);
  const observation = action.startsWith("policy-") ? policyObservation(input) : null;
  if (observation && input.mode !== "cache") throw new ProviderError("storage_group_invalid", "Choose the disposable cache mode.", 400);
  const binding = [actor.userId, actor.principalId, input.installationId, groupId, input.mode,
    ...(observation ? ["policy", observation] : [])];
  const candidates = async () => observation ? (await policySelection(cache.directory, observation)).files
    : (await inventory(cache.directory)).slice(0, limit).map(fileWitness);
  return cache.withStorageLock(async () => {
    await authorize();
    const epoch = Math.floor(Date.now() / hour);
    if (action === "preview") {
      const files = await candidates();
      return { groupId, eligibleFiles: files.length, eligibleBytes: files.reduce((sum, f) => sum + f.bytes, 0),
        planDigest: hash([binding, epoch, files]) };
    }
    if (action === "policy-preview") {
      const { selection, files } = await policySelection(cache.directory, observation!);
      const result: StoragePolicyPreview = { groupId, state: files.length ? "eligible" : "no_candidates",
        eligibleFiles: files.length, eligibleBytes: selection.eligibleBytes, protectedFiles: selection.protectedFiles,
        busyFiles: selection.busyFiles, wantedFiles: selection.wantedFiles };
      if (files.length) result.planDigest = hash([binding, epoch, files]);
      else if (selection.pressureUnavailable && observation!.policy.minAgeHours == null && observation!.policy.highBytes == null) {
        result.state = "blocked";
        result.reason = "storage_pressure_unavailable";
      }
      return result;
    }
    if (typeof input.requestId !== "string" || !uuidPattern.test(input.requestId) || !input.planDigest || !/^[a-f0-9]{64}$/.test(input.planDigest))
      throw new ProviderError("storage_request_invalid", "Use a request UUID and the reviewed digest.", 400);

    const journal = path.join(dataRoot, "storage-cleanup");
    if (!await directoryExists(journal)) await mkdir(journal, { recursive: true, mode: 0o700 });
    const requestId = input.requestId.toLowerCase();
    const receiptPath = path.join(journal, requestId + ".json");
    const stage = path.join(cache.directory, ".cleanup-" + requestId);
    const fingerprint = hash([binding, input.planDigest]);
    let receipt: Receipt;
    try {
      const metadata = await lstat(receiptPath);
      if (!metadata.isFile() || metadata.size > 3 * 1024 * 1024) throw conflict("Invalid cleanup receipt.");
      receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Receipt;
      if (receipt.fingerprint !== fingerprint || !Array.isArray(receipt.files) || receipt.files.length > limit ||
          receipt.files.some(f => !f || !filePattern.test(f.name) || !Number.isSafeInteger(f.bytes) || f.bytes < 0 || typeof f.identity !== "string"))
        throw conflict("This request already belongs to another cleanup.");
    } catch (e) {
      if (!missing(e)) throw e;
      const files = await candidates();
      if (![epoch, epoch - 1].some(slot => hash([binding, slot, files]) === input.planDigest))
        throw new ProviderError(observation ? "storage_plan_stale" : "storage_preview_changed",
          "The review expired or cache contents changed. Review them again.", 409);
      await authorize();
      await admitReceipt(journal);
      receipt = { fingerprint, files };
      await save(receiptPath, receipt);
    }
    // Quarantine captures the reviewed inode across interruption. A retry never unlinks a
    // replacement at the public cache path, even when it has the same content-addressed name.
    if (!receipt.outcome) {
      let removedFiles = 0, removedBytes = 0;
      if (receipt.files.length && await directoryExists(cache.directory)) {
        const permitted = observation ? new Set((await candidates()).map(file => file.identity)) : null;
        await authorize();
        cache.invalidateDiskIndex();
        if (!await directoryExists(stage)) await mkdir(stage, { mode: 0o700 });
        for (const file of receipt.files) {
          const pending = path.join(stage, file.name);
          let moved = await stamp(pending);
          if (!moved) {
            const source = path.join(cache.directory, file.name);
            if (permitted && !permitted.has(file.identity) || (await stamp(source))?.identity !== file.identity) continue;
            try { await rename(source, pending); } catch (e) { if (missing(e)) continue; throw e; }
            moved = await stamp(pending);
          }
          if (moved?.identity !== file.identity) throw conflict("A reviewed cache file changed.");
          removedFiles++; removedBytes += file.bytes;
        }
        await syncDirectory(stage);
        await syncDirectory(cache.directory);
      }
      receipt.outcome = { groupId, requestId, removedFiles, removedBytes, skippedFiles: receipt.files.length - removedFiles };
      await save(receiptPath, receipt);
    }
    if (await directoryExists(cache.directory) && await directoryExists(stage)) {
      for (const file of receipt.files) {
        const pending = path.join(stage, file.name);
        if ((await stamp(pending))?.identity === file.identity) await unlink(pending);
      }
      await rmdir(stage);
      await syncDirectory(cache.directory);
    }
    cache.clearValidated();
    if (receipt.files.length) await save(receiptPath, { ...receipt, files: [] });
    return receipt.outcome;
  });
}
