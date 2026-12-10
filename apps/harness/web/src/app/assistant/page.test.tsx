// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import AssistantPage from "./page";
import { AssistantConversation } from "@/components/assistant-conversation";
import ChatsPage from "../chats/page";
import DevelopmentPage from "../development/page";
import { WORK_SELECTION_STORAGE_KEY } from "@/lib/work-selection";
import * as api from "@/lib/assistant-api";
import * as profilesApi from "@/lib/profiles-api";
import * as queueApi from "@/lib/message-queue-api";
import { loadPromptTemplates } from "@/lib/prompt-templates-api";
import type { PromptSuggestion } from "@/lib/prompt-suggestions";
import type { OutboxEntry } from "@/lib/message-outbox";

const ui = vi.hoisted(() => ({ reportSurfaceState: vi.fn(), getNavigation: vi.fn(), navigate: vi.fn() }));
const localQueue = vi.hoisted(() => ({ rows: [] as OutboxEntry[], sequence: 0 }));
vi.mock("@/lib/message-queue-api", async original => ({ ...await original<object>(), getMessageQueue: vi.fn(), commandMessageQueue: vi.fn(), uploadQueueAttachment: vi.fn() }));
vi.mock("@/lib/message-outbox", async original => ({ ...await original<object>(),
  listOutbox: async (scope: string) => localQueue.rows.filter(row => row.scope === scope),
  readComposerStorage: async (scope: string) => ({ rows: localQueue.rows.filter(row => row.scope === scope), files: [] }),
  confirmComposerDraft: async (entry: OutboxEntry) => {
    localQueue.rows = localQueue.rows.map(row => row.id === entry.id && row.scope === entry.scope ? { ...entry, accepted: true } : row);
    return false;
  },
  saveEditedComposerFiles: async () => {},
  stageOutbox: async (entry: Omit<OutboxEntry, "sequence">) => { const row = { ...entry, sequence: ++localQueue.sequence }; localQueue.rows.push(row); return row; },
  saveOutbox: async (entry: OutboxEntry) => { localQueue.rows = localQueue.rows.map(row => row.id === entry.id && row.scope === entry.scope ? entry : row); },
  removeOutbox: async (scope: string, id: string) => { localQueue.rows = localQueue.rows.filter(row => row.scope !== scope || row.id !== id); },
  retireComposerDraft: async (scope: string, id: string) => {
    localQueue.rows = localQueue.rows.filter(row => row.scope !== scope || row.id !== id || !row.accepted);
  },
  listPreservedDrafts: async () => [],
  readEditDraft: async () => undefined,
  recordOutboxAttempt: async () => true,
}));
vi.mock("@hosty-sdk/app/ui/react", () => ({ useHostyUi: () => ui }));

vi.mock("@/lib/assistant-api", async original => ({
  ...await original<typeof api>(),
  workspaceAction: vi.fn().mockResolvedValue({}), getSuggestionPreference: vi.fn(), setSuggestionPreference: vi.fn(), resolvePromptSuggestion: vi.fn(), getPromptSuggestions: vi.fn(), getHealth: vi.fn(), listSessions: vi.fn(), getSession: vi.fn(), createSession: vi.fn(), deleteSession: vi.fn(),
  listAppNames: vi.fn(), listContextApps: vi.fn(), setSessionApps: vi.fn(), postMessage: vi.fn(), stopSession: vi.fn(), streamEvents: vi.fn(), listAgentConnections: vi.fn(), getSessionModels: vi.fn(), renameSession: vi.fn(),
  getStorageRecovery: vi.fn(),
}));
vi.mock("@/lib/profiles-api", () => ({ listProfiles: vi.fn(), selectSessionProfile: vi.fn() }));
vi.mock("@/lib/prompt-templates-api", () => ({ loadPromptTemplates: vi.fn() }));
vi.mock("@/lib/development-api", async original => ({ ...await original<typeof import("@/lib/development-api")>(), useDevelopmentInventory: () => ({ workspaces: [], error: "", refresh: () => {} }) }));
vi.mock("@/components/speech-input", () => ({ SpeechInput: () => null }));
vi.mock("@/components/session-credentials", () => ({ SessionCredentials: () => null }));
vi.mock("@/components/app-context-picker", () => ({ AppContextPicker: () => <button aria-label="Select app context" /> }));
vi.mock("@/components/ui/message-scroller", async original => {
  const Wrap = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return { ...await original<object>(), ...Object.fromEntries(["MessageScroller", "MessageScrollerProvider", "MessageScrollerViewport", "MessageScrollerContent", "MessageScrollerItem"].map(name => [name, Wrap])), MessageScrollerButton: () => null };
});

let root: Root;
let container: HTMLDivElement;
let record: api.AssistantSession;
let emit: (event: api.AssistantEvent) => void;
let connection: (state: api.StreamConnection) => void;
let queues: Map<string, queueApi.MessageQueue>;
const queueFor = (id: string) => {
  let queue = queues.get(id);
  if (!queue) { queue = { version: 1, revision: 0, ownerId: "owner", installationId: "installation", entries: [], paused: false, updatedAt: "" }; queues.set(id, queue); }
  return queue;
};
const acceptQueueCommand = async (id: string, input: queueApi.QueueCommandInput): Promise<queueApi.QueueCommandReply> => {
  const previous = queueFor(id), command = input.command;
  const entries = command.type === "enqueue" ? [...previous.entries, { id: command.entryId, text: command.text, attachments: command.attachments.map(name => ({ id: name, name, size: 0 })), state: "queued" as const, createdAt: "" }] : previous.entries;
  const queue = { ...previous, revision: previous.revision + 1, entries }; queues.set(id, queue);
  return { queue, result: { revision: queue.revision, ...(command.type === "enqueue" ? { entryId: command.entryId } : {}) } };
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("indexedDB", {});
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.clear();
  queues = new Map(); localQueue.rows = []; localQueue.sequence = 0;
  vi.mocked(queueApi.getMessageQueue).mockImplementation(async id => queueFor(id));
  vi.mocked(queueApi.commandMessageQueue).mockImplementation(acceptQueueCommand);
  window.history.replaceState({}, "", "/assistant");
  record = { id: "session-one", title: "Conversation", status: "idle", createdAt: "", createdBy: "owner" };
  vi.mocked(api.getSuggestionPreference).mockResolvedValue({ enabled: false, revision: 0 });
  vi.mocked(api.getHealth).mockResolvedValue({ name: "fake", available: true });
  vi.mocked(api.getStorageRecovery).mockResolvedValue({ issues: [] });
  vi.mocked(api.listSessions).mockResolvedValue([record]);
  vi.mocked(api.getSession).mockImplementation(async () => ({ ...record }));
  vi.mocked(api.createSession).mockResolvedValue(record);
  vi.mocked(api.listAppNames).mockResolvedValue({});
  vi.mocked(api.listAgentConnections).mockResolvedValue({ connections: [], defaultId: null });
  vi.mocked(api.getSessionModels).mockResolvedValue({ revision: "catalog", models: [] });
  vi.mocked(profilesApi.listProfiles).mockResolvedValue({ revision: 1, defaultId: null, profiles: [] });
  vi.mocked(api.streamEvents).mockImplementation(async (_id, listener, _signal, onConnection) => {
    emit = listener; connection = onConnection!; connection("connected");
  });
  vi.mocked(api.postMessage).mockImplementation(async (...args) => ({ clientRequestId: args[6]!, state: "accepted" as const }));
  vi.mocked(api.stopSession).mockResolvedValue(undefined);
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove(); vi.resetAllMocks(); vi.unstubAllGlobals();
});
const render = () => act(async () => root.render(<AssistantPage />));
const button = (name: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const openSettings = async () => {
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="Agent settings:"]')!;
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => trigger.click());
};
const currentProfile = () => document.querySelector('[aria-label="Current agent profile"]') ?? button("Agent profile");
const currentProvider = () => document.querySelector('[aria-label="Current provider"]') ?? document.querySelector('[aria-label^="Provider:"]');
const effortLabel = () => document.querySelector('[aria-label="Selected reasoning effort"]');
const input = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), text);
  input().dispatchEvent(new Event("input", { bubbles: true }));
});
const status = (value: string) => act(async () => {
  record.status = value;
  emit({ type: "session_status", status: value, seq: 1, ts: "" });
});
const submit = () => act(async () => {
  input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
});
const expectQueued = (text: string, attachments: string[] = []) => {
  expect(queueApi.commandMessageQueue).toHaveBeenCalledWith(record.id, expect.objectContaining({ requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), command: expect.objectContaining({ type: "enqueue", text, attachments }) }), expect.any(AbortSignal));
  expect(api.postMessage).not.toHaveBeenCalled();
};

const openSession = (sessionId: string) => act(async () => window.dispatchEvent(new MessageEvent("message", {
  source: window.parent, data: { type: "hosty:open-assistant-session", sessionId },
})));

it("reports the mounted default route only after its message-selected session attaches", async () => {
  window.history.replaceState({}, "", "/assistant?hosty_launch=embedded&hosty_theme=dark&hosty_theme_preference=system");
  await render(); ui.reportSurfaceState.mockClear();
  let finish!: (value: api.AssistantSession) => void;
  vi.mocked(api.getSession).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await openSession("requested");
  expect(ui.reportSurfaceState).not.toHaveBeenCalled();
  await act(async () => finish({ ...record, id: "requested" }));
  expect(ui.reportSurfaceState).toHaveBeenCalledExactlyOnceWith({ route: "/assistant", state: "ready" });
  expect(api.postMessage).not.toHaveBeenCalled();
});

it("waits for a message-selected session received before initial authentication completes", async () => {
  let healthReady!: (value: api.HarnessHealth) => void;
  vi.mocked(api.getHealth).mockImplementationOnce(() => new Promise(resolve => { healthReady = resolve; }));
  let finish!: (value: api.AssistantSession) => void;
  vi.mocked(api.getSession).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await render(); await openSession("requested");
  await act(async () => healthReady({ name: "fake", available: true }));
  expect(api.getSession).toHaveBeenCalledWith("requested");
  expect(ui.reportSurfaceState).not.toHaveBeenCalled();
  await act(async () => finish({ ...record, id: "requested" }));
  expect(ui.reportSurfaceState).toHaveBeenCalledExactlyOnceWith({ route: "/assistant", state: "ready" });
  expect(api.createSession).not.toHaveBeenCalled();
});

it.each(["failure", "mismatch"])("does not report an old or different session ready after requested-session %s", async outcome => {
  await render(); ui.reportSurfaceState.mockClear();
  if (outcome === "failure") vi.mocked(api.getSession).mockRejectedValueOnce(new Error("Unavailable"));
  else vi.mocked(api.getSession).mockResolvedValueOnce({ ...record, id: "different" });
  await openSession("requested");
  expect(ui.reportSurfaceState).not.toHaveBeenCalled();
});

it("preserves exact URL-session readiness when a different session is requested by message", async () => {
  window.history.replaceState({}, "", "/assistant?session=session-one");
  await render();
  expect(ui.reportSurfaceState).toHaveBeenCalledWith({ route: "/assistant?session=session-one", state: "ready" });
  ui.reportSurfaceState.mockClear();
  vi.mocked(api.getSession).mockResolvedValueOnce({ ...record, id: "other" });
  await openSession("other");
  expect(ui.reportSurfaceState).not.toHaveBeenCalled();
});

