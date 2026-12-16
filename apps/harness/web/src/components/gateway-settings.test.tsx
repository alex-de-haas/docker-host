// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActionToastProvider } from "./action-feedback";
import { McpAccess } from "./mcp-access";
import { GatewaySettings } from "./gateway-settings";
import { SpeechSettingsPanel } from "./speech-settings";
import { AgentRuntime } from "./agent-runtime";
import { ApiError, call, loadSettings, saveSettings, type SettingsResponse } from "../lib/api";
vi.mock("../lib/api", async original => ({ ...await original<typeof import("../lib/api")>(), call: vi.fn(), loadSettings: vi.fn(), saveSettings: vi.fn() }));
let root: Root, container: HTMLDivElement, data: SettingsResponse;
const refresh = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  data = {
    settings: { systemPrompt: "", mcpProviders: {}, mcpAutoAllow: {}, mcpDefaults: {}, mcpToolRules: {}, mcpSkillApprovals: {} },
    providers: [{ appId: "notes", displayName: "Notes", url: "http://notes/mcp", running: true, offered: true, deniedTools: [] },
      { appId: "media", displayName: "Media", url: "http://media/mcp", running: true, offered: false, deniedTools: [] }],
    accessRevision: "access-one", mcpRevision: "local-one", discovery: "ok", agentConnections: true,
    harness: { name: "Claude", capabilities: { autoAllow: true, liveReconfigure: true } },
    toolCatalogs: [{ provider: "notes", identity: "notes-1", tools: [{ name: "read" }, { name: "delete" }] }, { provider: "media", identity: "media-1", tools: [{ name: "play" }] }],
    instructions: [{ appId: "notes", identity: "notes-1", digest: "content-1", markdown: "Reviewed notes guidance", approved: false }],
  };
  vi.mocked(loadSettings).mockImplementation(async () => structuredClone(data));
  vi.mocked(call).mockImplementation(async (url) => Response.json(url === "/settings/tools" ? { catalogs: data.toolCatalogs } : url === "/settings/mcp/review" ? { id: "review", status: "succeeded", approvalUrl: "https://core.test/install/confirm/review" } : url === "/profiles" ? { revision: 1, profiles: [], defaultId: null } : url === "/connections" ? { connections: [], defaultId: null, providers: [] } : url === "/skills" ? { skills: [] } : {}));
  vi.spyOn(window, "open").mockReturnValue(null); refresh.mockResolvedValue(undefined);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllGlobals(); });
const render = async () => {
  await act(async () => root.render(<ActionToastProvider><McpAccess data={data} onSaved={refresh} /></ActionToastProvider>));
  vi.mocked(call).mockClear();
};
const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes(text))!;
const click = (node: HTMLElement) => act(async () => node.click());
const save = () => click(button("Save"));

