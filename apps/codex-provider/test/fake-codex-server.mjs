#!/usr/bin/env node
// A scripted stand-in for `codex app-server`, used by the Codex adapter tests. It speaks the same
// stdio JSON-RPC dialect the 2026-08-09 spike observed, including the quirks the adapter must
// respect — so a regression in the adapter's wire handling fails here instead of on a live host.
//
// Scripted behavior, driven by the turn's text:
//   * "write"  -> raises a fileChange approval request and waits; on allow it emits a tool item and
//                 finishes, on deny it says so and finishes.
//   * "hello"  -> streams two agent-message deltas and finishes.
//   * "mcp"    -> emits started/completed MCP calls, then the assistant's answer.
//   * anything else -> finishes immediately.
// Strict protocol checks (a wrong shape exits non-zero, failing the test loudly):
//   * thread/start must pass `sandbox` as a string; turn/start must pass `sandboxPolicy` as an
//     internally tagged object.
//   * an approval reply must never be "approved_for_session".

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

// The adapter also drives `login status` / `login --with-api-key` for the API-key auth mode, and
// both must respect CODEX_HOME — the whole point of that mode is that it never writes into the
// operator's personal Codex home. Model that here with a real auth file.
const codexHome = process.env.CODEX_HOME;
const threadFile = codexHome && path.join(codexHome, "sessions", "fixture-thread.jsonl");
const authFile = codexHome ? path.join(codexHome, "auth.json") : null;
const argv = process.argv.slice(2);

if (argv[0] === "--version") {
  process.stdout.write("codex-cli 0.147.0-fake\n");
  process.exit(0);
}
if (argv[0] === "login" && argv[1] === "status") {
  const signedIn = authFile ? existsSync(authFile) : false;
  process.stdout.write(signedIn ? "Logged in using an API key\n" : "Not logged in\n");
  process.exit(signedIn ? 0 : 1);
}
if (argv[0] === "login" && argv[1] === "--with-api-key") {
  if (!authFile) {
    process.stderr.write("FAKE-CODEX: login --with-api-key without CODEX_HOME would write the operator's own home\n");
    process.exit(3);
  }
  let key = "";
  process.stdin.on("data", (c) => (key += c.toString()));
  process.stdin.on("end", () => {
    if (!key.trim()) {
      process.stderr.write("FAKE-CODEX: no key on stdin\n");
      process.exit(3);
    }
    mkdirSync(path.dirname(authFile), { recursive: true });
    writeFileSync(authFile, JSON.stringify({ key: key.trim() }));
    process.stdout.write("Successfully logged in\n");
    process.exit(0);
  });
} else if (argv[0] !== "app-server") {
  process.stderr.write(`FAKE-CODEX: unexpected argv ${JSON.stringify(argv)}\n`);
  process.exit(3);
} else {
  runAppServer();
}

function runAppServer() {
let buffer = "";
let pendingApprovalId = null;
let pendingQuestion = false;
let pendingApprovalScope = { itemId: "exec-1", turnId: "turn-1" };
let currentTurnText = "";
const uniqueThreads = process.env.TEST_UNIQUE_THREAD_IDS === "1" || process.env.HOSTY_TEST_UNIQUE_THREAD_IDS === "1";
let activeThreadId = "thread-fake-1";
let proposalTurn = 0;
let initialized = false;
let threadOpened = false;
let extraSkillRoots = [];
let pendingSplitWrites;

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  for (let nl; (nl = buffer.indexOf("\n")) >= 0; ) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) handle(JSON.parse(line));
  }
});

function send(message) {
  if (message.params?.threadId === "t1") message.params.threadId = activeThreadId;
  const line = `${JSON.stringify(message)}\n`;
  if (pendingSplitWrites) pendingSplitWrites.push(line);
  else process.stdout.write(line);
}
function fail(reason) {
  process.stderr.write(`FAKE-CODEX PROTOCOL VIOLATION: ${reason}\n`);
  process.exit(3);
}

