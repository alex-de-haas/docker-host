import { coreEnvironmentTools } from "./environment-tools.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, readFile, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { SessionStore } from "./store.js";
import { SessionManager } from "./manager.js";
import { DevelopmentClient, type DevelopmentAction } from "./development.js";
import { SettingsStore } from "../settings/store.js";
import { ProviderDirectory } from "../settings/providers.js";
import { AuditReporter } from "../audit.js";
import { AppContextError } from "./app-context.js";
import { retentionBusy } from "./retention.js";
import { McpProxy } from "../mcp/proxy.js";
import type { HarnessAdapter, HarnessEvent, HarnessStartOptions } from "../harness/adapter.js";
let dir: string, manager: SessionManager, store: SessionStore, client: DevelopmentClient;
let starts: HarnessStartOptions[], sent: string[];
const tree = { id: "a".repeat(64), path: "/owned/worktree", state: "active", apps: [{ appId: "notes" }], operations: [], leases: [] };
const adapter: HarnessAdapter = { name: "recording", capabilities: { questions: false, appMcp: true, liveReconfigure: true, autoAllow: false, denyReason: false },
  probe: async () => ({ available: true }), start: options => { starts.push(options); return { send: text => sent.push(text), stop: async () => {}, stopAndWait: async () => {}, finishSuggestions: async () => {}, interrupt: async () => {}, setMcpServers: async () => true, resolveApproval: () => false, resolveQuestion: () => false }; } };
