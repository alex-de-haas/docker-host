import { providerDecisionCardId } from "../agent-providers/decision-identity.js";
import { currentAgentAuthority } from "../agent-providers/context.js";
import { ProviderError } from "@hosty-sdk/app/providers";
import { publicProviderFixture } from "../agent-providers/test-fixture.js";
import { ProfileStore } from "../profiles/store.js";
import { HistoryService } from "../history/service.js";
import type { MediatedProviderInvocation } from "@hosty-sdk/app/providers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionManager } from "../sessions/manager.js";
import { SessionStore } from "../sessions/store.js";
import { AuditReporter } from "../audit.js";
import type { HarnessAdapter, HarnessStartOptions } from "../harness/adapter.js";
import { AgentSessionService } from "./service.js";
const provider = { appId: "independent.executor", installationId: "install-one", key: "default" };
const owner = { userId: "owner", principalId: "client-one", hostRole: "host.admin" };
let dir: string, manager: SessionManager, store: SessionStore, service: AgentSessionService, options: HarnessStartOptions, proof: boolean, stops: number;
const adapter: HarnessAdapter = { name: "observed-test", capabilities: { questions: false, appMcp: false, liveReconfigure: false, autoAllow: false, denyReason: false },
  probe: async () => ({ available: true }), start: input => {
    options = input;
    return { send() {}, stop: async () => { stops++; }, ...(proof ? { stopAndWait: async () => { stops++; } } : {}), interrupt: async () => {}, setMcpServers: async () => false,
      resolveApproval: () => false, resolveQuestion: () => false };
  } };
const build = () => { manager = new SessionManager(store, adapter, new AuditReporter(null, null, provider.appId), dir); service = new AgentSessionService(manager, provider); };
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "hosty-execution-observation-")); store = new SessionStore(dir, path.join(dir, "cache")); proof = true; stops = 0; build(); });
afterEach(async () => { await manager.shutdown(); await rm(dir, { recursive: true, force: true }); });
const begin = async () => {
  const chat = await manager.createSession({ createdBy: owner.userId });
  await manager.postMessage(chat.id, "private prompt");
  options.onEvent({ type: "harness_session", harnessSessionId: "private-native-backend-id" });
  await vi.waitFor(async () => expect((await store.readRecord(chat.id))!.harnessSessionId).toBe("private-native-backend-id"));
  return { chat, run: { provider, id: (await store.readRecord(chat.id))!.agentRunId! } };
};
it("keeps conversation, native-session and attempt identities distinct and does not treat turn completion as process exit", async () => {
  const { chat, run } = await begin();
  const page = await service.list(owner, { provider }); const native = page.sessions[0]!;
  expect(native.ref.id).not.toBe(chat.id); expect(native.ref.id).not.toBe(run.id); expect(run.id).not.toBe(chat.id);
  expect(native.activeRuns).toEqual([run]); expect(JSON.stringify(page)).not.toContain("private-native-backend-id");
  options.onEvent({ type: "result", status: "success" });
  await vi.waitFor(async () => expect((await manager.getSession(chat.id))!.status).toBe("idle"));
  await vi.waitFor(async () => expect(await service.getRun(owner, run)).toMatchObject({ state: "waiting_for_input", freshness: "current", stopConfirmed: false }));
  await expect(service.getRun({ ...owner, userId: "other-admin" }, run)).rejects.toMatchObject({ code: "not_found" });
  await expect(service.getRun({ ...owner, hostRole: "host.user" }, run)).rejects.toMatchObject({ status: 403 });
});
it("confirms only real exit, replays cancellation without stopping a replacement attempt and preserves session revision", async () => {
  const { chat, run } = await begin(); const original = await service.getRun(owner, run);
  const native = await service.getSession(owner, original.nativeSession!);
  const request = { run, requestId: randomUUID(), expectedRevision: original.revision };
  const receipt = await service.cancel(owner, request, async () => {});
  expect(receipt).toMatchObject({ state: "completed", run: { state: "cancelled", stopConfirmed: true } }); expect(stops).toBe(1);
  expect((await service.getSession(owner, original.nativeSession!)).activeRuns).toEqual([]);
  expect((await service.getSession(owner, original.nativeSession!)).revision).not.toBe(native.revision);
  await manager.postMessage(chat.id, "next attempt");
  const replacement = (await store.readRecord(chat.id))!.agentRunId!; expect(replacement).not.toBe(run.id);
  expect((await service.cancel(owner, request, async () => {})).run.stopConfirmed).toBe(true); expect(stops).toBe(1);
  await expect(service.cancel(owner, { ...request, run: { provider, id: replacement } }, async () => {})).rejects.toMatchObject({ code: "request_conflict" });
});
it("retains unconfirmed native observations across coordinator restart and cannot cancel by guessing a conversation id", async () => {
  proof = false; const { chat, run } = await begin(); await manager.shutdown(); build();
  expect(await service.getRun(owner, run)).toMatchObject({ state: "unknown", freshness: "last_known", stopConfirmed: false });
  await expect(service.getRun(owner, { provider, id: chat.id })).rejects.toMatchObject({ code: "not_found" });
  const current = await service.getRun(owner, run);
  await expect(service.cancel(owner, { run, requestId: randomUUID(), expectedRevision: current.revision }, async () => {})).rejects.toMatchObject({ code: "provider_unavailable" });
  expect((await service.getRun(owner, run)).stopConfirmed).toBe(false);
});
it("does not dispatch cancellation when current authority fails and pins a stale-revision refusal", async () => {
  const { run } = await begin(), current = await service.getRun(owner, run);
  const request = { run, requestId: randomUUID(), expectedRevision: current.revision };
  await expect(service.cancel(owner, request, async () => { throw new Error("revoked"); })).rejects.toThrow("revoked"); expect(stops).toBe(0);
  const stale = { ...request, expectedRevision: "0" };
  await expect(service.cancel(owner, stale, async () => {})).rejects.toMatchObject({ code: "revision_conflict" }); expect(stops).toBe(0);
  await expect(service.cancel(owner, request, async () => {})).rejects.toMatchObject({ code: "request_conflict" });
  await expect(service.cancel(owner, stale, async () => {})).rejects.toMatchObject({ code: "revision_conflict" });
});


