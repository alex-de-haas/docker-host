import { afterEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { OllamaClient, ollamaUrl } from "./client.js";
import { OllamaHarnessAdapter } from "./index.js";
import { OllamaExecutor } from "./executor.js";
import { OllamaStore } from "./state.js";
import { OllamaConnections as AgentConnections } from "../connections.js";
import { validateSelection } from "@hosty/agent-provider-runtime/worker/models";
import type {
  HarnessEvent,
  HarnessRun,
  HarnessStartOptions,
} from "@hosty/agent-provider-runtime/harness/adapter";

// Existing model/metadata fixtures replace fetch. Route the owned Undici fetch
// through that seam here; mcp-transport.test exercises the actual HTTP dispatcher.
vi.mock("undici", async importOriginal => {
  const original = await importOriginal<typeof import("undici")>();
  return { ...original, fetch: (url: string, init?: RequestInit) => globalThis.fetch(url, init) };
});

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const action of cleanup.splice(0).reverse()) await action();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function directory() {
  const root = await mkdtemp(path.join(os.tmpdir(), "hosty-ollama-test-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}
const model = "qwen-fixture:27b";
type Frame = Record<string, unknown>;
const answer = (content = "Done"): Frame => ({
  model,
  message: { role: "assistant", content },
  done: true,
  prompt_eval_count: 25,
  eval_count: 5,
});
const tool = (name: string, args: Record<string, unknown>): Frame => ({
  model,
  message: {
    role: "assistant",
    content: "",
    tool_calls: [{ function: { name, arguments: args } }],
  },
  done: true,
});
function fixture(
  replies: Frame[] | ((body: any, index: number) => Frame | Frame[]),
  options: {
    context?: number;
    tags?: unknown[];
    details?: (name: string) => unknown;
  } = {},
) {
  const chats: any[] = [];
  const request = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      const route = String(url).split("/api/")[1];
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (route === "version") return Response.json({ version: "fixture" });
      if (route === "tags")
        return Response.json({ models: options.tags ?? [{ name: model }] });
      if (route === "show")
        return Response.json(
          options.details?.(body.model) ?? {
            capabilities: ["completion", "tools"],
            model_info: { "qwen.context_length": options.context ?? 32768 },
            thinking: { values: [false, "low", "medium"], default: "medium" },
          },
        );
      if (route !== "chat") throw new Error("Unexpected route: " + route);
      chats.push(body);
      const reply =
        typeof replies === "function"
          ? replies(body, chats.length - 1)
          : replies[chats.length - 1];
      if (!reply) throw new Error("Unexpected extra model call");
      const encoded = new TextEncoder().encode(
        (Array.isArray(reply) ? reply : [reply])
          .map((f) => JSON.stringify(f) + "\n")
          .join(""),
      );
      return new Response(
        new ReadableStream({
          start(c) {
            for (let i = 0; i < encoded.length; i += 7)
              c.enqueue(encoded.slice(i, i + 7));
            c.close();
          },
        }),
      );
    },
  ) as unknown as typeof fetch;
  return {
    client: new OllamaClient("http://fixture:11434", request),
    chats,
    request,
  };
}
async function start(
  f: ReturnType<typeof fixture>,
  extra: Partial<HarnessStartOptions> = {},
  root?: string,
) {
  root ??= await directory();
  const events: HarnessEvent[] = [];
  const adapter = new OllamaHarnessAdapter({
    url: "http://fixture",
    directory: path.join(root, "state"),
    client: f.client,
  });
  const run = adapter.start({
    cwd: root,
    sessionId: "conversation",
    onEvent: (e) => events.push(e),
    ...extra,
  });
  cleanup.push(() => run.stopAndWait!());
  return { root, events, run };
}
const wait = async (
  events: HarnessEvent[],
  type: HarnessEvent["type"],
  count = 1,
) => {
  await vi.waitFor(
    () =>
      expect(
        events.filter((e) => e.type === type).length,
      ).toBeGreaterThanOrEqual(count),
    { timeout: 8000, interval: 10 },
  );
  return events.filter((e) => e.type === type).at(-1)!;
};
async function allow(
  run: HarnessRun,
  events: HarnessEvent[],
  decision: "allow" | "deny" = "allow",
) {
  const e = await wait(events, "approval_request");
  if (e.type !== "approval_request") throw new Error("Missing approval");
  expect(
    await run.resolveApproval(e.approvalId, decision, "operator decision"),
  ).toBe(true);
  expect(await run.resolveApproval(e.approvalId, decision)).toBe(false);
}

it("discovers exact model tags and thinking options, disables incompatible entries and validates URLs", async () => {
  expect(ollamaUrl(undefined)).toBe("http://127.0.0.1:11434");
  expect(ollamaUrl("", true)).toBe("http://host.docker.internal:11434");
  expect(ollamaUrl("http://127.0.0.1:11434", true)).toBe(
    "http://127.0.0.1:11434",
  );
  for (const url of [
    "file:///tmp",
    "http://user:password@host",
    "http://host/?key=a",
  ])
    expect(() => ollamaUrl(url)).toThrow();
  const f = fixture([], {
    tags: [
      { name: model },
      { name: "embed:latest" },
      { name: "remote:cloud", remote_host: "cloud" },
    ],
    details: (name) => ({
      capabilities:
        name === "embed:latest" ? ["embedding"] : ["completion", "tools"],
      thinking: { values: [false, "medium"], default: "medium" },
    }),
  });
  const catalog = await f.client.models();
  expect(catalog.defaultModel).toBe(model);
  expect(catalog.models.find((m) => m.id === model)?.efforts).toEqual([
    { id: "false", label: "Off" },
    { id: "medium", label: "medium" },
  ]);
  expect(catalog.models.filter((m) => m.unavailableReason)).toHaveLength(2);
  expect(() =>
    validateSelection(
      { model: "embed:latest", reasoningEffort: null },
      catalog,
    ),
  ).toThrow();

});

it("streams Unicode text and retains context across turns and durable resume", async () => {
  const f = fixture([answer("Привет 👋"), answer("Second"), answer("Resumed")]);
  const s = await start(f, { reasoningEffort: "false" });
  s.run.send("First");
  await wait(s.events, "result");
  s.run.send("Second question");
  await wait(s.events, "result", 2);
  expect(f.chats[1].messages.some((m: any) => m.content === "Привет 👋")).toBe(
    true,
  );
  expect(f.chats[0].think).toBe(false);
  const session = s.events.find((e) => e.type === "harness_session")!;
  if (session.type !== "harness_session") throw new Error("Missing session");
  await s.run.stopAndWait!();
  const resumed = await start(
    f,
    { resumeHarnessSessionId: session.harnessSessionId },
    s.root,
  );
  resumed.run.send("Continue");
  await wait(resumed.events, "result");
  expect(
    f.chats[2].messages.some((m: any) => m.content === "Second question"),
  ).toBe(true);
  expect(
    s.events
      .filter((e) => e.type === "assistant_delta")
      .map((e) => e.text)
      .join(""),
  ).toBe("Привет 👋Second");
  expect(s.events.filter(e => e.type === "assistant_text").map(e => e.text)).toEqual(["Привет 👋", "Second"]);
  expect(resumed.events.filter(e => e.type === "assistant_text").map(e => e.text)).toEqual(["Resumed"]);
});

it("never dispatches a tool from an incomplete generation", async () => {
  const partial = tool("apply_patch", {
    path: "bad.txt",
    old_text: "",
    new_text: "bad",
  });
  delete partial.done;
  const f = fixture([partial]),
    s = await start(f);
  s.run.send("Work");
  await wait(s.events, "error");
  expect(s.events.some((e) => e.type === "tool_use")).toBe(false);
  await expect(readFile(path.join(s.root, "bad.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("rejects a patch when the inspected file changes before execution", async () => {
  const root = await directory(), executor = new OllamaExecutor(root);
  cleanup.push(() => executor.close());
  const file = path.join(root, "file.txt"), args = { path: "file.txt", old_text: "old", new_text: "new" };
  const signal = new AbortController().signal;
  await writeFile(file, "old");
  const inspected = await executor.execute("inspect_patch", args, signal);
  if (!inspected.ok || typeof inspected.result?.sha256 !== "string") throw new Error("Expected a patch source hash.");
  await writeFile(file, "operator edit");
  const patched = await executor.execute("apply_patch", args, signal, inspected.result.sha256);
  expect(patched.ok).toBe(false);
  expect(await readFile(file, "utf8")).toBe("operator edit");
});

it.each(["$$", "$&", "$`", "$'"])(
  "preserves the replacement sequence %s literally",
  async (sequence) => {
    const oldText = 'const value = "old";',
      newText = `const value = "${sequence}";`,
      prefix = "// before\n",
      suffix = "\n// after\n";
    const f = fixture([
      tool("apply_patch", {
        path: "file.js",
        old_text: oldText,
        new_text: newText,
      }),
      answer(),
    ]);
    const s = await start(f);
    await writeFile(path.join(s.root, "file.js"), prefix + oldText + suffix);
    s.run.send("Replace the value");

    await wait(s.events, "result");
    expect(await readFile(path.join(s.root, "file.js"), "utf8")).toBe(
      prefix + newText + suffix,
    );
    expect(s.events.find((e) => e.type === "tool_result")).toMatchObject({
      status: "completed",
    });
  },
);

it("applies a patch without prompting, waits for an answer, and reports a failed command as failed", async () => {
  const f = fixture([
    tool("apply_patch", {
      path: "file.txt",
      old_text: "",
      new_text: "created",
    }),
    tool("ask_user", { question: "Which check?", options: ["Quick", "Full"] }),
    tool("run_command", { command: "exit 7" }),
    answer("The check failed."),
  ]);
  const s = await start(f);
  s.run.send("Create and check");

  const question = await wait(s.events, "question_request");
  if (question.type !== "question_request") throw new Error("Missing question");
  expect(
    s.run.resolveQuestion(question.questionId, { "Which check?": "Quick" }),
  ).toBe(true);

  await wait(s.events, "result");
  expect(await readFile(path.join(s.root, "file.txt"), "utf8")).toBe("created");
  expect(s.events.find((e) => e.type === "command_result")).toMatchObject({
    exitCode: 7,
    status: "failed",
  });
  expect(s.events.some(e => e.type === "approval_request")).toBe(false);
  expect(f.chats[3].messages.at(-1).content).toContain('"status":"failed"');
});

it("stops a command's background descendants before completing its tool call", async () => {
  const root = await directory(),
    executor = new OllamaExecutor(root);
  cleanup.push(() => executor.close());
  const command = "sleep 120 & echo $! > child.pid";
  const result = await executor.execute(
    "run_command",
    { command },
    new AbortController().signal,
  );
  expect(result.ok).toBe(true);
  const pid = Number(await readFile(path.join(root, "child.pid"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
});

it("cancels a running command and closes its execution claim", async () => {
  const f = fixture([
    tool("run_command", { command: "echo $$ > shell.pid; sleep 120" }),
  ]);
  const s = await start(f);
  s.run.send("Wait");
  await vi.waitFor(
    async () =>
      expect(
        Number(await readFile(path.join(s.root, "shell.pid"), "utf8")),
      ).toBeGreaterThan(0),
    { timeout: 8000 },
  );
  const pid = Number(await readFile(path.join(s.root, "shell.pid"), "utf8"));
  await s.run.stopAndWait!();
  expect(() => process.kill(pid, 0)).toThrow();
  expect(f.chats).toHaveLength(1);
});

it("keeps dedicated file operations inside the selected workspace", async () => {
  const root = await directory(),
    outside = await directory();
  await writeFile(path.join(outside, "secret.txt"), "outside");
  await symlink(outside, path.join(root, "escape"));
  const executor = new OllamaExecutor(root);
  cleanup.push(() => executor.close());
  expect(
    (await executor.execute("list_directory", {}, new AbortController().signal))
      .ok,
  ).toBe(true);
  expect(
    await executor.execute(
      "read_file",
      { path: "escape/secret.txt" },
      new AbortController().signal,
    ),
  ).toMatchObject({ ok: false, error: expect.stringContaining("outside") });
});

it("loads nested instructions before proposing a mutation again", async () => {
  const args = { path: "nested/file.txt", old_text: "", new_text: "created" };
  const f = fixture([
    tool("apply_patch", args),
    tool("apply_patch", args),
    answer(),
  ]);
  const s = await start(f);
  await mkdir(path.join(s.root, "nested"));
  await writeFile(
    path.join(s.root, "nested/AGENTS.md"),
    "Use the nested convention.",
  );
  s.run.send("Create file");
  await wait(s.events, "result");
  expect(f.chats[1].messages[0].content).toContain(
    "Use the nested convention.",
  );
  expect(f.chats[1].messages.at(-1).content).toContain(
    "propose the action again",
  );
  expect(await readFile(path.join(s.root, "nested/file.txt"), "utf8")).toBe(
    "created",
  );
});

it("requires explicit reconciliation after an unknown effect and never replays the saved call", async () => {
  const root = await directory(),
    id = randomUUID(),
    store = new OllamaStore(path.join(root, "state"), id);
  await store.save({
    version: 1,
    id,
    conversation: "conversation",
    resource: JSON.stringify({ cwd: root }),
    summary: "",
    messages: [
      { role: "user", content: "Create file" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            function: {
              name: "apply_patch",
              arguments: {
                path: "unknown.txt",
                old_text: "",
                new_text: "no replay",
              },
            },
          },
        ],
      },
    ],
    effects: [
      {
        id: "effect",
        name: "apply_patch",
        arguments: { path: "unknown.txt" },
        status: "running",
      },
    ],
  });
  const f = fixture([answer()]),
    s = await start(
      f,
      { resumeHarnessSessionId: id },
      root,
    );
  s.run.send("Continue");
  await wait(s.events, "approval_request");
  expect(f.chats).toHaveLength(0);
  await allow(s.run, s.events);
  await wait(s.events, "result");
  expect(s.events.filter((e) => e.type === "tool_use")).toHaveLength(0);
  await expect(readFile(path.join(root, "unknown.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("preserves old history completely during bounded compaction", async () => {
  const fragments: string[] = [];
  const f = fixture(
    (body, index) => {
      if (body.messages[0].content.startsWith("Summarize conversation data")) {
        fragments.push(JSON.parse(body.messages[1].content).fragment);
        return answer("Retained objective and results.");
      }
      return answer(index === 0 ? "OLD_TAIL" : "Finished");
    },
    { context: 8192 },
  );
  const s = await start(f);
  s.run.send("A".repeat(6000));
  await wait(s.events, "result");
  s.run.send("B".repeat(3500));
  await wait(s.events, "result", 2);
  expect(fragments.join("")).toContain("OLD_TAIL");
  expect(JSON.parse(fragments.join("")).messages[0].content).toBe(
    "A".repeat(6000),
  );
  expect(s.events.some((e) => e.type === "notice")).toBe(true);
  // Auxiliary summary calls must not replace the ordinary request's context observation.
  expect(s.events.filter(e => e.type === "context_usage")).toHaveLength(2);
});

it("stores endpoint revisions without credentials and cannot rebind a reserved connection", async () => {
  const root = await directory(),
    secrets = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
    };
  const registry = new AgentConnections(
    root,
    path.join(root, "cache"),
    secrets,
    "docker",
  );
  cleanup.push(() => registry.shutdown());
  const connection = await registry.update({
    name: "Ollama",
    kind: "ollama",
    auth: "none",
  });
  expect((await registry.list()).defaults?.baseUrl).toBe(
    "http://host.docker.internal:11434",
  );
  const binding = (await registry.binding(connection.id))!,
    release = await registry.reserve(binding);
  await expect(
    registry.update({ baseUrl: "http://another:11434" }, connection.id),
  ).rejects.toMatchObject({ code: "provider_in_use" });
  release();
  const changed = await registry.update(
    { baseUrl: "http://another:11434" },
    connection.id,
  );
  expect(changed.revision).toBe(2);
  await expect(registry.adapter(binding)).rejects.toMatchObject({
    code: "provider_credentials_changed",
  });
  await registry.remove(connection.id);
  expect(secrets.get).not.toHaveBeenCalled();
  expect(secrets.set).not.toHaveBeenCalled();
  expect(secrets.delete).not.toHaveBeenCalled();
});

it("discovers authorized MCP tools, correlates results and reconnects on a later turn", async () => {
  const calls: string[] = [];
  const remote = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer scoped-test",
    );
    if (body.method.startsWith("notifications/"))
      return new Response(null, { status: 202 });
    calls.push(body.method);
    const result =
      body.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "test", version: "1" },
            capabilities: { tools: {} },
          }
        : body.method === "tools/list"
          ? {
              tools: [
                {
                  name: "lookup",
                  description: "Read scoped fixture",
                  inputSchema: {
                    type: "object",
                    properties: { key: { type: "string" } },
                    required: ["key"],
                    additionalProperties: false,
                  },
                },
              ],
            }
          : {
              content: [
                { type: "text", text: "Observed " + body.params.arguments.key },
              ],
            };
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  });
  vi.stubGlobal("fetch", remote);
  cleanup.push(async () => {
    vi.unstubAllGlobals();
  });
  const f = fixture((body, index) => {
    if (index % 3 === 2) return answer();
    if (index % 3 === 0) return tool("discover_tools", { query: "lookup" });
    const exposed = body.tools.find((t: any) =>
      t.function.name.startsWith("mcp_"),
    );
    return tool(exposed.function.name, { key: "allowed" });
  });
  const s = await start(f, {
    mcpServers: {
      fixture: {
        url: "http://scoped.invalid/mcp",
        headers: { authorization: "Bearer scoped-test" },
      },
    },
    isAutoAllowed: (name) => name === "mcp__fixture__lookup",
  });
  s.run.send("Lookup");
  await wait(s.events, "result");
  s.run.send("Again");
  await wait(s.events, "result", 2);
  expect(calls.filter((m) => m === "tools/call")).toHaveLength(2);
  expect(calls.filter((m) => m === "initialize")).toHaveLength(2);
  expect(s.events.some((e) => e.type === "approval_request")).toBe(false);
  const uses = s.events.filter(
    (e): e is Extract<HarnessEvent, { type: "tool_use" }> =>
      e.type === "tool_use" && e.toolName.startsWith("mcp__"),
  );
  expect(uses[0]).toMatchObject({
    toolName: "mcp__fixture__lookup",
    mcp: { server: "fixture", tool: "lookup" },
  });
  expect(
    s.events.find(
      (e) => e.type === "tool_result" && e.toolUseId === uses[0]!.toolUseId,
    ),
  ).toMatchObject({
    toolUseId: uses[0]!.toolUseId,
    status: "completed",
    output: "Observed allowed",
  });
});

it("rejects a saved session under another resource without contacting the model", async () => {
  const f = fixture([answer()]),
    s = await start(f);
  s.run.send("First");
  await wait(s.events, "result");
  await s.run.stopAndWait!();
  const native = s.events.find((e) => e.type === "harness_session")!;
  if (native.type !== "harness_session") throw new Error("Missing session");
  const resumed = await start(
    f,
    {
      resumeHarnessSessionId: native.harnessSessionId,
      resource: { kind: "conversation", id: "different" },
    },
    s.root,
  );
  resumed.run.send("Continue");
  await wait(resumed.events, "error");
  expect(f.chats).toHaveLength(1);
});

it("does not substitute another model after the selected model disappears", async () => {
  const f = fixture([answer()]),
    s = await start(f);
  s.run.send("First");
  await wait(s.events, "result");
  await s.run.stopAndWait!();
  const native = s.events.find((e) => e.type === "harness_session")!;
  if (native.type !== "harness_session") throw new Error("Missing session");
  const other = fixture([answer()], { tags: [{ name: "other:latest" }] });
  const resumed = await start(
    other,
    { resumeHarnessSessionId: native.harnessSessionId },
    s.root,
  );
  resumed.run.send("Continue");
  await wait(resumed.events, "error");
  expect(other.chats).toHaveLength(0);
});

it("ends an aborted managed tool wait while the attempt still owns subprocess cleanup", async () => {
  const root = await directory();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  let finishCleanup!: () => void;
  const retained = new Promise<void>(resolve => { finishCleanup = resolve; });
  const stopProcess = vi.fn(async () => retained);
  const executor = new OllamaExecutor(root, {
    spawn: () => { throw new Error("The in-process adapter does not spawn a primary agent."); },
    spawnTool: () => child as never,
    stopProcess,
    waitForTargetExit: async () => {},
  });
  const controller = new AbortController();
  try {
    const result = expect(executor.execute("list_directory", {}, controller.signal)).rejects.toThrow("Stop requested");
    controller.abort(new Error("Stop requested"));
    await result;
    expect(stopProcess).toHaveBeenCalledOnce();
  } finally {
    finishCleanup();
    await executor.close();
  }
});

it("retains cleanup ownership after a termination failure and retries it explicitly", async () => {
  if (process.platform === "win32") return;
  const root = await directory(),
    executor = new OllamaExecutor(root);
  cleanup.push(() => executor.close());
  const original = process.kill;
  const deny = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid < 0)
      throw Object.assign(new Error("termination denied"), { code: "EPERM" });
    return original(pid, signal);
  });
  try {
    await expect(
      executor.execute("list_directory", {}, new AbortController().signal),
    ).rejects.toThrow("termination denied");
    await expect(executor.close()).rejects.toThrow("termination denied");
  } finally {
    deny.mockRestore();
    await executor.close();
  }
});