let directory: ProviderDirectory;
const build = (proxy: McpProxy | null = null, _legacyExecution: unknown = null, harness = adapter, settings: SettingsStore | null = null) => new SessionManager(store, harness, new AuditReporter(null, null, "hosty.harness"), dir, settings, directory, null, proxy, "http://127.0.0.1:3400", null, null, client, null, undefined);
// A stopped manager still owns the old store's removal fence. Offline fixture edits
// use a fresh store, just as a new process would when reading the persisted files.
async function stopForOfflineEdit() {
  await manager.shutdown();
  store = new SessionStore(dir, path.join(dir, "cache"));
}
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "hosty-development-test-")); store = new SessionStore(dir, path.join(dir, "cache"));
  directory = new ProviderDirectory(null, null, "hosty.harness"); vi.spyOn(directory, "readApps").mockResolvedValue([{ id: "notes", displayName: "Notes", runtimeState: "stopped" }]);
  client = new DevelopmentClient("http://core.test", "hosty.harness", "service");
  vi.spyOn(client, "activity").mockResolvedValue({ workspaceId: null, revision: null, stopRequested: false, state: "unbound" });
  vi.spyOn(client, "retention").mockResolvedValue({ kind: "workspace", workflow: { state: "in-progress", revision: 0 }, resourcesFinished: true });
  vi.spyOn(client, "call").mockImplementation(async (_id, _token, action) => action === "list" ? { workspaces: [tree] } : tree);
  starts = []; sent = []; manager = build();
});
afterEach(async () => { await manager.shutdown(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });
const finish = async (id: string) => { starts.at(-1)!.onEvent({ type: "result", status: "success" }); await vi.waitFor(async () => expect((await manager.getSession(id))?.status).toBe("idle")); };
const listCanonicalEnvironments = (id: string) => client.withCoreMcp(() => ({ sessionId: id }), call => manager.invokeCoreTool(id, call.name, call.arguments),
  () => manager.workspaceAction(id, "environment-list", {}, "token", "admin"));
describe("development session coordination", () => {
  it("persists exact source bindings from both adapters so restored sessions cannot reinterpret edit paths", async () => {
    const bound = { ...tree, workspaceId: "b".repeat(64), repository: "https://github.com/example/notes" };
    vi.mocked(client.call).mockImplementation(async (_id, _token, action) => action === "list" ? { workspaces: [bound] } : bound);
    const session = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
    await manager.workspaceAction(session.id, "prepare", { appId: "notes" }, "token", "admin");
    await manager.postMessage(session.id, "edit", "token");
    starts.at(-1)!.onEvent({ type: "tool_use", toolName: "Edit", cwd: "/cache/session", input: { file_path: "/owned/worktree/src/index.ts", old_string: "a", new_string: "b" } });
    starts.at(-1)!.onEvent({ type: "tool_use", toolName: "FileChange", cwd: "/owned/worktree", input: { changes: [{ path: "src/index.ts", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b" }] } });
    await vi.waitFor(async () => expect((await store.readEvents(session.id)).filter(e => e.type === "tool_use")).toHaveLength(2));
    const edits = (await store.readEvents(session.id)).filter(e => e.type === "tool_use");
    for (const event of edits) expect(event.fileEdits).toEqual([expect.objectContaining({ path: "src/index.ts", review: { sessionId: session.id, workspaceId: bound.workspaceId, worktreeId: bound.id, repository: bound.repository, path: "src/index.ts" } })]);
    await finish(session.id); await manager.shutdown(); manager = build();
    expect((await store.readEvents(session.id)).filter(e => e.type === "tool_use")).toEqual(edits);
  });
  it("retains all named source worktrees and the preparation response", async () => {
    const workspaceId = "b".repeat(64);
    const primary = { ...tree, workspaceId };
    const secondary = { ...tree, id: "c".repeat(64), path: "/owned/dependency", workspaceId, apps: [] };
    const response = { ...primary, preparation: { complete: true, worktrees: [primary, secondary], failures: [], leases: [] } };
    vi.mocked(client.call).mockResolvedValue(response);
    const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
    const input = { appId: "notes", requestId: randomUUID(), sourceConnections: { dependency: "reviewed-connection" } };
    await expect(manager.workspaceAction(record.id, "prepare", input, "token", "admin")).resolves.toEqual(response);
    expect((await store.readRecord(record.id))!.developmentWorkspaces).toEqual([primary, secondary]);
    expect(client.call).toHaveBeenCalledWith(record.id, "token", "prepare", expect.objectContaining(input));
  });

  it.each(["participants", "commit-review", "association", "rename", "activation-plan"] as const)("keeps %s metadata out of source bindings and persists the next native edit", async action => {
    const bound = { ...tree, workspaceId: "b".repeat(64), repository: "https://github.com/example/notes" };
    const metadata = { id: "metadata-receipt", sessions: [], paths: ["src/file.ts"] };
    vi.mocked(client.call).mockImplementation(async (_id, _token, name) => name === action ? metadata : name === "list" ? { workspaces: [bound] } : bound);
    const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
    await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
    await manager.postMessage(record.id, "Edit source", "token");
    expect(await manager.workspaceAction(record.id, action, { workspaceId: bound.id }, "token", "admin")).toEqual(metadata);
    expect((await store.readRecord(record.id))!.developmentWorkspaces).toEqual([bound]);
    starts.at(-1)!.onEvent({ type: "tool_use", toolName: "Edit", input: { file_path: "/owned/worktree/src/file.ts", old_string: "old", new_string: "new" } });
    await vi.waitFor(async () => expect((await store.readEvents(record.id)).filter(e => e.type === "tool_use")).toHaveLength(1));
    const edit = (await store.readEvents(record.id)).find(e => e.type === "tool_use")!;
    expect(edit.fileEdits).toEqual([expect.objectContaining({ review: expect.objectContaining({ worktreeId: bound.id, path: "src/file.ts" }) })]);
    await finish(record.id);
  });

  it("repairs historical metadata-only source entries on restart without discarding native lease evidence", async () => {
    const record = await manager.createSession({ createdBy: "admin" });
    await stopForOfflineEdit();
    const lease = "13d19bb9-0b2e-4e3d-af17-691f7680f009";
    Object.assign(record, { developmentWorkspaces: [tree, { id: "metadata" }], developmentLease: lease, developmentLeaseState: "admitting" });
    await store.saveRecord(record); manager = build();
    vi.mocked(client.call).mockResolvedValue({ workspaces: [] });
    await expect(manager.deleteSession(record.id, "admin", "token")).rejects.toMatchObject({ code: "exit_unconfirmed" });
    expect(await store.readRecord(record.id)).toMatchObject({ developmentWorkspaces: [tree], developmentLease: lease, developmentLeaseState: "admitting" });
  });

  it("persists app-creation activity and emits the same timestamp with observed state", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-18T10:00:00Z"));
      const record = await manager.createSession({ createdBy: "admin" });
      const input = { requestId: "12345678-1234-4234-8234-123456789abd", appId: "notes", name: "Notes", bootstrapCommit: true };
      vi.mocked(client.call).mockResolvedValue({ operation: { stage: "installed" }, workspace: tree });
      vi.setSystemTime(new Date("2026-10-18T12:00:00Z"));
      await manager.workspaceAction(record.id, "app-create", input, "token", "admin");
      const saved = (await store.readRecord(record.id))!;
      const event = (await store.readEvents(record.id)).find(item => item.type === "app_context_changed")!;
      expect(saved.updatedAt).toBe("2026-10-18T12:00:00.000Z");
      expect(event.ts).toBe(saved.updatedAt);
      expect(saved.appCreations![0]!.state).toBe("observed");
      expect(saved.title).toBe("Notes");
      expect(saved.lastEventSeq).toBe(event.seq);
    } finally { vi.useRealTimers(); }
  });
  it("keeps a refused unallocated building session deletable after Core confirms no worktree exists", async () => {
    vi.mocked(client.call).mockImplementation(async (_id, _token, action) => {
      if (action === "prepare") throw new AppContextError(409, "workspace_local_head_changed", "Refresh main");
      return { workspaces: [] };
    });
    vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true });
    await expect(manager.newBuildingSession("admin", "token", {
      appId: "notes", requestId: "12345678-1234-4234-8234-123456789abc", expectedLocalHead: "b".repeat(40),
    })).rejects.toThrow("Refresh main");
    const record = (await store.listRecords())[0]!;
    expect(record.developmentLease).toBeUndefined();
    expect(await manager.deleteSession(record.id, "admin", "token")).toBe(true);
  });
  it("recovers new building preparation across restart without duplicating the session or starting an agent", async () => {
    const input = { appId: "notes", requestId: "12345678-1234-4234-8234-123456789abc", expectedLocalHead: "b".repeat(40), browserDefaults: { ownerId: "admin", autonomy: "autonomous" } };
    vi.mocked(client.call).mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.newBuildingSession("admin", "token", input)).rejects.toThrow("response lost");
    const original = (await store.listRecords())[0]!;
    await expect(manager.deleteSession(original.id, "admin", "token")).rejects.toThrow("Recover this session");
    await manager.shutdown(); manager = build();
    const resumed = await manager.newBuildingSession("admin", "token", { ...input, browserDefaults: { ownerId: "admin", autonomy: "normal" } });
    expect(resumed.id).toBe(original.id);
    expect(resumed.autonomy).toBeUndefined();
    expect(resumed.developmentWorkspaces).toEqual([tree]);
    expect(await store.listRecords()).toHaveLength(1);
    const calls = vi.mocked(client.call).mock.calls.length;
    expect((await manager.newBuildingSession("admin", "token", input)).id).toBe(original.id);
    expect(client.call).toHaveBeenCalledTimes(calls);
    expect(starts).toHaveLength(0);
    expect(vi.mocked(client.call).mock.calls.filter(c => c[2] === "prepare").every(c => !("browserDefaults" in c[3]!))).toBe(true);
    await expect(manager.newBuildingSession("admin", "token", { ...input, expectedLocalHead: "c".repeat(40) })).rejects.toThrow("different session details");
  });
  it("does not store app handoff responses as worktrees", async () => {
    const session = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
    await manager.workspaceAction(session.id, "prepare", { appId: "notes" }, "token", "admin");
    vi.mocked(client.call).mockResolvedValue({ appId: "notes", accepted: true });
    for (const action of ["app-local-status", "app-local-accept", "app-local-use"] as const)
      await manager.workspaceAction(session.id, action, { appId: "notes", workspaceId: tree.id }, "token", "admin");
    expect((await manager.getSession(session.id))?.developmentWorkspaces).toEqual([tree]);
  });
  it("recovers local creation without allocating again and dispatches the generation request once", async () => {
    const record = await manager.createSession({ createdBy: "admin" });
    const input = { requestId: "12345678-1234-4234-8234-123456789abc", appId: "notes", name: "Notes", bootstrapCommit: true, iconPng: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPQmXgBiBggFAAo6gY1Dm5YbwAAAABJRU5ErkJggg==" };
    vi.mocked(client.call).mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.workspaceAction(record.id, "app-create", input, "token", "admin")).rejects.toThrow("response lost");
    expect((await store.readRecord(record.id))!.appCreations?.[0]?.state).toBe("pending");
    expect((await store.readRecord(record.id))!.appCreations?.[0]?.input.iconPng).toBe(input.iconPng);
    await manager.shutdown(); manager = build();
    vi.mocked(client.call).mockImplementation(async (_id, _token, action) => action === "app-create"
      ? { operation: { stage: "installed" }, workspace: tree } : action === "list" ? { workspaces: [tree] } : tree);
    await manager.workspaceAction(record.id, "app-create", input, "token", "admin");
    await manager.workspaceAction(record.id, "app-create", input, "token", "admin");
    expect((await manager.getSession(record.id))?.appContextRevision).toBe(1);
    await manager.setModel(record.id, { expectedRevision: 0, selection: { model: null, reasoningEffort: null } });
    expect((await manager.getSession(record.id))?.selectionRevision).toBe(1);
    await manager.dispatchAppCreation(record.id, input.requestId, "Build a notes app", "admin", "token", "token");
    await manager.dispatchAppCreation(record.id, input.requestId, "Build a notes app", "admin", "token", "token");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("parent installation must remain stopped");
    expect(sent[0]).toContain("Build a notes app");
    await expect(manager.dispatchAppCreation(record.id, input.requestId, "Different request", "admin", "token", "token")).rejects.toThrow("already has a generation prompt");
    await finish(record.id);
    await manager.shutdown(); manager = build();
    await manager.dispatchAppCreation(record.id, input.requestId, "Build a notes app", "admin", "token", "token");
    expect(sent).toHaveLength(1);
  });
  it("retains uncertain creation after permission loss and protects a retried refused request", async () => {
    const record = await manager.createSession({ createdBy: "admin" });
    const input = { requestId: "12345678-1234-4234-8234-123456789abe", appId: "notes", name: "Notes", bootstrapCommit: true };
    vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true });
    vi.mocked(client.call).mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.workspaceAction(record.id, "app-create", input, "token", "admin")).rejects.toThrow("response lost");
    await manager.shutdown(); manager = build();
    vi.mocked(client.call).mockRejectedValueOnce(new AppContextError(403, "app_permission_required", "Permission revoked"));
    await expect(manager.workspaceAction(record.id, "app-create", input, "token", "admin")).rejects.toThrow("Permission revoked");
    expect((await store.readRecord(record.id))!.appCreations![0]!.state).toBe("pending");
    await expect(manager.deleteSession(record.id, "admin", "token")).rejects.toThrow();

    const refused = await manager.createSession({ createdBy: "admin" });
    vi.mocked(client.call).mockRejectedValueOnce(new AppContextError(403, "app_permission_required", "Permission missing"));
    await expect(manager.workspaceAction(refused.id, "app-create", input, "token", "admin")).rejects.toThrow("Permission missing");
    expect((await store.readRecord(refused.id))!.appCreations![0]!.state).toBe("rejected");
    vi.mocked(client.call).mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.workspaceAction(refused.id, "app-create", input, "token", "admin")).rejects.toThrow("response lost");
    expect((await store.readRecord(refused.id))!.appCreations![0]!.state).toBe("pending");
    await expect(manager.deleteSession(refused.id, "admin", "token")).rejects.toThrow();
  });

  it("does not replay a creation prompt after an interrupted dispatch", async () => {
    const record = await manager.createSession({ createdBy: "admin" });
    const input = { requestId: "12345678-1234-4234-8234-123456789abd", appId: "notes", name: "Notes", bootstrapCommit: true };
    vi.mocked(client.call).mockImplementation(async (_id, _token, action) => action === "app-create"
      ? { operation: { stage: "installed" }, workspace: tree } : action === "list" ? { workspaces: [tree] } : tree);
    await manager.workspaceAction(record.id, "app-create", input, "token", "admin");
    await manager.dispatchAppCreation(record.id, input.requestId, "Build", "admin", "token", "token");
    await stopForOfflineEdit();
    const saved = (await store.readRecord(record.id))!;
    saved.handoffDispatch!.state = "unknown"; await store.saveRecord(saved);
    manager = build();
    await manager.dispatchAppCreation(record.id, input.requestId, "Build", "admin", "token", "token");
    expect(sent).toHaveLength(1);
    expect((await manager.getSession(record.id))?.handoffDispatch?.state).toBe("unknown");
  });

  it("redacts child setup passwords in persisted tool history", async () => {
    const record = await manager.createSession({ createdBy: "admin" });
    await manager.postMessage(record.id, "Start QA", "credential");
    starts.at(-1)!.onEvent({ type: "tool_use", toolName: "mcp__hosty-workspaces__environment_setup",
      input: { environmentId: "child", email: "qa@example.test", password: "private-child-password" } });
    await vi.waitFor(async () => {
      const log = await readFile(path.join(dir, "sessions", record.id, "events.ndjson"), "utf8");
      expect(log).toContain("[redacted]");
      expect(log).not.toContain("private-child-password");
    });
    await finish(record.id);
  });

  it.each(["environment-initialization", "environment-initialization-resume", "environment-setup-link"])(
    "rejects unsupported SDK operation %s without persisting its response", async action => {
      const record = await manager.createSession({ createdBy: "admin" });
      const environment = { id: "b".repeat(32), state: "running", context: { sessionId: record.id } };
      const call = vi.spyOn(client, "environment").mockResolvedValue({ environments: [environment] });
      await manager.workspaceAction(record.id, "environment-list", {}, "token", "admin");
      const before = await store.readRecord(record.id);
      call.mockClear().mockResolvedValue({ token: "private-setup-token", setupUrl: "http://child.test/setup?setupToken=private-setup-token" });
      expect(coreEnvironmentTools().some(tool => tool.name === action.replaceAll("-", "_"))).toBe(false);
      await expect(manager.workspaceAction(record.id, action as DevelopmentAction,
        { environmentId: environment.id, requestId: "a".repeat(32) }, "token", "admin"))
        .rejects.toMatchObject({ code: "environment_operation_invalid" });
      expect(call).not.toHaveBeenCalled();
      expect(await store.readRecord(record.id)).toEqual(before);
    });

  it("keeps consent review separate from the creation journal with the same request ID", async () => {
    const record = await manager.createSession({ createdBy: "admin" });
    const input = { requestId: "a".repeat(32), label: "QA" };
    const call = vi.spyOn(client, "environment").mockResolvedValue({ approvalUrl: "http://core.test/install/confirm/review" });
    await manager.workspaceAction(record.id, "environment-consent", input, "token", "admin");
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations ?? []).toEqual([]);
    expect((await store.readRecord(record.id))!.coreEnvironments ?? []).toEqual([]);
    expect(call).toHaveBeenCalledWith("token", "environment-consent", { ...input, context: { sessionId: record.id } });
    call.mockResolvedValue({ id: "b".repeat(32), state: "stopped", context: { sessionId: record.id } });
    await manager.workspaceAction(record.id, "environment-create", input, "token", "admin");
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("observed");
  });
  it("recovers child Core creation without a workspace and keeps setup secrets out of session records", async () => {
    const record = await manager.createSession({ createdBy: "admin" });
    const input = { requestId: "a".repeat(32), label: "Independent QA" };
    const environment = { id: "b".repeat(32), label: "Independent QA", state: "stopped", context: { sessionId: record.id } };
    const call = vi.spyOn(client, "environment").mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.workspaceAction(record.id, "environment-create", input, "token", "admin")).rejects.toThrow("response lost");
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
    await manager.shutdown(); manager = build();
    call.mockResolvedValue({ environments: [environment] });
    await manager.workspaceAction(record.id, "environment-list", {}, "fresh-token", "admin");
    call.mockResolvedValue(environment);
    await manager.workspaceAction(record.id, "environment-create", input, "fresh-token", "admin");
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("observed");
    call.mockResolvedValue({ status: 200 });
    await manager.workspaceAction(record.id, "environment-setup", { environmentId: environment.id, email: "test@example.test", password: "private-test-password" }, "fresh-token", "admin");
    expect(JSON.stringify(await store.readRecord(record.id))).not.toContain("private-test-password");
    expect(vi.mocked(client.call).mock.calls.every(call => call[2] === "workflow-status")).toBe(true);
    const other = await manager.createSession({ createdBy: "admin" });
    await expect(manager.workspaceAction(other.id, "environment-status", { environmentId: environment.id }, "token", "admin")).rejects.toThrow("not associated");
    await expect(manager.workspaceAction(record.id, "environment-status", { environmentId: environment.id }, "token", "other")).rejects.toThrow("another user");
  });

  it.each([403, 409])("keeps a chat deletable after a fresh child Core creation refusal (%s)", async status => {
    vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true, workspaceAbsent: true, independentEnvironments: true });
    const record = await manager.createSession({ createdBy: "admin" });
    const input = { requestId: "a".repeat(32), label: "QA" };
    const call = vi.spyOn(client, "environment").mockRejectedValueOnce(new AppContextError(status, "environment_consent_required", "Review consent"));
    await expect(manager.workspaceAction(record.id, "environment-create", input, "token", "admin")).rejects.toThrow("Review consent");
    const saved = (await store.readRecord(record.id))!;
    expect(saved.coreEnvironmentOperations?.[0]?.state).toBe("rejected");
    expect(retentionBusy(saved)).toBe(false);
    // The approved retry journals the same request again before sending it.
    call.mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.workspaceAction(record.id, "environment-create", input, "token", "admin")).rejects.toThrow("response lost");
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
    call.mockRejectedValueOnce(new AppContextError(status, "environment_consent_required", "Revoked"));
    await expect(manager.workspaceAction(record.id, "environment-create", input, "token", "admin")).rejects.toThrow("Revoked");
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
    vi.spyOn(manager, "invokeCoreTool").mockResolvedValueOnce({ environments: [] });
    await expect(manager.deleteSession(record.id, "admin", "token")).resolves.toBe(true);
  });

  it.each([
    ["environment-create", "refused"], ["environment-create", "uncertain"], ["environment-create", "observed"],
    ["environment-stop", "refused"], ["environment-stop", "uncertain"], ["environment-stop", "observed"],
  ] as const)("prevents overlapping retries of %s (%s)", async (action, outcome) => {
    const record = await manager.createSession({ createdBy: "admin" });
    const environment = { id: "b".repeat(32), label: "QA", mode: "installed", state: "stopped", revision: 1,
      port: 1234, previewUrl: "http://core.test/preview", operations: [], context: { sessionId: record.id } };
    const input = { requestId: randomUUID(), ...(action === "environment-create" ? { label: "QA" } : { environmentId: environment.id, expectedRevision: 1 }) };
    if (action === "environment-stop") {
      record.coreEnvironments = [environment];
      await store.saveRecord(record);
    }
    let respond!: (value: unknown) => void, fail!: (error: Error) => void;
    const call = vi.spyOn(client, "environment").mockRejectedValue(new Error("response lost"))
      .mockImplementationOnce(() => new Promise((resolve, reject) => { respond = resolve; fail = reject; }));
    const attempt = manager.workspaceAction(record.id, action, input, "token", "admin").catch(error => error);
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    await expect(manager.workspaceAction(record.id, action, input, "fresh-token", "admin"))
      .rejects.toMatchObject({ code: "environment_request_in_flight" });
    expect(call).toHaveBeenCalledTimes(1);
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
    if (outcome === "observed") respond(environment);
    else fail(outcome === "refused" ? new AppContextError(409, "environment_consent_required", "Review consent") : new Error("response lost"));
    const result = await attempt;
    expect(result).toEqual(outcome === "observed" ? environment : expect.any(Error));
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state)
      .toBe(outcome === "refused" ? "rejected" : outcome === "observed" ? "observed" : "pending");
    // A settled attempt allows exact replay; a lost response protects its recovery journal.
    call.mockRejectedValueOnce(new Error("retry response lost"));
    await expect(manager.workspaceAction(record.id, action, input, "fresh-token", "admin")).rejects.toThrow("retry response lost");
    expect(call).toHaveBeenCalledTimes(2);
    if (outcome !== "observed") {
      const saved = (await store.readRecord(record.id))!;
      expect(saved.coreEnvironmentOperations?.[0]?.state).toBe("pending");
      expect(retentionBusy(saved)).toBe(true);
    }
  });

  it.each([false, true])("retains a fresh creation after a post-allocation 409 (restart=%s)", async restart => {
    vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true, workspaceAbsent: true, independentEnvironments: true });
    const record = await manager.createSession({ createdBy: "admin" });
    let allocated: { id: string; state: string; context: { sessionId: string } } | undefined;
    vi.spyOn(client, "environment").mockImplementationOnce(async (_credential, action, input) => {
      expect(action).toBe("environment-create");
      allocated = { id: "b".repeat(32), state: "stopped", context: input.context as { sessionId: string } };
      throw new AppContextError(409, "workspace_not_active", "The selected worktree changed after allocation.");
    });
    await expect(manager.workspaceAction(record.id, "environment-create", { requestId: randomUUID(), label: "QA" }, "token", "admin"))
      .rejects.toMatchObject({ code: "workspace_not_active" });
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
    if (restart) { await manager.shutdown(); manager = build(); }
    vi.spyOn(manager, "invokeCoreTool").mockResolvedValue({ environments: [allocated!] });
    await expect(manager.deleteSession(record.id, "admin", "token")).rejects.toMatchObject({ code: "resource_operation_pending" });
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
  });

  it("retires an uncertain creation only when Core lists no child for the session", async () => {
    vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true, workspaceAbsent: true, independentEnvironments: true });
    const record = await manager.createSession({ createdBy: "admin" });
    await stopForOfflineEdit();
    // Records written before refusals were classified keep a refused creation pending.
    await store.saveRecord({ ...record, coreEnvironmentOperations: [{ action: "environment-create", input: { requestId: "a".repeat(32), label: "QA", context: { sessionId: record.id } }, state: "pending" }] });
    manager = build();
    const own = { id: "b".repeat(32), state: "stopped", context: { sessionId: record.id } };
    const other = { id: "c".repeat(32), state: "running", context: { sessionId: randomUUID() } };
    const call = vi.spyOn(manager, "invokeCoreTool").mockResolvedValue({ environments: [own, other] });
    await expect(manager.deleteSession(record.id, "admin", "token")).rejects.toMatchObject({ code: "resource_operation_pending" });
    expect(call).toHaveBeenCalledWith(record.id, "environment_list", {});
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
    call.mockResolvedValue({ environments: [other] });
    await expect(manager.deleteSession(record.id, "admin", "token")).resolves.toBe(true);
  });

  it.each([false, true])("protects a canonical creation from app-scoped inventories (restart=%s)", async restart => {
    vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true, workspaceAbsent: true, independentEnvironments: true });
    const record = await manager.createSession({ createdBy: "admin" });
    await expect(client.withCoreMcp(() => ({ sessionId: record.id }), async call => {
      expect(call.name).toBe("environment_create");
      throw new Error("canonical response lost");
    }, () => manager.workspaceAction(record.id, "environment-create", { requestId: randomUUID(), label: "QA" }, "token", "admin")))
      .rejects.toThrow("canonical response lost");
    if (restart) { await manager.shutdown(); manager = build(); }
    const child = { id: "b".repeat(32), state: "running", context: { sessionId: record.id } };
    const legacy = vi.spyOn(client, "environment").mockResolvedValue({ environments: [] });
    const canonical = vi.spyOn(manager, "invokeCoreTool").mockResolvedValue({ environments: [child] });
    await expect(manager.deleteSession(record.id, "admin", "token")).rejects.toMatchObject({ code: "resource_operation_pending" });
    expect(canonical).toHaveBeenCalledWith(record.id, "environment_list", {});
    expect(legacy).not.toHaveBeenCalled();
    await manager.workspaceAction(record.id, "environment-list", {}, "token", "admin");
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
    canonical.mockResolvedValueOnce({ environments: [] });
    await expect(manager.deleteSession(record.id, "admin", "token")).resolves.toBe(true);
  });

  it.each([new AppContextError(403, "mcp_tool_disabled", "Canonical inventory disabled"), new Error("Canonical inventory unavailable")])(
    "retains creation recovery without a legacy fallback when canonical inventory fails (%s)", async failure => {
      vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true, workspaceAbsent: true, independentEnvironments: true });
      const record = await manager.createSession({ createdBy: "admin" });
      record.coreEnvironmentOperations = [{ action: "environment-create", input: { requestId: randomUUID() }, state: "pending" }];
      await store.saveRecord(record);
      vi.spyOn(manager, "invokeCoreTool").mockRejectedValue(failure);
      const legacy = vi.spyOn(client, "environment").mockResolvedValue({ environments: [] });
      await expect(manager.deleteSession(record.id, "admin", "token")).rejects.toThrow(failure.message);
      expect(legacy).not.toHaveBeenCalled();
      expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
    });

  it("does not retire a creation this process is still sending", async () => {
    const record = await manager.createSession({ createdBy: "admin" });
    const input = { requestId: "a".repeat(32), label: "QA" };
    const environment = { id: "b".repeat(32), state: "stopped", context: { sessionId: record.id } };
    let respond!: (value: unknown) => void;
    const call = vi.spyOn(client, "environment").mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    const creating = manager.workspaceAction(record.id, "environment-create", input, "token", "admin");
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    call.mockResolvedValueOnce({ environments: [] });
    await expect(listCanonicalEnvironments(record.id)).resolves.toEqual({ environments: [] });
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
    respond(environment);
    await creating;
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("observed");
  });

  it("does not retire a creation that overlapped the inventory request", async () => {
    const record = await manager.createSession({ createdBy: "admin" });
    const input = { requestId: "a".repeat(32), label: "QA" };
    let respond!: (value: unknown) => void;
    const call = vi.spyOn(client, "environment").mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    const listing = listCanonicalEnvironments(record.id);
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    // Core captured an empty inventory, then accepted this creation and lost its response.
    call.mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.workspaceAction(record.id, "environment-create", input, "token", "admin")).rejects.toThrow("response lost");
    respond({ environments: [] });
    await expect(listing).resolves.toEqual({ environments: [] });
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("pending");
    call.mockResolvedValueOnce({ environments: [] });
    await listCanonicalEnvironments(record.id);
    expect((await store.readRecord(record.id))!.coreEnvironmentOperations?.[0]?.state).toBe("rejected");
  });

  it("keeps Finish available when child Core outcomes exhaust the pending journal", async () => {
    const record = await manager.createSession({ createdBy: "admin" });
    const environment = { id: "b".repeat(32), state: "running", context: { sessionId: record.id } };
    const call = vi.spyOn(client, "environment").mockResolvedValue({ environments: [environment] });
    await manager.workspaceAction(record.id, "environment-list", {}, "token", "admin");
    call.mockRejectedValue(new Error("response lost"));
    for (let i = 0; i < 32; i++) await expect(manager.workspaceAction(record.id, "environment-stop",
      { environmentId: environment.id, requestId: `request-${i}`, expectedRevision: 1 }, "token", "admin")).rejects.toThrow("response lost");
    await expect(manager.workspaceAction(record.id, "environment-stop", { environmentId: environment.id, requestId: "overflow" }, "token", "admin")).rejects.toThrow("Observe pending");
    call.mockResolvedValue({ ...environment, state: "finished" });
    await expect(manager.workspaceAction(record.id, "environment-finish", { environmentId: environment.id,
      requestId: "finish", expectedRevision: 1 }, "token", "admin")).resolves.toMatchObject({ state: "finished" });
  });

  it("does not allocate for conversation and includes the instructions on subsequent turns", async () => {
    const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
    await manager.postMessage(record.id, "hello", "credential"); await finish(record.id);
    await manager.postMessage(record.id, "continue", "credential"); await finish(record.id);
    expect(vi.mocked(client.call).mock.calls.every(call => call[2] === "workflow-status")).toBe(true);
    expect(sent).toHaveLength(2);
    for (const prompt of sent) expect(prompt).toContain("Do not access or modify original source checkouts");
    expect(starts[0]!.mcpServers).toHaveProperty("hosty-workspaces");
  });
  it("prepares source independently of context, persists associations and holds a lease for active source work", async () => {
    const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
    await expect(manager.workspaceAction(record.id, "prepare", { appId: "other" }, "token", "admin")).resolves.toEqual(tree);
    await expect(manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "other")).rejects.toThrow("another user");
    await manager.workspaceAction(record.id, "prepare", { appId: "notes", requestId: "prepare-id" }, "token", "admin");
    expect((await store.readRecord(record.id))!.developmentWorkspaces?.[0]?.id).toBe(tree.id);
    await manager.postMessage(record.id, "edit", "token");
    expect(client.call).toHaveBeenCalledWith(record.id, "token", "lease", expect.objectContaining({ workspaceId: tree.id }));
    expect(sent[0]).toContain(tree.path);
    await expect(manager.workspaceAction(record.id, "cleanup", { workspaceId: tree.id }, "token", "admin")).rejects.toThrow();
    await finish(record.id);
    expect(client.activity).toHaveBeenCalledWith(record.id, "token", expect.objectContaining({ stopped: true }));
    await manager.shutdown(); manager = build();
    await manager.postMessage(record.id, "resume", "fresh-token");
    expect(client.call).toHaveBeenCalledWith(record.id, "fresh-token", "list", {});
    expect(sent.at(-1)).toContain(tree.path);
  });
  it.each(["Original workspace purpose", null])("keeps the prepare fallback name %s after a lost response, title change and restart", async title => {
    const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"], title: title ?? undefined });
    const input = { appId: "notes", requestId: "12345678-1234-4234-8234-123456789abc" };
    const forwarded: Record<string, unknown>[] = [];
    let fingerprint: string | undefined;
    vi.mocked(client.call).mockImplementation(async (_id, _token, action, body) => {
      if (action !== "prepare") return action === "list" ? { workspaces: [] } : tree;
      forwarded.push(structuredClone(body));
      const candidate = JSON.stringify(body);
      if (fingerprint === undefined) { fingerprint = candidate; throw new Error("response lost after Core allocated the worktree"); }
      if (candidate !== fingerprint) throw new AppContextError(409, "workspace_request_conflict", "The prepare request arguments changed.");
      return tree;
    });
    await expect(manager.workspaceAction(record.id, "prepare", input, "token", "admin")).rejects.toThrow("response lost");
    await manager.renameSession(record.id, "Expanded conversation scope");
    await manager.shutdown(); manager = build();
    await expect(manager.workspaceAction(record.id, "prepare", input, "fresh-token", "admin")).resolves.toEqual(tree);
    expect(forwarded).toEqual([forwarded[0], forwarded[0]]);
    expect(forwarded[0]!.name).toBe(title ?? undefined);
    expect((await store.readRecord(record.id))!.title).toBe("Expanded conversation scope");
    await expect(manager.workspaceAction(record.id, "prepare", { ...input, name: "Explicitly changed purpose" }, "fresh-token", "admin"))
      .rejects.toMatchObject({ code: "workspace_request_conflict" });
    expect(forwarded.at(-1)!.name).toBe("Explicitly changed purpose");
  });
  it("recovers a lost prepare response before running and refuses execution when lease coordination fails", async () => {
    const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
    vi.mocked(client.call).mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin")).rejects.toThrow("response lost");
    vi.mocked(client.call).mockImplementation(async (_id, _token, action) => { if (action === "lease") throw new Error("Core unavailable"); return { workspaces: [tree] }; });
    await expect(manager.postMessage(record.id, "resume", "token")).rejects.toThrow("Core unavailable");
    expect(starts).toHaveLength(0);
  });
});