it("keeps access edits as a draft and submits one Core batch before local preferences", async () => {
  await render(); await click(container.querySelector('[aria-label="Allow Media"]')!);
  await click(button("Notes")); await click(container.querySelector('#tool-notes-delete')!);
  expect(call).not.toHaveBeenCalled(); await save();
  expect(vi.mocked(call).mock.calls.map(args => args[0])).toEqual(["/settings/mcp/review", "/settings/mcp/preferences"]);
  const input = JSON.parse(vi.mocked(call).mock.calls[0]![1]!.body as string);
  expect(input.targets).toEqual([{ targetId: "notes", enabled: true, deniedTools: ["delete"] }, { targetId: "media", enabled: true, deniedTools: [] }]);
  expect(input).not.toHaveProperty("assistantId"); expect(input.requestId).toBeTruthy();
});
it("preserves the draft when Core refuses and does not save invocation preferences", async () => {
  vi.mocked(call).mockImplementation(async url => Response.json(url === "/settings/tools" ? { catalogs: data.toolCatalogs } : { id: "review", status: "denied" }));
  await render(); await click(container.querySelector('[aria-label="Allow Media"]')!); await save();
  expect(call).toHaveBeenCalledTimes(1); expect(container.textContent).toContain("draft is preserved");
  expect(container.querySelector('[aria-label="Allow Media"]')?.getAttribute("data-state")).toBe("checked");
});
it("retries local failure without asking Core to approve the saved access again", async () => {
  let fail = true;
  vi.mocked(call).mockImplementation(async url => {
    if (url === "/settings/tools") return Response.json({ catalogs: data.toolCatalogs });
    if (url === "/settings/mcp/review") return Response.json({ id: "review", status: "succeeded" });
    if (fail) { fail = false; throw new Error("Local storage unavailable"); } return Response.json({});
  });
  await render(); await click(container.querySelector('[aria-label="Allow Media"]')!); await save();
  expect(container.textContent).toContain("Local storage unavailable"); await save();
  expect(vi.mocked(call).mock.calls.filter(args => args[0] === "/settings/mcp/review")).toHaveLength(1);
});
it("keeps skill selection outside MCP tool access", async () => {
  await render(); await click(button("Notes"));
  expect(container.querySelector('[id^="instructions-"]')).toBeNull();
  expect(container.textContent).not.toContain("Reviewed notes guidance");
});
it("explains future-tool availability once, on demand", async () => {
  await render(); expect(container.textContent).not.toContain("New tools from enabled");
  await click(container.querySelector('[aria-label="About new tools"]')!);
  expect(document.body.textContent).toContain("New Core tools require approval");
  expect(document.querySelectorAll('[data-slot="popover-content"]')).toHaveLength(1);
});
it("keeps unavailable tool denials when enabling the application's current catalog", async () => {
  data.providers[0]!.deniedTools = ["removed_tool", "delete"];
  await render(); await click(container.querySelector('[aria-label="Allow Notes"]')!); await save();
  const input = JSON.parse(vi.mocked(call).mock.calls[0]![1]!.body as string);
  expect(input.targets).toEqual([{ targetId: "notes", enabled: true, deniedTools: ["removed_tool"] }]);
});

it("refreshes a stale access revision without discarding the draft or overwriting concurrent choices", async () => {
  let refused = true;
  vi.mocked(call).mockImplementation(async url => {
    if (url === "/settings/tools") return Response.json({ catalogs: data.toolCatalogs });
    if (url === "/settings/mcp/review") {
      if (refused) { refused = false; throw new ApiError(409, "agent_policy_changed", "Refresh tools and review again."); }
      return Response.json({ id: "new-review", status: "succeeded" });
    }
    return Response.json({});
  });
  await render(); await click(container.querySelector('[aria-label="Allow Media"]')!); await save();
  const original = JSON.parse(vi.mocked(call).mock.calls[0]![1]!.body as string);
  data = { ...data, accessRevision: "access-two", providers: data.providers.map(p => p.appId === "notes" ? { ...p, deniedTools: ["delete"] } : p) };
  await click(button("Refresh tools"));
  expect(container.querySelector('[aria-label="Allow Media"]')?.getAttribute("data-state")).toBe("checked");
  await save();
  const calls = vi.mocked(call).mock.calls.filter(args => args[0] === "/settings/mcp/review");
  const retried = JSON.parse(calls[1]![1]!.body as string);
  expect(retried.revision).toBe("access-two"); expect(retried.requestId).not.toBe(original.requestId);
  expect(retried.targets).toEqual([{ targetId: "media", enabled: true, deniedTools: [] }]);
});

