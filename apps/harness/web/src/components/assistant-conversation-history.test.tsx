// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssistantConversation } from "./assistant-conversation";
import * as api from "@/lib/assistant-api";
import * as browserPreferences from "@/lib/browser-agent-preferences";
import { APP_SESSION_ENDED, APP_SESSION_RESTORED } from "@hosty-sdk/app/browser-auth";
import type { DevelopmentWorkspace } from "@/lib/development-api";

const controls = vi.hoisted(() => ({ workspaces: [] as DevelopmentWorkspace[], ui: { reportSurfaceState: vi.fn(), getNavigation: () => ({ entries: [] }), navigate: vi.fn() } }));
vi.mock("@hosty-sdk/app/ui/react", () => ({ useHostyUi: () => controls.ui }));
vi.mock("@/lib/assistant-api", async original => ({ ...await original<object>(),
  getHealth: vi.fn(), getConversationHistoryPage: vi.fn(), refreshProviderHistory: vi.fn(), stopSession: vi.fn(), listSessions: vi.fn(), getSession: vi.fn(), createSession: vi.fn(), listAppNames: vi.fn(),
  listAgentConnections: vi.fn(), getSuggestionPreference: vi.fn(), streamEvents: vi.fn(), postMessage: vi.fn(), resolveApproval: vi.fn(), resolveQuestion: vi.fn(), resumeSavedQuestion: vi.fn(),
}));
vi.mock("@/lib/development-api", async original => ({ ...await original<object>(), useDevelopmentInventory: () => ({ workspaces: controls.workspaces, loading: false, error: "", refresh: vi.fn() }) }));
vi.mock("./speech-input", () => ({ SpeechInput: () => null }));
vi.mock("./session-credentials", () => ({ SessionCredentials: () => null }));
vi.mock("./session-agent-settings", () => ({ SessionAgentSettings: () => null }));
vi.mock("./app-context-picker", () => ({ AppContextPicker: () => null }));
vi.mock("./markdown", () => ({ Markdown: ({ text }: { text: string }) => <p>{text}</p> }));

type Stream = { event: (event: api.AssistantEvent) => void; state: (state: api.StreamConnection) => void; signal: AbortSignal };
const sessions: api.AssistantSession[] = [
  { id: "history-one", title: "First conversation", status: "idle", createdAt: "" },
  { id: "history-two", title: "Second conversation", status: "idle", createdAt: "" },
];
let root: Root, container: HTMLDivElement;
const streams = new Map<string, Stream>();
const scrollTo = vi.fn();
const viewport = () => container.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
const loading = () => container.querySelector('[role="status"][aria-label="Loading conversation history"]');
const stream = (id = "history-one") => streams.get(id)!;
const textEvent = (text: string, seq: number): api.AssistantEvent => ({ type: "assistant_text", text, seq, ts: "2026-11-04T19:00:00Z" });
const replay = (text: string, seq: number, id = "history-one") => act(async () => stream(id).event(textEvent(text, seq)));
const connect = (state: api.StreamConnection = "connected", id = "history-one") => act(async () => stream(id).state(state));
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
const mount = () => act(async () => root.render(<AssistantConversation fullPage />));

beforeEach(() => {
  controls.workspaces = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.resetAllMocks(); localStorage.clear(); sessionStorage.clear(); streams.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-width: 1100px"), addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.dataset.slot === "message-scroller-viewport" ? 100 : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.dataset.slot === "message-scroller-viewport" ? 2000 : 0; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const height = this.dataset.slot === "message-scroller-item" ? 1000 : 100;
    return { x: 0, y: 0, top: 0, left: 0, right: 300, bottom: height, width: 300, height, toJSON() {} };
  });
  scrollTo.mockImplementation(function (this: HTMLElement, options: ScrollToOptions) {
    this.scrollTop = options.top ?? 0; this.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: scrollTo });
  vi.mocked(api.getHealth).mockResolvedValue({ name: "fake", available: true });
  vi.mocked(api.listSessions).mockResolvedValue(sessions);
  vi.mocked(api.getSession).mockImplementation(async id => sessions.find(session => session.id === id)!);
  vi.mocked(api.createSession).mockResolvedValue(sessions[0]!);
  vi.mocked(api.listAppNames).mockResolvedValue({});
  vi.mocked(api.listAgentConnections).mockResolvedValue({ connections: [], defaultId: null });
  vi.mocked(api.getSuggestionPreference).mockResolvedValue({ enabled: false, revision: 0 });
  vi.mocked(api.streamEvents).mockImplementation(async (id, event, signal, state) => {
    streams.set(id, { event, signal, state: state! }); state?.("connecting");
  });
  localStorage.setItem("hosty.assistant.session", "history-one");
  window.history.replaceState({}, "", "/chats?session=history-one");
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it("offers explicit continuation on a recoverable answered card without resubmitting its response", async () => {
  const record = { ...sessions[0]!, recoverableQuestionIds: ["saved"] };
  vi.mocked(api.getSession).mockResolvedValue(record);
  await mount();
  await act(async () => {
    for (const [index, questionId] of ["old", "saved"].entries()) {
      stream().event({ type: "question_request", questionId, questions: [{ id: "choice", question: "Which?", options: [] }], seq: index * 2 + 1, ts: "" });
      stream().event({ type: "question_answered", questionId, answers: { choice: "main" }, seq: index * 2 + 2, ts: "" });
    }
  });
  await connect(); await settle();
  const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent === "Continue with saved answer");
  expect(buttons).toHaveLength(1); expect(api.resumeSavedQuestion).not.toHaveBeenCalled();
  vi.mocked(api.getSession).mockResolvedValue({ ...record, recoverableQuestionIds: [], status: "running" });
  await act(async () => buttons[0]!.click());
  expect(api.resumeSavedQuestion).toHaveBeenCalledWith(record.id, "saved");
  expect(api.resolveQuestion).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Continue with saved answer");
});