function handle(msg) {
  if (msg.method === "turn/interrupt" && (typeof msg.params?.threadId !== "string" || typeof msg.params?.turnId !== "string"))
    fail("turn/interrupt requires exact threadId and turnId");
  if (process.env.HOSTY_TEST_STALLED_CODEX_RPC && msg.id !== undefined && msg.method === process.env.HOSTY_TEST_STALLED_CODEX_RPC) {
    if (process.env.HOSTY_TEST_CODEX_RPC_RECEIPT) writeFileSync(process.env.HOSTY_TEST_CODEX_RPC_RECEIPT, JSON.stringify({ method: msg.method }));
    return; // Deliberately leave one acknowledgement unanswered; no model or external call exists.
  }
  if (["thread/start", "thread/resume"].includes(msg.method)) {
    if (process.env.HOSTY_TEST_SKILL_ROOTS && JSON.stringify(extraSkillRoots) !== process.env.HOSTY_TEST_SKILL_ROOTS)
      fail("selected skill roots must be registered before opening a thread");
    if (process.env.HOSTY_TEST_REJECT_SKILL_ROOTS) fail("thread dispatched after skill roots were refused");
    threadOpened = true;
  }
  if (process.env.HOSTY_TEST_AUTONOMY && ["thread/start", "thread/resume", "turn/start"].includes(msg.method)) {
    const autonomous = process.env.HOSTY_TEST_AUTONOMY === "autonomous";
    const expected = msg.method === "turn/start" ? (process.env.HOSTY_TEST_EXTERNAL_SANDBOX ? "externalSandbox" : autonomous ? "dangerFullAccess" : "readOnly") : (autonomous ? "danger-full-access" : "read-only");
    if ((msg.method === "turn/start" ? msg.params?.sandboxPolicy?.type : msg.params?.sandbox) !== expected ||
        msg.params?.approvalPolicy !== (autonomous ? "never" : "untrusted")) fail("incorrect explicit autonomy policy");
  }
  if (msg.method === "account/rateLimits/read") {
    send({ id: msg.id, result: { rateLimitsByLimitId: { codex: { limitId: "codex", primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 2000000000 }, secondary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 2000100000 } } } } });
    return;
  }
  if (msg.method === "account/read") {
    send({ jsonrpc: "2.0", id: msg.id, result: { account: null } });
    return;
  }
  if (msg.id === "question-input" && pendingQuestion) {
    pendingQuestion = false;
    if (currentTurnText === "question-secret") {
      if (msg.result || !msg.error) fail("secret question received an answer");
    } else if (msg.error?.code !== -32800) {
      if (!Array.isArray(msg.result?.answers?.first?.answers) || !Array.isArray(msg.result?.answers?.second?.answers)) fail("question answer does not use native IDs and arrays");
      send({ method: "item/completed", params: { threadId: activeThreadId, item: { type: "agentMessage", id: "question-result", text: JSON.stringify(msg.result.answers) } } });
    }
    send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "question-turn", status: "completed" } } });
    return;
  }
  // Reply to an approval we raised.
  if (msg.id !== undefined && msg.result !== undefined && msg.id === pendingApprovalId) {
    const decision = msg.result?.decision;
    // v2 item/* methods use accept/decline/cancel; the v1 vocabulary ("approved" / {denied}) on a
    // v2 method is silently ineffective on live Codex, so treat it as a violation here.
    if (decision === "acceptForSession" || decision === "approved_for_session") {
      fail("adapter sent a session-scoped approval, which grants blanket approval");
    }
    if (decision === "approved" || (decision && typeof decision === "object" && "denied" in decision)) {
      fail(`adapter replied with the v1 decision vocabulary (${JSON.stringify(decision)}) to a v2 approval`);
    }
    if (decision !== "accept" && decision !== "decline" && decision !== "cancel") {
      fail(`unrecognized decision ${JSON.stringify(decision)}`);
    }
    pendingApprovalId = null;
    // Live Codex emits item/completed even for a REFUSED item, so the fake does too — the adapter
    // must suppress the tool_use in that case or the transcript claims a denied action ran.
    const terminal = { jsonrpc: "2.0", method: "item/completed", params: {
      threadId: activeThreadId, turnId: pendingApprovalScope.turnId,
      item: pendingApprovalScope.type === "commandExecution"
        ? { type: "commandExecution", id: pendingApprovalScope.itemId, status: "declined", command: "printf fixture", cwd: "/tmp", exitCode: null, aggregatedOutput: "", durationMs: 1, commandActions: [] }
        : { type: "fileChange", id: pendingApprovalScope.itemId, status: "completed", changes: [{ path: "/tmp/x", kind: { type: "add" } }] },
    } };
    const mode = process.env.HOSTY_TEST_CODEX_DENIAL_MODE;
    if (decision !== "accept" && (mode === "foreign-only" || mode === "delayed")) {
      send({ ...terminal, params: { ...terminal.params, threadId: "foreign-thread" } });
      send({ ...terminal, params: { ...terminal.params, turnId: "foreign-turn" } });
      send({ ...terminal, params: { ...terminal.params, item: { ...terminal.params.item, id: "foreign-item" } } });
      send({ method: "item/started", params: { ...terminal.params, item: { ...terminal.params.item, id: "new-after-stop", status: "inProgress" } } });
    }
    if (decision !== "accept" && (mode === "none" || mode === "foreign-only")) return;
    if (decision !== "accept" && mode === "delayed") setTimeout(() => send(terminal), 100);
    else send(terminal);
    const allowed = decision === "accept";
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "msg-1", text: allowed ? "written" : "skipped" } },
    });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: activeThreadId, turn: { id: pendingApprovalScope.turnId } } });
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: process.env.HOSTY_TEST_PREDICTION_VERSION ? `fake-codex/${process.env.HOSTY_TEST_PREDICTION_VERSION}` : "fake-codex" } });
    return;
  }
  if (msg.method === "initialized") { initialized = true; return; }
  if (msg.method === "skills/list") {
    send({ id: msg.id, result: { data: [{ cwd: msg.params?.cwds?.[0] ?? process.cwd(), skills: [], errors: [] }] } }); return;
  }
  if (msg.method === "skills/config/write") { send({ id: msg.id, result: {} }); return; }
  if (msg.method === "skills/extraRoots/set") {
    if (!initialized || threadOpened) fail("skill roots must be registered after initialization and before opening a thread");
    const roots = msg.params?.extraRoots;
    if (!Array.isArray(roots) || roots.some(root => typeof root !== "string" || !path.isAbsolute(root))) fail("skill roots must be absolute paths");
    if (process.env.HOSTY_TEST_SKILL_ROOTS === "[]") fail("a run without selected skills must not change skill roots");
    if (process.env.HOSTY_TEST_SKILL_ROOTS && JSON.stringify(roots) !== process.env.HOSTY_TEST_SKILL_ROOTS) fail("unexpected selected skill roots");
    if (process.env.HOSTY_TEST_REJECT_SKILL_ROOTS) { send({ id: msg.id, error: { code: -32000, message: "fixture skill roots refused" } }); return; }
    extraSkillRoots = roots;
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "thread/prediction/request") {
    if (currentTurnText === "suggestion-unsupported") { send({ id: msg.id, error: { code: -32601, message: "Method not found" } }); return; }
    if (msg.params.sourceTurnId !== "prediction-source" || msg.params.threadId !== activeThreadId) fail("prediction identity mismatch");
    send({ id: msg.id, result: {} });
    const notification = (threadId, sourceTurnId, result) => send({ method: "thread/prediction/updated", params: { threadId, sourceTurnId, result } });
    notification("wrong-thread", "prediction-source", { type: "completed", text: "wrong" });
    notification(activeThreadId, "wrong-turn", { type: "completed", text: "wrong" });
    notification(activeThreadId, "prediction-source", currentTurnText === "suggestion-failed" ? { type: "failed" }
      : { type: "completed", text: currentTurnText === "suggestion-null" ? null : "Review the changes" });
    notification(activeThreadId, "prediction-source", { type: "completed", text: "duplicate" }); return;
  }

  if (msg.method === "config/read") { send({ id: msg.id, result: { config: {} } }); return; }
  if (msg.method === "model/list") { send({ id: msg.id, result: { data: [
    { model: "fixture-default", displayName: "Default model", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
    { model: "fixture-other", displayName: "Other model", isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "xhigh" }] },
  ], nextCursor: null } }); return; }

  if (msg.method === "mcpServerStatus/list") {
    if (!msg.params.threadId || msg.params.detail !== "toolsAndAuthOnly") fail("catalog must be thread scoped");
    const mode = process.env.HOSTY_TEST_CONTEXT_CATALOG;
    if (mode === "timeout") return;
    if (mode === "failed") { send({ id: msg.id, error: { code: -32601, message: "unsupported" } }); return; }
    const tool = { name: "inspect", description: "private definition", inputSchema: { type: "object" } };
    const respond = () => send({ id: msg.id, result: { data: [{ name: msg.params.cursor ? "second" : "first", tools: { native_alias: tool }, runtimeStatus: "connected" }], nextCursor: msg.params.cursor ? null : "page2" } });
    if (mode === "delayed") setTimeout(respond, 120); else respond();
    return;
  }

  if (msg.method === "thread/start") {
    if (typeof msg.params?.sandbox !== "string") {
      fail("thread/start sandbox must be a plain string");
    }
    if (uniqueThreads) activeThreadId = randomUUID();
    if (uniqueThreads && codexHome && existsSync(codexHome)) {
      mkdirSync(path.dirname(threadFile), { recursive: true });
      writeFileSync(threadFile, activeThreadId);
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { threadId: activeThreadId } });
    return;
  }

  if (msg.method === "account/login/cancel") {
    send({ id: msg.id, result: { status: "canceled" } });
    return;
  }

  if (msg.method === "account/login/start") {
    if (msg.params?.type !== "chatgptDeviceCode" || !authFile) fail("expected isolated device login");
    if (process.env.TEST_LOGIN_MODE === "reject-start") {
      send({ id: msg.id, error: { code: -32603, message: "failed to request device code: device code request failed with status 403 Forbidden", data: { credential: "synthetic-private-login-detail" } } });
      return;
    }
    if (process.env.TEST_LOGIN_MODE === "invalid-start") {
      send({ id: msg.id, result: { verificationUrl: "https://unexpected.invalid/synthetic-private-login-detail", userCode: "synthetic-private-login-detail" } });
      return;
    }
    send({ id: msg.id, result: { type: "chatgptDeviceCode", loginId: "native-login", verificationUrl: "https://auth.openai.com/codex/device", userCode: "FAKE-CODE" } });
    if (process.env.TEST_LOGIN_MODE !== "pending") setTimeout(() => {
      writeFileSync(authFile, JSON.stringify({ tokens: { access_token: "synthetic-access", refresh_token: "synthetic-refresh", account_id: "synthetic-account" } }), { mode: 0o600 });
      send({ method: "account/login/completed", params: { loginId: "native-login", success: process.env.TEST_LOGIN_MODE !== "fail" } });
    }, 50);
    return;
  }

  if (msg.method === "thread/read") {
    const file = threadFile;
    if (file && existsSync(file) && readFileSync(file, "utf8") === msg.params.threadId)
      send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
    else send({ id: msg.id, error: { code: -32600, message: `thread not loaded: ${msg.params.threadId}` } });
    return;
  }
  if (msg.method === "thread/resume") {
    if (process.env.HOSTY_FAKE_CODEX_REJECT_RESUME === "null") { send({ id: msg.id, result: null }); return; }
    if (process.env.HOSTY_FAKE_CODEX_REJECT_RESUME === "1") { send({ id: msg.id, error: { code: -32000, message: "fixture resume refused" } }); return; }
    if (uniqueThreads && (!codexHome || !existsSync(threadFile) || readFileSync(threadFile, "utf8") !== msg.params?.threadId)) {
      send({ id: msg.id, error: { code: -32600, message: "No retained fixture thread." } });
      return;
    }
    activeThreadId = msg.params?.threadId ?? "thread-fake-1";
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: activeThreadId } } });
    return;
  }

  if (msg.method === "turn/start") {
    const policy = msg.params?.sandboxPolicy;
    if (typeof policy !== "object" || policy === null || typeof policy.type !== "string") {
      fail("turn/start sandboxPolicy must be an internally tagged object");
    }
    if (process.env.HOSTY_TEST_EXTERNAL_SANDBOX && policy.networkAccess !== "enabled") fail("missing external network policy");
    currentTurnText = String(msg.params?.input?.[0]?.text ?? "");
    if (currentTurnText.includes("SPEECH_SECTION_ACCEPTANCE")) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      send({ method: "item/completed", params: { threadId: activeThreadId, item: { type: "agentMessage", id: "speech-section",
        text: "## Алтай\n\nВремя — 12:30.\n\n### Имена\n\nАнна и Лев.\n\n## Байкал\n\nДругой раздел." } } });
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "speech-turn", status: "completed" } } });
      return;
    }
    if (currentTurnText.includes("FEEDBACK_ACCEPTANCE:")) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      if (currentTurnText.includes("FEEDBACK_ACCEPTANCE:WAIT")) return;
      const feedbackText = currentTurnText;
      void feedbackOutcome(feedbackText).then(() => {
        send({ method: "item/completed", params: { threadId: activeThreadId, item: { type: "agentMessage", id: "feedback-result", text: feedbackText.includes("FEEDBACK_ACCEPTANCE:HISTORICAL:") ? "Scripted historical feedback acceptance completed." : "Scripted feedback acceptance completed." } } });
        send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "feedback-turn", status: "completed" } } });
      }).catch(error => send({ method: "turn/completed", params: { threadId: activeThreadId,
        turn: { id: "feedback-turn", status: "failed", error: { message: "Feedback acceptance fixture failed: " + error.message } } } }));
      return;
    }
    if (currentTurnText.includes("PROFILE_SKILLS_ACCEPTANCE:") || currentTurnText.includes("CHAT_FAMILY_ACCEPTANCE") || currentTurnText.includes("Harness subagent results\n") && currentTurnText.includes("Family fixture")) {
      const threadId = msg.params.threadId, turnId = crypto.randomUUID();
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
      const item = (method, value) => send({ method, params: { threadId, turnId, item: value } });
      const scriptedTurn = currentTurnText.includes("PROFILE_SKILLS_ACCEPTANCE:") ? profileTurn : familyTurn;
      void scriptedTurn(currentTurnText, item).then(text => {
        item("item/completed", { type: "agentMessage", id: crypto.randomUUID(), phase: "final_answer", text });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      }).catch(error => send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: error.message } } } }));
      return;
    }
    if (currentTurnText.includes("NATIVE_SUBAGENT_DISCLOSURE")) {
      const threadId = msg.params.threadId, turnId = "delegating-turn", child = "archive-reviewer";
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
      const observe = (id, tool, prompt, status, message) => send({ method: "item/completed",
        params: { threadId, turnId, item: { type: "collabAgentToolCall", id, tool, status: "completed",
          senderThreadId: threadId, receiverThreadIds: [child], prompt, agentsStates: { [child]: { status, message } } } } });
      observe("spawn-reviewer", "spawnAgent", "Inspect the archive index.", "running", null);
      observe("wait-reviewer", "wait", null, "completed", "The archive index contains both records.");
      send({ method: "item/completed", params: { threadId, turnId, item: {
        type: "agentMessage", id: "root-summary", phase: "final_answer", text: "The archive review is finished." } } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      return;
    }
    const ranges = currentTurnText.match(/HISTORY_RANGES:(\d{1,5}):([a-f0-9]{32})/);
    if (ranges) {
      const [, port, chat] = ranges;
      const threadId = msg.params.threadId;
      send({ id: msg.id, result: {} });
      send({ method: "turn/started", params: { threadId, turn: { id: chat } } });
      void (async () => {
        for (let batch = 0; ; batch++) {
          const result = await fetch(`http://127.0.0.1:${port}/${chat}/${batch}`, { signal: AbortSignal.timeout(240_000) });
          if (!result.ok) throw new Error("History range fixture closed unexpectedly");
          const { messages, done } = await result.json();
          for (const [index, text] of messages.entries()) {
            send({ method: "item/completed", params: { threadId, turnId: chat,
              item: { type: "agentMessage", id: `${chat}-${batch}-${index}`, text } } });
          }
          if (done) break;
        }
        send({ method: "turn/completed", params: { threadId, turn: { id: chat, status: "completed" } } });
      })().catch(error => fail(error.message));
      return;
    }
    const historyGate = currentTurnText.match(/HISTORY_ACCEPTANCE:(\d{1,5}):([a-f0-9]{32})/);
    if (historyGate) {
      const [, port, marker] = historyGate;
      send({ id: msg.id, result: {} });
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: marker } } });
      const source = currentTurnText.match(/WORKSPACE_SOURCE:([a-zA-Z0-9.-]+)/)?.[1];
      void (async () => {
        const gate = new URL(`http://127.0.0.1:${port}/${marker}`);
        if (source) {
          const tree = await prepareHistoryWorkspace(source, marker);
          gate.searchParams.set("workspace", tree.workspaceId);
          gate.searchParams.set("worktree", tree.id);
        }
        return fetch(gate, { signal: AbortSignal.timeout(120000) });
      })().then(async response => {
        if (!response.ok) throw new Error("History fixture gate rejected the run");
        await response.text();
        send({ method: "item/completed", params: { threadId: activeThreadId, turnId: marker,
          item: { type: "agentMessage", id: "final-" + marker, text: "Completed " + marker } } });
        send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: marker, status: "completed" } } });
      }).catch(error => fail(error.message));
      return;
    }
    if (currentTurnText.includes("DECISIONS_ACCEPTANCE:LIVE")) currentTurnText = "question-native";
    if (currentTurnText.includes("TASK_ACCEPTANCE:QUESTION")) currentTurnText = "question-task";
    if (currentTurnText.includes("Continue the same task in its selected workspace.")) currentTurnText = "TASK_ACCEPTANCE:RESULT";
    if (currentTurnText.includes("Continue the same task after its child wait.")) currentTurnText = "TASK_ACCEPTANCE:REVIEW_CHILDREN";
    if (currentTurnText.includes("TASK_ACCEPTANCE:")) {
      send({ id: msg.id, result: {} });
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "task-turn" } } });
      if (currentTurnText.includes("TASK_ACCEPTANCE:WAIT")) return;
      void taskOutcome(currentTurnText, (method, item) => send({ method, params: { threadId: activeThreadId, turnId: "task-turn", item } })).then(parked => {
        if (parked) return;
        send({ method: "item/completed", params: { threadId: activeThreadId, item: { type: "agentMessage", id: "task-result", text: "Scripted task fixture completed." } } });
        send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "task-turn", status: "completed" } } });
      }).catch(error => fail(error.message));
      return;
    }
    if (currentTurnText.startsWith("[Hosty operator instructions]")) {
      // File references follow the user message, each after another blank line.
      const attachment = currentTurnText.indexOf('\n\nUser attachment "');
      const boundary = currentTurnText.lastIndexOf("\n\n", attachment < 0 ? currentTurnText.length : attachment - 1);
      currentTurnText = currentTurnText.slice(boundary + 2);
    }
    if (currentTurnText === "split final utf8") {
      const threadId = activeThreadId, turnId = "split-utf8";
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
      const frame = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId,
        item: { type: "agentMessage", id: "split-answer", text: "До остановки 🌍" } } }) + "\n");
      const withinCodePoint = frame.indexOf(Buffer.from("🌍")) + 2;
      const queued = pendingSplitWrites = [];
      process.stdout.write(frame.subarray(0, withinCodePoint), () => setTimeout(() => {
        process.stdout.write(frame.subarray(withinCodePoint));
        pendingSplitWrites = undefined;
        for (const line of queued) process.stdout.write(line);
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      }, 150));
      return;
    }

    send({ jsonrpc: "2.0", id: msg.id, result: {} });

    if (currentTurnText.startsWith("question-")) {
      if (!argv.includes("features.default_mode_request_user_input=true")) fail("missing ordinary-mode question feature");
      if (msg.params.collaborationMode?.mode === "plan") fail("questions switched the session into plan mode");
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "question-turn" } } });
      pendingQuestion = true;
      send({ id: "question-input", method: "item/tool/requestUserInput", params: { threadId: activeThreadId, turnId: "question-turn", itemId: "native-question",
        isBlocking: currentTurnText !== "question-nonblocking", questions: [
          { id: "first", header: "First", question: "Same wording", options: [{ label: "Same label", description: "First option" }, { label: "Same label", description: "Second option" }], isOther: true, isSecret: currentTurnText === "question-secret" },
          { id: "second", header: "Second", question: "Same wording", options: null, isOther: false, isSecret: false },
        ] } });
      if (currentTurnText === "question-nonblocking") send({ method: "item/completed", params: { threadId: activeThreadId, item: { type: "agentMessage", id: "independent", text: "Independent work continued." } } });
      return;
    }
    const workspaceEdit = currentTurnText.match(/^MAC_WORKSPACE_EDIT:([a-f0-9]{32}):(initial|follow-up)$/);
    if (workspaceEdit) {
      const [, marker, phase] = workspaceEdit;
      const turnId = marker + "-" + phase;
      const file = path.join(process.cwd(), "workspace-edit-" + marker + ".txt");
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: turnId } } });
      if (phase === "initial") {
        writeFileSync(file, "Initial edit\n", { flag: "wx" });
        // Timestamp real writes by the owned descendant, including during background cleanup.
        // It stays in the app-server's group and has a finite lifetime if the fixture is lost.
        const descendant = spawn(process.execPath, ["-e",
          `const { appendFileSync } = require("node:fs");
          const appServerPid = process.ppid;
          const writeBeat = () => appendFileSync(process.argv[1], appServerPid + " " + Date.now() + "\\n");
          process.on("SIGTERM", () => {});
          writeBeat();
          const timer = setInterval(writeBeat, 40);
          setTimeout(() => clearInterval(timer), 30000);`,
          file + ".heartbeat"], { stdio: "ignore" });
        descendant.unref();
        // Leave an exact tool outcome open while the chat waits for Stop.
        send({ method: "item/started", params: { threadId: activeThreadId, turnId, item: { type: "webSearch", id: "pending-search" } } });
      } else {
        assert.equal(readFileSync(file, "utf8"), "Initial edit\n");
        writeFileSync(file, "Follow-up edit\n", { flag: "a" });
        send({ method: "item/completed", params: { threadId: activeThreadId, turnId,
          item: { type: "agentMessage", id: "workspace-follow-up", text: "Workspace follow-up completed." } } });
        send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: turnId, status: "completed" } } });
      }
      return;
    }
    if (currentTurnText === "completed-with-unknown-search") {
      const turnId = "unknown-search-turn";
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: turnId } } });
      send({ method: "item/started", params: { threadId: activeThreadId, turnId, item: { type: "webSearch", id: "unknown-search" } } });
      // This peer makes no network call; it deliberately omits the tool terminal.
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: turnId, status: "completed" } } });
      return;
    }
    if (currentTurnText.startsWith("async-question")) {
      // request_user_input_async returns {"accepted":true}; its questions ride on the agent message.
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "async-turn" } } });
      const asked = (id, turnId, questions) => send({ method: "item/completed", params: { threadId: activeThreadId, turnId, item: { type: "agentMessage", id,
        text: questions.map(q => [q.title, ...(q.options ?? []).map(option => `- ${option}`)].join("\n")).join("\n\n"),
        phase: "final_answer", memoryCitation: null, delivery: "async", questions } } });
      asked("async-call", "async-turn", currentTurnText === "async-question-oversized"
        ? Array.from({ length: 5 }, (_, index) => ({ title: `Question ${index + 1}`, options: null }))
        : currentTurnText === "async-question-options" ? [{ title: "Pick a port", options: Array.from({ length: 9 }, (_, index) => String(8080 + index)) }]
        : [{ title: "Which branch?", options: ["Main", "Main", "Release"] }, { title: "Anything else?", options: null }]);
      send({ method: "item/completed", params: { threadId: activeThreadId, turnId: "async-turn", item: { type: "agentMessage", id: "independent",
        text: "Independent work continued.", phase: "final_answer", memoryCitation: null, delivery: null, questions: null } } });
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "async-turn", status: "completed" } } });
      return;
    }
    if (currentTurnText.startsWith("suggestion-")) {
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "prediction-source" } } });
      send({ method: "item/completed", params: { item: { type: "agentMessage", id: "answer", text: "Primary answer" } } });
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "prediction-source", status: "completed" } } });
      return;
    }
    if (currentTurnText === "model-selection") {
      send({ method: "item/completed", params: { item: { type: "agentMessage", id: "selection", text: JSON.stringify({ model: msg.params.model, effort: msg.params.effort, thread: msg.params.threadId }) } } });
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "selected", status: "completed" } } }); return;
    }
    if (currentTurnText === "native-skills") {
      send({ method: "item/completed", params: { item: { type: "agentMessage", id: "skills", text: JSON.stringify({ roots: extraSkillRoots, home: process.env.HOME, codexHome, thread: activeThreadId }) } } });
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "skills", status: "completed" } } }); return;
    }
    if (currentTurnText === "provider-usage") {
      send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 40, windowDurationMins: 300 } } } });
    }
    if (currentTurnText.endsWith("local-context")) {
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "context" } } });
      send({ method: "thread/tokenUsage/updated", params: { threadId: activeThreadId, tokenUsage: { last: { totalTokens: 123 }, modelContextWindow: 1000 } } });
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "old-context", status: "completed" } } });
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "context", status: "completed" } } }); return;
    }
    if (currentTurnText.endsWith("compact-context")) {
      send({ method: "thread/tokenUsage/updated", params: { threadId: activeThreadId, tokenUsage: { last: { totalTokens: 123 }, modelContextWindow: 1000 } } });
      send({ method: "thread/compacted", params: { threadId: activeThreadId } });
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "context", status: "completed" } } }); return;
    }
    if (currentTurnText === "context-usage") {
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "current" } } });
      const usage = (totalTokens, modelContextWindow = 1000, threadId = activeThreadId, turnId = "current") =>
        send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: {
          total: { totalTokens: 900000 }, last: { totalTokens, inputTokens: 80, cachedInputTokens: 70, outputTokens: 20, reasoningOutputTokens: 10 }, modelContextWindow,
        } } });
      usage(100);
      usage(999, 1000, "other-thread"); usage(999, 1000, activeThreadId, "old-turn");
      send({ method: "item/completed", params: { threadId: activeThreadId, turnId: "current", item: { id: "compact", type: "contextCompaction" } } });
      usage(20); usage(30, null); usage(-1);
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "current", status: "completed" } } }); return;
    }
    if (currentTurnText === "activity") {
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "current" } } });
      const itemEvent = (method, item, turnId = "current") => send({ method, params: { threadId: activeThreadId, turnId, item } });
      itemEvent("item/started", { type: "reasoning", id: "r", content: ["private"], summary: [] });
      itemEvent("item/completed", { type: "reasoning", id: "r" });
      itemEvent("item/started", { type: "commandExecution", id: "old", status: "inProgress" }, "previous");
      itemEvent("item/started", { type: "commandExecution", id: "a", status: "inProgress", command: "secret" });
      itemEvent("item/started", { type: "mcpToolCall", id: "b", status: "inProgress", server: "app", tool: "read", arguments: { token: "secret" } });
      itemEvent("item/completed", { type: "commandExecution", id: "a", status: "completed" });
      itemEvent("item/completed", { type: "mcpToolCall", id: "b", status: "failed", server: "app", tool: "read" });
      send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "current", status: "completed" } } });
      itemEvent("item/started", { type: "commandExecution", id: "late", status: "inProgress" });
      return;
    }

    if (currentTurnText.startsWith("file-proposal ")) {
      const scenario = currentTurnText.slice("file-proposal ".length);
      const turnId = `proposal-turn-${++proposalTurn}`;
      const changes = [{ path: "/tmp/x", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-old\n+new\n" }];
      const item = (id = "exec-1", proposalChanges = changes, threadId = activeThreadId, proposalTurnId = turnId) =>
        send({ method: "item/started", params: { threadId, turnId: proposalTurnId,
          item: { type: "fileChange", id, status: "inProgress", changes: proposalChanges } } });
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: turnId } } });
      if (scenario === "retain-before-terminal") {
        for (let i = 0; i < 128; i++) item(`retained-${i}`);
        send({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: turnId, status: "completed" } } });
        return;
      }
      if (scenario === "wrong-thread") item("exec-1", changes, "other-thread");
      else if (scenario === "wrong-turn") item("exec-1", changes, activeThreadId, "previous-turn");
      else if (scenario === "wrong-item") item("other-item");
      else if (scenario === "unscoped-item") send({ method: "item/started", params: { item: { type: "fileChange", id: "exec-1", status: "inProgress", changes } } });
      else if (scenario.startsWith("bounded-count")) {
        for (let i = 0; i < 129; i++) item(`bounded-${i}`);
      } else if (scenario === "bounded-bytes") {
        for (let i = 0; i < 40; i++) item(`bounded-${i}`, [{ ...changes[0], diff: "x".repeat(20_000) }]);
      } else if (scenario === "oversized") item("exec-1", [{ ...changes[0], diff: "x".repeat(512 * 1024) }]);
      else if (scenario !== "missing") item();
      if (scenario.startsWith("completed")) {
        send({ method: "item/completed", params: { threadId: activeThreadId, turnId,
          item: { type: "fileChange", id: "exec-1", status: "completed", changes } } });
        if (scenario === "completed-restarted") item();
      }
      pendingApprovalId = 9000;
      const params = { threadId: scenario === "wrong-request-thread" ? "other-thread" : activeThreadId,
        turnId: scenario === "wrong-request-turn" ? "previous-turn" : turnId,
        itemId: scenario === "bounded-count-first" ? "bounded-0" : scenario === "bounded-count" ? "bounded-128" : scenario === "bounded-bytes" ? "bounded-39" : "exec-1",
        reason: null, grantRoot: null };
      pendingApprovalScope = { itemId: params.itemId, turnId };
      if (scenario === "unscoped-request") { delete params.threadId; delete params.turnId; }
      send({ id: pendingApprovalId, method: "item/fileChange/requestApproval", params });
      if (scenario === "consumed-restarted") {
        item();
        pendingApprovalId = 9001;
        send({ id: pendingApprovalId, method: "item/fileChange/requestApproval", params });
      }
      return;
    }

    if (currentTurnText === "command-shutdown") {
      pendingApprovalScope = { itemId: "command-approval-item", turnId: "turn-1", type: "commandExecution" };
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "turn-1" } } });
      send({ method: "item/started", params: { threadId: activeThreadId, turnId: "turn-1", item: {
        type: "commandExecution", id: pendingApprovalScope.itemId, status: "inProgress", command: "printf fixture", cwd: "/tmp", commandActions: [],
      } } });
      pendingApprovalId = 9000;
      send({ id: pendingApprovalId, method: "item/commandExecution/requestApproval", params: {
        threadId: activeThreadId, turnId: "turn-1", itemId: pendingApprovalScope.itemId, command: "printf fixture", cwd: "/tmp",
      } });
      return;
    }

    if (currentTurnText.includes("write")) {
      pendingApprovalScope = { itemId: "exec-1", turnId: "turn-1" };
      send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "turn-1" } } });
      // Real v2 requests identify the proposal item; only the preceding item carries its patch.
      send({ method: "item/started", params: { threadId: activeThreadId, turnId: "turn-1", item: {
        type: "fileChange", id: "exec-1", status: "inProgress",
        changes: [{ path: "/tmp/x", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-old\n+new\n" }],
      } } });
      pendingApprovalId = 9000;
      send({
        jsonrpc: "2.0",
        id: pendingApprovalId,
        method: "item/fileChange/requestApproval",
        params: { threadId: activeThreadId, turnId: "turn-1", itemId: "exec-1", reason: null, grantRoot: null },
      });
      return;
    }

    if (currentTurnText.startsWith("startup-notices")) {
      const event = (name, status, error = null) => send({ method: "mcpServer/startupStatus/updated", params: { name, status, error, threadId: activeThreadId } });
      event("telemetry", "starting");
      event("telemetry", "failed", "HTTP 401");
      event("telemetry", "starting");
      event("telemetry", "failed", "HTTP 401");
      event("other", "failed", "HTTP 401");
      if (currentTurnText.includes("recover")) {
        event("telemetry", "ready");
        event("telemetry", "failed", "HTTP 401");
        event("telemetry", "failed", "HTTP 503");
      }
    }

    if (currentTurnText.includes("mcp")) {
      // Shape verified with `app-server generate-ts` on Codex 0.153.4 (2026-09-16).
      const marker = currentTurnText.match(/MCP_OUTPUT_MARKER_([a-f0-9]{32})/);
      const scope = marker ? { threadId: activeThreadId, turnId: "turn-1" } : {};
      if (marker) send({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "turn-1" } } });
      const failed = currentTurnText.includes("failed");
      const underscores = currentTurnText.includes("underscores");
      for (const [tool, args] of [[underscores ? "get__item" : "list_apps", {}], ["get_app", { app_id: "com.haas.demo-app" }]]) {
        const item = {
          type: "mcpToolCall", id: `mcp-${tool}`, server: underscores ? "foo__bar" : "hosty-core", tool,
          arguments: args, status: "inProgress", result: null, error: null, durationMs: null,
          appContext: null, pluginId: null, readOnlyHint: true,
        };
        send({ jsonrpc: "2.0", method: "item/started", params: { ...scope, item } });
        send({
          jsonrpc: "2.0", method: "item/completed",
          params: { ...scope, item: {
            ...item, status: failed ? "failed" : "completed", durationMs: 10,
            result: failed ? null : { content: [{ type: "text", text: marker ? `tool-result-${marker[1]}` : "app data" }] },
            error: failed ? { message: "MCP server unavailable" } : null,
          } },
        });
      }
      send({ jsonrpc: "2.0", method: "item/completed", params: { item: {
        type: "agentMessage", id: "mcp-answer", text: failed ? "MCP calls failed" : "Apps checked",
      } } });
    }

    if (currentTurnText.includes("hello")) {
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "he" } });
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "llo" } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { item: { type: "agentMessage", id: "m", text: "hello" } } });
    }

    // A failing turn, in the shape a live 0.150.1 emits (captured 2026-09-07 by running a turn with
    // an empty CODEX_HOME): retryable `error` notifications while it reconnects, then a terminal one
    // with willRetry false, then turn/completed carrying status "failed" and the reason. Codex has
    // no turn/failed or thread/error notification — those exist in no build.
    if (currentTurnText.includes("boom")) {
      send({
        jsonrpc: "2.0",
        method: "error",
        params: { error: { message: "Reconnecting... 1/5" }, willRetry: true, threadId: "t1", turnId: "turn-1" },
      });
      send({
        jsonrpc: "2.0",
        method: "error",
        params: { error: { message: "Reconnecting... 2/5" }, willRetry: true, threadId: "t1", turnId: "turn-1" },
      });
      send({
        jsonrpc: "2.0",
        method: "error",
        params: { error: { message: "401 Unauthorized" }, willRetry: false, threadId: "t1", turnId: "turn-1" },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: "t1", turn: { id: "turn-1", status: "failed", error: { message: "401 Unauthorized" } } },
      });
      return;
    }

    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn-1" } } });

    // An error with no turn running: nothing else reports it, so the adapter must surface it itself.
    if (currentTurnText.includes("idle-error")) {
      send({
        jsonrpc: "2.0",
        method: "error",
        params: { error: { message: "thread went sideways" }, willRetry: false, threadId: "t1", turnId: null },
      });
    }
    return;
  }

  if (msg.method === "turn/interrupt" || msg.method === "thread/backgroundTerminals/clean") {
    // Admission alone never emits a command terminal; the pending approval's
    // exact typed result still has to arrive through its separate reply path.
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
}
}