it("binds shared MCP approvals to the session owner and persists denial after restart", async () => {
  await manager.shutdown(); manager = build(null, null, adapter, new SettingsStore(dir));
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.postMessage(record.id, "edit", "credential");
  await manager.mcpPolicy.catalog("hosty:development", "v1", [{ name: "pr_merge" }]);
  await manager.mcpPolicy.update({ [JSON.stringify(["hosty:development", "pr_merge"])]: { identity: "v1", mode: "ask" } });
  const pending = manager.mcpPolicy.authorize(record.id, "hosty:development", "v1", "request", "pr_merge", { expectedHead: "abc" }, new AbortController().signal).catch(error => error);
  const event = await vi.waitFor(async () => {
    const approval = (await store.readEvents(record.id)).find(e => e.type === "approval_request");
    expect(approval).toBeDefined(); return approval!;
  });
  await expect(manager.resolveApproval(record.id, event.approvalId as string, "allow", undefined, "another-user")).rejects.toThrow("another user");
  await manager.shutdown(); await pending;
  manager = build(); await manager.recoverMcpApprovals();
  expect((await store.readRecord(record.id))!.mcpPendingApprovals).toEqual([]);
  expect((await store.readEvents(record.id)).some(e => e.type === "approval_decision" && e.decision === "deny")).toBe(true);
  expect(await manager.resolveApproval(record.id, event.approvalId as string, "allow")).toBe(false);
  expect(vi.mocked(client.call).mock.calls.every(call => call[2] === "workflow-status")).toBe(true);
});

