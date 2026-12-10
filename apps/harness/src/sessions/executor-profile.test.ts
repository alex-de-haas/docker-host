import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import type { ExecutorChoice } from "../../shared/executor-choice.js";
import { publicProviderFixture, type PublicProviderFixture } from "../agent-providers/test-fixture.js";
import { ProfileStore } from "../profiles/store.js";
import type { AgentProfile, AgentProfileConfig } from "../profiles/types.js";
import { SettingsStore } from "../settings/store.js";
import type { SessionRecord } from "./store.js";

const fixtures: PublicProviderFixture[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.close(); vi.restoreAllMocks(); });
const analyze = "a".repeat(64), implement = "b".repeat(64);

async function setup(manual = false) {
  const f = await publicProviderFixture(); fixtures.push(f);
  const connection = (await f.connections.list()).connections[0]!;
  const config: AgentProfileConfig = { name: "Analyst", description: "", instructions: "Inspect the evidence.",
    skillIds: [analyze], connectionId: connection.id, model: "model", reasoningEffort: null };
  const profiles = new ProfileStore(f.root, async () => config, async () => [analyze, implement]);
  const analyst = (await profiles.read()).profiles[0]!;
  const saved = await profiles.save({ ...config, name: "Implementer", instructions: "Implement the change.", skillIds: [implement] }, 1);
  const developer = saved.profiles.find(profile => profile.name === "Implementer")!;
  const alias = (await profiles.save({ ...config, name: "Reviewer" }, saved.revision)).profiles.find(profile => profile.name === "Reviewer")!;
  const settings = new SettingsStore(f.root);
  await settings.update({ systemPrompt: "Retain the operator settings." });
  const { manager, store, connections } = f.makeManager({ profiles, settings });
  const chat = await manager.createSession({ createdBy: f.owner,
    ...(manual ? { profileId: null, skillIds: [analyze], connectionId: connection.id } : { profileId: analyst.id, profileRevision: analyst.revision }) });
  await manager.postMessage(chat.id, "Review the issue.", f.credential, [], { clientRequestId: randomUUID(), actorUserId: f.owner });

  async function finish(reply: string) {
    f.complete(f.starts.at(-1)!.runId, reply);
    return vi.waitFor(async () => {
      const state = await manager.executorOptions(chat.id, f.owner, f.credential);
      expect(state.blockedReason).toBeNull();
      return state;
    }, { timeout: 5000 });
  }
  async function choiceFor(profile: AgentProfile | null, reply: string): Promise<ExecutorChoice> {
    const state = await finish(reply);
    return { connectionId: connection.id, expectedBinding: connection.bindingRevision!, profileId: profile?.id ?? null,
      ...(profile ? { profileRevision: profile.revision } : {}), model: profile?.model ?? null, reasoningEffort: null,
      replySeq: state.replySeq!, expectedRevision: state.selectionRevision };
  }
  const send = (choice: ExecutorChoice, text: string) => manager.postMessage(chat.id, text, f.credential, [], {
    actorUserId: f.owner, workspaceCredential: f.credential, clientRequestId: randomUUID(), selectionRevision: choice.expectedRevision, executorChange: choice });
  return { ...f, manager, store, connections, chat, analyst, developer, alias, choiceFor, send, profiles };
}

