import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ProviderError, type MediatedProviderInvocation } from "@hosty-sdk/app/providers";
import { ProviderStorageCleanup, providerStorageCleanupRoutes, type StorageCleanupCandidate, type StorageCleanupGroup } from "./storage-cleanup.js";
import { json } from "./server.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const scope = { groupId: "native-context", installationId: "install-a", mode: "optional" } as const;
const actor: MediatedProviderInvocation = { version: 2, kind: "storage-maintenance", key: "default", operation: "preview",
  callerAppId: null, callerInstallation: null, principalId: "direct:alice", userId: "alice", hostRole: "host.admin", resourceIds: [scope.groupId, scope.mode, "a".repeat(64)] };
const item = { id: "session-a", proof: "exact-owner", identity: "b".repeat(64), files: 3, bytes: 48 };
const setup = async () => { const root = await mkdtemp(path.join(os.tmpdir(), "hosty-provider-cleanup-")); roots.push(root); return root; };
const plan = (result: unknown) => (result as { planDigest: string }).planDigest;

it("rechecks empty groups without filling the journal or extending a plan's lifetime", async () => {
  const root = await setup();
  let now = 1;
  let items: StorageCleanupCandidate[] = [];
  const owner = new ProviderStorageCleanup(root, {
    [scope.groupId]: { modes: ["optional"], inventory: async () => items, remove: async () => {} },
  }, () => now);
  const preview = () => owner.execute(scope, {}, actor, async () => {});
  const empty = plan(await preview());
  expect(plan(await preview())).toBe(empty);
  now += 16 * 60_000;
  expect(plan(await preview())).not.toBe(empty);
  items = [item];
  expect(await preview()).toMatchObject({ eligibleFiles: item.files, eligibleBytes: item.bytes });
});

it("resumes the approved bytes across a crash and replays the completed result", async () => {
  const root = await setup();
  let crashed = false;
  const group: StorageCleanupGroup = { modes: ["optional"], inventory: vi.fn(async () => [item]), remove: vi.fn(async (selected, action) => {
    expect(selected).toEqual(item);
    await action.authorize();
    if (!crashed) { action.begin(); action.commit({ checkpoint: "exact" }); crashed = true; throw new Error("interrupted"); }
    expect(action.started).toBe(true);
    expect(action.committed).toBe(true);
    expect(action.proof).toEqual({ checkpoint: "exact" });
  }) };
  const authorize = vi.fn(async () => {});
  let owner = new ProviderStorageCleanup(root, { [scope.groupId]: group });
  expect(await owner.execute(scope, {}, actor, authorize)).toMatchObject({ eligibleFiles: 3, eligibleBytes: 48 });
  const request = { requestId: randomUUID(), planDigest: plan(await owner.execute(scope, {}, actor, authorize)) };
  await expect(owner.execute(scope, request, actor, authorize)).rejects.toThrow("interrupted");
  owner = new ProviderStorageCleanup(root, { [scope.groupId]: group });
  const result = await owner.execute(scope, request, actor, authorize);
  expect(result).toEqual({ groupId: scope.groupId, requestId: request.requestId, removedFiles: 3, removedBytes: 48, skippedFiles: 0 });
  await expect(owner.execute(scope, request, actor, authorize)).resolves.toEqual(result);
  await expect(owner.execute(scope, { ...request, requestId: randomUUID() }, actor, authorize)).rejects.toMatchObject({ code: "storage_preview_changed" });
  await expect(owner.execute(scope, request, { ...actor, userId: "bob" }, authorize)).rejects.toMatchObject({ code: "storage_preview_changed" });
  expect(group.remove).toHaveBeenCalledTimes(2);
});

