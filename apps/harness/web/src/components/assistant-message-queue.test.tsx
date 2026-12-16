// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssistantConversation } from "./assistant-conversation";
import * as api from "@/lib/assistant-api";
import { connectionModels, listProfiles, type AgentProfile } from "@/lib/profiles-api";
import { readPendingSend } from "@/lib/pending-send";
import { readExecutorDraft } from "@/lib/executor-draft";
import { clearEditDraft, listPreservedDrafts, preserveDraft, readComposerAcceptance, readEditDraft, removeComposerFiles, saveEditDraft, type EditDraft, type OutboxEntry, type OutboxFile, type PreservedDraft } from "@/lib/message-outbox";
import type { MessageQueue, QueueCommand, QueueCommandReply, QueueEntry } from "@/lib/message-queue-api";

const controls = vi.hoisted(() => ({ version: 0, listeners: new Set<() => void>(), hook: {} as Record<string, unknown>, stored: undefined as unknown, saved: [] as PreservedDraft[],
  suggestionHook: {} as Record<string, unknown>, ui: { reportSurfaceState: vi.fn(), getNavigation: () => ({ entries: [] }), navigate: vi.fn() }, interact: vi.fn() }));
vi.mock("@hosty-sdk/app/ui/react", () => ({ useHostyUi: () => controls.ui }));
vi.mock("@/lib/use-message-queue", async () => {
  const { useSyncExternalStore } = await import("react");
  return { useMessageQueue: () => { useSyncExternalStore(listener => { controls.listeners.add(listener); return () => controls.listeners.delete(listener); }, () => controls.version); return controls.hook; } };
});
vi.mock("@/lib/prompt-suggestions", () => ({ usePromptSuggestions: () => controls.suggestionHook }));
vi.mock("@/lib/assistant-api", async original => ({ ...await original<object>(), getHealth: vi.fn(), listSessions: vi.fn(), getSession: vi.fn(), createSession: vi.fn(),
  listAppNames: vi.fn(), listAgentConnections: vi.fn(), streamEvents: vi.fn(), postMessage: vi.fn(), getMessageReceipt: vi.fn(), uploadAttachment: vi.fn(),
  getSessionModels: vi.fn(), getExecutorOptions: vi.fn(), getSessionContextOptions: vi.fn(), changeSessionContext: vi.fn() }));