it("resumes content-free run notifications and wakes on confirmed executor exit", async () => {
  const { run } = await begin();
  const first = await service.notifications(owner, { run, waitSeconds: 0 }); expect(first.rescanRequired).toBe(true);
  const waiting = service.notifications(owner, { run, cursor: first.cursor, waitSeconds: 20 });
  await service.cancel(owner, { run, requestId: randomUUID(), expectedRevision: first.run.revision }, async () => {});
  const changed = await waiting; expect(changed.run.revision).not.toBe(first.run.revision);
  const current = await service.getRun(owner, run); expect(current.stopConfirmed).toBe(true);
  expect(JSON.stringify(changed)).not.toContain("private prompt");
  const other = await service.notifications({ ...owner, principalId: "other-client" }, { run, cursor: first.cursor, waitSeconds: 0 });
  expect(other.rescanRequired).toBe(true);
});

async function openingFixture(legacy = false) {
  const credential = "hosty_provider.2.fixture.signature";
  const fixture = await publicProviderFixture(false, undefined, credential);
  const profiles = new ProfileStore(fixture.root, async () => ({ name: "External launch", description: "Fixture profile",
    instructions: "Saved instructions", connectionId: legacy ? "legacy-account" : fixture.connectionId, model: null, reasoningEffort: null, skillIds: [] }),
    async () => [], async ids => {
      if (!ids.includes("legacy-account")) return new Map();
      expect(await currentAgentAuthority()).toBe(credential);
      return new Map([["legacy-account", fixture.connectionId]]);
    });
  const { manager, store } = fixture.makeManager({ profiles });
  const execution = new AgentSessionService(manager, provider);
  const id = randomUUID();
  const actor: MediatedProviderInvocation = { version: 2, kind: "agent-sessions", key: provider.key, operation: "sessions.start",
    userId: fixture.owner, hostRole: "host.admin", principalId: "external-client", callerAppId: null, callerInstallation: null, resourceIds: [id] };
  const { profiles: [profile] } = await execution.profiles(actor, provider, credential);
  const input = { provider, profileId: profile!.id, profileRevision: profile!.revision, prompt: "Opening prompt", requestId: randomUUID() };
  return { fixture, manager, store, profiles, execution, id, actor, input, credential, profile };
}