it("does not add newly idle candidates or retry a skipped item after the reviewed apply", async () => {
  const root = await setup();
  let inventory = [item];
  const remove = vi.fn<StorageCleanupGroup["remove"]>(async () => {});
  const owner = new ProviderStorageCleanup(root, { [scope.groupId]: { modes: ["optional"], inventory: async () => inventory, remove } });
  const authorize = async () => {};
  const preview = await owner.execute(scope, {}, actor, authorize);
  inventory = [{ ...item, id: "newly-idle" }];
  const request = { requestId: randomUUID(), planDigest: plan(preview) };
  const result = await owner.execute(scope, request, actor, authorize);
  expect(result).toMatchObject({ removedFiles: 0, removedBytes: 0, skippedFiles: 3 });
  await expect(owner.execute(scope, request, actor, authorize)).resolves.toEqual(result);
  expect(remove).toHaveBeenCalledOnce();
  expect(remove.mock.calls[0]?.[0]).toEqual(item);
  await expect(owner.execute({ ...scope, mode: "recoverable" }, {}, actor, authorize)).rejects.toMatchObject({ code: "storage_group_protected" });
});

it("requires exact operation-bound admin authority and serializes overlapping reviews", async () => {
  const root = await setup();
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const inventory = vi.fn(async () => { await waiting; return [item]; });
  const owner = new ProviderStorageCleanup(root, { [scope.groupId]: { modes: ["optional"], inventory, remove: async () => {} } });
  const client = { validateMediated: vi.fn(async (_token, _kind, request) => ({ ...actor, operation: request.operation })) };
  const route = providerStorageCleanupRoutes(owner, client, scope.installationId);
  const server = createServer((request, response) => { void route(request, response, new URL(request.url!, "http://localhost")).catch(error => {
    json(response, error instanceof ProviderError ? error.status : 500, { code: error.code });
  }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server unavailable");
  const url = `http://127.0.0.1:${address.port}/api/storage/v1/preview`;
  const body = JSON.stringify(scope);
  const post = (token: string, command = body) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: command });
  try {
    expect((await post("hosty_provider.1.legacy")).status).toBe(401);
    const token = "hosty_provider.2.exact";
    expect((await post(token, JSON.stringify({ ...scope, installationId: "wrong" }))).status).toBe(409);
    client.validateMediated.mockResolvedValueOnce({ ...actor, hostRole: "host.user" });
    expect((await post(token)).status).toBe(403);
    expect(inventory).not.toHaveBeenCalled();
    const first = post(token);
    await vi.waitFor(() => expect(inventory).toHaveBeenCalledOnce());
    expect((await post(token)).status).toBe(429);
    release();
    expect((await first).status).toBe(200);
    expect(client.validateMediated).toHaveBeenCalledWith(token, "storage-maintenance", { operation: "preview", method: "POST", path: "/preview", body });
  } finally { release(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it("reports only the detached subset after restart and rejects forged removal totals", async () => {
  const root = await setup();
  let phase = 0;
  const group: StorageCleanupGroup = { modes: ["optional"], inventory: async () => [item], remove: async (_, action) => {
    if (phase === 0) {
      action.commit({ staged: "wrong" }, { bytes: item.bytes + 1, files: item.files });
    } else if (phase === 1) {
      action.begin();
      action.commit({ staged: "marker" }, { bytes: 4, files: 1 });
      throw new Error("interrupted after partial detachment");
    } else {
      expect(action.committed).toBe(true);
      expect(action.proof).toEqual({ staged: "marker" });
    }
  } };
  const authorize = async () => {};
  let owner = new ProviderStorageCleanup(root, { [scope.groupId]: group });
  const request = { requestId: randomUUID(), planDigest: plan(await owner.execute(scope, {}, actor, authorize)) };
  await expect(owner.execute(scope, request, actor, authorize)).rejects.toHaveProperty("code", "storage_unavailable");
  phase = 1;
  await expect(owner.execute(scope, request, actor, authorize)).rejects.toThrow("interrupted after partial detachment");
  phase = 2;
  owner = new ProviderStorageCleanup(root, { [scope.groupId]: group });
  const result = await owner.execute(scope, request, actor, authorize);
  expect(result).toMatchObject({ removedFiles: 1, removedBytes: 4, skippedFiles: 2 });
  await expect(owner.execute(scope, request, actor, authorize)).resolves.toEqual(result);
});