vi.mock("@/lib/profiles-api", async original => ({ ...await original<object>(), listProfiles: vi.fn(), connectionModels: vi.fn() }));
vi.mock("@/lib/message-outbox", async original => ({ ...await original<object>(),
  readEditDraft: vi.fn(async () => controls.stored), saveEditDraft: vi.fn(async value => {
    const previous = controls.stored as EditDraft | undefined;
    const pending = (id: string) => id === "pending" || id.startsWith("pending:");
    if (previous && previous.entryId === value.entryId && previous.reservationId !== value.reservationId && !pending(value.reservationId)
      && !(pending(previous.reservationId) && previous.viewId === value.viewId)) throw new Error("This edit moved to another view.");
    controls.stored = value;
  }),
  clearEditDraft: vi.fn(async (_scope, _entryId, reservationId) => { if ((controls.stored as EditDraft | undefined)?.reservationId === reservationId) controls.stored = undefined; }),
  listPreservedDrafts: vi.fn(async () => [...controls.saved]),
  listOutbox: vi.fn(async () => []),
  readComposerAcceptance: vi.fn(async () => undefined),
  removeComposerFiles: vi.fn(async () => {}),
  preserveDraft: vi.fn(async (_scope, value: PreservedDraft) => { if (!controls.saved.some(draft => draft.id === value.id)) controls.saved.push(value); }),
  removePreservedDraft: vi.fn(async (_scope, id: string) => { controls.saved = controls.saved.filter(draft => draft.id !== id); }),
}));
vi.mock("@/lib/development-api", async original => ({ ...await original<object>(), useDevelopmentInventory: () => ({ workspaces: [], loading: false, error: "", refresh: vi.fn() }) }));
vi.mock("./speech-input", () => ({ SpeechInput: () => null }));
vi.mock("./session-credentials", () => ({ SessionCredentials: () => null }));
vi.mock("./app-context-picker", () => ({ AppContextPicker: () => null }));
vi.mock("./ui/message-scroller", async original => {
  const Wrap = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return { ...await original<object>(), ...Object.fromEntries(["MessageScroller", "MessageScrollerProvider", "MessageScrollerViewport", "MessageScrollerContent", "MessageScrollerItem"].map(name => [name, Wrap])), MessageScrollerButton: () => null };
});
let root: Root, container: HTMLDivElement;
let emit: (event: api.AssistantEvent) => void;
const session: api.AssistantSession = { id: "queue-chat", createdBy: "owner", title: "Queue chat", status: "running", createdAt: "" };
const otherSession: api.AssistantSession = { ...session, id: "queue-chat-b", title: "Another queue chat" };
const blank = (): MessageQueue => ({ version: 1, installationId: "install", ownerId: "owner", revision: 1, paused: true, entries: [], updatedAt: "" });
const enqueue = vi.fn(), perform = vi.fn(), retryLocal = vi.fn(), recoverLocal = vi.fn(), completeComposerDraft = vi.fn(), saveComposerFileEdits = vi.fn();
const input = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
const button = (name: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.getAttribute("aria-label") === name || button.textContent === name)!;
const mount = () => act(async () => root.render(<AssistantConversation fullPage />));
const update = (queue: MessageQueue) => { controls.hook.queue = queue; controls.version++; controls.listeners.forEach(listener => listener()); };
const write = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
});
const send = () => act(async () => { container.querySelector('form[aria-label="Message composer"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
const click = (name: string) => act(async () => button(name).click());
const switchSession = (sessionId: string) => act(async () => window.dispatchEvent(new MessageEvent("message", {
  source: window.parent, data: { type: "hosty:open-assistant-session", sessionId },
})));
const chooseFile = (file: File) => act(async () => {
  const chooser = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(chooser, "files", { configurable: true, value: [file] });
  chooser.dispatchEvent(new Event("change", { bubbles: true }));
});
const entry = (): QueueEntry => ({ id: "queued-one", text: "Original queued message", attachments: [], state: "queued", createdAt: "" });
const reply = (queue: MessageQueue): QueueCommandReply => ({ queue, result: { revision: queue.revision } });
function reserve(command: Extract<QueueCommand, { type: "reserve_edit" }>) {
  const queue = controls.hook.queue as MessageQueue;
  const current = queue.entries[0]!;
  const next: MessageQueue = { ...queue, revision: queue.revision + 1, entries: [{ ...current, state: "editing", edit: {
    reservationId: "reservation", viewId: command.viewId, generation: 1, text: current.text, attachments: current.attachments,
    stashedDraft: { text: command.stashedDraft.text, attachments: [] },
  } }] };
  update(next); return reply(next);
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks();
  controls.stored = undefined; controls.saved = []; controls.listeners.clear(); controls.version++;
  controls.suggestionHook = { cards: new Map(), receive: vi.fn(), interact: controls.interact,
    preference: { enabled: false, revision: 0 }, suggestion: null, select: vi.fn(), dismiss: vi.fn(), toggle: vi.fn(), retryInsertion: vi.fn() };
  controls.hook = { queue: blank(), scope: "scope", outbox: [], busy: false, operation: null, error: null, enqueue, perform, retryLocal, recoverLocal,
    composerDraft: null, composerDraftReady: true, composerFiles: [], saveComposerFileEdits, completeComposerDraft, receive: vi.fn(), refresh: vi.fn() };
  saveComposerFileEdits.mockReset().mockImplementation(async (_id: string, selection: OutboxFile[]) => {
    controls.hook.editedComposerFiles = selection;
    update(blank());
  });
  completeComposerDraft.mockReset().mockResolvedValue(undefined);
  enqueue.mockReset().mockResolvedValue(undefined); perform.mockReset().mockImplementation(async command => {
    if (command?.type === "reserve_edit") return reserve(command);
    const queue = controls.hook.queue as MessageQueue;
    const next = { ...queue, revision: queue.revision + 1, entries: queue.entries.map(row => ({ ...row, state: "queued" as const, edit: undefined })) };
    update(next); return reply(next);
  });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-width: 1100px"), addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.mocked(api.getHealth).mockResolvedValue({ name: "fixture", available: true }); vi.mocked(api.listSessions).mockResolvedValue([session]);
  vi.mocked(api.getSession).mockImplementation(async id => id === otherSession.id ? otherSession : session); vi.mocked(api.createSession).mockResolvedValue(session); vi.mocked(api.listAppNames).mockResolvedValue({});
  vi.mocked(api.listAgentConnections).mockResolvedValue({ connections: [], defaultId: null });
  vi.mocked(api.getExecutorOptions).mockResolvedValue({ blockedReason: "Wait for the final reply.", selectionRevision: 0 });
  vi.mocked(api.streamEvents).mockImplementation(async (_id, event, _signal, state) => { emit = event; state?.("connected"); });
  localStorage.setItem("hosty.assistant.session", session.id); window.history.replaceState({}, "", "/assistant?session=queue-chat");
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("uses the normal composer Send with a reinstalled account's current model catalog", async () => {
  const restored = { ...session, status: "idle", providerLocked: true, connectionId: "legacy-selection",
    connectionRevision: "1", executionSelection: { model: "shared-model", reasoningEffort: null } };
  vi.mocked(api.listSessions).mockResolvedValue([restored]); vi.mocked(api.getSession).mockResolvedValue(restored);
  vi.mocked(api.getSessionModels).mockResolvedValue({ revision: "current", models: [{ id: "shared-model", label: "Restored model", efforts: [] }] });
  update({ ...blank(), paused: false });
  await mount(); await write("Continue the thread");
  expect(button("Agent settings: Restored model · Default effort")).toBeDefined();
  expect(button("Send").disabled).toBe(false);
  await click("Send");
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "Continue the thread", files: [], attachments: [] }));
  expect(api.changeSessionContext).not.toHaveBeenCalled();
  expect(api.getSessionContextOptions).not.toHaveBeenCalled();
});

it("keeps context settings reachable when the original model disappeared and the provider is offline", async () => {
  const old = { ...session, status: "failed", providerLocked: true, connectionId: "retained-selection", connectionRevision: "1",
    executionSelection: { model: "retired-model", reasoningEffort: null } };
  vi.mocked(api.listSessions).mockResolvedValue([old]); vi.mocked(api.getSession).mockResolvedValue(old);
  vi.mocked(api.getHealth).mockResolvedValue({ name: "Agent", available: false, reason: "Provider offline" });
  vi.mocked(api.getSessionModels).mockRejectedValueOnce(new api.AssistantApiError("provider_unavailable", "Provider offline", 503));
  vi.mocked(api.getSessionContextOptions).mockRejectedValueOnce(new api.AssistantApiError("provider_unavailable", "Provider offline", 503))
    .mockResolvedValueOnce({ currentConnectionId: "current", selectionRevision: 3,
      connections: [{ id: "current", name: "Original account", bindingRevision: "current-binding", canResume: true }] });
  vi.mocked(connectionModels).mockResolvedValueOnce({ revision: "current", models: [{ id: "new-model", label: "New model", efforts: [] }] });
  await mount(); await write("My draft");
  await act(async () => settingsTrigger().click());
  const dialogButton = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label)!;
  await act(async () => dialogButton("Change session context…").click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Provider offline");
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Configure an account");
  await act(async () => dialogButton("Refresh connections").click());
  expect(setting("Model").textContent).toContain("retired-model (unavailable)");
  expect(dialogButton("Review verified resume").disabled).toBe(true);
  await pickExecutor("Model", "New model");
  expect(dialogButton("Review verified resume").disabled).toBe(false);
  await act(async () => dialogButton("Cancel").click());
  expect(input().value).toBe("My draft"); expect(enqueue).not.toHaveBeenCalled(); expect(api.changeSessionContext).not.toHaveBeenCalled();
});

it("keeps an old prompt suggestion in the transcript without inserting it into the new context", async () => {
  const idle = { ...session, status: "idle" };
  vi.mocked(api.listSessions).mockResolvedValue([idle]); vi.mocked(api.getSession).mockResolvedValue(idle);
  const suggestion = { suggestionId: "previous", sessionId: session.id, userId: session.createdBy, text: "Earlier suggested action",
    state: "available", answerSeq: 1 };
  controls.suggestionHook.suggestion = suggestion;
  controls.suggestionHook.cards = new Map([[suggestion.suggestionId, suggestion]]);
  await mount();
  await act(async () => {
    emit({ ...suggestion, seq: 2, ts: "", type: "prompt_suggestion_created" });
    emit({ seq: 3, ts: "", type: "notice", contextChanged: true, message: "Fresh context" });
  });
  expect(container.textContent).toContain(suggestion.text);
  expect(input().placeholder).not.toContain(suggestion.text);
  expect(container.querySelector('[data-slot="prompt-suggestion"] button')).toBeNull();
  await act(async () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
  expect(controls.suggestionHook.select).not.toHaveBeenCalled();
});

const analyst: AgentProfile = { id: "analyst", name: "Analyst", revision: 1, instructions: "Analyze the issue", skillIds: [], description: "",
  model: "analysis-model", reasoningEffort: null, connectionId: "current" };
const engineer: AgentProfile = { ...analyst, id: "engineer", name: "Engineer", instructions: "Implement the fix", model: "coding-model",
  revision: 4, connectionId: "other" };
const highEffort = { id: "high", label: "High" };
const analysisCatalog = { revision: "a", defaultModel: "analysis-model", models: [
  { id: "analysis-model", label: "Analysis model", efforts: [highEffort] },
  { id: "review-model", label: "Review model", efforts: [highEffort] },
  { id: "brief-model", label: "Brief model", efforts: [] },
] };
const codingCatalog = { revision: "b", defaultModel: "coding-model", models: [{ id: "coding-model", label: "Coding model", efforts: [] }] };
const setting = (label: string) => document.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')!;
const settingsAction = (label: string) => [...document.querySelectorAll("button")].find(node => node.textContent === label)!;
const settingsTrigger = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Agent settings:"]')!;
async function openExecutorSettings(reasoningEffort: string | null = null, model: string | null = analyst.model) {
  const idle = { ...session, status: "idle", providerLocked: true, profileLocked: true, connectionId: "current", connectionRevision: 1,
    selectionRevision: 8, agentProfile: analyst, executionSelection: { model, reasoningEffort } };
  vi.mocked(api.getSession).mockResolvedValue(idle); vi.mocked(api.listSessions).mockResolvedValue([idle]);
  vi.mocked(api.getSessionModels).mockResolvedValue(analysisCatalog);
  vi.mocked(api.getExecutorOptions).mockResolvedValue({ blockedReason: null, selectionRevision: 8, replySeq: 15 });
  vi.mocked(api.listAgentConnections).mockResolvedValue({ defaultId: "current", connections: [
    { id: "current", name: "Personal", available: true, revision: 1, bindingRevision: "a".repeat(64),
      provider: { appId: "first", installationId: "first-install", key: "agent", name: "First provider" } },
    { id: "other", name: "Personal", available: true, revision: 1, bindingRevision: "b".repeat(64),
      provider: { appId: "second", installationId: "second-install", key: "agent", name: "Second provider" } },
  ] });
  vi.mocked(listProfiles).mockResolvedValue({ defaultId: null, revision: 1, profiles: [analyst, engineer] });
  vi.mocked(connectionModels).mockImplementation(async id => id === "current" ? analysisCatalog : codingCatalog);
  await mount();
  await act(async () => emit({ type: "assistant_text", text: "Two issues found.", seq: 15, ts: "" }));
  await act(async () => settingsTrigger().click());
}
async function pickExecutor(field: string, value: string) {
  await act(async () => setting(field).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(option => option.textContent === value);
  expect(item).toBeDefined();
  await act(async () => item!.click());
}
it.each([
  { type: "assistant_text", text: "Complete final reply" },
  { type: "result", status: "success" },
  { type: "provider_history_order", target: "run:message:root:final", messageText: "Recovered final reply" },
])("refreshes open, blocked settings on a late $type after idle", async event => {
  vi.mocked(api.getExecutorOptions).mockResolvedValueOnce({ blockedReason: "Wait for the complete final reply.", selectionRevision: 8 });
  await openExecutorSettings();
  expect(document.body.textContent).toContain("Wait for the complete final reply.");
  expect(api.getExecutorOptions).toHaveBeenCalledOnce();
  await act(async () => emit({ type: "assistant_delta", text: "partial", seq: 16, ts: "" }));
  expect(api.getExecutorOptions).toHaveBeenCalledOnce();
  await act(async () => emit({ ...event, seq: 17, ts: "" }));
  expect(api.getExecutorOptions).toHaveBeenCalledTimes(2);
  expect(setting("Agent profile").disabled).toBe(false);
});
it.each([new TypeError("Connection lost"), new api.AssistantApiError("provider_unavailable", "Contact lost", 503),
  new api.AssistantApiError("queue_attachment_missing", "File unavailable during recovery", 409)])("stages a specialist and recovers an uncertain send with the draft and an uploaded file (%s)", async failure => {
  await openExecutorSettings(); await pickExecutor("Agent profile", "Engineer");
  expect(setting("Provider").textContent).toContain("Second provider · Personal");
  expect(setting("Provider").disabled).toBe(true);
  expect(container.textContent).toContain("Engineer · Second provider · Personal will receive the previous final reply");
  expect(api.changeSessionContext).not.toHaveBeenCalled(); expect(api.postMessage).not.toHaveBeenCalled();
  await click("Agent settings: Coding model · Default effort");
  await write("Fix only the first issue"); await chooseFile(new File(["trace"], "trace.txt"));
  vi.mocked(api.uploadAttachment).mockResolvedValueOnce({ name: "trace.txt", size: 5 });
  vi.mocked(api.postMessage).mockRejectedValueOnce(failure);
  await send();
  const retained = readPendingSend(session.id)!;
  expect(retained.executorChange).toEqual({ profileId: "engineer", profileRevision: 4, connectionId: "other", expectedBinding: "b".repeat(64),
    expectedRevision: 8, model: "coding-model", reasoningEffort: null, replySeq: 15 });
  expect(api.postMessage).toHaveBeenCalledExactlyOnceWith(session.id, "Fix only the first issue", ["trace.txt"], 0, false, 8,
    retained.clientRequestId, false, retained.executorChange);
  await act(async () => root.unmount()); root = createRoot(container); await mount();
  expect(input().value).toBe("Fix only the first issue"); expect(enqueue).not.toHaveBeenCalled();
  vi.mocked(api.getMessageReceipt).mockResolvedValueOnce({ state: "accepted", clientRequestId: retained.clientRequestId });
  await click("Retry send");
  expect(api.postMessage).toHaveBeenCalledOnce(); expect(api.uploadAttachment).toHaveBeenCalledOnce();
  expect(readPendingSend(session.id)).toBeNull(); expect(readExecutorDraft(session.id)).toBeNull(); expect(input().value).toBe("");
});
it("shows a direct executor send waiting for capacity and reads its original receipt after admission", async () => {
  await openExecutorSettings(); await pickExecutor("Agent profile", "Engineer");
  await click("Agent settings: Coding model · Default effort"); await write("Solve the first issue");
  vi.mocked(api.postMessage).mockImplementationOnce(async (_id, _text, _files, _revision, _details, _selection, clientRequestId) => {
    vi.mocked(api.getSession).mockResolvedValue({ ...session, lastEventSeq: 16, selectionRevision: 9, waitingForProviderCapacity: true,
      sourceAdmission: { clientRequestId, state: "dispatching" } });
    throw new api.AssistantApiError("provider_busy", "Provider capacity is occupied.", 409);
  });
  await send();
  const request = readPendingSend(session.id)!;
  expect(container.textContent).toContain("concurrent session limit");
  expect(container.textContent).not.toContain("Provider capacity is occupied.");
  expect(button("Retry send")).toBeUndefined();
  expect(input().value).toBe("Solve the first issue");

  vi.mocked(api.getSession).mockResolvedValue({ ...session, lastEventSeq: 17, selectionRevision: 9 });
  vi.mocked(api.getMessageReceipt).mockResolvedValueOnce({ state: "accepted", clientRequestId: request.clientRequestId });
  await act(async () => emit({ type: "session_status", seq: 17, ts: "", status: "running", waitingForProviderCapacity: false }));
  expect(api.getMessageReceipt).toHaveBeenCalledExactlyOnceWith(session.id, request.clientRequestId);
  expect(readPendingSend(session.id)).toBeNull();
  expect(api.postMessage).toHaveBeenCalledOnce();
});

it.each([[413, "executor_input_too_large"], [503, "executor_target_unavailable"]] as const)("keeps the draft and uploaded attachment editable after pre-admission refusal %i/%s", async (status, code) => {
  await openExecutorSettings(); await pickExecutor("Agent profile", "Engineer");
  await click("Agent settings: Coding model · Default effort");
  await write("Fix the first issue"); await chooseFile(new File(["trace"], "trace.txt"));
  const uploaded = { name: "trace.txt", size: 5 };
  vi.mocked(api.uploadAttachment).mockResolvedValueOnce(uploaded);
  vi.mocked(api.postMessage).mockRejectedValueOnce(new api.AssistantApiError(code, "Request refused before admission", status));
  await send();
  expect(input().value).toBe("Fix the first issue"); expect(input().disabled).toBe(false);
  expect(readPendingSend(session.id)).toBeNull(); expect(button("Retry send")).toBeUndefined();
  expect(button("Clear selection").disabled).toBe(false); expect(enqueue).not.toHaveBeenCalled();
  await click("Clear selection"); await send();
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "Fix the first issue", files: [], attachments: [uploaded] }));
  expect(api.postMessage).toHaveBeenCalledOnce(); expect(api.uploadAttachment).toHaveBeenCalledOnce();
});
it("allows a refused attachment to be removed and the message sent to the same specialist", async () => {
  const stored = { name: "missing.txt", size: 5 };
  localStorage.setItem("hosty.assistant.attachments." + session.id, JSON.stringify([stored]));
  await openExecutorSettings(); await pickExecutor("Agent profile", "Engineer");
  await click("Agent settings: Coding model · Default effort"); await write("Fix the first issue");
  vi.mocked(api.postMessage).mockRejectedValueOnce(new TypeError("Response lost"));
  await send();
  const first = readPendingSend(session.id)!;
  expect(first.executorChange?.profileId).toBe(engineer.id);
  vi.mocked(api.getMessageReceipt).mockRejectedValueOnce(new api.AssistantApiError("message_request_not_found", "Not admitted", 404));
  vi.mocked(api.postMessage).mockRejectedValueOnce(new api.AssistantApiError("executor_attachments_rejected", "Reattach missing.txt", 409));
  await click("Retry send");
  expect(readPendingSend(session.id)).toBeNull(); expect(input().value).toBe("Fix the first issue");
  expect(readExecutorDraft(session.id)?.choice).toEqual(first.executorChange);
  await click("Remove missing.txt");
  vi.mocked(api.postMessage).mockImplementationOnce(async (_id, _text, _files, _revision, _details, _selection, clientRequestId) =>
    ({ state: "accepted", clientRequestId: clientRequestId! }));
  await send();
  const sent = vi.mocked(api.postMessage).mock.calls;
  expect(sent).toHaveLength(3); expect(sent[1]).toEqual(sent[0]);
  expect(sent[2]).toEqual([session.id, first.text, [], 0, false, 8, expect.any(String), false, first.executorChange]);
  expect(sent[2]![6]).not.toBe(first.clientRequestId); expect(input().value).toBe("");
});
it("keeps another tab’s attachment edits while uploading for a new executor and asks to review before sending", async () => {
  const key = "hosty.assistant.attachments." + session.id;
  const removed = { name: "removed.txt", size: 6 }, replacement = { name: "replacement.txt", size: 7 }, uploaded = { name: "trace.txt", size: 5 };
  localStorage.setItem(key, JSON.stringify([removed]));
  await openExecutorSettings(); await pickExecutor("Agent profile", "Engineer");
  await click("Agent settings: Coding model · Default effort"); await write("Fix the issue");
  await chooseFile(new File(["trace"], "trace.txt"));
  vi.mocked(api.uploadAttachment).mockImplementationOnce(async () => {
    localStorage.setItem(key, JSON.stringify([replacement])); return uploaded;
  });
  await send();
  expect(api.postMessage).not.toHaveBeenCalled(); expect(readPendingSend(session.id)).toBeNull();
  expect(input().value).toBe("Fix the issue"); expect(container.textContent).toContain("The attachments changed in another view");
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual([replacement, uploaded]);
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).not.toContain(removed.name);
  vi.mocked(api.postMessage).mockImplementationOnce(async (_id, _text, _files, _revision, _details, _selection, clientRequestId) =>
    ({ state: "accepted", clientRequestId: clientRequestId! }));
  await send();
  expect(api.uploadAttachment).toHaveBeenCalledOnce();
  expect(vi.mocked(api.postMessage).mock.calls[0]?.[2]).toEqual([replacement.name, uploaded.name]);
});
it.each([true, false])("reviews a changed profile using its new connection (available=%s)", async available => {
  await openExecutorSettings(); await pickExecutor("Agent profile", "Engineer");
  const staged = readExecutorDraft(session.id);
  const changed = { ...engineer, revision: 5, connectionId: available ? "current" : "missing", model: analyst.model };
  vi.mocked(listProfiles).mockResolvedValue({ defaultId: null, revision: 2, profiles: [analyst, changed] });
  const connections = await api.listAgentConnections();
  if (available) vi.mocked(api.listAgentConnections).mockResolvedValue({ ...connections, connections: connections.connections.filter(c => c.id === "current") });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  const review = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Use current settings")!;
  expect(review.disabled).toBe(!available);
  await act(async () => review.click());
  if (available) {
    expect(readExecutorDraft(session.id)?.choice).toMatchObject({ profileId: changed.id, profileRevision: 5, connectionId: "current",
      expectedBinding: "a".repeat(64), model: analyst.model });
  } else expect(readExecutorDraft(session.id)).toEqual(staged);
});
it("retains supported effort across staged models and explains the fallback on a model with no levels", async () => {
  await openExecutorSettings("high");
  await pickExecutor("Agent profile", "No profile");
  await pickExecutor("Model", "Review model");
  expect(readExecutorDraft(session.id)?.choice).toMatchObject({ model: "review-model", reasoningEffort: "high" });
  expect(settingsTrigger().getAttribute("aria-label")).toBe("Agent settings: Review model · High");
  await pickExecutor("Model", "Brief model");
  expect(readExecutorDraft(session.id)?.choice).toMatchObject({ model: "brief-model", reasoningEffort: null });
  expect(settingsTrigger().getAttribute("aria-label")).toBe("Agent settings: Brief model · Default effort");
  expect(document.body.textContent).toContain("Reasoning effort high is unavailable for this model. Using the default effort.");
});

