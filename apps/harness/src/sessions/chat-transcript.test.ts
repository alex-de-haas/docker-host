import { afterEach, expect, it } from "vitest";
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentAuthorizationRequest } from "@hosty-sdk/app/agent";
import { PROVIDER_TRANSCRIPT_VERSION, SessionStore, type SessionRecord } from "./store.js";
import { transcriptPage } from "./chat-transcript.js";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const provider = { appId: "a", installationId: "i", key: "k" };
const createdAt = "2026-12-07T00:00:00.000Z";

async function chat(version: SessionRecord["agentConsumerVersion"] = PROVIDER_TRANSCRIPT_VERSION) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hosty-chat-")); dirs.push(root);
  const store = new SessionStore(root), id = "chat";
  await store.createSession({ id, createdBy: "owner", status: "idle", title: null, context: null, harnessSessionId: null,
    createdAt, updatedAt: createdAt, lastEventSeq: 0, agentConsumerVersion: version });
  return { root, store, id, file: path.join(root, "sessions", id, "transcript.ndjson") };
}
const position = (n: number) => ({ sessionId: "provider-session", epoch: "e", position: n });

it("opens the whole latest prompt past both page limits and keeps automatic continuations in its turn", () => {
  const prompt = { seq: 3, ts: createdAt, type: "user_message", text: "Inspect this" };
  const events = [
    { ...prompt, seq: 1, text: "Previous prompt" }, { ...prompt, seq: 2, type: "assistant_text" }, prompt,
    ...Array.from({ length: 205 }, (_, i) => ({ ...prompt, seq: i + 4, type: "tool_use" })),
    { ...prompt, seq: 209, text: "Continue the task with its saved child results." },
    { ...prompt, seq: 210, type: "subagent_continuation" },
    { ...prompt, seq: 211, type: "tool_result", output: "x".repeat(2 * 1024 * 1024) },
  ];
  const page = transcriptPage(events, "turn");
  expect(page.before).toBe(prompt.seq);
  expect(page.events.map(event => event.seq)).toEqual(events.slice(2).map(event => event.seq));
  expect(transcriptPage(events, 100).events.map(event => event.seq)).toEqual([211]);
});

it("recognizes queued prompts and child assignments, with a bounded fallback before any prompt", () => {
  const message = { seq: 1, ts: createdAt, type: "user_message", text: "Continue with the saved answer." };
  const assignment = { ...message, type: "subagent_assignment" };
  const queued = { ...message, seq: 2, lastUserPromptAt: null, queuedPrompt: true };
  expect(transcriptPage([assignment, queued], "turn")).toEqual({ events: [queued], before: 2 });
  const synthetic = { ...message, seq: 2 };
  expect(transcriptPage([assignment, synthetic], "turn")).toEqual({ events: [assignment, synthetic], before: null });
  const noPrompt = Array.from({ length: 105 }, (_, i) => ({ ...message, type: "notice", seq: i + 1 }));
  expect(transcriptPage(noPrompt, "turn")).toEqual(transcriptPage(noPrompt, 100));
});

it("commits each provider command receipt once and keeps a Start's admission and delivery origin", async () => {
  const { root, store, id } = await chat();
  const start = { operation: "runs.start", method: "POST", path: "/sessions/s/runs", bodyHash: "b1", sessionId: "s", runId: "r1" } as AgentAuthorizationRequest;
  expect(await store.authorizeCommand(id, start, "admission-1", provider)).toBe(true);
  expect(await store.authorizeCommand(id, start, "admission-1", provider)).toBe(true);
  const reopened = new SessionStore(root);
  expect(await reopened.commandAuthorization(id, start)).toMatchObject({ reference: "admission-1", request: { runId: "r1" } });
  expect(await reopened.runAdmission(id, "r1")).toBe("admission-1");
  expect(await reopened.deliveryOrigins(id)).toEqual([{ runId: "r1", provider, sessionId: "s", admissionRef: "admission-1" }]);
  const receipts = JSON.parse(await readFile(path.join(root, "sessions", id, "receipts.json"), "utf8"));
  expect(receipts.authorizations).toHaveLength(1);
});

