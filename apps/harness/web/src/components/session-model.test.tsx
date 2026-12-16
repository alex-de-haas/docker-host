// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { SessionModel } from "./session-model";
import * as api from "@/lib/assistant-api";
import { readBrowserAgentDefaults, rememberManualModel } from "@/lib/browser-agent-preferences";
vi.mock("@/lib/assistant-api", async original => ({
  ...await original<typeof api>(), getSessionModels: vi.fn(), setSessionModel: vi.fn(),
}));
let root: Root, container: HTMLDivElement;
const record: api.AssistantSession = { id: "chat", title: "Chat", createdAt: "", status: "idle", connectionId: "account", selectionRevision: 7, executionSelection: { model: "first", reasoningEffort: "high" } };
const changed = vi.fn(), saving = vi.fn();
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(api.getSessionModels).mockResolvedValue({ revision: "catalog", models: [
    { id: "first", label: "First", efforts: [{ id: "high", label: "High" }] },
    { id: "second", label: "Second", efforts: [{ id: "xhigh", label: "Extra high" }] },
  ] });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.resetAllMocks(); vi.unstubAllGlobals(); });
const render = (busy = false) => act(async () => root.render(<SessionModel session={record} busy={busy} onChange={changed} onSavingChange={saving} />));
async function choose(label: string, text: string) {
  await act(async () => {
    const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    button.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowDown", bubbles: true}));
  });
  await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(e=>e.textContent === text)!.click(); });
}
it("shows supported effort choices and atomically resets incompatible effort with a model change", async () => {
  vi.mocked(api.setSessionModel).mockResolvedValue({ ...record, selectionRevision: 8, executionSelection: { model: "second", reasoningEffort: null } });
  await render(); await choose("Model", "Second");
  expect(api.setSessionModel).toHaveBeenCalledExactlyOnceWith("chat", { model: "second", reasoningEffort: null }, 7);
  expect(changed).toHaveBeenCalledWith(expect.objectContaining({selectionRevision: 8}));
  expect(saving.mock.calls).toEqual([[true], [false]]);
});
it("retains a matching effort ID when the model changes", async () => {
  vi.mocked(api.getSessionModels).mockResolvedValue({ revision: "catalog", models: [
    { id: "first", label: "First", efforts: [{ id: "high", label: "High" }] },
    { id: "second", label: "Second", efforts: [{ id: "high", label: "High" }, { id: "low", label: "Low" }] },
  ] });
  vi.mocked(api.setSessionModel).mockResolvedValue({ ...record, selectionRevision: 8, executionSelection: { model: "second", reasoningEffort: "high" } });
  await render(); await choose("Model", "Second");
  expect(api.setSessionModel).toHaveBeenCalledExactlyOnceWith("chat", { model: "second", reasoningEffort: "high" }, 7);
});
it("disables both selectors during execution without fetching repeatedly", async () => {
  await render(); await render(true);
  expect([...container.querySelectorAll("button")].every(button=>button.disabled)).toBe(true);
  expect(api.getSessionModels).toHaveBeenCalledTimes(1);
  expect(api.setSessionModel).not.toHaveBeenCalled();
});
it("preserves the current selection and reports a stale-update error", async () => {
  vi.mocked(api.setSessionModel).mockRejectedValue(new Error("Model selection changed. Refresh this chat before retrying."));
  await render(); await choose("Reasoning effort", "Default effort");
  expect(api.setSessionModel).toHaveBeenCalledWith("chat", {model: "first", reasoningEffort: null}, 7);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Model selection changed");
  expect(changed).not.toHaveBeenCalled();
  expect(container.querySelector('[aria-label="Reasoning effort"]')?.textContent).toBe("High");
});

it("refreshes available models once while preserving the current model and effort", async () => {
  await render();
  let resolve!: (catalog: api.ModelCatalog) => void;
  vi.mocked(api.getSessionModels).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const refresh = [...container.querySelectorAll("button")].find(button => button.textContent === "Refresh models")!;
  await act(async () => { refresh.click(); refresh.click(); });
  expect(refresh.disabled).toBe(true);
  expect(api.getSessionModels).toHaveBeenCalledTimes(2);
  expect(container.querySelector('[aria-label="Model"]')?.textContent).toBe("First");
  await act(async () => resolve({ revision: "updated", models: [
    { id: "first", label: "First", efforts: [{ id: "high", label: "High" }] },
    { id: "new", label: "New model", efforts: [] },
  ] }));
  expect(container.querySelector('[aria-label="Reasoning effort"]')?.textContent).toBe("High");
  await act(async () => {
    container.querySelector('[aria-label="Model"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect([...document.querySelectorAll('[role="menuitemradio"]')].map(item => item.textContent)).toContain("New model");
  expect(api.setSessionModel).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
});

it("ignores an older installation's pending refresh when the chat adopts a restored account", async () => {
  const showInstallation = (connectionIdentity: string) => act(async () => root.render(<SessionModel
    session={{ ...record, connectionRevision: "1", connectionIdentity }} busy={false} onChange={changed} onSavingChange={saving} />));
  await showInstallation("original");
  let resolveOriginal!: (catalog: api.ModelCatalog) => void;
  vi.mocked(api.getSessionModels).mockReturnValueOnce(new Promise(resolve => { resolveOriginal = resolve; }));
  await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "Refresh models")!.click());

  vi.mocked(api.getSessionModels).mockResolvedValueOnce({ revision: "restored", models: [{ id: "first", label: "Restored model", efforts: [] }] });
  await showInstallation("replacement");
  await act(async () => resolveOriginal({ revision: "older", models: [{ id: "first", label: "Old model", efforts: [] }] }));
  expect(container.querySelector('[aria-label="Model"]')?.textContent).toBe("Restored model");
  expect(api.getSessionModels).toHaveBeenCalledTimes(3);
  expect(api.setSessionModel).not.toHaveBeenCalled();
});

it("recovers an unavailable model catalog explicitly without changing the selected model or effort", async () => {
  vi.mocked(api.getSessionModels).mockRejectedValueOnce(new Error("Model catalog temporarily unavailable"));
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Model catalog temporarily unavailable");
  expect(api.setSessionModel).not.toHaveBeenCalled();
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Retry models")!.click());
  expect(api.getSessionModels).toHaveBeenCalledTimes(2);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('[aria-label="Model"]')?.textContent).toBe("First");
  expect(container.querySelector('[aria-label="Reasoning effort"]')?.textContent).toBe("High");
  expect(api.setSessionModel).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
});

