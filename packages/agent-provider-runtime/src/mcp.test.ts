import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentMcpPolicy, AgentMcpSelection, AgentMcpTarget } from "@hosty-sdk/app/agent";
import type { McpCredential, ProviderAuthority } from "./core.js";
import type { UpstreamTool } from "./internal/mcp/upstream.js";
import { ProviderMcp, mcpTargetKey } from "./mcp.js";

const target: AgentMcpTarget = { kind: "core" };
const other: AgentMcpTarget = { kind: "app", appId: "unrelated.tools", installationId: "tools-installation", key: "mcp" };
const tools: UpstreamTool[] = [
  { name: "write", inputSchema: { type: "object" } },
  { name: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "blocked", inputSchema: { type: "object" } },
];
const pinnedRun: AgentMcpPolicy = { default: "ask", tools: {
  write: { mode: "run", definition: createHash("sha256").update(JSON.stringify(tools[0])).digest("hex") },
  blocked: { mode: "disabled" },
} };
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function fixture(workspaceEditing = false, workspaceConnectorRouting = false) {
  const notify = vi.fn(async (_run: string, _event: { approvalId: string }) => {});
  const settled = vi.fn(async () => {});
  const credential: McpCredential = { url: "http://unrelated.invalid/mcp", token: "test-only-token", expiresAt: "2099-01-01T00:00:00Z" };
  const mint = vi.fn(async () => credential);
  const ask = vi.fn<ProviderAuthority["mcpAsk"]>(async () => ({ token: "once" }));
  const dispatch = vi.fn<ProviderAuthority["mcpDispatch"]>(async () => ({ result: { content: [] } }));
  const authority = { mcp: mint, mcpAsk: ask, mcpDispatch: dispatch } as unknown as ProviderAuthority;
  const mcp = new ProviderMcp(authority, () => "http://provider.invalid", notify, settled, undefined, workspaceEditing, workspaceConnectorRouting), runs = new Set<string>();
  cleanups.push(() => { for (const run of runs) mcp.close(run); });
  const configure = async (run: string, targets: NonNullable<AgentMcpSelection["targets"]>) => {
    runs.add(run);
    const configured = await mcp.configure(run, "original-admission", { targets });
    return Object.keys(configured.servers);
  };
  const catalog = (key: string, value = target) => mcp.policy.catalog(key, mcpTargetKey(value), tools);
  const mode = (key: string, tool: string, value = target) => mcp.policy.mode(key, mcpTargetKey(value), tool);
  const authorize = (run: string, key: string, tool = "write") => mcp.policy.authorize(run, key, mcpTargetKey(target), randomUUID(), tool, {}, new AbortController().signal);
  return { mcp, mint, ask, dispatch, credential, notify, settled, configure, catalog, mode, authorize };
}

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

async function traffic(selected = target, revision: string | null = "core-1", mode: "run" | "ask" = "run",
  rules?: McpCredential["toolRules"]) {
  const f = fixture(), run = randomUUID();
  const methods: string[] = [], tokens: string[] = [];
  const state = { tools, status: 200, beforeList: vi.fn(async () => {}) };
  const start = async (server: Server) => {
    const url = await listen(server);
    cleanups.push(() => { server.closeAllConnections(); server.close(); });
    return url;
  };
  f.credential.url = await start(createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const { method, id } = JSON.parse(Buffer.concat(chunks).toString());
    methods.push(method);
    tokens.push(req.headers.authorization!);
    if (method === "notifications/initialized") { res.writeHead(202).end(); return; }
    const result = method === "tools/list" ? { tools: state.tools } : { content: [] };
    if (method === "tools/list") await state.beforeList();
    res.writeHead(state.status, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }));
  const origin = await start(createServer((req, res) => { void f.mcp.proxy.handle(req, res, req.url!); }));
  if (revision) f.credential.catalogRevision = revision;
  if (rules) { f.credential.toolRules = rules; f.credential.toolRevision = "review-1"; }
  f.mint.mockImplementation(async () => ({ ...f.credential }));
  const selection = { targets: [{ target: selected, policy: { default: mode } }] };
  const configure = () => f.mcp.configure(run, "original-admission", selection);
  const server = Object.values((await configure()).servers)[0] as { headers: Record<string, string>; url: string };
  cleanups.push(() => f.mcp.close(run));
  const url = new URL(new URL(server.url).pathname, origin);
  let nextId = 0;
  const rpc = async (method = "tools/call", name = "write", args: unknown = {}) => {
    const response = await fetch(url, { method: "POST", headers: { ...server.headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params: { name, arguments: args } }) });
    return { status: response.status, body: await response.json() };
  };
  const approve = async () => {
    await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
    expect(f.mcp.resolve(run, f.notify.mock.calls[0]![1].approvalId, true)).toBe(true);
  };
  return { ...f, run, state, rpc, methods, tokens, configure, approve };
}