it.each([true, false])("validates a manual provider with the popover closed and keeps supported effort (%s)", async compatible => {
  await openExecutorSettings("high");
  await pickExecutor("Agent profile", "No profile");
  const catalog = compatible ? { ...codingCatalog, models: [{ ...codingCatalog.models[0], efforts: [highEffort] }] } : codingCatalog;
  vi.mocked(connectionModels).mockImplementation(async id => id === "current" ? analysisCatalog : catalog);
  let loadCatalog!: (catalog: api.ModelCatalog) => void;
  vi.mocked(connectionModels).mockImplementationOnce(() => new Promise<api.ModelCatalog>(resolve => { loadCatalog = resolve; }));
  await pickExecutor("Provider", "Second provider · Personal");
  expect(setting("Model").disabled).toBe(true);
  expect(setting("Reasoning effort").textContent).toContain("high");
  expect(document.body.textContent).toContain("Checking model and effort…");
  await act(async () => settingsTrigger().click());
  await write("Continue the investigation");
  expect(button("Send").disabled).toBe(true);
  await send();
  expect(api.postMessage).not.toHaveBeenCalled(); expect(enqueue).not.toHaveBeenCalled();

  await act(async () => loadCatalog(catalog));
  expect(readExecutorDraft(session.id)?.choice).toMatchObject({ connectionId: "other", model: null, reasoningEffort: compatible ? "high" : null });
  expect(settingsTrigger().getAttribute("aria-label")).toBe(
    compatible ? "Agent settings: Coding model (default) · High" : "Agent settings: Coding model (default) · Default effort");
  expect(button("Send").disabled).toBe(false);
  await act(async () => settingsTrigger().click());
  expect(setting("Provider").textContent).toContain("Second provider · Personal");
  expect(document.body.textContent?.includes("Reasoning effort high is unavailable")).toBe(!compatible);
  await act(async () => update({ ...blank(), entries: [entry()] }));
  expect(setting("Agent profile").disabled).toBe(true);
  expect(setting("Provider").textContent).toContain("Second provider · Personal");
  expect(setting("Model").textContent).toContain("Coding model");
  expect(button("Send").disabled).toBe(true);
  await act(async () => update(blank()));
  await act(async () => settingsTrigger().click());
  vi.mocked(api.postMessage).mockImplementationOnce(async (_id, _text, _files, _revision, _details, _selection, clientRequestId) =>
    ({ state: "accepted", clientRequestId: clientRequestId! }));
  await send();
  expect(vi.mocked(api.postMessage).mock.calls[0]?.[8]).toMatchObject({ connectionId: "other", reasoningEffort: compatible ? "high" : null });
});