it("updates the saved-answer recovery button in an open chat when automatic continuation fails", async () => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await mount();
  await act(async () => {
    stream().event({ type: "question_request", questionId: "saved", questions: [{ id: "choice", question: "Which?", options: [] }], seq: 1, ts: "" });
    stream().event({ type: "question_answered", questionId: "saved", answers: { choice: "main" }, seq: 2, ts: "" });
  });
  await connect(); await settle();
  const action = () => [...container.querySelectorAll("button")].find(button => button.textContent === "Continue with saved answer");
  expect(action()).toBeUndefined();
  const status = { type: "session_status", status: "idle", transient: true, seq: 3, ts: "2026-12-11T08:20:00Z" };
  await act(async () => stream().event({ ...status, recoverableQuestionIds: ["saved"] }));
  expect(action()).toBeDefined();
  await act(async () => stream().event(status));
  expect(action()).toBeDefined();
  await act(async () => stream().event({ ...status, recoverableQuestionIds: [] }));
  expect(action()).toBeUndefined();

  const summary = { ...sessions[0]!, lastEventSeq: status.seq, updatedAt: status.ts, recoverableQuestionIds: ["saved"] };
  vi.mocked(api.listSessions).mockResolvedValue([summary, sessions[1]!]);
  await act(async () => window.dispatchEvent(new Event("focus"))); await settle();
  expect(action()).toBeDefined();
  expect(api.resumeSavedQuestion).not.toHaveBeenCalled();
});

it("restores pinned chats after a transient identity lookup and clears them for the next account", async () => {
  const identity = vi.spyOn(browserPreferences, "currentBrowserUserId")
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce("viewer")
    .mockResolvedValueOnce("other");
  const pin = () => container.querySelector<HTMLButtonElement>('[aria-label="Pin Second conversation"]');
  const unpin = () => container.querySelector('[aria-label="Unpin Second conversation"]');
  const fire = (event: string) => act(async () => { window.dispatchEvent(new Event(event)); });

  await mount();
  expect(pin()).toBeNull();
  await fire("focus");
  expect(pin()).toBeNull();
  await fire("online");
  expect(pin()).not.toBeNull();
  await act(async () => pin()!.click());
  await fire("focus");
  expect(unpin()).not.toBeNull();
  expect(identity).toHaveBeenCalledTimes(3);

  await fire(APP_SESSION_ENDED);
  await fire("online");
  expect(identity).toHaveBeenCalledTimes(3);
  expect(unpin()).toBeNull();
  await fire(APP_SESSION_RESTORED);
  expect(pin()).not.toBeNull();
  expect(unpin()).toBeNull();
});

it("shares the signed-in user's pinned chats between the full Sessions page and compact history", async () => {
  vi.spyOn(browserPreferences, "currentBrowserUserId").mockResolvedValue("viewer");
  await mount();
  const pin = container.querySelector<HTMLButtonElement>('[aria-label="Pin Second conversation"]');
  expect(pin).not.toBeNull();
  await act(async () => pin!.click());
  expect(container.querySelector('section[aria-label="Pinned"]')?.textContent).toContain("Second conversation");

  await act(async () => root.render(null));
  localStorage.removeItem("hosty.assistant.session");
  localStorage.setItem("hosty.assistant.history", "true");
  window.history.replaceState({}, "", "/assistant");
  await act(async () => root.render(<AssistantConversation />));
  expect(container.querySelector('[aria-label="Unpin Second conversation"]')).not.toBeNull();
});

it("keeps three old workspace rosters and the selected header in sync through a status-only disconnect and recovery with no transcript events", async () => {
  const chats: api.AssistantSession[] = [...sessions, { ...sessions[1]!, id: "history-three", title: "Third conversation" }]
    .map(chat => ({ ...chat, status: "running", lastEventSeq: 8, createdBy: "viewer" }));
  controls.workspaces = chats.map(chat => ({ id: "work-" + chat.id, name: "Workspace " + chat.title, state: "active",
    owner: { kind: "assistant", label: "Assistant", reference: chat.id }, workflow: { state: "in-progress", revision: 1 }, worktrees: [],
    participation: { id: "work-" + chat.id, revision: 1, role: "owner", viewerUserId: "viewer", members: [], eligibleUsers: [],
      sessions: [{ appId: "chat", sessionId: chat.id, userId: "viewer", title: chat.title!, attached: true, canOpen: true,
        viewerPath: null, status: "idle", activityAt: "2020-01-01T00:00:00Z" }] } }));
  vi.mocked(api.getSession).mockResolvedValue(chats[0]!);
  vi.mocked(api.listSessions).mockResolvedValue(chats);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await mount(); await connect(); await settle();
  const verify = (status: string, count: number) => {
    expect(container.querySelector("header [data-slot=badge]")?.textContent).toContain(status);
    expect(container.querySelector('[aria-label="Activity filters"]')?.textContent).toContain("Working" + count);
    expect(container.querySelector('[aria-label="Workspace sessions"] li')?.textContent).toContain(" · " + status);
  };
  verify("running", 3);
  const contact = { runId: "first-run", observedAt: "2026-11-25T08:00:00Z", reason: "unavailable" } as const;
  vi.mocked(api.listSessions).mockResolvedValue([{ ...chats[0]!, providerStatusContact: contact }, ...chats.slice(1)]);
  await act(async () => window.dispatchEvent(new Event("focus"))); await settle();
  verify("Last seen running · ", 2);
  expect(container.querySelector('[aria-label="Activity filters"]')?.textContent).toContain("1 last seen running");
  vi.mocked(api.listSessions).mockResolvedValue(chats);
  await act(async () => window.dispatchEvent(new Event("focus"))); await settle();
  verify("running", 3);
});