it("retains corrective PR history before completion and allows an explicit unpublished abandonment", async () => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  vi.mocked(client.call).mockImplementation(async (_id, _token, action) => {
    if (action === "pr-status") return { workspaceId: "workspace", repository: "owner/repo", url: "https://github.com/owner/repo/pull/2", publishedHead: "new", history: [{ url: "https://github.com/owner/repo/pull/1", head: "old" }] };
    expect((await store.readRecord(record.id))!.publicationReferences).toHaveLength(2);
    return {};
  });
  await manager.workspaceAction(record.id, "pr-complete", { workspaceId: "workspace", outcome: "merged" }, "token", "admin");
  vi.mocked(client.call).mockResolvedValue({ workspaceId: "workspace", repository: "owner/repo" });
  await manager.workspaceAction(record.id, "pr-complete", { workspaceId: "workspace", outcome: "abandoned" }, "token", "admin");
  expect((await store.readRecord(record.id))!.publicationReferences).toHaveLength(2);
});

it("uses app identity for source operations without creating a cross-app credential", async () => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.workspaceAction(record.id, "prepare", { appId: "notes", requestId: "prepare-own" }, "hostyg_own", "admin");
  await manager.postMessage(record.id, "work on the attached source", undefined, [], { workspaceCredential: "hostyg_own" });
  expect(starts[0]!.mcpServers).toHaveProperty("hosty-workspaces");
  expect(await manager.mintAppToken(record.id, "another.app")).toBeNull();
  await manager.workspaceAction(record.id, "status", { workspaceId: tree.id });
  expect(client.call).toHaveBeenCalledWith(record.id, "hostyg_own", "status", expect.objectContaining({ workspaceId: tree.id }));
  await finish(record.id);
  expect(client.activity).toHaveBeenCalledWith(record.id, "hostyg_own", expect.objectContaining({ stopped: true }));
  expect(JSON.stringify(await store.readRecord(record.id))).not.toContain("hostyg_own");
  await manager.postMessage(record.id, "continue from a legacy client", "fresh-delegation");
  expect(client.call).toHaveBeenCalledWith(record.id, "fresh-delegation", "list", {});
});

it("queues explicit agent completion until turn exit; Core rejection remains visible", async () => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.postMessage(record.id, "work", "token");
  const request = { requestId: "decfc6bd-033b-46f2-8138-7d0e54ff7923", expectedRevision: 0 };
  vi.mocked(client.call).mockClear();
  expect(await manager.workspaceAction(record.id, "workflow-complete", request)).toMatchObject({ state: "queued" });
  expect(client.call).not.toHaveBeenCalledWith(record.id, expect.anything(), "workflow-complete", expect.anything());
  vi.mocked(client.call).mockImplementation(async (_id, _token, action) => {
    if (action === "workflow-complete") throw new Error("Current commits are not merged");
    return action === "list" ? { workspaces: [tree] } : tree;
  });
  await finish(record.id);
  await vi.waitFor(async () => expect((await store.readRecord(record.id))!.workflowCompletion?.state).toBe("blocked"));
  expect(client.call).toHaveBeenCalledWith(record.id, "token", "workflow-complete", request);
});
it("retains a development conversation until Core confirms deletion", async () => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
  vi.mocked(client.call).mockResolvedValue({ state: "completed" });
  await expect(manager.deleteSession(record.id, "admin", "token")).rejects.toThrow("Recover this session");
  expect(await store.readRecord(record.id)).not.toBeNull();
  vi.mocked(client.call).mockResolvedValue({ state: "deleted" });
  vi.mocked(client.retention).mockResolvedValue({ kind: "workspace", workflow: { state: "deleted", revision: 2 }, resourcesFinished: true });
  expect(await manager.deleteSession(record.id, "admin", "token")).toBe(true);
});
it("retention preserves unfinished development and waiting questions", async () => {
  const record = await manager.createSession({ createdBy: "admin" });
  record.updatedAt = "2000-01-01T00:00:00Z";
  const check = vi.spyOn(client, "retention").mockResolvedValue({ kind: "workspace", workflow: { state: "in-progress", revision: 0 }, resourcesFinished: true });
  expect(await manager.sweepRetention()).toEqual([]);
  record.status = "awaiting_question";
  check.mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true });
  expect(await manager.sweepRetention()).toEqual([]);
  record.status = "idle";
  expect(await manager.sweepRetention()).toEqual([record.id]);
});


it.each([false, true])("retains native source leases on close without descendant stop proof (stop fails: %s)", async stopFails => {
  const stop = vi.fn(async () => { if (stopFails) throw new Error("native stop unconfirmed"); });
  vi.spyOn(adapter, "start").mockImplementation(options => {
    starts.push(options);
    return { send() {}, stop, interrupt: async () => {}, setMcpServers: async () => true,
      resolveApproval: () => false, resolveQuestion: () => false };
  });
  const record = await manager.createSession({ createdBy: "admin" });
  record.developmentLease = "0e5c0fab-95e6-4b9e-bebc-b9b233939dfb";
  await store.saveRecord(record);
  const workspaceId = "b".repeat(64);
  vi.mocked(client.call).mockImplementation(async (_id, _credential, action) =>
    action === "list" ? { workspaces: [{ ...tree, workspaceId }] } : { state: "in-progress" });
  await manager.postMessage(record.id, "start native work", "credential");
  expect(vi.mocked(client.call).mock.calls.some(call => call[2] === "lease")).toBe(true);
  const input = { requestId: "568b93d2-cfe6-4d50-a39a-409a1e8a16b5", expectedRevision: 0 };
  const route = `/${workspaceId}/workflow/close`;
  const inspection = vi.spyOn(client, "inspection").mockImplementation(async (_credential, path, body) => {
    if (!path) return { workspaces: [{ id: workspaceId, owner: { kind: "assistant" } }] };
    if (path?.endsWith("/participants")) return { sessions: [{ appId: "hosty.harness", userId: "admin", sessionId: record.id, attached: true, currentInstallation: true }] };
    expect(body).toEqual(input);
    if (path?.endsWith("close-confirm")) throw new Error("Execution stop is unconfirmed: activity lease retained");
    return { closure: "closing", operations: [{ id: input.requestId, state: "pending" }] };
  });
  await expect(manager.inspectWorkspaces("fresh", route, input, "admin")).rejects.toThrow("could not be confirmed");
  await expect(manager.inspectWorkspaces("fresh", route, input, "admin")).rejects.toThrow("could not be confirmed");
  expect(stop).not.toHaveBeenCalled();
  expect(vi.mocked(client.call).mock.calls.some(call => call[2] === "release-lease")).toBe(false);
  expect(inspection).not.toHaveBeenCalledWith("fresh", route + "-confirm", input);
  expect((await store.readRecord(record.id))?.developmentLease).toBe(record.developmentLease);
});


it("accepts a legacy delegated-token chat without sending its token to workspace authorization", async () => {
  const record = await manager.createSession({ createdBy: "admin" });
  vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true });
  vi.mocked(client.call).mockRejectedValue(new Error("reauth_required"));
  await manager.postMessage(record.id, "hello", "hosty_delegated.1.legacy");
  expect(starts).toHaveLength(1);
  expect(client.retention).toHaveBeenCalledWith(record.id, "admin");
  expect(client.call).not.toHaveBeenCalled();
});

it("still checks Core closure for a legacy client after local workspace associations are lost", async () => {
  const record = await manager.createSession({ createdBy: "admin" });
  vi.mocked(client.retention).mockResolvedValue({ kind: "workspace", workflow: { state: "in-progress", closure: "closed", revision: 2 }, resourcesFinished: true });
  vi.mocked(client.call).mockRejectedValue(new Error("reauth_required"));
  await expect(manager.postMessage(record.id, "continue", "hosty_delegated.1.legacy")).rejects.toMatchObject({ code: "workspace_closed" });
  expect(starts).toHaveLength(0);
  expect(client.call).not.toHaveBeenCalled();
});

it("keeps acceptance and ordinary start operator-only and blocks active source work", async () => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  for (const action of ["app-local-accept", "app-local-use"] as const) {
    await expect(manager.workspaceAction(record.id, action, {}, "token")).rejects.toThrow("explicit operator");
    await expect(manager.workspaceAction(record.id, action, {}, "token", "other")).rejects.toThrow("another user");
  }
  await manager.workspaceAction(record.id, "app-local-accept", { workspaceId: tree.id }, "token", "admin");
  await manager.postMessage(record.id, "keep working", "token");
  await expect(manager.workspaceAction(record.id, "app-local-use", {}, "token", "admin")).rejects.toThrow();
  await finish(record.id);
});


it("retains both repositories across context removal, cancellation and restart without moving attachments", async () => {
  const second = { ...tree, id: "b".repeat(64), path: "/owned/second", apps: [{ appId: "media" }] };
  vi.mocked(directory.readApps).mockResolvedValue([
    { id: "notes", displayName: "Notes", runtimeState: "stopped" },
    { id: "media", displayName: "Media", runtimeState: "stopped" },
  ]);
  vi.mocked(client.call).mockImplementation(async (_id, _token, action, input) =>
    action === "list" ? { workspaces: [tree, second] } : input.appId === "media" ? second : tree);
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes", "media"] });
  await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
  await manager.workspaceAction(record.id, "prepare", { appId: "media" }, "token", "admin");
  const attachment = store.attachmentPath(record.id, "context.txt")!;
  await mkdir(path.dirname(attachment), { recursive: true });
  await writeFile(attachment, "Reference material, not source");
  await manager.addAttachment(record.id, { name: "context.txt", size: 30, path: attachment });
  await manager.postMessage(record.id, "edit both", "token", ["context.txt"]);
  for (const w of [tree, second]) {
    expect(client.call).toHaveBeenCalledWith(record.id, "token", "lease", expect.objectContaining({ workspaceId: w.id }));
    expect(sent.at(-1)).toContain(w.path);
  }
  expect(starts.at(-1)!.cwd).not.toBe(tree.path);
  expect(starts.at(-1)!.cwd).not.toBe(second.path);
  expect(sent.at(-1)).toContain(attachment);
  await manager.setAppContext(record.id, ["notes"], 0, "admin");
  await manager.cancelSession(record.id);
  expect(vi.mocked(client.call).mock.calls.some(call => call[2] === "release-lease")).toBe(false);
  await manager.shutdown(); manager = build();
  await manager.postMessage(record.id, "resume both", "fresh-token", [], { expectedRevision: 1 });
  expect((await manager.getSession(record.id))!.developmentWorkspaces?.map(w => w.id)).toEqual([tree.id, second.id]);
  expect(sent.at(-1)).toContain(second.path);
  await finish(record.id);
  expect(client.activity).toHaveBeenCalledWith(record.id, "fresh-token", expect.objectContaining({ stopped: true }));
  await expect(manager.deleteSession(record.id, "admin", "fresh-token")).rejects.toMatchObject({ code: "workspace_unclassified" });
  expect(await readFile(attachment, "utf8")).toBe("Reference material, not source");
});

it("does not start a multi-repository turn when the second source lease cannot be acquired", async () => {
  const second = { ...tree, id: "b".repeat(64), path: "/owned/second" };
  vi.mocked(client.call).mockImplementation(async (_id, _token, action, input) => {
    if (action === "lease" && input.workspaceId === second.id) throw new Error("second source authority unavailable");
    return action === "list" ? { workspaces: [tree, second] } : tree;
  });
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
  await expect(manager.postMessage(record.id, "edit both", "token")).rejects.toThrow("second source authority unavailable");
  expect(starts).toHaveLength(0);
  expect((await store.readRecord(record.id))!.developmentWorkspaces).toHaveLength(2);
});


it.each(["completed", "deferred"])("requires explicit Resume before a new turn in a %s workspace", async state => {
  const record = await manager.createSession({ createdBy: "admin" });
  vi.mocked(client.call).mockResolvedValue({ state, revision: 2 });
  await expect(manager.postMessage(record.id, "continue", "fresh")).rejects.toMatchObject({ code: "workspace_closed" });
  expect(starts).toHaveLength(0);
});

