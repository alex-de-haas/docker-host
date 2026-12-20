import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderClient } from "./providers-server";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { Agent, fetch as speechFetch } from "undici";
vi.mock("undici", async importOriginal => {
  const original = await importOriginal<typeof import("undici")>();
  return { ...original, fetch: vi.fn((...args: Parameters<typeof original.fetch>) => globalThis.fetch(args[0] as string, args[1] as RequestInit)) };
});
const provider = { appId: "speech", key: "default", kind: "speech-to-text" as const, displayName: "Speech", version: 1, url: "http://127.0.0.1:3500/api/speech/v1", capabilities: ["recording"], available: true };
const client = () => new ProviderClient({ appId: "ordinary", coreOrigin: "http://core.test", serviceToken: "private-service" });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
describe("provider credentials", () => {
  it("binds Live SDP to the selected implementation and never forwards service credentials", async () => {
    const live = { ...provider, kind: "live" as const, installationId: "install", implementationId: "billing", url: "https://studio.test/live" };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "scoped", provider: live }))
      .mockResolvedValueOnce(Response.json({ sdp: "answer" }));
    vi.stubGlobal("fetch", fetch);
    expect(await client().startLive(live, { sdp: "offer", instructions: "hello" })).toEqual({ sdp: "answer" });
    expect(String(fetch.mock.calls[0]![0])).toMatch(/providers\/live\/token$/);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({ implementationId: "billing", installationId: "install" });
    expect(String(fetch.mock.calls[1]![0])).toBe("https://studio.test/live/sessions");
    expect(fetch.mock.calls[1]![1]).toMatchObject({ headers: { authorization: "Bearer scoped" }, redirect: "error" });
  });

  it("keeps service credentials in Core and sends only scoped authority and audio to the chosen provider", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "scoped", provider })).mockResolvedValueOnce(Response.json({ text: "hello" }));
    vi.stubGlobal("fetch", fetch);
    expect(await client().transcribe(provider, new Blob(["wave"], { type: "audio/wav" }))).toEqual({ text: "hello" });
    expect(String(fetch.mock.calls[0]![0])).toBe("http://core.test/api/internal/apps/ordinary/providers/speech-to-text/token");
    expect(fetch.mock.calls[0]![1].headers.authorization).toBe("Bearer private-service");
    expect(fetch.mock.calls[1]![1]).toMatchObject({ headers: { authorization: "Bearer scoped", "content-type": "audio/wav" }, redirect: "error" });
    expect(new TextDecoder().decode(fetch.mock.calls[1]![1].body)).toBe("wave");
  });
  it("preserves denial and never tries a provider after Core refuses permission", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ code: "app_permission_required", message: "Denied" }, { status: 403 })); vi.stubGlobal("fetch", fetch);
    await expect(client().transcribe(provider, new Blob())).rejects.toMatchObject({ code: "app_permission_required", status: 403 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("rejects incompatible interfaces before transferring audio", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ token: "scoped", provider: { ...provider, version: 2 } })); vi.stubGlobal("fetch", fetch);
    await expect(client().transcribe(provider, new Blob())).rejects.toMatchObject({ code: "provider_incompatible" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("passes cancellation through both authority and transcription calls", async () => {
    const controller = new AbortController();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "scoped", provider })).mockImplementationOnce(async (_url, options) => {
      controller.abort(); expect(options.signal.aborted).toBe(true); throw options.signal.reason;
    }); vi.stubGlobal("fetch", fetch);
    await expect(client().transcribe(provider, new Blob(), { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch.mock.calls[0]![1].signal.aborted).toBe(true);
  });
});