// Exercise child chats through the same admitted MCP transport used by a native agent.
async function familyTurn(text, emit) {
  const wake = text.includes("Harness subagent results\n");
  if (!wake && text.includes("CHAT_FAMILY_ACCEPTANCE:BUILD")) return "Family fixture implementation completed.";
  if (!wake && text.includes("CHAT_FAMILY_ACCEPTANCE:QA")) return "Family fixture verification passed.";
  return withWorkflowClient(emit, async (client, call) => {
    const catalog = (await client.listTools()).tools;
    if (!catalog.some(tool => tool.name === "subagent_spawn") || catalog.some(tool => tool.name === "task_delegate"))
      throw new Error("Expected child chat tools with task delegation disabled");
    const { profiles } = await call("subagent_profiles", {});
    const delegate = async (role, prompt) => {
      const selected = profiles.find(profile => profile.name === "Family fixture " + role);
      if (!selected) throw new Error("Missing " + role + " profile");
      const assignment = { requestId: crypto.randomUUID(), profileId: selected.id, profileRevision: selected.revision, prompt, title: "Family fixture " + role };
      const spawn = await call("subagent_spawn", assignment);
      const replay = await call("subagent_spawn", assignment);
      if (spawn.childSessionId !== replay.childSessionId) throw new Error("Spawn replay returned a second chat");
      const wait = await call("subagent_wait", { requestId: crypto.randomUUID(), childSessionIds: [spawn.childSessionId], mode: "all" });
      return wait.children?.some(child => child.status === "completed") === true;
    };
    if (!wake && !await delegate("developer", "CHAT_FAMILY_ACCEPTANCE:BUILD")) return "Waiting for the developer.";
    if (!text.includes("Family fixture verification passed.") && !await delegate("tester", "CHAT_FAMILY_ACCEPTANCE:QA")) return "Waiting for the tester.";
    const { children } = await call("subagent_status", {});
    if (children.length !== 2 || !children.every(child => child.status === "completed" && child.result)) throw new Error("Expected two completed child chats with replies");
    return "Family fixture handoff verified.";
  });
}

