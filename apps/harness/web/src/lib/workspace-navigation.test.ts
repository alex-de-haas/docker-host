import { expect, it } from "vitest";
import { groupWorkspaceActivity, navigationItems, workspaceActivityRows, workspaceCounts, workspaceOriginSessionId, workspaceSessionIds } from "./workspace-navigation";
import type { DevelopmentWorkspace, WorkspaceParticipation } from "./development-api";
import type { AssistantSession } from "./assistant-api";
const now = Date.parse("2026-10-25T20:00:00Z");
const participant = (id: string, status: string, canOpen = false): WorkspaceParticipation["sessions"][number] => ({
  appId: "assistant", userId: canOpen ? "me" : "other", sessionId: id, title: id, attached: true, canOpen,
  viewerPath: canOpen ? `/development?session=${id}` : null, status, activityAt: new Date(now).toISOString(), changedAt: new Date(now - 60_000).toISOString(),
});
const workspace = (bindings: WorkspaceParticipation["sessions"]): DevelopmentWorkspace => ({
  id: "shared", name: "Shared source", state: "active", owner: { kind: "assistant", reference: "owner", label: "Owner" },
  workflow: { state: "in-progress", revision: 1 }, worktrees: [], participation: {
    id: "shared", revision: 1, role: "contributor", viewerUserId: "me", members: [], sessions: bindings, eligibleUsers: [],
  },
});
it("identifies the allocating chat, including a legacy Harness owner without participation", () => {
  const creator = participant("creator", "idle", true);
  const other = participant("attached-later", "idle", true);
  const space = { ...workspace([other, creator]), owner: { kind: "assistant", appId: creator.appId, reference: creator.sessionId, label: "Owner" } };
  expect(workspaceOriginSessionId(space)).toBe("creator");
  expect(workspaceOriginSessionId({ ...space, participation: workspace([other]).participation })).toBeUndefined();
  const legacy = { ...space, owner: { ...space.owner, appId: "hosty.harness" }, participation: null };
  expect(workspaceOriginSessionId(legacy)).toBe("creator");
  expect(workspaceOriginSessionId({ ...legacy, owner: { ...legacy.owner, kind: "external" } })).toBeUndefined();
  expect(workspaceOriginSessionId({ ...legacy, owner: { ...legacy.owner, appId: "other-app" } })).toBeUndefined();
  for (const state of ["deleting", "deleted"])
    expect(workspaceOriginSessionId({ ...space, workflow: { ...space.workflow, state } })).toBeUndefined();
});

it("resolves only the unique accessible chat of the allocating native execution", () => {
  const chat = { ...participant("origin", "idle", true), activityGroup: "origin-group" };
  const native = { ...chat, appId: "provider", sessionId: "native", kind: "execution", canOpen: false };
  const other = { ...chat, sessionId: "attached-later", activityGroup: "other-group" };
  const otherExecution = { ...native, sessionId: "later-execution", activityGroup: other.activityGroup };
  const origin = (sessions: WorkspaceParticipation["sessions"]) => workspaceOriginSessionId({
    ...workspace(sessions), owner: { kind: "assistant", appId: native.appId, reference: native.sessionId, label: "Provider" },
  });
  expect(origin([other, otherExecution, native, chat])).toBe(chat.sessionId);
  expect(origin([other, otherExecution])).toBeUndefined();
  expect(origin([chat, { ...native, appId: "another-provider" }])).toBeUndefined();
  expect(origin([chat, { ...native, activityGroup: null }])).toBeUndefined();
  expect(origin([chat, { ...native, userId: "someone-else" }])).toBeUndefined();
  expect(origin([native, { ...chat, attached: false }])).toBeUndefined();
  expect(origin([native, { ...chat, canOpen: false }])).toBeUndefined();
  expect(origin([native, chat, { ...chat, sessionId: "ambiguous" }])).toBeUndefined();
});