it("keeps the workspace thread list scoped to the loaded chat while switching sessions", async () => {
  const bindings = sessions.map(chat => ({ appId: "chat", sessionId: chat.id, userId: "viewer", title: chat.title!,
    attached: true, canOpen: true, status: "idle", activityAt: null, viewerPath: null }));
  controls.workspaces = [{ id: "shared", name: "Shared", state: "active", worktrees: [],
    owner: { kind: "assistant", reference: sessions[0]!.id, label: "Chat" }, workflow: { state: "in-progress", revision: 1 },
    participation: { id: "shared", revision: 1, role: "owner", members: [], eligibleUsers: [], sessions: bindings, viewerUserId: "viewer" } }];
  const providerSource = { provider: { appId: "provider", installationId: "installed", key: "agent" },
    runId: "first-run", generation: "g", agentId: "child", parentAgentId: "root" };
  await mount();
  await act(async () => stream().event({ type: "native_agent_status", seq: 1, ts: "", providerSource, state: "running", freshness: "current" }));
  await connect();
  const panel = container.querySelector('[aria-label="Workspace sessions"]')!;
  await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="Activity for First conversation"]')!.click());
  expect(panel.querySelector('[aria-label="Native subagents"]')?.textContent).toContain("Subagent 1");
  let release!: (record: api.AssistantSession) => void;
  vi.mocked(api.getSession).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="Open session Second conversation"]')!.click());
  expect(panel.querySelector('[aria-label="Native subagents"]')).toBeNull();
  await act(async () => release(sessions[1]!));
  await connect("connected", sessions[1]!.id);
  expect(panel.querySelector('[aria-label="Activity for Second conversation"]')).toBeNull();
});

it("reveals a complete long turn with its tools folded and its viewport already positioned at the end", async () => {
  await mount(); expect(stream()).toBeDefined();
  expect(loading()).not.toBeNull(); expect(viewport()).toBeNull();
  const composer = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(composer, "Draft written while history loads");
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => stream().event({ type: "user_message", text: "Last user prompt", seq: 1, ts: "" }));
  await settle();
  expect(container.textContent).not.toContain("Last user prompt");
  expect(viewport()).toBeNull(); expect(scrollTo).not.toHaveBeenCalled();
  await act(async () => {
    for (let seq = 2; seq <= 121; seq++) {
      stream().event({ type: "tool_use", toolName: "Read", toolUseId: String(seq), seq, ts: "" });
    }
  });
  await replay("Latest historical message", 122); await settle();
  expect(container.textContent).not.toContain("Latest historical message");
  expect(loading()).not.toBeNull(); expect(scrollTo).not.toHaveBeenCalled();
  await act(async () => stream().event({ type: "session_status", historical: true, status: "idle", seq: 123, ts: "" }));
  expect(loading()).not.toBeNull(); expect(viewport()).toBeNull();
  await connect(); await settle();
  expect(loading()).toBeNull(); expect(viewport()).not.toBeNull();
  expect(viewport()?.textContent).toContain("Last user prompt");
  const toolGroup = viewport()!.querySelector('[data-slot="tool-activity"] button');
  expect(toolGroup?.textContent).toContain("120 tool calls");
  expect(toolGroup?.getAttribute("aria-expanded")).toBe("false");
  expect(viewport()?.textContent).toContain("Latest historical message");
  expect(scrollTo).toHaveBeenCalled();
  expect(scrollTo.mock.calls.every(([options]) => options.behavior !== "smooth")).toBe(true);
  expect(viewport()?.scrollTop).toBe(1900);
  expect(container.querySelector('textarea[aria-label="Message"]')).toBe(composer);
  expect(composer.value).toBe("Draft written while history loads");
});

it("keeps live command results in the same disclosure while provider positions arrive separately", async () => {
  const run = "9ba7e7b0-7c31-41c4-8cf5-89d743a28610";
  const generation = "c0892982-ded2-4e8d-a5af-e69ab980e7bf";
  const position = (value: number) => ({ sessionId: "provider-chat", epoch: "archive", position: value });
  const send = (seq: number, type: string, fields: Record<string, unknown> = {}) =>
    act(async () => stream().event({ seq, ts: "", type, ...fields }));
  const id = (suffix: string) => `${run}:${suffix}`;
  const correct = (seq: number, target: string, value: number) =>
    send(seq, "provider_history_order", { target: id(target), providerHistoryPosition: position(value) });
  const first = { toolUseId: "first", providerGeneration: generation };
  await mount();
  await send(1, "user_message", { text: "Check both commands" });
  await connect();
  await send(2, "tool_use", { ...first, providerEventId: id("tool:root:a"), toolName: "Command", input: { command: "first command" } });
  await send(3, "tool_result", { ...first, providerEventId: id("output:root:a:completed"), status: "completed", output: "first output" });
  await send(4, "command_result", { ...first, providerEventId: id("command:root:a:completed"), status: "completed", exitCode: 0 });
  await send(5, "tool_use", { ...first, toolUseId: "second", providerEventId: id("tool:root:b"), toolName: "Command", input: { command: "second command" } });
  const group = () => viewport()!.querySelector<HTMLButtonElement>('[data-slot="tool-activity"] button')!;
  const original = group();
  const expectGroup = (expanded: boolean) => {
    expect(viewport()!.querySelectorAll('[data-slot="tool-activity"]')).toHaveLength(1);
    expect(viewport()!.textContent).not.toContain("no unique matching call");
    expect(group()).toBe(original);
    expect(original.textContent).toContain("2 tool calls");
    expect(original.getAttribute("aria-expanded")).toBe(String(expanded));
  };
  await correct(6, "tool:root:b", 10);
  expectGroup(false);
  await correct(7, "tool:root:a", 20);
  expectGroup(false);
  await act(async () => original.click());
  const row = [...viewport()!.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent?.includes("first command"))!;
  await act(async () => row.click());
  expect(row.textContent).toContain("Exit 0");
  expect(viewport()!.textContent).toContain("first output");
  row.focus();
  for (const [seq, target] of [[8, "output:root:a:completed"], [9, "command:root:a:completed"]] as const) {
    await correct(seq, target, 30);
    expectGroup(true);
    expect(document.activeElement).toBe(row);
    expect(row.textContent).toContain("Exit 0");
    expect(viewport()!.textContent).toContain("first output");
  }
});