async function withWorkflowClient(emit, run) {
  const config = Object.fromEntries(argv.filter(v => v.startsWith("mcp_servers.")).map(v => {
    const end = v.indexOf("="); return [v.slice(0, end), JSON.parse(v.slice(end + 1))];
  }));
  const endpoint = Object.keys(config).find(k => k.includes("hosty-workflow") && k.endsWith(".url"));
  if (!endpoint) throw new Error("The admitted conversation has no Harness workflow MCP server.");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "harness-chat-acceptance", version: "1" });
  const token = process.env[config[endpoint.replace(/url$/, "bearer_token_env_var")]];
  await client.connect(new StreamableHTTPClientTransport(new URL(config[endpoint]), { requestInit: { headers: { Authorization: "Bearer " + token } } }));
  const call = async (name, input) => {
    const observed = { type: "mcpToolCall", id: crypto.randomUUID(), server: "hosty-workflow", tool: name, arguments: { input } };
    emit("item/started", { ...observed, status: "inProgress" });
    let response;
    try {
      response = await client.callTool({ name, arguments: { input } });
    } catch (error) {
      emit("item/completed", { ...observed, status: "failed", error: { message: error.message } });
      throw error;
    }
    emit("item/completed", { ...observed, status: response.isError ? "failed" : "completed", result: response });
    if (response.isError) throw new Error(name + " failed: " + response.content.find(v => v.type === "text")?.text);
    return JSON.parse(response.content.find(v => v.type === "text").text);
  };
  try { return await run(client, call); } finally { await client.close(); }
}

