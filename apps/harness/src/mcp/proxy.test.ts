import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpToolPolicy } from "./policy.js";
import { McpProxy, type MintedToken } from "./proxy.js";

// The proxy is driven over real sockets against a real upstream, because the properties that matter
// are transport-level: which credential the app actually receives, when it is minted, and what a
// caller sees when the chain has run out. A mocked fetch would assert the shape of a call the
// harness never makes.

const APP = "com.example.notes";
const SESSION = "session-1";

interface UpstreamCall {
  authorization: string | undefined;
  method: string;
  body: string;
}

describe("per-session MCP proxy", () => {
  let upstream: Server;
  let upstreamUrl: string;
  let calls: UpstreamCall[];
  let respond: (request: IncomingMessage, response: ServerResponse, body: string) => void;

  let proxyServer: Server;
  let proxyOrigin: string;

  /** Tokens the minter will hand out, in order; a null entry is a refused (lapsed) chain. */
  let minted: (MintedToken | null | Error)[];
  let mintCalls: string[];
  let proxy: McpProxy;
  let sessionKey: string;

  async function listen(server: Server): Promise<string> {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  function call(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${proxyOrigin}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${sessionKey}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
      ...init,
    });
  }

  /** Registers the session and keeps the key `call()` will present. */
  function register(targets = [{ appId: APP, url: `${upstreamUrl}/api/mcp` }]): void {
    sessionKey = proxy.register(SESSION, targets);
  }

  beforeEach(async () => {
    calls = [];
    respond = (_request, response, body) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(body);
    };
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        calls.push({
          authorization: request.headers.authorization,
          method: request.method ?? "",
          body: Buffer.concat(chunks).toString("utf8"),
        });
        respond(request, response, JSON.stringify({ jsonrpc: "2.0", id: 7, result: { tools: [] } }));
      });
    });
    upstreamUrl = await listen(upstream);

    minted = [];
    mintCalls = [];
    proxy = new McpProxy(async (sessionId, appId) => {
      mintCalls.push(`${sessionId}:${appId}`);
      // Length-checked rather than `?? fallback`: a queued null IS the refusal under test, and `??`
      // would quietly turn it back into a working token.
      const next = minted.length > 0 ? (minted.shift() ?? null) : { token: "fallback", expiresAtMs: Date.now() + 300_000 };
      if (next instanceof Error) throw next;
      return next;
    });

    proxyServer = createServer((request, response) => {
      void proxy
        .handle(request, response, new URL(request.url ?? "/", "http://p.local").pathname)
        .then((handled) => {
          if (!handled) {
            response.writeHead(404).end();
          }
        });
    });
    proxyOrigin = await listen(proxyServer);
  });

  afterEach(async () => {
    await new Promise((resolve) => upstream.close(resolve));
    await new Promise((resolve) => proxyServer.close(resolve));
  });

  it.each(["unoffered", "url", "identity", "denied"])("retains current provider checks after a reviewed Core call disconnects (%s)", async change => {
    let offered: string | null = upstreamUrl + "/api/mcp", identity = "core-installation", denied: string[] = [];
    proxy = new McpProxy(async () => ({ token: "fixture-only", expiresAtMs: Date.now() + 60_000 }), undefined, async () => offered);
    proxy.identity = async () => identity; proxy.deniedTools = async () => denied;
    const policy = new McpToolPolicy(null, async () => {}, async () => {}, 200);
    proxy.policy = policy;
    vi.spyOn(policy, "discover").mockImplementation(async (provider, observedIdentity) => policy.catalog(provider, observedIdentity,
      [{ name: "workspace_activation", inputSchema: { type: "object" } }]));
    let retained: (() => Promise<void>) | undefined;
    proxy.platformCall = async (_id, _name, _input, guard) => { retained = guard; return { result: { state: "queued" } }; };
    register([{ appId: "hosty:core", url: offered }]);
    const route = `/internal/mcp/${SESSION}/hosty%3Acore`;
    const response = await call(route, { body: JSON.stringify({ jsonrpc: "2.0", id: "reviewed-return", method: "tools/call",
      params: { name: "workspace_activation", arguments: { kind: "return" } } }) });
    expect(await response.json()).toMatchObject({ result: { content: [{ type: "text", text: JSON.stringify({ state: "queued" }) }] } });
    expect(retained).toBeDefined(); proxy.disconnect(SESSION, retained);
    await retained!(); // The completed native HTTP response does not cancel the handed-off review.
    expect((await call(route)).status).toBe(401);
    if (change === "unoffered") offered = null;
    if (change === "url") offered = upstreamUrl + "/replacement";
    if (change === "identity") identity = "replacement-installation";
    if (change === "denied") denied = ["workspace_activation"];
    await expect(retained!()).rejects.toThrow(change === "denied" ? "disabled this tool" : "Provider changed");
    policy.cancel(SESSION); policy.close();
  });

  it.each(["hosty:core", APP])("coordinates only the reserved Core resource after current dispatch authorization (%s)", async appId => {
    register([{ appId, url: upstreamUrl+"/api/mcp" }]);
    const guard = vi.fn().mockResolvedValue(undefined);
    proxy.policy = { discover: async () => [], authorize: async () => guard } as unknown as McpToolPolicy;
    proxy.platformCall = vi.fn(async (_id, _name, _input, retained) => {
      expect(mintCalls).toHaveLength(2);
      expect(guard).toHaveBeenCalledOnce();
      expect(retained).toBe(guard);
      return { result: { state: "queued", requestId: "unchanged" } };
    });
    const response = await call(`/internal/mcp/${SESSION}/${encodeURIComponent(appId)}`, { body: JSON.stringify({ jsonrpc: "2.0", id: 8,
      method: "tools/call", params: { name: "select_app_execution_target", arguments: { input: { requestId: "unchanged" } } } }) });
    const value = await response.json() as { result: { content: { text: string }[] } };
    expect(response.status).toBe(200);
    if (appId === "hosty:core") {
      expect(proxy.platformCall).toHaveBeenCalledOnce();
      expect(JSON.parse(value.result.content[0]!.text)).toEqual({ state: "queued", requestId: "unchanged" });
      expect(calls).toHaveLength(0);
    } else {
      expect(proxy.platformCall).not.toHaveBeenCalled(); expect(calls).toHaveLength(1);
    }
  });

  it("does not admit client source coordination after the reviewed tool is revoked", async () => {
    register([{ appId: "hosty:core", url: upstreamUrl+"/api/mcp" }]);
    proxy.policy = { discover: async () => [], authorize: async () => async () => { throw new Error("Tool disabled"); } } as unknown as McpToolPolicy;
    proxy.platformCall = vi.fn();
    const response = await call(`/internal/mcp/${SESSION}/hosty%3Acore`, { body: JSON.stringify({ jsonrpc: "2.0", id: 8,
      method: "tools/call", params: { name: "prepare_workspace", arguments: {} } }) });
    expect((await response.json() as { error: { message: string } }).error.message).toBe("Tool disabled");
    expect(proxy.platformCall).not.toHaveBeenCalled(); expect(calls).toHaveLength(0);
  });

  it("keeps the same harness route after a transient token mint failure without forwarding the interrupted mutation", async () => {
    register();
    minted.push(new Error("Core restarting"), { token: "recovered", expiresAtMs: Date.now() + 300_000 });
    const path = `/internal/mcp/${SESSION}/${APP}`;
    const first = await call(path, { body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "mutation" } }) });
    expect(first.status).toBe(503);
    expect(calls).toHaveLength(0);
    const second = await call(path);
    expect(second.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.authorization).toBe("Bearer recovered");
  });

  it.each([undefined, "upstream-session"])("scopes native request counters and forwards the negotiated upstream session (%s)", async upstreamSession => {
    register();
    const path = `/internal/mcp/${SESSION}/${APP}`;
    const observed: Array<string | string[] | undefined> = [];
    respond = (request, response, body) => {
      observed.push(request.headers["mcp-session-id"]);
      if (upstreamSession) response.setHeader("mcp-session-id", upstreamSession);
      response.end(body);
    };
    const policy = new McpToolPolicy(null, async () => {}, async () => {});
    proxy.policy = policy;
    vi.spyOn(policy, "discover").mockImplementation(async (app, identity) =>
      policy.catalog(app, identity, [{ name: "read" }]));
    const open = async () => {
      const response = await call(path, { body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize" }) });
      await response.text();
      return response.headers.get("mcp-session-id")!;
    };
    const read = async (session: string) => (await call(path, {
      headers: { authorization: `Bearer ${sessionKey}`, "content-type": "application/json", "mcp-session-id": session },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read" } }),
    })).json();
    const first = await open();
    expect(first).toBeTruthy();
    if (upstreamSession) expect(first).toBe(upstreamSession);
    expect(await read(first)).toHaveProperty("result");
    expect(observed.at(-1)).toBe(upstreamSession);
    expect(await read(first)).toHaveProperty("error.code", -32001);
    if (!upstreamSession) {
      const second = await open();
      expect(second).not.toBe(first);
      expect(await read(second)).toHaveProperty("result");
    }
  });

  it("rechecks offers for every request, resolves changed URLs, and refuses Core outages", async () => {
    let current: string | null = `${upstreamUrl}/new/mcp`;
    let available = true;
    let reached = "";
    respond = (request, response, body) => { reached = request.url!; response.end(body); };
    proxy = new McpProxy(async () => ({ token: "fresh", expiresAtMs: Date.now() + 300000 }), undefined,
      async () => { if (!available) throw new Error("Core unavailable"); return current; });
    register();
    const path = `/internal/mcp/${SESSION}/${APP}`;
    expect((await call(path)).status).toBe(200);
    expect(reached).toBe("/new/mcp");
    current = null;
    expect((await call(path)).status).toBe(403);
    available = false;
    expect((await call(path)).status).toBe(503);
    expect(calls).toHaveLength(1);
  });

  it("passes tools/list_changed through the connected SSE channel verbatim", async () => {
    register();
    const notification = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n';
    respond = (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(notification);
    };
    const result = await call(`/internal/mcp/${SESSION}/${APP}`, { method: "GET", body: undefined });
    expect(await result.text()).toBe(notification);
  });

  it("mints at request time, so a call released long after it was prepared still carries a live token", async () => {
    // The defect this feature exists for: a call paused on an approval is bound to the connection it
    // was prepared on, so re-minting into the harness config reaches the next call and never that
    // one. Here the harness's credential never changes — the session key — while the token the app
    // receives is obtained as the request goes out.
    register();
    minted = [
      // Already stale when the second call is made, exactly as a five-minute token is after an
      // operator has thought about an approval for six minutes.
      { token: "token-at-connect", expiresAtMs: Date.now() + 300_000 },
      { token: "token-at-release", expiresAtMs: Date.now() + 300_000 },
    ];

    await call(`/internal/mcp/${SESSION}/${APP}`);
    await call(`/internal/mcp/${SESSION}/${APP}`);

    expect(calls.map((entry) => entry.authorization)).toEqual([
      "Bearer token-at-connect",
      "Bearer token-at-release",
    ]);
  });

  it("requires fresh authority even while the previous token is alive", async () => {
    register();
    await call(`/internal/mcp/${SESSION}/${APP}`);
    await call(`/internal/mcp/${SESSION}/${APP}`);

    expect(mintCalls).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  it("forwards the body and the response untouched", async () => {
    register();
    const response = await call(`/internal/mcp/${SESSION}/${APP}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 7, result: { tools: [] } });
    expect(JSON.parse(calls[0]!.body)).toEqual({ jsonrpc: "2.0", id: 7, method: "tools/list" });
  });

  it("never forwards the caller's own credential", async () => {
    // The session key authorizes the hop into the proxy and must not travel onward: the app's
    // audience check is against a Core-signed delegated token, and passing anything else through
    // would be a second, unaudited credential arriving at an app endpoint.
    register();
    await call(`/internal/mcp/${SESSION}/${APP}`);

    expect(calls[0]!.authorization).toBe("Bearer fallback");
  });

  it("refuses an unknown session, an unknown app, and a wrong key identically", async () => {
    register();
    const wrongKey = await call(`/internal/mcp/${SESSION}/${APP}`, {
      headers: { authorization: "Bearer not-the-key", "content-type": "application/json" },
      body: "{}",
    });
    const unknownSession = await call(`/internal/mcp/other-session/${APP}`);
    const unknownApp = await call(`/internal/mcp/${SESSION}/com.example.other`);

    for (const response of [wrongKey, unknownSession, unknownApp]) {
      expect(response.status).toBe(401);
      expect(((await response.json()) as { code: string }).code).toBe("proxy_unauthorized");
    }
    // Nothing reached the app, and nothing was minted for a caller that could not prove itself.
    expect(calls).toHaveLength(0);
    expect(mintCalls).toHaveLength(0);

    // The permitted call belongs in this test, not only in the ones above: a proxy that refused
    // every request would satisfy the three assertions above exactly as a working gate does.
    expect((await call(`/internal/mcp/${SESSION}/${APP}`)).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("stops serving a session once it is unregistered", async () => {
    register();
    proxy.unregister(SESSION);

    expect((await call(`/internal/mcp/${SESSION}/${APP}`)).status).toBe(401);
  });

  it("answers a lapsed chain as a JSON-RPC error the model can act on", async () => {
    // Degradation is the point: the operator has not spoken for an hour, so no token can be minted.
    // A transport failure would reach the model as "the tool is broken"; a JSON-RPC error carries a
    // sentence telling it what to ask for.
    register();
    minted = [null];

    const response = await call(`/internal/mcp/${SESSION}/${APP}`);
    const body = (await response.json()) as { id: number; error: { code: number; message: string } };

    expect(response.status).toBe(200);
    expect(body.id).toBe(7);
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toMatch(/operator/i);
    expect(calls).toHaveLength(0);
  });

  it("reports an unreachable app as a bad gateway rather than as its own failure", async () => {
    // The gateway is fine and the session is fine; one hop is not. 502 keeps that distinction, so a
    // stopped app reads as a tool failing rather than as the assistant breaking.
    register([{ appId: APP, url: "http://127.0.0.1:1/api/mcp" }]);

    const response = await call(`/internal/mcp/${SESSION}/${APP}`);

    expect(response.status).toBe(502);
    expect(((await response.json()) as { code: string }).code).toBe("proxy_upstream_unreachable");
  });

  it("keeps the key stable across a re-register, so a policy change does not drop live connections", async () => {
    const first = proxy.register(SESSION, [{ appId: APP, url: `${upstreamUrl}/api/mcp` }]);
    const second = proxy.register(SESSION, [
      { appId: APP, url: `${upstreamUrl}/api/mcp` },
      { appId: "com.example.other", url: `${upstreamUrl}/api/mcp` },
    ]);

    expect(second).toBe(first);
  });

  it("drops cached tokens for a target that is no longer offered", async () => {
    // A provider switched off must stop being callable immediately. Leaving its token cached would
    // keep it working until the token happened to expire.
    register();
    await call(`/internal/mcp/${SESSION}/${APP}`);
    proxy.register(SESSION, []);

    expect((await call(`/internal/mcp/${SESSION}/${APP}`)).status).toBe(401);
  });

  it("streams an SSE response instead of holding it until the stream closes", async () => {
    // A streamable-HTTP app answers tool calls over SSE. Buffering the body would delay every event
    // until the stream ended, which for a long-running tool is never.
    respond = (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: first\n\n");
      // Left open on purpose: the assertion below must succeed before the stream ends.
      setTimeout(() => response.end(), 2_000).unref();
    };
    register();

    const response = await call(`/internal/mcp/${SESSION}/${APP}`);
    expect(response.headers.get("content-type")).toBe("text/event-stream");

    const reader = response.body!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain("first");
    await reader.cancel();
  });

  it("answers malformed percent-encoding with a 404 rather than an unhandled 500", async () => {
    // This is a public HTTP surface and `decodeURIComponent` throws on an unpaired `%`, so an
    // ordinary bad request must not arrive as an internal error.
    register();

    const response = await fetch(`${proxyOrigin}/internal/mcp/%E0%A4%A/${APP}`, {
      method: "POST",
      headers: { authorization: `Bearer ${sessionKey}` },
      body: "{}",
    });

    expect(response.status).toBe(404);
    expect(((await response.json()) as { code: string }).code).toBe("proxy_not_found");
  });

  it("does not put a deadline on a stream that has already started", async () => {
    // The response timeout bounds getting headers out of the app, never the body: aborting after the
    // stream is established truncates a long tool result and drops a streamable-HTTP SSE channel on a
    // fixed cycle. Driven with a 100 ms timeout and a chunk sent well after it, which is the same
    // shape as a two-minute timeout and a five-minute tool call.
    proxy = new McpProxy(async () => ({ token: "t", expiresAtMs: Date.now() + 300_000 }), 100);
    register();
    respond = (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: opened\n\n");
      setTimeout(() => {
        response.write("data: late\n\n");
        response.end();
      }, 300);
    };

    const response = await call(`/internal/mcp/${SESSION}/${APP}`);
    const received = await new Response(response.body).text();

    expect(received).toContain("data: late");
  });

  it("leaves a path that is not its own to the rest of the router", async () => {
    const response = await fetch(`${proxyOrigin}/api/sessions`);
    expect(response.status).toBe(404);
  });
});