describe("named implementations", () => {
  const named = { ...provider, kind: "text-to-speech" as const, installationId: "install", implementationId: "work" };
  it("publishes complete snapshots and opts into named discovery separately from static discovery", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ revision: 3 }))
      .mockResolvedValueOnce(Response.json({ providers: [named] }))
      .mockResolvedValueOnce(Response.json({ providers: [] }));
    vi.stubGlobal("fetch", fetch);
    const snapshot = { revision: 3, implementations: [{ id: "work", displayName: "Work", available: true }] };
    expect(await client().publishImplementations("text-to-speech", "default", snapshot)).toEqual({ revision: 3 });
    expect(await client().listImplementations("text-to-speech")).toEqual([named]);
    expect(await client().list("text-to-speech")).toEqual([]);
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname + new URL(url).search)).toEqual([
      "/api/internal/apps/ordinary/providers/text-to-speech/implementations",
      "/api/internal/apps/ordinary/providers/text-to-speech?named=true",
      "/api/internal/apps/ordinary/providers/text-to-speech",
    ]);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ key: "default", ...snapshot });
  });

  it.each([undefined, "nl-nl"])("streams speech with authority for the selected implementation (target %s)", async targetLanguage => {
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(Uint8Array.of(1, 2)); } });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "scoped", provider: named }))
      .mockResolvedValueOnce(new Response(stream, { headers: { "content-type": "audio/pcm;rate=24000" } }));
    vi.stubGlobal("fetch", fetch);
    const speech = await client().synthesize(named, { text: "Привет", targetLanguage });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ providerAppId: named.appId, key: named.key, installationId: "install", implementationId: "work" });
    const call = fetch.mock.calls[1]![1];
    expect(call.headers.authorization).toBe("Bearer scoped");
    expect(JSON.parse(call.body)).toEqual(targetLanguage === undefined ? { text: "Привет" } : { text: "Привет", targetLanguage: "nl-NL" });
    const reader = speech.body!.getReader();
    expect((await reader.read()).value).toEqual(Uint8Array.of(1, 2));
    await reader.cancel();
  });

  it.each([{ implementationId: "personal" }, { appId: "other" }, { key: "other" }, { kind: "other" }])("refuses a substituted binding before sending section text (%j)", async change => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "scoped", provider: { ...named, ...change } }));
    vi.stubGlobal("fetch", fetch);
    await expect(client().synthesize(named, { text: "Work section" })).rejects.toMatchObject({ code: "provider_changed" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("speech deadlines", () => {
  it.each([undefined, 930_000])("preserves the default and accepts the extended explicit deadline (%j)", async timeoutMs => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "scoped", provider })).mockResolvedValueOnce(Response.json({ text: "hello" }));
    vi.stubGlobal("fetch", fetch);
    await client().transcribe(provider, new Blob(), { timeoutMs });
    expect(timeout).toHaveBeenCalledWith(timeoutMs ?? 300_000);
    expect(fetch.mock.calls[1]![1].dispatcher).toBeInstanceOf(Agent);
  });
  it.each([0, -1, 1.5, 930_001, Infinity, NaN])("rejects an invalid timeout before issuing authority (%j)", async timeoutMs => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    await expect(client().transcribe(provider, new Blob(), { timeoutMs })).rejects.toMatchObject({ code: "speech_timeout_invalid", status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("uses its own HTTP response deadline instead of a lower transport limit", async () => {
    const original = await vi.importActual<typeof import("undici")>("undici");
    const short = new Agent({ headersTimeout: 100, bodyTimeout: 100 });
    let origin = "";
    const server = createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.endsWith("/token")) response.end(JSON.stringify({ token: "scoped-test", provider: { ...provider, url: origin + "/speech" } }));
      else { request.resume(); setTimeout(() => response.end(JSON.stringify({ text: "long response" })), 2100).unref(); }
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing test listener");
    origin = `http://127.0.0.1:${address.port}`;
    try {
      await expect(original.fetch(origin + "/speech/transcriptions", { dispatcher: short })).rejects.toMatchObject({ cause: { code: "UND_ERR_HEADERS_TIMEOUT" } });
      const selected = new ProviderClient({ appId: "ordinary", coreOrigin: origin, serviceToken: "test-service" });
      vi.mocked(speechFetch).mockImplementationOnce(original.fetch);
      expect(await selected.transcribe(provider, new Blob(["wave"]), { timeoutMs: 5000 })).toEqual({ text: "long response" });
    } finally {
      await short.close(); server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 10000);
});

describe("translation providers", () => {
  const selected = { ...provider, appId: "harness", key: "claude", kind: "translation", url: "http://harness.test/api/translation/v1/claude" };
  const input = { text: "# Example\n\n- [ ] D1. Read.", targetLanguage: "ru", format: "markdown" as const };
  it("checks an exact optional connection with scoped app-only authority and encoded query values", async () => {
    const capabilities = { version: 1, ready: false, reason: "Connection changed" };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "scoped", provider: selected })).mockResolvedValueOnce(Response.json(capabilities));
    vi.stubGlobal("fetch", fetch);
    expect(await client().translationCapabilities(selected, undefined, { connection: { id: "account/with space&x", revision: "9007199254740994" } })).toEqual(capabilities);
    const url = new URL(String(fetch.mock.calls[1]![0]));
    expect(url.pathname).toBe("/api/translation/v1/claude/capabilities");
    expect([...url.searchParams]).toEqual([["connectionId", "account/with space&x"], ["connectionRevision", "9007199254740994"]]);
    expect(fetch.mock.calls[0]![1].headers.authorization).toBe("Bearer private-service");
    expect(fetch.mock.calls[0]![1].headers["X-Hosty-User-Token"]).toBeUndefined();
    expect(fetch.mock.calls[1]![1].headers).toEqual({ authorization: "Bearer scoped" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("preserves generic capability requests and refuses invalid selection before issuing authority", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "scoped", provider: selected })).mockResolvedValueOnce(Response.json({ ready: true })); vi.stubGlobal("fetch", fetch);
    await client().translationCapabilities(selected);
    expect(fetch.mock.calls[1]![0]).toBe(selected.url + "/capabilities");
    await expect(client().translationCapabilities(selected, undefined, { connection: { id: "account", revision: "1.5" } }))
      .rejects.toMatchObject({ code: "translation_connection_invalid", status: 400 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("sends Markdown and only the scoped credential to the exact selected key", async () => {
    const result = { text: "# Пример\n\n- [ ] D1. Прочитать.", targetLanguage: "ru", sourceLanguage: "auto" };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "scoped", provider: selected })).mockResolvedValueOnce(Response.json(result)); vi.stubGlobal("fetch", fetch);
    expect(await client().translate(selected, input)).toEqual(result);
    expect(String(fetch.mock.calls[0]![0])).toContain("/providers/translation/token");
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ providerAppId: "harness", key: "claude" });
    expect(fetch.mock.calls[1]).toEqual([selected.url + "/translations", expect.objectContaining({ redirect: "error", headers: { authorization: "Bearer scoped", "content-type": "application/json" }, body: JSON.stringify(input) })]);
  });
  it.each(["denied", "version", "response"])("fails closed for %s without retry or fallback", async failure => {
    const fetch = vi.fn().mockResolvedValueOnce(failure === "denied" ? Response.json({ code: "app_permission_required" }, { status: 403 })
      : Response.json({ token: "scoped", provider: { ...selected, version: failure === "version" ? 2 : 1 } })).mockResolvedValueOnce(Response.json({ text: "wrong language", targetLanguage: "en", sourceLanguage: "auto" }));
    vi.stubGlobal("fetch", fetch);
    await expect(client().translate(selected, input)).rejects.toMatchObject({ code: failure === "denied" ? "app_permission_required" : failure === "version" ? "provider_incompatible" : "provider_response_invalid" });
    expect(fetch).toHaveBeenCalledTimes(failure === "response" ? 2 : 1);
  });
  it("cancels an in-flight translation", async () => {
    const controller = new AbortController();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "scoped", provider: selected })).mockImplementationOnce(async (_u, options) => {
      controller.abort(); expect(options.signal.aborted).toBe(true); throw options.signal.reason;
    }); vi.stubGlobal("fetch", fetch);
    await expect(client().translate(selected, input, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});