it("sends a default-only handoff while optional model choices are unavailable", async () => {
  await openExecutorSettings(null, null);
  await pickExecutor("Agent profile", "No profile");
  let rejectCatalog!: (error: Error) => void;
  vi.mocked(connectionModels).mockImplementationOnce(() => new Promise<api.ModelCatalog>((_resolve, reject) => { rejectCatalog = reject; }));
  await pickExecutor("Provider", "Second provider · Personal");
  expect(readExecutorDraft(session.id)).toMatchObject({ choice: { model: null, reasoningEffort: null, connectionId: "other" } });
  expect(readExecutorDraft(session.id)?.inheritSelection).toBeUndefined();
  expect(setting("Model").disabled).toBe(true);
  await write("Continue with agent defaults");
  expect(button("Send").disabled).toBe(false);
  await act(async () => rejectCatalog(new Error("Model catalog is unavailable")));
  expect(button("Send").disabled).toBe(false);
  expect(settingsAction("Retry models").disabled).toBe(false);
  expect(document.body.textContent).toContain("Model catalog is unavailable");

  vi.mocked(api.postMessage).mockImplementationOnce(async (_id, _text, _files, _revision, _details, _selection, clientRequestId) =>
    ({ state: "accepted", clientRequestId: clientRequestId! }));
  await send();
  expect(vi.mocked(api.postMessage).mock.calls[0]?.[8]).toMatchObject({ connectionId: "other", model: null, reasoningEffort: null });
});

it.each(["button", "reopen", "focus"] as const)("revalidates a staged model catalog on %s and keeps the selected effort visible", async refresh => {
  await openExecutorSettings("high");
  await pickExecutor("Agent profile", "No profile");
  if (refresh === "reopen") await act(async () => settingsTrigger().click());
  let loadCatalog!: (catalog: api.ModelCatalog) => void;
  vi.mocked(connectionModels).mockImplementationOnce(() => new Promise<api.ModelCatalog>(resolve => { loadCatalog = resolve; }));
  await act(async () => {
    if (refresh === "button") settingsAction("Refresh models").click();
    else if (refresh === "reopen") settingsTrigger().click();
    else window.dispatchEvent(new Event("focus"));
  });
  expect(settingsTrigger().getAttribute("aria-label")).toBe("Agent settings: Analysis model · High");
  expect(setting("Model").disabled).toBe(true);
  await write("Keep the selection");
  expect(button("Send").disabled).toBe(true);
  await act(async () => loadCatalog({ ...analysisCatalog, models: [{ ...analysisCatalog.models[0], efforts: [] }] }));

  expect(readExecutorDraft(session.id)?.choice.reasoningEffort).toBe("high");
  expect(settingsTrigger().getAttribute("aria-label")).toBe("Agent settings: Analysis model · high (unavailable)");
  expect(document.body.textContent).toContain("This model does not support the selected reasoning effort.");
  await send();
  expect(api.postMessage).not.toHaveBeenCalled(); expect(enqueue).not.toHaveBeenCalled();
  await pickExecutor("Reasoning effort", "Default effort");
  expect(button("Send").disabled).toBe(false);
});

it("checks a freshly staged choice against the new catalog after clearing the same binding", async () => {
  await openExecutorSettings("high");
  vi.mocked(connectionModels).mockResolvedValueOnce({ ...analysisCatalog, models: [{ ...analysisCatalog.models[0], efforts: [] }] });
  await pickExecutor("Agent profile", "No profile");
  expect(readExecutorDraft(session.id)?.choice.reasoningEffort).toBeNull();
  await click("Clear selection");
  expect(readExecutorDraft(session.id)).toBeNull();

  let loadCatalog!: (catalog: api.ModelCatalog) => void;
  vi.mocked(connectionModels).mockImplementationOnce(() => new Promise<api.ModelCatalog>(resolve => { loadCatalog = resolve; }));
  await pickExecutor("Agent profile", "No profile");
  expect(readExecutorDraft(session.id)?.choice.reasoningEffort).toBe("high");
  await act(async () => loadCatalog(analysisCatalog));
  expect(readExecutorDraft(session.id)?.choice.reasoningEffort).toBe("high");
  expect(settingsTrigger().getAttribute("aria-label")).toBe("Agent settings: Analysis model · High");
});

it("uses the saved profile preset when a different effort is selected on the current provider", async () => {
  await openExecutorSettings("high");
  await pickExecutor("Agent profile", "Engineer");
  expect(readExecutorDraft(session.id)?.choice).toMatchObject({ profileId: "engineer", model: "coding-model", reasoningEffort: null });
  expect(settingsTrigger().getAttribute("aria-label")).toBe("Agent settings: Coding model · Default effort");
});

it("stages a manual provider after clearing a locked profile and keeps the draft on a stale or busy handoff", async () => {
  await openExecutorSettings(); await pickExecutor("Agent profile", "No profile"); await pickExecutor("Provider", "Second provider · Personal");
  await pickExecutor("Model", "Coding model"); await click("Agent settings: Coding model · Default effort");
  await write("Repair the issue");
  expect(readExecutorDraft(session.id)?.choice).toMatchObject({ profileId: null, model: "coding-model", connectionId: "other" });
  await act(async () => update({ ...blank(), entries: [entry()] }));
  expect(button("Send").disabled).toBe(true); await send();
  await act(async () => update(blank()));
  vi.mocked(api.getExecutorOptions).mockResolvedValue({ blockedReason: null, selectionRevision: 8, replySeq: 22 });
  await send();
  expect(container.textContent).toContain("reply or agent settings changed");
  expect(input().value).toBe("Repair the issue"); expect(enqueue).not.toHaveBeenCalled(); expect(api.postMessage).not.toHaveBeenCalled();
  await click("Clear selection"); await send(); expect(enqueue).toHaveBeenCalledOnce();
});

