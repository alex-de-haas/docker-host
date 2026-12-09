// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWorkspaceSessionActions } from "@/lib/use-workspace-session-actions";
import { WorkspaceSessions } from "./workspace-sessions";
import { useTaskExecutionSummary, type TaskExecutionSummary } from "@/lib/task-execution-api";
vi.mock("@/lib/task-execution-api", () => ({ useTaskExecutionSummary: vi.fn() }));
import { AssistantApiError, createWorkspaceSession, getSession, workspaceAction, type AssistantSession } from "@/lib/assistant-api";
import { type DevelopmentWorkspace } from "@/lib/development-api";
vi.mock("@/lib/development-api", async original => ({ ...await original<object>(), developmentRequest: vi.fn() }));
vi.mock("@/lib/assistant-api", async original => ({ ...await original<object>(), createWorkspaceSession: vi.fn(), getSession: vi.fn(), workspaceAction: vi.fn() }));
let root: Root, container: HTMLDivElement;
const workspace = (): DevelopmentWorkspace => ({ id: "workspace", state: "active", owner: { kind: "assistant", label: "Assistant", reference: "first" }, workflow: { state: "in-progress", revision: 0 }, worktrees: [], participation: {
  id: "workspace", revision: 4, role: "contributor", viewerUserId: "member", eligibleUsers: [],
  members: [{ userId: "owner", name: "Owner", role: "owner", worktreeIds: [], revoked: false }, { userId: "member", name: "Member", role: "contributor", worktreeIds: [], revoked: false }],
  sessions: [{ appId: "assistant", userId: "owner", sessionId: "first", title: "Private owner chat", attached: true, canOpen: false, viewerPath: null, status: "running", activityAt: new Date().toISOString() },
    { appId: "assistant", userId: "member", sessionId: "second", title: "My chat", attached: true, canOpen: true, viewerPath: "/assistant?session=second", status: "idle", activityAt: null }],
} });
function SessionList({ space, select, refresh = () => {}, sessions = [], others = [], onPick, loading = false, error = "", reload = () => {}, selectionRevision }: {
  space: DevelopmentWorkspace; select: (s: AssistantSession) => void; refresh?: () => void; sessions?: AssistantSession[];
  others?: DevelopmentWorkspace[]; onPick?: (sessionId: string) => void; loading?: boolean; error?: string; reload?: () => void; selectionRevision?: () => number;
}) {
  const actions = useWorkspaceSessionActions(space, refresh, select, selectionRevision);
  return <WorkspaceSessions workspace={space} refresh={refresh} actions={actions} onSelect={select} chats={sessions} onPick={onPick}
    attachmentDirectory={{ workspaces: [space, ...others], refresh: reload, loading, error }} />;
}
const button = (text: string) => [...(document.querySelector('[role="dialog"]') ?? document).querySelectorAll("button")].find(b => b.textContent === text || b.getAttribute("aria-label") === text)!;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); sessionStorage.clear();
  vi.mocked(useTaskExecutionSummary).mockReturnValue({ summary: null, error: "" });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.mocked(getSession).mockReset().mockImplementation(async id => ({ id } as AssistantSession));
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
it("shows activity but cannot open another participant's conversation or manage sharing", async () => {
  const select = vi.fn();
  await act(async () => root.render(<WorkspaceSessions workspace={workspace()} sessionId="second" refresh={() => {}} onSelect={select} />));
  expect(container.textContent).toContain("Owner · running");
  expect(container.textContent).toContain("Private chat"); expect(button("Private owner chat")).toBeUndefined(); expect(button("Manage sharing")).toBeUndefined();
  expect(button("My chat")).toBeUndefined(); expect(select).not.toHaveBeenCalled();
});
it("shows lost contact for the originating chat and its single execution while private work stays independent", async () => {
  const space = workspace();
  const rows = space.participation!.sessions;
  rows[1] = { ...rows[1]!, status: "running", activityAt: rows[0]!.activityAt, activityGroup: "my-run" };
  rows.push({ ...rows[1]!, kind: "execution", canOpen: false, sessionId: "native", title: "Native execution" });
  const mine: AssistantSession = { id: "second", title: "My chat", status: "running", createdAt: rows[1]!.activityAt!, providerStatusContact: { runId: "native", reason: "unavailable", observedAt: rows[1]!.activityAt! } };
  await act(async () => root.render(<WorkspaceSessions workspace={space} chats={[mine]} refresh={() => {}} />));
  const [other, own] = container.querySelectorAll('ul[aria-label="Chats"] > li');
  expect(other?.textContent).toContain("Owner · running");
  expect(own?.textContent).toContain("Last seen running · ");
  expect(container.textContent).not.toContain("Native execution");
  await act(async () => button("Activity for My chat").click());
  expect(own?.querySelector('ul[aria-label="Agent executions"]')?.textContent).toContain("Last seen running · ");
});