it("loads an older page once and resumes the same authorized conversation after switching away", async () => {
  const child = { id: "older-child", profileId: "dev", profileName: "Developer", prompt: "Earlier assignment", status: "running" as const };
  const titles = sessions.map(session => ({ ...session, createdBy: "viewer", lastEventSeq: 1000 }));
  vi.mocked(api.getSession).mockImplementation(async id => ({ ...titles.find(session => session.id === id)!,
    subagents: id === titles[0]!.id ? [{ ...child, status: "completed" }] : [] }));
  vi.mocked(api.getConversationHistoryPage).mockResolvedValue({
    events: [{ type: "session_subagent", child, seq: 897, ts: "" }, textEvent("Earlier page", 898), textEvent("Already in the window", 899)], before: null,
  });
  const switchTo = (sessionId: string) => act(async () => window.dispatchEvent(new MessageEvent("message", {
    source: window.parent, data: { type: "hosty:open-assistant-session", sessionId },
  })));
  await mount();
  expect(api.streamEvents).toHaveBeenLastCalledWith(titles[0]!.id, expect.any(Function), expect.any(AbortSignal), expect.any(Function),
    { after: 0, recent: "turn" });
  await act(async () => {
    stream().event({ type: "conversation_history_window", before: 900, seq: 0, ts: "" });
    stream().event(textEvent("Already in the window", 899));
    stream().event(textEvent("Most recent message", 1000));
  });
  await connect();
  expect(viewport()?.textContent).toContain("Most recent message");
  expect(viewport()?.textContent).not.toContain("Earlier page");
  expect(viewport()!.querySelector('[aria-label="Harness subagents"]')).toBeNull();
  const button = [...viewport()!.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "Load older messages")!;
  await act(async () => button.click());
  expect(api.getConversationHistoryPage).toHaveBeenCalledExactlyOnceWith(titles[0]!.id, 900, stream().signal);
  expect(viewport()?.textContent).toMatch(/1 completed.*Earlier page.*Already in the window.*Most recent message/s);
  expect(viewport()?.textContent?.match(/Already in the window/g)).toHaveLength(1);
  expect(viewport()?.textContent).not.toContain("Load older messages");

  await switchTo(titles[1]!.id);
  await connect("connected", titles[1]!.id);
  expect(viewport()?.textContent).not.toContain("Most recent message");
  await switchTo(titles[0]!.id);
  expect(api.streamEvents).toHaveBeenLastCalledWith(titles[0]!.id, expect.any(Function), expect.any(AbortSignal), expect.any(Function),
    { after: 1000, recent: "turn" });
  await connect();
  expect(viewport()?.textContent).toContain("Earlier page");
  expect(viewport()?.textContent?.match(/Most recent message/g)).toHaveLength(1);
});

async function openPagedHistory() {
  await mount();
  await act(async () => {
    stream().event({ type: "conversation_history_window", before: 900, seq: 0, ts: "" });
    stream().event(textEvent("Most recent message", 900));
  });
  await connect();
  await settle();
  return viewport()!;
}

function scrollHistoryTo(view: HTMLElement, top: number) {
  return act(async () => {
    view.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: top - view.scrollTop }));
    view.scrollTop = top;
    view.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
}

it("keeps loading at the upper edge across empty and metadata pages until a visible prepend moves the viewport", async () => {
  const pages = vi.mocked(api.getConversationHistoryPage)
    .mockResolvedValueOnce({ events: [], before: 800 })
    .mockResolvedValueOnce({ events: [{ type: "context_usage", seq: 700, ts: "" }], before: 700 })
    .mockResolvedValueOnce({ events: [textEvent("Earlier reply", 600)], before: 600 })
    .mockResolvedValueOnce({ events: [], before: null });
  const view = await openPagedHistory();
  expect(pages).not.toHaveBeenCalled();
  Object.defineProperty(view, "scrollHeight", { get: () => view.textContent?.includes("Earlier reply") ? 2300 : 2000 });
  await scrollHistoryTo(view, 0);
  await settle();
  expect(pages.mock.calls.map(([, before]) => before)).toEqual([900, 800, 700]);
  expect(view.textContent).toContain("Earlier reply");
  expect(view.scrollTop).toBe(300);

  await scrollHistoryTo(view, 0);
  await settle();
  expect(pages.mock.calls.map(([, before]) => before)).toEqual([900, 800, 700, 600]);
  expect(view.textContent).not.toContain("Load older messages");
});

