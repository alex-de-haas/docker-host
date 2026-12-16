import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AttachmentStore, attachmentStagingIdleMs } from "./attachments.js";
import { ProviderStorageCleanup } from "./storage-cleanup.js";
import type { StorageNativeGate } from "./storage-native-gate.js";
import { bytesHash } from "./store.js";

const provider = { appId: "fixture.provider", installationId: "provider-install", key: "default" };
const owner = { userId: "user", principalId: "principal", callerAppId: "fixture.harness", callerInstallation: "harness-install" };
const admin = { version: 2 as const, kind: "storage-maintenance" as const, key: "default", operation: "apply", principalId: "admin",
  userId: "fixture", hostRole: "host.admin", callerAppId: null, callerInstallation: null,
  resourceIds: ["attachment-upload-staging", "cache", "c".repeat(64)] };
const scope = { groupId: "attachment-upload-staging", installationId: provider.installationId, mode: "cache" as const };
const first = Buffer.alloc(512 * 1024, 4), last = Buffer.from([5]), content = Buffer.concat([first, last]);
const metadata = { digest: bytesHash(content), sizeBytes: content.length, mediaType: "application/octet-stream", count: 2 };
const head = { ...metadata, data: first.toString("base64") }, tail = { ...metadata, data: last.toString("base64") };
const authorize = async () => {};
const roots: string[] = [];
const allowed: StorageNativeGate = async action => ({ acquired: true, value: await action() });
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hosty-attachment-cache-")));
  roots.push(root);
  const data = path.join(root, "data"), assets = path.join(data, "attachments"), cache = path.join(root, "cache");
  await mkdir(data); await mkdir(cache);
  let now = 1_000_000_000;
  const uploads = new AttachmentStore(assets, provider, cache, () => now);
  const maintenance = new ProviderStorageCleanup(data, { [scope.groupId]: uploads.cleanup(allowed) }, () => now);
  const preview = async () => await maintenance.execute(scope, {}, admin, authorize) as { planDigest: string; eligibleFiles: number; eligibleBytes: number };
  const apply = (planDigest: string, requestId = randomUUID(), authorizer = authorize) =>
    maintenance.execute(scope, { planDigest, requestId }, admin, authorizer);
  const id = randomUUID(), directory = path.join(assets, id), staging = path.join(cache, scope.groupId, id);
  return { assets, cache, uploads, id, directory, staging, preview, apply, expire: () => { now += attachmentStagingIdleMs + 1; } };
}

it("expires only inactive cache chunks, durably replays cleanup, and refills the exact upload after expiry", async () => {
  const f = await fixture(), chunk = path.join(f.staging, "0.chunk");
  expect(await f.uploads.chunk(f.id, 0, head, owner)).toEqual({ attachment: null, received: [0] });
  expect(await readFile(chunk)).toEqual(first);
  expect((await f.preview()).eligibleFiles).toBe(0);
  f.expire();
  const plan = await f.preview(), request = randomUUID();
  expect(plan).toMatchObject({ eligibleFiles: 1, eligibleBytes: first.length });
  const removed = await f.apply(plan.planDigest, request);
  expect(removed).toMatchObject({ removedFiles: 1, removedBytes: first.length, skippedFiles: 0 });
  await expect(readFile(chunk)).rejects.toHaveProperty("code", "ENOENT");
  expect(await readFile(path.join(f.directory, "record.json"), "utf8")).toContain(metadata.digest);
  await expect(f.uploads.chunk(f.id, 0, { ...head, data: Buffer.alloc(first.length, 1).toString("base64") }, owner))
    .rejects.toMatchObject({ code: "request_conflict" });
  expect(await f.uploads.chunk(f.id, 1, tail, owner)).toEqual({ attachment: null, received: [1] });
  expect(await f.apply(plan.planDigest, request)).toEqual(removed);
  expect(await readFile(path.join(f.staging, "1.chunk"))).toEqual(last);
  const complete = await f.uploads.chunk(f.id, 0, head, owner);
  expect(await readFile(await f.uploads.resolve(complete.attachment!, owner))).toEqual(content);
  expect(await f.uploads.chunk(f.id, 0, head, owner)).toEqual(complete);
  await expect(readFile(chunk)).rejects.toHaveProperty("code", "ENOENT");
});