it("locks the submitted draft until Harness confirms the queue while the previous run stays stoppable", async () => {
  let accepted!: () => void;
  enqueue.mockImplementationOnce(() => new Promise<void>(resolve => { accepted = resolve; }));
  await mount(); await write("First message"); await chooseFile(new File(["first bytes"], "first.txt")); await send();
  expect(input().disabled).toBe(true); expect(input().value).toBe("First message");
  expect(button("Stop").disabled).toBe(false); expect(button("Send").disabled).toBe(true);
  expect(container.querySelector<HTMLInputElement>('input[type="file"]')?.disabled).toBe(true);
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("first.txt");
  expect(container.textContent).toContain("Adding to queue…");
  expect(localStorage.getItem(`hosty.assistant.draft.${session.id}`)).toBe("First message");
  expect(button("Recover draft")).toBeUndefined();
  await act(async () => accepted());
  expect(input().disabled).toBe(false); expect(input().value).toBe("");
  expect(container.querySelector('[aria-label="Attachments to send"]')).toBeNull();
  expect(container.textContent).not.toContain("Adding to queue…");
  expect(api.postMessage).not.toHaveBeenCalled();
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ text: "First message", draftText: "First message" }));
});
it("clears submitted uploaded references durably so reload cannot restore sent attachments", async () => {
  localStorage.setItem(`hosty.assistant.attachments.${session.id}`, JSON.stringify([{ name: "old-file.txt", size: 5 }]));
  await mount(); await write("Inspect attachment"); await send();
  expect(JSON.parse(localStorage.getItem(`hosty.assistant.attachments.${session.id}`)!)).toEqual([]);
  expect(container.querySelector('[aria-label="Attachments to send"]')).toBeNull();
});
it("unlocks the unchanged draft, shows the submission error inline, and lets Send explicitly retry", async () => {
  enqueue.mockRejectedValueOnce(new Error("Sign in to upload this attachment"));
  await mount(); await write("Keep this text"); await chooseFile(new File(["keep bytes"], "keep.txt")); await send();
  expect(input().value).toBe("Keep this text"); expect(input().disabled).toBe(false);
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("keep.txt");
  expect(container.querySelector('form[aria-label="Message composer"] [role="alert"]')?.textContent).toBe("Sign in to upload this attachment");
  expect(button("Recover draft")).toBeUndefined();
  expect(api.postMessage).not.toHaveBeenCalled();
  await send(); expect(enqueue).toHaveBeenCalledTimes(2); expect(input().value).toBe("");
});

it("restores a saved submission to the composer with its file, and waits for an explicit Send", async () => {
  const file = new File(["queued bytes"], "retained.txt");
  controls.hook.composerDraft = { id: "retained-draft", sessionId: session.id, scope: "scope", sequence: 1,
    text: "Retained message", draftText: "Retained message", files: [{ id: "upload", name: file.name, type: file.type, bytes: file }],
    attachments: [], error: "The attachment upload failed." } satisfies OutboxEntry;
  await mount();
  expect(enqueue).not.toHaveBeenCalled(); expect(input().value).toBe("Retained message"); expect(input().disabled).toBe(false);
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("retained.txt");
  expect(container.querySelector('form[aria-label="Message composer"] [role="alert"]')?.textContent).toBe("The attachment upload failed.");
  expect(button("Recover draft")).toBeUndefined();
  await send();
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ composerDraftId: "retained-draft", text: "Retained message",
    files: [expect.objectContaining({ name: "retained.txt" })] }));
});

function uncertainDraft(files: File[] = []): OutboxEntry {
  const id = "unknown-draft", draftText = "Original message";
  return { id, scope: "scope", sessionId: session.id, sequence: 1, composer: true, text: draftText, draftText, attachments: [],
    files: files.map((file, index) => ({ id: `original-file-${index}`, name: file.name, type: file.type, bytes: file })), error: "The response was lost.",
    command: { requestId: "original-request", expectedRevision: 1, command: { type: "enqueue", entryId: id, text: draftText, attachments: [] } } };
}

it("requires explicitly sending the original message when the edited draft is empty", async () => {
  const row = uncertainDraft(); controls.hook.composerDraft = row;
  await mount(); expect(button("Send")).toBeDefined();
  await write("");
  expect(button("Send original message").disabled).toBe(false);
  expect(container.textContent).toContain("Harness may queue the original text and attachments");
  await act(async () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  expect(enqueue).not.toHaveBeenCalled();
  await click("Send original message");
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ composerDraftId: row.id, draftText: "" }));
});

it("records a genuine text-only edit even before the other tab's enqueue command exists", async () => {
  const row = uncertainDraft([new File(["original bytes"], "original.txt")]);
  controls.hook.composerDraft = { ...row, command: undefined, error: undefined };
  await mount();
  expect(saveComposerFileEdits).not.toHaveBeenCalled();
  await write("");
  expect(saveComposerFileEdits).toHaveBeenCalledExactlyOnceWith(row.id, [expect.objectContaining({ id: row.files[0]!.id })]);
  expect(enqueue).not.toHaveBeenCalled();
});

it("stores replacement and clipboard files before retry and restores them even after a failed retry", async () => {
  const row = uncertainDraft([new File(["old bytes"], "old.txt")]);
  controls.hook.composerDraft = row;
  await mount();
  await click("Remove old.txt");
  await chooseFile(new File(["new bytes"], "replacement.txt"));
  await act(async () => {
    const image = new File(["image bytes"], "pasted.png", { type: "image/png" });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { items: [{ kind: "file", type: image.type, getAsFile: () => image }] } });
    input().dispatchEvent(event);
  });
  expect(saveComposerFileEdits).toHaveBeenLastCalledWith(row.id, [
    expect.objectContaining({ name: "replacement.txt" }), expect.objectContaining({ name: "pasted.png" }),
  ]);
  for (const phase of ["before retry", "after failed retry"]) {
    if (phase === "after failed retry") {
      enqueue.mockRejectedValueOnce(new Error("Retry failed"));
      await click("Send original message");
      expect(container.textContent).toContain("Retry failed");
    }
    await act(async () => root.unmount()); root = createRoot(container);
    await mount();
    const attachments = container.querySelector('[aria-label="Attachments to send"]')?.textContent;
    expect(attachments).toContain("replacement.txt"); expect(attachments).toContain("pasted.png");
    expect(attachments).not.toContain("old.txt");
  }
  expect(enqueue).toHaveBeenCalledTimes(1);
});

it("an unchanged sender keeps another view's file edits when its original submission is acknowledged", async () => {
  const row = uncertainDraft([new File(["old bytes"], "old.txt")]);
  controls.hook.composerDraft = row;
  const replacement = { id: "another-view", name: "another-view.txt", type: "text/plain", bytes: new Blob(["new bytes"]) };
  let acknowledge!: (value: { preserveComposerDraft: boolean }) => void;
  enqueue.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
  await mount(); await click("Send");
  expect(input().disabled).toBe(true);
  await act(async () => {
    controls.hook.editedComposerFiles = [replacement];
    controls.hook.composerDraft = { ...row, accepted: true, error: undefined };
    update(blank()); acknowledge({ preserveComposerDraft: true });
  });
  expect(input().value).toBe(row.draftText);
  expect(localStorage.getItem(`hosty.assistant.draft.${session.id}`)).toBe(row.draftText);
  const attachments = container.querySelector('[aria-label="Attachments to send"]')?.textContent;
  expect(attachments).toContain("another-view.txt"); expect(attachments).not.toContain("old.txt");
  expect(completeComposerDraft).toHaveBeenCalledWith(row.id, [replacement]);
});

it("keeps matching text if another view has already retired the original as an edited draft", async () => {
  const row = uncertainDraft([new File(["old bytes"], "old.txt")]);
  controls.hook.composerDraft = row;
  await mount();
  await act(async () => {
    vi.mocked(readComposerAcceptance).mockResolvedValueOnce({ preserveComposerDraft: true });
    controls.hook.composerDraft = null;
    update(blank());
  });
  expect(input().value).toBe(row.draftText); expect(button("Send").disabled).toBe(false);
  expect(container.querySelector('[aria-label="Attachments to send"]')).toBeNull();
  expect(enqueue).not.toHaveBeenCalled();
});

it("recognizes a replacement file with the same name and size as an edit to an uncertain submission", async () => {
  controls.hook.composerDraft = uncertainDraft([new File(["123"], "same.txt")]);
  await mount(); expect(button("Send")).toBeDefined();
  await click("Remove same.txt"); await chooseFile(new File(["456"], "same.txt"));
  expect(button("Send original message").disabled).toBe(false);
});

