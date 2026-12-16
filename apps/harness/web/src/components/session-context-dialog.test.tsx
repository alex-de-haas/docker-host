// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { SessionContextDialog } from "./session-context-dialog";
import * as api from "@/lib/assistant-api";
import { connectionModels } from "@/lib/profiles-api";
vi.mock("@/lib/assistant-api", async original => ({ ...await original<typeof api>(), getSessionContextOptions: vi.fn(), changeSessionContext: vi.fn() }));
vi.mock("@/lib/profiles-api", () => ({ connectionModels: vi.fn() }));

const chat: api.AssistantSession = { id: "chat", createdBy: "owner", status: "failed", createdAt: "", title: "Same chat",
  connectionId: "old", providerLocked: true, executionSelection: { model: "old-model", reasoningEffort: null } };
const replacement = { id: "replacement", name: "Current account", bindingRevision: "installation-2" };
const otherAccount = { id: "new-account", name: "Other account", bindingRevision: "other-binding" };
const options: api.SessionContextOptions = { connections: [replacement], currentConnectionId: null, selectionRevision: 9 };
const after = { ...chat, connectionId: replacement.id, selectionRevision: 10 };
const catalog: api.ModelCatalog = { revision: "2", models: [{ id: "model", label: "Current model", efforts: [{ id: "high", label: "High" }] }] };
const storageKey = 'hosty.session-context.v1.["owner","chat"]';
let container: HTMLElement, root: Root;
const onChange = vi.fn(), onClose = vi.fn(), onSaving = vi.fn();
const render = (session = chat) => act(async () => root.render(<SessionContextDialog session={session} busy={false} onChange={onChange}
  onClose={onClose} onSavingChange={onSaving} focusTrigger={() => {}} />));