it("rejects a duplicate session writer while a decision is pending", async () => {
  const f = fixture([
      tool("ask_user", { question: "Which check?", options: ["Quick", "Full"] }),
    ]),
    s = await start(f);
  s.run.send("Write");
  await wait(s.events, "question_request");
  const native = s.events.find((e) => e.type === "harness_session")!;
  if (native.type !== "harness_session") throw new Error("Missing session");
  const duplicate = await start(
    f,
    { resumeHarnessSessionId: native.harnessSessionId },
    s.root,
  );
  duplicate.run.send("Duplicate");
  await wait(duplicate.events, "error");
  expect(f.chats).toHaveLength(1);
  await s.run.stopAndWait!();
});

it("revokes a pending MCP dispatch when configuration changes", async () => {
  const { OllamaMcp } = await import("./tools.js");
  const called = vi.fn();
  vi.spyOn(OllamaMcp.prototype, "load").mockImplementation(async function (
    this: InstanceType<typeof OllamaMcp>,
  ) {
    this.tools.push({
      type: "function",
      function: {
        name: "mcp_fixture",
        description: "fixture action",
        parameters: { type: "object" },
      },
    });
    this.bindings.set("mcp_fixture", {
      displayName: "mcp__fixture__action",
      name: "action",
      server: "fixture",
      validate: () => true,
      client: { callTool: called } as any,
    });
  });
  const f = fixture([tool("mcp_fixture", {}), answer()]),
    s = await start(f);
  s.run.send("Request");
  await wait(s.events, "approval_request");
  await s.run.setMcpServers!({});
  await allow(s.run, s.events);
  await wait(s.events, "result");
  expect(called).not.toHaveBeenCalled();
  expect(f.chats[1].messages.at(-1).content).toContain("configuration changed");
});

