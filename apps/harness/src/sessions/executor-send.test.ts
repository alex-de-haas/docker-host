import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../connections/errors.js";
import { publicProviderFixture, type PublicProviderFixture } from "../agent-providers/test-fixture.js";

const fixtures: PublicProviderFixture[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.close(); });

async function settledChat() {
  const f = await publicProviderFixture();
  fixtures.push(f);
  f.behavior.otherProvider = { appId: "another.provider", key: "coding", installationId: "second-installation" };
  const chat = await f.manager.createSession({ createdBy: f.owner });
  const sender = { actorUserId: f.owner, workspaceCredential: f.credential };
  await f.manager.postMessage(chat.id, "Private analysis prompt", f.credential, [], { ...sender, clientRequestId: randomUUID() });
  const first = f.starts[0]!;
  f.complete(first.runId, "First finding\nSecond finding");
  const options = await vi.waitFor(async () => {
    const options = await f.manager.executorOptions(chat.id, f.owner, f.credential);
    expect(options.blockedReason).toBeNull();
    return options;
  }, { timeout: 2500 });
  const target = (await f.connections.list()).connections.find(connection => connection.provider?.appId === "another.provider")!;
  const choice = { connectionId: target.id, expectedBinding: target.bindingRevision!, profileId: null, model: "model",
    reasoningEffort: null, expectedRevision: options.selectionRevision, replySeq: options.replySeq! };
  const submit = { ...sender, selectionRevision: choice.expectedRevision, executorChange: choice, clientRequestId: randomUUID() };
  return { f, chat, first, choice, submit, sender };
}

it("keeps the chat and sends only the selected final reply and the operator message to the new provider once", async () => {
  const { f, chat, first, submit, sender } = await settledChat();
  const instruction = "Fix only the second finding.";
  await expect(f.manager.postMessage(chat.id, instruction, f.credential, [], submit)).resolves.toMatchObject({ state: "accepted" });
  const second = f.starts[1]!;
  expect(f.runs.get(second.runId)?.ref.provider.appId).toBe("another.provider");
  expect(second.sessionId).not.toBe(first.sessionId);
  expect(second.input.continuation).toBe("start");
  expect(second.input.input).toMatchObject({ text: expect.stringContaining("> First finding\n> Second finding") });
  expect(second.input.input).toMatchObject({ text: expect.stringContaining(instruction) });
  expect(second.body).not.toContain("Private analysis prompt");
  expect((await f.store.readEvents(chat.id)).filter(event => event.type === "user_message").map(event => event.text)).toEqual(["Private analysis prompt", instruction]);
  expect((await f.store.readEvents(chat.id)).filter(event => event.contextChanged)).toHaveLength(1);

  f.complete(second.runId);
  await vi.waitFor(async () => expect((await f.store.readRecord(chat.id))?.status).toBe("idle"));
  await f.manager.shutdown();
  const { manager } = f.makeManager();
  await expect(manager.postMessage(chat.id, instruction, f.credential, [], submit)).resolves.toMatchObject({ state: "accepted" });
  await expect(manager.postMessage(chat.id, instruction, f.credential, [], { ...submit, executorChange: { ...submit.executorChange, model: null } }))
    .rejects.toMatchObject({ code: "message_request_conflict" });
  expect(f.starts).toHaveLength(2);
  await manager.postMessage(chat.id, "Continue here", f.credential, [], { ...sender, clientRequestId: randomUUID(), selectionRevision: submit.selectionRevision + 1 });
  expect(f.starts[2]).toMatchObject({ sessionId: second.sessionId, input: { continuation: "resume", input: { text: "Continue here" } } });
});

it("preserves the current executor when the message or reviewed target fails preflight", async () => {
  const { f, chat, submit, choice, first } = await settledChat();
  vi.spyOn(f.connections, "reserve").mockRejectedValueOnce(new ConnectionError(503, "provider_unavailable", "Account offline."));
  await expect(f.manager.postMessage(chat.id, "Please fix", f.credential, [], submit)).rejects.toMatchObject({ code: "executor_target_unavailable" });
  await expect(f.manager.postMessage(chat.id, "Please fix", f.credential, ["missing.txt"], submit)).rejects.toMatchObject({ status: 409, code: "executor_attachments_rejected" });
  await expect(f.manager.postMessage(chat.id, "Please fix", f.credential, [], {
    ...submit, executorChange: { ...choice, expectedBinding: "a".repeat(64) },
  })).rejects.toMatchObject({ code: "provider_connection_changed" });
  await expect(f.manager.postMessage(chat.id, "Please fix", f.credential, [], {
    ...submit, executorChange: { ...choice, replySeq: choice.replySeq + 1 },
  })).rejects.toMatchObject({ code: "executor_reply_changed" });
  expect((await f.store.readRecord(chat.id))?.providerExecution?.sessionId).toBe(first.sessionId);
  expect((await f.store.readEvents(chat.id)).filter(event => event.contextChanged)).toHaveLength(0);
  expect(f.starts).toHaveLength(1);
});