it("transfers retained file bytes before retiring a replayed original, restores them on reload, and remembers removal", async () => {
  const row = uncertainDraft([new File(["original bytes"], "carry.txt")]);
  controls.hook.composerDraft = row;
  enqueue.mockImplementationOnce(async () => {
    controls.hook.composerDraft = { ...row, accepted: true, acceptedDraftFiles: row.files, error: undefined };
    update(blank());
    throw new Error("The previous message is in the queue. Your edited draft is ready to send.");
  });
  completeComposerDraft.mockImplementationOnce(async (_id: string, files: OutboxFile[]) => {
    controls.hook.composerDraft = null;
    controls.hook.composerFiles = files;
    update(blank());
  });
  vi.mocked(removeComposerFiles).mockImplementationOnce(async (_scope, removed) => {
    controls.hook.composerFiles = (controls.hook.composerFiles as OutboxFile[]).filter(file => !removed.includes(file.id));
    update(blank());
  });
  await mount(); await write("Edited message"); await click("Send original message");
  expect(input().value).toBe("Edited message");
  expect(completeComposerDraft).toHaveBeenCalledWith(row.id, [expect.objectContaining({ id: row.files[0]!.id, name: "carry.txt" })]);
  await act(async () => root.unmount()); root = createRoot(container);
  await mount();
  expect(input().value).toBe("Edited message"); expect(button("Send").disabled).toBe(false);
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("carry.txt");
  await click("Remove carry.txt");
  expect(removeComposerFiles).toHaveBeenCalledWith("scope", [row.files[0]!.id]);
  await act(async () => root.unmount()); root = createRoot(container);
  await mount();
  expect(container.querySelector('[aria-label="Attachments to send"]')).toBeNull();
  expect(input().value).toBe("Edited message"); expect(enqueue).toHaveBeenCalledTimes(1);
});

it.each([
  { name: "file selection only", text: "Original message", retainFile: true },
  { name: "cleared text", text: "", retainFile: true },
  { name: "all files removed", text: "Original message", retainFile: false },
])("restores the edited draft after a reload between receipt and cleanup ($name)", async ({ text, retainFile }) => {
  const row = uncertainDraft([new File(["removed bytes"], "removed.txt"), new File(["selected bytes"], "selected.txt")]);
  const selected = retainFile ? [row.files[1]!] : [];
  const draftKey = `hosty.assistant.draft.${session.id}`;
  localStorage.setItem(draftKey, text);
  controls.hook.composerDraft = { ...row, accepted: true, acceptedDraftFiles: selected, error: undefined };
  completeComposerDraft.mockImplementationOnce(async (_id: string, files: OutboxFile[]) => {
    controls.hook.composerDraft = null;
    controls.hook.composerFiles = files;
    update(blank());
  });
  await mount();
  expect(input().value).toBe(text); expect(localStorage.getItem(draftKey)).toBe(text);
  const attachments = container.querySelector('[aria-label="Attachments to send"]')?.textContent;
  expect(attachments?.includes("selected.txt") ?? false).toBe(retainFile);
  expect(attachments?.includes("removed.txt") ?? false).toBe(false);
  expect(completeComposerDraft).toHaveBeenCalledWith(row.id, selected);
  expect(button("Send").disabled).toBe(false);
  expect(enqueue).not.toHaveBeenCalled();
});

it("keeps a newer local attachment when receiving the edited replay selection from another view", async () => {
  const row = uncertainDraft([new File(["removed bytes"], "removed.txt"), new File(["selected bytes"], "selected.txt")]);
  controls.hook.composerDraft = row;
  await mount(); await write("Newer local text"); await chooseFile(new File(["new bytes"], "newer.txt"));
  await act(async () => {
    controls.hook.composerDraft = { ...row, accepted: true, acceptedDraftFiles: [row.files[1]!], error: undefined };
    controls.hook.editedComposerFiles = undefined;
    update(blank());
  });
  expect(input().value).toBe("Newer local text");
  const attachments = container.querySelector('[aria-label="Attachments to send"]')?.textContent;
  expect(attachments).toContain("selected.txt"); expect(attachments).toContain("newer.txt");
  expect(attachments).not.toContain("removed.txt");
  expect(completeComposerDraft).toHaveBeenCalledWith(row.id, [row.files[1], expect.objectContaining({ name: "newer.txt" })]);
});

it.each([false, true])("keeps edited draft text and restores only files still selected after reload (removed one: %s)", async removed => {
  const files = [new File(["first bytes"], "first-retained.txt"), new File(["second bytes"], "second-retained.txt")];
  controls.hook.composerDraft = { id: "retained-draft", sessionId: session.id, scope: "scope", sequence: 1,
    text: "Retained message", draftText: "Retained message", attachments: [], error: "The attachment upload failed.",
    files: files.map((file, index) => ({ id: `upload-${index}`, name: file.name, type: file.type, bytes: file })) } satisfies OutboxEntry;
  await mount(); await write("Edited message");
  if (removed) await click("Remove first-retained.txt");
  await act(async () => root.unmount()); root = createRoot(container);
  await mount();
  expect(input().value).toBe("Edited message");
  const attachmentText = container.querySelector('[aria-label="Attachments to send"]')?.textContent;
  expect(attachmentText).toContain("second-retained.txt");
  expect(attachmentText?.includes("first-retained.txt")).toBe(!removed);
  expect(enqueue).not.toHaveBeenCalled();
});

it.each(["receipt", "retired", "no receipt"] as const)("uses the %s to settle attachment chips after another tab clears text", async outcome => {
  const file = new File(["queued bytes"], "retained.txt");
  const row: OutboxEntry = { id: "retained-draft", sessionId: session.id, scope: "scope", sequence: 1,
    text: "Retained message", draftText: "Retained message", files: [{ id: "upload", name: file.name, type: file.type, bytes: file }], attachments: [] };
  controls.hook.composerDraft = row;
  await mount();
  const storageKey = `hosty.assistant.draft.${session.id}`;
  await act(async () => {
    localStorage.setItem(storageKey, "");
    window.dispatchEvent(new StorageEvent("storage", { key: storageKey, oldValue: row.draftText, newValue: "" }));
  });
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("retained.txt");
  await act(async () => {
    if (outcome === "retired") vi.mocked(readComposerAcceptance).mockResolvedValueOnce({ preserveComposerDraft: false });
    controls.hook.composerDraft = outcome === "receipt" ? { ...row, accepted: true } : null;
    update(blank());
  });
  expect(input().value).toBe("");
  expect(!!container.querySelector('[aria-label="Attachments to send"]')).toBe(outcome === "no receipt");
  expect(enqueue).not.toHaveBeenCalled();
});

it.each([false, true])("retires an accepted browser draft on reload and preserves a newer draft (%s)", async newer => {
  const accepted = "Accepted message", current = newer ? "My new draft" : accepted;
  const draftKey = `hosty.assistant.draft.${session.id}`;
  localStorage.setItem(draftKey, current);
  controls.hook.composerDraft = { id: "accepted-draft", sessionId: session.id, scope: "scope", sequence: 1,
    text: accepted, draftText: accepted, files: [], attachments: [], accepted: true } satisfies OutboxEntry;
  await mount();
  expect(input().value).toBe(newer ? current : "");
  expect(localStorage.getItem(draftKey)).toBe(newer ? current : "");
  expect(completeComposerDraft).toHaveBeenCalledWith("accepted-draft", []);
  expect(enqueue).not.toHaveBeenCalled();
});
it("locks only the edit transition, restores queue text and keeps ordinary drafts out of its edit buffer", async () => {
  update({ ...blank(), entries: [entry()] }); await mount(); await write("My unsent draft");
  let accepted!: (value: QueueCommandReply) => void;
  perform.mockImplementationOnce(() => new Promise(resolve => { accepted = resolve; }));
  await click("Edit queued message 1"); expect(input().disabled).toBe(true);
  const command = perform.mock.calls[0]![0] as Extract<QueueCommand, { type: "reserve_edit" }>;
  await act(async () => accepted(reserve(command)));
  expect(input().value).toBe("Original queued message"); expect(input().disabled).toBe(false);
  expect(localStorage.getItem(`hosty.assistant.draft.${session.id}`)).toBe("My unsent draft");
  await write("Edited queued text");
  await act(async () => window.dispatchEvent(new StorageEvent("storage", { key: `hosty.assistant.draft.${session.id}`, newValue: "Another tab's ordinary draft" })));
  expect(input().value).toBe("Edited queued text");
  expect((controls.stored as EditDraft).buffer?.text).toBe("Edited queued text");
  await click("Cancel edit"); expect(input().value).toBe("My unsent draft"); expect(clearEditDraft).toHaveBeenCalledOnce();
});
it.each(["save_edit", "cancel_edit"] as const)("replays a lost %s reply and restores the stashed draft exactly once", async type => {
  update({ ...blank(), entries: [entry()] }); await mount(); await write("Stashed draft"); await click("Edit queued message 1");
  await write("Edited message");
  perform.mockImplementationOnce(async command => {
    controls.hook.operation = { scope: "scope", sessionId: session.id, input: { requestId: "original-operation", expectedRevision: 2, command } };
    controls.hook.error = "Reply lost"; controls.version++; controls.listeners.forEach(listener => listener());
    throw new TypeError("Reply lost");
  });
  if (type === "save_edit") await send(); else await click("Cancel edit");
  expect(input().disabled).toBe(true); expect(input().value).toBe("Edited message");
  perform.mockImplementationOnce(async command => {
    expect(command).toBeUndefined(); controls.hook.operation = null; controls.hook.error = null;
    const next = { ...blank(), entries: [entry()] }; update(next); return reply(next);
  });
  await click("Retry queue change"); expect(input().value).toBe("Stashed draft"); expect(input().disabled).toBe(false);
  expect(clearEditDraft).toHaveBeenCalledOnce();
});
it("recovers a persisted edit buffer after reload without reusing another document's view identity", async () => {
  const previous = entry(); previous.state = "editing"; previous.edit = { reservationId: "old-reservation", viewId: "old-document", generation: 1,
    text: "server buffer", attachments: [], stashedDraft: { text: "ordinary draft", attachments: [] } };
  controls.stored = { scope: "scope", entryId: previous.id, viewId: "old-document", reservationId: "old-reservation",
    stash: { text: "ordinary draft", attachments: [], files: [] }, buffer: { text: "latest local edit", attachments: [], files: [] } } satisfies EditDraft;
  update({ ...blank(), entries: [previous] }); localStorage.setItem(`hosty.assistant.draft.${session.id}`, "ordinary draft");
  await mount(); expect(input().value).toBe("ordinary draft"); expect(button("Recover edit")).toBeDefined();
  perform.mockImplementationOnce(async command => {
    expect(command.viewId).not.toBe("old-document");
    const next = { ...blank(), entries: [{ ...previous, edit: { ...previous.edit!, viewId: command.viewId, reservationId: "recovered-reservation" } }] };
    update(next); return reply(next);
  });
  await click("Recover edit"); expect(input().value).toBe("latest local edit");
  expect(readEditDraft).toHaveBeenCalled(); expect(saveEditDraft).toHaveBeenCalled();
});