it("counts the originating chat and its execution once and keeps separately confirmed executions", () => {
  const chat = { ...participant("origin", "running", true), activityGroup: "origin-group" };
  const native = { ...participant("native", "running"), kind: "execution", activityGroup: "origin-group" };
  expect(workspaceCounts(workspace([chat, native]), [], now).working).toBe(1);
  expect(workspaceCounts(workspace([chat, native, { ...native, sessionId: "another-execution" }]), [], now).working).toBe(2);
});

it("retains standalone activity for missing, detached, ambiguous and mismatched chat origins", () => {
  const chat = { ...participant("origin", "idle", true), activityGroup: "origin" };
  const execution = { ...chat, canOpen: false, kind: "execution", sessionId: "native" };
  const fragments = [execution, { ...execution, sessionId: "without-origin", activityGroup: null },
    { ...execution, sessionId: "detached-origin", activityGroup: "detached" },
    { ...execution, sessionId: "ambiguous-origin", activityGroup: "ambiguous" },
    { ...execution, sessionId: "different-owner", userId: "other" },
    chat, { ...chat, sessionId: "detached", attached: false, activityGroup: "detached" },
    { ...chat, sessionId: "a1", activityGroup: "ambiguous" }, { ...chat, sessionId: "a2", activityGroup: "ambiguous" }];
  const groups = groupWorkspaceActivity(workspaceActivityRows(workspace(fragments), [], now));
  expect(groups.chats[0]?.executions.map(row => row.binding.sessionId)).toEqual(["native"]);
  expect(groups.standalone.map(row => row.binding.sessionId)).toEqual(["without-origin", "detached-origin", "ambiguous-origin", "different-owner"]);
});

it("counts each current participant once across simultaneous work, attention, and failure without exposing private tabs", () => {
  const space = workspace([participant("my", "running", true), participant("foreign-work", "running"), participant("approval", "awaiting_approval"), participant("question", "awaiting_question"), participant("error", "failed"), participant("idle", "idle")]);
  expect(workspaceCounts(space, [], now)).toEqual({ working: 2, waiting: 2, failed: 1, unknown: 0 });
  expect(workspaceSessionIds(space)).toEqual(["my"]);
  const items = navigationItems([space], [], now);
  expect(items).toHaveLength(1); expect(items[0].search).toContain("foreign-work"); expect(items[0].matches).toEqual([]);
});
it("expires active observations while retaining terminal failures and never infers external activity from leases", () => {
  const space = workspace([participant("work", "running"), participant("failed", "failed"), participant("waiting", "awaiting_question"), participant("stopping", "stopping")]);
  expect(workspaceCounts(space, [], now + 50_000)).toEqual({ working: 0, waiting: 0, failed: 1, unknown: 3,
    lastSeen: ["running", "awaiting_question", "stopping"].map(status => ({ status, observedAt: new Date(now).toISOString() })) });
  expect(workspaceCounts({ ...space, participation: undefined, owner: { kind: "external", label: "Codex", reference: "task" } }, [], now)).toEqual({ working: 0, waiting: 0, failed: 0, unknown: 0 });
});
it("uses newer authorized own-session changes without aliasing a foreign session with the same id", () => {
  const space = workspace([participant("same", "failed", true), participant("same", "awaiting_question")]);
  const mine = { id: "same", status: "running", createdAt: new Date(now).toISOString(), updatedAt: new Date(now + 1000).toISOString() } as AssistantSession;
  expect(workspaceCounts(space, [mine], now)).toEqual({ working: 1, waiting: 1, failed: 0, unknown: 0 });
  expect(workspaceCounts(space, [{ ...mine, status: "idle" }], now)).toEqual({ working: 0, waiting: 1, failed: 0, unknown: 0 });
});
it("clears only failed activity after completion, including native executions and pinned chats", () => {
  const mine = { id: "mine", title: "My chat", status: "failed", createdAt: "" };
  const space = workspace([
    { ...participant("mine", "idle", true), activityGroup: "group" },
    { ...participant("native", "failed"), kind: "execution", activityGroup: "group" },
    participant("other", "failed"), participant("busy", "running"), participant("waiting", "awaiting_question"),
    participant("unconfirmed", "unknown"),
  ]);
  const sessions = [mine, { ...mine, id: "solo" }];
  const pins = new Set(["session:mine"]);
  const failures = () => Object.fromEntries(navigationItems([space], sessions, now, undefined, pins).map(row => [row.key, row.counts.failed]));
  const active = { "workspace:shared": 2, "session:mine": 1, "session:solo": 1 };
  expect(failures()).toEqual(active);
  space.workflow = { state: "deferred", revision: 2 };
  expect(failures()).toEqual(active);
  space.workflow = { state: "completed", revision: 3 };
  expect(failures()).toEqual({ "workspace:shared": 0, "session:mine": 0, "session:solo": 1 });
  expect(workspaceCounts(space, sessions, now)).toEqual({ working: 1, waiting: 1, failed: 0, unknown: 1 });
  expect(workspaceActivityRows(space, sessions, now).map(row => row.status))
    .toEqual(["idle", "idle", "idle", "running", "awaiting_question", "unknown"]);
  space.workflow = { state: "in-progress", revision: 4 };
  expect(failures()).toEqual(active);
});
it("ranks a workspace by the newest prompt in its attached chats", () => {
  const space = workspace([participant("first", "idle", true), participant("second", "idle", true), participant("foreign", "running")]);
  const first: AssistantSession = { id: "first", title: "First chat", status: "idle", createdAt: new Date(now - 90_000).toISOString(), lastUserPromptAt: new Date(now - 60_000).toISOString() };
  const second = { ...first, id: "second", lastUserPromptAt: new Date(now - 90_000).toISOString() };
  const solo = { ...first, id: "solo", lastUserPromptAt: new Date(now - 30_000).toISOString() };
  const rows = () => navigationItems([space], [first, second, solo], now).map(i => i.key);
  expect(rows()).toEqual(["session:solo", "workspace:shared"]);
  space.updatedAt = first.updatedAt = new Date(now).toISOString();
  space.participation!.sessions[2].activityAt = space.participation!.sessions[2].changedAt = new Date(now).toISOString();
  expect(rows()).toEqual(["session:solo", "workspace:shared"]);
  second.lastUserPromptAt = new Date(now).toISOString();
  expect(rows()).toEqual(["workspace:shared", "session:solo"]);
  space.participation!.sessions[1].attached = false;
  expect(rows()).toEqual(["session:second", "session:solo", "workspace:shared"]);
});