it("preserves native activity with no origin as a separate non-selectable entry", async () => {
  const selected = vi.fn(), space = workspace();
  space.participation!.sessions[0] = { ...space.participation!.sessions[0]!, kind: "execution", title: "Native agent execution" };
  await act(async () => root.render(<WorkspaceSessions workspace={space} refresh={() => {}} onPick={selected} />));
  expect(container.textContent).toContain("Agent activity");
  expect(container.querySelector('ul[aria-label="Agent executions"]')?.textContent).toContain("Native agent execution");
  expect(container.textContent).not.toContain("Private chat");
  expect(container.querySelector('button[aria-label="Open session Native agent execution"]')).toBeNull();
  const chat = space.participation!.sessions.find(s => s.canOpen)!;
  await act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="Open session ${chat.title}"]`)!.click());
  expect(selected).toHaveBeenCalledWith(chat.sessionId);
});

it("reveals multiple executions, attributed native threads and links to accessible child chats", async () => {
  const pick = vi.fn(), space = workspace(), bindings = space.participation!.sessions;
  const originating = { ...bindings[1]!, activityGroup: "origin" };
  bindings[1] = originating;
  const run = { ...originating, canOpen: false, kind: "execution", title: "Native execution" };
  bindings.unshift({ ...run, appId: "provider", sessionId: "run1" }, { ...run, appId: "provider", sessionId: "run2" });
  bindings.push({ ...originating, sessionId: "child", title: "Test child", activityGroup: "other" });
  const chat = { id: "second", title: "My chat", status: "running", createdAt: "" };
  const chats = [chat, { ...chat, id: "child", title: "Test child", parentSessionId: chat.id }, { ...chat, id: "unattached", title: "Unrelated child", parentSessionId: chat.id }];
  const threads = [{ key: "t", label: "Read repo", parent: "Main agent", status: "Unknown · Last known: running" }];
  await act(async () => root.render(<WorkspaceSessions workspace={space} sessionId={chat.id} chats={chats} nativeThreads={threads} onPick={pick} refresh={() => {}} />));
  expect(container.textContent).not.toContain("Read repo");
  await act(async () => button("Activity for My chat").click());
  expect(container.querySelectorAll('ul[aria-label="Chats"] > li')).toHaveLength(3);
  expect(container.querySelectorAll('ul[aria-label="Agent executions"] > li')).toHaveLength(2);
  expect(container.querySelector('ul[aria-label="Native subagents"]')?.textContent).toContain("Read repoMain agent · Unknown · Last known: running");
  const child = container.querySelector<HTMLAnchorElement>('ul[aria-label="Child chats"] a')!;
  expect(child.textContent).toBe("Test child");
  await act(async () => child.click());
  expect(pick).toHaveBeenCalledWith("child");
  expect(container.textContent).not.toContain("Unrelated child");
  const parent = container.querySelector<HTMLAnchorElement>('a[href="?session=second"]')!;
  await act(async () => parent.click());
  expect(pick).toHaveBeenCalledWith(chat.id);
  expect(button("Activity for Private owner chat")).toBeUndefined();
});

it("persists uncertain new-session requests and retries the exact ID after remount", async () => {
  const select = vi.fn(); vi.mocked(createWorkspaceSession).mockRejectedValueOnce(new Error("response lost"));
  await act(async () => root.render(<SessionList space={workspace()} select={select} />));
  await act(async () => button("New session in workspace").click());
  const request = vi.mocked(createWorkspaceSession).mock.calls[0][0];
  expect(request).toMatchObject({ workspaceId: "workspace", expectedRevision: 4 }); expect(select).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  await act(async () => root.render(<SessionList space={workspace()} select={select} />));
  vi.mocked(createWorkspaceSession).mockResolvedValueOnce({ id: "created" } as AssistantSession);
  await act(async () => button("Retry same request").click());
  expect(vi.mocked(createWorkspaceSession).mock.calls[1][0]).toEqual(request); expect(sessionStorage.length).toBe(0);
  expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: "created" }));
});
it("ignores a creation response after the user selected another workspace", async () => {
  let resolve!: (s: AssistantSession) => void;
  vi.mocked(createWorkspaceSession).mockReturnValue(new Promise(r => { resolve = r; }));
  const select = vi.fn(); const refresh = vi.fn();
  await act(async () => root.render(<SessionList space={workspace()} refresh={refresh} select={select} />));
  await act(async () => button("New session in workspace").click());
  const other = { ...workspace(), id: "different" };
  await act(async () => root.render(<SessionList space={other} refresh={refresh} select={select} />));
  await act(async () => resolve({ id: "created" } as AssistantSession));
  expect(select).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled(); expect(button("New session in workspace").disabled).toBe(false);
});
it("refreshes stale membership instead of keeping an impossible detach retry", async () => {
  vi.mocked(workspaceAction).mockRejectedValueOnce(new AssistantApiError("workspace_revision_conflict", "Membership changed", 409));
  const refresh = vi.fn();
  await act(async () => root.render(<WorkspaceSessions workspace={workspace()} sessionId="second" refresh={refresh} />));
  await openSessionMenu("My chat");
  await act(async () => document.querySelector<HTMLElement>('[role="menuitem"]')!.click());
  expect(refresh).toHaveBeenCalledOnce(); expect(button("Retry same request")).toBeUndefined(); expect(sessionStorage.length).toBe(0);
});

it("acknowledges workspace creation after another chat was selected without navigating away", async () => {
  let complete!: (record: AssistantSession) => void;
  vi.mocked(createWorkspaceSession).mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
  let selection = 0;
  const select = vi.fn(), refresh = vi.fn();
  await act(async () => root.render(<SessionList space={workspace()} select={select} refresh={refresh} selectionRevision={() => selection} />));
  await act(async () => button("New session in workspace").click());
  selection++;
  await act(async () => complete({ id: "created" } as AssistantSession));
  expect(select).not.toHaveBeenCalled();
  expect(refresh).toHaveBeenCalledOnce();
  expect(sessionStorage.length).toBe(0);
});

function Controls({ refresh, select }: { refresh: () => void; select?: (record: AssistantSession) => void }) {
  const space = workspace(); space.participation!.role = "owner";
  const actions = useWorkspaceSessionActions(space, refresh, select);
  return <>
    <button disabled={actions.busy || actions.retry} onClick={() => void actions.command("attach", {}, "bound")}>Attach candidate</button>
    <WorkspaceSessions workspace={space} sessionId="second" refresh={refresh} actions={actions} />
  </>;
}
it.each([
  new AssistantApiError("workspace_session_bound", "Already attached elsewhere", 409),
  new AssistantApiError("workspace_forbidden", "Access refused", 403),
])("clears a confirmed attach refusal and unlocks unrelated actions after reload", async failure => {
  const refresh = vi.fn(); vi.mocked(workspaceAction).mockRejectedValueOnce(failure);
  await act(async () => root.render(<Controls refresh={refresh} />));
  await act(async () => button("Attach candidate").click());
  expect(container.textContent).toContain(failure.message);
  expect(sessionStorage.length).toBe(0); expect(refresh).toHaveBeenCalledOnce();
  expect(button("Retry same request")).toBeUndefined();
  for (const name of ["Attach session", "Session actions for My chat", "New session in workspace"])
    expect(button(name).disabled).toBe(false);
  await act(async () => root.render(null));
  await act(async () => root.render(<Controls refresh={refresh} />));
  expect(button("Retry same request")).toBeUndefined(); expect(button("New session in workspace").disabled).toBe(false);
});
it("offers session association without a second per-workspace sharing permission", async () => {
  await act(async () => root.render(<Controls refresh={() => {}} />));
  expect(button("Manage sharing")).toBeUndefined();
  expect(button("Attach session").disabled).toBe(false);
  expect(button("Attach session")).toBeDefined();
  expect(container.textContent).toContain("Private chat");
});

it.each([
  new Error("Response lost"), new AssistantApiError("unavailable", "Core unavailable", 503),
  new AssistantApiError("timeout", "Request timed out", 408), new AssistantApiError("rate_limit", "Retry later", 429),
])("retains uncertain actions through reload and a later authorization refusal", async failure => {
  vi.mocked(createWorkspaceSession).mockRejectedValueOnce(failure);
  await act(async () => root.render(<SessionList space={workspace()} select={() => {}} />));
  await act(async () => button("New session in workspace").click());
  const original = vi.mocked(createWorkspaceSession).mock.calls[0][0];
  expect(sessionStorage.length).toBe(1);
  await act(async () => root.render(null));
  await act(async () => root.render(<SessionList space={workspace()} select={() => {}} />));
  vi.mocked(createWorkspaceSession).mockRejectedValueOnce(new AssistantApiError("forbidden", "Access changed", 403));
  await act(async () => button("Retry same request").click());
  expect(vi.mocked(createWorkspaceSession).mock.calls[1][0]).toEqual(original);
  expect(sessionStorage.length).toBe(1); expect(button("New session in workspace").disabled).toBe(true);
});
it("unlocks actions when a successful attach cannot load the selected conversation", async () => {
  vi.mocked(workspaceAction).mockResolvedValueOnce({ workspace: { id: "workspace" } });
  vi.mocked(getSession).mockRejectedValueOnce(new AssistantApiError("unavailable", "Session unavailable", 503));
  const refresh = vi.fn(), select = vi.fn();
  await act(async () => root.render(<Controls refresh={refresh} select={select} />));
  await act(async () => button("Attach candidate").click());
  expect(container.textContent).toContain("Session unavailable"); expect(sessionStorage.length).toBe(0);
  expect(select).not.toHaveBeenCalled(); expect(refresh).toHaveBeenCalledOnce(); expect(button("New session in workspace").disabled).toBe(false);
});

it("selects own sessions from the sidebar and highlights the current chat", async () => {
  const space = workspace(); space.owner = { kind: "external", label: "Codex", reference: "external-task" };
  const pick = vi.fn(), select = vi.fn(), refresh = vi.fn();
  space.participation!.sessions.push({ ...space.participation!.sessions[1], sessionId: "third", title: "Another chat" });
  await act(async () => root.render(<WorkspaceSessions workspace={space} sessionId="second" refresh={refresh} onPick={pick} onSelect={select} />));
  expect(container.querySelector('[role="tablist"]')).toBeNull();
  expect(button("Open session My chat").getAttribute("aria-current")).toBe("page");
  expect(button("Open session Private owner chat")).toBeUndefined();
  await act(async () => button("Open session Another chat").click());
  expect(pick).toHaveBeenCalledWith("third");
  vi.mocked(createWorkspaceSession).mockResolvedValue({ id: "new", status: "idle" } as AssistantSession);
  await act(async () => button("New session in workspace").click());
  expect(createWorkspaceSession).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: space.id, expectedRevision: 4 }));
  expect(select).toHaveBeenLastCalledWith(expect.objectContaining({ id: "new" }));
  expect(refresh).toHaveBeenCalledOnce();
});

async function openAttach() {
  await act(async () => button("Attach session").click());
}

async function chooseSession(title: string) {
  await act(async () => document.querySelector('[role="combobox"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === title)!;
  await act(async () => option.click());
}
it("keeps empty session controls visible and explains owner names on focus", async () => {
  const space = workspace();
  space.participation!.sessions = space.participation!.sessions.map(session => ({ ...session, attached: false }));
  await act(async () => root.render(<WorkspaceSessions workspace={space} refresh={() => {}} />));
  expect(container.querySelector('[aria-label="Workspace sessions"]')).not.toBeNull();
  expect(container.textContent).toContain("No sessions.");
  expect(button("New session in workspace")).toBeDefined();
  space.participation!.sessions[0].attached = true;
  await act(async () => root.render(<WorkspaceSessions workspace={space} refresh={() => {}} />));
  expect(container.querySelector("h3")?.textContent).toBe("Sessions");
  expect(container.textContent).toContain("Private owner chat");
  expect(container.textContent).not.toContain("My chat");
  expect(button("Attach session")).toBeDefined();
  await act(async () => button("About workspace sessions").focus());
  expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("profile used for that attempt");
});
it("uses Core bindings across workspaces and explains why active chats cannot attach", async () => {
  const select = vi.fn(), refresh = vi.fn(), reload = vi.fn();
  const free = { id: "free", title: "Available chat", status: "idle", workspaceAssociation: { id: "former", revision: 1 } } as AssistantSession;
  const sessions = [
    free, { ...free, id: "elsewhere", title: "Bound elsewhere", workspaceAssociation: null },
    { ...free, id: "second", title: "Current chat" },
    ...["running", "suggesting", "awaiting_approval", "awaiting_question"].map(status => ({ ...free, id: status, title: status, status })),
    ...["cancelled", "abandoned", "failed"].map(status => ({ ...free, id: status, title: status, status })),
  ];
  const other = workspace(); other.id = "other"; other.name = "Other project";
  other.participation!.sessions = [{ ...other.participation!.sessions[1]!, sessionId: "elsewhere" }];
  vi.mocked(getSession).mockImplementation(async id => sessions.find(s => s.id === id)!);
  vi.mocked(workspaceAction).mockResolvedValueOnce({ workspace: { id: "workspace" } });
  await act(async () => root.render(<SessionList space={workspace()} select={select} refresh={refresh} reload={reload} sessions={sessions} others={[other]} />));
  await openAttach();
  expect(reload).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => document.querySelector('[role="combobox"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const options = [...document.querySelectorAll('[role="option"]')];
  expect(options.filter(node => node.getAttribute("aria-disabled") !== "true").map(node => node.textContent)).toEqual(["Available chat", "cancelled", "abandoned", "failed"]);
  expect(options.filter(node => node.getAttribute("aria-disabled") === "true").map(node => node.textContent)).toEqual(
    ["running", "suggesting", "awaiting_approval", "awaiting_question"].map(title => title + " · Available when the current turn ends"));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Bound elsewhereOpen Other project");
  await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
  await act(async () => button("Attach session").click());
  expect(workspaceAction).toHaveBeenCalledWith("free", "attach", expect.objectContaining({ workspaceId: "workspace", expectedRevision: 4 }));
  expect(createWorkspaceSession).not.toHaveBeenCalled();
  expect(select).toHaveBeenCalledWith(free); expect(refresh).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(button("Attach session")));
});
it("keeps the exact uncertain attachment request after dismissing the modal", async () => {
  const sessions = [{ id: "free", title: "Available chat", status: "idle" } as AssistantSession];
  vi.mocked(getSession).mockImplementation(async id => sessions.find(s => s.id === id)!);
  vi.mocked(workspaceAction).mockRejectedValueOnce(new Error("Response lost"));
  const select = vi.fn();
  await act(async () => root.render(<SessionList space={workspace()} select={select} sessions={sessions} />));
  await openAttach(); await chooseSession("Available chat");
  await act(async () => button("Attach session").click());
  const original = vi.mocked(workspaceAction).mock.calls[0];
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Response lost");
  await act(async () => button("Cancel").click());
  expect(button("New session in workspace").disabled).toBe(true);
  vi.mocked(workspaceAction).mockResolvedValueOnce({ workspace: { id: "workspace" } });
  await act(async () => button("Retry same request").click());
  expect(vi.mocked(workspaceAction).mock.calls[1]).toEqual(original);
  expect(button("New session in workspace").disabled).toBe(false);
});
it("discards an open attachment picker when the selected workspace changes", async () => {
  await act(async () => root.render(<SessionList space={workspace()} select={() => {}} loading />));
  await openAttach(); expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Loading sessions");
  await act(async () => root.render(<SessionList space={{ ...workspace(), id: "other" }} select={() => {}} />));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await openAttach();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("No unattached idle sessions");
});

it("reconciles an open choice with Core updates and opens the attached chat in its workspace", async () => {
  const pick = vi.fn(), space = workspace(), other = workspace();
  other.id = "elsewhere"; other.name = "Other workspace"; other.participation!.sessions = [];
  const session = { id: "chat", title: "Working chat", status: "running" } as AssistantSession;
  const render = (status: string, others: DevelopmentWorkspace[]) => act(async () => root.render(
    <SessionList space={space} select={vi.fn()} sessions={[{ ...session, status }]} others={others} onPick={pick} />));
  await render("running", [other]); await openAttach();
  expect(button("Attach session").disabled).toBe(true);
  await render("idle", [other]); await chooseSession("Working chat"); expect(button("Attach session").disabled).toBe(false);
  await render("running", [other]);
  expect(button("Attach session").disabled).toBe(true); await act(async () => button("Attach session").click());
  expect(workspaceAction).not.toHaveBeenCalled();
  await render("idle", [other]); await chooseSession("Working chat");
  await render("idle", [{ ...other, participation: null }]);
  expect(button("Attach session").disabled).toBe(true); expect(document.querySelector('[role="dialog"]')?.textContent).toContain("associations are unavailable");
  other.participation!.sessions.push({ ...space.participation!.sessions[1]!, sessionId: "chat" });
  await render("idle", [other]); expect(button("Attach session").disabled).toBe(true);
  await act(async () => document.querySelector("details summary")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await act(async () => button("Open Other workspace").click());
  expect(pick).toHaveBeenCalledWith("chat"); expect(workspaceAction).not.toHaveBeenCalled(); expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("keeps other workspaces attachable during a discard and respects any remaining projected bindings", async () => {
  const space = workspace(), deleting = workspace(), legacy = workspace(), select = vi.fn();
  deleting.id = "deleting"; deleting.name = "Discard in progress";
  deleting.workflow = legacy.workflow = { state: "deleting", revision: 1 };
  legacy.id = "legacy"; legacy.participation = null;
  deleting.participation!.sessions = [{ ...space.participation!.sessions[1]!, sessionId: "bound" }];
  const free = { id: "free", title: "Available chat", status: "idle" } as AssistantSession;
  const sessions = [free, { ...free, id: "bound", title: "Known participant" }];
  vi.mocked(getSession).mockImplementation(async id => sessions.find(s => s.id === id)!);
  vi.mocked(workspaceAction).mockResolvedValueOnce({ workspace: { id: space.id } });
  await act(async () => root.render(<SessionList space={space} sessions={sessions} others={[legacy, deleting]} select={select} />));
  await openAttach();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Known participantOpen Discard in progress");
  await chooseSession("Available chat");
  await act(async () => button("Attach session").click());
  expect(workspaceAction).toHaveBeenCalledWith(free.id, "attach", expect.objectContaining({ workspaceId: space.id, expectedRevision: 4 }));
});

it("can recover an unbound active originating chat with its existing context", async () => {
  const session = { id: "chat", title: "Originating chat", status: "running" } as AssistantSession;
  await act(async () => root.render(<SessionList space={workspace()} sessions={[session]} select={vi.fn()} />));
  await openAttach(); await act(async () => button("Recover originating chat").click());
  await chooseSession("Originating chat");
  await act(async () => button("Recover association").click());
  expect(workspaceAction).toHaveBeenCalledWith("chat", "recover-origin", expect.objectContaining({ workspaceId: "workspace", expectedRevision: 4 }));
});

async function openSessionMenu(title: string) {
  await act(async () => button(`Session actions for ${title}`).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
}
it("pins and unpins an openable chat from its workspace actions without changing its attachment", async () => {
  const space = workspace();
  space.participation!.viewerUserId = "workspace-pin-owner";
  await act(async () => root.render(<WorkspaceSessions workspace={space} refresh={vi.fn()} />));
  expect(button("Session actions for Private owner chat")).toBeUndefined();
  const choose = (name: string) => act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === name)!.click());
  await openSessionMenu("My chat");
  await choose("Pin session");
  expect(container.querySelector('[aria-label="Pinned"]')?.closest("li")?.textContent).toContain("My chat");
  await openSessionMenu("My chat");
  await choose("Unpin session");
  expect(container.querySelector('[aria-label="Pinned"]')).toBeNull();
  expect(workspaceAction).not.toHaveBeenCalled();
});
it("detaches the selected own session even when another chat is open", async () => {
  vi.mocked(workspaceAction).mockResolvedValueOnce({});
  const refresh = vi.fn();
  await act(async () => root.render(<WorkspaceSessions workspace={workspace()} sessionId="another" refresh={refresh} />));
  expect(button("Session actions for Private owner chat")).toBeUndefined();
  expect(button("Detach this session")).toBeUndefined();
  await openSessionMenu("My chat");
  const item = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  expect(item.textContent).toBe("Detach session");
  await act(async () => item.click());
  expect(workspaceAction).toHaveBeenCalledWith("second", "detach", expect.objectContaining({ workspaceId: "workspace", expectedRevision: 4 }));
  expect(refresh).toHaveBeenCalledOnce();
});
it.each(["running", "waiting", "unknown", "current-running"])("blocks detachment while session activity is %s", async status => {
  const space = workspace();
  space.participation!.sessions[1].status = status === "current-running" ? "idle" : status;
  await act(async () => root.render(<WorkspaceSessions workspace={space} sessionId="second" running={status === "current-running"} refresh={() => {}} />));
  await openSessionMenu("My chat");
  expect(document.querySelector('[role="menuitem"]')?.getAttribute("aria-disabled")).toBe("true");
});

it("closes session confirmation immediately and restores row actions on refusal", async () => {
  let rejectDelete!: (reason: Error) => void;
  const remove = vi.fn().mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectDelete = reject; })).mockResolvedValueOnce(undefined);
  const refresh = vi.fn();
  const pick = vi.fn();
  await act(async () => root.render(<WorkspaceSessions workspace={workspace()} sessionId="another" refresh={refresh} onDelete={remove} onPick={pick} />));
  await openSessionMenu("My chat");
  const chooseDelete = () => act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent === "Delete session…")!.click());
  await chooseDelete();
  expect(remove).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Workspace files and other conversations stay available");
  await act(async () => button("Delete session").click());
  expect(remove).toHaveBeenCalledWith("second");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Deleting…");
  expect(button("Session actions for My chat")).toBeUndefined();
  expect(button("Open session My chat")).toBeUndefined();
  expect(pick).not.toHaveBeenCalled();

  await act(async () => rejectDelete(new Error("Reconcile session resources")));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(button("Open session My chat").disabled).toBe(false);
  await openSessionMenu("My chat");
  await chooseDelete();
  await act(async () => button("Delete session").click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("reflects deletion started elsewhere and freezes controls while the workspace is deleting", async () => {
  const space = workspace();
  const view = { workspace: space, refresh: vi.fn(), onPick: vi.fn(), onDelete: vi.fn() };
  await act(async () => root.render(<WorkspaceSessions {...view} deletingSessionIds={new Set(["second"])} />));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Deleting…");
  expect(button("Open session My chat")).toBeUndefined();
  expect(button("Session actions for My chat")).toBeUndefined();

  await act(async () => root.render(<WorkspaceSessions {...view} workspaceDeleting />));
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(button("New session in workspace").disabled).toBe(true);
  expect(button("Attach session").disabled).toBe(true);
  expect(button("Open session My chat").disabled).toBe(true);
  expect(button("Session actions for My chat")).toBeUndefined();
});
it.each(["running", "waiting", "unknown"])("offers one Delete confirmation for an own %s chat", async status => {
  const space = workspace();
  space.participation!.sessions[1].status = status;
  const remove = vi.fn().mockResolvedValue(undefined);
  await act(async () => root.render(<WorkspaceSessions workspace={space} refresh={() => {}} onDelete={remove} />));
  await openSessionMenu("My chat");
  const menu = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(menu.find(node => node.textContent === "Detach session")?.getAttribute("aria-disabled")).toBe("true");
  await act(async () => menu.find(node => node.textContent === "Delete session…")!.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Harness stops any active run and detaches this chat.");
  expect(remove).not.toHaveBeenCalled();
  await act(async () => button("Delete session").click());
  expect(remove).toHaveBeenCalledExactlyOnceWith("second");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("cancels deletion without removing or detaching a session", async () => {
  const remove = vi.fn();
  await act(async () => root.render(<WorkspaceSessions workspace={workspace()} refresh={() => {}} onDelete={remove} />));
  await openSessionMenu("My chat");
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent === "Delete session…")!.click());
  await act(async () => button("Keep session").click());
  expect(remove).not.toHaveBeenCalled();
  expect(workspaceAction).not.toHaveBeenCalled();
});

it("shows immutable executor labels separately from owners and keeps every retained attempt", async () => {
  const space = workspace();
  const row = { appId: "assistant", installationId: "installed", ownerId: "member", sessionId: "second", executionId: "first-attempt", title: "My chat", status: "completed", associationState: "attached" as const, historyPath: "/assistant?session=second", executor: { kind: "option" as const, name: "Backend developer at admission" } };
  const summary: TaskExecutionSummary = { revision: "one", nextCursor: null,
    roots: [{ taskRef: { id: "root" }, number: "HRN-1", title: "Build calculator", status: "Running", path: "/tasks?task=root" }],
    sessions: [row, { ...row, sessionId: "retry", executionId: "retry-attempt", associationState: "pending", title: "Retry analysis", historyPath: "/assistant?session=retry" },
      { ...row, sessionId: "adopted", executionId: "chat-attempt", executor: { kind: "none", name: "Chat configuration" }, title: "Original chat", associationState: "detached", historyPath: "/assistant?session=adopted" },
      { ...row, sessionId: "missing", executionId: "deleted-history", executor: { kind: "configuration", name: "One-off QA" }, title: "Review", associationState: "unavailable", historyPath: null }] };
  vi.mocked(useTaskExecutionSummary).mockReturnValue({ summary, error: "" });
  await act(async () => root.render(<WorkspaceSessions workspace={space} onPick={() => {}} refresh={() => {}} />));
  expect(button("Open session My chat").textContent).toBe("Backend developer at admissionMy chatMember · idle");
  expect(container.querySelector('[aria-label="Workspace root tasks"] a')?.getAttribute("href")).toBe("/tasks?task=root");
  expect(container.textContent?.match(/Backend developer at admission/g)).toHaveLength(2);
  expect(container.textContent).toContain("Retry analysis · pending");
  expect(container.textContent).toContain("No profileOriginal chat · detached");
  expect(container.textContent).toContain("Task-specific executorReview · unavailable");
  expect([...container.querySelectorAll("a")].map(a => a.getAttribute("href"))).toEqual(["/tasks?task=root", "/assistant?session=retry", "/assistant?session=adopted"]);
  expect(button("Open session Private owner chat")).toBeUndefined();
  expect(container.textContent).toContain("Owner · running");
});