const discovery = ["initialize", "notifications/initialized", "tools/list"];

const reviewedWrite = { name: "write", mode: "run" as const,
  digest: createHash("sha256").update('{"inputSchema":{"type":"object"},"name":"write"}').digest("hex") };
const askWrite = { ...reviewedWrite, mode: "ask" as const };

// Shared vectors with McpAppToolHttpTests. The upstream serializes parsed numbers again,
// so Core and the provider see different spellings of the same schema.
it.each([
  ["[1.0,-0,1e-3,1e-7,1e21,5e-324,1.7976931348623157e308,-12.5]", "81e0d15676f73b6ad0620c9e9c6f0d9124d4b056ff67fd8f2998418f475b5153"],
  ["[1e0,0.000001,1e20,-1e+23,9007199254740992]", "caa053336e6915e82c23ea5f370430159cfa26bf083b095f429b8f70a38368fe"],
])("matches Core's reviewed numeric schema digest for %s", async (json, digest) => {
  const f = await traffic(other, null, "run", [{ ...reviewedWrite, digest }]);
  f.state.tools = [{ name: "write", inputSchema: { type: "object", enum: JSON.parse(json) } }];
  expect((await f.rpc("tools/list")).body).toMatchObject({ result: { tools: [{ name: "write" }] } });
  f.state.tools = [{ name: "write", inputSchema: { type: "object", enum: [2] } }];
  expect((await f.rpc("tools/list")).body).toMatchObject({ result: { tools: [] } });
});

it("filters managed discovery and rejects unreviewed calls without adding requests on warm run calls", async () => {
  const f = await traffic(target, "catalog", "run", [reviewedWrite]);
  expect((await f.rpc("tools/list")).body).toMatchObject({ result: { tools: [tools[0]] } });
  expect(f.mcp.policy.snapshot()).toMatchObject([{ tools: [tools[0]] }]);
  expect((await f.rpc("tools/call", "read")).body).toHaveProperty("error");
  expect((await f.rpc()).body).toHaveProperty("result");
  expect((await f.rpc()).body).toHaveProperty("result");
  expect(f.methods).toEqual([...discovery, "tools/call", "tools/call"]);
  expect(f.mint).toHaveBeenCalledOnce();
  expect(f.ask).not.toHaveBeenCalled();
  f.credential.toolRules = [];
  f.credential.toolRevision = "review-2";
  await f.configure();
  expect((await f.rpc("tools/list")).body).toMatchObject({ result: { tools: [] } });
  expect((await f.rpc()).body).toHaveProperty("error");
});

it.each(["run", "ask"] as const)("uses one Core confirmation despite a local %s and never caches the approved bearer", async mode => {
  const f = await traffic(target, "catalog", mode, [askWrite]);
  const args = { text: "exact arguments", nested: [1, null] };
  expect((await f.rpc("tools/call", "write", args)).body).toHaveProperty("result");
  expect(f.ask).toHaveBeenCalledExactlyOnceWith(f.credential.token, "write", args, expect.any(AbortSignal));
  expect(f.notify).not.toHaveBeenCalled();
  expect(f.tokens.at(-1)).toBe("Bearer once");
  f.ask.mockRejectedValueOnce(new Error("denied"));
  expect((await f.rpc()).body).toHaveProperty("error");
  expect(f.ask).toHaveBeenCalledTimes(2);
  expect(f.ask.mock.calls[1]![0]).toBe(f.credential.token);
  expect(f.methods).toEqual([...discovery, ...discovery, "tools/call"]);
  expect(f.tokens.filter(token => token === "Bearer once")).toHaveLength(1);
  expect(f.dispatch).not.toHaveBeenCalled();
});