it("shows legacy disabled built-in tools and reenables them locally without Core review", async () => {
  data.toolCatalogs!.push({ provider: "hosty:development", identity: "development-1", tools: [{ name: "edit_file" }] });
  const key = JSON.stringify(["hosty:development", "edit_file"]);
  data.settings.mcpToolRules![key] = { identity: "development-1", mode: "disabled" };
  await render(); expect(button("Harness private tools").textContent).toContain("0/1");
  await click(button("Harness private tools"));
  const toggle = document.getElementById("tool-hosty:development-edit_file")!;
  expect(toggle.getAttribute("data-state")).toBe("unchecked");
  expect(container.querySelector('[aria-label="Approval for edit_file"]')?.hasAttribute("disabled")).toBe(true);
  await click(toggle); await save();
  expect(vi.mocked(call).mock.calls.map(args => args[0])).toEqual(["/settings/mcp/preferences"]);
  expect(JSON.parse(vi.mocked(call).mock.calls[0]![1]!.body as string).removeRules).toContain(key);
});
it("disables a built-in tool through the local preferences save", async () => {
  data.toolCatalogs!.push({ provider: "hosty:development", identity: "development-1", tools: [{ name: "edit_file" }] });
  await render(); await click(button("Harness private tools"));
  await click(document.getElementById("tool-hosty:development-edit_file")!); await save();
  expect(vi.mocked(call).mock.calls.map(args => args[0])).toEqual(["/settings/mcp/preferences"]);
  expect(JSON.parse(vi.mocked(call).mock.calls[0]![1]!.body as string).rules).toEqual({
    '["hosty:development","edit_file"]': { identity: "development-1", mode: "disabled" },
  });
});


it("keeps overlapping access edits on their reviewed base until explicitly discarded", async () => {
  await render(); await click(container.querySelector('[aria-label="Allow Media"]')!);
  data = { ...data, accessRevision: "access-two", providers: data.providers.map(p => p.appId === "media" ? { ...p, deniedTools: ["play"] } : p) };
  await click(button("Refresh tools"));
  expect(container.textContent).toContain("changed in another client");
  expect(container.querySelector('[aria-label="Allow Media"]')?.getAttribute("data-state")).toBe("checked");
  vi.mocked(call).mockImplementation(async () => { throw new ApiError(409, "agent_policy_changed", "Conflict"); });
  await save();
  const input = JSON.parse(vi.mocked(call).mock.calls.find(args => args[0] === "/settings/mcp/review")![1]!.body as string);
  expect(input.revision).toBe("access-one");
  await click(button("Discard"));
  expect(container.querySelector('[aria-label="Allow Media"]')?.getAttribute("data-state")).toBe("unchecked");
  await click(container.querySelector('[aria-label="Allow Media"]')!); await save();
  const calls = vi.mocked(call).mock.calls.filter(args => args[0] === "/settings/mcp/review");
  expect(JSON.parse(calls.at(-1)![1]!.body as string).revision).toBe("access-two");
});

it("keeps overlapping local tool edits on their original preference revision", async () => {
  data.toolCatalogs!.push({ provider: "hosty:development", identity: "development-1", tools: [{ name: "edit_file" }] });
  const key = JSON.stringify(["hosty:development", "edit_file"]);
  await render(); await click(button("Harness private tools"));
  await click(document.getElementById("tool-hosty:development-edit_file")!);
  data = { ...data, mcpRevision: "local-two", settings: { ...data.settings, mcpToolRules: { [key]: { identity: "development-1", mode: "run" } } } };
  await click(button("Refresh tools"));
  expect(container.textContent).toContain("changed in another client");
  await save();
  const input = JSON.parse(vi.mocked(call).mock.calls.find(args => args[0] === "/settings/mcp/preferences")![1]!.body as string);
  expect(input.revision).toBe("local-one");
  expect(input.rules[key].mode).toBe("disabled");
});


it("detects new concurrent exceptions when applying a provider-wide preference", async () => {
  await render();
  const select = container.querySelector<HTMLElement>('[aria-label="Approval for Notes"]')!;
  await act(async () => select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === "Do not ask")!;
  await click(option);
  data = { ...data, mcpRevision: "local-two", settings: { ...data.settings, mcpToolRules: { '["notes","read"]': { identity: "notes-1", mode: "ask" } } } };
  await click(button("Refresh tools"));
  expect(container.textContent).toContain("changed in another client");
  await save();
  const input = JSON.parse(vi.mocked(call).mock.calls.find(args => args[0] === "/settings/mcp/preferences")![1]!.body as string);
  expect(input.revision).toBe("local-one");
  expect(input.resetProviders).toEqual(["notes"]);
});


