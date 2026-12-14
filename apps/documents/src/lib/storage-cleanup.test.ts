import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { blobSha, DocumentCache } from "./cache";
import { cleanDocuments } from "./storage-cleanup";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const actor = { userId: "admin", principalId: "console" };
const allow = async () => undefined;
const input = { groupId: "parsed-documents", mode: "cache", installationId: "install" };
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "documents-cleanup-")); roots.push(root);
  const cache = new DocumentCache(path.join(root, "cache"));
  const data = path.join(root, "data"); await mkdir(data);
  const name = blobSha("# Title") + ".json";
  await cache.write(name.slice(0, -5), "docs/root.md", "# Title");
  return { cache, data, name };
}

it("reclaims reviewed entries, retains unrelated files and replays without deleting a new generation", async () => {
  const { cache, data, name } = await setup();
  await writeFile(path.join(cache.directory, "unknown-file"), "retained");
  const plan = await cleanDocuments(cache, data, "preview", input, actor, allow);
  if (!("planDigest" in plan)) throw new Error("Expected a preview.");
  expect(plan.eligibleFiles).toBe(1);
  const apply = { ...input, requestId: randomUUID(), planDigest: plan.planDigest };
  const receipt = await cleanDocuments(cache, data, "apply", apply, actor, allow);
  expect(receipt).toMatchObject({ removedBytes: plan.eligibleBytes, removedFiles: 1, skippedFiles: 0 });
  expect(await readdir(cache.directory)).toEqual(["unknown-file"]);
  await cache.write(name.slice(0, -5), "docs/root.md", "# Title");
  const reopened = new DocumentCache(cache.directory);
  expect(await cleanDocuments(reopened, data, "apply", apply, actor, allow)).toEqual(receipt);
  expect(await readdir(cache.directory)).toContain(name);
  await expect(cleanDocuments(cache, data, "apply", apply, { ...actor, userId: "other-admin" }, allow)).rejects.toMatchObject({ status: 409 });
});

it("serializes cleanup with a queued write and preserves the new generation", async () => {
  const { cache, data } = await setup();
  const plan = await cleanDocuments(cache, data, "preview", input, actor, allow);
  if (!("planDigest" in plan)) throw new Error("Expected a preview.");
  const apply = { ...input, requestId: randomUUID(), planDigest: plan.planDigest };
  const [receipt] = await Promise.all([
    cleanDocuments(cache, data, "apply", apply, actor, allow),
    cache.write(blobSha("fresh"), "docs/root.md", "fresh"),
  ]);
  expect(receipt).toMatchObject({ removedFiles: 1 });
  expect(await readdir(cache.directory)).toEqual([blobSha("fresh") + ".json"]);
});

it("rejects a stale preview and rechecks authority before reading or removing files", async () => {
  const { cache, data, name } = await setup();
  const plan = await cleanDocuments(cache, data, "preview", input, actor, allow);
  if (!("planDigest" in plan)) throw new Error("Expected a preview.");
  const apply = { ...input, requestId: randomUUID(), planDigest: plan.planDigest };
  await expect(cleanDocuments(cache, data, "apply", apply, actor, async () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
  await cache.write(blobSha("fresh"), "docs/root.md", "fresh");
  await expect(cleanDocuments(cache, data, "apply", apply, actor, allow)).rejects.toMatchObject({ status: 409 });
  expect(await readFile(path.join(cache.directory, name), "utf8")).toContain("# Title");
});

it("applies the scheduled age budget, preserves later reads and replays the eligible subset", async () => {
  const { cache, data, name } = await setup();
  const fresh = blobSha("# Recent");
  await cache.write(fresh, "docs/current.md", "# Recent");
  const old = new Date(Date.now() - 72 * 3_600_000);
  await utimes(path.join(cache.directory, name), old, old);
  const scheduled = { ...input, policy: { intervalMinutes: 60, maxFiles: 1, maxBytes: 2048, minAgeHours: 24 },
    observedAt: new Date().toISOString(), availableBytes: null };
  const preview = await cleanDocuments(cache, data, "policy-preview", scheduled, actor, allow);
  expect(preview).toMatchObject({ state: "eligible", eligibleFiles: 1 });
  if (!("planDigest" in preview) || !preview.planDigest) throw new Error("Expected a preview digest.");
  const apply = { ...scheduled, planDigest: preview.planDigest, requestId: randomUUID() };

  expect(await cache.read(name.slice(0, -5), "docs/root.md")).not.toBeNull();
  await expect(cleanDocuments(cache, data, "policy-apply", apply, actor, allow))
    .rejects.toMatchObject({ code: "storage_plan_stale" });
  await utimes(path.join(cache.directory, name), old, old);
  const reviewedAgain = await cleanDocuments(cache, data, "policy-preview", scheduled, actor, allow);
  if (!("planDigest" in reviewedAgain) || !reviewedAgain.planDigest) throw new Error("Expected a preview digest.");
  const request = { ...apply, planDigest: reviewedAgain.planDigest };
  const receipt = await cleanDocuments(cache, data, "policy-apply", request, actor, allow);
  expect(receipt).toMatchObject({ removedFiles: 1, removedBytes: preview.eligibleBytes, skippedFiles: 0 });
  expect(await readdir(cache.directory)).toEqual([fresh + ".json"]);
  await cache.write(name.slice(0, -5), "docs/root.md", "# Title");
  expect(await cleanDocuments(new DocumentCache(cache.directory), data, "policy-apply", request, actor, allow)).toEqual(receipt);
  expect(await readdir(cache.directory)).toContain(name);
});