it("replaces role instructions and skills for a profile change or reset on the same connection", async () => {
  const f = await setup();
  await f.send(await f.choiceFor(f.developer, "Repair the index."), "Please implement it.");
  const [first, second] = f.starts;
  expect(second!.sessionId).not.toBe(first!.sessionId);
  expect(second!.input.continuation).toBe("start");
  expect(second!.body).toContain("Repair the index.");
  const configuration = f.sessions.get(second!.sessionId)!.configuration!;
  expect(configuration.skills?.map(skill => skill.skillId)).toContain(implement);
  expect(configuration.skills?.map(skill => skill.skillId)).not.toContain(analyze);
  const instructions = configuration.instructions?.map(block => block.text).join("\n");
  expect(instructions).toContain("Implement the change.");
  expect(instructions).toContain("Retain the operator settings.");
  expect(instructions).not.toContain("Inspect the evidence.");

  await f.send(await f.choiceFor(null, "Index repaired."), "Check the output.");
  const third = f.starts[2]!;
  expect(third.sessionId).not.toBe(second!.sessionId);
  expect(f.sessions.get(third.sessionId)!.configuration!.instructions?.map(block => block.text).join("\n")).not.toContain("Implement the change.");
  expect(await f.store.readRecord(f.chat.id)).toMatchObject({ agentProfile: null, skillIds: [] });
  expect((await f.store.readEvents(f.chat.id)).filter(event => event.contextChanged).map(event => event.previousExecutor))
    .toMatchObject([{ profileName: "Analyst" }, { profileName: "Implementer" }]);
});

it("continues a role-equivalent profile with manually overridden model and reasoning effort", async () => {
  const f = await setup();
  const choice = await f.choiceFor(f.alias, "Previous analysis.");
  vi.spyOn(f.connections, "models").mockResolvedValue({ revision: "2", defaultModel: "model", models: [
    { id: "model", label: "Model", efforts: [] }, { id: "next", label: "Next", efforts: [{ id: "high", label: "High" }] },
  ] });
  await f.send({ ...choice, model: "next", reasoningEffort: "high" }, "Continue here.");
  expect(f.starts[1]).toMatchObject({ sessionId: f.starts[0]!.sessionId, input: { continuation: "resume",
    input: { text: "Continue here." }, selection: { model: "next", reasoningEffort: "high" } } });
  expect(await f.store.readRecord(f.chat.id)).toMatchObject({ agentProfile: { id: f.alias.id }, skillIds: [analyze], selectionRevision: 1 });
  expect(f.starts[1]!.body).not.toContain("Previous analysis.");
});

it("keeps manually selected skills when an unprofiled operator changes only the model", async () => {
  const f = await setup(true);
  const choice = await f.choiceFor(null, "Ready.");
  await f.send({ ...choice, model: "model" }, "Continue with the model.");
  expect(f.starts[1]).toMatchObject({ sessionId: f.starts[0]!.sessionId, input: { continuation: "resume" } });
  expect(await f.store.readRecord(f.chat.id)).toMatchObject({ agentProfile: null, skillIds: [analyze], selectionRevision: 1 });
});

it("replays the exact send after a fresh selection was saved before message admission", async () => {
  const f = await setup(), choice = await f.choiceFor(f.developer, "Repair the index."), requestId = randomUUID();
  const context = { executorChange: choice, clientRequestId: requestId, actorUserId: f.owner, workspaceCredential: f.credential, selectionRevision: choice.expectedRevision };
  await f.store.ensureWorkspace(f.chat.id);
  const file = f.store.attachmentPath(f.chat.id, "notes.txt")!;
  await writeFile(file, "Reviewed notes");
  const save = f.store.saveRecord.bind(f.store);
  let interrupted = false;
  vi.spyOn(f.store, "saveRecord").mockImplementation(async record => {
    if (!interrupted && record.executorChanges?.at(-1)?.requestId === requestId && record.sourceAdmission?.state === "preparing") {
      interrupted = true;
      throw new Error("Interrupted after executor selection");
    }
    return save(record);
  });
  await expect(f.manager.postMessage(f.chat.id, "Implement it.", f.credential, ["notes.txt"], context)).rejects.toThrow("Interrupted after executor selection");
  expect(f.starts).toHaveLength(1);
  const providerSession = (await f.store.readProviderExecution(f.chat.id))!.sessionId;
  expect(providerSession).not.toBe(f.starts[0]!.sessionId);
  await f.manager.shutdown();
  const { manager, store } = f.makeManager({ profiles: f.profiles });
  await unlink(file);
  await expect(manager.postMessage(f.chat.id, "Implement it.", f.credential, ["notes.txt"], context)).rejects.toMatchObject({ code: "queue_attachment_missing" });
  await writeFile(file, "Reviewed notes");
  await expect(manager.postMessage(f.chat.id, "Changed instruction.", f.credential, ["notes.txt"], context)).rejects.toMatchObject({ code: "message_request_conflict" });
  await manager.postMessage(f.chat.id, "Implement it.", f.credential, ["notes.txt"], context);
  expect(f.starts).toHaveLength(2);
  expect(f.starts[1]!.sessionId).toBe(providerSession);
  expect(f.starts[1]!.body).toContain("Repair the index.");
  expect((await store.readEvents(f.chat.id)).filter(event => event.contextChanged)).toHaveLength(1);
});