it("coordinates a session Pause through admission, stopping and confirmation", async () => {
  const record = await manager.createSession({ createdBy: "admin" });
  const input = { requestId: "25d52b79-385d-41a0-b7df-388f84aed559", expectedRevision: 0 };
  vi.mocked(client.call).mockImplementation(async (_id, _token, action) => action === "workflow-pause"
    ? { state: "in-progress", closure: "closing", operations: [{ id: input.requestId, state: "pending" }] }
    : action === "workflow-pause-confirm" ? { state: "in-progress", closure: "closed", revision: 1 } : { workspaces: [] });
  expect(await manager.workspaceAction(record.id, "workflow-pause", input, "fresh", "admin")).toMatchObject({ closure: "closed" });
  expect(client.call).toHaveBeenCalledWith(record.id, "fresh", "workflow-pause", input);
  expect(client.call).toHaveBeenCalledWith(record.id, "fresh", "workflow-pause-confirm", input);
});


it.each(["activation-apply", "execution-select"] as const)("queues reviewed %s until agent exit and rechecks its dispatch guard", async action => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.postMessage(record.id, "work", "token");
  const input = { workspaceId: "a".repeat(64), requestId: "c0da75ef-bd6c-4b61-99ad-241a613aa2d7", selection: { coreSelected: false }, planDigest: "review" };
  const guard = vi.fn().mockResolvedValue(undefined);
  vi.mocked(client.call).mockClear();
  await expect(manager.workspaceAction(record.id, action, input, undefined, undefined, guard)).resolves.toMatchObject({ state: "queued" });
  expect(client.call).not.toHaveBeenCalledWith(record.id, expect.anything(), action, expect.anything());
  await finish(record.id);
  await vi.waitFor(() => expect(client.call).toHaveBeenCalledWith(record.id, "token", action, input));
  expect(guard).toHaveBeenCalledOnce();
  const calls = vi.mocked(client.call).mock.calls.map(c => c[2]);
  expect(calls.indexOf("release-lease")).toBeLessThan(calls.indexOf(action));
});
it("does not dispatch queued activation after policy revocation", async () => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.postMessage(record.id, "work", "token");
  const guard = vi.fn().mockRejectedValue(new Error("Tool disabled"));
  await manager.workspaceAction(record.id, "activation-apply", { requestId: "original" }, undefined, undefined, guard);
  await finish(record.id);
  await vi.waitFor(async () => expect((await store.readRecord(record.id))!.workspaceActivation?.state).toBe("blocked"));
  expect(client.call).not.toHaveBeenCalledWith(record.id, expect.anything(), "activation-apply", expect.anything());
});


describe("shared workspace session boundaries", () => {
  const workspaceId = "b".repeat(64);
  const requestId = "12345678-1234-4234-8234-123456789abc";
  it("recovers an originating chat using retained run evidence and preserves its native context", async () => {
    const record = await manager.createSession({ createdBy: "member" });
    await stopForOfflineEdit();
    const native = randomUUID(), run = randomUUID(), provider = { appId: "generic.agent", installationId: "original", key: "native" };
    record.harnessSessionId = native;
    await store.saveRecord(record);
    await store.saveProviderExecution(record.id, { version: 1, sessionId: native, selection: { provider, connection: { id: "account", revision: "1" } } });
    const last = (await store.readEvents(record.id)).at(-1)?.seq ?? 0;
    await store.appendEvent(record.id, { seq: last + 1, ts: new Date().toISOString(), type: "assistant_text", text: "Earlier result",
      providerSource: { provider, runId: run, generation: "verified-generation", agentId: "root" } });
    manager = build();
    vi.mocked(client.call).mockImplementation(async (_id, _credential, action) =>
      action === "recover-origin" ? { workspace: { id: workspaceId, revision: 5 } } : { workspaces: [tree] });
    const input = { workspaceId, requestId, expectedRevision: 4, providerSessionId: "foreign", viewerPath: "/invented", runs: { bogus: "generation" } };
    await expect(manager.workspaceAction(record.id, "recover-origin", input, "other-token", "other")).rejects.toMatchObject({ status: 403 });
    await manager.workspaceAction(record.id, "recover-origin", input, "member-token", "member");
    expect(client.call).toHaveBeenCalledWith(record.id, "member-token", "recover-origin", expect.objectContaining({
      requestId, workspaceId, expectedRevision: 4, provider, providerSessionId: native, viewerPath: `/assistant?session=${record.id}`,
      runs: { [run]: "verified-generation" },
    }));
    expect((await store.readRecord(record.id))!).toMatchObject({ harnessSessionId: native, workspaceAssociation: { id: workspaceId, revision: 5 } });
    expect((await store.readEvents(record.id)).some(event => event.text === "Earlier result")).toBe(true);
    expect(starts).toEqual([]);
  });

  it("recovers new-session attachment after response loss without dispatch or changed initial selection", async () => {
    const inspection = vi.spyOn(client, "inspection").mockResolvedValue({ workspaces: [{ id: workspaceId, worktrees: [{ apps: [{ appId: "notes" }] }] }] });
    let lost = true;
    vi.mocked(client.call).mockImplementation(async (_id, _token, action) => {
      if (action === "attach") { if (lost) { lost = false; throw new Error("response lost"); } return { workspace: { id: workspaceId, revision: 3 } }; }
      return { workspaces: [tree] };
    });
    const input = { workspaceId, requestId, expectedRevision: 2, browserDefaults: { ownerId: "member", autonomy: "autonomous" } };
    await expect(manager.newWorkspaceSession("member", "member-token", input)).rejects.toThrow("response lost");
    const initial = (await store.listRecords())[0]!;
    await manager.shutdown(); manager = build();
    inspection.mockResolvedValue({ workspaces: [{ id: workspaceId, worktrees: [{ apps: [{ appId: "later-app" }] }] }] });
    const recovered = await manager.newWorkspaceSession("member", "member-token", { ...input, browserDefaults: { ownerId: "member", autonomy: "normal" } });
    expect(recovered.id).toBe(initial.id);
    expect(recovered.appIds).toEqual(["notes"]);
    expect(recovered.autonomy).toBeUndefined();
    expect(recovered.workspaceAssociation).toEqual({ id: workspaceId, revision: 3 });
    expect(await store.listRecords()).toHaveLength(1);
    expect(starts).toHaveLength(0); expect(sent).toHaveLength(0);
    const attachments = vi.mocked(client.call).mock.calls.filter(c => c[2] === "attach");
    expect(attachments[0]).toEqual(attachments[1]);
    expect(attachments.every(c => !("browserDefaults" in c[3]!))).toBe(true);
    expect(await store.readEvents(initial.id)).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: "user_message" })]));
  });

  it.each(["attach", "detach"] as const)("blocks turns after an uncertain %s until exact replay persists fresh source context", async action => {
    const source = { ...tree, branch: "feature", targetBranch: "main", originalBase: "base",
      repository: "https://github.com/example/notes", sessionPath: dir, pullRequests: [], apps: [{ appId: "notes", subpath: null }] };
    const record = await manager.createSession({ createdBy: "member", appIds: ["notes"] });
    await stopForOfflineEdit();
    record.harnessSessionId = "old-native-context";
    if (action === "detach") {
      record.workspaceAssociation = { id: workspaceId, revision: 2 };
      record.developmentWorkspaces = [source];
    }
    await store.saveRecord(record); manager = build();
    const input = { workspaceId, requestId, expectedRevision: 2 };
    const messageId = "12345678-1234-4234-8234-123456789def";
    const context = { clientRequestId: messageId, actorUserId: "member" };
    let lost = true;
    vi.mocked(client.call).mockImplementation(async (_id, _token, name) => {
      if (name === action) {
        if (lost) { lost = false; throw new Error("response lost"); }
        return { workspace: action === "attach" ? { id: workspaceId, revision: 3 } : null };
      }
      if (name === "lease") {
        expect(starts).toHaveLength(0);
        expect(await store.readRecord(record.id)).toMatchObject({ harnessSessionId: null, developmentWorkspaces: [source] });
      }
      return name === "list" ? { workspaces: action === "attach" ? [source] : [] } : tree;
    });
    await expect(manager.workspaceAction(record.id, action, input, "token", "member")).rejects.toThrow("response lost");
    for (const restart of [false, true]) {
      if (restart) { await manager.shutdown(); manager = build(); }
      await expect(manager.postMessage(record.id, "Continue", "token", [], context)).rejects.toMatchObject({ code: "workspace_association_pending" });
      expect(starts).toHaveLength(0); expect(sent).toHaveLength(0);
      expect(await store.readMessageReceipt(record.id, messageId)).toBeNull();
      expect((await store.readEvents(record.id)).some(event => event.type === "user_message")).toBe(false);
      expect(vi.mocked(client.call).mock.calls.some(call => call[2] === "lease")).toBe(false);
    }
    await manager.workspaceAction(record.id, action, input, "token", "member");
    const commands = vi.mocked(client.call).mock.calls.filter(call => call[2] === action);
    expect(commands[0]).toEqual(commands[1]);
    expect(await store.readRecord(record.id)).toMatchObject({ harnessSessionId: null,
      workspaceAssociation: action === "attach" ? { id: workspaceId, revision: 3 } : null,
      developmentWorkspaces: action === "attach" ? [source] : [], associationRequests: [{ state: "succeeded" }] });
    await manager.shutdown(); manager = build();
    await manager.postMessage(record.id, "Continue", "token", [], context);
    expect(starts).toHaveLength(1); expect(sent).toHaveLength(1);
    expect(starts[0]!.resumeHarnessSessionId).toBeUndefined();
    expect(vi.mocked(client.call).mock.calls.filter(call => call[2] === "lease")).toHaveLength(action === "attach" ? 1 : 0);
    await finish(record.id);
  });

  it("persists fresh provider context when an acknowledged attach cannot list source yet", async () => {
    const record = await manager.createSession({ createdBy: "member" });
    record.harnessSessionId = "old-native-context";
    await store.saveRecord(record);
    await manager.shutdown(); manager = build();
    const input = { workspaceId, requestId, expectedRevision: 2 };
    vi.mocked(client.call).mockImplementation(async (_id, _token, action) => {
      if (action === "attach") return { workspace: { id: workspaceId, revision: 3 } };
      throw new AppContextError(503, "unavailable", "List unavailable");
    });
    await expect(manager.workspaceAction(record.id, "attach", input, "token", "member")).rejects.toThrow("List unavailable");
    expect(await store.readRecord(record.id)).toMatchObject({ harnessSessionId: null,
      workspaceAssociation: { id: workspaceId, revision: 3 }, associationRequests: [{ state: "succeeded" }] });
  });

  it.each([403, 409])("keeps a new chat deletable after a definitive attach refusal (%s)", async status => {
    vi.spyOn(client, "inspection").mockResolvedValue({ workspaces: [{ id: workspaceId, worktrees: [{ apps: [{ appId: "notes" }] }] }] });
    vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true });
    vi.mocked(client.call).mockRejectedValueOnce(new AppContextError(status, status === 409 ? "workspace_revision_conflict" : "workspace_forbidden", "Refused"));
    await expect(manager.newWorkspaceSession("member", "token", { workspaceId, requestId, expectedRevision: 2 })).rejects.toThrow("Refused");
    const record = (await store.listRecords())[0]!;
    expect(record.associationRequests?.[0]?.state).toBe("rejected");
    expect(retentionBusy(record)).toBe(false);
    await manager.shutdown(); manager = build();
    await expect(manager.deleteSession(record.id, "member", "token")).resolves.toBe(true);
  });

  it.each([new Error("response lost"), new AppContextError(503, "unavailable", "Core unavailable")])(
    "preserves uncertain attachment through a later authorization refusal", async failure => {
      const record = await manager.createSession({ createdBy: "member" });
      const input = { workspaceId, requestId, expectedRevision: 2 };
      vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true });
      vi.mocked(client.call).mockRejectedValueOnce(failure);
      await expect(manager.workspaceAction(record.id, "attach", input, "token", "member")).rejects.toThrow(failure.message);
      await manager.shutdown(); manager = build();
      vi.mocked(client.call).mockRejectedValueOnce(new AppContextError(403, "workspace_forbidden", "Revoked"));
      await expect(manager.workspaceAction(record.id, "attach", input, "token", "member")).rejects.toThrow("Revoked");
      expect((await store.readRecord(record.id))!.associationRequests?.[0]?.state).toBe("pending");
      await expect(manager.deleteSession(record.id, "member", "token")).rejects.toMatchObject({ code: "resource_operation_pending" });
    });

  it("retires an uncertain attach when Core proves the session was bound elsewhere", async () => {
    const record = await manager.createSession({ createdBy: "member" });
    const input = { workspaceId, requestId, expectedRevision: 2 };
    vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true });
    vi.mocked(client.call).mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.workspaceAction(record.id, "attach", input, "token", "member")).rejects.toThrow("response lost");
    await manager.shutdown(); manager = build();
    vi.mocked(client.call).mockRejectedValueOnce(new AppContextError(409, "workspace_session_bound", "Bound elsewhere"));
    await expect(manager.workspaceAction(record.id, "attach", input, "token", "member")).rejects.toThrow("Bound elsewhere");
    expect((await store.readRecord(record.id))!.associationRequests?.[0]?.state).toBe("rejected");
    await expect(manager.deleteSession(record.id, "member", "token")).resolves.toBe(true);
  });

  it("refreshes a definitively refused detach before retrying chat deletion", async () => {
    const record = await manager.createSession({ createdBy: "member" });
    const input = { workspaceId, requestId, expectedRevision: 2 };
    vi.mocked(client.call).mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.workspaceAction(record.id, "detach", input, "token", "member")).rejects.toThrow("response lost");
    await manager.shutdown(); manager = build();
    vi.mocked(client.activity).mockResolvedValue({ workspaceId, revision: 3, stopRequested: false, state: "idle" });
    vi.mocked(client.call).mockRejectedValueOnce(new AppContextError(409, "workspace_revision_conflict", "Refresh"));
    await expect(manager.deleteSession(record.id, "member", "token")).rejects.toThrow("Refresh");
    expect((await store.readRecord(record.id))!.associationRequests?.[0]?.state).toBe("rejected");
    vi.mocked(client.call).mockImplementation(async (_id, _token, action) => {
      if (action === "detach") vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true, sessionDetached: true });
      return { workspace: null };
    });
    await expect(manager.deleteSession(record.id, "member", "token")).resolves.toBe(true);
    const commands = vi.mocked(client.call).mock.calls.filter(c => c[2] === "detach").map(c => c[3]);
    expect(commands.slice(0, 2)).toEqual([expect.objectContaining(input), expect.objectContaining(input)]);
    expect(commands[2]).toMatchObject({ workspaceId, expectedRevision: 3 });
    expect(commands[2]!.requestId).not.toBe(requestId);
  });

  it("retains uncertainty when a previously refused request is retried and loses its response", async () => {
    const record = await manager.createSession({ createdBy: "member" });
    const input = { workspaceId, requestId, expectedRevision: 2 };
    vi.mocked(client.call).mockRejectedValueOnce(new AppContextError(403, "workspace_forbidden", "Refused"));
    await expect(manager.workspaceAction(record.id, "attach", input, "token", "member")).rejects.toThrow("Refused");
    vi.mocked(client.call).mockRejectedValueOnce(new Error("response lost"));
    await expect(manager.workspaceAction(record.id, "attach", input, "token", "member")).rejects.toThrow("response lost");
    expect((await store.readRecord(record.id))!.associationRequests?.[0]?.state).toBe("pending");
  });

  it("stops only a revoked user's execution and acknowledges its lease with that user's credential", async () => {
    const owner = await manager.createSession({ createdBy: "owner", appIds: ["notes"] });
    const member = await manager.createSession({ createdBy: "member", appIds: ["notes"] });
    for (const record of [owner, member]) {
      await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, record.createdBy + "-token", record.createdBy);
      await manager.postMessage(record.id, "edit independently", record.createdBy + "-token");
    }
    const ownerLease = (await store.readRecord(owner.id))!.developmentLease;
    const memberLease = (await store.readRecord(member.id))!.developmentLease;
    expect(ownerLease).not.toBe(memberLease);
    vi.spyOn(client, "inspection").mockResolvedValue({ sessions: [owner, member].map(record => ({ appId: "hosty.harness", userId: record.createdBy, sessionId: record.id, attached: true, currentInstallation: true })) });
    await manager.inspectWorkspaces("owner-token", `/${workspaceId}/participants/revoke`, { requestId, expectedRevision: 3, userId: "member" }, "owner");
    expect((await manager.getSession(owner.id))!.status).toBe("running");
    expect((await store.readRecord(owner.id))!.developmentLease).toBe(ownerLease);
    expect((await store.readRecord(member.id))!.developmentLease).toBeUndefined();
    expect(client.activity).toHaveBeenCalledWith(member.id, "member-token", expect.objectContaining({ stopped: true, leaseId: memberLease }));
    expect(vi.mocked(client.activity).mock.calls.some(([id, credential]) => id === member.id && credential === "owner-token")).toBe(false);
    await manager.cancelSession(owner.id);
  });

  it.each(["empty", "partial", "missing-leases", "missing-history"])("retains an unknown native lease when recovery evidence is %s", async evidence => {
    const record = await manager.createSession({ createdBy: "member" });
    await stopForOfflineEdit();
    const second = { ...tree, id: "c".repeat(64) };
    const lease = "13d19bb9-0b2e-4e3d-af17-691f7680f009";
    Object.assign(record, { developmentLease: lease, developmentLeaseState: "admitting", status: "running",
      developmentWorkspaces: evidence === "missing-history" ? [] : [tree, second] });
    await store.saveRecord(record); manager = build();
    const visible = evidence === "empty" ? [] : evidence === "partial" ? [tree]
      : evidence === "missing-leases" ? [{ ...tree, leases: undefined }, second] : [tree, second];
    vi.mocked(client.call).mockResolvedValue({ workspaces: visible });
    vi.mocked(client.activity).mockClear();
    await expect(manager.deleteSession(record.id, "member", "fresh-token")).rejects.toMatchObject({ code: "exit_unconfirmed" });
    expect(await store.readRecord(record.id)).toMatchObject({ developmentLease: lease, developmentLeaseState: "admitting" });
    expect(client.activity).not.toHaveBeenCalledWith(record.id, expect.anything(), expect.objectContaining({ stopped: true }));
  });

  it("recovers a native lease only when Core returns every retained worktree without that lease", async () => {
    const record = await manager.createSession({ createdBy: "member" });
    await stopForOfflineEdit();
    const second = { ...tree, id: "c".repeat(64) };
    Object.assign(record, { developmentLease: "13d19bb9-0b2e-4e3d-af17-691f7680f009", developmentLeaseState: "admitting",
      developmentWorkspaces: [tree, second] });
    await store.saveRecord(record); manager = build();
    vi.mocked(client.call).mockResolvedValue({ workspaces: [tree, second] });
    vi.mocked(client.retention).mockResolvedValue({ kind: "chat", workflow: null, resourcesFinished: true, sessionDetached: true });
    await expect(manager.deleteSession(record.id, "member", "fresh-token")).resolves.toBe(true);
    expect(await store.readRecord(record.id)).toBeNull();
  });

  it("retains the lease when native execution cannot prove exit", async () => {
    vi.spyOn(adapter, "start").mockImplementation(options => { starts.push(options); return { send: () => {}, stop: async () => {}, interrupt: async () => {}, setMcpServers: async () => true, resolveApproval: () => false, resolveQuestion: () => false }; });
    const session = await manager.createSession({ createdBy: "member", appIds: ["notes"] });
    await manager.workspaceAction(session.id, "prepare", { appId: "notes" }, "member-token", "member");
    await manager.postMessage(session.id, "edit", "member-token");
    const lease = (await store.readRecord(session.id))!.developmentLease;
    await expect(manager.cancelSession(session.id)).rejects.toThrow("exit cannot be confirmed");
    expect((await store.readRecord(session.id))!.developmentLease).toBe(lease);
    expect(client.activity).not.toHaveBeenCalledWith(session.id, expect.anything(), expect.objectContaining({ stopped: true }));
  });
});