it("redeems each concurrent app ask at Core with its own arguments and never forwards the ticket", async () => {
  const f = await traffic(other, null, "run", [askWrite]);
  f.ask.mockImplementation(async (_token, _tool, args) => ({ token: "ticket:" + JSON.stringify(args) }));
  f.dispatch.mockImplementation(async (token, _tool, args) => {
    expect(token).toBe("ticket:" + JSON.stringify(args));
    return { result: { content: [{ type: "text", text: "saved" }], structuredContent: { args } } };
  });
  const writes = [{ id: 1, nested: ["one"] }, { id: 2, nested: ["two"] }];
  const results = await Promise.all(writes.map(input => f.rpc("tools/call", "write", input)));
  expect(f.dispatch).toHaveBeenCalledTimes(2);
  for (const [index, args] of writes.entries()) expect(results[index]!.body).toMatchObject({
    result: { content: [{ type: "text", text: "saved" }], structuredContent: { args } },
  });
  expect(f.methods).not.toContain("tools/call");
  expect(new Set(f.tokens)).toEqual(new Set(["Bearer " + f.credential.token]));
});

it("never retries a failed app dispatch or falls back to the app with its ticket", async () => {
  const f = await traffic(other, null, "run", [askWrite]);
  f.dispatch.mockRejectedValueOnce(new Error("outcome unknown"));
  expect((await f.rpc()).body).toMatchObject({ error: { message: "outcome unknown" } });
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith("once", "write", {}, expect.any(AbortSignal));
  expect(f.methods).not.toContain("tools/call");
});

it("keeps ordinary managed app calls on the direct route", async () => {
  const f = await traffic(other, null, "run", [reviewedWrite]);
  expect((await f.rpc()).body).toHaveProperty("result");
  expect(f.methods).toEqual([...discovery, "tools/call"]);
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.ask).not.toHaveBeenCalled();
});

it("refuses an older approval when the Core tool revision changes independently of the catalog", async () => {
  const f = await traffic(target, "catalog", "run", [askWrite]);
  f.ask.mockImplementationOnce(async () => { f.credential.toolRevision = "review-2"; return { token: "obsolete" }; });
  expect((await f.rpc()).body).toHaveProperty("error");
  expect(f.methods).toEqual(discovery);
});

it("denies changed app definitions before and after a Core confirmation", async () => {
  const f = await traffic(other, null, "run", [askWrite]);
  expect((await f.rpc("tools/list")).body).toMatchObject({ result: { tools: [tools[0]] } });
  f.ask.mockImplementationOnce(async () => {
    f.state.tools = [{ ...tools[0]!, description: "changed" }];
    return { token: "obsolete" };
  });
  expect((await f.rpc()).body).toHaveProperty("error");
  expect((await f.rpc("tools/list")).body).toMatchObject({ result: { tools: [] } });
  expect((await f.rpc()).body).toHaveProperty("error");
  expect(f.ask).toHaveBeenCalledOnce();
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.methods).not.toContain("tools/call");
});

it("aborts pending Core approval when the run closes", async () => {
  const f = await traffic(target, "catalog", "run", [askWrite]);
  f.ask.mockImplementationOnce((_token, _tool, _args, signal) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("closed")), { once: true })));
  const call = f.rpc();
  await vi.waitFor(() => expect(f.ask).toHaveBeenCalledOnce());
  f.mcp.close(f.run);
  expect((await call).body).toHaveProperty("error");
  expect(f.methods).toEqual(discovery);
});

it("rejects incomplete or ambiguous Core grants instead of silently adopting legacy defaults", async () => {
  const f = fixture();
  f.credential.toolRules = [];
  await expect(f.configure("run", [{ target }])).rejects.toThrow("Core tool rules");
  f.credential.toolRevision = "review";
  f.credential.toolRules = [askWrite, reviewedWrite];
  await expect(f.configure("run", [{ target }])).rejects.toThrow("Core tool rules");
  f.credential.toolRules = [{ ...reviewedWrite, digest: "bad-digest" }];
  await expect(f.configure("run", [{ target }])).rejects.toThrow("Core tool rules");
});