it.each(["running", "awaiting_approval", "awaiting_question"])("queues new text with independent Send and Stop while %s", async value => {
  record.status = value;
  await render();
  await type("Next message");
  expect(input().disabled).toBe(false);
  expect(button("Send")?.disabled).toBe(false);
  expect(container.querySelectorAll('button[aria-label="Stop"]')).toHaveLength(1);
  expect(button("Stop")?.closest("form")).not.toBeNull();
  await submit();
  expectQueued("Next message"); expect(input().value).toBe("");
  expect(api.postMessage).not.toHaveBeenCalled();
  expect(api.stopSession).not.toHaveBeenCalled();
  await act(async () => button("Stop")!.click());
  expect(api.stopSession).toHaveBeenCalledExactlyOnceWith(record.id);
  await status("cancelled");
  await type("A later draft");
  expect(button("Stop")).toBeNull();
  expect(button("Send")?.disabled).toBe(false);
  // A status change does not automatically enqueue a newly typed draft.
  expect(api.postMessage).not.toHaveBeenCalled();
  await act(async () => button("Send")!.click());
  expectQueued("A later draft");
});

it("can stop the active turn while the next draft is awaiting queue acknowledgement", async () => {
  record.status = "running";
  let confirm!: () => Promise<void>;
  vi.mocked(queueApi.commandMessageQueue).mockImplementationOnce((id, request) => new Promise(resolve => {
    confirm = async () => { resolve(await acceptQueueCommand(id, request)); };
  }));
  await render(); await type("Prompt for the next turn");
  await act(async () => button("Send")!.click());
  expect(input().disabled).toBe(true);
  expect(input().value).toBe("Prompt for the next turn");
  await act(async () => button("Stop")!.click());
  expect(api.stopSession).toHaveBeenCalledExactlyOnceWith(record.id);
  expect(input().value).toBe("Prompt for the next turn");
  await act(async () => confirm());
  expect(input().disabled).toBe(false);
  expect(input().value).toBe("");
});

it("keeps the composer available after queue acceptance before execution SSE arrives", async () => {
  await render();
  expect(button("Stop")).toBeNull();
  await type("First message");
  await submit();
  expectQueued("First message"); expect(input().disabled).toBe(false);
  expect(button("Stop")).toBeNull();
  await type("Draft for later");
  await submit();
  expectQueued("Draft for later"); expect(queueApi.commandMessageQueue).toHaveBeenCalledTimes(2);
  await status("idle");
  expect(button("Send")?.disabled).toBe(true);
  expect(input().value).toBe("");
});

it("preserves the draft after a failed stop and permits retry", async () => {
  record.status = "running";
  vi.mocked(api.stopSession).mockRejectedValueOnce(new Error("Connection lost"));
  await render(); await type("Keep this draft");
  await act(async () => button("Stop")!.click());
  const notice = container.querySelector('[role="status"][aria-label="Execution status"]');
  expect(notice?.textContent).toContain("Connection lost");
  expect(notice?.textContent).toContain("Dismiss");
  expect(input().value).toBe("Keep this draft");
  expect(button("Stop")?.disabled).toBe(false);
  await act(async () => button("Stop")!.click());
  expect(api.stopSession).toHaveBeenCalledTimes(2);
});

it("retains a failed enqueue in the editable composer and retries through Send", async () => {
  vi.mocked(queueApi.commandMessageQueue).mockRejectedValueOnce(new Error("Queue acknowledgement lost"));
  await render(); await type("Try again");
  await act(async () => button("Send")!.click());
  expect(button("Send")?.disabled).toBe(false);
  expect(button("Stop")).toBeNull();
  expect(input().value).toBe("Try again"); expect(input().disabled).toBe(false);
  expect(container.querySelector('[aria-label="Message composer"] [role="alert"]')?.textContent).toContain("Queue acknowledgement lost");
  expect(container.querySelector('[aria-label="Message saved in this browser"]')).toBeNull();
  await act(async () => button("Send")!.click());
  expectQueued("Try again"); expect(input().value).toBe("");
});

it("accepts fast completion before enqueue acknowledgement without getting stuck on Stop", async () => {
  vi.mocked(queueApi.commandMessageQueue).mockImplementation(async (id, command) => {
    emit({ type: "session_status", status: "idle", seq: 2, ts: "" });
    return acceptQueueCommand(id, command);
  });
  await render(); await type("Quick request");
  await act(async () => button("Send")!.click());
  expect(button("Stop")).toBeNull();
  expect(button("Send")).not.toBeNull();
});

it("keeps Stop pending without duplicating cancellation while Send queues independently", async () => {
  record.status = "running";
  let finish!: () => void;
  vi.mocked(api.stopSession).mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  await render(); await type("Draft");
  await act(async () => { button("Stop")!.click(); button("Stop")!.click(); });
  expect(api.stopSession).toHaveBeenCalledTimes(1);
  expect(button("Stop")?.disabled).toBe(true);
  await status("cancelled");
  await submit();
  expect(api.postMessage).not.toHaveBeenCalled();
  await act(async () => finish());
  expectQueued("Draft"); expect(input().disabled).toBe(false);
  expect(input().value).toBe("");
});

it("opens an error in a fresh session draft without sending or replacing the old draft", async () => {
  await render();
  await type("My existing draft");
  const fresh = { ...record, id: "error-session", appIds: ["demo.app"] };
  vi.mocked(api.getSession).mockResolvedValue(fresh);
  const handoff = () => act(async () => {
    window.dispatchEvent(new MessageEvent("message", { source: window.parent, data: {
      type: "hosty:open-assistant-session", sessionId: fresh.id, draft: "Port 8080 is in use", sourceAppId: "demo.app",
    } }));
  });
  await handoff();
  expect(input().value).toBe("From demo.app: Port 8080 is in use");
  expect(api.postMessage).not.toHaveBeenCalled();
  await type("Edited error draft");
  await handoff();
  expect(input().value).toBe("Edited error draft");
  vi.mocked(api.getSession).mockResolvedValue(record);
  await act(async () => window.dispatchEvent(new MessageEvent("message", { source: window.parent, data: { type: "hosty:open-assistant-session", sessionId: record.id } })));
  expect(input().value).toBe("My existing draft");
  expect(api.postMessage).not.toHaveBeenCalled();
});

it("does not accept an error-session handoff from another frame", async () => {
  await render(); await type("Keep this");
  vi.mocked(api.getSession).mockClear();
  await act(async () => window.dispatchEvent(new MessageEvent("message", { source: null, data: {
    type: "hosty:open-assistant-session", sessionId: "untrusted", draft: "Injected text",
  } })));
  expect(api.getSession).not.toHaveBeenCalled();
  expect(input().value).toBe("Keep this");
  expect(api.postMessage).not.toHaveBeenCalled();
});

it("opens a finalized handoff with its prompt and files without submitting it", async () => {
  record.handoffDraft = { text: "Inspect the attached image", attachments: [{ name: "image.png", size: 8 }] };
  window.history.replaceState({}, "", "/assistant?session=session-one");
  await render();
  expect(api.getSession).toHaveBeenCalledWith("session-one");
  expect(input().value).toBe("Inspect the attached image");
  expect(container.textContent).toContain("image.png");
  expect(api.postMessage).not.toHaveBeenCalled();
});

it("preserves a deliberately cleared local handoff draft on reopening", async () => {
  record.handoffDraft = { text: "Old handoff prompt", attachments: [] };
  localStorage.setItem("hosty.assistant.draft.session-one", "");
  await render();
  expect(input().value).toBe("");
  expect(api.postMessage).not.toHaveBeenCalled();
});

it("shows unknown execution instead of automatically sending an accepted handoff", async () => {
  record.status = "failed";
  record.handoffDispatch = { id: "dispatch", state: "unknown" };
  await render();
  expect(container.textContent).toContain("unknown");
  expect(api.postMessage).not.toHaveBeenCalled();
});

it("sends mention text only after the app association commits, with the returned revision", async () => {
  const app = { id: "media", displayName: "Media Server", available: true };
  vi.mocked(api.listContextApps).mockResolvedValue({ apps: [app], nextOffset: null });
  let resolve!: (session: api.AssistantSession) => void;
  vi.mocked(api.setSessionApps).mockReturnValue(new Promise(done => { resolve = done; }));
  await render();
  await act(async () => input().focus());
  await type("Compare @media");
  await act(async () => { await new Promise(done => setTimeout(done, 180)); });
  await act(async () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  expect(api.postMessage).not.toHaveBeenCalled();
  expect(button("Send")?.disabled).toBe(true);
  await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(api.postMessage).not.toHaveBeenCalled();
  await act(async () => resolve({ ...record, appIds: ["media"], appContextRevision: 1 }));
  expect(input().value).toBe("Compare @Media Server ");
  await act(async () => button("Send")!.click());
  expectQueued("Compare @Media Server (media)");
});


it("places session context in the chat header outside the composer", async () => {
  await render();
  const picker = button("Select app context");
  expect(picker?.closest("header")).not.toBeNull();
  expect(picker?.closest("form")).toBeNull();
});

const activityRow = () => container.querySelector('[data-slot="assistant-activity"]');
const activityEvent = (revision: number, activity: unknown) => ({
  type: "session_activity", seq: -1, ts: "", epoch: "instance", revision, activity,
});

it("keeps current activity below commentary and streamed text, reconciles revisions, and hides it when finished", async () => {
  record.status = "running";
  await render();
  expect(activityRow()?.textContent).toBe("Working…");
  await act(async () => {
    emit({ type: "assistant_text", text: "I will inspect the logs", seq: 1, ts: "" });
    emit(activityEvent(2, { phase: "working", tool: { toolName: "Command" }, toolCount: 2 }));
    emit(activityEvent(1, { phase: "thinking", tool: null, toolCount: 0 }));
  });
  expect(activityRow()?.textContent).toBe("Running command… (+1 active)");
  expect(container.textContent).toContain("I will inspect the logs");
  await status("awaiting_approval");
  expect(activityRow()?.textContent).toBe("Waiting for approval…");
  expect(activityRow()?.querySelector('.motion-safe\\:animate-spin')).toBeNull();
  await status("awaiting_question");
  expect(activityRow()?.textContent).toBe("Waiting for your answer…");
  await status("running");
  await act(async () => {
    emit(activityEvent(3, { phase: "responding", tool: null, toolCount: 0 }));
    emit({ type: "assistant_delta", text: "Here are the results", seq: 2, ts: "" });
  });
  expect(activityRow()?.textContent).toBe("Writing response…");
  expect(activityRow()?.getAttribute("aria-atomic")).toBe("true");
  await status("idle");
  expect(activityRow()).toBeNull();
  await status("running");
  expect(activityRow()?.textContent).toBe("Working…");
});

it("replaces stale tools on disconnect, accepts a restarted server snapshot, and hides execution after access failure", async () => {
  record.status = "running";
  await render();
  await act(async () => emit(activityEvent(9, { phase: "working", tool: { toolName: "Read", detail: "/file" }, toolCount: 1 })));
  await act(async () => connection("reconnecting"));
  expect(activityRow()?.textContent).toBe("Reconnecting…");
  expect(activityRow()?.textContent).not.toContain("/file");
  await act(async () => {
    emit({ ...activityEvent(0, { phase: "thinking", tool: null, toolCount: 0 }), epoch: "new-instance" });
    connection("connected");
  });
  expect(activityRow()?.textContent).toBe("Thinking…");
  await act(async () => connection("disconnected"));
  expect(activityRow()).toBeNull();
});

it("shows stopping while cancellation is pending and restores observed activity after a failed stop", async () => {
  record.status = "running";
  let reject!: (error: Error) => void;
  vi.mocked(api.stopSession).mockImplementation(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }));
  await render();
  await act(async () => emit(activityEvent(1, { phase: "thinking", tool: null, toolCount: 0 })));
  await act(async () => button("Stop")!.click());
  expect(activityRow()?.textContent).toBe("Stopping…");
  await act(async () => reject(new Error("Stop failed")));
  expect(activityRow()?.textContent).toBe("Thinking…");
});