it("retains accessible chats when their workspace is missing or deleted despite session-side source history", () => {
  const space = workspace([participant("mine", "idle", true)]);
  const mine = { id: "mine", title: "Retained chat", status: "idle", createdAt: new Date(now).toISOString(),
    workspaceAssociation: { id: space.id, revision: 1 }, developmentWorkspaces: [{ state: "active", workspaceId: space.id }] } as AssistantSession;
  expect(navigationItems([space], [mine], now).map(i => i.key)).toEqual(["workspace:shared"]);
  expect(navigationItems([], [mine], now).map(i => i.key)).toEqual(["session:mine"]);
  expect(navigationItems([{ ...space, workflow: { state: "deleted", revision: 2 } }], [mine], now).map(i => i.key)).toEqual(["session:mine"]);
});

it("does not hide an own chat behind a private participant with the same session id", () => {
  const space = workspace([participant("same", "running")]);
  const mine = { id: "same", title: "My independent chat", status: "idle", createdAt: new Date(now).toISOString() } as AssistantSession;
  const items = navigationItems([space], [mine], now);
  expect(items.map(i => i.key)).toEqual(["session:same", "workspace:shared"]);
  expect(items.find(i => i.workspace)?.matches).toEqual([]);
  expect(items.find(i => i.workspace)?.counts.working).toBe(1);
});