it("shares Core discovery within a registration and sends only the actual RPC on warm calls", async () => {
  const f = await traffic();
  const responses = await Promise.all([f.rpc(), f.rpc(), f.rpc()]);
  for (const response of responses) expect(response).toMatchObject({ status: 200, body: { result: { content: [] } } });
  expect(f.methods).toEqual([...discovery, "tools/call", "tools/call", "tools/call"]);
  f.methods.length = 0;
  await f.rpc();
  expect(f.methods).toEqual(["tools/call"]);
  expect(f.mint).toHaveBeenCalledOnce();
  await f.rpc("tools/list");
  expect(f.methods).toEqual(["tools/call", ...discovery]);
  f.methods.length = 0;
  f.credential.token = "new-selection";
  await f.configure();
  await f.rpc();
  expect(f.methods).toEqual([...discovery, "tools/call"]);
  expect(f.tokens.at(-1)).toBe("Bearer new-selection");
});

it("invalidates a rejected credential without replaying a potentially completed operation", async () => {
  const f = await traffic();
  await f.rpc("tools/list");
  f.state.status = 403;
  expect((await f.rpc()).status).toBe(403);
  f.mint.mockRejectedValueOnce(new Error("revoked"));
  expect((await f.rpc()).status).toBe(503);
  expect(f.methods).toEqual([...discovery, "tools/call"]);
  expect(f.mint).toHaveBeenCalledTimes(2);
});

it("renews near expiry, shares the refresh and refuses an expired replacement", async () => {
  const f = await traffic();
  const now = vi.spyOn(Date, "now");
  try {
    now.mockReturnValue(Date.parse(f.credential.expiresAt) - 2000);
    f.credential.expiresAt = "2099-01-01T00:05:00Z";
    f.credential.token = "renewed";
    await Promise.all([f.rpc(), f.rpc()]);
    expect(f.mint).toHaveBeenCalledTimes(2);
    expect(f.methods).toEqual([...discovery, "tools/call", "tools/call"]);
    expect(new Set(f.tokens)).toEqual(new Set(["Bearer renewed"]));
    now.mockReturnValue(Date.parse(f.credential.expiresAt));
    expect((await f.rpc()).status).toBe(503);
    expect(f.methods).toHaveLength(5);
  } finally { now.mockRestore(); }
});

it("keeps a late tools/list from replacing the new Core catalog after renewal", async () => {
  const f = await traffic();
  let release!: () => void;
  f.state.tools = tools.slice(1);
  f.state.beforeList.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const stale = f.rpc("tools/list");
  await vi.waitFor(() => expect(f.state.beforeList).toHaveBeenCalledOnce());
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(f.credential.expiresAt));
  try {
    f.credential.expiresAt = "2099-01-01T00:05:00Z";
    f.credential.catalogRevision = "core-2";
    f.state.tools = tools;
    expect((await f.rpc("tools/list")).body).toHaveProperty("result");
  } finally { now.mockRestore(); release(); }
  expect((await stale).body).toMatchObject({ error: { code: -32001 } });
  expect((await f.rpc()).body).toHaveProperty("result");
  expect(f.methods).toEqual([...discovery, ...discovery, "tools/call"]);
});

it.each([target, other])("keeps live discovery and checks the final URL on an unversioned $kind route", async selected => {
  const f = await traffic(selected, null);
  await f.rpc();
  expect(f.mint).toHaveBeenCalledTimes(3); // configure, discovery, dispatch
  expect(f.methods).toEqual([...discovery, "tools/call"]);
  f.mint.mockResolvedValueOnce(f.credential).mockResolvedValueOnce({ ...f.credential, url: "http://moved.invalid/mcp" });
  expect((await f.rpc()).body).toMatchObject({ error: { code: -32001 } });
  expect(f.methods).toEqual([...discovery, "tools/call", ...discovery]);
});

it("uses fresh authority after a delayed approval without sending the old token", async () => {
  const f = await traffic(target, "before", "ask");
  const pending = f.rpc();
  f.credential.token = "after-approval";
  await f.approve();
  expect((await pending).body).toHaveProperty("result");
  expect(f.mint).toHaveBeenCalledTimes(2);
  expect(f.methods).toEqual([...discovery, ...discovery, "tools/call"]);
  expect(f.tokens.at(-1)).toBe("Bearer after-approval");
});