it("discard after a local failure retains access already approved in Core", async () => {
  vi.mocked(call).mockImplementation(async url => {
    if (url === "/settings/tools") return Response.json({ catalogs: data.toolCatalogs });
    if (url === "/settings/mcp/review") return Response.json({ id: "review", status: "succeeded" });
    throw new Error("Local storage unavailable");
  });
  await render(); await click(container.querySelector('[aria-label="Allow Media"]')!); await save();
  await click(button("Discard"));
  expect(container.querySelector('[aria-label="Allow Media"]')?.getAttribute("data-state")).toBe("checked");
  expect(button("Save").disabled).toBe(true);
});

const renderSettings = async () => {
  data.agentConnections = false;
  vi.mocked(saveSettings).mockImplementation(async patch => { data = { ...data, settings: { ...data.settings, ...patch } }; return structuredClone(data); });
  await act(async () => root.render(<ActionToastProvider><GatewaySettings section="prompt" /></ActionToastProvider>));
};
const editInput = async (id: string, value: string) => act(async () => {
  const input = document.getElementById(id) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
it("keeps retention edits as drafts with Off/null and integer limits through the shared number inputs", async () => {
  data.settings.retention = { ordinaryDays: null, completedWorkspaceDays: 45 };
  await renderSettings();
  expect((document.getElementById("ordinary-retention") as HTMLInputElement).value).toBe("");
  expect((document.getElementById("workspace-retention") as HTMLInputElement).value).toBe("45");
  await editInput("ordinary-retention", "1.5");
  expect(button("Save retention").disabled).toBe(true);
  await editInput("ordinary-retention", "3651");
  expect(button("Save retention").disabled).toBe(true);
  await editInput("ordinary-retention", "3650");
  await editInput("workspace-retention", "");
  expect(saveSettings).not.toHaveBeenCalled();
  await click(button("Save retention"));
  expect(saveSettings).toHaveBeenCalledExactlyOnceWith({ retention: { ordinaryDays: 3650, completedWorkspaceDays: null } });
  expect(container.querySelector('[data-slot="action-toast"]')?.textContent).toContain("Retention settings saved");
});
it("uses explicit label activation for immediate handoffs and restores confirmed policy on refusal without losing drafts", async () => {
  await renderSettings(); await editInput("ordinary-retention", "30");
  const checkbox = document.getElementById("immediate-handoffs") as HTMLButtonElement;
  const label = container.querySelector<HTMLLabelElement>('label[for="immediate-handoffs"]')!;
  expect(label.textContent).toContain("Start received prompts immediately");
  let reject!: (cause: Error) => void;
  vi.mocked(saveSettings).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  await click(label);
  expect(saveSettings).toHaveBeenCalledExactlyOnceWith({ immediateHandoffs: true });
  expect(checkbox.disabled).toBe(true);
  expect(checkbox.getAttribute("aria-busy")).toBe("true");
  await click(label);
  expect(saveSettings).toHaveBeenCalledTimes(1);
  await act(async () => reject(new Error("Handoff update refused")));
  expect(checkbox.getAttribute("aria-checked")).toBe("false");
  expect(container.querySelector('[data-slot="action-toast"][data-variant="error"]')?.textContent).toContain("Handoff update refused");
  expect((document.getElementById("ordinary-retention") as HTMLInputElement).value).toBe("30");
  await click(label);
  expect(checkbox.getAttribute("aria-checked")).toBe("true");
  await click(label);
  expect(saveSettings).toHaveBeenLastCalledWith({ immediateHandoffs: false });
  expect(checkbox.getAttribute("aria-checked")).toBe("false");
});

it("keeps the active speech choice busy until its confirmed settings reload", async () => {
  const provider = { appId: "speech", installationId: "one", key: "named", displayName: "Named provider", available: true };
  const roster = { selected: null, providers: [provider], granted: true };
  const settings = { account: "test", revision: 1, roles: { "speech-to-text": roster, "text-to-speech": roster } };
  const reload = Promise.withResolvers<Response>();
  vi.mocked(call).mockResolvedValueOnce(Response.json(settings)).mockResolvedValueOnce(Response.json({ revision: 2 })).mockReturnValueOnce(reload.promise);
  await act(async () => root.render(<ActionToastProvider><SpeechSettingsPanel /></ActionToastProvider>));
  const choice = container.querySelector<HTMLElement>('[aria-labelledby="speech-to-text"]')!;
  await act(async () => choice.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === provider.displayName)!);
  expect(choice.getAttribute("aria-busy")).toBe("true");
  expect(container.querySelector('[aria-labelledby="text-to-speech"]')?.getAttribute("aria-busy")).toBe("false");
  expect(container.querySelector('[data-slot="action-toast"]')).toBeNull();
  await act(async () => reload.resolve(Response.json({ ...settings, revision: 2, roles: { ...settings.roles, "speech-to-text": { ...roster, selected: provider } } })));
  expect(choice.getAttribute("aria-busy")).toBe("false");
  expect(container.querySelector('[data-slot="action-toast"]')?.textContent).toContain("Dictation saved.");
});

it("distinguishes runtime discovery failure from pending reads and retains confirmed runtime on refresh failure", async () => {
  let rejectFirst!: (cause: Error) => void;
  vi.mocked(call).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }));
  await act(async () => root.render(<AgentRuntime />));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Checking runtime…");
  expect(container.textContent).toContain("Loading runtime…");
  await act(async () => rejectFirst(new Error("Runtime discovery offline")));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Runtime discovery offline");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Runtime status unavailable");
  expect(container.textContent).toContain("Runtime unavailable");
  expect(container.textContent).not.toContain("Loading runtime…");
  let completeRefresh!: (response: Response) => void;
  vi.mocked(call).mockImplementationOnce(() => new Promise(resolve => { completeRefresh = resolve; }));
  await click(button("Refresh"));
  expect(button("Refresh").disabled).toBe(true);
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Checking runtime…");
  await act(async () => completeRefresh(Response.json({ defaultMode: "docker", providers: "independent" })));
  expect(container.textContent).toContain("Docker");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Independent providers");
  vi.mocked(call).mockRejectedValueOnce(new Error("Refresh offline"));
  await click(button("Refresh"));
  expect(container.textContent).toContain("Docker");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Last observed: Independent providers");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Refresh offline");
  expect(container.textContent).not.toContain("Checking runtime…");
  expect(button("Refresh").disabled).toBe(false);
});