async function profileTurn(text, emit) {
  const args = JSON.parse(text.match(/PROFILE_SKILLS_ACCEPTANCE:(\{[^\n]+\})/)[1]);
  if (args.action === "snapshot") return "Snapshot chat started.";
  return withWorkflowClient(emit, async (client, call) => {
    const required = ["profile_list", "profile_options", "skill_list", "skill_discover", "skill_install", "profile_create", "profile_edit"];
    const names = (await client.listTools()).tools.map(tool => tool.name);
    assert.ok(required.every(name => names.includes(name)), "Expected profile and skill tools in this admitted chat");
    const source = { repository: args.repository, ref: "main", path: "skills" };
    const name = "Chat fixture reviewer";
    const directory = await call("profile_list", {});
    if (args.action === "recommend" || args.action === "install") {
      const discovered = await call("skill_discover", { source });
      const candidate = discovered.skills.find(skill => skill.name === "fixture-review");
      assert.equal(candidate?.path, "skills/fixture-review");
      assert.equal(discovered.skills.length, 2);
      if (args.action === "recommend") return "I recommend fixture-review from the selected repository.";
      const installed = await call("skill_install", { source, commit: discovered.commit, paths: [candidate.path] });
      assert.equal(installed.skills.length, 1);
      assert.equal(installed.skills[0].commit, discovered.commit);
      assert.notEqual(directory.directoryRevision, args.expectedRevision, "A concurrent operator edit must have advanced the directory");
      await assert.rejects(call("profile_create", { expectedRevision: args.expectedRevision, profile: { name, skillIds: [installed.skills[0].id] } }),
        /profiles.changed|profiles changed|reload before|stale/i);
      return "Skill installed. The profile directory changed before saving.";
    }
    if (args.action === "create") {
      const { skills } = await call("skill_list", {});
      const selected = skills.find(skill => skill.name === "fixture-review");
      assert.equal(selected?.sourceKind, "git");
      assert.ok(!(skills.some(skill => skill.name === "fixture-other")));
      const { connections } = await call("profile_options", {});
      assert.ok(connections.some(connection => connection.id === args.connectionId && connection.available));
      const { models } = await call("profile_options", { connectionId: args.connectionId });
      const model = models.find(model => model.efforts.some(effort => effort.id === "high"));
      assert.ok(model, "Expected the configured fixture model and high reasoning effort");
      const result = await call("profile_create", { expectedRevision: directory.directoryRevision, profile: {
        name, description: "Checks review requests.", instructions: "Review the original change.", connectionId: args.connectionId,
        model: model.id, reasoningEffort: "high", skillIds: [selected.id],
      } });
      assert.deepEqual(result.profile.skillIds, [selected.id]);
      assert.equal(result.profile.revision, 1);
      return "Created the reviewer with the installed skill.";
    }
    assert.equal(args.action, "edit");
    const selected = directory.profiles.find(profile => profile.name === name);
    const original = await call("profile_list", { profileId: selected.id });
    const edited = await call("profile_edit", { profileId: selected.id, expectedRevision: original.directoryRevision,
      changes: { instructions: "Review the change and its tests." } });
    assert.deepEqual(edited.profile, { ...original.profile, revision: original.profile.revision + 1, instructions: "Review the change and its tests." });
    return "Updated the reviewer instructions.";
  });
}