it("stops automatic paging when the reader scrolls away during a request", async () => {
  let finish!: (page: api.ConversationHistoryPage) => void;
  const pages = vi.mocked(api.getConversationHistoryPage).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = await openPagedHistory();
  await scrollHistoryTo(view, 0);
  expect(pages).toHaveBeenCalledTimes(1);
  await scrollHistoryTo(view, 450);
  await act(async () => finish({ events: [], before: 800 }));
  await settle();
  expect(pages).toHaveBeenCalledTimes(1);
  expect(view.scrollTop).toBe(450);
  expect(view.textContent).toContain("Load older messages");
});

it("pauses paging on a failed request and lets the reader retry the same cursor", async () => {
  const pages = vi.mocked(api.getConversationHistoryPage)
    .mockResolvedValueOnce({ events: [], before: 800 })
    .mockRejectedValueOnce(new Error("Page temporarily unavailable"))
    .mockResolvedValueOnce({ events: [textEvent("Recovered history", 750)], before: null });
  const view = await openPagedHistory();
  await scrollHistoryTo(view, 0);
  await settle();
  expect(view.textContent).toContain("Page temporarily unavailable");
  expect(pages.mock.calls.map(([, before]) => before)).toEqual([900, 800]);
  const retry = [...view.querySelectorAll("button")].find(button => button.textContent === "Load older messages")!;
  await act(async () => retry.click());
  expect(pages.mock.calls.map(([, before]) => before)).toEqual([900, 800, 800]);
  expect(view.textContent).toContain("Recovered history");
  expect(view.textContent).not.toContain("Page temporarily unavailable");
});

it("folds a long replay into one settings and health refresh after the current status", async () => {
  const record = { ...sessions[0]!, lastEventSeq: 900, selectionRevision: 900 };
  vi.mocked(api.getSession).mockResolvedValue(record);
  await mount();
  const healthReads = () => vi.mocked(api.getHealth).mock.calls.filter(([id]) => id === record.id);
  expect(healthReads()).toHaveLength(1);
  vi.mocked(api.getSession).mockClear();
  await act(async () => {
    for (let seq = 1; seq <= 1000; seq++) {
      stream().event({ type: "session_profile_changed", seq, revision: seq, ts: "2026-11-04T19:00:00Z" });
    }
    stream().event({ type: "session_status", seq: 1000, status: "idle", ts: "2026-11-04T19:00:00Z" });
  });
  expect(api.getSession).not.toHaveBeenCalled();
  expect(healthReads()).toHaveLength(1);

  vi.mocked(api.getSession).mockResolvedValue({ ...record, lastEventSeq: 1000, selectionRevision: 1000 });
  await connect();
  expect(api.getSession).toHaveBeenCalledExactlyOnceWith(record.id, stream().signal);
  expect(healthReads()).toHaveLength(2);
  await connect();
  expect(api.getSession).toHaveBeenCalledTimes(1);
  expect(healthReads()).toHaveLength(2);
});

it("serializes health refreshes and drops pending replies when another chat opens", async () => {
  const reads: { id: string; signal?: AbortSignal; resolve: (value: api.HarnessHealth) => void }[] = [];
  vi.mocked(api.getHealth).mockImplementation(async (id, signal) => {
    if (!id) return { name: "fake", available: true };
    return new Promise(resolve => reads.push({ id, signal, resolve }));
  });
  await mount(); await connect();
  await act(async () => {
    for (let seq = 1; seq <= 3; seq++) stream().event({ type: "session_profile_changed", seq, revision: seq, ts: "" });
  });
  expect(reads.map(read => read.id)).toEqual(["history-one"]);
  await act(async () => reads[0]!.resolve({ name: "fake", available: false, reason: "Superseded health" }));
  expect(container.textContent).not.toContain("Superseded health");
  expect(reads.map(read => read.id)).toEqual(["history-one", "history-one"]);

  await act(async () => window.dispatchEvent(new MessageEvent("message", { source: window.parent,
    data: { type: "hosty:open-assistant-session", sessionId: "history-two" } })));
  expect(reads[1]!.signal?.aborted).toBe(true);
  expect(reads.map(read => read.id)).toEqual(["history-one", "history-one", "history-two"]);
  await act(async () => {
    reads[2]!.resolve({ name: "fake", available: true });
    reads[1]!.resolve({ name: "fake", available: false, reason: "Health from the first chat" });
  });
  expect(container.textContent).not.toContain("Health from the first chat");
});

it("opens a session with an unresolved approval in the transcript and no approval banner", async () => {
  await mount();
  await act(async () => {
    stream().event({ seq: 1, ts: "", type: "approval_request", approvalId: "pending", toolName: "Bash", input: { command: "echo pending" } });
    stream().event({ seq: 2, ts: "", type: "session_status", status: "awaiting_approval" });
  });
  await connect();
  expect(container.textContent).not.toContain("Needs you · Approval requested");
  const allow = [...viewport()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("Allow once"));
  expect(allow).toBeDefined();
  await act(async () => allow!.click());
  expect(api.resolveApproval).toHaveBeenCalledWith("history-one", "pending", "allow", undefined);
});