it("clears the previous activity when opening a different session", async () => {
  record.status = "running";
  await render();
  await act(async () => emit(activityEvent(2, { phase: "working", tool: { toolName: "Command" }, toolCount: 1 })));
  const previousEmit = emit;
  vi.mocked(api.createSession).mockResolvedValue({ ...record, id: "new-session", status: "idle" });
  await act(async () => button("New session")!.click());
  await act(async () => previousEmit(activityEvent(3, { phase: "thinking", tool: null, toolCount: 0 })));
  expect(activityRow()).toBeNull();
});


it("promotes the exact session to the host main area without sending or creating a conversation", async () => {
  await render(); await type("Keep my draft");
  ui.getNavigation.mockReturnValue({ entries: [{ key: "chats", route: "/chats" }] });
  ui.navigate.mockResolvedValue({ status: "accepted" });
  vi.mocked(api.createSession).mockClear();
  const open = [...container.querySelectorAll("button")].find(b => b.textContent === "Open in Harness")!;
  await act(async () => open.click());
  expect(ui.navigate).toHaveBeenCalledWith("chats", { requestId: expect.any(String), placement: "main", search: "?session=session-one" });
  expect(localStorage.getItem("hosty.assistant.draft.session-one")).toBe("Keep my draft");
  expect(api.postMessage).not.toHaveBeenCalled(); expect(api.createSession).not.toHaveBeenCalled();
});

it("updates the host destination when selecting another full-page session and preserves its draft", async () => {
  const next = { ...record, id: "next-session", title: "Other conversation" };
  window.history.replaceState({}, "", "/development?session=session-one");
  localStorage.setItem("hosty.assistant.draft.next-session", "Keep next draft");
  vi.mocked(api.listSessions).mockResolvedValue([record, next]);
  vi.mocked(api.getSession).mockImplementation(async id => id === next.id ? next : record);
  ui.getNavigation.mockReturnValue({ entries: [{ key: "chats", route: "/chats" }] });
  ui.navigate.mockResolvedValue({ status: "accepted" });
  await act(async () => root.render(<AssistantConversation fullPage />));
  const pick = [...container.querySelectorAll("button")].find(b => b.textContent?.startsWith("Other conversation"))!;
  await act(async () => pick.click());
  expect(ui.navigate).not.toHaveBeenCalled();
  expect(ui.reportSurfaceState).toHaveBeenCalledWith({ route: "/development?session=next-session", state: "ready" });
  expect(input().value).toBe("Keep next draft");
  expect(api.createSession).not.toHaveBeenCalled(); expect(api.postMessage).not.toHaveBeenCalled();
});
it("updates standalone selection URLs when the host has no main destination", async () => {
  const next = { ...record, id: "standalone-next", title: "Standalone next" };
  window.history.replaceState({}, "", "/development?session=session-one");
  vi.mocked(api.listSessions).mockResolvedValue([record, next]);
  vi.mocked(api.getSession).mockImplementation(async id => id === next.id ? next : record);
  ui.getNavigation.mockReturnValue({ entries: [] });
  await act(async () => root.render(<AssistantConversation fullPage />));
  await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent?.startsWith("Standalone next"))!.click());
  expect(window.location.search).toBe("?session=standalone-next");
  expect(localStorage.getItem(WORK_SELECTION_STORAGE_KEY)).toBe(JSON.stringify({ sessionId: next.id }));
});

it("synchronizes uploaded draft references with an already open second surface without sending", async () => {
  await render();
  const key = "hosty.assistant.attachments.session-one";
  await act(async () => {
    localStorage.setItem(key, JSON.stringify([{ name: "reference.txt", size: 44 }]));
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key), storageArea: localStorage }));
  });
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("reference.txt");
  await act(async () => {
    localStorage.setItem(key, "[]"); window.dispatchEvent(new StorageEvent("storage", { key, newValue: "[]", storageArea: localStorage }));
  });
  expect(container.querySelector('[aria-label="Attachments to send"]')).toBeNull();
  expect(api.postMessage).not.toHaveBeenCalled();
});

it("refreshes unavailable worker health after a recovered stop without losing the draft", async () => {
  vi.mocked(api.getHealth).mockResolvedValue({ name: "fake", available: false, reason: "Worker recovery required" });
  await render(); await type("Retained draft");
  expect(container.textContent).toContain("Worker recovery required");
  vi.mocked(api.getHealth).mockResolvedValue({ name: "fake", available: true });
  await status("cancelled");
  expect(container.textContent).not.toContain("Worker recovery required");
  expect(input().value).toBe("Retained draft");
  expect(button("Send")?.disabled).toBe(false);
});

const openDelete = async (title = "Conversation") => {
  await act(async () => button(`Delete ${title}`)!.click());
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === "Delete session")!.click());
};
const renderDeletion = async () => {
  window.history.replaceState({}, "", "/development?session=session-one");
  ui.getNavigation.mockReturnValue({ entries: [] });
  await act(async () => root.render(<AssistantConversation fullPage />));
  await type("My retained draft");
};
const deletionToast = () => container.querySelector('[data-slot="session-deletion-toast"]');
it("detaches on a local deletion event even if the HTTP response is lost", async () => {
  let reject!: (reason: Error) => void;
  vi.mocked(api.deleteSession).mockImplementation(() => new Promise((_, no) => { reject = no; }));
  await renderDeletion(); await openDelete();
  await act(async () => emit({ type: "session_deleted", seq: 2, ts: "" }));
  expect(localStorage.getItem("hosty.assistant.session")).toBeNull();
  expect(localStorage.getItem("hosty.assistant.draft.session-one")).toBeNull();
  expect(window.location.search).toBe("");
  expect(button("Delete Conversation")).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(vi.mocked(api.deleteSession).mock.lastCall?.[1]?.aborted).toBe(true);
  await act(async () => reject(new Error("Lost HTTP response")));
  expect(container.textContent).not.toContain("Lost HTTP response");
  expect(container.querySelector('main [role="alert"]')).toBeNull();
  expect(api.createSession).not.toHaveBeenCalled();
});
it.each([
  ["stop_unconfirmed", "Provider execution has not confirmed native exit."],
  ["exit_unconfirmed", "Native exit is unconfirmed"],
  ["retirement_pending", "Retry Delete session to finish the original request"],
])("shows %s once in a dismissible toast without waiting for another session read", async (code, message) => {
  vi.mocked(api.deleteSession).mockRejectedValue(new api.AssistantApiError(code, message, 503));
  await renderDeletion();
  vi.mocked(api.getSession).mockClear().mockImplementation(() => new Promise(() => {}));
  await openDelete();
  expect(api.getSession).not.toHaveBeenCalled();
  expect(input().value).toBe("My retained draft");
  expect(localStorage.getItem(WORK_SELECTION_STORAGE_KEY)).toBe(JSON.stringify({ sessionId: record.id }));
  expect(localStorage.getItem("hosty.assistant.draft.session-one")).toBe("My retained draft");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(deletionToast()?.textContent).toContain(message);
  expect(container.querySelector('nav[aria-label="Sessions"]')?.textContent).not.toContain(message);
  expect(container.querySelector("main")?.textContent).not.toContain(message);
  expect(button("Delete Conversation")).not.toBeNull();
  expect(window.location.search).toBe("?session=session-one");
  await act(async () => button("Dismiss notification")!.click());
  expect(deletionToast()).toBeNull();
});
it("unlocks deletion and keeps the draft when both the request and session lookup stall", async () => {
  await renderDeletion();
  vi.useFakeTimers();
  try {
    vi.mocked(api.deleteSession).mockImplementation(() => new Promise(() => {}));
    vi.mocked(api.getSession).mockImplementation(() => new Promise(() => {}));
    await openDelete();
    const navigation = container.querySelector('nav[aria-label="Sessions"]')!;
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(navigation.querySelector('button[disabled] [role="status"]')?.textContent).toContain("Deleting…");
    expect(button("Delete Conversation")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(deletionToast()?.textContent).toContain("Deletion could not be confirmed in time");
    expect(navigation.querySelector('[role="alert"]')).toBeNull();
    expect(button("Delete Conversation")).not.toBeNull();
    expect(vi.mocked(api.deleteSession).mock.lastCall?.[1]?.aborted).toBe(true);
    expect(vi.mocked(api.getSession).mock.calls.some(([, signal]) => signal?.aborted)).toBe(true);
    expect(localStorage.getItem("hosty.assistant.draft.session-one")).toBe("My retained draft");
    expect(window.location.search).toBe("?session=session-one");
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect(deletionToast()).toBeNull();
  } finally { vi.useRealTimers(); }
});
it("ignores a late terminal event after HTTP deletion has already detached the session", async () => {
  vi.mocked(api.deleteSession).mockResolvedValue(undefined);
  await renderDeletion(); const previousEmit = emit; await openDelete();
  await act(async () => previousEmit({ type: "session_deleted", seq: 2, ts: "" }));
  expect(localStorage.getItem("hosty.assistant.session")).toBeNull();
  expect(window.location.search).toBe("");
  expect(container.querySelector('main [role="alert"]')).toBeNull();
  expect(api.createSession).not.toHaveBeenCalled();
});
it("shows the empty session screen when the active session is deleted in another window", async () => {
  await renderDeletion();
  await act(async () => emit({ type: "session_deleted", seq: 2, ts: "" }));
  expect(localStorage.getItem(WORK_SELECTION_STORAGE_KEY)).toBe("{}");
  expect(localStorage.getItem("hosty.assistant.draft.session-one")).toBeNull();
  expect(window.location.search).toBe("");
  expect(container.querySelector("#workspace-chat")).toBeNull();
  expect(button("Delete Conversation")).toBeNull();
  const center = container.querySelector('[aria-label="Workspace center"]');
  expect(center?.querySelector("button")?.textContent).toBe("New session");
  expect(container.querySelector('main [role="alert"]')).toBeNull();
  expect(deletionToast()).toBeNull();
  expect(api.deleteSession).not.toHaveBeenCalled();
  expect(api.createSession).not.toHaveBeenCalled();
});

it("clears a failed deletion notice once the same session is deleted in another window", async () => {
  vi.mocked(api.deleteSession).mockRejectedValue(new api.AssistantApiError("stop_unconfirmed", "Provider stop was not confirmed.", 503));
  await renderDeletion();
  await openDelete();
  expect(deletionToast()?.textContent).toContain("Provider stop was not confirmed.");
  await act(async () => emit({ type: "session_deleted", seq: 2, ts: "" }));
  expect(deletionToast()).toBeNull();
});

it.each(["deleted", "retained", "unavailable", "route missing"])("reconciles a lost non-active deletion response with a %s target session", async outcome => {
  const other = { ...record, id: "other-session", title: "Other conversation" };
  vi.mocked(api.listSessions).mockResolvedValue([record, other]);
  vi.mocked(api.deleteSession).mockRejectedValue(new Error("Lost deletion response"));
  localStorage.setItem("hosty.assistant.draft.other-session", "Other retained draft");
  await renderDeletion();
  expect(api.streamEvents).toHaveBeenCalledTimes(1);
  expect(api.streamEvents).toHaveBeenCalledWith(record.id, expect.any(Function), expect.any(AbortSignal), expect.any(Function), { after: 0, recent: "turn" });
  const missing = new api.AssistantApiError("session_not_found", "Session not found.", 404);
  vi.mocked(api.getSession).mockResolvedValue(other);
  if (outcome === "deleted") vi.mocked(api.getSession).mockRejectedValue(missing);
  if (outcome === "unavailable") vi.mocked(api.getSession).mockRejectedValue(new Error("Session lookup unavailable"));
  if (outcome === "route missing") vi.mocked(api.getSession).mockRejectedValue(new api.AssistantApiError("not_found", "Unknown route.", 404));
  await openDelete("Other conversation");
  expect(api.getSession).toHaveBeenCalledWith(other.id, expect.any(AbortSignal));
  expect(api.listSessions).toHaveBeenCalledTimes(1);
  expect(input().value).toBe("My retained draft");
  expect(localStorage.getItem(WORK_SELECTION_STORAGE_KEY)).toBe(JSON.stringify({ sessionId: record.id }));
  expect(window.location.search).toBe("?session=session-one");
  if (outcome === "deleted") {
    expect(button("Delete Other conversation")).toBeNull();
    expect(localStorage.getItem("hosty.assistant.draft.other-session")).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).not.toContain("Lost deletion response");
  } else {
    expect(button("Delete Other conversation")).not.toBeNull();
    expect(localStorage.getItem("hosty.assistant.draft.other-session")).toBe("Other retained draft");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(deletionToast()?.textContent).toContain("Lost deletion response");
    expect(container.querySelector('nav[aria-label="Sessions"] [role="alert"]')).toBeNull();
    vi.mocked(api.deleteSession).mockRejectedValue(new Error("Request failed (404)."));
    vi.mocked(api.getSession).mockRejectedValue(missing);
    await openDelete("Other conversation");
    expect(button("Delete Other conversation")).toBeNull();
    expect(deletionToast()).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(input().value).toBe("My retained draft");
  }
});

