import { expect, it } from "vitest";
import { isStorageMaintenancePolicy, selectStoragePolicyCandidates, type StoragePolicyCandidate } from "../src/providers.js";

const now = Date.parse("2026-11-30T12:00:00.000Z");
const observedAt = new Date(now).toISOString();
const limits = { intervalMinutes: 60, maxFiles: 2, maxBytes: 10 };
const entries: StoragePolicyCandidate[] = [
  { id: "pin", bytes: 5, lastUsedAt: now - 3600_000, availability: "protected", generation: 1 },
  { id: "wanted", bytes: 5, lastUsedAt: now - 3600_000, availability: "wanted", generation: 1 },
  { id: "reader", bytes: 5, lastUsedAt: now - 3600_000, availability: "busy", generation: 1 },
  { id: "old", bytes: 5, lastUsedAt: now - 1800_000, generation: 1 },
  { id: "older", bytes: 5, lastUsedAt: now - 3600_000, generation: 1 },
  { id: "recent", bytes: 5, lastUsedAt: now, generation: 2 },
];

it("bounds deletion by both limits and leaves pinned, busy and wanted entries in size accounting", () => {
  const selected = selectStoragePolicyCandidates(entries,
    { policy: { ...limits, highBytes: 27, lowBytes: 19, maxBytes: 5 }, observedAt, availableBytes: null });
  expect(selected.eligible.map(file => file.id)).toEqual(["older"]);
  expect(selected).toMatchObject({ eligibleBytes: 5, protectedFiles: 1, busyFiles: 1, wantedFiles: 1 });
});

it("honors pressure hysteresis and keeps newest generations even when age permits deletion", () => {
  const pressure = { ...limits, pressureLowBytes: 10, pressureHighBytes: 12 };
  expect(selectStoragePolicyCandidates(entries, { policy: pressure, observedAt, availableBytes: 10 }).eligible).toEqual([]);
  expect(selectStoragePolicyCandidates(entries, { policy: pressure, observedAt, availableBytes: 8 }).eligible.map(file => file.id)).toEqual(["older"]);
  expect(selectStoragePolicyCandidates(entries, { policy: pressure, observedAt, availableBytes: null }).pressureUnavailable).toBe(true);
  const policy = { ...limits, minAgeHours: 1, keepGenerations: 1, highBytes: 11, lowBytes: 0, maxFiles: 10, maxBytes: 100 };
  expect(selectStoragePolicyCandidates(entries, { policy, observedAt, availableBytes: null }).eligible.map(file => file.id)).toEqual(["older", "old"]);
});

it("validates approval bounds and declared triggers", () => {
  expect(isStorageMaintenancePolicy({ ...limits, minAgeHours: 1 }, ["age"])).toBe(true);
  expect(isStorageMaintenancePolicy({ ...limits, minAgeHours: 1 }, ["size"])).toBe(false);
  expect(isStorageMaintenancePolicy({ ...limits, highBytes: 11, lowBytes: 11 }, ["size"])).toBe(false);
  expect(isStorageMaintenancePolicy({ ...limits, intervalMinutes: 1, minAgeHours: 1 }, ["age"])).toBe(false);
});