function deferredCatalogRead() {
  let resolve!: (value: Response) => void, reject!: (reason: Error) => void;
  const promise = new Promise<Response>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

it("labels initial tool discovery as loading instead of asking for a second refresh", async () => {
  const catalogs = data.toolCatalogs;
  data.toolCatalogs = [];
  const read = deferredCatalogRead();
  vi.mocked(call).mockReturnValueOnce(read.promise);
  await act(async () => root.render(<ActionToastProvider><McpAccess data={data} onSaved={refresh} /></ActionToastProvider>));
  await click(button("Notes"));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Loading tools…");
  expect(container.querySelector(".hosty-grid-loader")).not.toBeNull();
  expect(button("Refresh tools").disabled).toBe(true);
  expect(container.querySelector('[aria-label="Allow Notes"]')?.hasAttribute("disabled")).toBe(true);
  expect(container.textContent).not.toContain("Refresh tools to load");
  expect(call).toHaveBeenCalledExactlyOnceWith("/settings/tools", { signal: expect.any(AbortSignal) });
  await act(async () => read.resolve(Response.json({ catalogs })));
  expect(container.querySelector(".hosty-grid-loader")).toBeNull();
  expect(button("Refresh tools").disabled).toBe(false);
  expect(button("Notes").textContent).toContain("2/2");
  expect(container.textContent).toContain("read");
  expect(saveSettings).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledTimes(1);
});

it("settles a failed initial catalog read and loads catalogs on an explicit retry without saving", async () => {
  const catalogs = data.toolCatalogs;
  data.toolCatalogs = [];
  const read = deferredCatalogRead();
  vi.mocked(call).mockReturnValueOnce(read.promise);
  await render();
  expect(container.querySelector(".hosty-grid-loader")).not.toBeNull();
  await act(async () => read.reject(new Error("Catalog connection lost")));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Catalog connection lost");
  expect(container.querySelector(".hosty-grid-loader")).toBeNull();
  expect(button("Refresh tools").disabled).toBe(false);
  vi.mocked(call).mockResolvedValueOnce(Response.json({ catalogs }));
  await click(button("Refresh tools"));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(button("Notes").textContent).toContain("2/2");
  expect(saveSettings).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledExactlyOnceWith("/settings/tools");
});

it("aborts entry discovery on unmount and ignores its late completion", async () => {
  const read = deferredCatalogRead();
  vi.mocked(call).mockReturnValueOnce(read.promise);
  await act(async () => root.render(<ActionToastProvider><McpAccess data={data} onSaved={refresh} /></ActionToastProvider>));
  const signal = vi.mocked(call).mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await act(async () => root.render(null));
  expect(signal?.aborted).toBe(true);
  await act(async () => read.resolve(Response.json({ catalogs: [], unavailable: ["notes"] })));
  expect(container.textContent).toBe("");
  expect(refresh).not.toHaveBeenCalled();
  expect(saveSettings).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledTimes(1);
});

it("retains access drafts while refreshed tool discovery is pending and when it completes", async () => {
  await render();
  await click(container.querySelector('[aria-label="Allow Media"]')!);
  const read = deferredCatalogRead();
  vi.mocked(call).mockReturnValueOnce(read.promise);
  await click(button("Refresh tools"));
  expect(container.querySelector('[aria-label="Allow Media"]')?.getAttribute("data-state")).toBe("checked");
  expect(container.textContent).toContain("Unsaved changes");
  expect(button("Refreshing tools…").getAttribute("aria-busy")).toBe("true");
  await act(async () => read.resolve(Response.json({ catalogs: data.toolCatalogs })));
  expect(container.querySelector(".hosty-grid-loader")).toBeNull();
  expect(container.querySelector('[aria-label="Allow Media"]')?.getAttribute("data-state")).toBe("checked");
  expect(button("Save").disabled).toBe(false);
  expect(call).toHaveBeenCalledExactlyOnceWith("/settings/tools");
  expect(saveSettings).not.toHaveBeenCalled();
});

const coreTool = (name: string, feature: string) => ({ name, _meta: { "io.hosty/core-tool": {
  owner: "hosty:core", schemaVersion: 1, operationId: name, feature: { id: feature },
} } });
function withCore() {
  data.providers.unshift({ appId: "hosty:core", displayName: "Hosty Core", running: true, offered: true, url: "/api/mcp", deniedTools: ["restart_core", "temporarily_missing"] });
  data.toolCatalogs!.push({ provider: "hosty:core", identity: "core-1", tools: [coreTool("get_host_status", "host"),
    coreTool("restart_core", "host"), coreTool("get_workspace", "workspaces"), { name: "unrecognized" }] });
  data.settings.mcpDefaults!["hosty:core"] = { identity: "core-1", mode: "run" };
}
it("groups only authenticated Core metadata and keeps unknown tools visible", async () => {
  withCore(); data.toolCatalogs![0]!.tools.push(coreTool("pretend_core", "host"));
  await render();
  expect(container.querySelectorAll('section[aria-label="Hosty tools"]')).toHaveLength(1);
  expect(container.querySelectorAll('section[aria-label="Applications"]')).toHaveLength(1);
  expect(button("Host & Core").textContent).toContain("1/2");
  expect(button("Workspaces").textContent).toContain("1/1");
  expect(button("Other Hosty tools").textContent).toContain("1/1");
  expect(button("Notes").textContent).toContain("3/3");
  expect(container.textContent).toContain("All enabled tools");
  expect(container.textContent).not.toContain("All enabled applications");
  expect(container.querySelector('section[aria-label="Hosty tools"] > button')).toBeNull();
});
it("applies a feature preference only to that feature's available enabled tools", async () => {
  withCore(); await render();
  const select = container.querySelector<HTMLElement>('[aria-label="Approval for Host & Core"]')!;
  await act(async () => select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === "Ask")!);
  await save();
  expect(vi.mocked(call).mock.calls.map(args => args[0])).toEqual(["/settings/mcp/preferences"]);
  const input = JSON.parse(vi.mocked(call).mock.calls[0]![1]!.body as string);
  expect(input.rules).toEqual({ '["hosty:core","get_host_status"]': { identity: "core-1", mode: "ask" } });
  expect(input.defaults).toEqual({}); expect(input.resetProviders).toEqual([]);
});
it("feature access changes preserve other features and missing-tool denials", async () => {
  withCore(); await render(); await click(container.querySelector('[aria-label="Allow Workspaces"]')!); await save();
  const input = JSON.parse(vi.mocked(call).mock.calls[0]![1]!.body as string);
  expect(input.targets).toEqual([{ targetId: "hosty:core", enabled: true, deniedTools: ["restart_core", "temporarily_missing", "get_workspace"] }]);
});
it("retains a visible unavailable Core row and saved choices", async () => {
  withCore(); data.toolCatalogs = data.toolCatalogs!.filter(c => c.provider !== "hosty:core");
  await render(); await click(button("Hosty tools"));
  expect(container.textContent).toContain("unavailable catalog");
  expect(container.querySelector('[aria-label="Approval for Hosty tools"]')?.hasAttribute("disabled")).toBe(true);
  expect(button("Save").disabled).toBe(true);
});