it("rejects invalid tool arguments and bounds the model loop", async () => {
  const f = fixture(() =>
    tool("apply_patch", {
      path: "must-not-exist.txt",
      old_text: 4,
      new_text: "no",
    }),
  );
  const s = await start(f);
  s.run.send("Invalid actions");
  const event = await wait(s.events, "error");
  expect(event).toMatchObject({
    message: expect.stringContaining("model-step budget"),
  });
  expect(f.chats).toHaveLength(32);
  await expect(
    readFile(path.join(s.root, "must-not-exist.txt")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("continues a turn across multiple model calls totaling more than fifteen minutes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = fixture((_body, index) => {
    vi.setSystemTime(Date.now() + 4 * 60_000);
    return index < 4 ? tool("discover_tools", { query: "fixture" }) : answer("Finished");
  });
  let onTerminal!: (event: HarnessEvent) => void;
  const terminal = new Promise<HarnessEvent>(resolve => { onTerminal = resolve; });
  const { run } = await start(f, {
    isAutoAllowed: () => true,
    onEvent: event => {
      if (event.type === "result" || event.type === "error") onTerminal(event);
    },
  });
  run.send("Check the available tools");
  expect(await terminal).toMatchObject({ type: "result", status: "success" });
  expect(f.chats).toHaveLength(5);
});

it("avoids a tool process for an empty conversation directory and observes instructions created on the next turn", async () => {
  const { OllamaContext } = await import("./context.js");
  const root = await directory(), executor = new OllamaExecutor(root);
  cleanup.push(() => executor.close());
  const attempt = vi.spyOn(executor, "execute");
  const context = new OllamaContext(executor, root, root), signal = new AbortController().signal;
  await context.initialize(signal, true);
  expect(attempt).not.toHaveBeenCalled();
  await writeFile(path.join(root, "AGENTS.md"), "Read this on the next turn");
  await context.initialize(signal, true);
  expect(attempt).toHaveBeenCalledTimes(1);
  expect(context.text()).toContain("Read this on the next turn");
});

it("loads only exported skills and keeps references inside their selected package", async () => {
  const { OllamaContext } = await import("./context.js");
  const root = await directory(),
    executor = new OllamaExecutor(root);
  cleanup.push(() => executor.close());
  await mkdir(path.join(root, ".agents/skills/selected"), { recursive: true });
  await writeFile(
    path.join(root, ".agents/skills/selected/SKILL.md"),
    "---\ndescription: Selected fixture\n---\nSelected instructions",
  );
  await writeFile(path.join(root, "outside.md"), "not a skill");
  const context = new OllamaContext(executor, root, root);
  await context.initialize(new AbortController().signal);
  expect(context.text()).toContain("selected: Selected fixture");
  expect(await context.readSkill("selected")).toContain(
    "Selected instructions",
  );
  await expect(context.readSkill("unselected")).rejects.toThrow();
  await expect(
    context.readSkill("selected", "../../../outside.md"),
  ).rejects.toThrow("selected package");
});

it("retains a command's final Unicode output and actual failure", async () => {
  const root = await directory(),
    executor = new OllamaExecutor(root);
  cleanup.push(() => executor.close());
  const result = await executor.execute(
    "run_command",
    {
      command:
        "node -e \"process.stdout.write('Привет 👋');process.exitCode=9\"",
    },
    new AbortController().signal,
  );
  expect(result).toMatchObject({
    ok: true,
    result: { exitCode: 9, output: "Привет 👋", truncated: false },
  });
});

it("snapshots bounded UTF-8 attachments without exposing host paths", async () => {
  const { ollamaAttachments } = await import("./attachments.js");
  const root = await directory(),
    file = path.join(root, "notes.txt");
  await writeFile(file, "User text 👋");
  expect(
    await ollamaAttachments([{ name: "notes.txt", path: file }]),
  ).toContain("User text 👋");
  expect(
    await ollamaAttachments([{ name: "notes.txt", path: file }]),
  ).not.toContain(root);
  await expect(
    ollamaAttachments([{ name: "image.png", path: file }]),
  ).rejects.toThrow("images");
  await writeFile(file, Buffer.from([255]));
  await expect(
    ollamaAttachments([{ name: "notes.txt", path: file }]),
  ).rejects.toThrow("UTF-8");
  await writeFile(file, "x".repeat(32001));
  await expect(
    ollamaAttachments([{ name: "notes.txt", path: file }]),
  ).rejects.toThrow("32,000");
});

it("resumes the same worktree after its Git revision changes", async () => {
  const f = fixture([answer(), answer()]),
    s = await start(f, {
      resource: { kind: "worktree", id: "owned", revision: "before" },
    });
  s.run.send("First");
  await wait(s.events, "result");
  await s.run.stopAndWait!();
  const native = s.events.find((e) => e.type === "harness_session")!;
  if (native.type !== "harness_session") throw Error("Missing native session");
  const resumed = await start(
    f,
    {
      resource: { kind: "worktree", id: "owned", revision: "after" },
      resumeHarnessSessionId: native.harnessSessionId,
    },
    s.root,
  );
  resumed.run.send("Continue");
  await wait(resumed.events, "result");
  expect(f.chats).toHaveLength(2);
  const wrong = await start(
    f,
    {
      resource: { kind: "worktree", id: "unrelated", revision: "after" },
      resumeHarnessSessionId: native.harnessSessionId,
    },
    s.root,
  );
  await resumed.run.stopAndWait!();
  wrong.run.send("Wrong resource");
  await wait(wrong.events, "error");
  expect(f.chats).toHaveLength(2);
});
it("enters the first authorized worktree on the next turn with fresh instructions", async () => {
  const f = fixture([answer(), answer()]),
    s = await start(f, {
      resource: { kind: "conversation", id: "conversation" },
    });
  s.run.send("Prepare source");
  await wait(s.events, "result");
  await s.run.stopAndWait!();
  const native = s.events.find((e) => e.type === "harness_session")!;
  if (native.type !== "harness_session") throw Error("Missing native session");
  const tree = await directory();
  await writeFile(path.join(tree, "AGENTS.md"), "Worktree-specific rule");
  const resumed = await start(
    f,
    {
      cwd: tree,
      resource: { kind: "worktree", id: "authorized", revision: "head" },
      resumeHarnessSessionId: native.harnessSessionId,
    },
    s.root,
  );
  resumed.run.send("Continue in source");
  await wait(resumed.events, "result");
  expect(f.chats[1].messages[0].content).toContain("Worktree-specific rule");
  expect(
    f.chats[1].messages.some((m: any) =>
      m.content.includes("Earlier relative file paths"),
    ),
  ).toBe(true);
  expect(resumed.events.some((e) => e.type === "notice")).toBe(true);
});


it("binds MCP detail to each measured request, including discovery replacement and equal tool names", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method.startsWith("notifications/")) return new Response(null, { status: 202 });
    const result = body.method === "initialize"
      ? { protocolVersion: "2025-03-26", serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {} } }
      : { tools: [{ name: "read", description: "Read 文档", inputSchema: { type: "object", properties: {} } }] };
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  }));
  cleanup.push(async () => { vi.unstubAllGlobals(); });
  const f = fixture((_body, index) => ({
    ...(index < 2 ? tool("discover_tools", { query: index === 0 ? "alpha" : "beta" }) : answer()),
    prompt_eval_count: 100 + index,
  }));
  const s = await start(f, { mcpServers: { alpha: { url: "http://alpha.invalid/mcp" }, beta: { url: "http://beta.invalid/mcp" } } });
  s.run.send("Discover both services");
  await wait(s.events, "result");
  const snapshots = s.events.filter(e => e.type === "context_usage").map(e => e.usage);
  expect(snapshots).toHaveLength(3);
  expect(snapshots.map(s => s?.usedTokens)).toEqual([100, 101, 102]);
  expect(snapshots.map(s => s?.estimated)).toEqual([false, false, false]);
  expect(snapshots[0]?.mcp?.tools.every(t => t.inclusion === "available")).toBe(true);
  expect(snapshots[1]?.mcp?.tools.find(t => t.server === "alpha")).toMatchObject({ name: "read", inclusion: "loaded" });
  expect(snapshots[1]?.mcp?.tools.find(t => t.server === "beta")).toMatchObject({ name: "read", inclusion: "available" });
  expect(snapshots[2]?.mcp?.tools.find(t => t.server === "alpha")).toMatchObject({ inclusion: "available" });
  expect(snapshots[2]?.mcp?.tools.find(t => t.server === "beta")).toMatchObject({ inclusion: "loaded" });
  const wire = f.chats[2].tools.find((t: any) => t.function.name.startsWith("mcp_"));
  expect(snapshots[2]?.mcp?.tools.find(t => t.server === "beta")?.tokens).toBe(Math.ceil(Buffer.byteLength(JSON.stringify(wire)) / 4));
  expect(f.chats).toHaveLength(3); // Accounting never requests inference.
  expect(JSON.stringify(snapshots)).not.toContain("properties");
});