it("invalidates review when an identical active chunk renews its expiry and does not touch legacy or unrelated transfers", async () => {
  const f = await fixture(), legacy = new AttachmentStore(f.assets, provider), legacyId = randomUUID();
  await legacy.chunk(legacyId, 0, head, owner);
  await f.uploads.chunk(f.id, 0, head, owner);
  const foreign = path.join(f.cache, scope.groupId, randomUUID());
  await mkdir(foreign);
  await writeFile(path.join(foreign, "0.chunk"), first);
  f.expire();
  const plan = await f.preview();
  expect(plan).toMatchObject({ eligibleFiles: 1, eligibleBytes: first.length });
  await f.uploads.chunk(f.id, 0, head, owner);
  // An unmodified cache file now has a newer durable owner receipt.
  expect(await f.apply(plan.planDigest)).toMatchObject({ removedFiles: 0, skippedFiles: 1 });
  for (const file of [path.join(f.staging, "0.chunk"), path.join(foreign, "0.chunk"), path.join(f.assets, legacyId, "0.chunk")])
    expect(await readFile(file)).toEqual(first);
});

it("finishes a detached upload cleanup without touching a refilled path after interruption", async () => {
  const f = await fixture();
  await f.uploads.chunk(f.id, 0, head, owner);
  f.expire();
  const plan = await f.preview(), request = randomUUID();
  let authorizations = 0;
  await expect(f.apply(plan.planDigest, request, async () => {
    if (++authorizations === 3) throw new Error("interrupted after detachment");
  })).rejects.toThrow("interrupted after detachment");
  await expect(readFile(path.join(f.staging, "0.chunk"))).rejects.toHaveProperty("code", "ENOENT");
  await f.uploads.chunk(f.id, 0, head, owner);
  expect(await f.apply(plan.planDigest, request)).toMatchObject({ removedFiles: 1 });
  expect(await readFile(path.join(f.staging, "0.chunk"))).toEqual(first);
  const completed = await f.uploads.chunk(f.id, 1, tail, owner);
  expect(await readFile(await f.uploads.resolve(completed.attachment!, owner))).toEqual(content);
});

it("preserves unrecognized interrupted staging and accepts a byte-proven temporary copy", async () => {
  const f = await fixture();
  await f.uploads.chunk(f.id, 0, head, owner);
  const temporary = path.join(f.staging, `0.chunk.${randomUUID()}.tmp`);
  await writeFile(temporary, first.subarray(0, 10));
  f.expire();
  expect((await f.preview()).eligibleFiles).toBe(0);
  expect(await readFile(temporary)).toEqual(first.subarray(0, 10));
  await writeFile(temporary, first);
  const review = await f.preview();
  expect(review).toMatchObject({ eligibleFiles: 2, eligibleBytes: first.length * 2 });
  expect(await f.apply(review.planDigest)).toMatchObject({ removedFiles: 2 });
});

it("collects historical duplicate bytes only when both retained content and the duplicate verify", async () => {
  const f = await fixture(), legacy = new AttachmentStore(f.assets, provider), valid = randomUUID(), damaged = randomUUID(), independent = randomUUID();
  const once = { digest: bytesHash(last), sizeBytes: 1, mediaType: "application/octet-stream", count: 1, data: last.toString("base64") };
  for (const id of [valid, damaged, independent]) {
    await legacy.chunk(id, 0, once, owner);
    await writeFile(path.join(f.assets, id, "0.chunk"), id === independent ? Buffer.from([7]) : last);
  }
  await writeFile(path.join(f.assets, damaged, "content"), Buffer.from([9]));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stop = f.uploads.startLegacyCollection(allowed);
  try {
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(async () => expect(await readFile(path.join(f.assets, valid, "0.chunk")).catch(() => null)).toBeNull());
    expect(await readFile(path.join(f.assets, valid, "content"))).toEqual(last);
    expect(await readFile(path.join(f.assets, damaged, "0.chunk"))).toEqual(last);
    expect(await readFile(path.join(f.assets, independent, "0.chunk"))).toEqual(Buffer.from([7]));
  } finally { stop(); }
});