it("refreshes authority after a human approval and rejects a different Core catalog", async () => {
  const f = await traffic(target, "before", "ask");
  const pending = f.rpc();
  f.credential.catalogRevision = "after";
  await f.approve();
  expect((await pending).body).toMatchObject({ error: { code: -32001 } });
  expect(f.mint).toHaveBeenCalledTimes(2);
  expect(f.methods).toEqual(discovery);
});

it("rejects an app definition changed during approval even at the same address", async () => {
  const f = await traffic(other, null, "ask");
  const pending = f.rpc();
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
  f.state.tools = [{ ...tools[0]!, description: "different operation" }];
  await f.approve();
  expect((await pending).body).toMatchObject({ error: { code: -32001 } });
  expect(f.methods).toEqual([...discovery, ...discovery]);
});

it("identifies only the run's reviewed Core workspace route, including when its policy omits preparation", async () => {
  const { mcp } = fixture(true, true), run = randomUUID();
  try {
    const config = await mcp.configure(run, "admitted", { targets: [{ target, tools: ["list_apps"] }, { target: other, tools: ["prepare_workspace"] }] });
    const [core, unrelated] = Object.entries(config.servers);
    expect(core![1]).toHaveProperty("workspacePreparation", true);
    expect(unrelated![1]).not.toHaveProperty("workspacePreparation");
    expect(mcp.proxy.allowedTool!(run, core![0], "prepare_workspace")).toBe(false);
  } finally { mcp.close(run); }
});