it.each(["submitted", "newer"] as const)("keeps conversation B intact when conversation A's staging completes with a %s persisted draft", async draft => {
  const aDraft = `hosty.assistant.draft.${session.id}`, aFiles = `hosty.assistant.attachments.${session.id}`;
  const bDraft = `hosty.assistant.draft.${otherSession.id}`, bFiles = `hosty.assistant.attachments.${otherSession.id}`;
  const aStored = { name: "a-uploaded.txt", size: 5 }, bStored = { name: "b-uploaded.txt", size: 6 };
  vi.mocked(api.listSessions).mockResolvedValue([session, otherSession]);
  localStorage.setItem(aFiles, JSON.stringify([aStored]));
  localStorage.setItem(bFiles, JSON.stringify([bStored])); localStorage.setItem(bDraft, "B's saved draft");
  let staged!: () => void;
  enqueue.mockImplementationOnce(() => new Promise<void>(resolve => { staged = resolve; }));
  await mount(); await write("A's submitted draft");
  await chooseFile(new File(["A local bytes"], "a-local.txt", { type: "text/plain" }));
  await send();
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ attachments: [aStored], files: [expect.objectContaining({ name: "a-local.txt" })] }));
  await switchSession(otherSession.id); expect(input().value).toBe("B's saved draft");
  await write("B's current draft"); await chooseFile(new File(["B local bytes"], "b-local.txt", { type: "text/plain" }));
  const newerA = { name: "a-newer-upload.txt", size: 7 };
  if (draft === "newer") {
    localStorage.setItem(aDraft, "A's newer draft from another view");
    localStorage.setItem(aFiles, JSON.stringify([aStored, newerA]));
  }
  await act(async () => staged());
  expect(input().value).toBe("B's current draft"); expect(input().disabled).toBe(false);
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("b-local.txt");
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("b-uploaded.txt");
  expect(localStorage.getItem(bDraft)).toBe("B's current draft"); expect(JSON.parse(localStorage.getItem(bFiles)!)).toEqual([bStored]);
  expect(localStorage.getItem(aDraft)).toBe(draft === "newer" ? "A's newer draft from another view" : "");
  expect(JSON.parse(localStorage.getItem(aFiles)!)).toEqual(draft === "newer" ? [newerA] : []);
  await switchSession(session.id);
  expect(input().value).toBe(draft === "newer" ? "A's newer draft from another view" : "");
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent ?? "").not.toContain("a-local.txt");
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent ?? "").not.toContain("a-uploaded.txt");
  if (draft === "newer") expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("a-newer-upload.txt");
});

it("keeps the submitted composer locked when returning to the same conversation before acknowledgement", async () => {
  vi.mocked(api.listSessions).mockResolvedValue([session, otherSession]);
  let accepted!: () => void;
  enqueue.mockImplementationOnce(() => new Promise<void>(resolve => { accepted = resolve; }));
  await mount(); await write("A's submitted draft"); await send();
  await switchSession(otherSession.id); expect(input().disabled).toBe(false); await write("B's untouched draft");
  await switchSession(session.id); expect(input().value).toBe("A's submitted draft"); expect(input().disabled).toBe(true);
  await act(async () => accepted());
  expect(input().value).toBe(""); expect(input().disabled).toBe(false);
  expect(localStorage.getItem(`hosty.assistant.draft.${session.id}`)).toBe("");
  await switchSession(otherSession.id); expect(input().value).toBe("B's untouched draft");
});

it("recovers a rejected local snapshot into Saved drafts without replacing the current composer", async () => {
  const file = new File(["rejected file bytes"], "too-large.txt");
  const row: OutboxEntry = { id: "rejected-local", sessionId: session.id, scope: "scope", sequence: 1,
    text: "Rejected message", draftText: "Rejected message", files: [{ id: "upload", name: file.name, type: file.type, bytes: file }],
    attachments: [], error: "The attachment exceeds 25 MiB.", recoverable: true };
  controls.hook.outbox = [row];
  recoverLocal.mockImplementationOnce(async id => {
    expect(id).toBe(row.id); controls.saved.push({ id: `outbox:${row.id}`, draft: { text: row.draftText, files: row.files, attachments: [] } });
    controls.hook.outbox = []; controls.version++; controls.listeners.forEach(listener => listener());
  });
  await mount(); await write("Keep my new ordinary draft"); await click("Recover draft");
  expect(input().value).toBe("Keep my new ordinary draft");
  expect(container.querySelector('[aria-label="Saved drafts"]')?.textContent).toContain("Rejected message");
  await click("Restore draft"); expect(input().value).toBe("Rejected message");
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("too-large.txt");
  expect(container.querySelector('[aria-label="Saved drafts"]')?.textContent).toContain("Keep my new ordinary draft");
});

it("offers only exact Retry for a local message with unknown server admission", async () => {
  controls.hook.outbox = [{ id: "unknown-local", sessionId: session.id, scope: "scope", sequence: 1,
    text: "Message", draftText: "Message", files: [], attachments: [], error: "Reply lost", recoverable: false,
    command: { requestId: "original-request", expectedRevision: 1, command: { type: "enqueue", entryId: "unknown-local", text: "Message", attachments: [] } } }];
  await mount(); expect(button("Retry")).toBeDefined(); expect(button("Recover draft")).toBeUndefined();
});

it("preserves another tab's ordinary draft on Cancel and restores the original stash through Saved drafts", async () => {
  const draftKey = `hosty.assistant.draft.${session.id}`, attachmentKey = `hosty.assistant.attachments.${session.id}`;
  update({ ...blank(), entries: [entry()] }); await mount(); await write("Original ordinary draft");
  await chooseFile(new File(["original local bytes"], "original-local.txt", { type: "text/plain" }));
  await click("Edit queued message 1"); await write("Updated queue edit");
  const newerFiles = [{ name: "other-tab.txt", size: 8 }];
  localStorage.setItem(draftKey, "New ordinary draft from another tab"); localStorage.setItem(attachmentKey, JSON.stringify(newerFiles));
  await act(async () => {
    window.dispatchEvent(new StorageEvent("storage", { key: draftKey, newValue: "New ordinary draft from another tab" }));
    window.dispatchEvent(new StorageEvent("storage", { key: attachmentKey, newValue: JSON.stringify(newerFiles) }));
  });
  expect(input().value).toBe("Updated queue edit");
  await click("Cancel edit");
  expect(input().value).toBe("New ordinary draft from another tab"); expect(localStorage.getItem(draftKey)).toBe("New ordinary draft from another tab");
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("other-tab.txt");
  expect(container.querySelector('[aria-label="Saved drafts"]')?.textContent).toContain("Original ordinary draft");
  expect(controls.saved[0].draft.files[0].name).toBe("original-local.txt");
  await click("Restore draft");
  expect(input().value).toBe("Original ordinary draft"); expect(localStorage.getItem(draftKey)).toBe("Original ordinary draft");
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("original-local.txt");
  expect(container.querySelector('[aria-label="Saved drafts"]')?.textContent).toContain("New ordinary draft from another tab");
  expect(controls.saved).toEqual([expect.objectContaining({ draft: expect.objectContaining({ text: "New ordinary draft from another tab", attachments: newerFiles }) })]);
  expect(api.postMessage).not.toHaveBeenCalled(); expect(enqueue).not.toHaveBeenCalled();
});