const navigationTitles = () => [...container.querySelectorAll('nav[aria-label="Sessions"] button span.block[title]')].map(node => node.textContent);

it.each(["empty", "populated"])("waits for the initial Sessions response before showing the %s list", async outcome => {
  const listing = Promise.withResolvers<api.AssistantSession[]>();
  vi.mocked(api.listSessions).mockReturnValueOnce(listing.promise);
  window.history.replaceState({}, "", "/chats");
  await act(async () => root.render(<ChatsPage />));

  const navigation = container.querySelector('nav[aria-label="Sessions"]')!;
  const emptyMessage = "Start a new session or create an app.";
  expect(navigation.querySelector('[role="status"]')?.textContent).toContain("Loading sessions");
  expect(navigation.textContent).not.toContain(emptyMessage);
  expect(navigation.querySelector("h1")?.textContent).not.toContain("0");

  const rows = outcome === "empty" ? [] : [record];
  await act(async () => listing.resolve(rows));
  expect(navigation.textContent).not.toContain("Loading sessions");
  expect(navigation.querySelector("h1")?.textContent).toContain(String(rows.length));
  expect(navigationTitles()).toEqual(rows.map(row => row.title));
  expect(navigation.textContent?.includes(emptyMessage)).toBe(outcome === "empty");
});

it("keeps a failed initial Sessions request distinct from an empty response on recovery", async () => {
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    vi.mocked(api.listSessions).mockRejectedValue(new Error("Session directory unavailable"));
    window.history.replaceState({}, "", "/chats");
    await act(async () => root.render(<ChatsPage />));
    const navigation = container.querySelector('nav[aria-label="Sessions"]')!;
    expect(navigation.textContent).not.toContain("Loading sessions");
    expect(navigation.textContent).not.toContain("Start a new session or create an app.");

    vi.mocked(api.listSessions).mockResolvedValue([]);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(navigation.textContent).toContain("Start a new session or create an app.");
  } finally { visible.mockRestore(); }
});

it.each(["cached", "unavailable"])("opens compact history while refreshing a previously %s list", async previous => {
  localStorage.setItem("hosty.assistant.session", record.id);
  if (previous === "unavailable") vi.mocked(api.listSessions).mockRejectedValueOnce(new Error("Offline"));
  await render();

  const refresh = Promise.withResolvers<api.AssistantSession[]>();
  const refreshList = vi.fn(() => refresh.promise);
  vi.mocked(api.listSessions).mockImplementation(refreshList);
  await act(async () => button("Session history")!.click());
  expect(container.textContent).not.toContain("No sessions yet");
  if (previous === "cached") expect(button("Rename Conversation")).not.toBeNull();
  else expect([...container.querySelectorAll('[role="status"]')].some(node => node.textContent?.includes("Loading sessions"))).toBe(true);

  await act(async () => button("Back to conversation")!.click());
  await act(async () => button("Session history")!.click());
  expect(refreshList).toHaveBeenCalledOnce();
  expect(container.textContent).not.toContain("No sessions yet");

  await act(async () => refresh.resolve([]));
  expect(container.textContent).toContain("No sessions yet");
  expect(container.textContent).not.toContain("Loading sessions");
  expect(button("Rename Conversation")).toBeNull();
});

it("updates an untitled chat header from the first live message without reopening the conversation", async () => {
  record = { ...record, title: null, lastEventSeq: 0, updatedAt: "2026-11-13T10:00:00Z" };
  vi.mocked(api.listSessions).mockResolvedValue([record]);
  await renderDeletion(); expect(container.querySelector("#workspace-chat h1")?.textContent).toBe("Untitled session");
  const calls = vi.mocked(api.getSession).mock.calls.length;
  vi.mocked(api.getSession).mockResolvedValue({ ...record, title: "List installed applications", lastEventSeq: 1, updatedAt: "2026-11-13T10:01:00Z" });
  await act(async () => emit({ type: "user_message", text: "List installed applications", seq: 1, ts: "2026-11-13T10:01:00Z" }));
  expect(container.querySelector("#workspace-chat h1")?.textContent).toBe("List installed applications");
  expect(navigationTitles()).toContain("List installed applications");
  expect(api.getSession).toHaveBeenCalledTimes(calls + 1); expect(api.streamEvents).toHaveBeenCalledOnce();
  expect(input().value).toBe("My retained draft");
});

it("uses accepted inventory title metadata in the header without another detail request", async () => {
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    record = { ...record, title: null, lastEventSeq: 1, updatedAt: "2026-11-13T10:00:00Z" };
    vi.mocked(api.listSessions).mockResolvedValue([record]); await renderDeletion();
    const calls = vi.mocked(api.getSession).mock.calls.length;
    vi.mocked(api.listSessions).mockResolvedValue([{ ...record, title: "Named in another window", updatedAt: "2026-11-13T10:01:00Z" }]);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(navigationTitles()).toContain("Named in another window");
    expect(container.querySelector("#workspace-chat h1")?.textContent).toBe("Named in another window");
    await act(async () => emit({ type: "session_status", status: "running", seq: 2, ts: "2026-11-13T10:02:00Z" }));
    expect(container.querySelector("#workspace-chat h1")?.textContent).toBe("Named in another window");
    expect(navigationTitles()).toContain("Named in another window");
    expect(api.getSession).toHaveBeenCalledTimes(calls); expect(input().value).toBe("My retained draft");
  } finally { visible.mockRestore(); }
});

it("keeps a manual title when an older first-message detail reply arrives at the same revision and timestamp", async () => {
  record = { ...record, title: null, lastEventSeq: 0, updatedAt: "2026-11-13T10:00:00Z" };
  vi.mocked(api.listSessions).mockResolvedValue([record]); await renderDeletion();
  let oldReply!: (value: api.AssistantSession) => void;
  vi.mocked(api.getSession).mockImplementationOnce(() => new Promise(resolve => { oldReply = resolve; }));
  await act(async () => emit({ type: "user_message", text: "Generated name", seq: 1, ts: "2026-11-13T10:01:00Z" }));
  const current = { ...record, lastEventSeq: 1, updatedAt: "2026-11-13T10:01:00Z" };
  vi.mocked(api.renameSession).mockResolvedValue({ ...current, title: "My manual title" });
  await act(async () => button("Rename session")!.click());
  const title = container.querySelector<HTMLInputElement>('input[aria-label="Session title"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "My manual title"); title.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => title.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(container.querySelector("#workspace-chat h1")?.textContent).toBe("My manual title");
  await act(async () => oldReply({ ...current, title: "Generated name" }));
  expect(container.querySelector("#workspace-chat h1")?.textContent).toBe("My manual title");
  expect(navigationTitles()).toContain("My manual title");
});

it("does not apply a late title detail reply to a newly selected chat", async () => {
  record = { ...record, title: null, lastEventSeq: 0, updatedAt: "2026-11-13T10:00:00Z" };
  const other = { ...record, id: "other-chat", title: "Other conversation" };
  vi.mocked(api.listSessions).mockResolvedValue([record, other]);
  vi.mocked(api.getSession).mockImplementation(async id => id === other.id ? other : record);
  await renderDeletion(); let oldReply!: (value: api.AssistantSession) => void;
  vi.mocked(api.getSession).mockImplementationOnce(() => new Promise(resolve => { oldReply = resolve; }));
  await act(async () => emit({ type: "user_message", text: "First chat name", seq: 1, ts: "2026-11-13T10:01:00Z" }));
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('nav button')].find(item => item.textContent?.startsWith(other.title))!.click());
  await act(async () => oldReply({ ...record, title: "First chat name", lastEventSeq: 1, updatedAt: "2026-11-13T10:01:00Z" }));
  expect(container.querySelector("#workspace-chat h1")?.textContent).toBe("Other conversation");
  expect(window.location.search).toBe("?session=other-chat");
});