it("uses the migrated policy and revision from initial discovery on the first save", async () => {
  withCore();
  const migrated = structuredClone(data.settings);
  migrated.mcpToolRules!['["hosty:core","get_workspace"]'] = { identity: "core-1", mode: "ask" };
  vi.mocked(call).mockImplementation(async url => Response.json(url === "/settings/tools"
    ? { catalogs: data.toolCatalogs, settings: migrated, mcpRevision: "after-migration" } : {}));
  await render();
  expect(container.querySelector('[aria-label="Approval for Workspaces"]')?.textContent).toContain("Ask");
  const select = container.querySelector<HTMLElement>('[aria-label="Approval for Host & Core"]')!;
  await act(async () => select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === "Ask")!);
  await save();
  const preferences = vi.mocked(call).mock.calls.find(args => args[0] === "/settings/mcp/preferences")!;
  expect(JSON.parse(preferences[1]!.body as string).revision).toBe("after-migration");
});

function chatWorkflowCatalog() {
  const provider = "hosty:chat-workflow";
  data.toolCatalogs!.push({ provider, identity: "chat-1", tools: [{ name: "subagent_spawn" }, { name: "subagent_wait" }] });
  return (name: string) => JSON.stringify([provider, name]);
}
async function chooseApproval(label: string, option: string) {
  const control = container.querySelector<HTMLElement>(`[aria-label="Approval for ${label}"]`)!;
  await act(async () => control.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === option)!);
}