const button = (name: string) => [...document.querySelectorAll("button")].find(b => b.textContent === name);
const click = (name: string) => act(async () => button(name)!.click());
const picker = (label: string) => document.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')!;
async function choose(label: string, name: string) {
  await act(async () => picker(label).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await act(async () => {
    [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent === name)!.click();
  });
}
async function reviewFresh() {
  await render();
  await choose("Provider", replacement.name); await choose("Model", "Current model");
  await choose("Reasoning effort", "High"); await click("Review fresh start");
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.clear();
  vi.mocked(api.getSessionContextOptions).mockResolvedValue(options);
  vi.mocked(connectionModels).mockResolvedValue(catalog);
  vi.mocked(api.changeSessionContext).mockResolvedValue(after);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

it("allows inspecting the replacement's own models and cancelling before any change", async () => {
  await reviewFresh();
  expect(connectionModels).toHaveBeenCalledExactlyOnceWith(replacement.id);
  expect(document.body.textContent).toContain("no prior conversation history");
  expect(document.body.textContent).toContain("Current account · Current model · High");
  await click("Cancel");
  expect(onClose).toHaveBeenCalledOnce();
  expect(api.changeSessionContext).not.toHaveBeenCalled();
});
it("sends only the reviewed settings and replays the same confirmed request after a lost response and reload", async () => {
  vi.mocked(api.changeSessionContext).mockRejectedValueOnce(new Error("Connection lost"));
  await reviewFresh(); await click("Start new context");
  const [[id, request]] = vi.mocked(api.changeSessionContext).mock.calls;
  expect(id).toBe(chat.id);
  expect(request).toEqual({ requestId: expect.any(String), expectedRevision: 9, connectionId: replacement.id,
    expectedBinding: replacement.bindingRevision, model: "model", reasoningEffort: "high", mode: "fresh" });
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Connection lost");
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  vi.mocked(api.getSessionContextOptions).mockRejectedValue(new Error("Offline"));
  await render();
  expect(document.body.textContent).toContain("Current account · Current model · High");
  await click("Retry confirmed change");
  expect(api.getSessionContextOptions).toHaveBeenCalledTimes(1);
  expect(vi.mocked(api.changeSessionContext).mock.calls[1]).toEqual([id, request]);
  expect(onChange).toHaveBeenCalledExactlyOnceWith(after);
  expect(localStorage.getItem(storageKey)).toBeNull();
});

it("replays an older saved confirmation without needing a catalog or changing its original effort", async () => {
  const request: api.SessionContextRequest = { requestId: "old-request", expectedRevision: 9, connectionId: replacement.id,
    expectedBinding: replacement.bindingRevision, model: "model", reasoningEffort: "high", mode: "fresh" };
  localStorage.setItem(storageKey, JSON.stringify({ input: request, connectionName: replacement.name, modelName: "Current model" }));
  await render();
  expect(document.body.textContent).toContain("Current account · Current model · high");
  await click("Retry confirmed change");
  expect(api.getSessionContextOptions).not.toHaveBeenCalled();
  expect(api.changeSessionContext).toHaveBeenCalledExactlyOnceWith(chat.id, request);
});

it("offers native resume only for a connection the provider verified and keeps fresh opt-in distinct", async () => {
  vi.mocked(api.getSessionContextOptions).mockResolvedValue({ ...options, connections: [{ ...replacement, canResume: true }, otherAccount],
    currentConnectionId: replacement.id });
  await render(); await choose("Model", "Current model");
  expect(button("Review verified resume")).toBeDefined();
  await choose("Provider", otherAccount.name);
  expect(button("Review verified resume")).toBeUndefined();
  await choose("Provider", replacement.name); await click("Review verified resume");
  expect(document.body.textContent).toContain("provider verified");
  expect(api.changeSessionContext).not.toHaveBeenCalled();
  await click("Resume context");
  expect(api.changeSessionContext).toHaveBeenCalledExactlyOnceWith(chat.id, expect.objectContaining({ mode: "resume", connectionId: replacement.id,
    expectedBinding: replacement.bindingRevision, expectedRevision: 9 }));
});

it("retains a compatible explicit effort while changing the model, switching accounts and refreshing connections", async () => {
  const nextBinding = "other-binding-after-refresh";
  const firstCatalog = { ...catalog, models: [...catalog.models,
    { id: "compatible", label: "Compatible model", efforts: [{ id: "high", label: "Intensive" }] }] };
  const otherCatalog = { ...catalog, models: [
    { id: "different", label: "Different model", efforts: [{ id: "high", label: "High on this account" }] },
  ] };
  vi.mocked(api.getSessionContextOptions)
    .mockResolvedValueOnce({ ...options, connections: [replacement, otherAccount], currentConnectionId: replacement.id })
    .mockResolvedValueOnce({ ...options, connections: [replacement, { ...otherAccount, bindingRevision: nextBinding }],
      currentConnectionId: replacement.id, selectionRevision: 10 });
  vi.mocked(connectionModels).mockImplementation(async id => id === replacement.id ? firstCatalog : otherCatalog);
  await render(); await choose("Model", "Current model");
  await choose("Reasoning effort", "High"); await choose("Model", "Compatible model");
  expect(picker("Reasoning effort").textContent).toBe("Intensive");
  await choose("Provider", otherAccount.name);
  expect(button("Review fresh start")?.disabled).toBe(true);
  await choose("Model", "Different model");
  expect(picker("Reasoning effort").textContent).toBe("High on this account");
  await click("Refresh connections");
  expect(picker("Provider").textContent).toBe(otherAccount.name);
  expect(picker("Model").textContent).toBe("Different model");
  expect(picker("Reasoning effort").textContent).toBe("High on this account");
  await click("Review fresh start");
  expect(document.body.textContent).toContain("Other account · Different model · High on this account");
  await click("Start new context");
  expect(api.changeSessionContext).toHaveBeenCalledExactlyOnceWith(chat.id, expect.objectContaining({
    connectionId: otherAccount.id, expectedBinding: nextBinding, expectedRevision: 10, model: "different", reasoningEffort: "high",
  }));
});

it("explains an incompatible effort fallback and submits the default instead of an explicit level", async () => {
  vi.mocked(connectionModels).mockResolvedValue({ ...catalog, models: [...catalog.models,
    { id: "fast", label: "Fast model", defaultEffort: "low", efforts: [{ id: "low", label: "Low" }] }] });
  await render(); await choose("Provider", replacement.name);
  await choose("Model", "Current model"); await choose("Reasoning effort", "High"); await choose("Model", "Fast model");
  expect(document.body.textContent).toContain("Reasoning effort High is unavailable for this model. Using the default effort.");
  await click("Review fresh start");
  expect(document.body.textContent).toContain("Current account · Fast model · Default effort");
  await click("Start new context");
  expect(api.changeSessionContext).toHaveBeenCalledExactlyOnceWith(chat.id, expect.objectContaining({ model: "fast", reasoningEffort: null }));
});

it.each([false, true])("keeps requested effort after previewing a fallback unless Default is explicitly selected (%s)", async useDefault => {
  const otherCatalog = { ...catalog, models: [
    { id: "model", label: "Current model", efforts: [{ id: "low", label: "Low" }] },
    { id: "compatible", label: "Compatible model", defaultEffort: "high", efforts: [{ id: "high", label: "High" }] },
  ] };
  vi.mocked(api.getSessionContextOptions).mockResolvedValue({
    ...options, connections: [replacement, otherAccount], currentConnectionId: replacement.id,
  });
  vi.mocked(connectionModels).mockImplementation(async id => id === replacement.id ? catalog : otherCatalog);
  await render({ ...chat, executionSelection: { model: "model", reasoningEffort: "high" } });
  await choose("Provider", otherAccount.name);
  expect(picker("Reasoning effort").textContent).toBe("Default effort");
  await choose("Provider", replacement.name);
  expect(picker("Reasoning effort").textContent).toBe("High");
  await choose("Provider", otherAccount.name);
  if (useDefault) await choose("Reasoning effort", "Default effort");
  await choose("Model", "Compatible model"); await click("Review fresh start");
  const effortLabel = useDefault ? "Default effort" : "High";
  expect(document.body.textContent).toContain("Other account · Compatible model · " + effortLabel);
  await click("Start new context");
  expect(api.changeSessionContext).toHaveBeenCalledExactlyOnceWith(chat.id, expect.objectContaining({
    connectionId: otherAccount.id, model: "compatible", reasoningEffort: useDefault ? null : "high",
  }));
});
it("returns a stale confirmation to discovery without silently submitting a different binding", async () => {
  vi.mocked(api.changeSessionContext).mockRejectedValueOnce(new api.AssistantApiError("context_stale", "Connection changed.", 409));
  await reviewFresh(); await click("Start new context");
  expect(api.getSessionContextOptions).toHaveBeenCalledTimes(2);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Connection changed.");
  expect(button("Retry confirmed change")).toBeUndefined();
  expect(onChange).not.toHaveBeenCalled();
});
it("shows configuration guidance with zero accounts and supports retrying an unavailable catalog", async () => {
  vi.mocked(api.getSessionContextOptions).mockResolvedValueOnce({ ...options, connections: [] });
  vi.mocked(connectionModels).mockRejectedValueOnce(new Error("Provider is offline"));
  await render();
  expect(document.body.textContent).toContain("Configure an account");
  await click("Refresh connections"); await choose("Provider", replacement.name);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Provider is offline");
  await click("Retry models"); await choose("Model", "Current model");
  expect(button("Review fresh start")?.disabled).toBe(false);
  expect(api.changeSessionContext).not.toHaveBeenCalled();
});
it("keeps the catalog readable when the server reports an outstanding claim", async () => {
  vi.mocked(api.getSessionContextOptions).mockResolvedValue({ ...options, blockedReason: "Recover the workspace claim.", currentConnectionId: replacement.id });
  await render(); await choose("Model", "Current model");
  expect(document.body.textContent).toContain("Recover the workspace claim.");
  expect(button("Review fresh start")?.disabled).toBe(true);
});