it.each([undefined, 0, -1, 1.5])("does not keep stale detail when prompt count is %s; zero is valid", async count => {
  const f = fixture([answer(), { ...answer(), prompt_eval_count: count }]);
  const s = await start(f);
  s.run.send("First"); await wait(s.events, "result");
  s.run.send("Second"); await wait(s.events, "result", 2);
  const observations = s.events.filter(e => e.type === "context_usage");
  expect(observations).toHaveLength(2);
  expect(observations[0]!.usage).toMatchObject({ usedTokens: 25, mcp: { method: "local-estimate", tools: [] } });
  if (count === 0) expect(observations[1]!.usage).toMatchObject({ usedTokens: 0, estimated: false, mcp: { tools: [] } });
  else expect(observations[1]!.usage).toBeNull();
});


it("discovers and calls a tool past 128 without exposing the full catalog to the model", async () => {
  vi.spyOn(Client.prototype, "connect").mockResolvedValue();
  vi.spyOn(Client.prototype, "close").mockResolvedValue();
  const definitions = Array.from({ length: 160 }, (_, i) => ({
    name: `catalog_item_${i}`,
    description: "Catalog fixture item",
    inputSchema: { type: "object" as const, properties: {} },
  }));
  vi.spyOn(Client.prototype, "listTools")
    .mockResolvedValueOnce({ tools: definitions, nextCursor: "last" })
    .mockResolvedValueOnce({ tools: [{
      name: "list_running_apps", description: "List running applications",
      inputSchema: { type: "object", properties: {} },
    }] });
  const called = vi.spyOn(Client.prototype, "callTool").mockResolvedValue({
    content: [{ type: "text", text: "Running fixture app" }],
  });
  const f = fixture((body, index) => {
    const remote = body.tools.filter((t: any) => t.function.name.startsWith("mcp_"));
    expect(remote.length).toBeLessThanOrEqual(8);
    if (index === 0) {
      expect(remote).toHaveLength(0);
      return tool("discover_tools", { query: "catalog_item" });
    }
    if (index === 1) {
      expect(remote).toHaveLength(8);
      return tool("discover_tools", { query: "list_running_apps" });
    }
    expect(remote).toHaveLength(1);
    expect(remote[0].function.description).toContain("mcp__fixture__list_running_apps");
    if (index === 2) return tool(remote[0].function.name, {});
    expect(body.messages.at(-1).content).toContain("Running fixture app");
    return answer();
  });
  const s = await start(f, {
    mcpServers: { fixture: { url: "http://fixture/mcp" } },
    isAutoAllowed: () => true,
  });
  s.run.send("Which applications are running?");
  await wait(s.events, "result");
  expect(s.events.filter(e => e.type === "error")).toEqual([]);
  expect(called).toHaveBeenCalledTimes(1);
  expect(called.mock.calls[0]![0]).toEqual({ name: "list_running_apps", arguments: {} });
  expect(f.chats).toHaveLength(4);
});


