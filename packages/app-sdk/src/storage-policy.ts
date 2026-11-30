import type { StorageCleanupApplyRequest, StorageCleanupPreviewRequest } from "./providers.js";

export type StorageMaintenanceTrigger = "age" | "size" | "pressure" | "generations";
export type StorageMaintenancePolicy = {
  intervalMinutes: number;
  maxFiles: number;
  maxBytes: number;
  minAgeHours?: number | null;
  highBytes?: number | null;
  lowBytes?: number | null;
  pressureLowBytes?: number | null;
  pressureHighBytes?: number | null;
  keepGenerations?: number | null;
};
export type StoragePolicyObservation = { policy: StorageMaintenancePolicy; observedAt: string; availableBytes: number | null };
export type StoragePolicyPreviewRequest = Omit<StorageCleanupPreviewRequest, "mode"> & { mode: "cache" } & StoragePolicyObservation;
export type StoragePolicyApplyRequest = Omit<StorageCleanupApplyRequest, "mode"> & { mode: "cache" } & StoragePolicyObservation;
export type StoragePolicyPreview = {
  groupId: string;
  state: "eligible" | "no_candidates" | "blocked" | "protected";
  planDigest?: string;
  eligibleFiles: number | null;
  eligibleBytes: number | null;
  reason?: string;
  protectedFiles?: number;
  busyFiles?: number;
  wantedFiles?: number;
};

/** The owner supplies candidates from its complete bounded inventory, using a monotonic
 * generation number if offered. Account for pinned, wanted and open entries in total size. */
export type StoragePolicyCandidate = {
  id: string;
  bytes: number;
  lastUsedAt: number;
  generation?: number;
  availability?: "available" | "protected" | "busy" | "wanted";
};

const between = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const threshold = 1_125_899_906_842_624;
const watermarks = (low: unknown, high: unknown) =>
  (low == null && high == null) || between(low, 0, threshold) && between(high, 1, threshold) && low < high;

export function isStorageMaintenancePolicy(value: unknown, triggers: readonly StorageMaintenanceTrigger[]): value is StorageMaintenancePolicy {
  if (!value || typeof value !== "object") return false;
  const policy = value as StorageMaintenancePolicy;
  if (!between(policy.intervalMinutes, 60, 10080) || !between(policy.maxFiles, 1, 4096) || !between(policy.maxBytes, 1, 8_589_934_592)
    || !watermarks(policy.lowBytes, policy.highBytes) || !watermarks(policy.pressureLowBytes, policy.pressureHighBytes)) return false;
  if (policy.minAgeHours != null && (!between(policy.minAgeHours, 1, 8760) || !triggers.includes("age"))) return false;
  if (policy.keepGenerations != null && (!between(policy.keepGenerations, 1, 512) || !triggers.includes("generations"))) return false;
  if (policy.highBytes != null && !triggers.includes("size") || policy.pressureLowBytes != null && !triggers.includes("pressure")) return false;
  return policy.minAgeHours != null || policy.highBytes != null || policy.pressureLowBytes != null || policy.keepGenerations != null;
}

/** Compute an owner-side review from exact observations before deciding whether to mutate.
 * Re-run under the reader/writer lease and preserve the candidate identities in the receipt. */
export function selectStoragePolicyCandidates<T extends StoragePolicyCandidate>(candidates: readonly T[], observation: StoragePolicyObservation) {
  const policy = observation.policy;
  const now = Date.parse(observation.observedAt);
  let pressure = observation.availableBytes;
  let total = candidates.reduce((bytes, entry) => bytes + entry.bytes, 0);
  if (!Number.isFinite(now) || !Number.isSafeInteger(total)
    || candidates.some(entry => !between(entry.bytes, 0, Number.MAX_SAFE_INTEGER) || !Number.isFinite(entry.lastUsedAt)))
    throw new RangeError("Invalid storage inventory.");
  if (pressure != null && !between(pressure, 0, Number.MAX_SAFE_INTEGER)) pressure = null;
  const belowPressure = pressure != null && policy.pressureLowBytes != null && pressure < policy.pressureLowBytes;
  const aboveSize = policy.highBytes != null && total > policy.highBytes;
  const expireBefore = policy.minAgeHours == null ? null : now - policy.minAgeHours * 3_600_000;
  const generations = new Set(candidates.map(entry => entry.generation).filter((value): value is number => between(value, 0, Number.MAX_SAFE_INTEGER)));
  const keep = new Set([...generations].sort((a, b) => b - a).slice(0, policy.keepGenerations ?? 0));
  const summary = { eligible: [] as T[], eligibleBytes: 0, protectedFiles: 0, busyFiles: 0, wantedFiles: 0,
    pressureUnavailable: policy.pressureLowBytes != null && pressure === null };
  const ordered = [...candidates].sort((a, b) => a.lastUsedAt - b.lastUsedAt || (a.id < b.id ? -1 : Number(a.id > b.id)));
  for (const entry of ordered) {
    if (entry.availability === "busy") { summary.busyFiles++; continue; }
    if (entry.availability === "wanted") { summary.wantedFiles++; continue; }
    const hasGeneration = entry.generation != null && generations.has(entry.generation);
    if (entry.availability === "protected" || policy.keepGenerations != null && (!hasGeneration || keep.has(entry.generation!))) {
      summary.protectedFiles++;
      continue;
    }
    if (summary.eligible.length >= policy.maxFiles || entry.bytes > policy.maxBytes - summary.eligibleBytes) continue;
    const age = expireBefore !== null && entry.lastUsedAt <= expireBefore;
    const generation = policy.keepGenerations != null && hasGeneration;
    const size = aboveSize && total > policy.lowBytes!;
    const disk = belowPressure && pressure! < policy.pressureHighBytes!;
    if (!age && !generation && !(entry.bytes > 0 && (size || disk))) continue;
    summary.eligible.push(entry);
    summary.eligibleBytes += entry.bytes;
    total -= entry.bytes;
    if (pressure !== null) pressure += entry.bytes;
  }
  return summary;
}