it("saves an explicit Ask for an application tool even when the provider also asks", async () => {
  data.settings.mcpDefaults!.notes = { identity: "notes-1", mode: "ask" };
  await render(); await click(button("Notes"));
  expect(container.querySelector('[aria-label="Approval for delete"]')?.textContent).toBe("Use default");
  await chooseApproval("delete", "Ask"); await save();
  const preferences = vi.mocked(call).mock.calls.find(([endpoint]) => endpoint === "/settings/mcp/preferences")!;
  expect(JSON.parse(preferences[1]!.body as string)).toMatchObject({
    rules: { '["notes","delete"]': { identity: "notes-1", mode: "ask" } }, removeRules: [], resetProviders: [],
  });
});

it("saves explicit child-chat Ask and Disabled as local preferences without Core review", async () => {
  const key = chatWorkflowCatalog();
  await render(); await click(button("Chat subagents"));
  expect(container.querySelector('[aria-label="Allow Chat subagents"]')).toBeNull();
  expect(container.querySelector('[aria-label="Approval for subagent_spawn"]')?.textContent).toBe("Use default");
  await chooseApproval("subagent_spawn", "Ask");
  await click(document.getElementById("tool-hosty:chat-workflow-subagent_wait")!);
  await save();
  expect(vi.mocked(call).mock.calls.map(([endpoint]) => endpoint)).toEqual(["/settings/mcp/preferences"]);
  expect(JSON.parse(vi.mocked(call).mock.calls[0]![1]!.body as string)).toMatchObject({ defaults: {}, resetProviders: [],
    rules: { [key("subagent_spawn")]: { identity: "chat-1", mode: "ask" }, [key("subagent_wait")]: { identity: "chat-1", mode: "disabled" } } });
});

