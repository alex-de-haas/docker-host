import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentMcpPolicy, AgentMcpSelection, AgentMcpTarget } from "@hosty-sdk/app/agent";
import type { ProviderAuthority } from "./core.js";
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
  const credential = { url: "http://unrelated.invalid/mcp", token: "test-only-token", expiresAt: "2099-01-01T00:00:00Z" };
  const mint = vi.fn(async () => credential);
  const authority = { mcp: mint } as unknown as ProviderAuthority;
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
  return { mcp, mint, credential, notify, settled, configure, catalog, mode, authorize };
}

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
  const listen = async (server: Server) => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  };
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
