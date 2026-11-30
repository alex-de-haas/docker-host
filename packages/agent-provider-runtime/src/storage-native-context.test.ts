import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProviderStore, type VerifiedOperation } from "./store.js";
import { ProviderStorageCleanup } from "./storage-cleanup.js";
import { nativeContextCleanup } from "./storage-native-context.js";
import { eraseNativeFiles } from "./internal/connections/native-context.js";
import type { MediatedProviderInvocation } from "@hosty-sdk/app/providers";

const provider = { appId: "fixture.provider", installationId: "storage-install", key: "default" };
const caller: VerifiedOperation = { provider, operation: "runs.start", userId: "person", principalId: "test-user", admissionRef: "admitted", callerAppId: "fixture.harness", callerInstallation: "consumer" };
const scope = { groupId: "native-context", installationId: provider.installationId, mode: "optional" } as const;
const actor: MediatedProviderInvocation = { userId: "admin", principalId: "direct:admin", version: 2, kind: "storage-maintenance", key: "default", operation: "apply", hostRole: "host.admin",
  callerAppId: null, callerInstallation: null, resourceIds: [scope.groupId, scope.mode, "a".repeat(64)] };

it("preserves execution records, settings, and unacknowledged delivery when removing reviewed native context", async () => {
  const data = await realpath(await mkdtemp(path.join(os.tmpdir(), "hosty-native-erase-")));
  const store = new ProviderStore(path.join(data, "agent-sessions"), provider);
  try {
    await store.initialize();
    const configuration = { connection: { id: "account", revision: "1" } };
    const binding = { connectionId: "account", connectionRevision: 1, harnessKind: "fixture", connectionIdentity: "local" };
    async function session() {
      const id = randomUUID();
      await store.create(id, caller, "create", { configuration }, { configuration, binding, digest: "a".repeat(64), resolvedSkills: [] });
      const record = await store.load(id);
      record.nativeId = randomUUID();
      record.session.nativeState = "available";
      await store.save(record);
      await mkdir(path.join(data, id));
      await writeFile(path.join(data, id, "native.json"), "owned native content");
      await writeFile(path.join(data, id, "settings.json"), "account settings");
      return record;
    }
    const reviewed = await session(), inFlight = await session();
    const run = store.makeRun(inFlight, randomUUID(), caller, "pending");
    inFlight.runs[run.snapshot.ref.id] = run;
    store.lifecycle(run);
    await store.save(inFlight);
    const group = nativeContextCleanup(data, store, async action => ({ acquired: true, value: await action() }),
      (target, mode, expected, checkpoint, resume) => eraseNativeFiles(data, [path.join(data, target.sessionId, "native.json")], mode, expected, checkpoint, resume), true);
    const owner = new ProviderStorageCleanup(data, { [scope.groupId]: group }), authorize = async () => {};
    const preview = await owner.execute(scope, {}, actor, authorize);
    expect(preview).toMatchObject({ eligibleFiles: 1, eligibleBytes: 20 });
    const input = { requestId: randomUUID(), planDigest: (preview as { planDigest: string }).planDigest };
    expect(await owner.execute(scope, input, actor, authorize)).toMatchObject({ removedFiles: 1, removedBytes: 20, skippedFiles: 0 });
    const tombstone = await store.load(reviewed.id);
    expect(tombstone.session.nativeState).toBe("missing");
    expect(tombstone.nativeId).toBe(reviewed.nativeId);
    expect(tombstone.configurations).toEqual(reviewed.configurations);
    await expect(lstat(path.join(data, reviewed.id, "native.json"))).rejects.toHaveProperty("code", "ENOENT");
    expect(await readFile(path.join(data, reviewed.id, "settings.json"), "utf8")).toBe("account settings");
    expect(await readFile(path.join(data, inFlight.id, "native.json"), "utf8")).toBe("owned native content");
    expect((await store.load(inFlight.id)).runs[run.snapshot.ref.id]).toBeDefined();
    expect(store.history.states(caller, store.history.currentBoundary(caller), undefined, 10).sessions).toHaveLength(1);
  } finally { store.history?.close(); await rm(data, { recursive: true, force: true }); }
});