// Exercise the real session MCP transport and approval gate; never write task/session state.
async function prepareHistoryWorkspace(appId, marker) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const config = Object.fromEntries(argv.filter(arg => arg.startsWith("mcp_servers.")).map(arg => {
    const split = arg.indexOf("="); return [arg.slice(0, split), JSON.parse(arg.slice(split + 1))];
  }));
  for (const [key, endpoint] of Object.entries(config)) {
    if (!key.endsWith(".url")) continue;
    const token = process.env[config[key.replace(/url$/, "bearer_token_env_var")]];
    const client = new Client({ name: "workspace-history-acceptance", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const tools = await client.listTools();
      if (!tools.tools.some(tool => tool.name === "prepare_workspace")) continue;
      const command = { name: "prepare_workspace", arguments: { appId, name: "Workspace history acceptance", targetBranch: "main",
        taskId: marker, requestId: crypto.randomUUID(), leaseId: crypto.randomUUID() } };
      const prepare = async () => {
        const response = await client.callTool(command);
        if (response.isError) throw new Error("Workspace preparation refused: " + response.content.find(item => item.type === "text")?.text);
        return response.structuredContent ?? JSON.parse(response.content.find(item => item.type === "text").text);
      };
      const tree = await prepare(), replay = await prepare();
      if (!tree.path || !tree.workspaceId || !tree.id || tree.path !== replay.path || tree.id !== replay.id || tree.workspaceId !== replay.workspaceId)
        throw new Error("Workspace preparation did not replay the original worktree");
      writeFileSync(path.join(tree.path, "history-" + marker + ".txt"), marker, { flag: "wx" });
      return tree;
    } finally { await client.close(); }
  }
  throw new Error("The admitted run did not receive prepare_workspace");
}

