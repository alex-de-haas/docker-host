import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { CodexHarnessAdapter } from "./codex.js";
import { tokenizeToolText } from "./local-context-estimator.js";
import { sanitizeToolResult, toolResult } from "@hosty/agent-provider-runtime/harness/tool-result";
import { toolInput, toolOutput } from "@hosty/agent-provider-runtime/harness/tool-metrics";
import type { HarnessEvent } from "@hosty/agent-provider-runtime/harness/adapter";
const fake = fileURLToPath(new URL("../../test/fake-tool-result-server.mjs", import.meta.url));
it("uses full o200k tokens on compact JSON past the worker cutoff and bounds expensive runs", () => {
  const json = JSON.stringify(Array.from({ length: 2050 }, () => ({ status: "ok" })));
  expect(json.length).toBeGreaterThan(32768);
  const original = toolResult("read", "completed", json, undefined, { tokenizer: tokenizeToolText });
  const result = sanitizeToolResult(JSON.parse(JSON.stringify(original)))!;
  const metrics = { bytes: json.length, tokens: tokenizeToolText(json), tokenSource: "tokenizer", headBytes: 6144 };
  expect(metrics.tokens).toBeGreaterThan(0);
  expect(toolOutput(result, tokenizeToolText).outputMetrics).toMatchObject(metrics);
  expect(toolInput(JSON.parse(json), tokenizeToolText).inputMetrics).toMatchObject(metrics);
  expect(tokenizeToolText("test")).toBe(1);
  expect(tokenizeToolText("a".repeat(8192))).toBeUndefined();
  expect(tokenizeToolText("中".repeat(50000))).toBeUndefined();
  expect(toolOutput(toolResult("read", "completed", "x".repeat(50000), undefined, { tokenizer: tokenizeToolText }), tokenizeToolText).outputMetrics)
    .toMatchObject({ bytes: 50000, tokens: 12500, tokenSource: "estimated" });
});
it("records scoped MCP errors and dynamic output once, omits envelopes and binary payloads, and isolates later turns", async () => {
  const events: HarnessEvent[] = [];
  const run = new CodexHarnessAdapter({ dataDir: path.dirname(fake) }).start({ sessionId: "fixture", cwd: path.dirname(fake), onEvent: event => events.push(event),
    processTransport: { spawn: (_provider, _args, options) => spawn(process.execPath, [fake], { ...options, stdio: ["pipe", "pipe", "pipe"] }) } });
  try {
    run.send("outputs"); await vi.waitFor(() => expect(events.filter(event => event.type === "result")).toHaveLength(1));
    const results = events.filter(event => event.type === "tool_result");
    expect(results).toHaveLength(6);
    expect(results.map(event => event.durationMs)).toEqual([1250, 0, 1250, undefined, 42, undefined]);
    expect(results.map(event => event.status)).toEqual(["completed", "failed", "failed", "unknown", "completed", "unknown"]);
    expect(results[0]!.output).toContain("app output"); expect(results[0]!.output).toContain("demo");
    expect(results[1]!.output).toBe("app unavailable");
    expect(results[2]!.output).toBe("MCP error despite completed status"); expect(results[3]!.output).toBe("");
    expect(results[4]!.output).toContain("dynamic output"); expect(results[4]!.output).toContain("[Image content omitted]");
    expect(JSON.stringify(results)).not.toMatch(/private-envelope-token|private-error-token|private setup output|private-binary/);
    for (const result of results) expect(events.filter(event => event.type === "tool_use" && event.toolUseId === result.toolUseId)).toHaveLength(1);
    const ids = results.map(event => event.toolUseId);
    run.send("outputs"); await vi.waitFor(() => expect(events.filter(event => event.type === "result")).toHaveLength(2));
    const next = events.filter(event => event.type === "tool_result").slice(6);
    expect(next).toHaveLength(6); expect(next.every(event => !ids.includes(event.toolUseId))).toBe(true);
  } finally { await run.stop(); }
});

it("retains command output under the existing command ID without adding output to command_result", async () => {
  const script = fileURLToPath(new URL("../../test/fake-command-result-server.mjs", import.meta.url));
  const events: HarnessEvent[] = [];
  const run = new CodexHarnessAdapter({ dataDir: path.dirname(script) }).start({ sessionId: "fixture", cwd: path.dirname(script), onEvent: event => events.push(event),
    processTransport: { spawn: (_provider, _args, options) => spawn(process.execPath, [script], { ...options, stdio: ["pipe", "pipe", "pipe"] }) } });
  try {
    run.send("results"); await vi.waitFor(() => expect(events.filter(event => event.type === "result")).toHaveLength(1));
    const results = events.filter(event => event.type === "tool_result"), commands = events.filter(event => event.type === "command_result");
    expect(results).toHaveLength(3); expect(results.map(event => event.toolUseId)).toEqual(commands.map(event => event.toolUseId));
    expect(results.map(event => event.status)).toEqual(["completed", "failed", "unknown"]);
    expect(results[0]!.output).toContain("Tests 14 passed (14)"); expect(results[1]!.output).toBe("token=secret");
    expect(JSON.stringify(commands)).not.toMatch(/secret|aggregatedOutput|stdout/);
    run.send("denied");
    await vi.waitFor(() => expect(events.filter(event => event.type === "result")).toHaveLength(2));
    expect(events.filter(event => event.type === "tool_result")).toHaveLength(3);
  } finally { await run.stop(); }
});