it("keeps a newer shared draft if another tab changes it during an asynchronous Restore transaction", async () => {
  const draftKey = `hosty.assistant.draft.${session.id}`, attachmentKey = `hosty.assistant.attachments.${session.id}`;
  controls.saved = [{ id: "older-stash", draft: { text: "Saved draft to restore", attachments: [], files: [] } }];
  await mount(); await write("Ordinary draft before restore");
  let preserved!: () => void;
  vi.mocked(preserveDraft).mockImplementationOnce(async (_scope, value) => new Promise<void>(resolve => {
    preserved = () => { controls.saved.push(value); resolve(); };
  }));
  await click("Restore draft"); expect(input().disabled).toBe(true);
  const newestFiles = [{ name: "newest-other-tab.txt", size: 12 }];
  localStorage.setItem(draftKey, "Newest draft from the other tab"); localStorage.setItem(attachmentKey, JSON.stringify(newestFiles));
  await act(async () => {
    window.dispatchEvent(new StorageEvent("storage", { key: draftKey, newValue: "Newest draft from the other tab" }));
    window.dispatchEvent(new StorageEvent("storage", { key: attachmentKey, newValue: JSON.stringify(newestFiles) }));
  });
  await act(async () => preserved());
  expect(input().value).toBe("Newest draft from the other tab"); expect(input().disabled).toBe(false);
  expect(localStorage.getItem(draftKey)).toBe("Newest draft from the other tab"); expect(JSON.parse(localStorage.getItem(attachmentKey)!)).toEqual(newestFiles);
  expect(container.querySelector('[aria-label="Attachments to send"]')?.textContent).toContain("newest-other-tab.txt");
  expect(container.querySelector('[aria-label="Saved drafts"]')?.textContent).toContain("Saved draft to restore");
  expect(controls.saved.some(draft => draft.id === "older-stash")).toBe(true);
  expect(controls.saved.some(draft => draft.draft.text === "Ordinary draft before restore")).toBe(true);
  expect(container.textContent).toContain("Its latest text was kept");
  expect(enqueue).not.toHaveBeenCalled(); expect(api.postMessage).not.toHaveBeenCalled();
});

it("freezes a stale editor during another tab's Recover and preserves its buffer before returning to the normal draft", async () => {
  update({ ...blank(), entries: [entry()] }); await mount(); await write("Ordinary draft");
  await click("Edit queued message 1"); await write("Unsaved text in the first editor");
  const original = controls.stored as EditDraft, before = controls.hook.queue as MessageQueue;
  const otherRow: QueueEntry = { ...before.entries[0], edit: { ...before.entries[0].edit!, viewId: "another-document", reservationId: "new-reservation", generation: 2 } };
  controls.stored = { ...original, viewId: "another-document", reservationId: "new-reservation", buffer: { text: "The new editor's buffer", attachments: [], files: [] } };
  let preserved!: () => void;
  vi.mocked(preserveDraft).mockImplementationOnce(async (_scope, value) => new Promise<void>(resolve => {
    preserved = () => { controls.saved.push(value); resolve(); };
  }));
  await act(async () => update({ ...before, revision: before.revision + 1, entries: [otherRow] }));
  expect(input().disabled).toBe(true); expect(input().value).toBe("Unsaved text in the first editor");
  expect(preserveDraft).toHaveBeenCalledWith("scope", expect.objectContaining({ draft: expect.objectContaining({ text: "Unsaved text in the first editor" }) }));
  await act(async () => preserved());
  expect(input().value).toBe("Ordinary draft"); expect(input().disabled).toBe(false);
  expect(container.querySelector('[aria-label="Saved drafts"]')?.textContent).toContain("Unsaved text in the first editor");
  expect((controls.stored as EditDraft).reservationId).toBe("new-reservation");
  expect((controls.stored as EditDraft).buffer?.text).toBe("The new editor's buffer");
  expect(perform.mock.calls.every(([command]) => command.type === "reserve_edit")).toBe(true);
  expect(listPreservedDrafts).toHaveBeenCalled();
});

it("renders one queue row when the local journal and accepted server entry share an identity", async () => {
  const current = entry();
  const local: OutboxEntry = { id: current.id, sessionId: session.id, scope: "scope", sequence: 1,
    text: current.text, draftText: current.text, files: [], attachments: [], error: "Enqueue response lost" };
  controls.hook.outbox = [local]; update({ ...blank(), entries: [current] });
  await mount();
  expect(container.querySelectorAll('[aria-label="Queued messages"] > li')).toHaveLength(1);
  expect(container.querySelector('[aria-label="Message saving to queue"]')).toBeNull();
  expect(container.querySelector('[aria-label="Message queue"]')?.textContent?.split(current.text)).toHaveLength(2);
  expect(button("Edit queued message 1")).toBeDefined();
});

it("compacts a sending row after its correlated transcript message arrives and keeps full reorder identities", async () => {
  const current: QueueEntry = { ...entry(), state: "sending", attempt: { clientRequestId: "attempt-one" }, attachments: [{ id: "file", name: "queued.txt", size: 5 }] };
  const second = { ...entry(), id: "second", text: "Second message" }, third = { ...entry(), id: "third", text: "Third message" };
  update({ ...blank(), entries: [current, second, third] }); await mount();
  await act(async () => {
    emit({ type: "user_message", seq: 2, ts: "", clientRequestId: current.attempt!.clientRequestId, text: current.text });
    emit({ type: "session_status", seq: 3, ts: "", status: "running" });
  });
  const row = container.querySelector('[aria-label="Queued message 1"]');
  expect(row?.textContent).toContain("Message in conversation"); expect(row?.textContent).not.toContain(current.text);
  expect(row?.textContent).not.toContain("queued.txt"); expect(row?.querySelector('[aria-label="Sending message"]')).not.toBeNull();
  expect(button("Edit queued message 1")).toBeUndefined(); expect(container.textContent?.split(current.text)).toHaveLength(2);
  await act(async () => button("Reorder queued message 3").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
  expect(perform).toHaveBeenCalledWith({ type: "reorder", entryIds: [current.id, third.id, second.id] });
  await act(async () => update({ ...blank(), entries: [second, third] }));
  expect(container.querySelector('[aria-label="Message queue"]')?.textContent).not.toContain("Message in conversation");
  expect(container.textContent?.split(current.text)).toHaveLength(2);
});

it("shows a provider capacity wait as queued and restores confirmation feedback after an uncertain retry", async () => {
  const attempt = { clientRequestId: "attempt-one" };
  const contact: api.AssistantSession["providerStatusContact"] = { runId: "run", observedAt: "2026-12-11T07:56:36Z", reason: "unavailable" };
  const unknown: api.AssistantSession = { ...session, providerStatusContact: contact, sourceAdmission: { ...attempt, state: "dispatching" } };
  vi.mocked(api.listSessions).mockResolvedValue([unknown]);
  vi.mocked(api.getSession).mockResolvedValue(unknown);
  update({ ...blank(), paused: false, entries: [{ ...entry(), state: "sending", attempt }] });
  await mount();
  expect(container.textContent).toContain("Waiting for message confirmation");

  const waiting = { ...unknown, waitingForProviderCapacity: true as const };
  vi.mocked(api.getSession).mockResolvedValue(waiting);
  await act(async () => emit({ type: "session_status", seq: 3, ts: "", status: "running", waitingForProviderCapacity: true }));
  expect(container.querySelector('[aria-label="Message queue"]')?.textContent).toContain("concurrent session limit");
  expect(container.textContent).toContain("Queued");
  expect(container.textContent).not.toContain("Last seen running");
  expect(container.textContent).not.toContain("Waiting for message confirmation");
  expect(container.querySelector('[aria-label="Sending message"]')).toBeNull();
  expect(button("Stop").disabled).toBe(false);
  expect(button("Retry")).toBeUndefined();
  perform.mockImplementation(async command => {
    const current = controls.hook.queue as MessageQueue;
    const next = { ...current, paused: command.type === "pause", revision: current.revision + 1 };
    update(next); return reply(next);
  });
  expect(button("Pause queue").disabled).toBe(false);
  await click("Pause queue");
  expect(perform).toHaveBeenLastCalledWith({ type: "pause" });
  expect(container.textContent).toContain("Resume the queue to retry this message");
  expect(container.textContent).not.toContain("Your message will start");
  expect(button("Resume queue").disabled).toBe(false);
  expect(button("Edit queued message 1")).toBeUndefined();
  await click("Resume queue");
  expect(perform).toHaveBeenLastCalledWith({ type: "resume" });
  expect(container.textContent).toContain("concurrent session limit");

  vi.mocked(api.getSession).mockResolvedValue(unknown);
  await act(async () => emit({ type: "session_status", seq: 4, ts: "", status: "running", waitingForProviderCapacity: false }));
  expect(container.textContent).not.toContain("concurrent session limit");
  expect(container.textContent).toContain("Waiting for message confirmation");
  expect(container.textContent).toContain("Last seen running");
  expect(button("Pause queue").disabled).toBe(true);
  expect(enqueue).not.toHaveBeenCalled();
});