it("shows only current visible pins, and moves an attached pin back to a standalone row on detachment", () => {
  const space = workspace([participant("mine", "idle", true), participant("private", "idle")]);
  const mine = { id: "mine", title: "My chat", status: "idle", createdAt: new Date(now).toISOString() };
  const pins = new Set(["session:mine", "session:private", "session:removed", "workspace:shared"]);
  const rows = navigationItems([space], [mine], now, undefined, pins);
  expect(rows.map(item => item.key)).toEqual(["session:mine", "workspace:shared"]);
  expect(rows[0].parentWorkspace).toBe(space);
  expect(navigationItems([space], [mine], now, new Set(["mine"]), pins).map(item => item.key)).toEqual(["workspace:shared"]);
  const detached = navigationItems([workspace([])], [mine], now, undefined, pins);
  expect(detached.map(item => item.key)).toEqual(["session:mine", "workspace:shared"]);
  expect(detached[0].parentWorkspace).toBeUndefined();
});

it("uses legacy ownership only when participation is absent and keeps empty external workspaces", () => {
  const mine = { id: "mine", title: "My chat", status: "idle", createdAt: new Date(now).toISOString(), lastUserPromptAt: new Date(now).toISOString() };
  const legacy = { ...workspace([]), participation: undefined, owner: { kind: "assistant", appId: "hosty.harness", reference: mine.id, label: "Legacy" } };
  const external = { ...legacy, id: "external", owner: { kind: "external", reference: "task", label: "External" } };
  expect(navigationItems([legacy, external], [mine], now).map(i => i.key)).toEqual(["workspace:shared", "workspace:external"]);
  const detached = { ...legacy, participation: workspace([]).participation };
  expect(navigationItems([detached], [mine], now).map(i => i.key)).toEqual(["session:mine", "workspace:shared"]);
});

it("sorts the mixed list by prompt dates with stable identities for tied and unknown dates", () => {
  const older = { ...workspace([]), id: "older", updatedAt: new Date(now - 2000).toISOString() };
  const newer = { ...older, id: "newer", updatedAt: new Date(now).toISOString() };
  const unknown = { ...older, id: "unknown", updatedAt: "invalid", participation: undefined };
  const session = { id: "middle", status: "idle", title: "Middle", createdAt: new Date(now - 1000).toISOString(), lastUserPromptAt: new Date(now - 1000).toISOString() };
  const sessions = [session, { ...session, id: "z", lastUserPromptAt: "invalid" }, { ...session, id: "a", lastUserPromptAt: null }];
  const workspaces = [older, unknown, newer];
  expect(navigationItems(workspaces, sessions, now).map(i => i.key)).toEqual(["session:middle", "session:a", "session:z", "workspace:newer", "workspace:older", "workspace:unknown"]);
  expect(workspaces.map(w => w.id)).toEqual(["older", "unknown", "newer"]);
  expect(sessions.map(s => s.id)).toEqual(["middle", "z", "a"]);
});

it("navigates and counts hosted chats in external workspaces without exposing foreign tabs", () => {
  const space = { ...workspace([participant("mine", "idle", true), participant("private", "running")]),
    owner: { kind: "external" as const, label: "Codex", reference: "external-task" } };
  const mine = { id: "mine", title: "Review external changes", status: "idle", createdAt: new Date(now).toISOString() } as AssistantSession;
  expect(workspaceSessionIds(space)).toEqual(["mine"]);
  const item = navigationItems([space], [mine], now)[0];
  expect(item.matches).toEqual([mine]); expect(item.search).toContain("review external changes");
  expect(item.counts).toEqual({ working: 1, waiting: 0, failed: 0, unknown: 0 });
});

it("counts three quiet attempts from the same owner despite stale Core participation and an archive outage", () => {
  const bindings = ["one", "two", "three"].flatMap(id => [
    { ...participant(id, "idle", true), activityGroup: id },
    { ...participant("native-" + id, "idle"), kind: "execution" as const, activityGroup: id },
  ]);
  const sessions = ["one", "two", "three"].map(id => ({ id, title: id, createdBy: "me", createdAt: new Date(now).toISOString(), status: "running",
    providerHistoryContact: { runId: id, reason: "unavailable" as const, observedAt: new Date(now).toISOString() } }));
  const space = workspace(bindings);
  expect(workspaceCounts(space, sessions, now + 120000).working).toBe(3);
  expect(workspaceCounts(space, sessions.map((row, i) => i ? row : { ...row, providerStatusContact: row.providerHistoryContact }), now + 120000).working).toBe(2);
});