it("binds mediated introspection to the actual operation, route and bytes without fabricating a caller app", async () => {
  const invocation = { version: 2, callerAppId: null, callerInstallation: null, userId: "owner", hostRole: "host.admin",
    principalId: "manual:opaque", kind: "conversation-history", key: "archive", operation: "entries.query", resourceIds: ["chat"] };
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(invocation), { status: 200 }));
  vi.stubGlobal("fetch", fetcher);
  const request = { operation: "entries.query", method: "POST", path: "/entries/query", body: '{"conversation":{"id":"chat"}}' };
  expect(await client().validateMediated("hosty_provider.2.signed", "conversation-history", request, "archive")).toEqual(invocation);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(String(url)).toBe("http://core.test/api/internal/apps/ordinary/provider/introspect-v2");
  expect(JSON.parse(init.body)).toMatchObject({ operation: "entries.query", method: "POST", path: "/entries/query", kind: "conversation-history", key: "archive" });
  expect(JSON.parse(init.body).bodyHash).toMatch(/^[a-f0-9]{64}$/);
  expect(init.headers.authorization).toBe("Bearer private-service");
  expect(init.redirect).toBe("error");
  await expect(client().validateMediated("hosty_provider.1.legacy", "conversation-history", request)).rejects.toMatchObject({ code: "token_invalid" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("keeps task workspace recovery bound to the original receipt without a user token", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ stopRequested: false, state: "idle" })); vi.stubGlobal("fetch", fetch);
  const input = { dispatch: { userId: "owner", principalId: "manual:original", requestId: "action-id" }, executionId: "execution-id", sessionId: "native-session", leaseId: "lease-id", kind: "activity" as const,
    activity: { status: "idle", leaseId: "lease-id", stopped: true, sequence: 2 } };
  expect(await client().taskWorkspace(input)).toEqual({ stopRequested: false, state: "idle" });
  expect(String(fetch.mock.calls[0]![0])).toBe("http://core.test/api/internal/apps/ordinary/task-workspace");
  const request = fetch.mock.calls[0]![1];
  expect(request.headers.authorization).toBe("Bearer private-service");
  expect(request.headers["X-Hosty-User-Token"]).toBeUndefined();
  expect(JSON.parse(request.body)).toEqual(input);
  expect(request.body).not.toContain("private-service");
});