it("keeps a context boundary visible, reloads the chat and leaves an earlier open decision read-only", async () => {
  await mount(); await connect();
  await act(async () => stream().event({ seq: 1, ts: "", type: "approval_request", approvalId: "old", toolName: "Earlier tool" }));
  vi.mocked(api.getSession).mockClear();
  await act(async () => stream().event({ seq: 2, ts: "", type: "notice", contextChanged: true,
    contextRequestId: "change", message: "New native context. Earlier messages stay in this chat." }));
  await settle();
  expect(api.getSession).toHaveBeenCalledWith(sessions[0].id, stream().signal);
  expect(viewport()?.textContent).toContain("New native context");
  expect(viewport()?.textContent).toContain("The decision outcome is unconfirmed.");
  expect([...viewport()!.querySelectorAll("button")].some(b => b.textContent === "Approve")).toBe(false);
  expect(api.resolveApproval).not.toHaveBeenCalled();
});

it("keeps a late old reply and question in history without replacing live output or activating a decision", async () => {
  await mount(); await connect();
  const old = { providerHistoryEarlier: true, providerSource: { provider: { appId: "agent", installationId: "original", key: "agent" },
    runId: "old", generation: "one", agentId: "root" } };
  await act(async () => {
    stream().event({ seq: 2, ts: "", type: "notice", contextChanged: true, message: "Context changed" });
    stream().event({ seq: 3, ts: "", type: "assistant_delta", text: "Current streamed reply" });
    stream().event({ ...old, seq: 4, ts: "", type: "assistant_text", text: "Recovered earlier reply" });
    stream().event({ ...old, seq: 5, ts: "", type: "question_request", questionId: "old-question", decisionWaitId: "retired-wait" });
    stream().event({ seq: 6, ts: "", type: "session_status", status: "awaiting_question" });
  });
  expect(viewport()?.textContent).toContain("Recovered earlier reply");
  expect(viewport()?.textContent).toContain("Current streamed reply");
  expect(viewport()?.textContent).toContain("The response is unconfirmed.");
  expect(container.textContent).not.toContain("Needs you · Answer requested");
  expect(api.resolveQuestion).not.toHaveBeenCalled();
});