it("isolates restarted RPC counters on stateless targets and recovers a lost write with its original operation ID", async () => {
  const f = fixture(), run = randomUUID();
  const writes: unknown[] = [], receipts = new Map<string, number>();
  const toolCalls: Array<[number, string]> = [];
  const upstreamSessionIds: unknown[] = [];
  const discoveryIds: unknown[] = [];
  const upstream = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    upstreamSessionIds.push(req.headers["mcp-session-id"]);
    let result: unknown = {};
    if (rpc.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
    }
    if (rpc.method === "notifications/initialized") { res.writeHead(202).end(); return; }
    if (rpc.method === "tools/list") { discoveryIds.push(rpc.id); result = { tools }; }
    if (rpc.method === "tools/call") {
      toolCalls.push([rpc.id, rpc.params.name]);
      result = { content: [] };
    }
    if (rpc.method === "tools/call" && rpc.params.name === "write") {
      const input = rpc.params.arguments;
      writes.push(input);
      if (!receipts.has(input.requestId)) {
        receipts.set(input.requestId, receipts.size + 1);
        req.socket.destroy(); // The operation completed, then its response was lost.
        return;
      }
      result = { content: [{ type: "text", text: String(receipts.get(input.requestId)) }] };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  const proxy = createServer((req, res) => { void f.mcp.proxy.handle(req, res, req.url!); });
  const reconnected = new Client({ name: "native-client", version: "1" });
  try {
    f.credential.url = await listen(upstream);
    const origin = await listen(proxy);
    const config = await f.mcp.configure(run, "admitted", { targets: [{ target, policy: { default: "run" } }] });
    const server = Object.values(config.servers)[0] as { headers: Record<string, string>; url: string };
    const url = new URL(new URL(server.url).pathname, origin);
    const rpc = (session: string | null, id: number, method: string, params = {}) => fetch(url, {
      method: "POST", headers: { ...server.headers, "content-type": "application/json", ...(session ? { "mcp-session-id": session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const opened = await rpc(null, 0, "initialize");
    const first = opened.headers.get("mcp-session-id");
    await opened.json();
    expect(first).toBeTruthy();
    const write = { name: "write", arguments: { requestId: randomUUID(), value: 42 } };
    f.mint.mockRejectedValueOnce(new Error("Core unavailable"));
    expect((await rpc(first, 1, "tools/call", write)).status).toBe(503);
    expect(writes).toEqual([]);
    expect((await rpc(first, 1, "tools/call", write)).status).toBe(502);
    expect(writes).toEqual([write.arguments]);
    expect(await (await rpc(first, 1, "tools/call", write)).json()).toMatchObject({ error: { code: -32001 } });

    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: server.headers } });
    await reconnected.connect(transport);
    expect(transport.sessionId).toBeTruthy();
    expect(transport.sessionId).not.toBe(first);
    expect(await reconnected.callTool({ name: "read" })).toMatchObject({ content: [] });
    expect(await (await rpc(first, 1, "tools/call", { name: "read" })).json()).toMatchObject({ error: { code: -32001 } });
    expect(await reconnected.callTool(write)).toMatchObject({ content: [{ type: "text", text: "1" }] });
    expect(writes).toEqual([write.arguments, write.arguments]);
    expect(toolCalls).toEqual([[1, "write"], [1, "read"], [2, "write"]]);
    expect(receipts.size).toBe(1);
    expect(new Set(upstreamSessionIds)).toEqual(new Set([undefined]));
    expect(new Set(discoveryIds).size).toBe(discoveryIds.length);
    await transport.terminateSession();
    expect(transport.sessionId).toBeUndefined();
  } finally {
    await reconnected.close();
    f.mcp.close(run);
    for (const server of [proxy, upstream]) {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

it("replaces removed exceptions with inherited access and honors a new explicit Ask before dispatch", async () => {
  const f = fixture(), run = randomUUID(), [key] = await f.configure(run, [{ target, policy: pinnedRun }]);
  expect((await f.catalog(key!)).map(tool => tool.name)).toEqual(["write", "read"]);
  expect(await f.mode(key!, "write")).toBe("run"); expect(await f.mode(key!, "blocked")).toBe("disabled");
  const oldDispatch = await f.authorize(run, key!);
  await f.configure(run, [{ target }]);
  expect((await f.catalog(key!)).map(tool => tool.name)).toEqual(["write", "read", "blocked"]);
  expect(await f.mode(key!, "write")).toBe("run"); expect(await f.mode(key!, "blocked")).toBe("run");
  await (await f.authorize(run, key!))();
  expect(f.notify).not.toHaveBeenCalled();
  await f.configure(run, [{ target, policy: { default: "ask", tools: { write: { mode: "ask" } } } }]);
  await expect(oldDispatch()).rejects.toThrow("Tool policy changed");
  const pending = f.authorize(run, key!);
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
  expect(f.mcp.resolve(run, f.notify.mock.calls[0]![1].approvalId, true)).toBe(true);
  await (await pending)();
  expect(f.settled).toHaveBeenLastCalledWith(run, expect.any(String), expect.any(String), true, false);
});

it("preserves explicit Ask in Autonomous mode and refuses an unpinned Run replacement", async () => {
  const f = fixture(), run = randomUUID(), [key] = await f.configure(run, [{ target, policy: pinnedRun }]);
  await f.catalog(key!);
  await f.configure(run, [{ target, policy: { default: "run", tools: { write: { mode: "ask" }, read: { mode: "run" } } } }]);
  await f.catalog(key!);
  expect(await f.mode(key!, "write")).toBe("ask"); expect(await f.mode(key!, "read")).toBe("ask");
  const pending = f.authorize(run, key!);
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
  f.mcp.resolve(run, f.notify.mock.calls[0]![1].approvalId, true);
  await (await pending)();
  expect(f.settled).toHaveBeenLastCalledWith(run, expect.any(String), expect.any(String), true, false);
});

it("replaces read-only automatic grants and migration state when a target is updated or reselected", async () => {
  const f = fixture(), run = randomUUID(), [key] = await f.configure(run, [{ target, policy: { default: "ask", autoAllowReadOnly: true } }]);
  await f.catalog(key!); expect(await f.mode(key!, "read")).toBe("run");
  await f.configure(run, [{ target, policy: { default: "ask" } }]);
  await f.catalog(key!); expect(await f.mode(key!, "read")).toBe("ask");
  await f.configure(run, [{ target, policy: { default: "ask", autoAllowReadOnly: true } }]);
  await f.catalog(key!); expect(await f.mode(key!, "read")).toBe("run");
  await f.configure(run, []);
  await f.configure(run, [{ target, policy: { default: "ask" } }]);
  await f.catalog(key!); expect(await f.mode(key!, "read")).toBe("ask");
});

it("isolates replacement by target and run and does not restore exceptions after close", async () => {
  const f = fixture(), run = randomUUID(), otherRun = randomUUID();
  const [key, otherKey] = await f.configure(run, [{ target, policy: pinnedRun }, { target: other, policy: { default: "run" } }]);
  const [otherRunKey] = await f.configure(otherRun, [{ target, policy: pinnedRun }]);
  await f.catalog(key!); await f.catalog(otherKey!, other); await f.catalog(otherRunKey!);
  await f.configure(run, [{ target }, { target: other, policy: { default: "run" } }]);
  expect(await f.mode(key!, "write")).toBe("run");
  expect(await f.mode(otherKey!, "write", other)).toBe("run");
  expect(await f.mode(otherRunKey!, "write")).toBe("run");
  expect(await f.mode(otherRunKey!, "blocked")).toBe("disabled");
  f.mcp.close(otherRun);
  await f.configure(otherRun, [{ target }]); await f.catalog(otherRunKey!);
  expect(await f.mode(otherRunKey!, "write")).toBe("run"); expect(await f.mode(otherRunKey!, "blocked")).toBe("run");
});

it("preserves the accepted policy and routes when preparing a replacement target fails", async () => {
  const f = fixture(), run = randomUUID(), [key] = await f.configure(run, [{ target, policy: pinnedRun }]);
  await f.catalog(key!);
  f.mint.mockResolvedValueOnce(f.credential).mockRejectedValueOnce(new Error("Admission expired"));
  await expect(f.configure(run, [{ target }, { target: other }])).rejects.toThrow("Admission expired");
  expect(await f.mode(key!, "write")).toBe("run"); expect(await f.mode(key!, "blocked")).toBe("disabled");
  expect(f.mcp.proxy.allowedTool!(run, key!, "write")).toBe(true);
});

it("retains the latest policy of another run while credential preparation is pending", async () => {
  const f = fixture(), run = randomUUID(), otherRun = randomUUID();
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  f.mint.mockImplementationOnce(async () => { await ready; return f.credential; });
  const pending = f.configure(run, [{ target }]);
  const [otherKey] = await f.configure(otherRun, [{ target, policy: pinnedRun }]); await f.catalog(otherKey!);
  release(); const [key] = await pending; await f.catalog(key!);
  expect(await f.mode(key!, "write")).toBe("run");
  expect(await f.mode(otherKey!, "write")).toBe("run"); expect(await f.mode(otherKey!, "blocked")).toBe("disabled");
});

it("preserves an existing manual Ask for an unchanged target and tool definition", async () => {
  const f = fixture(), run = randomUUID(), [key] = await f.configure(run, [{ target, policy: { default: "ask" } }]); await f.catalog(key!);
  const pending = f.authorize(run, key!);
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
  await f.configure(run, [{ target, policy: { default: "ask", tools: { write: { mode: "ask" } } } }]);
  expect(f.mcp.resolve(run, f.notify.mock.calls[0]![1].approvalId, true)).toBe(true);
  await (await pending)();
  expect(f.settled).toHaveBeenLastCalledWith(run, expect.any(String), expect.any(String), true, false);
});

it("does not restore removed exceptions through concurrent catalog publication", async () => {
  const f = fixture(), run = randomUUID(), [key] = await f.configure(run, [{ target, policy: pinnedRun }]);
  await f.catalog(key!); expect(await f.mode(key!, "write")).toBe("run");
  const replacement = f.configure(run, [{ target, policy: { default: "ask" } }]);
  const discovery = f.catalog(key!);
  await replacement; await discovery;
  expect(await f.mode(key!, "write")).toBe("ask"); expect(await f.mode(key!, "blocked")).toBe("ask");
});


it("allows both Core workspace acquisition tools only when ordinary editing is enabled", async () => {
  for (const workspaceEditing of [false, true]) {
    const f = fixture(workspaceEditing), run = randomUUID();
    const [core, app] = await f.configure(run, [{ target }, { target: other }]);
    for (const tool of ["prepare_workspace", "acquire_workspace_lease"]) {
      expect(f.mcp.proxy.allowedTool!(run, core!, tool)).toBe(workspaceEditing);
      expect(f.mcp.proxy.allowedTool!(run, app!, tool)).toBe(true);
    }
    expect(f.mcp.proxy.allowedTool!(run, core!, "get_workspace_diff")).toBe(true);
  }
});