it("publishes failed outcomes only after native exit and preserves failure on rename", async () => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
  await manager.postMessage(record.id, "test", "token");
  starts.at(-1)!.onEvent({ type: "error", message: "test failure" });
  await vi.waitFor(async () => expect((await manager.getSession(record.id))?.status).toBe("failed"));
  expect(client.activity).toHaveBeenCalledWith(record.id, "token", expect.objectContaining({ status: "failed", stopped: true, sequence: expect.any(Number) }));
  await manager.renameSession(record.id, "Failed review", "token");
  expect(vi.mocked(client.activity).mock.lastCall?.[2]).toMatchObject({ status: "failed", title: "Failed review" });
  await manager.postMessage(record.id, "retry", "token");
  await finish(record.id);
  const reports = vi.mocked(client.activity).mock.calls.map(call => call[2]);
  expect(reports.at(-1)).toMatchObject({ status: "idle", stopped: true });
  expect(reports.map(r => r.sequence)).toEqual([...reports.map(r => r.sequence)].sort((a, b) => a! - b!));
});


describe("external workspace pause", () => {
  const workspaceId = "b".repeat(64);
  const input = { requestId: "bdfd9e87-b51b-4907-aefd-dbf51dc82e57", expectedRevision: 3 };
  const pending = { closure: "closing", operations: [{ id: input.requestId, state: "pending" }] };
  const closed = { closure: "closed", operations: [{ id: input.requestId, state: "succeeded" }] };

  it.each(["pause", "close"])("confirms external %s with an empty roster without cancelling unrelated sessions", async kind => {
    const session = await manager.createSession({ createdBy: "admin" });
    await manager.postMessage(session.id, "unrelated work", "session-token");
    const route = `/${workspaceId}/workflow/${kind}`;
    const inspection = vi.spyOn(client, "inspection").mockImplementation(async (_credential, path) => {
      if (!path) return { workspaces: [{ id: workspaceId, owner: { kind: "external" } }] };
      if (path === route) return pending;
      if (path === route + "-confirm") return closed;
      if (path === `/${workspaceId}/participants`) return { sessions: [] };
      throw new Error("Unexpected inspection");
    });
    expect(await manager.inspectWorkspaces("operator", route, input, "admin")).toEqual(closed);
    expect(inspection.mock.calls).toEqual([["operator", route, input], ["operator"], ["operator", `/${workspaceId}/participants`], ["operator", route + "-confirm", input]]);
    expect((await manager.getSession(session.id))!.status).toBe("running");
    await finish(session.id);
  });

  it("stops hosted participants in an external allocation while leaving unrelated work running", async () => {
    const participant = await manager.createSession({ createdBy: "member" });
    await manager.postMessage(participant.id, "shared source work", "participant-token");
    const unrelated = await manager.createSession({ createdBy: "admin" });
    await manager.postMessage(unrelated.id, "other workspace", "unrelated-token");
    const route = `/${workspaceId}/workflow/pause`;
    vi.spyOn(client, "inspection").mockImplementation(async (_credential, path) => {
      if (!path) return { workspaces: [{ id: workspaceId, owner: { kind: "external" } }] };
      if (path === route) return pending;
      if (path === `/${workspaceId}/participants`) return { sessions: [
        { appId: "hosty.harness", userId: "member", sessionId: participant.id, attached: true, currentInstallation: true },
      ] };
      if (path === route + "-confirm") {
        expect((await manager.getSession(participant.id))!.status).toBe("cancelled");
        return closed;
      }
      throw new Error("Unexpected inspection");
    });
    expect(await manager.inspectWorkspaces("operator", route, input, "admin")).toEqual(closed);
    expect((await manager.getSession(unrelated.id))!.status).toBe("running");
    await finish(unrelated.id);
  });

  it("retains Core lease refusal and retries the same pause after release and coordinator restart", async () => {
    const route = `/${workspaceId}/workflow/pause`;
    let leased = true;
    const inspection = vi.spyOn(client, "inspection").mockImplementation(async (_credential, path) => {
      if (!path) return { workspaces: [{ id: workspaceId, owner: { kind: "external" } }] };
      if (path === route) return pending;
      if (path === route + "-confirm") {
        if (leased) throw new AppContextError(409, "workspace_in_use", "Activity lease retained");
        return closed;
      }
      if (path === `/${workspaceId}/participants`) return { sessions: [] };
      throw new Error("Unexpected inspection");
    });
    await expect(manager.inspectWorkspaces("operator", route, input, "admin")).rejects.toMatchObject({ code: "workspace_in_use" });
    await manager.shutdown(); manager = build(); leased = false;
    expect(await manager.inspectWorkspaces("operator", route, input, "admin")).toEqual(closed);
    expect(inspection.mock.calls.filter(([, path]) => path === route + "-confirm")).toEqual([
      ["operator", route + "-confirm", input], ["operator", route + "-confirm", input],
    ]);
    expect(client.activity).not.toHaveBeenCalled();
  });

  it.each(["missing", "unknown", "unavailable"])("does not confirm when ownership is %s", async state => {
    const route = `/${workspaceId}/workflow/pause`;
    const inspection = vi.spyOn(client, "inspection").mockImplementation(async (_credential, path) => {
      if (path === route) return pending;
      if (!path) {
        if (state === "unavailable") throw new AppContextError(403, "workspace_forbidden", "Access revoked");
        return { workspaces: state === "missing" ? [] : [{ id: workspaceId, owner: { kind: "unknown" } }] };
      }
      throw new Error("Unexpected confirmation");
    });
    await expect(manager.inspectWorkspaces("operator", route, input, "admin")).rejects.toMatchObject({
      code: state === "unavailable" ? "workspace_forbidden" : "workspace_owner_unavailable",
    });
    expect(inspection).not.toHaveBeenCalledWith("operator", route + "-confirm", input);
  });

  it("returns a completed receipt without inspecting or stopping a resumed execution", async () => {
    const inspection = vi.spyOn(client, "inspection").mockResolvedValue(closed);
    const route = `/${workspaceId}/workflow/pause`;
    expect(await manager.inspectWorkspaces("operator", route, input, "admin")).toEqual(closed);
    expect(inspection.mock.calls).toEqual([["operator", route, input]]);
  });
});