it("preserves a newer inventory title against a delayed local rename and later status updates", async () => {
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    record = { ...record, lastEventSeq: 1, updatedAt: "2026-11-13T10:00:00Z" };
    vi.mocked(api.listSessions).mockResolvedValue([record]); await renderDeletion();
    let renameReply!: (value: api.AssistantSession) => void;
    vi.mocked(api.renameSession).mockImplementation(() => new Promise(resolve => { renameReply = resolve; }));
    await act(async () => button("Rename session")!.click());
    const title = container.querySelector<HTMLInputElement>('input[aria-label="Session title"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "Delayed local name"); title.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => title.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const external = { ...record, title: "Newer external name", updatedAt: "2026-11-13T10:02:00Z" };
    vi.mocked(api.listSessions).mockResolvedValue([external]);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(container.querySelector("#workspace-chat h1")?.textContent).toBe(external.title);
    await act(async () => emit({ type: "session_status", status: "running", seq: 2, ts: "2026-11-13T10:03:00Z" }));
    await act(async () => renameReply({ ...record, title: "Delayed local name", updatedAt: "2026-11-13T10:01:00Z" }));
    expect(container.querySelector("#workspace-chat h1")?.textContent).toBe(external.title);
    expect(navigationTitles()).toContain(external.title); expect(navigationTitles()).not.toContain("Delayed local name");
    await act(async () => emit({ type: "session_status", status: "awaiting_question", seq: 3, ts: "2026-11-13T10:04:00Z" }));
    expect(container.querySelector("#workspace-chat h1")?.textContent).toBe(external.title);
    expect(input().value).toBe("My retained draft");
  } finally { visible.mockRestore(); }
});

const renderPromptOrder = async () => {
  record = { ...record, appIds: ["one"], appContextRevision: 1, updatedAt: "2026-10-18T10:00:00Z", lastUserPromptAt: "2026-10-18T10:00:00Z" };
  const newer = { ...record, id: "newer", title: "Newer conversation", updatedAt: "2026-10-18T11:00:00Z", lastUserPromptAt: "2026-10-18T11:00:00Z" };
  vi.mocked(api.listSessions).mockResolvedValue([record, newer]);
  vi.mocked(api.getSession).mockImplementation(async id => id === newer.id ? newer : record);
  await renderDeletion();
  expect(navigationTitles()).toEqual(["Newer conversation", "Conversation"]);
};
it("keeps prompt order when switching chats", async () => {
  await renderPromptOrder();
  expect(container.querySelector('button[aria-label^="Autonomy:"]')).toBeNull();
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('nav button')].find(item => item.textContent?.startsWith("Newer conversation"))!.click());
  expect(navigationTitles()).toEqual(["Newer conversation", "Conversation"]);
});
it.each(["session_provider_changed", "app_context_changed"])("keeps prompt order during %s and replay", async type => {
  await renderPromptOrder();
  vi.mocked(api.getSession).mockResolvedValue({ ...record, updatedAt: "2026-10-18T12:00:00Z" });
  await act(async () => emit({ type, seq: 3, ts: "2026-10-18T12:00:00Z", appIds: ["one"], appContextRevision: 2 }));
  expect(navigationTitles()).toEqual(["Newer conversation", "Conversation"]);
  vi.mocked(api.getSession).mockResolvedValue({ ...record, updatedAt: "2026-10-18T10:30:00Z" });
  await act(async () => emit({ type, seq: 1, ts: "2026-10-18T10:30:00Z", appIds: ["one"], appContextRevision: 1 }));
  expect(navigationTitles()).toEqual(["Newer conversation", "Conversation"]);
});

it("uses provider change activity when the record refresh fails", async () => {
  const type = "session_provider_changed";
  await renderPromptOrder();
  vi.mocked(api.getSession).mockRejectedValue(new Error("Record refresh unavailable"));
  const settings = { connectionId: "new-provider", connectionRevision: 2, harnessKind: "claude", providerLocked: false };
  await act(async () => emit({ type, seq: 3, ts: "2026-10-18T12:00:00Z", ...settings }));
  expect(navigationTitles()).toEqual(["Newer conversation", "Conversation"]);
  await openSettings();
  expect(button("Provider: claude")).not.toBeNull();
  await act(async () => emit({ type, seq: 1, ts: "2026-10-18T10:30:00Z", connectionId: "old-provider", connectionRevision: 1, harnessKind: "codex", providerLocked: false }));
  await openSettings();
  expect(button("Provider: claude")).not.toBeNull();
  expect(input().value).toBe("My retained draft");
});

it.each(["user_message", "session_message_queue"])("promotes a chat only when %s carries a newer prompt timestamp", async type => {
  await renderPromptOrder();
  await act(async () => emit({ type, seq: 2, ts: "2026-10-18T13:00:00Z", text: "Saved continuation" }));
  await act(async () => emit({ type, seq: 3, ts: "2026-10-18T13:01:00Z", lastUserPromptAt: "2026-10-18T10:30:00Z", text: "Earlier queued prompt" }));
  expect(navigationTitles()).toEqual(["Newer conversation", "Conversation"]);
  await act(async () => emit({ type, seq: 4, ts: "2026-10-18T13:02:00Z", lastUserPromptAt: "2026-10-18T12:00:00Z", text: "New prompt" }));
  expect(navigationTitles()).toEqual(["Conversation", "Newer conversation"]);
  vi.mocked(api.getSession).mockResolvedValue({ ...record, lastEventSeq: 5, updatedAt: "2026-10-18T13:03:00Z", connectionId: "new-provider", connectionRevision: 2, harnessKind: "claude", providerLocked: false });
  await act(async () => emit({ type: "session_provider_changed", seq: 5, ts: "2026-10-18T13:03:00Z", connectionId: "new-provider", connectionRevision: 2, harnessKind: "claude", providerLocked: false }));
  await act(async () => emit({ type, seq: 3, ts: "2026-10-18T13:01:00Z", lastUserPromptAt: "2026-10-18T10:30:00Z", text: "Earlier queued prompt" }));
  expect(navigationTitles()).toEqual(["Conversation", "Newer conversation"]);
});

it("retains a prompt observed on the stream when switching to a stale session detail", async () => {
  await renderPromptOrder();
  await act(async () => emit({ type: "user_message", seq: 2, ts: "2026-10-18T12:00:00Z", lastUserPromptAt: "2026-10-18T12:00:00Z", text: "New prompt" }));
  expect(navigationTitles()).toEqual(["Conversation", "Newer conversation"]);
  const pick = (title: string) => act(async () => [...container.querySelectorAll<HTMLButtonElement>('nav button')].find(item => item.textContent?.startsWith(title))!.click());
  await pick("Newer conversation");
  await pick("Conversation");
  expect(navigationTitles()).toEqual(["Conversation", "Newer conversation"]);
});

it("refreshes non-selected running sessions through waiting and completion without losing the selected draft", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    record = { ...record, appIds: ["one"], updatedAt: "2026-10-18T11:00:00Z", lastUserPromptAt: "2026-10-18T11:00:00Z" };
    const other = { ...record, id: "background", title: "Background work", status: "running", updatedAt: "2026-10-18T10:00:00Z", lastUserPromptAt: "2026-10-18T10:00:00Z" };
    vi.mocked(api.listSessions).mockResolvedValue([record, other]);
    await renderDeletion();
    expect(navigationTitles()).toEqual(["Conversation", "Background work"]);
    let refresh!: (rows: api.AssistantSession[]) => void;
    vi.mocked(api.listSessions).mockImplementationOnce(() => new Promise(resolve => { refresh = resolve; }));
    await act(async () => { vi.advanceTimersByTime(5000); });
    await act(async () => emit({ type: "session_status", seq: 2, ts: "2026-10-18T11:30:00Z", status: "running" }));
    await act(async () => refresh([record, { ...other, status: "awaiting_approval", updatedAt: "2026-10-18T12:00:00Z" }]));
    expect(navigationTitles()).toEqual(["Conversation", "Background work"]);
    expect(container.querySelector('[aria-label="Needs attention"]')).not.toBeNull();
    vi.mocked(api.listSessions).mockResolvedValue([record, { ...other, status: "idle", updatedAt: "2026-10-18T13:00:00Z" }]);
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(container.querySelector('[aria-label="Needs attention"]')).toBeNull();
    const calls = vi.mocked(api.listSessions).mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(15000); });
    expect(api.listSessions).toHaveBeenCalledTimes(calls);
    vi.mocked(api.listSessions).mockResolvedValue([record, { ...other, status: "running", updatedAt: "2026-10-18T14:00:00Z" }]);
    await act(async () => { vi.advanceTimersByTime(15000); });
    expect(api.listSessions).toHaveBeenCalledTimes(calls + 1);
    expect(container.querySelector('[aria-label="Working"]')).not.toBeNull();
    expect(navigationTitles()).toEqual(["Conversation", "Background work"]);
    vi.mocked(api.listSessions).mockResolvedValue([record, { ...other, status: "running", updatedAt: "2026-10-18T14:00:00Z", lastUserPromptAt: "2026-10-18T14:05:00Z" }]);
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(api.listSessions).toHaveBeenCalledTimes(calls + 2);
    expect(navigationTitles()).toEqual(["Background work", "Conversation"]);
    expect(input().value).toBe("My retained draft");
    expect(window.location.search).toBe("?session=session-one");
  } finally { visible.mockRestore(); vi.useRealTimers(); }
});

it("pauses hidden list refreshes and rejects a snapshot overtaken by session deletion", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  try {
    const other = { ...record, id: "background", title: "Background work", status: "running" };
    vi.mocked(api.listSessions).mockResolvedValue([record, other]);
    await renderDeletion();
    await act(async () => { vi.advanceTimersByTime(15000); window.dispatchEvent(new Event("focus")); });
    expect(api.listSessions).toHaveBeenCalledTimes(1);
    let finish!: (sessions: api.AssistantSession[]) => void;
    vi.mocked(api.listSessions).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    visible.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => { vi.advanceTimersByTime(10000); window.dispatchEvent(new Event("focus")); });
    expect(api.listSessions).toHaveBeenCalledTimes(2);
    vi.mocked(api.deleteSession).mockResolvedValue(undefined);
    await openDelete("Background work");
    await act(async () => finish([record, other]));
    expect(button("Delete Background work")).toBeNull();
    expect(input().value).toBe("My retained draft");
    vi.mocked(api.listSessions).mockRejectedValue(new Error("Temporary outage"));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(input().value).toBe("My retained draft");
    vi.mocked(api.listSessions).mockResolvedValue([record, { ...other, status: "idle" }]);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(button("Delete Background work")).not.toBeNull();
  } finally { visible.mockRestore(); vi.useRealTimers(); }
});

it("ignores a settings fetch overtaken by a later event even when both share a timestamp", async () => {
  await renderPromptOrder();
  let oldReply!: (value: api.AssistantSession) => void;
  vi.mocked(api.getSession).mockImplementationOnce(() => new Promise(resolve => { oldReply = resolve; }));
  await act(async () => emit({ type: "session_provider_changed", seq: 2, ts: "2026-10-18T12:00:00Z", connectionId: "old-provider", connectionRevision: 1, harnessKind: "codex", providerLocked: false }));
  vi.mocked(api.getSession).mockResolvedValue({ ...record, updatedAt: "2026-10-18T12:00:00Z", connectionId: "new-provider", connectionRevision: 2, harnessKind: "claude", providerLocked: false });
  await act(async () => emit({ type: "session_provider_changed", seq: 3, ts: "2026-10-18T12:00:00Z", connectionId: "new-provider", connectionRevision: 2, harnessKind: "claude", providerLocked: false }));
  await act(async () => oldReply({ ...record, updatedAt: "2026-10-18T12:00:00Z", connectionId: "old-provider", connectionRevision: 1, harnessKind: "codex", providerLocked: false }));
  await openSettings();
  expect(button("Provider: claude")).not.toBeNull();
});