it.each(["Chat subagents", "all enabled tools"])("pins bulk %s changes only for offered enabled child-chat tools", async label => {
  const key = chatWorkflowCatalog();
  data.settings.mcpToolRules![key("subagent_wait")] = { identity: "chat-1", mode: "disabled" };
  await render(); await chooseApproval(label, "Do not ask"); await save();
  expect(vi.mocked(call).mock.calls.map(([endpoint]) => endpoint)).toEqual(["/settings/mcp/preferences"]);
  const input = JSON.parse(vi.mocked(call).mock.calls[0]![1]!.body as string);
  expect(input.rules).toEqual({ [key("subagent_spawn")]: { identity: "chat-1", mode: "run" } });
  expect(input.defaults).not.toHaveProperty("hosty:chat-workflow");
  expect(input.resetProviders).not.toContain("hosty:chat-workflow");
  expect(input.removeRules).toEqual([]);
});

it("restores the default by removing the child-chat rule", async () => {
  const key = chatWorkflowCatalog();
  data.settings.mcpToolRules![key("subagent_spawn")] = { identity: "chat-1", mode: "ask" };
  await render(); await click(button("Chat subagents")); await chooseApproval("subagent_spawn", "Use default"); await save();
  expect(vi.mocked(call).mock.calls.map(([endpoint]) => endpoint)).toEqual(["/settings/mcp/preferences"]);
  expect(JSON.parse(vi.mocked(call).mock.calls[0]![1]!.body as string)).toMatchObject({ defaults: {}, rules: {}, removeRules: [key("subagent_spawn")] });
});

it("labels the remaining local tools with the actual owning application", async () => {
  data.toolCatalogs!.push({ provider: "hosty:development", identity: "local", localOwner: { appId: "custom.agent", displayName: "Independent assistant" }, tools: [{ name: "task_result" }] });
  await render();
  expect(button("Independent assistant").textContent).toContain("1/1");
  expect(container.textContent).not.toContain("Development tools");
  expect(container.querySelector('section[aria-label="Applications"]')?.textContent).toContain("Independent assistant");
});


it("opens Agent profiles and keeps provider account management in the provider apps", async () => {
  await act(async () => root.render(<GatewaySettings />));
  const tabs = [...container.querySelectorAll('[role="tab"]')];
  expect(tabs.map(tab => tab.textContent)).not.toContain("Agent providers");
  expect(tabs.find(tab => tab.textContent === "Agent profiles")?.getAttribute("aria-selected")).toBe("true");
  expect(tabs.map(tab => tab.textContent)).not.toContain("Translation providers");
  expect(vi.mocked(call).mock.calls.map(args => args[0])).not.toContain("/settings/translation");
  expect(vi.mocked(call).mock.calls.map(args => args[0])).not.toContain("/runtime");
});