it("holds the originally listed profile and Normal policy between creation and opening admission", async () => {
  const { fixture, manager, store, execution, id, actor, input, credential, profile } = await openingFixture(true);
  const history = new HistoryService(store, provider);
  try {
    expect(profile).toEqual({ id: expect.any(String), revision: 2, name: "External launch", description: "Fixture profile" });
    let validated = 0;
    const receipt = await execution.start(actor, input, credential, async () => {
      if (++validated === 2) {
        await expect(manager.setProfile(id, { profileId: null, expectedRevision: 0 })).rejects.toMatchObject({ code: "opening_message_pending" });
        await expect(manager.setModel(id, { selection: { model: null }, expectedRevision: 0 })).rejects.toMatchObject({ code: "opening_message_pending" });
        await expect(manager.setAutonomy(id, "autonomous", actor.userId)).rejects.toMatchObject({ code: "opening_message_pending" });
      }
      return actor;
    });
    expect(fixture.sessions.get(id)?.configuration?.approvalMode).toBe("normal");
    expect(fixture.sessions.get(id)?.configuration?.instructions?.some(block => block.text.includes("Saved instructions"))).toBe(true);
    expect(await execution.start(actor, input, credential, async () => actor)).toEqual(receipt);
    await expect(execution.start(actor, { ...input, prompt: "Different prompt" }, credential, async () => actor))
      .rejects.toMatchObject({ code: "creation_conflict" });
    expect(fixture.starts).toHaveLength(1);
    expect(fixture.starts[0]?.input.input).toMatchObject({ text: "Opening prompt" });
    expect(await store.readRecord(id)).toMatchObject({ createdBy: fixture.owner, autonomy: "normal" });
    fixture.complete(id, "Actual provider reply");
    await vi.waitFor(async () => {
      expect(await execution.getRun(actor, receipt.run)).toMatchObject({ state: "succeeded", stopConfirmed: true });
      const entries = (await history.read(actor, { conversation: receipt.conversation, kinds: ["message"] })).entries;
      expect(entries.filter(entry => entry.data.kind === "message" && entry.data.role === "user")).toHaveLength(1);
      expect(entries).toContainEqual(expect.objectContaining({ run: receipt.run,
        data: expect.objectContaining({ role: "assistant", state: "complete", parts: [expect.objectContaining({ text: "Actual provider reply" })] }) }));
    });
    expect((await manager.setAutonomy(id, "autonomous", actor.userId)).autonomy).toBe("autonomous");
    const stranger = { ...actor, userId: "other-owner" };
    await expect(execution.getRun(stranger, receipt.run)).rejects.toMatchObject({ code: "not_found" });
    await expect(history.read(stranger, { conversation: receipt.conversation })).rejects.toMatchObject({ code: "not_found" });
  } finally {
    history.close();
    await fixture.close();
  }
});

const openingRefusals = new Map([
  ["expired credential", { code: "token_invalid", status: 401 }],
  ["permission denied", { code: "permission_denied", status: 403 }],
  ["scope required", { code: "scope_required", status: 403 }],
]);

it.each([...openingRefusals.keys(), "expired before admission", "crash before dispatch", "crash before receipt", "crash after rejection", "expired before posting"])(
  "leaves a usable owner chat after a definitely unsubmitted opening (%s)", async failure => {
    const { fixture, manager, store, profiles, execution, id, actor, input, credential } = await openingFixture();
    try {
      const refusal = openingRefusals.get(failure);
      if (refusal) {
        fixture.behavior.rejectOpeningAuthorization = refusal;
        await expect(execution.start(actor, input, credential, async () => actor))
          .rejects.toMatchObject({ code: "external_launch_authorization_rejected" });
      } else {
        let validated = 0;
        await expect(execution.start(actor, input, credential, async () => {
          if (++validated === 2) throw failure === "expired before admission"
            ? new ProviderError("token_invalid", "Expired before posting", 401)
            : new ProviderError("provider_unavailable", "Lost the launch before posting", 503);
          return actor;
        })).rejects.toMatchObject({ status: failure === "expired before admission" ? 401 : 503 });
        const record = (await store.readRecord(id))!;
        if (failure === "expired before posting") {
          record.createdAt = new Date(Date.now() - 121_000).toISOString();
        } else if (failure !== "expired before admission") {
          record.sourceAdmission = { runId: randomUUID(), clientRequestId: id, state: "preparing",
            draft: { text: input.prompt, attachments: [] } };
          record.status = "running";
          if (failure === "crash before dispatch" || failure === "crash after rejection") {
            const fingerprint = createHash("sha256").update(JSON.stringify({ actorUserId: actor.userId, text: input.prompt,
              attachments: [], appContextRevision: 0, withoutAppDetails: false, selectionRevision: 0 })).digest("hex");
            const receipt = { clientRequestId: id, actorUserId: actor.userId, fingerprint };
            await store.saveMessageReceipt(id, failure === "crash after rejection"
              ? { ...receipt, state: "rejected", error: { code: "draft_not_accepted", message: "Never submitted" } }
              : { ...receipt, state: "unknown" });
          }
        }
        await store.saveRecord(record);
      }
      const ownerManager = refusal ? manager : fixture.makeManager({ profiles }).manager;
      await ownerManager.recoverProviderRuns();
      const reopened = new AgentSessionService(ownerManager, provider);
      await expect(reopened.start(actor, input, credential, async () => actor)).rejects.toMatchObject({ status: 409 });
      expect(fixture.starts).toHaveLength(0);
      expect((await ownerManager.setAutonomy(id, "autonomous", actor.userId)).autonomy).toBe("autonomous");
      await ownerManager.postMessage(id, "Owner follow-up", "user:operator", [], { clientRequestId: randomUUID(), actorUserId: actor.userId });
      expect(fixture.starts).toHaveLength(1);
      expect(fixture.starts[0]?.input.input).toMatchObject({ text: "Owner follow-up" });
      expect((await store.readProviderExecution(id))?.runId).not.toBe(id);
      await expect(reopened.start(actor, input, credential, async () => actor)).rejects.toMatchObject({ status: 409 });
      expect(fixture.starts).toHaveLength(1);
    } finally { await fixture.close(); }
  },
);