it("carries the reviewed reply once when a pre-admission crash restores the operator draft", async () => {
  const f = await setup(), choice = await f.choiceFor(f.developer, "Repair the index."), requestId = randomUUID();
  const save = f.store.saveMessageReceipt.bind(f.store);
  let checkpoint: SessionRecord | null = null;
  vi.spyOn(f.store, "saveMessageReceipt").mockImplementation(async (id, receipt) => {
    await save(id, receipt);
    if (receipt.clientRequestId === requestId && receipt.state === "unknown") {
      checkpoint = await f.store.readRecord(id);
      throw new Error("Lost process after saving admission");
    }
  });
  await expect(f.manager.postMessage(f.chat.id, "Implement it.", f.credential, [], {
    executorChange: choice, clientRequestId: requestId, actorUserId: f.owner, workspaceCredential: f.credential, selectionRevision: choice.expectedRevision,
  })).rejects.toThrow("Lost process after saving admission");
  expect(f.starts).toHaveLength(1);
  expect(checkpoint).toMatchObject({ sourceAdmission: { clientRequestId: requestId, state: "preparing" } });
  await f.manager.shutdown();
  // Restore exactly the record that was durable when the process lost the receipt write response.
  await f.store.saveRecord(checkpoint!);
  const { manager, store } = f.makeManager({ profiles: f.profiles });
  await manager.recoverProviderRuns();
  expect(await manager.messageReceipt(f.chat.id, requestId, f.owner)).toMatchObject({ state: "rejected" });
  const recovered = (await store.readRecord(f.chat.id))!;
  expect(recovered.handoffDraft?.text).toBe("Implement it.");
  const retry = { actorUserId: f.owner, workspaceCredential: f.credential, clientRequestId: randomUUID(), selectionRevision: recovered.selectionRevision };
  await manager.postMessage(f.chat.id, "Repair only the index.", f.credential, [], retry);
  expect(f.starts[1]!.input.input).toMatchObject({ text: expect.stringContaining("> Repair the index.") });
  expect(f.starts[1]!.input.input).toMatchObject({ text: expect.stringContaining("Repair only the index.") });
  f.complete(f.starts[1]!.runId, "Done.");
  await vi.waitFor(async () => expect((await store.readRecord(f.chat.id))?.status).toBe("idle"));
  await manager.postMessage(f.chat.id, "Continue here.", f.credential, [], { ...retry, clientRequestId: randomUUID() });
  expect(f.starts[2]!.input.input).toMatchObject({ text: "Continue here." });
});

it("refuses a stale profile revision or a conflicting account before changing the conversation", async () => {
  const f = await setup(), choice = await f.choiceFor(f.developer, "Ready.");
  await expect(f.send({ ...choice, profileRevision: f.developer.revision + 1 }, "Change the role.")).rejects.toMatchObject({ code: "profiles_changed" });
  f.behavior.extraAccount = true;
  const alternate = (await f.connections.list()).connections.find(connection => connection.name === "New account")!;
  await expect(f.send({ ...choice, connectionId: alternate.id, expectedBinding: alternate.bindingRevision! }, "Use another account."))
    .rejects.toMatchObject({ code: "profile_provider" });
  expect(f.starts).toHaveLength(1);
  expect((await f.store.readRecord(f.chat.id))?.executorChanges).toBeUndefined();
  expect((await f.store.readRecord(f.chat.id))?.agentProfile?.id).toBe(f.analyst.id);
});