it("keeps the loaded viewport and current position mounted during a reconnect", async () => {
  await mount(); await replay("Loaded history", 1); await connect(); await settle();
  const retained = viewport()!;
  await act(async () => {
    retained.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    retained.scrollTop = 200; retained.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await connect("reconnecting");
  expect(loading()).toBeNull(); expect(viewport()).toBe(retained); expect(retained.scrollTop).toBe(200);
  await replay("A message missed during reconnect", 2); await connect(); await settle();
  expect(viewport()).toBe(retained); expect(loading()).toBeNull();
  expect(retained.scrollTop).toBe(200);
  expect(retained.textContent).toContain("Loaded history"); expect(retained.textContent).toContain("A message missed during reconnect");
  expect(api.streamEvents).toHaveBeenCalledOnce();
});

it("waits independently for another chat and ignores the old stream's late messages and ready callback", async () => {
  await mount(); await replay("First chat history", 1); await connect(); await settle();
  const oldStream = stream(), oldViewport = viewport();
  await act(async () => window.dispatchEvent(new MessageEvent("message", { source: window.parent,
    data: { type: "hosty:open-assistant-session", sessionId: "history-two" } })));
  expect(stream("history-two")).toBeDefined(); expect(oldStream.signal.aborted).toBe(true);
  expect(loading()).not.toBeNull(); expect(viewport()).toBeNull();
  await act(async () => { oldStream.event(textEvent("Late first chat message", 9)); oldStream.state("connected"); });
  expect(loading()).not.toBeNull(); expect(viewport()).toBeNull();
  await replay("Second chat history", 1, "history-two");
  expect(container.textContent).not.toContain("Second chat history");
  await connect("connected", "history-two"); await settle();
  expect(loading()).toBeNull(); expect(viewport()).not.toBe(oldViewport);
  expect(viewport()?.textContent).toContain("Second chat history");
  expect(viewport()?.textContent).not.toContain("First chat history");
  expect(viewport()?.textContent).not.toContain("Late first chat message");
});

it("shows terminal replay failures instead of leaving the conversation in an indefinite loading state", async () => {
  vi.mocked(api.getSession).mockResolvedValue({ ...sessions[0]!, subagents: [
    { id: "revoked-child", profileId: "dev", profileName: "Developer", prompt: "Earlier assignment", status: "completed" },
  ] });
  await mount(); await replay("Partial retained history", 1);
  await connect("disconnected");
  expect(loading()).not.toBeNull(); expect(viewport()).toBeNull();
  await act(async () => {
    stream().event({ type: "error", message: "The event stream ended (403) — access was revoked.", seq: -1, ts: "" });
  });
  expect(loading()).toBeNull(); expect(viewport()).not.toBeNull();
  expect(container.textContent).toContain("The event stream ended (403)");
  expect(viewport()?.textContent).not.toContain("Partial retained history");
  expect(viewport()!.querySelector('[aria-label="Harness subagents"]')).toBeNull();
});


it("shows the last observed run on provider loss and recovers without stopping the agent", async () => {
  const ts = "2026-11-19T11:00:00Z";
  const providerSource = { provider: { appId: "third.party", installationId: "i", key: "agent" }, runId: "slow", generation: "g", agentId: "child", parentAgentId: "root" };
  const contact = { runId: "slow", observedAt: ts, reason: "unavailable" };
  const emit = (seq: number, type: string, fields: Record<string, unknown>) => stream().event({ seq, ts, type, ...fields });
  const activity = () => container.querySelector('[data-slot="assistant-activity"]');
  const filters = () => container.querySelector('[aria-label="Activity filters"]')?.textContent;
  const panel = () => container.querySelector('[aria-label="Provider subagents"]');
  vi.mocked(api.refreshProviderHistory).mockResolvedValue(undefined);
  await mount();
  await act(async () => {
    emit(1, "session_status", { status: "running" });
    emit(2, "assistant_text", { text: "Saved result" });
    emit(3, "native_agent_status", { providerSource, state: "running", freshness: "current" });
    emit(4, "native_agent_status", { providerSource: { ...providerSource, agentId: "finished" }, state: "succeeded", freshness: "current", stopConfirmed: true });
    emit(5, "notice", { message: "The operation was aborted due to timeout" });
    emit(6, "assistant_delta", { text: "Unfinished draft" });
  });
  await connect(); await settle();
  expect(activity()).not.toBeNull();
  expect(filters()).toContain("Working1");
  expect(viewport()?.textContent).toContain("Unfinished draft");

  await act(async () => emit(7, "session_status", { status: "running", providerHistoryContact: contact }));
  expect(container.textContent).toContain("Synchronizing conversation history.");
  expect(activity()).not.toBeNull();
  expect(filters()).toContain("Working1");
  expect(viewport()?.textContent).toContain("Unfinished draft");

  await act(async () => emit(7, "session_status", { status: "running", providerStatusContact: contact }));
  expect(activity()).toBeNull();
  expect(filters()).toContain("Working0");
  expect(panel()?.textContent).toContain("1 completed · 1 unknown");
  await act(async () => panel()!.querySelector("button")!.click());
  expect(panel()?.textContent).toContain("Last known: running");
  expect(viewport()?.textContent).toContain("Saved result");
  expect(api.refreshProviderHistory).not.toHaveBeenCalled();
  expect(api.stopSession).not.toHaveBeenCalled();
  await act(async () => {
    emit(8, "assistant_text", { text: "Caught up" });
    emit(9, "session_status", { status: "idle", providerHistoryContact: null, providerStatusContact: null });
  });
  expect(viewport()?.textContent).toContain("Caught up");
  expect(container.textContent).not.toContain("Reconnecting to the provider.");
  expect(activity()).toBeNull();
  expect(filters()).toContain("Working0");
});

it("keeps replayed child output and live deltas attributed, with actionable approvals outside collapsed details", async () => {
  const source = { provider: { appId: "third.party", installationId: "installation", key: "agent" }, runId: "run", generation: "generation", agentId: "child", parentAgentId: "root", parentToolCallId: "spawn", parentTranscriptToolUseId: "spawn-transcript" };
  const emit = (seq: number, type: string, extra = {}) => stream().event({ seq, ts: "2026-11-17T11:25:01Z", type, ...extra });
  await mount();
  await act(async () => {
    emit(1, "user_message", { text: "Research this" });
    emit(2, "tool_use", { providerSource: { ...source, agentId: "root", parentAgentId: undefined, parentToolCallId: undefined }, toolUseId: "spawn-transcript", toolName: "Agent", input: { description: "Storage research" } });
    emit(3, "native_agent_status", { providerSource: source, state: "running", freshness: "current", stopConfirmed: false });
    emit(4, "assistant_text", { providerSource: source, text: "Private child findings", incomplete: true });
    emit(5, "assistant_text", { text: "Root summary" });
  });
  await connect(); await settle();
  const panel = container.querySelector<HTMLElement>('section[aria-label="Provider subagents"]')!;
  const groupButton = panel.querySelector("button")!;
  expect(groupButton.getAttribute("aria-expanded")).toBe("false");
  expect(groupButton.textContent).toContain("1 subagent");
  expect(groupButton.textContent).toContain("1 running");
  expect(panel.textContent).not.toContain("Storage research");
  await act(async () => groupButton.click());
  const childButton = panel.querySelector<HTMLButtonElement>('button[aria-label^="Storage research:"]')!;
  expect(childButton.getAttribute("aria-expanded")).toBe("false");
  expect(childButton.textContent).toContain("Running");
  expect(container.textContent).not.toContain("Private child findings"); expect(container.textContent).toContain("Root summary");
  await act(async () => childButton.click());
  expect(Array.from(panel.querySelectorAll("dt"), dt => dt.textContent)).toEqual(["Final response"]);
  expect(panel.textContent).toContain("No final response recorded.");
  expect(panel.textContent).toContain("Launch by Main agent");
  expect(panel.querySelector('[data-slot="tool-activity"]')).toBeNull();
  expect(panel.textContent).toContain("Private child findings"); expect(panel.textContent).toContain("Interrupted message");
  await act(async () => {
    emit(6, "assistant_delta", { text: "Root streaming" });
    emit(7, "assistant_delta", { providerSource: source, text: "Child streaming" });
  });
  expect(panel.textContent).toContain("Child streaming"); expect(panel.textContent).not.toContain("Root streaming");
  expect(container.querySelector('[data-slot="message-scroller-item"][data-message-id="streaming"]')?.textContent ?? container.textContent).toContain("Root streaming");
  await act(async () => emit(8, "assistant_text", { providerSource: source, text: "Child completed message" }));
  expect(panel.textContent).not.toContain("Child streaming"); expect(container.textContent).toContain("Root streaming");
  await act(async () => groupButton.click());
  await act(async () => {
    emit(9, "approval_request", { providerSource: source, approvalId: "child-approval", toolName: "Bash", input: { command: "echo approved" } });
    emit(10, "session_status", { status: "awaiting_approval" });
  });
  const allow = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("Allow once"))!;
  expect(allow).toBeDefined(); expect(panel.contains(allow)).toBe(false); expect(allow.closest('[data-slot="message-scroller-item"]')?.textContent).toContain("From Storage research");
  await act(async () => allow.click());
  expect(api.resolveApproval).toHaveBeenCalledWith("history-one", "child-approval", "allow", undefined);
  await act(async () => {
    emit(11, "approval_decision", { providerSource: source, approvalId: "child-approval", decision: "allow" });
    emit(12, "question_request", { providerSource: source, questionId: "child-question", questions: [{ id: "choice", question: "Which store?", header: "Store", multiSelect: false, allowText: false, options: [{ id: "local", label: "Local", description: "" }] }] });
    emit(13, "session_status", { status: "awaiting_question" });
  });
  expect(container.textContent).toContain("Needs you · Answer requested");
  const question = container.querySelector<HTMLElement>('[data-slot="question-card"]')!;
  expect(panel.contains(question)).toBe(false); expect(question.closest('[data-slot="message-scroller-item"]')?.textContent).toContain("From Storage research");
  await act(async () => question.querySelector<HTMLElement>('[role="radio"]')!.click());
  await act(async () => [...question.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Send answer")!.click());
  expect(api.resolveQuestion).toHaveBeenCalledWith("history-one", "child-question", { choice: "local" });
  await connect("reconnecting");
  expect(groupButton.textContent).toContain("1 unknown");
  await act(async () => groupButton.click());
  expect(panel.textContent).toContain("Last known: running");
  await act(async () => emit(14, "native_agent_status", { providerSource: source, state: "succeeded", freshness: "current", stopConfirmed: false }));
  await connect();
  expect(groupButton.textContent).toContain("1 completed");
  expect(panel.textContent).toContain("Completed");
  expect(panel.textContent).not.toMatch(/stop unconfirmed/i);
  await act(async () => emit(15, "native_agent_details", { providerSource: source, displayName: "Review storage", prompt: "Compare storage engines.", result: "Use SQLite.", resultTruncated: true }));
  await act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label^="Review storage:"]')!.click());
  expect(panel.querySelectorAll("dd")[0]?.textContent).toBe("Compare storage engines.");
  expect(panel.querySelectorAll("dd")[1]?.textContent).toBe("Use SQLite.");
  expect(panel.textContent).toContain("Final response (partial)");
  expect(panel.textContent).toContain("Private child findings");
  await act(async () => {
    emit(16, "assistant_text", { providerSource: source, providerEventId: "run:message:child:answer", text: "Use SQLite for this project." });
    emit(17, "native_agent_details", { providerSource: source, resultMessageId: "answer" });
  });
  expect(panel.querySelectorAll("dd")[1]?.textContent).toBe("Use SQLite for this project.");
  expect(panel.textContent?.match(/Use SQLite for this project\./g)).toHaveLength(1);
  expect(panel.textContent).not.toContain("Final response (partial)");
  expect(api.streamEvents).toHaveBeenCalledOnce();
});

it("updates parallel child chats at their launch, opens the selected history and returns to the parent", async () => {
  const developer = { id: "history-two", profileId: "dev", profileName: "Developer", prompt: "Implement search", status: "running" } as const;
  const tester = { id: "history-three", profileId: "test", profileName: "Tester", prompt: "Check indexing", status: "running" } as const;
  vi.mocked(api.getSession).mockImplementation(async id => id === developer.id ? { ...sessions[1]!, parentSessionId: "history-one" } : sessions[0]!);
  const update = (seq: number, child: NonNullable<api.AssistantEvent["child"]>) => stream().event({ type: "session_subagent", seq, ts: "", child });
  await mount();
  await act(async () => {
    stream().event(textEvent("Before delegation", 1));
    update(2, developer);
    update(3, tester);
    stream().event(textEvent("Parent continues", 4));
  });
  await connect();
  const panel = viewport()!.querySelector<HTMLElement>('section[aria-label="Harness subagents"]')!;
  const summary = panel.querySelector("button")!;
  expect(summary.getAttribute("aria-expanded")).toBe("false");
  expect(summary.textContent).toContain("2 subagents");
  expect(summary.textContent).toContain("2 running");
  await act(async () => update(5, { ...developer, status: "completed", result: "Search is implemented." }));
  expect(summary.textContent).toContain("1 running · 1 completed");
  expect(viewport()!.textContent).toMatch(/Before delegation.*2 subagents.*Parent continues/);
  await connect("reconnecting");
  expect(summary.textContent).toContain("1 completed · 1 unknown");
  await connect();
  await act(async () => summary.click());
  await act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label^="Developer:"]')!.click());
  expect(panel.textContent).toContain("Implement search");
  expect(panel.textContent).toContain("Search is implemented.");
  expect(panel.textContent).not.toContain("Check indexing");
  const childLink = panel.querySelector<HTMLAnchorElement>('a[href="?session=history-two"]')!;
  await act(async () => childLink.click());
  expect(api.getSession).toHaveBeenCalledWith("history-two");
  expect(window.location.search).toBe("?session=history-two");
  await act(async () => stream(developer.id).event({ type: "subagent_assignment", seq: 1, ts: "", text: developer.prompt }));
  await replay("Child's full transcript", 2, developer.id);
  await connect("connected", developer.id);
  expect(viewport()!.querySelector('[aria-label="Assignment from parent chat"]')?.textContent).toContain(developer.prompt);
  expect(viewport()!.textContent).toContain("Child's full transcript");
  const parentLink = container.querySelector<HTMLAnchorElement>('a[href="?session=history-one"]')!;
  expect(parentLink.textContent).toBe("Parent chat");
  await act(async () => parentLink.click());
  expect(window.location.search).toBe("?session=history-one");
  expect(controls.ui.reportSurfaceState).toHaveBeenCalledWith({ route: "/chats?session=history-one", state: "ready" });
});