it("does not let a late rename response overwrite settings at the same timestamp", async () => {
  record = { ...record, lastEventSeq: 1, updatedAt: "2026-10-18T10:00:00Z" };
  await render();
  await act(async () => button("Session history")!.click());
  await act(async () => button("Rename Conversation")!.click());
  let renameReply!: (value: api.AssistantSession) => void;
  vi.mocked(api.renameSession).mockImplementation(() => new Promise(resolve => { renameReply = resolve; }));
  await act(async () => container.querySelector<HTMLInputElement>('input[placeholder="Name this session…"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  vi.mocked(api.getSession).mockRejectedValue(new Error("Refresh unavailable"));
  await act(async () => emit({ type: "session_provider_changed", seq: 3, ts: "2026-10-18T12:00:00Z", connectionId: "new-provider", connectionRevision: 2, harnessKind: "claude", providerLocked: false }));
  await act(async () => renameReply({ ...record, title: "Renamed", lastEventSeq: 2, updatedAt: "2026-10-18T12:00:00Z", connectionId: "old-provider", connectionRevision: 1, harnessKind: "codex", providerLocked: false }));
  expect(button("Rename Renamed")).not.toBeNull();
  await act(async () => button("Back to conversation")!.click());
  await openSettings();
  expect(button("Provider: claude")).not.toBeNull();
  await act(async () => emit({ type: "session_provider_changed", seq: 2, ts: "2026-10-18T12:00:00Z", connectionId: "old-provider", connectionRevision: 1, harnessKind: "codex", providerLocked: false }));
  await openSettings();
  expect(button("Provider: claude")).not.toBeNull();
});

it("retains a status event sequence against a late same-time rename after switching away", async () => {
  record = { ...record, lastEventSeq: 1, updatedAt: "2026-10-18T10:00:00Z" };
  const other = { ...record, id: "other", title: "Other conversation" };
  vi.mocked(api.listSessions).mockResolvedValue([record, other]);
  vi.mocked(api.getSession).mockImplementation(async id => id === other.id ? other : record);
  await render();
  await act(async () => button("Session history")!.click());
  await act(async () => button("Rename Conversation")!.click());
  let renameReply!: (value: api.AssistantSession) => void;
  vi.mocked(api.renameSession).mockImplementation(() => new Promise(resolve => { renameReply = resolve; }));
  await act(async () => container.querySelector<HTMLInputElement>('input[placeholder="Name this session…"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await act(async () => emit({ type: "session_status", seq: 3, ts: "2026-10-18T12:00:00Z", status: "awaiting_question" }));
  await act(async () => renameReply({ ...record, lastEventSeq: 2, updatedAt: "2026-10-18T12:00:00Z", status: "idle" }));
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.startsWith("Other conversation"))!.click());
  vi.mocked(api.listSessions).mockRejectedValue(new Error("Offline"));
  await act(async () => button("Session history")!.click());
  const row = [...container.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.startsWith("Conversation"));
  expect(row?.textContent).toContain("waiting for you");
});

it("keeps current busy controls while historical status chunks replay", async () => {
  record.status = "awaiting_approval";
  record.lastEventSeq = 10;
  await render();
  await type("keep this draft");
  await act(async () => connection("reconnecting"));
  for (const value of ["idle", "running", "cancelled"]) {
    await act(async () => emit({ type: "session_status", seq: 2, ts: "", status: value, historical: true }));
    expect(button("Stop")).not.toBeNull();
    expect(api.postMessage).not.toHaveBeenCalled();
    expect(queueApi.commandMessageQueue).not.toHaveBeenCalled();
    expect(input().value).toBe("keep this draft");
  }
  await act(async () => {
    emit({ type: "session_status", seq: 10, ts: "", status: "awaiting_approval" });
    connection("connected");
  });
  expect(button("Stop")).not.toBeNull();
  await submit(); expectQueued("keep this draft");
});

it("preserves an unsent draft and attachments while agent context changes replay after reconnect", async () => {
  record = { ...record, appIds: [], appContextRevision: 0,
    handoffDraft: { text: "Inspect image", attachments: [{ name: "image.png", size: 8 }] } };
  window.history.replaceState({}, "", "/assistant?session=session-one");
  await render(); await type("My unsent draft");
  await act(async () => connection("reconnecting"));
  record = { ...record, appIds: ["notes"], appContextRevision: 1 };
  await act(async () => {
    emit({ type: "app_context_changed", seq: 4, ts: "2026-10-26T12:00:00Z",
      origin: "agent", actor: "admin", appIds: ["notes"], appContextRevision: 1 });
    connection("connected");
  });
  expect(input().value).toBe("My unsent draft");
  expect(container.textContent).toContain("image.png");
  expect(container.textContent).toContain("Assistant updated app context: notes");
  expect(api.postMessage).not.toHaveBeenCalled();
  await act(async () => emit({ type: "app_context_changed", seq: 3, ts: "2026-10-26T11:00:00Z",
    origin: "agent", appIds: [], appContextRevision: 0 }));
  expect(input().value).toBe("My unsent draft");
  expect(localStorage.getItem("hosty.assistant.draft.session-one")).toBe("My unsent draft");
});


it("keeps one set of execution controls when creating consecutive profile-enabled sessions", async () => {
  record.profileLocked = false;
  record.providerLocked = false;
  record.connectionId = "codex";
  record.connectionRevision = 1;
  await render();
  for (const id of ["second-session", "third-session"]) {
    vi.mocked(api.createSession).mockResolvedValue({ ...record, id });
    await act(async () => button("New session")!.click());
    expect(container.querySelectorAll('button[aria-label^="Agent settings:"]')).toHaveLength(1);
    expect(container.querySelectorAll('button[aria-label="Model"], button[aria-label="Agent profile"]')).toHaveLength(0);
    await openSettings();
    expect(document.querySelectorAll('button[aria-label="Model"]')).toHaveLength(1);
    expect(document.querySelectorAll('[aria-label="Chat provider"]')).toHaveLength(1);
  }
});


it("applies a profile refresh whose saved timestamp precedes its notification", async () => {
  record.profileLocked = false;
  record.selectionRevision = 0;
  record.updatedAt = "2026-10-26T12:00:00.000Z";
  await render();
  const profile = { id: "reviewer", revision: 1, name: "Reviewer", description: "Reviews code", instructions: "Review only",
    connectionId: "codex", model: "review-model", reasoningEffort: "high", skillIds: ["code-review"] };
  vi.mocked(api.getSessionModels).mockResolvedValue({ revision: "catalog", models: [
    { id: "review-model", label: "Review model", efforts: [{ id: "high", label: "High" }] },
  ] });
  vi.mocked(api.getSession).mockResolvedValue({ ...record, agentProfile: profile, connectionId: "codex", connectionRevision: 1,
    executionSelection: { model: profile.model, reasoningEffort: profile.reasoningEffort }, selectionRevision: 1,
    lastEventSeq: 2, updatedAt: "2026-10-26T12:00:01.000Z" });
  await act(async () => emit({ type: "session_profile_changed", profileId: profile.id, revision: 1, seq: 2, ts: "2026-10-26T12:00:01.005Z" }));
  await openSettings();
  expect(currentProfile()?.textContent).toBe("Reviewer");
  await openSettings();
  expect(button("Model")?.textContent).toBe("Review model");
  expect(effortLabel()?.textContent).toBe("High");
  await type("Review this snippet"); await submit();
  expectQueued("Review this snippet");
});


it("retains the newer model while one replacement waits for a delayed profile read", async () => {
  record.profileLocked = false;
  record.connectionId = "codex";
  record.selectionRevision = 0;
  record.updatedAt = "2026-10-26T12:00:00.000Z";
  vi.mocked(api.getSessionModels).mockResolvedValue({ revision: "catalog", models: [
    { id: "old-model", label: "Old model", efforts: [] },
    { id: "new-model", label: "New model", efforts: [{ id: "high", label: "High" }] },
  ] });
  await render(); await type("Retained review request");
  const profile = { id: "reviewer", revision: 1, name: "Reviewer", description: "Reviews code", instructions: "Review only",
    connectionId: "codex", model: "old-model", reasoningEffort: null, skillIds: ["code-review"] };
  const stale = { ...record, agentProfile: profile, selectionRevision: 1, lastEventSeq: 2,
    updatedAt: "2026-10-26T12:00:01.000Z", executionSelection: { model: "old-model", reasoningEffort: null } };
  const latest = { ...stale, selectionRevision: 2, lastEventSeq: 3, updatedAt: "2026-10-26T12:00:02.000Z",
    executionSelection: { model: "new-model", reasoningEffort: "high" } };
  let releaseStale!: (value: api.AssistantSession) => void;
  let releaseLatest: ((value: api.AssistantSession) => void) | undefined;
  vi.mocked(api.getSession).mockImplementationOnce(() => new Promise(resolve => { releaseStale = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { releaseLatest = resolve; }));
  await act(async () => emit({ type: "session_profile_changed", profileId: profile.id, revision: 1, seq: 2, ts: "2026-10-26T12:00:01.005Z" }));
  await act(async () => emit({ type: "model_selection_changed", revision: 2, selection: latest.executionSelection, seq: 3, ts: latest.updatedAt }));
  await openSettings();
  expect(button("Model")?.textContent).toBe("New model");
  expect(releaseLatest).toBeUndefined();
  await act(async () => releaseStale(stale));
  expect(releaseLatest).toBeDefined();
  await act(async () => releaseLatest!(latest));
  await openSettings();
  expect(button("Model")?.textContent).toBe("New model");
  expect(effortLabel()?.textContent).toBe("High");
  await openSettings();
  expect(currentProfile()?.textContent).toBe("Reviewer");
  expect(input().value).toBe("Retained review request");
  await submit();
  expectQueued("Retained review request");
});


it("does not let a delayed profile mutation response replace a newer model event", async () => {
  record.profileLocked = false;
  record.connectionId = "codex";
  record.selectionRevision = 0;
  record.updatedAt = "2026-10-26T12:00:00.000Z";
  const profile = { id: "reviewer", revision: 1, name: "Reviewer", description: "Reviews code", instructions: "Review only",
    connectionId: "codex", model: "old-model", reasoningEffort: null, skillIds: [] };
  vi.mocked(profilesApi.listProfiles).mockResolvedValue({ revision: 1, defaultId: null, profiles: [profile] });
  vi.mocked(api.getSessionModels).mockResolvedValue({ revision: "catalog", models: [
    { id: "old-model", label: "Old model", efforts: [] }, { id: "new-model", label: "New model", efforts: [] },
  ] });
  await render();
  let finishSave!: (value: api.AssistantSession) => void;
  let finishRefresh!: (value: api.AssistantSession) => void;
  vi.mocked(profilesApi.selectSessionProfile).mockImplementation(() => new Promise(resolve => { finishSave = resolve; }));
  vi.mocked(api.getSession).mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
  await openSettings();
  await act(async () => button("Agent profile")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent?.startsWith("Reviewer"))!.click());
  const saved = { ...record, agentProfile: profile, selectionRevision: 1, lastEventSeq: 2,
    updatedAt: "2026-10-26T12:00:01.000Z", executionSelection: { model: "old-model", reasoningEffort: null } };
  const latest = { ...saved, selectionRevision: 2, lastEventSeq: 3, updatedAt: "2026-10-26T12:00:02.000Z",
    executionSelection: { model: "new-model", reasoningEffort: null } };
  await act(async () => emit({ type: "model_selection_changed", revision: 2, selection: latest.executionSelection, seq: 3, ts: latest.updatedAt }));
  await act(async () => finishSave(saved));
  await openSettings();
  expect(button("Model")?.textContent).toBe("New model");
  await act(async () => finishRefresh(latest));
  await openSettings();
  expect(currentProfile()?.textContent).toBe("Reviewer");
  await openSettings();
  expect(button("Model")?.textContent).toBe("New model");
  await type("Review after the concurrent update"); await submit();
  expectQueued("Review after the concurrent update");
});


it.each(["session_status", "app_context_changed"])("refreshes complete settings when %s overtakes a profile read", async eventType => {
  record.profileLocked = false;
  record.providerLocked = false;
  record.connectionId = "old-account";
  record.selectionRevision = 0;
  record.updatedAt = "2026-10-26T12:00:00.000Z";
  vi.mocked(api.getSessionModels).mockResolvedValue({ revision: "catalog", models: [
    { id: "new-model", label: "New model", efforts: [{ id: "high", label: "High" }] },
  ] });
  await render(); await type("Retained review request");
  const profile = { id: "reviewer", revision: 1, name: "Reviewer", description: "Reviews code", instructions: "Review only",
    connectionId: "codex", model: "new-model", reasoningEffort: "high", skillIds: [] };
  const snapshot = { ...record, agentProfile: profile, connectionId: "codex", connectionRevision: 1, harnessKind: "codex" as const,
    selectionRevision: 2, lastEventSeq: 3, updatedAt: "2026-10-26T12:00:02.000Z",
    executionSelection: { model: "new-model", reasoningEffort: "high" } };
  const responses: Array<(value: api.AssistantSession) => void> = [];
  vi.mocked(api.getSession).mockImplementation(() => new Promise(resolve => { responses.push(resolve); }));
  await act(async () => emit({ type: "session_profile_changed", revision: 1, seq: 2, ts: "2026-10-26T12:00:01.000Z" }));
  await act(async () => emit({ type: "model_selection_changed", revision: 2, selection: snapshot.executionSelection, seq: 3, ts: snapshot.updatedAt }));
  if (eventType === "session_status") {
    await act(async () => emit({ type: "user_message", text: "Sent from the other tab", seq: 4, ts: "2026-10-26T12:00:03.000Z" }));
  }
  await act(async () => emit({ type: eventType, status: "running", appIds: ["notes"], appContextRevision: 1,
    seq: 5, ts: "2026-10-26T12:00:04.000Z" }));
  const refreshed = { ...snapshot, lastEventSeq: 5, updatedAt: "2026-10-26T12:00:04.000Z",
    ...(eventType === "session_status" ? { status: "running", profileLocked: true, providerLocked: true }
      : { appIds: ["notes"], appContextRevision: 1 }) };
  expect(responses).toHaveLength(1);
  await act(async () => responses[0]!(snapshot));
  expect(responses).toHaveLength(2);
  await act(async () => responses[1]!(refreshed));
  await openSettings();
  expect(currentProfile()?.textContent).toBe("Reviewer");
  expect(currentProvider()).not.toBeNull();
  await openSettings();
  expect(button("Model")?.textContent).toBe("New model");
  expect(input().value).toBe("Retained review request");
  if (eventType === "session_status") {
    expect(button("Agent profile")).toBeNull();
    expect(currentProfile()).not.toBeNull();
    expect(button("Model")?.disabled).toBe(true);
  } else {
    await submit();
    expectQueued("Retained review request");
  }
  const readsAfterSettlement = vi.mocked(api.getSession).mock.calls.length;
  await act(async () => emit({ type: "session_status", status: "idle", seq: 6, ts: "2026-10-26T12:00:05.000Z" }));
  expect(api.getSession).toHaveBeenCalledTimes(readsAfterSettlement);
});


it("keeps admission locks when a delayed profile save arrives before the status event", async () => {
  record.profileLocked = false;
  record.providerLocked = false;
  record.connectionId = "codex";
  record.selectionRevision = 0;
  const profile = { id: "reviewer", revision: 1, name: "Reviewer", description: "Reviews code", instructions: "Review only",
    connectionId: "codex", model: null, reasoningEffort: null, skillIds: [] };
  vi.mocked(profilesApi.listProfiles).mockResolvedValue({ revision: 1, defaultId: null, profiles: [profile] });
  await render();
  let finishSave!: (value: api.AssistantSession) => void;
  vi.mocked(profilesApi.selectSessionProfile).mockImplementation(() => new Promise(resolve => { finishSave = resolve; }));
  await openSettings();
  await act(async () => button("Agent profile")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent?.startsWith("Reviewer"))!.click());
  await act(async () => emit({ type: "user_message", text: "Sent from the other tab", seq: 3, ts: "2026-10-26T12:00:02.000Z" }));
  await act(async () => finishSave({ ...record, agentProfile: profile, selectionRevision: 1, lastEventSeq: 2,
    updatedAt: "2026-10-26T12:00:01.000Z" }));
  await openSettings();
  expect(currentProfile()?.textContent).toBe("Reviewer");
  expect(button("Agent profile")).toBeNull();
    expect(currentProfile()).not.toBeNull();
  expect(document.querySelector('[aria-label="Chat provider"] button')).toBeNull();
  expect(currentProvider()).not.toBeNull();
});

const suggestionEvent = (extra: Partial<api.AssistantEvent> = {}): api.AssistantEvent => ({ type: "prompt_suggestion_created", seq: 2, ts: "", suggestionId: "suggestion-one",
  sessionId: "session-one", userId: "owner", attemptId: "attempt1", answerSeq: 1, text: "Review @app literally", ...extra });
const enableSuggestions = () => {
  record.createdBy = "owner"; vi.mocked(api.getSuggestionPreference).mockResolvedValue({ enabled: true, revision: 0 });
  vi.mocked(api.getPromptSuggestions).mockResolvedValue([]);
  vi.mocked(api.resolvePromptSuggestion).mockImplementation(async (_sessionId, suggestionId, input) => ({
    suggestionId, sessionId: record.id, userId: "owner", attemptId: "attempt1", answerSeq: 1, text: "Review @app literally",
    createdAt: "", revision: 2, state: input.action,
  } as PromptSuggestion));
};
it("accepts a suggestion as plain editable text with Tab, supports undo and never sends automatically", async () => {
  enableSuggestions(); await render(); await act(async () => emit(suggestionEvent()));
  expect(container.textContent).toContain("Use suggestion"); expect(input().value).toBe("");
  expect(input().placeholder).toBe("Review @app literally");
  expect(input().getAttribute("aria-description")).toContain("Press Tab to insert");
  expect(localStorage.getItem("hosty.assistant.draft.session-one") ?? "").toBe("");
  expect(container.querySelector('[data-slot="prompt-suggestion"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="Message composer"] [data-slot="prompt-suggestion"]')).toBeNull();
  await act(async () => input().focus());
  await act(async () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })));
  expect(input().value).toBe("");
  await act(async () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
  expect(input().value).toBe("Review @app literally"); expect(api.postMessage).not.toHaveBeenCalled(); expect(api.setSessionApps).not.toHaveBeenCalled();
  expect(queueApi.commandMessageQueue).not.toHaveBeenCalled();
  expect(input().placeholder).toBe("Ask the operator assistant…");
  expect(input().getAttribute("aria-description")).toBeNull();
  expect(container.textContent).toContain("Selected for draft");
  await act(async () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true })));
  expect(input().value).toBe(""); expect(container.textContent).not.toContain("Use suggestion");
  expect(input().placeholder).toBe("Ask the operator assistant…");
});
it("gives the template picker Tab and Escape precedence over an empty composer's suggestion", async () => {
  const template = { id: "review", name: "Review template", shortcut: "review", text: "Review this draft\n@literal" };
  vi.mocked(loadPromptTemplates).mockResolvedValue({ revision: 1, templates: [template] });
  enableSuggestions(); await render(); await act(async () => emit(suggestionEvent()));
  const openTemplates = async () => {
    await act(async () => button("Add to message")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent === "Prompt template")!;
    expect(item).toBeDefined();
    await act(async () => item.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search prompt templates"]')!;
    expect(search).not.toBeNull();
    return search;
  };
  const firstSearch = await openTemplates();
  expect(input().value).toBe("");
  await act(async () => firstSearch.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  expect(document.querySelector('input[aria-label="Search prompt templates"]')).toBeNull();
  expect(input().placeholder).toBe("Review @app literally");
  expect(api.resolvePromptSuggestion).not.toHaveBeenCalled();

  const secondSearch = await openTemplates();
  await act(async () => secondSearch.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
  expect(input().value).toBe(template.text);
  expect(input().placeholder).toBe("Ask the operator assistant…");
  expect(api.resolvePromptSuggestion).not.toHaveBeenCalled();
  expect(api.setSessionApps).not.toHaveBeenCalled();
  expect(api.listContextApps).not.toHaveBeenCalled();
  expect(queueApi.commandMessageQueue).not.toHaveBeenCalled();
  expect(api.postMessage).not.toHaveBeenCalled();

  await type("");
  expect(input().placeholder).toBe("Review @app literally");
  await act(async () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  expect(api.resolvePromptSuggestion).toHaveBeenCalledExactlyOnceWith(record.id, "suggestion-one", expect.objectContaining({ action: "dismissed" }));
  expect(input().value).toBe("");
  expect(input().placeholder).toBe("Ask the operator assistant…");
  expect(queueApi.commandMessageQueue).not.toHaveBeenCalled();
  expect(api.postMessage).not.toHaveBeenCalled();
});
it.each(["typing", "composition"])("%s preserves suggestion history without recording dismissal", async action => {
  enableSuggestions(); await render(); await act(async () => emit(suggestionEvent()));
  if (action === "typing") await type("My draft");
  if (action === "composition") await act(async () => input().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  expect(container.textContent).toContain("Review @app literally"); expect(api.resolvePromptSuggestion).not.toHaveBeenCalled(); expect(api.postMessage).not.toHaveBeenCalled();
  if (action === "typing") {
    expect([...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("Use suggestion"))?.disabled).toBe(true);
    expect(input().value).toBe("My draft");
    expect(input().placeholder).toBe("Ask the operator assistant…");
    expect(input().getAttribute("aria-description")).toBeNull();
    await type("");
    expect(input().placeholder).toBe("Review @app literally");
  }
});
it("records explicit Escape dismissal and retains the original card", async () => {
  enableSuggestions(); await render(); await act(async () => emit(suggestionEvent()));
  await act(async () => { input().focus(); input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(api.resolvePromptSuggestion).toHaveBeenCalledWith(record.id, "suggestion-one", expect.objectContaining({ action: "dismissed", requestId: expect.any(String) }));
  expect(container.textContent).toContain("Dismissed"); expect(container.textContent).toContain("Review @app literally"); expect(container.textContent).not.toContain("Use suggestion");
  expect(input().placeholder).toBe("Ask the operator assistant…");
});
it("refuses foreign events, ignores old deadlines and preserves literal suggestion text", async () => {
  enableSuggestions(); await render();
  await act(async () => emit(suggestionEvent({ userId: "another-user" })));
  expect(container.textContent).not.toContain("Use suggestion");
  await act(async () => emit(suggestionEvent({ seq: 3, suggestionId: "legacy", expiresAt: Date.now() - 1 })));
  expect(input().placeholder).toBe("Review @app literally");
  expect(container.textContent).toContain("Use suggestion");
  expect(container.textContent).not.toContain("Expired");
  await act(async () => emit({ type: "prompt_suggestion_resolved", seq: 4, ts: "", suggestionId: "legacy", state: "superseded" }));
  expect(input().placeholder).toBe("Ask the operator assistant…");
  await act(async () => emit(suggestionEvent({ seq: 5, suggestionId: "literal", text: "<script>test</script>" })));
  expect(container.textContent).toContain("<script>test</script>"); expect(container.querySelector("script")).toBeNull();
  expect(input().placeholder).toBe("<script>test</script>"); expect(input().value).toBe("");
  expect([...container.querySelectorAll('[data-slot="prompt-suggestion"]')].some(card => card.textContent?.includes("<script>test</script>"))).toBe(true);
});


it("keeps compact selection separate and exposes all creation actions before a workspace or chat is selected", async () => {
  localStorage.setItem("hosty.assistant.session", record.id);
  window.history.replaceState({}, "", "/development");
  await act(async () => root.render(<AssistantConversation fullPage />));
  expect(api.createSession).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Choose a workspace or session, or create an app.");
  expect(button("Create app")?.disabled).toBe(false);
  expect(button("New session")).not.toBeNull();
  expect(button("Continue building")).toBeNull();
  expect(container.querySelector('[aria-label="Message composer"]')).toBeNull();
  await act(async () => button("Create app")!.click());
  expect(api.createSession).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(api.postMessage).not.toHaveBeenCalled();
});

it("shows new session creation immediately, blocks duplicate clicks, and clears feedback when creation settles", async () => {
  window.history.replaceState({}, "", "/chats");
  let reject!: (error: Error) => void;
  let finish!: (value: api.AssistantSession) => void;
  vi.mocked(api.createSession)
    .mockImplementationOnce(() => new Promise((_resolve, rejectCreation) => { reject = rejectCreation; }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(<ChatsPage />));

  const sidebar = button("New session")!;
  const navigationPane = sidebar.closest("nav")!.parentElement!;
  const center = container.querySelector<HTMLButtonElement>('[aria-label="Workspace center"] button')!;
  await act(async () => {
    sidebar.click();
    center.click();
  });
  expect(api.createSession).toHaveBeenCalledOnce();
  expect(sidebar.disabled).toBe(true);
  expect(sidebar.getAttribute("aria-busy")).toBe("true");
  expect(sidebar.querySelector('[class*="animate-spin"]')).not.toBeNull();
  expect(center.disabled).toBe(true);
  expect(center.getAttribute("aria-busy")).toBe("true");
  expect(center.textContent).toBe("Creating session…");
  expect(navigationPane.classList.contains("hidden")).toBe(false);
  expect(container.querySelector("#workspace-chat")).toBeNull();

  await act(async () => reject(new Error("Could not create session")));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not create session");
  expect(sidebar.disabled).toBe(false);
  expect(sidebar.getAttribute("aria-busy")).not.toBe("true");
  expect(center.disabled).toBe(false);
  expect(center.getAttribute("aria-busy")).not.toBe("true");
  expect(center.textContent).toBe("New session");

  await act(async () => center.click());
  expect(api.createSession).toHaveBeenCalledTimes(2);
  expect(center.getAttribute("aria-busy")).toBe("true");
  await act(async () => finish({ ...record, id: "created-session", title: "Created session" }));
  expect(container.querySelector("#workspace-chat")?.getAttribute("aria-label")).toBe("Created session");
  expect(window.location.search).toBe("?session=created-session");
  expect(sidebar.disabled).toBe(false);
  expect(sidebar.getAttribute("aria-busy")).not.toBe("true");
  expect(navigationPane.classList.contains("hidden")).toBe(true);
  expect(api.postMessage).not.toHaveBeenCalled();
});

it.each([
  { path: "/chats", key: "hosty.harness.chats.session", Page: ChatsPage },
  { path: "/development", key: "hosty.harness.workspaces.session", Page: DevelopmentPage },
])("imports $path legacy selection into Sessions and exposes every creation action", async ({ path, key, Page }) => {
  localStorage.setItem(key, record.id);
  window.history.replaceState({}, "", path);
  await act(async () => root.render(<Page />));
  expect(input()).not.toBeNull(); expect(button("Create app")).not.toBeNull();
  expect(button("Continue building")).toBeNull(); expect(button("New session")).not.toBeNull();
  expect(container.querySelector('nav[aria-label="Sessions"]')).not.toBeNull();
  expect(localStorage.getItem(WORK_SELECTION_STORAGE_KEY)).toBe(JSON.stringify({ sessionId: record.id }));
  expect(window.location.pathname).toBe(path); expect(window.location.search).toBe(`?session=${record.id}`);
  expect(ui.reportSurfaceState).toHaveBeenCalledWith({ route: `${path}?session=${record.id}`, state: "ready" });
  expect(api.createSession).not.toHaveBeenCalled();
});

it.each(["/chats", "/development"])("prefers shared Sessions selection over either legacy selection on %s", async path => {
  localStorage.setItem(WORK_SELECTION_STORAGE_KEY, JSON.stringify({ sessionId: record.id }));
  localStorage.setItem("hosty.harness.chats.session", "old-chats");
  localStorage.setItem("hosty.harness.workspaces.session", "old-workspaces");
  window.history.replaceState({}, "", path);
  await act(async () => root.render(<AssistantConversation fullPage />));
  expect(api.getSession).toHaveBeenCalledWith(record.id);
  expect(api.getSession).not.toHaveBeenCalledWith("old-chats"); expect(api.getSession).not.toHaveBeenCalledWith("old-workspaces");
  expect(input()).not.toBeNull();
});

it.each(["/chats", "/development"])("prefers an explicit URL over saved Sessions selection and preserves query/hash on %s", async path => {
  localStorage.setItem(WORK_SELECTION_STORAGE_KEY, JSON.stringify({ sessionId: "saved" }));
  window.history.replaceState({}, "", `${path}?session=${record.id}&diff=tree#file`);
  await act(async () => root.render(<AssistantConversation fullPage />));
  expect(api.getSession).not.toHaveBeenCalledWith("saved");
  expect(input()).not.toBeNull(); expect(window.location.search).toBe(`?session=${record.id}&diff=tree`);
  expect(window.location.hash).toBe("#file");
  expect(localStorage.getItem(WORK_SELECTION_STORAGE_KEY)).toBe(JSON.stringify({ sessionId: record.id }));
  expect(ui.reportSurfaceState).toHaveBeenCalledWith({ route: `${path}?session=${record.id}&diff=tree#file`, state: "ready" });
});

it("keeps an explicitly cleared Sessions selection empty instead of reimporting the old page session", async () => {
  localStorage.setItem(WORK_SELECTION_STORAGE_KEY, "{}"); localStorage.setItem("hosty.harness.chats.session", record.id);
  window.history.replaceState({}, "", "/chats");
  await act(async () => root.render(<ChatsPage />));
  expect(input()).toBeNull(); expect(api.getSession).not.toHaveBeenCalled(); expect(api.createSession).not.toHaveBeenCalled();
});

it.each(["/chats", "/development"])("preserves the compact assistant's independent session when Sessions opens and deletes a chat on %s", async path => {
  const compact = { ...record, id: "compact-chat", title: "Compact conversation" };
  localStorage.setItem("hosty.assistant.session", compact.id);
  localStorage.setItem("hosty.assistant.draft.compact-chat", "Compact retained draft");
  vi.mocked(api.listSessions).mockResolvedValue([record, compact]);
  vi.mocked(api.getSession).mockImplementation(async id => id === compact.id ? compact : record);
  vi.mocked(api.deleteSession).mockResolvedValue(undefined);
  window.history.replaceState({}, "", `${path}?session=${record.id}`);
  await act(async () => root.render(<AssistantConversation fullPage />));
  expect(input()).not.toBeNull(); expect(localStorage.getItem("hosty.assistant.session")).toBe(compact.id);
  expect(localStorage.getItem(WORK_SELECTION_STORAGE_KEY)).toBe(JSON.stringify({ sessionId: record.id }));
  await openDelete();
  expect(input()).toBeNull(); expect(localStorage.getItem(WORK_SELECTION_STORAGE_KEY)).toBe("{}");
  expect(localStorage.getItem("hosty.assistant.session")).toBe(compact.id);
  expect(localStorage.getItem("hosty.assistant.draft.compact-chat")).toBe("Compact retained draft");
  await act(async () => root.unmount()); root = createRoot(container);
  vi.mocked(api.listSessions).mockResolvedValue([compact]);
  window.history.replaceState({}, "", "/assistant");
  await render();
  expect(input().value).toBe("Compact retained draft");
  expect(api.streamEvents).toHaveBeenLastCalledWith(compact.id, expect.any(Function), expect.any(AbortSignal), expect.any(Function), { after: 0, recent: "turn" });
  expect(api.createSession).not.toHaveBeenCalled(); expect(api.postMessage).not.toHaveBeenCalled();
});

it("restores each Back/Forward session and draft without creating a conversation", async () => {
  const other = { ...record, id: "other-session", title: "Other conversation" };
  vi.mocked(api.listSessions).mockResolvedValue([record, other]);
  vi.mocked(api.getSession).mockImplementation(async id => id === other.id ? other : record);
  localStorage.setItem("hosty.assistant.draft.other-session", "Other draft");
  window.history.replaceState({}, "", `/chats?session=${record.id}`);
  await act(async () => root.render(<ChatsPage />)); await type("First draft");
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>("nav button")].find(b => b.textContent?.startsWith(other.title))!.click());
  expect(input().value).toBe("Other draft");
  await act(async () => { window.history.replaceState({}, "", `/chats?session=${record.id}`); window.dispatchEvent(new PopStateEvent("popstate")); });
  expect(input().value).toBe("First draft");
  expect(localStorage.getItem(WORK_SELECTION_STORAGE_KEY)).toBe(JSON.stringify({ sessionId: record.id }));
  await act(async () => { window.history.replaceState({}, "", `/chats?session=${other.id}`); window.dispatchEvent(new PopStateEvent("popstate")); });
  expect(input().value).toBe("Other draft");
  expect(ui.reportSurfaceState).toHaveBeenCalledWith({ route: `/chats?session=${other.id}`, state: "ready" });
  expect(api.createSession).not.toHaveBeenCalled(); expect(api.postMessage).not.toHaveBeenCalled();
});