it("publishes complete assistant text before tool dispatch and turn completion", async () => {
  const discover = tool("discover_tools", { query: "apps" });
  (discover.message as { content: string }).content = "Searching for app tools.";
  const f = fixture([discover, answer("No apps found.")]);
  const s = await start(f);
  s.run.send("Which applications are running?");
  await wait(s.events, "result");
  expect(s.events.filter(e => e.type === "assistant_text").map(e => e.text)).toEqual([
    "Searching for app tools.", "No apps found.",
  ]);
  const firstText = s.events.findIndex(e => e.type === "assistant_text");
  const lastText = s.events.findLastIndex(e => e.type === "assistant_text");
  expect(firstText).toBeLessThan(s.events.findIndex(e => e.type === "tool_use"));
  expect(lastText).toBeLessThan(s.events.findIndex(e => e.type === "result"));
});

// Exercise the real pinned MCP SDK request timer, rather than mocking callTool options.
async function pendingRemoteCall() {
  const { OllamaMcp } = await import("./tools.js");
  const server = new Server({ name: "approval-fixture", version: "1" }, { capabilities: { tools: {} } });
  const client = new Client({ name: "ollama-approval-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let entered = false, release!: () => void;
  const approved = new Promise<void>(resolve => { release = resolve; });
  server.setRequestHandler(CallToolRequestSchema, async () => {
    entered = true;
    await approved;
    return { content: [{ type: "text", text: "Fresh Core result after human approval" }] };
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanup.push(async () => { release(); await client.close(); await server.close(); });
  vi.spyOn(OllamaMcp.prototype, "load").mockImplementation(async function (this: InstanceType<typeof OllamaMcp>) {
    this.tools.push({ type: "function", function: { name: "mcp_fixture", description: "Reviewed Core tool", parameters: { type: "object" } } });
    this.bindings.set("mcp_fixture", { displayName: "mcp__fixture__list_apps", name: "list_apps", server: "fixture", validate: () => true, client });
  });
  const f = fixture([tool("discover_tools", { query: "Reviewed" }), tool("mcp_fixture", {}), answer()]);
  const s = await start(f, { isAutoAllowed: () => true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  s.run.send("Inspect the reviewed target");
  await vi.waitFor(() => expect({ entered, events: s.events.map(event => event.type) }).toMatchObject({ entered: true }), { timeout: 2000, interval: 10 });
  return { ...s, release };
}

it("keeps an actual remote MCP request alive across five-minute human approval without extending it indefinitely", async () => {
  const s = await pendingRemoteCall();
  await vi.advanceTimersByTimeAsync(310_000);
  expect(s.events.some(event => event.type === "result")).toBe(false);
  expect(s.events.some(event => event.type === "tool_result" && event.status === "unknown")).toBe(false);
  s.release();
  await vi.waitFor(() => expect(s.events.some(event => event.type === "result" || event.type === "error")).toBe(true), { timeout: 2000, interval: 10 });
  expect(s.events.filter(event => event.type === "error")).toEqual([]);
  expect(s.events.filter(event => event.type === "tool_result")).toContainEqual(expect.objectContaining({ status: "completed", output: expect.stringContaining("Fresh Core result after human approval") }));
});

it("bounds an unresponsive remote MCP request even while its provider-owned approval may wait longer", async () => {
  const s = await pendingRemoteCall();
  await vi.advanceTimersByTimeAsync(15 * 60_000 + 1);
  await wait(s.events, "error");
  expect(s.events.filter(event => event.type === "tool_result")).toContainEqual(expect.objectContaining({ status: "unknown" }));
  expect(s.events.filter(event => event.type === "native_effect")).not.toContainEqual(expect.objectContaining({ state: "settled" }));
});

it("cancels an actual pending remote MCP request promptly during the longer human-approval window", async () => {
  const s = await pendingRemoteCall();
  await vi.advanceTimersByTimeAsync(310_000);
  await s.run.stopAndWait!();
  expect(s.events.filter(event => event.type === "tool_result")).toContainEqual(expect.objectContaining({ status: "unknown" }));
  expect(s.events.filter(event => event.type === "native_effect")).not.toContainEqual(expect.objectContaining({ state: "settled" }));
});

it("rejects an unrestricted resource-less run and refuses model calls to tools absent from the restricted catalog", async () => {
  const f = fixture([tool("run_command", { command: "echo unexpected" }), tool("apply_patch", { path: "outside", old_text: "", new_text: "unexpected" }), answer("Done")]);
  const restricted = { restrictedHost: true as const };
  await expect(start(f, { ...restricted, subagents: { enabled: true } })).rejects.toThrow(/qualified native writer/);
  const s = await start(f, restricted);
  s.run.send("Fixture");
  await wait(s.events, "result");
  expect(s.events.some(event => event.type === "approval_request")).toBe(false);
  expect(s.events.filter(event => event.type === "tool_result")).toMatchObject([{ status: "failed" }, { status: "failed" }]);
  await expect(readFile(path.join(s.root, "outside"))).rejects.toMatchObject({ code: "ENOENT" });
});