describe("admitted agent workflow mediation", () => {
  const agent = { provider: { appId: "independent.executor", installationId: "installed-once", key: "coding" },
    sessionId: "5bc2e2c8-e7c0-4ee9-8b53-1b2be4a32764", runId: "612ac387-8ced-4d91-a217-135a51b24ab2" };
  const invocation = { version: 2, callerAppId: "independent.executor", callerInstallation: "installed-once",
    userId: "original-user", hostRole: "host.admin", principalId: "original:opaque", kind: "task-executor",
    key: "workflow", operation: "session.workflow", resourceIds: ["consumer-session"], agentExecution: agent };
  const body = JSON.stringify({ action: "task-result", input: { completed: true, result: { markdown: "Done", resources: [] } }, agent });
  const request = { operation: "session.workflow", method: "POST", path: "/sessions/consumer-session/workflow", body };

  it.each(["task-executor", "agent-sessions"] as const)("preserves the original actor and exact workflow bytes for %s", async kind => {
    const expected = { ...invocation, kind };
    const fetcher = vi.fn().mockResolvedValue(Response.json(expected)); vi.stubGlobal("fetch", fetcher);
    expect(await client().validateMediated("hosty_provider.2.signed", kind, request, "workflow")).toEqual(expected);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe("http://core.test/api/internal/apps/ordinary/provider/introspect-v2");
    expect(JSON.parse(init.body)).toEqual({ token: "hosty_provider.2.signed", kind, key: "workflow",
      operation: request.operation, method: request.method, path: request.path,
      bodyHash: createHash("sha256").update(body).digest("hex") });
    expect(init.headers.authorization).toBe("Bearer private-service");
  });

  it.each([
    undefined,
    { ...agent, runId: "" },
    { ...agent, provider: { ...agent.provider, installationId: "" } },
    { ...agent, sessionId: "bad\nidentity" },
  ])("rejects workflow introspection without a complete admitted run binding (%j)", async agentExecution => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...invocation, agentExecution })));
    await expect(client().validateMediated("hosty_provider.2.signed", "task-executor", request, "workflow"))
      .rejects.toMatchObject({ code: "token_invalid" });
  });
});