it.each(["lost provider response", "lost Core response", "Core server error"])(
  "preserves an opening with uncertain dispatch (%s)", async failure => {
    const { fixture, manager, execution, id, actor, input, credential } = await openingFixture();
    try {
      if (failure === "lost provider response") fixture.behavior.loseNextStartResponse = true;
      if (failure === "lost Core response") fixture.behavior.loseStartAuthorizationResponse = true;
      if (failure === "Core server error") fixture.behavior.rejectOpeningAuthorization = { code: "permission_denied", status: 503 };
      await expect(execution.start(actor, input, credential, async () => actor)).rejects.toThrow();
      await expect(manager.setAutonomy(id, "autonomous", actor.userId)).rejects.toMatchObject({ code: "opening_message_pending" });
      await expect(execution.start(actor, input, credential, async () => actor)).rejects.toMatchObject({ code: "message_outcome_unknown" });
      expect(fixture.starts).toHaveLength(failure === "lost provider response" ? 1 : 0);
    } finally { await fixture.close(); }
  },
);

it("uses refreshed owner authority to deliver an answer on a live Normal opening", async () => {
  const { fixture, manager, execution, id, actor, input, credential } = await openingFixture();
  const ownerCredential = "user:operator";
  const authorized = new Map<string, string | null>();
  try {
    fixture.behavior.beforeAuthorize = async (operation, supplied) => {
      authorized.set(operation, supplied);
      if (operation === "sessions.read") await manager.refreshSessionCredentials(id, actor.userId, ownerCredential);
      if (operation === "runs.start") return supplied === credential;
      if (operation === "runs.read" || operation === "runs.events" || operation === "runs.respond")
        return supplied === ownerCredential;
      return true;
    };
    await execution.start(actor, input, credential, async () => actor);
    expect(fixture.sessions.get(id)?.configuration?.approvalMode).toBe("normal");
    expect(authorized.get("runs.start")).toBe(credential);

    fixture.update(id, { state: "waiting_for_input", phase: "waiting", pending: [{
      id: "opening-question", kind: "question", revision: "1", delivery: "continue_run",
      questions: [{ id: "answer", text: "Continue?", allowText: true }],
    }] });
    await expect(manager.resolveQuestion(id, providerDecisionCardId(id, "opening-question"), { answer: "Yes" })).resolves.toBe(true);
    expect(authorized.get("runs.read")).toBe(ownerCredential);
    expect(authorized.get("runs.respond")).toBe(ownerCredential);
    expect(fixture.controls).toContainEqual(expect.objectContaining({ runId: id, path: expect.stringMatching(/\/responses$/),
      input: expect.objectContaining({ decisionId: "opening-question", response: { kind: "question", answers: { answer: "Yes" } } }) }));
    expect(fixture.starts).toHaveLength(1);
  } finally { await fixture.close(); }
});