it.each(["empty", "unrelated", "full"])("prepares authorized source independently of %s app context", async selection => {
  const apps = Array.from({ length: 16 }, (_, index) => ({ id: "other-" + index }));
  vi.mocked(directory.readApps).mockResolvedValue([{ id: "notes" }, ...apps]);
  const appIds = selection === "empty" ? [] : selection === "unrelated" ? ["other-0"] : apps.map(app => app.id);
  const session = await manager.createSession({ createdBy: "admin", appIds });
  expect(await manager.workspaceAction(session.id, "prepare", { appId: "notes", requestId: "prepare-source" }, "token", "admin")).toEqual(tree);
  expect(client.call).toHaveBeenCalledWith(session.id, "token", "prepare", expect.objectContaining({ appId: "notes" }));
  expect((await manager.getSession(session.id))?.appIds).toEqual(appIds);
  expect((await manager.getSession(session.id))?.appContextRevision).toBe(0);
});
it.each(["source_unsupported", "source_unavailable", "workspace_forbidden", "installation_changed"])("preserves authoritative Core prepare refusal %s without a context prerequisite", async code => {
  const session = await manager.createSession({ createdBy: "admin" });
  vi.mocked(client.call).mockRejectedValueOnce(new AppContextError(403, code, "Core rejected this source binding"));
  await expect(manager.workspaceAction(session.id, "prepare", { appId: "notes" }, "token", "admin")).rejects.toMatchObject({ code });
  expect((await manager.getSession(session.id))?.appIds).toEqual([]);
});

it.each(["activation-apply", "execution-select"] as const)("reuses confirmed Local task exit for reviewed %s", async action => {
  const executionId = randomUUID();
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"], taskExecutionId: executionId });
  await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
  await manager.postMessage(record.id, "work", "token", [], { taskDispatch: true, clientRequestId: executionId, actorUserId: "admin" });
  const input = { workspaceId: tree.id, requestId: randomUUID(), selection: { coreSelected: false }, planDigest: "review" };
  await manager.mcpPolicy.catalog("review-fixture", "one", [{ name: "activate", inputSchema: { type: "object" } }]);
  const guard = await manager.mcpPolicy.authorize(record.id, "review-fixture", "one", "request", "activate", input, new AbortController().signal);
  vi.mocked(client.call).mockClear();
  await manager.workspaceAction(record.id, action, input, undefined, undefined, guard);
  await finish(record.id);
  // Source checkpoints can publish before the native callback revokes its deferred guard.
  // Receipt lookup crosses that callback's mutation queue before asserting final cleanup.
  await manager.messageReceipt(record.id, executionId, "admin");
  expect((await store.readRecord(record.id))!.workspaceActivation?.state).toBe("dispatched");
  expect((await manager.getSession(record.id))?.taskRun).toMatchObject({ started: true, exitConfirmed: true });
  expect(manager.hasLiveTaskRun(record.id)).toBe(false);
  expect(client.call).toHaveBeenCalledWith(record.id, "token", action, input);
  const stopped = vi.mocked(client.activity).mock.calls.flatMap((call, index) => call[2].stopped ? [index] : []);
  expect(stopped).toHaveLength(1);
  const dispatch = vi.mocked(client.call).mock.calls.findIndex(call => call[2] === action);
  expect(vi.mocked(client.activity).mock.invocationCallOrder[stopped[0]!])
    .toBeLessThan(vi.mocked(client.call).mock.invocationCallOrder[dispatch]!);
  await expect(guard()).rejects.toThrow("canceled before dispatch");
});

it.each([false, true])("retains confirmed Local task exit across lease cleanup failure (restart=%s)", async restart => {
  const executionId = randomUUID();
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"], taskExecutionId: executionId });
  await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
  await manager.postMessage(record.id, "work", "token", [], { taskDispatch: true, clientRequestId: executionId, actorUserId: "admin" });
  const leaseId = (await store.readRecord(record.id))!.developmentLease;
  expect(leaseId).toBeTruthy();
  let unavailable = true;
  vi.mocked(client.activity).mockImplementation(async (_id, _token, input) => {
    if (input.stopped && unavailable) throw new Error("Core cleanup unavailable");
    return { workspaceId: null, revision: null, stopRequested: false, state: "unbound" };
  });
  starts.at(-1)!.onEvent({ type: "result", status: "success" });
  await vi.waitFor(async () => expect((await store.readRecord(record.id))?.taskRun?.error).toBe("Core cleanup unavailable"));
  expect((await store.readRecord(record.id))?.taskRun).toMatchObject({ started: true, exitConfirmed: true });
  expect(manager.hasLiveTaskRun(record.id)).toBe(false);
  if (restart) { await manager.shutdown(); manager = build(); }
  await manager.refreshSessionCredentials(record.id, "admin", "token");
  await expect(manager.cancelSession(record.id)).rejects.toThrow("Core cleanup unavailable");
  expect((await store.readRecord(record.id))?.developmentLease).toBe(leaseId);
  unavailable = false;
  await manager.cancelSession(record.id);
  const recovered = (await store.readRecord(record.id))!;
  expect(recovered.status).toBe("cancelled");
  expect(recovered.taskRun).toEqual({ started: true, exitConfirmed: true });
  expect(recovered.developmentLease).toBeUndefined();
  expect(starts).toHaveLength(1);
});

it("binds canonical preparation to the current native conversation and retains the supplied lease", async () => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.postMessage(record.id, "work", "token");
  const leaseId = (await store.readRecord(record.id))!.developmentLease ?? "44667ea1-e980-49bb-b46d-6e7e7402c544";
  const bound = { ...tree, workspaceId: "b".repeat(64), repository: "https://github.com/example/notes" };
  const invoke = vi.spyOn(manager, "invokeCoreTool").mockResolvedValue(bound);
  const original = DevelopmentClient.prototype.call.bind(client);
  vi.mocked(client.call).mockImplementation(async (id, token, action, input) => action === "prepare"
    ? original(id, token, action, input) : action === "list" ? { workspaces: [bound] } : bound);
  const input = { taskId: record.id, leaseId, requestId: "1e3214ed-fb38-4f60-a948-3ed25f9b96dd", appId: "notes", name: "Canonical source", sourceConnections: { dependency: "reviewed-connection" } };
  await expect(manager.coordinateCoreTool(record.id, "prepare_workspace", { ...input, taskId: "another-chat" }, async () => {})).rejects.toThrow("taskId");
  const guard = vi.fn().mockResolvedValue(undefined);
  await expect(manager.coordinateCoreTool(record.id, "prepare_workspace", input, guard)).resolves.toMatchObject({ result: bound });
  await expect(manager.coordinateCoreTool(record.id, "prepare_workspace", { ...input, leaseId: "62871f36-664f-486f-a4ea-892675ca4970" }, async () => {})).rejects.toThrow("existing native lease");
  expect(invoke).toHaveBeenCalledWith(record.id, "prepare_workspace", expect.objectContaining(input), guard);
  expect((await store.readRecord(record.id))!.developmentWorkspaces).toContainEqual(bound);
});

it("retains the canonical Core transport across deferred native handover", async () => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.postMessage(record.id, "work", "token");
  const input = { appId: "notes", input: { requestId: "fcf41637-d57a-49ee-bef5-d776aaec9b1e", kind: "package" } };
  const invoke = vi.spyOn(manager, "invokeCoreTool").mockResolvedValue({ state: "accepted" });
  const original = DevelopmentClient.prototype.call.bind(client);
  vi.mocked(client.call).mockImplementation(async (id, token, action, args) => action === "execution-select"
    ? original(id, token, action, args) : action === "list" ? { workspaces: [tree] } : tree);
  const guard = vi.fn().mockResolvedValue(undefined);
  await expect(manager.coordinateCoreTool(record.id, "select_app_execution_target", input, guard)).resolves.toMatchObject({ result: { state: "queued" } });
  expect(invoke).not.toHaveBeenCalled();
  await finish(record.id);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(record.id, "select_app_execution_target", input, guard));
  expect(guard).toHaveBeenCalled();
});

it("retains a real policy review until queued canonical completion has passed native exit", async () => {
  await manager.shutdown(); manager = build(null, null, adapter, new SettingsStore(dir));
  const bound = { ...tree, workspaceId: "b".repeat(64) };
  vi.mocked(client.call).mockImplementation(async (_id, _token, action) => action === "list" ? { workspaces: [bound] } : bound);
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
  await manager.postMessage(record.id, "work", "token");
  const command = { requestId: "101c0a25-5a4f-41c3-a551-1fb43a4174d0", expectedRevision: 0 };
  const input = { input: { workspaceId: bound.workspaceId, input: command } };
  await manager.mcpPolicy.catalog("hosty:core", "core-installation", [{ name: "workflow_complete", inputSchema: { type: "object" } }]);
  await manager.mcpPolicy.update({ [JSON.stringify(["hosty:core", "workflow_complete"])]: { identity: "core-installation", mode: "ask" } });
  const review = manager.mcpPolicy.authorize(record.id, "hosty:core", "core-installation", "reviewed-completion", "workflow_complete", input, new AbortController().signal);
  await vi.waitFor(async () => expect((await store.readRecord(record.id))!.mcpPendingApprovals).toHaveLength(1));
  const approval = (await store.readRecord(record.id))!.mcpPendingApprovals![0]!;
  expect(manager.mcpPolicy.resolve(record.id, approval.id, true)).toBe(true);
  const guard = await review;
  const invoke = vi.spyOn(manager, "invokeCoreTool").mockImplementation(async (_id, _name, _input, dispatchGuard) => {
    await dispatchGuard?.(); return { state: "completed" };
  });
  const original = DevelopmentClient.prototype.call.bind(client);
  vi.mocked(client.call).mockImplementation(async (id, token, action, args) => action === "workflow-complete"
    ? original(id, token, action, args) : action === "list" ? { workspaces: [bound] } : bound);
  await expect(manager.coordinateCoreTool(record.id, "workflow_complete", input, guard)).resolves.toMatchObject({ result: { state: "queued" } });
  expect(invoke).not.toHaveBeenCalled();
  await finish(record.id);
  await vi.waitFor(async () => expect((await store.readRecord(record.id))!.workflowCompletion).toBeUndefined());
  expect(invoke).toHaveBeenCalledWith(record.id, "workflow_complete", input, guard);
});