it("appends finalized records to one file and serves cached reads, pages and resumed reads", async () => {
  const { store, id, file } = await chat();
  for (let seq = 1; seq <= 250; seq++)
    await store.appendEvent(id, { seq, ts: createdAt, type: "assistant_text", text: "answer " + seq, providerHistoryPosition: position(seq * 2) });
  expect((await readFile(file, "utf8")).trim().split("\n")).toHaveLength(250);
  const page = await store.readHistoryPage(id, null, 100);
  expect(page.events.map(event => event.seq)).toEqual(Array.from({ length: 100 }, (_, i) => 151 + i));
  expect(page.before).toBe(151);
  expect((await store.readEvents(id, 248)).map(event => event.seq)).toEqual([249, 250]);
  // A cached transcript follows its own appends.
  await store.appendEvent(id, { seq: 251, ts: createdAt, type: "notice", message: "done" });
  expect((await store.readEvents(id, 250)).map(event => event.type)).toEqual(["notice"]);
  expect((await store.readRecord(id))!.lastEventSeq).toBe(251);
});

it("preserves an interrupted last line as evidence and continues after the last complete record", async () => {
  const { root, store, id, file } = await chat();
  await store.appendEvent(id, { seq: 1, ts: createdAt, type: "assistant_text", text: "kept" });
  await appendFile(file, `{"seq":2,"ts":"${createdAt}","type":"assistant_te`);
  const reopened = new SessionStore(root);
  expect((await reopened.readEvents(id)).map(event => event.seq)).toEqual([1]);
  await reopened.appendEvent(id, { seq: 2, ts: createdAt, type: "assistant_text", text: "rewritten" });
  expect((await reopened.readEvents(id)).map(event => event.text)).toEqual(["kept", "rewritten"]);
  expect(await readdir(path.join(root, "sessions", id, "recovery"))).toHaveLength(1);
});

it("resumes a provider session only after its saved cursor for the same archive generation", async () => {
  const { root, store, id } = await chat();
  const cursor = (through: number, generation = "g1") => ({ provider, sessionId: "provider-session", epoch: "e", generation, through });
  // A written record past the saved position does not advance the resume point: a message that was
  // still streaming before it must be read again from the provider.
  await store.appendEvent(id, { seq: 1, ts: createdAt, type: "assistant_text", text: "a", providerHistoryPosition: position(15),
    providerSource: { provider, runId: "run", generation: "g", agentId: "root" } });
  expect(await store.providerResumePosition(id, provider, "provider-session", "e", "g1")).toBe(0);
  await store.saveDeliveryCursors(id, [cursor(12)]);
  // A cursor never moves backwards.
  await store.saveDeliveryCursors(id, [cursor(9)]);
  const reopened = new SessionStore(root);
  expect(await reopened.providerResumePosition(id, provider, "provider-session", "e", "g1")).toBe(12);
  // A restored archive starts a new generation that resumes from its beginning.
  expect(await reopened.providerResumePosition(id, provider, "provider-session", "e", "g2")).toBe(0);
  expect(await reopened.providerResumePosition(id, provider, "provider-session", "other-epoch", "g1")).toBe(0);
  expect(await reopened.providerResumePosition(id, { ...provider, key: "other" }, "provider-session", "e", "g1")).toBe(0);
});

it("reports a chat in the previous storage format as unsupported without opening it", async () => {
  const { root, id } = await chat(2);
  await writeFile(path.join(root, "sessions", id, "chat.sqlite"), "not a database");
  const store = new SessionStore(root), record = await store.readRecord(id);
  expect(record?.storageRecovery).toMatchObject({ state: "required", code: "session_format_unsupported" });
  expect(store.isUnsupportedFormat(id)).toBe(true);
  expect(await store.authorizeCommand(id, { operation: "runs.cancel", method: "POST", path: "/x", bodyHash: "h" } as AgentAuthorizationRequest, "r", provider)).toBe(false);
  await store.deleteSession(id);
  expect(await store.readRecord(id)).toBeNull();
});