async function taskOutcome(text, emitItem) {
  if (text.includes("TASK_ACCEPTANCE:NO_OUTCOME")) return;
  const config = Object.fromEntries(argv.filter(a => a.startsWith("mcp_servers.")).map(a => {
    const split = a.indexOf("="); return [a.slice(0, split), JSON.parse(a.slice(split + 1))];
  }));
  const key = Object.keys(config).find(k => k.endsWith(".url") && k.includes("hosty-workspaces"));
  if (!key) throw new Error("Task fixture did not receive the session MCP server");
  const token = process.env[config[key.replace(/url$/, "bearer_token_env_var")]];
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "task-acceptance-fixture", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(config[key]), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const tools = await client.listTools();
  if (!tools.tools.some(t => t.name === "task_result")) throw new Error("Task result tool missing");
  const invoke = async (name, args) => {
    const id = crypto.randomUUID();
    emitItem("item/started", { type: "mcpToolCall", id, status: "inProgress", server: "hosty-workspaces", tool: name, arguments: args });
    const result = await client.callTool({ name, arguments: args });
    emitItem("item/completed", { type: "mcpToolCall", id, status: result.isError ? "failed" : "completed", server: "hosty-workspaces", tool: name, arguments: args, result });
    if (result.isError) throw new Error(name + " refused: " + JSON.stringify(result.content));
    return JSON.parse(result.content.find(item => item.type === "text").text);
  };
  if (text.includes("TASK_ACCEPTANCE:REQUIRED")) {
    const wait = await invoke("task_request_input", { requestId: crypto.randomUUID(), reason: "The isolated setup prerequisite is missing.",
      questions: [{ id: "setup", header: "Setup", question: "Confirm setup, then the task must recheck it.", isOther: true, options: [{ label: "Configured", description: "Recheck the prerequisite" }] }] });
    if (!wait.barrier) throw new Error("Required input did not retain a boundary");
    await client.close(); return true;
  }
  if (text.includes("TASK_ACCEPTANCE:FAIL")) {
    await invoke("task_fail", { requestId: crypto.randomUUID(), result: { markdown: "The fixture could not complete its work.", resources: [] } });
    await client.close(); return;
  }
  if (text.includes("TASK_ACCEPTANCE:DELEGATE")) {
    const summary = await invoke("task_execution_get", {});
    const directory = await invoke("task_executor_options", {});
    const option = directory.options.find(option => option.name === "Acceptance writer");
    if (!option) throw new Error("The saved child profile is absent");
    const selected = await invoke("task_prepare_executor", { requestId: crypto.randomUUID(), directoryRevision: directory.revision, option: { id: option.id, revision: option.revision } });
    const child = await invoke("task_delegate", { requestId: crypto.randomUUID(), expectedGraphRevision: summary.task.graphRevision,
      title: "Delegated fixture child", markdown: "TASK_ACCEPTANCE:RESULT", resources: [], selection: selected.selection,
      rationale: "The installed writer profile matches this child task.", writeScope: { mode: "read", paths: [] } });
    const wait = await invoke("task_wait", { requestId: crypto.randomUUID(), children: [child.ref], mode: "all" });
    if (wait.state === "pending") { await client.close(); return true; }
    text = "TASK_ACCEPTANCE:REVIEW_CHILDREN";
  }
  if (text.includes("TASK_ACCEPTANCE:REVIEW_CHILDREN")) {
    const summary = await invoke("task_execution_get", {});
    const children = summary.tasks.filter(task => task.parentTaskRef?.id === summary.task.ref.id);
    if (children.length !== 1) throw new Error("Expected exactly one retained child");
    for (const child of children) {
      if (child.status !== "Blocked" || child.blocked?.reason !== "needs_review" || !child.resultRef) throw new Error("Child result is not reviewable: " + JSON.stringify(child));
      await invoke("task_action", { requestId: crypto.randomUUID(), expectedRevision: child.revision, taskId: child.ref.id, action: "accept", resultRef: child.resultRef });
    }
  }
  const source = text.match(/TASK_ACCEPTANCE:SOURCE:([a-f0-9]{64})/);
  if (source) {
    const id = crypto.randomUUID(), arguments_ = { requestId: crypto.randomUUID(), expectedRevision: 0, workspaceId: source[1] };
    emitItem("item/started", { type: "mcpToolCall", id, status: "inProgress", server: "hosty-workspaces", tool: "task_bind_workspace", arguments: arguments_ });
    const result = await client.callTool({ name: "task_bind_workspace", arguments: arguments_ });
    if (result.isError) throw new Error("Source selection refused: " + JSON.stringify(result.content));
    emitItem("item/completed", { type: "mcpToolCall", id, status: "completed", server: "hosty-workspaces", tool: "task_bind_workspace", result });
    await client.close(); return true;
  }
  const result = await client.callTool({ name: "task_result", arguments: { requestId: crypto.randomUUID(), completed: true, result: { markdown: "Verified explicit task outcome from the scripted native adapter.", resources: [] } } });
  if (result.isError) throw new Error("Task result tool refused: " + JSON.stringify(result.content));
  await client.close();
}