describe("deferred canonical review with a registered Core proxy", () => {
  async function queued(kind: "return" | "selection" | "completion", revoke?: "provider" | "catalog" | "abort" | "authority", answer?: { suggestions: boolean; stop?: boolean }) {
    await manager.shutdown();
    const proxy = new McpProxy(async () => ({ token: "fixture-only", expiresAtMs: Date.now() + 60_000 }));
    manager = build(proxy);
    const bound = { ...tree, workspaceId: "b".repeat(64) };
    const original = DevelopmentClient.prototype.call.bind(client);
    vi.mocked(client.call).mockImplementation(async (id, token, action, input) =>
      ["activation-return", "execution-select", "workflow-complete"].includes(action) ? original(id, token, action, input)
        : action === "list" ? { workspaces: [bound] } : bound);
    const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
    await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
    await manager.postMessage(record.id, "work", "token", [], { promptSuggestions: answer?.suggestions });
    if (answer) expect(starts.at(-1)?.promptSuggestions).toBe(answer.suggestions);
    const routeKey = proxy.register(record.id, [{ appId: "hosty:core", url: "http://core.test/api/mcp" }]);
    const name = kind === "return" ? "workspace_activation" : kind === "selection" ? "select_app_execution_target" : "workflow_complete";
    const requestId = randomUUID();
    const input = kind === "return" ? { workspaceId: bound.workspaceId, kind: "return", input: {
      activationId: randomUUID(), return: { requestId, apps: [], core: true, acceptDataChanges: true },
    } } : kind === "selection" ? { appId: "notes", input: { requestId, kind: "package" } }
      : { input: { workspaceId: bound.workspaceId, input: { requestId, expectedRevision: 0 } } };
    const tools = [{ name, inputSchema: { type: "object" } }, { name: "unrelated_read", inputSchema: { type: "object" } }];
    await manager.mcpPolicy.catalog("hosty:core", "core-installation", tools);
    const unrelated = await manager.mcpPolicy.authorize(record.id, "hosty:core", "core-installation", "other-request", "unrelated_read", {}, new AbortController().signal);
    const abort = new AbortController();
    const guard = await manager.mcpPolicy.authorize(record.id, "hosty:core", "core-installation", "reviewed-request", name, input, abort.signal);
    const admitted = vi.fn();
    const invoke = vi.spyOn(manager, "invokeCoreTool").mockImplementation(async (_id, _name, _input, dispatchGuard) => {
      await dispatchGuard?.();
      await expect(unrelated()).rejects.toThrow("canceled before dispatch");
      const response = { writeHead: vi.fn(), end: vi.fn() };
      await proxy.handle({ method: "POST", socket: { remoteAddress: "127.0.0.1" }, headers: { authorization: `Bearer ${routeKey}` } } as never, response as never,
        `/internal/mcp/${record.id}/hosty%3Acore`);
      expect(response.writeHead.mock.calls[0]?.[0]).toBe(401);
      if (revoke === "authority") throw new AppContextError(403, "mcp_access_denied", "Current Core authority was revoked");
      admitted();
      return { state: kind === "completion" ? "completed" : "accepted" };
    });
    await expect(manager.coordinateCoreTool(record.id, name, input, guard)).resolves.toMatchObject({ result: {
      state: "queued", ...(kind === "completion" ? {} : { requestId }),
    } });
    expect(invoke).not.toHaveBeenCalled();
    if (revoke === "provider") manager.mcpPolicy.cancel(record.id, "hosty:core");
    if (revoke === "catalog") await manager.mcpPolicy.catalog("hosty:core", "replacement-installation", tools);
    if (revoke === "abort") abort.abort();
    if (answer) {
      const emit = async (event: HarnessEvent) => { starts.at(-1)!.onEvent(event); await (manager as unknown as { serialize(id: string, action: () => Promise<void>): Promise<void> }).serialize(record.id, async () => {}); };
      await emit({ type: "answer_complete" });
      expect((await store.readRecord(record.id))!.status).toBe("suggesting");
      expect((await store.readRecord(record.id))!.developmentLease).toBeTruthy();
      expect(invoke).not.toHaveBeenCalled();
      await expect(unrelated()).rejects.toThrow("canceled before dispatch");
      const response = { writeHead: vi.fn(), end: vi.fn() };
      await proxy.handle({ method: "POST", socket: { remoteAddress: "127.0.0.1" }, headers: { authorization: `Bearer ${routeKey}` } } as never, response as never,
        `/internal/mcp/${record.id}/hosty%3Acore`);
      expect(response.writeHead.mock.calls[0]?.[0]).toBe(401);
      if (answer.stop) await manager.cancelSession(record.id);
      else if (answer.suggestions) await emit({ type: "prompt_suggestion", text: "Continue?" });
      await emit({ type: "result", status: "success" });
      expect((await store.readRecord(record.id))!.status).toBe("idle");
    } else await finish(record.id);
    await vi.waitFor(async () => {
      const saved = (await store.readRecord(record.id))!;
      expect(kind === "completion" ? saved.workflowCompletion?.state : saved.workspaceActivation?.state).not.toBe("queued");
    });
    const saved = (await store.readRecord(record.id))!;
    if (revoke || answer?.stop) {
      expect(kind === "completion" ? saved.workflowCompletion?.state : saved.workspaceActivation?.state).toBe("blocked");
      if (revoke === "authority") {
        expect(invoke).toHaveBeenCalledOnce();
        expect(saved.workspaceActivation?.error).toBe("Current Core authority was revoked");
      } else if (kind === "completion") expect(invoke).toHaveBeenCalledOnce(); // Its captured transport rechecks the guard before admission.
      else expect(invoke).not.toHaveBeenCalled();
      expect(admitted).not.toHaveBeenCalled();
    } else {
      if (kind === "completion") expect(saved.workflowCompletion).toBeUndefined();
      else expect(saved.workspaceActivation?.state).toBe("dispatched");
      expect(invoke).toHaveBeenCalledExactlyOnceWith(record.id, name, input, guard);
      expect(admitted).toHaveBeenCalledOnce();
    }
    await expect(guard()).rejects.toThrow("canceled before dispatch");
    await expect(unrelated()).rejects.toThrow("canceled before dispatch");
  }

  it.each(["return", "selection", "completion"] as const)("hands off only the reviewed %s after native exit and revokes routes and reviews afterward", kind => queued(kind));
  it.each(["provider", "catalog", "abort", "authority"] as const)("keeps %s revocation effective for a deferred Return", revoke => queued("return", revoke));
  it.each(["return", "selection", "completion"] as const)("retains the reviewed %s through answer completion and suggestion collection", kind => queued(kind, undefined, { suggestions: true }));
  it("retains reviewed Return when suggestions are disabled before answer completion", () => queued("return", undefined, { suggestions: false }));
  it("does not restore a revoked Return at answer completion", () => queued("return", "provider", { suggestions: true }));
  it.each(["return", "completion"] as const)("cancels reviewed %s when the operator stops suggestion collection", kind => queued(kind, undefined, { suggestions: true, stop: true }));
});

describe("deferred operations at task boundaries", () => {
  const cases = (["return", "completion"] as const).flatMap(kind => (["canonical", "alias"] as const)
    .flatMap(transport => (["armed", "resuming"] as const).map(state => ({ kind, transport, state }))));
  it.each(cases)("rechecks the $state boundary before a queued $transport $kind dispatch", async ({ kind, transport, state }) => {
    await manager.shutdown();
    const proxy = new McpProxy(async () => ({ token: "fixture-only", expiresAtMs: Date.now() + 60_000 }));
    manager = build(proxy);
    const bound = { ...tree, workspaceId: "b".repeat(64) };
    vi.mocked(client.call).mockImplementation(async (_id, _token, action) => action === "list" ? { workspaces: [bound] } : bound);
    const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
    await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
    await manager.postMessage(record.id, "work", "token", [], { promptSuggestions: true });
    proxy.register(record.id, [{ appId: "hosty:core", url: "http://core.test/api/mcp" }]);
    const name = kind === "return" ? "workspace_activation" : "workflow_complete";
    const action = kind === "return" ? "activation-return" : "workflow-complete";
    const requestId = randomUUID();
    const command = kind === "return" ? { workspaceId: bound.workspaceId, activationId: randomUUID(),
      return: { requestId, apps: [], core: true, acceptDataChanges: true } } : { requestId, expectedRevision: 0 };
    const input = kind === "return" ? { workspaceId: bound.workspaceId, kind: "return", input: {
      activationId: command.activationId, return: command.return,
    } } : { input: { workspaceId: bound.workspaceId, input: command } };
    await manager.mcpPolicy.catalog("hosty:core", "core-installation", [{ name, inputSchema: { type: "object" } }]);
    const guard = await manager.mcpPolicy.authorize(record.id, "hosty:core", "core-installation", "reviewed-request", name, input, new AbortController().signal);
    const dispatch = vi.fn(async () => { await guard(); return { state: "accepted" }; });
    const original = DevelopmentClient.prototype.call.bind(client);
    vi.mocked(client.call).mockImplementation(async (id, token, operation, args) => operation === action
      ? transport === "canonical" ? original(id, token, operation, args) : dispatch()
      : operation === "list" ? { workspaces: [bound] } : bound);
    const invoke = vi.spyOn(manager, "invokeCoreTool").mockImplementation(dispatch);
    if (transport === "canonical")
      await expect(manager.coordinateCoreTool(record.id, name, input, guard)).resolves.toMatchObject({ result: { state: "queued" } });
    else await expect(manager.workspaceAction(record.id, action, command, undefined, undefined, guard)).resolves.toMatchObject({ state: "queued" });
    expect(dispatch).not.toHaveBeenCalled();

    // Arm the boundary after review/queueing, before an ordinary result wins the parking race.
    const retained = (await manager.getSession(record.id))!;
    retained.taskBarrier = { id: randomUUID(), kind: "child_wait", generation: 1, owner: "admin", snapshot: "fixture-configuration",
      runId: randomUUID(), state: "armed", commandId: randomUUID(), origin: "coordinator" };
    await store.saveRecord(retained);
    if (state === "resuming") {
      // Seed the retained continuation state in this isolated fixture; its tools remain allowed.
      const resumed = (await manager.getSession(record.id))!;
      resumed.taskBarrier!.state = "resuming";
      await store.saveRecord(resumed);
    }
    const emit = async (event: HarnessEvent) => { starts.at(-1)!.onEvent(event); await (manager as unknown as { serialize(id: string, action: () => Promise<void>): Promise<void> }).serialize(record.id, async () => {}); };
    await emit({ type: "answer_complete" });
    expect((await store.readRecord(record.id))!.status).toBe("suggesting");
    expect(dispatch).not.toHaveBeenCalled();
    await emit({ type: "result", status: "success" });
    const saved = (await store.readRecord(record.id))!;
    expect(saved.status).toBe("idle");
    expect(saved.taskBarrier?.state).toBe(state);
    const queued = kind === "return" ? saved.workspaceActivation : saved.workflowCompletion;
    if (state === "armed") {
      expect(queued).toMatchObject({ state: "blocked", error: "Yield at the retained task boundary before more tool dispatch." });
      expect(dispatch).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    } else {
      expect(dispatch).toHaveBeenCalledOnce();
      if (kind === "return") expect(queued?.state).toBe("dispatched");
      else expect(queued).toBeUndefined();
    }
    await expect(guard()).rejects.toThrow("canceled before dispatch");
  });
});


it("resumes the same message and session after a partial workspace lease refusal without restarting Harness", async () => {
  const record = await manager.createSession({ createdBy: "admin", appIds: ["notes"] });
  await manager.workspaceAction(record.id, "prepare", { appId: "notes" }, "token", "admin");
  const second = { ...tree, id: "b".repeat(64), path: "/owned/second-worktree" };
  const acquired = new Map<string, string>();
  let transitionPending = true;
  vi.mocked(client.call).mockImplementation(async (_id, _token, action, input) => {
    if (action === "list") return { workspaces: [tree, second] };
    if (action === "lease") {
      if (input.workspaceId === second.id && transitionPending)
        throw new AppContextError(409, "workspace_in_use", "Recover the pending app transition before starting writers.");
      acquired.set(String(input.workspaceId), String(input.leaseId));
    }
    return tree;
  });
  const request = { actorUserId: "admin", clientRequestId: randomUUID() };
  await expect(manager.postMessage(record.id, "Continue the retained work", "token", [], request))
    .rejects.toMatchObject({ code: "workspace_in_use" });
  const refused = (await store.readRecord(record.id))!;
  expect(refused.developmentLeaseState).toBe("admitting");
  expect(acquired.get(tree.id)).toBe(refused.developmentLease);
  expect(acquired.has(second.id)).toBe(false);
  expect(starts).toHaveLength(0);
  expect(sent).toHaveLength(0);
  expect((await store.readEvents(record.id)).filter(event => event.type === "user_message")).toHaveLength(0);
  await expect(manager.messageReceipt(record.id, request.clientRequestId, "admin"))
    .rejects.toMatchObject({ status: 404, code: "message_request_not_found" });
  // Core Return has completed; the same serialized request reuses its exact activity lease.
  transitionPending = false;
  await expect(manager.postMessage(record.id, "Continue the retained work", "token", [], request)).resolves.toMatchObject({ state: "accepted" });
  expect(new Set(acquired.values())).toEqual(new Set([refused.developmentLease]));
  await expect(manager.postMessage(record.id, "Continue the retained work", "token", [], request)).resolves.toMatchObject({ state: "accepted" });
  expect(starts).toHaveLength(1);
  expect(sent).toHaveLength(1);
  expect((await store.readEvents(record.id)).filter(event => event.type === "user_message")).toHaveLength(1);
  await finish(record.id);
});