it.each([
  [{ providerLocked: true }, "Use Change session context in Agent settings to select a current connection and model."],
  [{ providerLocked: false }, "Select it again explicitly."],
  [{ taskExecutionId: "attempt" }, "Select a current connection for a new task attempt."],
] as const)("explains a changed provider connection for the current chat binding %o", async (binding, guidance) => {
  const error = new api.AssistantApiError("provider_connection_changed", "The selected provider installation or account changed. Select it again explicitly.", 409);
  vi.mocked(api.getSessionModels).mockRejectedValueOnce(error);
  await act(async () => root.render(<SessionModel session={{ ...record, ...binding }} busy={false} onChange={changed} onSavingChange={saving} />));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(guidance);
  expect(api.setSessionModel).not.toHaveBeenCalled();
});

it("scopes catalog labels and errors to the current session and connection, including no connection", async () => {
  await render();
  expect(container.querySelector('[aria-label="Model"]')?.textContent).toBe("First");
  let rejectRead!: (cause: Error) => void;
  vi.mocked(api.getSessionModels).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
  const next = { ...record, id: "other-chat", connectionId: "other-account", connectionRevision: 2 };
  await act(async () => root.render(<SessionModel session={next} busy={false} onChange={changed} onSavingChange={saving} />));
  expect(container.querySelector('[aria-label="Model"]')?.textContent).toBe("first");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await act(async () => rejectRead(new Error("Other account catalog unavailable")));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Other account catalog unavailable");
  await act(async () => root.render(<SessionModel session={{ ...next, connectionId: undefined }} busy={false} onChange={changed} onSavingChange={saving} />));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect([...container.querySelectorAll("button")].some(button => button.textContent === "Retry models")).toBe(false);
  expect(api.getSessionModels).toHaveBeenCalledTimes(2);
  expect(api.setSessionModel).not.toHaveBeenCalled();
});

it("keeps an accepted task's model and effort selectors locked while its chat is idle", async () => {
  await act(async () => root.render(<SessionModel session={{ ...record, taskExecutionId: "task-attempt" }} busy={false} onChange={changed} onSavingChange={saving} />));
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Model"]')!.disabled).toBe(true);
  expect([...container.querySelectorAll("button")].every(button => button.disabled)).toBe(true);
  expect(api.setSessionModel).not.toHaveBeenCalled();
});

it("remembers only confirmed manual choices, including an explicit override on a profiled chat", async () => {
  const owned = { ...record, createdBy: "operator", agentProfile: { id: "profile", name: "Profile" } } as api.AssistantSession;
  await act(async () => root.render(<SessionModel session={owned} busy={false} onChange={changed} onSavingChange={saving} />));
  expect(readBrowserAgentDefaults("operator")).toBeUndefined();
  vi.mocked(api.setSessionModel).mockResolvedValue({ ...owned, executionSelection: { model: "second", reasoningEffort: null } });
  await choose("Model", "Second");
  expect(readBrowserAgentDefaults("operator")?.models?.account).toEqual({ model: "second", reasoningEffort: null });
  vi.mocked(api.setSessionModel).mockRejectedValue(new Error("Save failed"));
  await choose("Model", "Agent default");
  expect(readBrowserAgentDefaults("operator")?.models?.account).toEqual({ model: "second", reasoningEffort: null });
});

it("opening another conversation never adopts or overwrites remembered manual settings", async () => {
  rememberManualModel({ ...record, createdBy: "operator", executionSelection: { model: "second", reasoningEffort: "xhigh" } });
  await act(async () => root.render(<SessionModel session={{ ...record, createdBy: "operator" }} busy={false} onChange={changed} onSavingChange={saving} />));
  expect(api.setSessionModel).not.toHaveBeenCalled();
  expect(readBrowserAgentDefaults("operator")?.models?.account?.model).toBe("second");
  expect(container.querySelector('[aria-label="Model"]')?.textContent).toBe("First");
});