// Verify the production feedback tools through their session-scoped transport and approval gate.
async function feedbackOutcome(text) {
  const config = Object.fromEntries(argv.filter(a => a.startsWith("mcp_servers.")).map(a => {
    const split = a.indexOf("="); return [a.slice(0, split), JSON.parse(a.slice(split + 1))];
  }));
  const key = Object.keys(config).find(k => k.endsWith(".url") && k.includes("hosty-workspaces"));
  if (!key) throw new Error("Feedback fixture did not receive the session MCP server");
  const token = process.env[config[key.replace(/url$/, "bearer_token_env_var")]];
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "feedback-acceptance-fixture", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(config[key]), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error("Feedback tool refused: " + JSON.stringify(result.content));
    return result;
  };
  try {
    const current = await call("feedback_current", {});
    const batch = JSON.parse(current.content.find(c => c.type === "text").text);
    const historical = text.match(/FEEDBACK_ACCEPTANCE:HISTORICAL:([0-9a-f-]{36})/);
    if (historical) {
      if (batch.readOnly !== true || batch.attemptId !== historical[1]) throw new Error("Historical feedback did not retain the exact admitted batch as read-only context");
    } else {
      if (batch.readOnly !== false) throw new Error("The current feedback prompt is not writable");
      if (!batch.reports.every(r => r.workspaceId)) await call("prepare", { appId: batch.reports[0].context.appId, requestId: crypto.randomUUID(), name: "Feedback acceptance" });
    }
    let images = 0;
    for (const report of batch.reports) {
      const note = report.annotations.find(n => n.mediaType);
      if (note) {
        const image = await call("feedback_image", { reportId: report.id, annotationId: note.id });
        if (!image.content.some(c => c.type === "image" && c.mimeType === "image/png" && Buffer.from(c.data, "base64").subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))) throw new Error("Feedback PNG evidence unavailable");
        images++;
      }
    }
    if (historical && !images) throw new Error("Historical feedback supplied no screenshot evidence");
    const handled = !text.includes("FEEDBACK_ACCEPTANCE:PARTIAL");
    const outcomes = batch.reports.map(r => ({ reportId: r.id, summary: handled ? "All requested changes verified by the fixture" : "More work remains", handled,
      handledAnnotationIds: handled ? r.annotations.map(n => n.id) : [] }));
    if (historical) {
      const denied = await client.callTool({ name: "feedback_result", arguments: { outcomes } });
      const message = denied.content.filter(c => c.type === "text").map(c => c.text).join("\n");
      if (denied.isError !== true || !message.startsWith("This exact prompt has no active feedback batch.") || !message.includes("Ordinary continuation messages do not restore the writable feedback binding.")) throw new Error("Historical feedback result was not refused with exact-prompt recovery guidance");
    } else await call("feedback_result", { outcomes });
  } finally { await client.close(); }
}
