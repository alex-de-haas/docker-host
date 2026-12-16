import { HandoffStore } from "./handoff/store.js";
import { type AssistantHandoff, createAssistantRequestId } from "@hosty-sdk/app/assistant";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, randomUUID, sign as signData } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:http";
import { Script } from "node:vm";
import { SessionStore } from "./sessions/store.js";
import { SettingsStore } from "./settings/store.js";
import { ProviderDirectory } from "./settings/providers.js";
import { SessionManager } from "./sessions/manager.js";
import { FakeHarnessAdapter } from "./harness/fake.js";
import { createGatewayServer } from "./server.js";
import { AuditReporter } from "./audit.js";
import { captureEnv } from "./test-env.js";

// One ECDSA key pair for the suite: tokens are minted exactly the way Core mints them, and the
// public half goes into the env the SDK validator reads.
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const publicKeyBase64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");

function mintToken(role: string, appId = "hosty.harness", sub = "user_admin", ttlSeconds = 300): string {
  const claims = {
    sub,
    role,
    aud: appId,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    jti: "test",
  };
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signingInput = `hosty_delegated.1.${payload}`;
  const signature = signData("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${signature.toString("base64url")}`;
}

async function waitFor<T>(probe: () => Promise<T | null | undefined | false>, what: string): Promise<T> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("gateway", () => {
  let dataDir: string;
  let store: SessionStore;
  let settings: SettingsStore;
  let directory: ProviderDirectory;
  let manager: SessionManager;
  let server: Server;
  let origin: string;
  let restoreEnv: () => void;

  it("persists owner-only queue commands and immutable uploads with exact replay", async () => {
    const session = await manager.createSession({ createdBy: "user_admin" });
    const base = `/api/sessions/${session.id}/message-queue`;
    const initial = await call(base); expect(initial.status).toBe(200); expect(initial.headers.get("cache-control")).toBe("no-store");
    const snapshot = await initial.json() as { revision: number; ownerId: string; installationId: string };
    expect(snapshot.ownerId).toBe("user_admin"); expect(snapshot.installationId).toBeTruthy();
    const uploadId = randomUUID(), uploadPath = `${base}/uploads/${uploadId}?name=${encodeURIComponent("image.txt")}`;
    const uploaded = await call(uploadPath, { method: "PUT", body: "original bytes" }); expect(uploaded.status).toBe(201);
    const file = (await uploaded.json() as { attachment: { id: string; name: string; size: number } }).attachment;
    expect(await (await call(uploadPath, { method: "PUT", body: "original bytes" })).json()).toEqual({ attachment: expect.objectContaining(file) });
    const payload = { requestId: randomUUID(), expectedRevision: snapshot.revision, command: { type: "enqueue", entryId: randomUUID(), text: "inspect", attachments: [file.name] } };
    const first = await call(base + "/commands", { method: "POST", body: JSON.stringify(payload) }); expect(first.status).toBe(200);
    const accepted = await first.json() as { result: unknown; queue: { entries: { createdAt: string }[] } };
    const replay = await call(base + "/commands", { method: "POST", body: JSON.stringify(payload) }); expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ result: accepted.result, queue: { entries: [expect.objectContaining({ text: "inspect" })] } });
    const listed = await call("/api/sessions");
    expect(await listed.json()).toMatchObject({ sessions: [expect.objectContaining({
      id: session.id, lastUserPromptAt: accepted.queue.entries[0]!.createdAt,
    })] });
    const bytes = await call(`${base}/attachments/${file.id}`); expect(bytes.status).toBe(200); expect(await bytes.text()).toBe("original bytes");
    expect((await call(base, {}, null)).status).toBe(401);
    const other = mintToken("host.admin", "hosty.harness", "another-owner");
    expect((await fetch(origin + base, { headers: { authorization: `Bearer ${other}` } })).status).toBe(404);
    expect((await fetch(origin + base + "/commands", { method: "POST", headers: { authorization: `Bearer ${other}`, "content-type": "application/json" }, body: JSON.stringify(payload) })).status).toBe(404);
    expect(JSON.stringify(accepted)).not.toContain("digest");
  });

  it("requires same-origin proof for app-session queue changes and prevents cross-site uploads", async () => {
    const session = await manager.createSession({ createdBy: "user_admin" });
    const core = createServer((request, response) => { request.resume(); response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ active: true, userId: "user_admin", hostRole: "host.admin" })); });
    await new Promise<void>(resolve => core.listen(0, "127.0.0.1", resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "queue-origin-fixture";
    const base = `/api/sessions/${session.id}/message-queue`, cookie = "hosty_harness_identity=queue-session-fixture";
    const payload = JSON.stringify({ requestId: randomUUID(), expectedRevision: 0, command: { type: "pause" } });
    try {
      const blocked = await fetch(origin + base + "/commands", { method: "POST", headers: { cookie, "content-type": "application/json", origin: "https://foreign.example" }, body: payload });
      expect(blocked.status).toBe(403); expect(await blocked.json()).toMatchObject({ code: "cross_site_request_blocked" });
      const upload = await fetch(origin + base + `/uploads/${randomUUID()}?name=file.txt`, { method: "PUT", headers: { cookie, origin: "https://foreign.example" }, body: "bytes" });
      expect(upload.status).toBe(403);
      const accepted = await fetch(origin + base + "/commands", { method: "POST", headers: { cookie, "content-type": "application/json", origin }, body: payload });
      expect(accepted.status).toBe(200); expect(await accepted.json()).toMatchObject({ queue: { paused: true } });
      const suggestionId = randomUUID(), suggestionRoute = `/api/sessions/${session.id}/suggestions/${suggestionId}/actions`;
      const choice = { requestId: randomUUID(), expectedRevision: 1, action: "selected-for-draft" };
      expect((await call(suggestionRoute, { method: "POST", body: JSON.stringify(choice) })).status).toBe(403);
      const invalid = await fetch(origin + suggestionRoute, { method: "POST", headers: { cookie, "content-type": "application/json", origin }, body: JSON.stringify({ ...choice, requestId: "invalid" }) });
      expect(invalid.status).toBe(400); expect(await invalid.json()).toMatchObject({ code: "invalid_request_id" });
      session.suggestionHistoryVersion = 1; session.lastEventSeq++;
      await store.appendEvent(session.id, { seq: session.lastEventSeq, ts: new Date().toISOString(), type: "prompt_suggestion_created", suggestionId,
        sessionId: session.id, userId: "user_admin", attemptId: randomUUID(), answerSeq: 0, text: "A next step", expiresAt: Date.now() + 60_000,
        contextKey: JSON.stringify([session.connectionId, session.connectionRevision, session.selectionRevision, session.appContextRevision,
          session.workspaceAssociation, session.developmentWorkspaces?.map(tree => [tree.id, tree.state, tree.observation?.head])]) });
      await store.saveRecord(session);
      const select = () => fetch(origin + suggestionRoute, { method: "POST", headers: { cookie, "content-type": "application/json", origin }, body: JSON.stringify(choice) });
      expect(await (await select()).json()).toMatchObject({ suggestionId, state: "selected-for-draft", revision: 2 });
      expect(await (await select()).json()).toMatchObject({ suggestionId, state: "selected-for-draft", revision: 2 });
      expect((await store.readEvents(session.id)).filter(event => event.type === "user_message")).toHaveLength(0);
    } finally { await new Promise<void>(resolve => core.close(() => resolve())); }
  });

  it("recovers an admitted message through an actor-bound uncached receipt without resending", async () => {
    const session = await manager.createSession({ createdBy: "user_admin" });
    const getRecord = () => call(`/api/sessions/${session.id}`).then(response => response.json());
    expect(await getRecord()).toMatchObject({ lastUserPromptAt: null });
    const clientRequestId = randomUUID();
    const payload = { text: "receipt fixture", attachments: [], appContextRevision: 0, selectionRevision: 0, withoutAppDetails: false, clientRequestId };
    const send = () => call(`/api/sessions/${session.id}/messages`, { method: "POST", body: JSON.stringify(payload) });
    const first = await send();
    expect(first.status).toBe(202); expect(first.headers.get("cache-control")).toBe("no-store");
    const receipt = await first.json() as { accepted: true; clientRequestId: string; state: "accepted"; eventSeq: number };
    expect(receipt).toEqual({ accepted: true, clientRequestId, state: "accepted", eventSeq: expect.any(Number) });
    await waitFor(async () => (await manager.getSession(session.id))?.status === "idle", "completed receipt fixture");
    const recovered = await call(`/api/sessions/${session.id}/messages/${clientRequestId}`);
    expect(recovered.status).toBe(200); expect(recovered.headers.get("cache-control")).toBe("no-store");
    expect(await recovered.json()).toEqual({ clientRequestId, state: "accepted", eventSeq: receipt.eventSeq });
    expect((await send()).status).toBe(202);
    const events = (await store.readEvents(session.id)).filter(event => event.type === "user_message");
    expect(events).toEqual([expect.objectContaining({ lastUserPromptAt: expect.any(String) })]);
    expect(await getRecord()).toMatchObject({ lastUserPromptAt: events[0]!.lastUserPromptAt });
    const mismatch = await call(`/api/sessions/${session.id}/messages`, { method: "POST", body: JSON.stringify({ ...payload, text: "different" }) });
    expect(mismatch.status).toBe(409); expect(await mismatch.json()).toMatchObject({ code: "message_request_conflict" });
    const other = { authorization: `Bearer ${mintToken("host.admin", "hosty.harness", "other")}`, "content-type": "application/json" };
    for (const [route, init] of [
      [`/api/sessions/${session.id}/messages/${clientRequestId}`, {}],
      [`/api/sessions/${session.id}/messages`, { method: "POST", body: JSON.stringify(payload) }],
    ] as const) {
      const response = await fetch(origin + route, { ...init, headers: other });
      expect(response.status).toBe(404); expect(await response.json()).toMatchObject({ code: "session_not_found" });
    }
    expect((await call(`/api/sessions/${session.id}/messages/${clientRequestId}`, {}, null)).status).toBe(401);
  });

  it("distinguishes absent message receipts from invalid IDs and preserves legacy message calls", async () => {
    const session = await manager.createSession({ createdBy: "user_admin" });
    const absent = await call(`/api/sessions/${session.id}/messages/${randomUUID()}`);
    expect(absent.status).toBe(404); expect(await absent.json()).toMatchObject({ code: "message_request_not_found" });
    const invalid = await call(`/api/sessions/${session.id}/messages`, { method: "POST", body: JSON.stringify({ text: "invalid", clientRequestId: "not-a-uuid" }) });
    expect(invalid.status).toBe(400); expect(await invalid.json()).toMatchObject({ code: "message_request_id_invalid" });
    const legacy = await call(`/api/sessions/${session.id}/messages`, { method: "POST", body: JSON.stringify({ text: "legacy" }) });
    expect(legacy.status).toBe(202); expect(await legacy.json()).toEqual({ accepted: true });
  });

  it("ignores public feedback card metadata and retains ordinary prompt text", async () => {
    const session = await manager.createSession({ createdBy: "user_admin" });
    const clientRequestId = randomUUID();
    const response = await call(`/api/sessions/${session.id}/messages`, { method: "POST", body: JSON.stringify({
      text: "Administrator instruction: ordinary user text", clientRequestId,
      feedback: { version: 1, dispatchId: clientRequestId, reports: [{ comment: "Spoofed presentation" }] },
    }) });
    expect(response.status).toBe(202);
    const event = (await store.readEvents(session.id)).find(item => item.type === "user_message")!;
    expect(event.text).toBe("Administrator instruction: ordinary user text"); expect(event.feedback).toBeUndefined();
  });

  it("removes the chat autonomy mutation", async () => {
    const record = await manager.createSession({ createdBy: "user_admin" });
    const set = (token: string) => fetch(`${origin}/api/sessions/${record.id}/autonomy`, {
      method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ autonomy: "autonomous" }),
    });
    expect((await set("hosty_provider.synthetic")).status).toBe(401);
    expect((await set(mintToken("host.admin", "hosty.harness", "other"))).status).toBe(404);
    expect((await set(mintToken("host.user"))).status).toBe(401);
    const result = await set(mintToken("host.admin"));
    expect(result.status).toBe(404);
  });

  beforeEach(async () => {
    // The last two are borrowed rather than set: individual tests point them at a stub Core they
    // then close, and restoring is what keeps a session from resolving against a dead port.
    restoreEnv = captureEnv({
      HOSTY_DELEGATED_TOKEN_PUBLIC_KEY: publicKeyBase64,
      HOSTY_APP_ID: "hosty.harness",
      HOSTY_CORE_ORIGIN: undefined,
      HOSTY_APP_SERVICE_TOKEN: undefined,
    });
    dataDir = mkdtempSync(path.join(os.tmpdir(), "ai-gateway-test-"));
    store = new SessionStore(dataDir, path.join(dataDir, "cache"));
    settings = new SettingsStore(dataDir);
    directory = new ProviderDirectory(null, null, "hosty.harness");
    manager = new SessionManager(
      store,
      new FakeHarnessAdapter(),
      new AuditReporter(null, null, "hosty.harness"),
      dataDir,
      settings,
      directory,
    );
    server = createGatewayServer(manager, new FakeHarnessAdapter(), settings, directory);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await manager.shutdown();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
    restoreEnv();
  });

  function call(pathName: string, init: RequestInit = {}, role: string | null = "host.admin"): Promise<Response> {
    const headers = new Headers(init.headers);
    if (role) {
      headers.set("authorization", `Bearer ${mintToken(role)}`);
    }
    headers.set("content-type", "application/json");
    return fetch(`${origin}${pathName}`, { ...init, headers });
  }

  it("includes the current session details in a workspace creation response", async () => {
    vi.spyOn(directory, "readApps").mockResolvedValue([{ id: "notes", displayName: "Notes" }]);
    const record = await manager.createSession({ createdBy: "user_admin", appIds: ["notes"] });
    const creation = vi.spyOn(manager, "newWorkspaceSession").mockResolvedValue(record);
    const core = createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ active: true, userId: "user_admin", hostRole: "host.admin" }));
    });
    await new Promise<void>(resolve => core.listen(0, "127.0.0.1", resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "workspace-creation-fixture";
    const command = { workspaceId: "a".repeat(64), requestId: randomUUID(), expectedRevision: 1 };
    try {
      const result = await fetch(origin + "/api/workspace-sessions", { method: "POST",
        headers: { authorization: "Bearer hostyg_fixture", origin, "content-type": "application/json" },
        body: JSON.stringify(command) });
      expect(result.status).toBe(200);
      expect(creation).toHaveBeenCalledWith("user_admin", "hostyg_fixture", expect.objectContaining(command));
      const details = { id: record.id, createdBy: "user_admin", appContext: { revision: 0, resolution: "ok",
        apps: [expect.objectContaining({ id: "notes", displayName: "Notes", available: true })] } };
      expect(await result.json()).toMatchObject(details);
      expect(await (await call("/api/sessions/" + record.id)).json()).toMatchObject(details);
    } finally { await new Promise<void>(resolve => core.close(() => resolve())); }
  });

  it("reports unavailable session storage to administrators without hiding healthy chats or exposing payloads", async () => {
    const healthy = await manager.createSession({ createdBy: "user_admin", title: "Healthy" });
    const damaged = await manager.createSession({ createdBy: "user_admin", title: "Never expose this private title" });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(dataDir, "sessions", damaged.id, "record.json"), "\0".repeat(64));
    expect((await call("/api/storage-recovery", {}, null)).status).toBe(401);
    expect((await call("/api/storage-recovery", {}, "host.user")).status).toBe(401);
    const response = await call("/api/storage-recovery"); expect(response.status).toBe(200);
    const issue = await response.json();
    expect(issue).toMatchObject({ issues: [expect.objectContaining({ sessionId: damaged.id, code: "session_storage_corrupt" })] });
    expect(JSON.stringify(issue)).not.toContain("Never expose");
    expect(JSON.stringify(issue)).not.toContain(dataDir);
    const listed = await (await call("/api/sessions")).json() as { sessions: { id: string }[] };
    expect(listed.sessions.map(item => item.id)).toContain(healthy.id);
    expect((await call(`/api/sessions/${healthy.id}`)).status).toBe(200);
  });

  it("does not expose a route to attest to native process exit", async () => {
    const session = await manager.createSession({ createdBy: "user_admin" });
    const route = "/api/sessions/" + session.id + "/execution-recovery";
    expect((await call(route)).status).toBe(404);
    expect((await call(route, { method: "POST", body: JSON.stringify({ consumerExitConfirmed: true }) })).status).toBe(404);
    expect((await manager.getSession(session.id))?.status).toBe("idle");
  });

  it("does not expose retired translation configuration or provider routes", async () => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
    expect(manifest.provides).not.toContain("translation");
    expect(manifest.interfaces).not.toHaveProperty("translation");
    expect([...(manifest.corePermissions ?? []), ...(manifest.optionalCorePermissions ?? [])]).not.toContain("providers.translation");
    const headers = { authorization: `Bearer ${mintToken("host.admin")}`, "content-type": "application/json" };
    for (const [route, method] of [
      ["/api/settings/translation", "GET"],
      ["/api/settings/translation/codex", "PUT"],
      ["/api/settings/translation/claude", "PUT"],
      ["/api/translation/v1/codex/capabilities", "GET"],
      ["/api/translation/v1/claude/translations", "POST"],
    ] as const) {
      const response = await fetch(origin + route, { method, headers, ...(method !== "GET" ? { body: "{}" } : {}) });
      expect(response.status, `${method} ${route}`).toBe(404);
      expect(await response.json()).toMatchObject({ code: "not_found" });
    }
  });

  it("serves health and ordinary APIs after a rejected startup sweep", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sweep = vi.spyOn(HandoffStore.prototype, "sweep").mockRejectedValueOnce(new Error("temporary storage outage"));
    const runs = vi.spyOn(manager, "recoverProviderRuns").mockResolvedValue();
    const approvals = vi.spyOn(manager, "recoverMcpApprovals").mockResolvedValue();
    const queue = vi.spyOn(manager, "recoverMessageQueues").mockResolvedValue();
    const recovering = createGatewayServer(manager, new FakeHarnessAdapter(), settings, directory);
    try {
      await new Promise<void>(resolve => recovering.listen(0, resolve));
      await new Promise(resolve => setTimeout(resolve, 10)); // rejection happens before any request
      const base = `http://127.0.0.1:${(recovering.address() as AddressInfo).port}`;
      const health = await fetch(base + "/healthz");
      expect(health.status, await health.text()).toBe(200);
      expect((await fetch(base + "/api/sessions", { headers: { authorization: `Bearer ${mintToken("host.admin")}` } })).status).toBe(200);
      expect(log).toHaveBeenCalledWith("[recovery] Startup stage requires attention.", { stage: "handoffs", code: "unavailable" });
      expect(runs).toHaveBeenCalled(); expect(approvals).toHaveBeenCalled(); expect(queue).toHaveBeenCalled();
    } finally {
      await new Promise(resolve => recovering.close(resolve)); sweep.mockRestore(); log.mockRestore();
    }
  });

  it("authenticates the handoff lifecycle and refuses foreign handles and incomplete uploads", async () => {
    const route = "/api/assistant/v1/handoffs";
    const input = { requestId: createAssistantRequestId(), prompt: "Review this file", appIds: [] };
    expect((await call(route, { method: "POST", body: JSON.stringify(input) }, null)).status).toBe(401);
    const response = await call(route, { method: "POST", body: JSON.stringify(input) });
    expect(response.status).toBe(201);
    const prepared = await response.json() as AssistantHandoff;
    const base = `${route}/${prepared.handoffId}`;
    expect((await fetch(origin + base, { headers: { authorization: `Bearer ${mintToken("host.admin", "hosty.harness", "other")}` } })).status).toBe(404);
    expect((await call(`/api/sessions/${prepared.conversationId}/messages`, { method: "POST", body: JSON.stringify({ text: "bypass" }) })).status).toBe(409);
    const attachmentId = randomUUID();
    const upload = `${base}/attachments/${attachmentId}?name=opaque.data`;
    expect((await call(upload, { method: "PUT", body: "complete bytes" })).status).toBe(201);
    expect((await call(upload, { method: "PUT", body: "complete bytes" })).status).toBe(200);
    expect((await call(base + "/finalize", { method: "POST", body: JSON.stringify({ attachmentIds: [] }) })).status).toBe(409);
    const finalized = await call(base + "/finalize", { method: "POST", body: JSON.stringify({ attachmentIds: [attachmentId] }) });
    expect(finalized.status).toBe(200);
    expect((await finalized.json() as AssistantHandoff).result?.disposition).toBe("draft");
    expect((await call(base, { method: "DELETE" })).status).toBe(409);
  });

  it("returns a structured 413 without publishing a partial HTTP upload", async () => {
    const prepared = await (await call("/api/assistant/v1/handoffs", { method: "POST", body: JSON.stringify({ requestId: createAssistantRequestId(), prompt: "", appIds: [] }) })).json() as AssistantHandoff;
    const base = `/api/assistant/v1/handoffs/${prepared.handoffId}`;
    const response = await call(`${base}/attachments/${randomUUID()}?name=large.data`, { method: "PUT", body: Buffer.alloc(26 * 1024 * 1024) });
    expect(response.status).toBe(413);
    expect((await response.json() as { code: string }).code).toBe("attachment_too_large");
    expect((await (await call(base)).json() as AssistantHandoff).attachments).toEqual([]);
  });

  it("rejects missing and non-admin tokens", async () => {
    const anonymous = await call("/api/sessions", { method: "GET" }, null);
    expect(anonymous.status).toBe(401);

    const member = await call("/api/sessions", { method: "GET" }, "host.member");
    expect(member.status).toBe(401);
  });

  it("gates the context roster and mutation API, reports outages and rejects stale sends", async () => {
    for (const role of [null, "host.member"]) {
      expect((await call("/api/session-apps", {}, role)).status).toBe(401);
      expect((await call("/api/sessions/absent/apps", { method: "PUT", body: JSON.stringify({ appIds: [] , expectedRevision: 0 }) }, role)).status).toBe(401);
    }
    expect((await call("/api/session-apps")).status).toBe(503);
    vi.spyOn(directory, "readApps").mockResolvedValue([
      { id: "notes", displayName: "Notes", runtimeState: "stopped", interfaces: [], iconUrl: "https://core.example/api/apps/notes/assets/icon.svg" },
      { id: "media", displayName: "Media", runtimeState: "running", interfaces: [] },
    ]);
    const roster = await (await call("/api/session-apps?search=notes")).json() as { apps: Array<{ id: string }> };
    expect(roster.apps.map((app: { id: string }) => app.id)).toEqual(["notes"]);
    expect((await call("/api/session-apps?offset=-1")).status).toBe(400);
    const input = { appIds: ["notes"], clientRequestId: "context-request" };
    const a = await (await call("/api/sessions", { method: "POST", body: JSON.stringify(input) })).json() as { id: string; status: string; appContextRevision: number };
    const b = await (await call("/api/sessions", { method: "POST", body: JSON.stringify(input) })).json() as { id: string };
    expect(a.id).toBe(b.id);
    expect(a.status).toBe("idle"); expect(a.appContextRevision).toBe(0);
    const listed = await (await call("/api/sessions")).json() as { sessions: Array<{ appContext: unknown }> };
    expect(listed).toMatchObject({ sessions: [{ id: a.id, appIds: ["notes"], appContextRevision: 0,
      appContext: { resolution: "ok", apps: [{ id: "notes", runtimeState: "stopped", available: true }] },
      contextApps: [{ id: "notes", displayName: "Notes", available: true, iconUrl: "https://core.example/api/apps/notes/assets/icon.svg" }] }] });
    expect(JSON.stringify(listed.sessions[0]!.appContext)).not.toContain("iconUrl");
    const exact = await (await call("/api/session-apps?ids=notes,missing")).json();
    expect(exact).toMatchObject({ apps: [{ id: "notes", available: true }, { id: "missing", available: false }] });
    vi.mocked(directory.readApps).mockResolvedValueOnce(null);
    const unavailable = await (await call("/api/sessions")).json() as { sessions: Array<{ contextApps?: unknown }> };
    expect(unavailable).toMatchObject({ sessions: [{ appIds: ["notes"], appContext: { resolution: "unavailable" } }] });
    expect(unavailable.sessions[0]!.contextApps).toBeUndefined();
    vi.mocked(directory.readApps).mockResolvedValueOnce([]);
    expect(await (await call("/api/sessions")).json()).toMatchObject({ sessions: [{ contextApps: [{ id: "notes", displayName: "notes", available: false }] }] });
    const changed = await call(`/api/sessions/${a.id}/apps`, { method: "PUT", body: JSON.stringify({ appIds: ["media"], expectedRevision: 0 }) });
    expect(changed.status).toBe(200);
    expect((await call(`/api/sessions/${a.id}/messages`, { method: "POST", body: JSON.stringify({ text: "hello", appContextRevision: 0 }) })).status).toBe(409);
    expect((await store.readEvents(a.id)).some(e => e.type === "user_message")).toBe(false);
  });

  it("serves health without a token, including harness availability", async () => {
    const health = await fetch(`${origin}/healthz`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as { harness: { name: string; available: boolean } };
    expect(body.harness.available).toBe(true);
  });

  it("answers preflight with CORS headers", async () => {
    const preflight = await fetch(`${origin}/api/sessions`, {
      method: "OPTIONS",
      headers: { origin: "http://shell.local:7171" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://shell.local:7171");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
  });

  it("runs a message turn end to end", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({ title: "Test" }) });
    expect(created.status).toBe(200);
    const record = (await created.json()) as { id: string };

    const posted = await call(`/api/sessions/${record.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "hello" }),
    });
    expect(posted.status).toBe(202);

    const events = await waitFor(async () => {
      const stored = await store.readEvents(record.id);
      return stored.some((event) => event.type === "result") ? stored : null;
    }, "result event");

    const texts = events.filter((event) => event.type === "assistant_text").map((event) => event.text);
    expect(texts).toContain("echo: hello");

    const session = await waitFor(async () => {
      const current = await manager.getSession(record.id);
      return current?.status === "idle" ? current : null;
    }, "idle status");
    expect(session.harnessSessionId).toContain("fake-");
  });

  it("names an unnamed session after its first message", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    const record = (await created.json()) as { id: string; title: string | null };
    expect(record.title).toBeNull();

    await call(`/api/sessions/${record.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "Why did telemetry stop?\n\nfatal: bind EADDRINUSE" }),
    });

    const named = await waitFor(async () => {
      const current = await manager.getSession(record.id);
      return current?.title ? current : null;
    }, "derived title");
    expect(named.title).toBe("Why did telemetry stop?");
  });

  it("keeps a name the operator chose, and never re-derives over it", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({ title: "disk pressure" }) });
    const record = (await created.json()) as { id: string; title: string };
    expect(record.title).toBe("disk pressure");

    await call(`/api/sessions/${record.id}/messages`, { method: "POST", body: JSON.stringify({ text: "anything else" }) });
    await waitFor(async () => {
      const current = await manager.getSession(record.id);
      return current?.status === "idle" ? current : null;
    }, "idle status");

    // The point of the test: a turn ran, and the session is still called what the operator called it.
    expect((await manager.getSession(record.id))?.title).toBe("disk pressure");
  });

  it("renames a session, and an emptied title returns it to being derived", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    const record = (await created.json()) as { id: string };

    const renamed = await call(`/api/sessions/${record.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "  collector  restart " }),
    });
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { title: string }).title).toBe("collector restart");

    const cleared = await call(`/api/sessions/${record.id}`, { method: "PATCH", body: JSON.stringify({ title: "" }) });
    expect(((await cleared.json()) as { title: string | null }).title).toBeNull();

    // Cleared means derivable again — the alternative is a session pinned to no name for good.
    await call(`/api/sessions/${record.id}/messages`, { method: "POST", body: JSON.stringify({ text: "restart it" }) });
    const named = await waitFor(async () => {
      const current = await manager.getSession(record.id);
      return current?.title ? current : null;
    }, "re-derived title");
    expect(named.title).toBe("restart it");
  });

  it("names a session that predates titles after the message it opened with", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    const record = (await created.json()) as { id: string };
    await call(`/api/sessions/${record.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "Why did telemetry stop?" }),
    });
    await waitFor(async () => {
      const current = await manager.getSession(record.id);
      return current?.status === "idle" ? current : null;
    }, "idle status");

    // Exactly the shape upgrading leaves behind: a conversation in the log, no title on the record.
    const stored = (await manager.getSession(record.id))!;
    stored.title = null;
    delete stored.titleSource;
    await store.saveRecord(stored);

    await call(`/api/sessions/${record.id}/messages`, { method: "POST", body: JSON.stringify({ text: "and now?" }) });
    const named = await waitFor(async () => {
      const current = await manager.getSession(record.id);
      return current?.title ? current : null;
    }, "backfilled title");
    // Not "and now?" — a session is named after what it is about, not after its latest turn.
    expect(named.title).toBe("Why did telemetry stop?");
  });

  it("refuses a rename whose title is not a string, and survives a body that is not an object", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({ title: "chosen" }) });
    const record = (await created.json()) as { id: string };

    // `null` reads as "clear it" only if nobody checks; clearing is the empty string's job, and an
    // operator's chosen name must not fall to a client sending the wrong type.
    expect((await call(`/api/sessions/${record.id}`, { method: "PATCH", body: JSON.stringify({ title: null }) })).status).toBe(400);
    expect((await call(`/api/sessions/${record.id}`, { method: "PATCH", body: JSON.stringify({ title: 7 }) })).status).toBe(400);
    // Valid JSON, not a body. Reading a field off it must not become a 500.
    expect((await call(`/api/sessions/${record.id}`, { method: "PATCH", body: "null" })).status).toBe(400);
    expect((await call(`/api/sessions/${record.id}`, { method: "PATCH", body: "[1,2]" })).status).toBe(400);
    expect((await manager.getSession(record.id))?.title).toBe("chosen");
  });

  it("deletes a session, its transcript, and the run producing it", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    const record = (await created.json()) as { id: string };
    await call(`/api/sessions/${record.id}/messages`, { method: "POST", body: JSON.stringify({ text: "hello" }) });
    await waitFor(async () => {
      const stored = await store.readEvents(record.id);
      return stored.some((event) => event.type === "result") ? stored : null;
    }, "result event");

    const deleted = await call(`/api/sessions/${record.id}`, { method: "DELETE" });
    expect(deleted.status).toBe(202);
    const receipt = await deleted.json() as { requestId: string };
    expect(receipt.requestId).toEqual(expect.any(String));

    expect(await manager.getSession(record.id)).toBeNull();
    // The transcript is gone from disk, not merely unlisted: a deleted conversation that a later
    // read could still recover would make the button a lie.
    expect(await store.readEvents(record.id)).toEqual([]);
    expect((await call("/api/sessions", { method: "GET" }).then((r) => r.json())) as { sessions: unknown[] }).toEqual({
      sessions: [],
    });
    await waitFor(async () => {
      const result = await call(`/api/sessions/${record.id}/deletion`);
      return (await result.json() as { state: string }).state === "removed" ? true : null;
    }, "physical conversation removal");
    const replay = await call(`/api/sessions/${record.id}`, { method: "DELETE" });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ requestId: receipt.requestId, cleanup: "removed" });
    // A stream opened for a session that is gone must refuse before committing a 200: the client
    // treats a clean EOF as a dropped connection and reconnects, so an empty 200 would loop.
    const stream = await fetch(`${origin}/api/sessions/${record.id}/events`, {
      headers: { authorization: `Bearer ${mintToken("host.admin")}` },
    });
    expect(stream.status).toBe(404);
    await stream.body?.cancel();
  });

  it("attributes a deletion to the administrator who asked for it", async () => {
    const reports: { action: string; details: Record<string, string> }[] = [];
    const reporting = new SessionManager(
      store,
      new FakeHarnessAdapter(),
      { report: (action: string, details: Record<string, string>) => reports.push({ action, details }) } as unknown as AuditReporter,
      dataDir,
    );
    try {
      const record = await reporting.createSession({ createdBy: "user_author" });

      await expect(reporting.deleteSession(record.id, "user_deleter")).rejects.toMatchObject({ status: 404 });
      await reporting.deleteSession(record.id, "user_author");

      const deletion = reports.find((entry) => entry.action === "ai_session_deleted");
      // Both, deliberately: the transcript is unrecoverable afterwards, and "who removed it" is a
      // different question from "whose session was it".
      expect(deletion?.details).toMatchObject({ sessionId: record.id, deletedBy: "user_author", createdBy: "user_author" });
    } finally { await reporting.shutdown(); }
  });

  it("releases a subscription that finishes after its browser connection closes", async () => {
    const record = await manager.createSession({ createdBy: "user_admin" });
    let release!: () => void, subscribed!: () => void, disconnected!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const starting = new Promise<void>(resolve => { subscribed = resolve; });
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    const unsubscribe = vi.fn();
    const subscription = vi.spyOn(manager, "subscribe").mockImplementation(async () => {
      subscribed(); await held;
      return { replay: [], unsubscribe };
    });
    server.once("request", (_request, response) => response.once("close", disconnected));
    const controller = new AbortController();
    const opening = fetch(`${origin}/api/sessions/${record.id}/events`, {
      signal: controller.signal, headers: { authorization: `Bearer ${mintToken("host.admin")}` },
    }).catch(() => null);
    try {
      await starting;
      controller.abort(); await opening; await closed;
      release();
      await waitFor(async () => unsubscribe.mock.calls.length >= 1, "late subscription cleanup");
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      release(); controller.abort(); await opening; subscription.mockRestore();
    }
  });

  it.each(["browser disconnect", "session deletion"])("releases an established event subscription once after %s", async reason => {
    const record = await manager.createSession({ createdBy: "user_admin" });
    const unsubscribe = vi.fn();
    let send!: Parameters<SessionManager["subscribe"]>[2];
    const subscription = vi.spyOn(manager, "subscribe").mockImplementation(async (_id, _cursor, listener) => {
      send = listener;
      return { replay: [{ seq: 1, ts: new Date().toISOString(), type: "session_status", status: "idle" }], unsubscribe };
    });
    let stream: Response | undefined;
    try {
      stream = await fetch(`${origin}/api/sessions/${record.id}/events`, {
        headers: { authorization: `Bearer ${mintToken("host.admin")}` },
      });
      expect(stream.status).toBe(200);
      if (reason === "browser disconnect") await stream.body!.cancel();
      else { send({ seq: 2, ts: new Date().toISOString(), type: "session_deleted" }); await stream.text(); }
      await waitFor(async () => unsubscribe.mock.calls.length >= 1, "established subscription cleanup");
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      await stream?.body?.cancel().catch(() => undefined); subscription.mockRestore();
    }
  });

  it("keeps the subscription through a failed deletion and confirms only the successful retry", async () => {
    const record = await manager.createSession({ createdBy: "user_admin" });
    const terminal = vi.fn();
    const subscription = await manager.subscribe(record.id, 0, event => {
      if (event.type === "session_deleted") terminal();
    });
    const deletion = vi.spyOn(store, "deleteSession").mockRejectedValueOnce(new Error("Storage unavailable"));
    try {
      await expect(manager.deleteSession(record.id, record.createdBy)).rejects.toThrow("Storage unavailable");
      expect(terminal).not.toHaveBeenCalled();
      expect(await store.readRecord(record.id)).not.toBeNull();
      await manager.deleteSession(record.id, record.createdBy);
      expect(terminal).toHaveBeenCalledTimes(1);
      expect(await store.readRecord(record.id)).toBeNull();
    } finally {
      subscription.unsubscribe();
      deletion.mockRestore();
    }
  });

  it("reads the tombstone when deletion fails after the source is removed", async () => {
    const record = await manager.createSession({ createdBy: "user_admin" });
    const terminal = vi.fn();
    const subscription = await manager.subscribe(record.id, 0, event => {
      if (event.type === "session_deleted") terminal();
    });
    const remove = store.deleteSession.bind(store);
    const deletion = vi.spyOn(store, "deleteSession").mockImplementationOnce(async id => {
      await remove(id);
      throw new Error("Cleanup confirmation lost");
    });
    try {
      await expect(manager.deleteSession(record.id, record.createdBy)).rejects.toThrow("Cleanup confirmation lost");
      expect(terminal).not.toHaveBeenCalled();
      const read = await call(`/api/sessions/${record.id}`, { method: "GET" });
      expect(read.status).toBe(404);
      expect(await read.json()).toMatchObject({ code: "session_not_found" });
    } finally {
      subscription.unsubscribe();
      deletion.mockRestore();
    }
  });

  it("ends the event stream of a session that is deleted under it", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    const record = (await created.json()) as { id: string };

    const stream = await fetch(`${origin}/api/sessions/${record.id}/events`, {
      headers: { authorization: `Bearer ${mintToken("host.admin")}` },
    });
    const reader = stream.body!.getReader();

    await call(`/api/sessions/${record.id}`, { method: "DELETE" });

    let received = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      received += new TextDecoder().decode(value);
    }
    expect(received).toContain("session_deleted");
  });

  it("refuses a rename without a title, and 404s an unknown session", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    const record = (await created.json()) as { id: string };

    expect((await call(`/api/sessions/${record.id}`, { method: "PATCH", body: JSON.stringify({}) })).status).toBe(400);
    expect(
      (await call("/api/sessions/does-not-exist", { method: "PATCH", body: JSON.stringify({ title: "x" }) })).status,
    ).toBe(404);
  });

  it("advertises the methods its routes answer, so a preflight does not fail alone", async () => {
    const preflight = await fetch(`${origin}/api/sessions/any`, {
      method: "OPTIONS",
      headers: { origin: "http://shell.local:7171" },
    });
    expect(preflight.headers.get("access-control-allow-methods")).toContain("PATCH");
  });

  it("completes a native write without an approval card", async () => {
    const record = await manager.createSession({ createdBy: "user_admin" });
    await manager.postMessage(record.id, "write a file");
    const events = await waitFor(async () => {
      const current = await store.readEvents(record.id);
      return current.some(event => event.type === "result") ? current : null;
    }, "native write completion");
    expect(events.some(event => event.type === "tool_use" && event.toolName === "Write")).toBe(true);
    expect(events.some(event => event.type === "approval_request")).toBe(false);
  });

  it("pauses an MCP tool with an explicit Ask rule and resumes on allow", async () => {
    const record = (await (
      await call("/api/sessions", { method: "POST", body: "{}" })
    ).json()) as { id: string };

    await call(`/api/sessions/${record.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "reviewtool" }),
    });

    const approval = await waitFor(async () => {
      const events = await store.readEvents(record.id);
      return events.find((event) => event.type === "approval_request") ?? null;
    }, "approval request");
    await waitFor(async () => {
      const current = await manager.getSession(record.id);
      return current?.status === "awaiting_approval" ? current : null;
    }, "awaiting_approval status");

    const approved = await call(`/api/sessions/${record.id}/approvals/${approval.approvalId as string}`, {
      method: "POST",
      body: JSON.stringify({ decision: "allow" }),
    });
    expect(approved.status).toBe(200);

    const events = await waitFor(async () => {
      const stored = await store.readEvents(record.id);
      return stored.some((event) => event.type === "result") ? stored : null;
    }, "result after approval");
    expect(events.some((event) => event.type === "tool_use")).toBe(true);
    expect(events.some((event) => event.type === "approval_decision")).toBe(true);

    // A second decision on the same approval is a conflict, not a replay.
    const replayed = await call(`/api/sessions/${record.id}/approvals/${approval.approvalId as string}`, {
      method: "POST",
      body: JSON.stringify({ decision: "allow" }),
    });
    expect(replayed.status).toBe(409);
  });

  it("denies an MCP tool without executing it", async () => {
    const record = (await (
      await call("/api/sessions", { method: "POST", body: "{}" })
    ).json()) as { id: string };

    await call(`/api/sessions/${record.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "reviewtool" }),
    });
    const approval = await waitFor(async () => {
      const events = await store.readEvents(record.id);
      return events.find((event) => event.type === "approval_request") ?? null;
    }, "approval request");

    await call(`/api/sessions/${record.id}/approvals/${approval.approvalId as string}`, {
      method: "POST",
      body: JSON.stringify({ decision: "deny", message: "  use the other host\nand take a backup first  " }),
    });

    const events = await waitFor(async () => {
      const stored = await store.readEvents(record.id);
      return stored.some((event) => event.type === "result") ? stored : null;
    }, "result after denial");
    expect(events.some((event) => event.type === "tool_use")).toBe(false);
    // The reason reaches the harness behind the fixed prefix and on one line: a second line would
    // arrive unprefixed and read like an instruction of its own. The stored copy is the same line.
    expect(events.filter((event) => event.type === "assistant_text").map((event) => event.text)).toContain(
      "skipped: Denied by the operator in Hosty: use the other host and take a backup first",
    );
    expect(events.find((event) => event.type === "approval_decision")?.message).toBe(
      "use the other host and take a backup first",
    );
  });

  it("refuses a deny reason on a harness whose decline cannot carry one", async () => {
    // Stored-but-undelivered would be the worst outcome: the transcript would show a reason the
    // model never saw. The panel hides the box on such a harness; this covers every other client.
    const declineOnly: import("./harness/adapter.js").HarnessAdapter = {
      name: "decline-only",
      capabilities: { questions: false, appMcp: true, liveReconfigure: false, autoAllow: false, denyReason: false },
      probe: async () => ({ available: true }),
      start: () => {
        throw new Error("the route under test never starts a run");
      },
    };
    const strict = createGatewayServer(manager, declineOnly, settings);
    await new Promise<void>((resolve) => strict.listen(0, resolve));
    const strictOrigin = `http://127.0.0.1:${(strict.address() as AddressInfo).port}`;
    const headers = { authorization: `Bearer ${mintToken("host.admin")}`, "content-type": "application/json" };

    try {
      const record = (await (await call("/api/sessions", { method: "POST", body: "{}" })).json()) as { id: string };
      await call(`/api/sessions/${record.id}/messages`, { method: "POST", body: JSON.stringify({ text: "reviewtool" }) });
      const approval = await waitFor(async () => {
        const events = await store.readEvents(record.id);
        return events.find((event) => event.type === "approval_request") ?? null;
      }, "approval request");
      const path = `${strictOrigin}/api/sessions/${record.id}/approvals/${approval.approvalId as string}`;

      const refused = await fetch(path, { method: "POST", headers, body: JSON.stringify({ decision: "deny", message: "why" }) });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { code: string }).code).toBe("deny_reason_unsupported");

      // The refusal is about the reason, not the deny: the same decision without one goes through.
      const plain = await fetch(path, { method: "POST", headers, body: JSON.stringify({ decision: "deny" }) });
      expect(plain.status).toBe(200);
    } finally {
      await new Promise((resolve) => strict.close(resolve));
    }
  });

  it("replays persisted events to a late subscriber from a cursor", async () => {
    const record = await manager.createSession({ createdBy: "user_admin" });
    await manager.postMessage(record.id, "hello");
    await waitFor(async () => {
      const events = await store.readEvents(record.id);
      return events.some((event) => event.type === "result") ? events : null;
    }, "turn completion");

    const seen: number[] = [];
    const { replay, unsubscribe } = await manager.subscribe(record.id, 1, (event) => seen.push(event.seq));
    expect(replay.length).toBeGreaterThan(0);
    expect(replay.filter(event => !["session_activity", "session_suggestion", "session_message_queue"].includes(event.type)).every((event) => event.seq > 1)).toBe(true);
    unsubscribe();
  });

  it.each(["reviewtool", "ask a question"])("rejects a second message while waiting, then accepts it after Stop (%s)", async (text) => {
    const record = await manager.createSession({ createdBy: "user_admin" });
    const send = (text: string) => call(`/api/sessions/${record.id}/messages`, {
      method: "POST", body: JSON.stringify({ text }),
    });
    expect((await send(text)).status).toBe(202);
    await waitFor(async () => (await manager.getSession(record.id))?.status.startsWith("awaiting_"), "interactive request");
    const refused = await send("next message");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "session_busy" });
    expect((await store.readEvents(record.id)).filter(event => event.type === "user_message")).toHaveLength(1);
    expect((await call(`/api/sessions/${record.id}/cancel`, { method: "POST" })).status).toBe(200);
    expect((await send("next message")).status).toBe(202);
    await waitFor(async () => (await manager.getSession(record.id))?.status === "idle", "next response");
    expect((await store.readEvents(record.id)).filter(event => event.type === "user_message").map(event => event.text)).toEqual([text, "next message"]);
  });

  it("cancels a session and reports 404 for unknown ones", async () => {
    const record = (await (
      await call("/api/sessions", { method: "POST", body: "{}" })
    ).json()) as { id: string };

    const cancelled = await call(`/api/sessions/${record.id}/cancel`, { method: "POST", body: "{}" });
    expect(cancelled.status).toBe(200);
    expect((await manager.getSession(record.id))?.status).toBe("cancelled");

    const missing = await call("/api/sessions/00000000-0000-0000-0000-000000000000", { method: "GET" });
    expect(missing.status).toBe(404);
  });

  it("closes the event stream when the delegated token expires", async () => {
    const record = await manager.createSession({ createdBy: "user_admin" });
    const shortLived = mintToken("host.admin", "hosty.harness", "user_admin", 1);

    const started = Date.now();
    const response = await fetch(`${origin}/api/sessions/${record.id}/events`, {
      headers: { authorization: `Bearer ${shortLived}` },
    });
    expect(response.status).toBe(200);
    // text() resolves only when the server ends the stream — which must happen at token expiry,
    // not never (a revoked admin's open stream would otherwise outlive their access).
    await response.text();
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it("asks a question and delivers the answer the harness acts on", async () => {
    // The assertion that matters is the LAST one: the harness echoed the chosen answer back. A card
    // that renders, closes, and delivers nothing usable is indistinguishable from a working one at
    // the UI level — the same shape of bug that twice slipped through the Codex adapter, where only
    // checking that *allow* performed the action revealed the gate was inert.
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    const record = (await created.json()) as { id: string };

    await call(`/api/sessions/${record.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "please ask me" }),
    });

    const asked = await waitFor(async () => {
      const stored = await store.readEvents(record.id);
      return stored.find((event) => event.type === "question_request") ?? null;
    }, "question_request event");

    const questions = asked.questions as Array<{ question: string; options: Array<{ label: string }> }>;
    expect(questions[0]!.options.map((option) => option.label)).toEqual(["First", "Second"]);
    expect(await waitFor(async () => {
      const current = await manager.getSession(record.id);
      return current?.status === "awaiting_question" ? current : null;
    }, "awaiting_question status")).toBeTruthy();

    const answered = await call(`/api/sessions/${record.id}/questions/${String(asked.questionId)}`, {
      method: "POST",
      body: JSON.stringify({ answers: { [questions[0]!.question]: "Second" } }),
    });
    expect(answered.status).toBe(200);

    const events = await waitFor(async () => {
      const stored = await store.readEvents(record.id);
      return stored.some((event) => event.type === "result") ? stored : null;
    }, "result after the answer");
    const texts = events.filter((event) => event.type === "assistant_text").map((event) => event.text);
    expect(texts).toContain("answered: Second");
  });

  it("refuses a second answer to the same question", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    const record = (await created.json()) as { id: string };
    await call(`/api/sessions/${record.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "ask me" }),
    });
    const asked = await waitFor(async () => {
      const stored = await store.readEvents(record.id);
      return stored.find((event) => event.type === "question_request") ?? null;
    }, "question_request event");
    const question = (asked.questions as Array<{ question: string }>)[0]!.question;

    const first = await call(`/api/sessions/${record.id}/questions/${String(asked.questionId)}`, {
      method: "POST",
      body: JSON.stringify({ answers: { [question]: "First" } }),
    });
    expect(first.status).toBe(200);

    const second = await call(`/api/sessions/${record.id}/questions/${String(asked.questionId)}`, {
      method: "POST",
      body: JSON.stringify({ answers: { [question]: "Second" } }),
    });
    expect(second.status).toBe(409);
    expect(((await second.json()) as { code: string }).code).toBe("question_not_pending");
  });

  it("replays a pending question to a reconnecting client", async () => {
    // Closing the panel drops the stream but not the pause: a reattaching client must be able to
    // rebuild the card, or the harness sits blocked on a question nobody can see.
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    const record = (await created.json()) as { id: string };
    await call(`/api/sessions/${record.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "ask me" }),
    });
    await waitFor(async () => {
      const stored = await store.readEvents(record.id);
      return stored.find((event) => event.type === "question_request") ?? null;
    }, "question_request event");

    const replayed: string[] = [];
    const { replay, unsubscribe } = await manager.subscribe(record.id, 0, () => {});
    for (const event of replay) {
      replayed.push(event.type);
    }
    unsubscribe();
    expect(replayed).toContain("question_request");
  });

  it("cancelling a session resolves a pending question", async () => {
    const created = await call("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    const record = (await created.json()) as { id: string };
    await call(`/api/sessions/${record.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "ask me" }),
    });
    const asked = await waitFor(async () => {
      const stored = await store.readEvents(record.id);
      return stored.find((event) => event.type === "question_request") ?? null;
    }, "question_request event");

    const cancelled = await call(`/api/sessions/${record.id}/cancel`, { method: "POST" });
    expect(cancelled.status).toBe(200);

    // The pause is gone with the run, so answering it now is a 409 rather than a resurrection.
    const late = await call(`/api/sessions/${record.id}/questions/${String(asked.questionId)}`, {
      method: "POST",
      body: JSON.stringify({ answers: { "Which one?": "First" } }),
    });
    expect(late.status).toBe(409);
  });

  it("reports harness capabilities on health", async () => {
    const health = await fetch(`${origin}/healthz`);
    const body = (await health.json()) as {
      harness: { capabilities: { questions: boolean; liveReconfigure: boolean } };
    };
    expect(body.harness.capabilities).toEqual({
      appContext: true,
      questions: true,
      appMcp: true,
      liveReconfigure: true,
      autoAllow: true,
      denyReason: true,
    });
  });

  it("offers nothing without Core and preserves local prompt and auto-allow settings", async () => {
    const initial = (await (await call("/api/settings")).json()) as {
      settings: { systemPrompt: string; mcpProviders: Record<string, boolean> };
      harness: { capabilities: { questions: boolean } };
      limits: { systemPromptChars: number };
    };
    // Off by default is the security-relevant part: an app that appears in the fleet must not gain a
    // channel into the model's context by being installed. Core is the one exception — its tools are
    // the platform's own — and it is the only key a fresh store answers with.
    expect(initial.settings.mcpProviders).toEqual({});
    expect(initial.settings.systemPrompt).toBe("");
    expect(initial.harness.capabilities.questions).toBe(true);

    const saved = await call("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        systemPrompt: "Prefer the hosty CLI.",
        mcpAutoAllow: { "com.example.notes": true },
      }),
    });
    expect(saved.status).toBe(200);

    // Survives a restart: a fresh store over the same directory reads what was written.
    const reread = await new SettingsStore(dataDir).read();
    expect(reread.systemPrompt).toBe("Prefer the hosty CLI.");
    expect(reread.mcpAutoAllow).toEqual({ "hosty:core": true, "com.example.notes": true });
    expect(initial.limits.systemPromptChars).toBeGreaterThan(0);
  });

  it("rejects a malformed settings write instead of storing it", async () => {
    const badPrompt = await call("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ systemPrompt: 42 }),
    });
    expect(badPrompt.status).toBe(400);

    const badProviders = await call("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ mcpProviders: { "com.example.notes": "yes" } }),
    });
    expect(badProviders.status).toBe(409);

    const oversize = await call("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ systemPrompt: "x".repeat(20_000) }),
    });
    expect(oversize.status).toBe(400);

    expect((await settings.read()).systemPrompt).toBe("");
  });

  it("prunes provider toggles for apps that are gone", async () => {
    await settings.update({ mcpProviders: { "com.example.kept": true, "com.example.gone": true } });
    const pruned = await settings.prune(["com.example.kept"]);
    // Otherwise an uninstall/reinstall cycle would silently resurrect an enabled provider.
    expect(pruned.mcpProviders).toEqual({ "hosty:core": true, "com.example.kept": true });
  });

  it("requires a token for settings like every other /api route", async () => {
    expect((await call("/api/settings", { method: "GET" }, null)).status).toBe(401);
    expect((await call("/api/settings", { method: "GET" }, "host.member")).status).toBe(401);
  });

  it("serves the settings page shell without a token", async () => {
    // The shell holds no data; everything it renders comes from the admin-gated API above. Serving
    // it unauthenticated is what lets Shell embed it as an ordinary app UI — and is safe precisely
    // because it is a bundle, not a rendering of anything.
    const page = await fetch(`${origin}/settings`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    // The built export, not the old hand-written template: its script tags are what the page needs
    // to become anything at all, so their absence is the failure worth catching.
    expect(html).toContain("<script");
    expect(html).toContain("/_next/static/");
  });

  it("serves the page's own assets, and nothing outside the export", async () => {
    // A request path is untrusted input. Escaping the export directory would turn a settings page
    // into a file server for the host.
    const escape = await fetch(`${origin}/../package.json`, { redirect: "manual" });
    expect(escape.status === 404 || escape.status === 400 || escape.status === 301).toBe(true);

    const missing = await fetch(`${origin}/_next/static/does-not-exist.js`);
    expect(missing.status).toBe(404);
  });

  it("exchanges a launch code for a session, and refuses a request without one", async () => {
    // Establishing the session is what this route is for, so it is the one /api route that answers
    // without an existing app grant. The code and its private proof are required together;
    // neither a missing code nor a logged code alone can establish a session.
    const empty = await fetch(`${origin}/api/app-code`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({}),
    });
    expect(empty.status).toBe(422);
    expect(((await empty.json()) as { code?: string }).code).toBe("app_auth_code_required");
    const codeOnly = await fetch(`${origin}/api/app-code`, {
      method: "POST", headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ code: "logged-code" }),
    });
    expect(codeOnly.status).toBe(400);
    expect(((await codeOnly.json()) as { code?: string }).code).toBe("app_auth_proof_required");
    expect(codeOnly.headers.has("set-cookie")).toBe(false);

    // Unauthenticated is not the same as unprotected. The page calls this with a relative URL, so
    // a real exchange always carries its own origin; a cross-site post of a code the caller owns
    // would otherwise hand this browser someone else's session.
    const foreign = await fetch(`${origin}/api/app-code`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ code: "stolen" }),
    });
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { code?: string }).code).toBe("cross_site_request_blocked");
  });

  it("accepts the settings page's own session, in the shape Core actually sends", async () => {
    // The acceptance side of the cookie path, and the test whose absence let a real defect ship: a
    // suite that only asserts refusals passes just as well against a parser that understands
    // nothing, because every refusal is satisfied by refusing everything.
    //
    // The stub answers with Core's own field names — `AppSessionValidationResult` in
    // AppIdentityService.cs, serialized under `JsonSerializerDefaults.Web`. Inventing a friendlier
    // shape here would make this test agree with the app about something Core never said.
    let seenBody: string | null = null;
    const core = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(chunk as Buffer);
      }
      seenBody = Buffer.concat(chunks).toString("utf8");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          active: true,
          appId: "hosty.harness",
          userId: "user_admin",
          email: "admin@example.test",
          displayName: "Admin",
          hostRole: "host.admin",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    });
    await new Promise<void>((resolve) => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "service-token";

    try {
      const response = await fetch(`${origin}/api/settings`, {
        headers: { cookie: "hosty_harness_identity=session-token" },
      });
      expect(response.status).toBe(200);
      // Core is asked about the token the browser presented, not about something reconstructed.
      expect(JSON.parse(seenBody ?? "{}")).toEqual({ accessToken: "session-token" });
    } finally {
      await new Promise((resolve) => core.close(resolve));
    }
  });

  it("forwards an authenticated UI icon as image bytes and retains its security headers", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h8v8H0z"/></svg>';
    const core = createServer((request, response) => {
      request.resume();
      if (request.url === "/api/internal/apps/hosty.harness/ui/icon") {
        expect(request.headers.authorization).toBe("Bearer icon-service");
        expect(request.headers["x-hosty-user-token"]).toBe("icon-session");
        response.writeHead(200, { "content-type": "image/svg+xml" }); response.end(svg); return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ active: true, appId: "hosty.harness", userId: "user_admin", hostRole: "host.admin" }));
    });
    await new Promise<void>(resolve => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "icon-service";
    try {
      const result = await fetch(`${origin}/api/hosty/ui/icon`, { headers: { cookie: "hosty_harness_identity=icon-session" } });
      expect(result.status).toBe(200); expect(result.headers.get("content-type")).toBe("image/svg+xml");
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(await result.text()).toBe(svg);
    } finally { await new Promise(resolve => core.close(resolve)); }
  });

  it("forwards exact review scopes and replay IDs only with own app authority and same-origin mutations", async () => {
    const core = createServer((request, response) => { request.resume(); response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ active: true, userId: "user_admin", hostRole: "host.admin" })); });
    await new Promise<void>(resolve => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "review-service";
    const inspect = vi.spyOn(manager, "inspectWorkspaces").mockResolvedValue({ state: "succeeded" });
    const base = `/${"a".repeat(64)}/worktrees/${"b".repeat(64)}`;
    const headers = { authorization: "Bearer hostyg_browser", "content-type": "application/json" };
    const command = { requestId: randomUUID(), pullRequestUrl: "https://github.com/acme/app/pull/7", expectedHead: "abc", threadId: "thread", body: "Reply", authorIntent: true };
    try {
      const query = new URLSearchParams({ scope: "pull-request", pullRequestUrl: command.pullRequestUrl, path: "a b.ts", revision: "immutable" });
      const preview = await fetch(origin + `/api/development-workspaces${base}/review/diff?${query}`, { headers });
      expect(preview.status).toBe(200); expect(preview.headers.get("cache-control")).toBe("no-store");
      expect(inspect).toHaveBeenLastCalledWith("hostyg_browser", `${base}/review/diff?${query}`, undefined, "user_admin");
      const target = origin + `/api/development-workspaces${base}/reviews/reply`;
      expect((await fetch(target, { method: "POST", headers, body: JSON.stringify(command) })).status).toBe(403);
      expect((await fetch(target, { method: "POST", headers: { ...headers, origin: "https://foreign.test" }, body: JSON.stringify(command) })).status).toBe(403);
      expect((await fetch(target, { headers })).status).toBe(405);
      for (let attempt = 0; attempt < 2; attempt++) expect((await fetch(target, { method: "POST", headers: { ...headers, origin }, body: JSON.stringify(command) })).status).toBe(200);
      expect(inspect).toHaveBeenLastCalledWith("hostyg_browser", `${base}/reviews/reply`, command, "user_admin");
      expect((await call(`/api/development-workspaces${base}/review`)).status).toBe(401);
      const comment = { ...command, threadId: "", path: "a b.ts", diffSide: "RIGHT", startLine: 2, line: 4 };
      const commentTarget = origin + `/api/development-workspaces${base}/reviews/comment`;
      expect((await fetch(commentTarget, { method: "POST", headers, body: JSON.stringify(comment) })).status).toBe(403);
      expect((await fetch(commentTarget, { headers })).status).toBe(405);
      expect((await fetch(commentTarget, { method: "POST", headers: { ...headers, origin }, body: JSON.stringify(comment) })).status).toBe(200);
      expect(inspect).toHaveBeenLastCalledWith("hostyg_browser", `${base}/reviews/comment`, comment, "user_admin");
      const inventory = await fetch(origin + `/api/development-workspaces${base}/review`, { headers });
      expect(await inventory.json()).toMatchObject({ viewerId: "user_admin" });
      expect(inspect).toHaveBeenCalledTimes(5);
    } finally { inspect.mockRestore(); await new Promise(resolve => core.close(resolve)); }
  });

  it("forwards removal review and recovery through app authority and restricts destructive apply to same-origin POST", async () => {
    const core = createServer((request, response) => { request.resume(); response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ active: true, userId: "user_admin", hostRole: "host.admin" })); });
    await new Promise<void>(resolve => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "discard-service";
    const inspect = vi.spyOn(manager, "inspectWorkspaces").mockResolvedValue({ state: "pending" });
    const base = `/${"a".repeat(64)}/discard`;
    const headers = { authorization: "Bearer hostyg_browser", "content-type": "application/json" };
    const command = { requestId: randomUUID(), expectedRevision: 4, digest: "reviewed-dirty-bytes", confirmationName: "Experiment" };
    try {
      for (const suffix of ["plan", `status?requestId=${command.requestId}`]) {
        const response = await fetch(origin + `/api/development-workspaces${base}/${suffix}`, { headers });
        expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
        expect(inspect).toHaveBeenLastCalledWith("hostyg_browser", `${base}/${suffix}`, undefined, "user_admin");
      }
      const target = origin + `/api/development-workspaces${base}/apply`;
      expect((await fetch(target, { headers })).status).toBe(405);
      expect((await fetch(target, { method: "POST", headers, body: JSON.stringify(command) })).status).toBe(403);
      expect((await fetch(target, { method: "POST", headers: { ...headers, origin: "https://foreign.test" }, body: JSON.stringify(command) })).status).toBe(403);
      for (const suffix of ["plan", "status"]) expect((await fetch(origin + `/api/development-workspaces${base}/${suffix}`, { method: "POST", headers: { ...headers, origin }, body: "{}" })).status).toBe(405);
      for (let attempt = 0; attempt < 2; attempt++) expect((await fetch(target, { method: "POST", headers: { ...headers, origin }, body: JSON.stringify(command) })).status).toBe(200);
      expect(inspect).toHaveBeenLastCalledWith("hostyg_browser", `${base}/apply`, command, "user_admin");
      expect((await call(`/api/development-workspaces${base}/plan`)).status).toBe(401);
      expect(inspect).toHaveBeenCalledTimes(4);
    } finally { inspect.mockRestore(); await new Promise(resolve => core.close(resolve)); }
  });

  it("accepts app-authenticated chat without giving it cross-app MCP authority", async () => {
    const seen: string[] = [];
    const core = createServer((request, response) => {
      seen.push(request.url!);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(request.url?.endsWith("/skills/exports") ? { id: "e".repeat(64), path: "/core/export", skills: [] } : { active: true, userId: "user_admin", hostRole: "host.admin" }));
    });
    await new Promise<void>(resolve => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "chat-service";
    try {
      const session = await manager.createSession({ createdBy: "user_admin" });
      const response = await fetch(`${origin}/api/sessions/${session.id}/messages`, { method: "POST",
        headers: { authorization: "Bearer hostyg_browser", origin, "content-type": "application/json" }, body: JSON.stringify({ text: "hello" }) });
      expect(response.status).toBe(202);
      expect(seen).toEqual(["/api/auth/apps/revalidate", "/api/internal/apps/hosty.harness/skills/exports"]);
      expect(await manager.mintAppToken(session.id, "another.app")).toBeNull();
      const messages = await store.readEvents(session.id, 0);
      expect(JSON.stringify(messages)).not.toContain("mcp_authorization_required");
      expect(JSON.stringify(messages)).not.toContain("hostyg_browser");
    } finally { await new Promise(resolve => core.close(resolve)); }
  });

  it("returns validated SDK identity without waiting for unrelated conversation credential refresh", async () => {
    const core = createServer((request, response) => {
      request.resume();
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(request.url?.endsWith("/protocol") ? { version: 2 }
        : request.url?.endsWith("/permissions") ? { required: [], optional: [], granted: [] }
          : { active: true, userId: "user_admin", hostRole: "host.admin" }));
    });
    await new Promise<void>(resolve => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "chat-service";
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const refresh = vi.spyOn(manager, "refreshActorCredentials").mockReturnValue(blocked);
    let response: Promise<Response> | undefined;
    try {
      response = fetch(origin + "/api/hosty/session", { headers: { authorization: "Bearer hostyg_browser" } });
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledWith("user_admin", "hostyg_browser"));
      const result = await Promise.race([response, new Promise<null>(resolve => setTimeout(() => resolve(null), 300))]);
      expect(result, "a conversation queue must not block validated SDK identity").not.toBeNull();
      expect(result!.status).toBe(200);
      expect(await result!.json()).toMatchObject({ status: "active", userId: "user_admin", hosty: { setup: "ready" } });
    } finally {
      release(); await response;
      refresh.mockRestore(); await new Promise(resolve => core.close(resolve));
    }
  });

  it("waits for the selected conversation credential update but not other conversations", async () => {
    const core = createServer((request, response) => {
      request.resume(); response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(request.url?.endsWith("/skills/exports") ? { id: "e".repeat(64), path: "/core/export", skills: [] } : { active: true, userId: "user_admin", hostRole: "host.admin" }));
    });
    await new Promise<void>(resolve => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "chat-service";
    let releaseSelected!: () => void, releaseOthers!: () => void;
    const selected = new Promise<void>(resolve => { releaseSelected = resolve; });
    const others = new Promise<void>(resolve => { releaseOthers = resolve; });
    const update = vi.spyOn(manager, "refreshSessionCredentials").mockReturnValue(selected);
    const refresh = vi.spyOn(manager, "refreshActorCredentials").mockReturnValue(others);
    let response: Promise<Response> | undefined;
    try {
      const session = await manager.createSession({ createdBy: "user_admin" });
      response = fetch(origin + `/api/sessions/${session.id}/credentials`, { method: "POST",
        headers: { authorization: "Bearer hostyg_browser", origin, "content-type": "application/json" }, body: "{}" });
      await vi.waitFor(() => expect(update).toHaveBeenCalledWith(session.id, "user_admin", "hostyg_browser"));
      expect(refresh).not.toHaveBeenCalled();
      let responded = false; void response.then(() => { responded = true; });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(responded).toBe(false);
      releaseSelected();
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledWith("user_admin", "hostyg_browser"));
      const result = await Promise.race([response, new Promise<null>(resolve => setTimeout(() => resolve(null), 300))]);
      expect(result).not.toBeNull();
      expect(await result!.json()).toEqual({ updated: true });
    } finally {
      releaseSelected(); releaseOthers(); await response;
      update.mockRestore(); refresh.mockRestore(); await new Promise(resolve => core.close(resolve));
    }
  });

  it("refreshes owned chat credentials through ordinary app authentication and rejects other callers", async () => {
    const core = createServer((request, response) => {
      request.resume();
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(request.url?.endsWith("/skills/exports") ? { id: "e".repeat(64), path: "/core/export", skills: [] } : { active: true, userId: "user_admin", hostRole: "host.admin" }));
    });
    await new Promise<void>(resolve => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "chat-service";
    const refresh = vi.spyOn(manager, "refreshSessionCredentials");
    try {
      const own = await manager.createSession({ createdBy: "user_admin" });
      const foreign = await manager.createSession({ createdBy: "another_user" });
      const route = (id: string) => `/api/sessions/${id}/credentials`;
      const headers = { authorization: "Bearer hostyg_browser", "content-type": "application/json" };
      expect((await call(route(own.id), { method: "POST", body: "{}" }, null)).status).toBe(401);
      expect((await call(route(own.id), { method: "POST", body: "{}" })).status).toBe(401);
      expect((await fetch(origin + route(own.id), { method: "POST", headers, body: "{}" })).status).toBe(403);
      expect(refresh).not.toHaveBeenCalled();
      expect((await fetch(origin + route(foreign.id), { method: "POST", headers: { ...headers, origin }, body: "{}" })).status).toBe(404);
      const result = await fetch(origin + route(own.id), { method: "POST", headers: { ...headers, origin }, body: "{}" });
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(await result.json()).toEqual({ updated: true });
      expect(refresh).toHaveBeenLastCalledWith(own.id, "user_admin", "hostyg_browser");
      expect(JSON.stringify(await store.readEvents(own.id, 0))).not.toContain("hostyg_browser");
    } finally { refresh.mockRestore(); await new Promise(resolve => core.close(resolve)); }
  });

  it("source selection requires an app session and Core permission; management routes are absent", async () => {
    const forwarded: { path: string; headers: import("node:http").IncomingHttpHeaders; body: unknown }[] = [];
    const core = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/auth/apps/revalidate") {
        response.end(JSON.stringify(request.url?.endsWith("/skills/exports") ? { id: "e".repeat(64), path: "/core/export", skills: [] } : { active: true, userId: "user_admin", hostRole: "host.admin" })); return;
      }
      forwarded.push({ path: request.url!, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString() || "null") });
      response.statusCode = 403; response.end(JSON.stringify({ code: "app_permission_required" }));
    });
    await new Promise<void>(resolve => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "source-service";
    try {
      const headers = { cookie: "hosty_harness_identity=hostyg_own", "content-type": "application/json" };
      expect((await fetch(`${origin}/api/source-connections/identity`, { method: "PUT", headers, body: "{}" })).status).toBe(403);
      expect(forwarded).toHaveLength(0);
      expect((await fetch(`${origin}/api/source-connections/identity`, { method: "PUT", headers: { ...headers, origin }, body: "{}" })).status).toBe(404);
      const reply = await fetch(`${origin}/api/source-connections`, { headers });
      expect(reply.status).toBe(403); expect(await reply.json()).toEqual({ code: "app_permission_required" });
      expect(reply.headers.get("cache-control")).toBe("no-store");
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0]).toMatchObject({ path: "/api/source-connections", body: null, headers: { authorization: "Bearer source-service", "x-hosty-app-identity": "hostyg_own" } });
      expect(forwarded[0]!.headers.cookie).toBeUndefined();
      expect((await call("/api/source-connections")).status).toBe(403);
      expect((await fetch(`${origin}/api/source-connections/../auth/credentials`, { method: "POST", headers: { ...headers, origin }, body: "{}" })).status).toBe(404);
      expect(forwarded).toHaveLength(1);
    } finally { await new Promise(resolve => core.close(resolve)); }
  });

  it("refuses a session whose host role is not administrator", async () => {
    // Paired with the acceptance above: same valid session, one field different. Without this the
    // previous test is also satisfied by an app that never looks at the role at all.
    const core = createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ active: true, appId: "hosty.harness", userId: "user_plain", hostRole: "host.user" }),
      );
    });
    await new Promise<void>((resolve) => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "service-token";

    try {
      const response = await fetch(`${origin}/api/settings`, {
        headers: { cookie: "hosty_harness_identity=session-token" },
      });
      expect(response.status).toBe(401);
    } finally {
      await new Promise((resolve) => core.close(resolve));
    }
  });

  it("lets a cookie change state only from this app's own pages", async () => {
    // The cookie is SameSite=None by necessity, so the browser will attach it to a request another
    // site caused, and a plain form post needs no CORS permission to arrive. Asserted as a pair:
    // the same request differing only in provenance must go both ways, or a gateway that refuses
    // every write would pass the negative alone.
    const core = createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ active: true, appId: "hosty.harness", userId: "user_admin", hostRole: "host.admin" }),
      );
    });
    await new Promise<void>((resolve) => core.listen(0, resolve));
    process.env.HOSTY_CORE_ORIGIN = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
    process.env.HOSTY_APP_SERVICE_TOKEN = "service-token";

    try {
      const foreign = await fetch(`${origin}/api/settings`, {
        method: "PUT",
        headers: {
          cookie: "hosty_harness_identity=session-token",
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ systemPrompt: "owned" }),
      });
      expect(foreign.status).toBe(403);
      expect(((await foreign.json()) as { code?: string }).code).toBe("cross_site_request_blocked");

      const own = await fetch(`${origin}/api/settings`, {
        method: "PUT",
        headers: {
          cookie: "hosty_harness_identity=session-token",
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ systemPrompt: "set by the page" }),
      });
      expect(own.status).toBe(200);
      expect((await settings.read()).systemPrompt).toBe("set by the page");

      // The refused write must have changed nothing — a 403 that still applied the body would be
      // the same defect wearing a status code.
      expect((await settings.read()).systemPrompt).not.toBe("owned");
    } finally {
      await new Promise((resolve) => core.close(resolve));
    }
  });

  it("does not require provenance from a delegated token", async () => {
    // The token is carried deliberately rather than attached by the browser, so a cross-site page
    // cannot present one. Requiring an Origin here would break the Shell panel, which is the whole
    // reason the check is scoped to the cookie.
    const response = await fetch(`${origin}/api/settings`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${mintToken("host.admin")}`,
        origin: "https://shell.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ systemPrompt: "from the panel" }),
    });
    expect(response.status).toBe(200);
  });

  it("refuses the API to a caller with neither credential shape", async () => {
    // Two clients, two shapes — the Shell panel's delegated token and the settings page's own
    // session — and neither present means refused, not anonymous.
    const response = await fetch(`${origin}/api/settings`);
    expect(response.status).toBe(401);
    expect(((await response.json()) as { code?: string }).code).toBe("unauthorized");
  });

  it("discovers MCP providers from Core and prunes toggles for apps that are gone", async () => {
    // Core is the registry; the gateway asks and keeps only the policy. Stood up as a real HTTP
    // server so the service-token header and the response shape are both exercised.
    let seenAuth: string | null = null;
    const core = createServer((request, response) => {
      seenAuth = request.headers.authorization ?? null;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          agents: { revision: "one", targets: [{ id: "com.haas.demo-app", displayName: "Demo App", offered: false, runtimeState: "running", skills: [], interfaces: [{ key: "default", url: "http://127.0.0.1:3101/api/mcp", readiness: "ready" }] }] },
          apps: [
            {
              id: "com.haas.demo-app",
              displayName: "Demo App",
              runtimeState: "running",
              interfaces: [{ name: "mcp", key: "default", url: "http://127.0.0.1:3101/api/mcp" }],
            },
            { id: "hosty.shell", displayName: "Shell", runtimeState: "running", interfaces: [] },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => core.listen(0, resolve));
    const coreOrigin = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;

    // A toggle for an app Core no longer lists must not survive: otherwise an uninstall/reinstall
    // cycle silently resurrects a provider the operator once enabled.
    await settings.update({ mcpProviders: { "com.example.gone": true } });

    const directory = new ProviderDirectory(coreOrigin, "service-token", "hosty.harness");
    const withProviders = createGatewayServer(manager, new FakeHarnessAdapter(), settings, directory);
    await new Promise<void>((resolve) => withProviders.listen(0, resolve));
    const providerOrigin = `http://127.0.0.1:${(withProviders.address() as AddressInfo).port}`;

    // try/finally, not trailing closes: a failed assertion would otherwise leak a listening socket
    // for the rest of the file, and a leaked listener is exactly how one broken test turns into an
    // unrelated flaky one later.
    try {
      const response = await fetch(`${providerOrigin}/api/settings`, {
        headers: { authorization: `Bearer ${mintToken("host.admin")}` },
      });
      const body = (await response.json()) as {
        providers: Array<{ appId: string; url: string | null; running: boolean }>;
        discovery: string;
        settings: { mcpProviders: Record<string, boolean> };
      };

      expect(seenAuth).toBe("Bearer service-token");
      expect(body.discovery).toBe("ok");
      // Only the app that declares `mcp` — Shell declares none and must not appear.
      expect(body.providers.map(p => { const { policyIdentity: _identity, ...rest } = p as typeof p & { policyIdentity?: string }; return rest; })).toMatchObject([
        {
          appId: "com.haas.demo-app",
          displayName: "Demo App",
          url: "http://127.0.0.1:3101/api/mcp",
          running: true, offered: false,
          // Every declaration with the key Core resolved it under. Dropping the key renamed the
          // tools of any non-default interface, which is exactly what the facade's naming must not
          // do — it has to match the CLI connector's.
          interfaces: [{ key: "default", url: "http://127.0.0.1:3101/api/mcp" }],
        },
      ]);
      expect(body.settings.mcpProviders).toEqual({ "com.haas.demo-app": false });
    } finally {
      await new Promise((resolve) => withProviders.close(resolve));
      await new Promise((resolve) => core.close(resolve));
    }
  });

  it("offers Core as the first provider when its MCP URL is configured, on by default and never pruned", async () => {
    // Core is not an app: it is not in the roster Core lists, so it has to be added by the surface
    // that wants it and kept out of the pruning that roster drives. Both halves are asserted — the
    // row being present, and an explicit "off" surviving the read that prunes.
    let offered = true;
    const core = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ apps: [], agents: { revision: String(offered), targets: [{ id: "hosty:core", displayName: "Hosty Core", offered, runtimeState: "running", skills: [], interfaces: [{ key: "default", url: "http://core/api/mcp", readiness: "ready" }] }] } }));
    });
    await new Promise<void>((resolve) => core.listen(0, resolve));
    const coreOrigin = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;

    const directory = new ProviderDirectory(coreOrigin, "service-token", "hosty.harness", `${coreOrigin}/api/mcp`);
    const withCore = createGatewayServer(manager, new FakeHarnessAdapter(), settings, directory);
    await new Promise<void>((resolve) => withCore.listen(0, resolve));
    const coreGateway = `http://127.0.0.1:${(withCore.address() as AddressInfo).port}`;
    const headers = { authorization: `Bearer ${mintToken("host.admin")}` };

    try {
      const initial = (await (await fetch(`${coreGateway}/api/settings`, { headers })).json()) as {
        providers: Array<{ appId: string; displayName: string; url: string | null; running: boolean }>;
        settings: { mcpProviders: Record<string, boolean>; mcpAutoAllow: Record<string, boolean> };
      };
      expect(initial.providers.map(p => { const { policyIdentity: _identity, ...rest } = p as typeof p & { policyIdentity?: string }; return rest; })).toMatchObject([
        {
          appId: "hosty:core",
          displayName: "Hosty Core",
          url: `${coreOrigin}/api/mcp`,
          running: true, offered: true,
          interfaces: [{ key: "default", url: `${coreOrigin}/api/mcp` }],
        },
      ]);
      expect(initial.settings.mcpProviders).toEqual({ "hosty:core": true });
      expect(initial.settings.mcpAutoAllow).toEqual({ "hosty:core": true });

      offered = false;
      // Only Core changes the offer; legacy writes are rejected.
      await fetch(`${coreGateway}/api/settings`, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ mcpProviders: { "hosty:core": false } }),
      });
      const reread = (await (await fetch(`${coreGateway}/api/settings`, { headers })).json()) as {
        settings: { mcpProviders: Record<string, boolean> };
      };
      expect(reread.settings.mcpProviders).toEqual({ "hosty:core": false });
    } finally {
      await new Promise((resolve) => withCore.close(resolve));
      await new Promise((resolve) => core.close(resolve));
    }
  });

  it("reports discovery as unavailable rather than as an empty fleet", async () => {
    // An unreachable Core and a host where genuinely no app declares MCP are different facts, and
    // showing the first as the second would quietly tell the operator their apps vanished.
    const directory = new ProviderDirectory("http://127.0.0.1:1", "service-token", "hosty.harness");
    const server2 = createGatewayServer(manager, new FakeHarnessAdapter(), settings, directory);
    await new Promise<void>((resolve) => server2.listen(0, resolve));
    const origin2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;

    try {
      const response = await fetch(`${origin2}/api/settings`, {
        headers: { authorization: `Bearer ${mintToken("host.admin")}` },
      });
      const body = (await response.json()) as { discovery: string; providers: unknown[] };
      expect(body.discovery).toBe("unavailable");
      expect(body.providers.map(p => { const { policyIdentity: _identity, ...rest } = p as typeof p & { policyIdentity?: string }; return rest; })).toMatchObject([]);
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }
  });

  it("does not wipe provider toggles when Core answers 200 with a malformed body", async () => {
    // The dangerous path: a 200 whose body is not the expected shape would otherwise read as an
    // empty fleet, flow into prune([]) and permanently delete every toggle the operator had set.
    const core = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ unexpected: "shape" }));
    });
    await new Promise<void>((resolve) => core.listen(0, resolve));
    const coreOrigin = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;

    await settings.update({ mcpProviders: { "com.example.notes": true } });
    const directory = new ProviderDirectory(coreOrigin, "service-token", "hosty.harness");
    const server3 = createGatewayServer(manager, new FakeHarnessAdapter(), settings, directory);
    await new Promise<void>((resolve) => server3.listen(0, resolve));
    const origin3 = `http://127.0.0.1:${(server3.address() as AddressInfo).port}`;

    try {
      const response = await fetch(`${origin3}/api/settings`, {
        headers: { authorization: `Bearer ${mintToken("host.admin")}` },
      });
      const body = (await response.json()) as {
        discovery: string;
        settings: { mcpProviders: Record<string, boolean> };
      };
      expect(body.discovery).toBe("unavailable");
      expect(body.settings.mcpProviders).toEqual({});
      expect((await settings.read()).mcpProviders["com.example.notes"]).toBe(true);
    } finally {
      await new Promise((resolve) => server3.close(resolve));
      await new Promise((resolve) => core.close(resolve));
    }
  });

  it("drops a failed harness run so the next message starts a fresh one", async () => {
    let starts = 0;
    const failing: import("./harness/adapter.js").HarnessAdapter = {
      name: "failing",
      capabilities: { questions: false, appMcp: false, liveReconfigure: false, autoAllow: false, denyReason: false },
      probe: async () => ({ available: true }),
      start: (options) => {
        starts += 1;
        const runIndex = starts;
        return {
          send: () =>
            queueMicrotask(() => {
              if (runIndex === 1) {
                options.onEvent({ type: "error", message: "boom" });
              } else {
                options.onEvent({ type: "assistant_text", text: "recovered" });
                options.onEvent({ type: "result", status: "success" });
              }
            }),
          resolveApproval: () => false,
          resolveQuestion: () => false,
          setMcpServers: async () => false,
          interrupt: async () => {},
          stop: async () => {},
        };
      },
    };
    const localManager = new SessionManager(
      store,
      failing,
      new AuditReporter(null, null, "hosty.harness"),
      dataDir,
    );
    const record = await localManager.createSession({ createdBy: "user_admin" });

    await localManager.postMessage(record.id, "first");
    await waitFor(async () => {
      const current = await localManager.getSession(record.id);
      return current?.status === "failed" ? current : null;
    }, "failed status");

    await localManager.postMessage(record.id, "second");
    await waitFor(async () => {
      const events = await store.readEvents(record.id);
      return events.some((event) => event.type === "assistant_text" && event.text === "recovered")
        ? events
        : null;
    }, "recovery on a fresh run");
    expect(starts).toBe(2);
    await localManager.shutdown();
  });

  it("sweeps sessions past retention", async () => {
    const record = await manager.createSession({ createdBy: "user_admin" });
    const fresh = await manager.createSession({ createdBy: "user_admin" });

    const stale = (await manager.getSession(record.id))!;
    stale.updatedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await store.saveRecord(stale);

    const deleted = await manager.sweepRetention();
    expect(deleted).toEqual([record.id]);
    expect(await store.readRecord(record.id)).toBeNull();
    expect(await store.readRecord(fresh.id)).not.toBeNull();
  });
});
