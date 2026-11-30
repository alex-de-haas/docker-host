import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppStoragePanel, StoragePage } from "../src/app/shell/storage/storage-view";

const api = vi.hoisted(() => ({ read: vi.fn(), send: vi.fn(), refresh: vi.fn(), actor: "operator" }));
vi.mock("../src/app/shell/core-transport.js", () => ({ fetchCore: api.read }));
vi.mock("../src/app/shell/shell-context", () => ({
  useShellState: () => ({ activeUser: { id: api.actor } }),
  useShellActions: () => ({ coreOrigin: "https://core.test", sendCsrfJson: api.send, refresh: api.refresh }),
}));

const appId = "third.party.notes";
const installationId = "current-installation";
const requestId = "8500d2d0-9aac-4494-926f-a23cb7dcc0b1";
const review = {
  appId, installationId, requestId, phase: "reviewed",
  checkpoint: true, wasRunning: true, expiresAt: "2099-11-30T12:00:00Z",
  settingKeys: ["NOTES_THEME"], secretCount: 1, groups: ["Notebook data"], coverage: { version: 1, mode: "settings-only", files: ["settings.json"] },
};
const status = { supportsAppReset: true, snapshot: null, isScanning: false, lastError: null };
const endpoint = `https://core.test/api/storage/apps/${appId}/reset`;
const target = () => <AppStoragePanel appId={appId} appLabel="Notes" installationId={installationId} resetSupported />;
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.actor = "operator";
  api.read.mockReset().mockImplementation(async (url: string) => Response.json(url === endpoint ? null : status));
  api.send.mockReset();
  api.refresh.mockReset().mockResolvedValue(undefined);
  sessionStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const render = (node = target()) => act(async () => root.render(node));
const dialog = () => document.querySelector<HTMLDivElement>('[role="dialog"]')!;
const button = (label: string, scope: ParentNode = document.body) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === label);
const click = (item: HTMLElement | undefined) => act(async () => item!.click());
const type = (text: string) => act(async () => {
  const field = dialog().querySelector<HTMLInputElement>("input[type=text]")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

it("offers reset only when the Core capability and the installation declaration are present", async () => {
  await render(<StoragePage dataRoot="/isolated/hosty" />);
  expect(button("Reset app…")).toBeUndefined();
  await render(<AppStoragePanel appId={appId} installationId={installationId} />);
  expect(button("Reset app…")).toBeUndefined();
  api.read.mockResolvedValue(Response.json({ ...status, supportsAppReset: false }));
  await render(<AppStoragePanel key="without-support" appId={appId} installationId={installationId} resetSupported />);
  expect(button("Reset app…")).toBeUndefined();
  expect(api.read.mock.calls.every(([url]) => url === "https://core.test/api/storage")).toBe(true);
  expect(api.send).not.toHaveBeenCalled();
});

it("reviews the exact installation and requires its full ID before reset", async () => {
  api.send.mockImplementation(async (url: string) => Response.json(url.endsWith("/preview") ? review : { ...review, phase: "completed" }));
  await render();
  await click(button("Reset app…"));
  expect(api.read.mock.calls.at(-1)?.[0]).toBe(endpoint);
  expect(api.send).not.toHaveBeenCalled();
  await click(button("Review reset", dialog()));
  expect(api.send.mock.calls[0].slice(0, 3)).toEqual([endpoint + "/preview", { installationId, checkpoint: true }, "POST"]);
  expect(dialog().textContent).toContain("Settings only (settings.json)");
  expect(dialog().textContent).toContain("NOTES_THEME");
  expect(dialog().textContent).toContain("Notebook data");
  expect(dialog().textContent).toContain("1 stored credential");
  expect(dialog().textContent).toContain("starts it again");
  expect(button("Reset app", dialog())?.disabled).toBe(true);
  await type(appId + " ");
  expect(button("Reset app", dialog())?.disabled).toBe(true);
  await type(appId);
  await click(button("Reset app", dialog()));
  expect(api.send.mock.calls[1].slice(0, 3)).toEqual([endpoint + "/apply", { installationId, requestId, confirmation: appId }, "POST"]);
  expect(dialog().textContent).toContain("The app is running again.");
  expect(api.refresh).toHaveBeenCalledOnce();
  expect(sessionStorage.length).toBe(0);
});

it("keeps an uncertain reset scoped to this actor and retries the original ID after reopening", async () => {
  api.send.mockImplementation(async (url: string) => {
    if (url.endsWith("/preview")) return Response.json(review);
    if (api.send.mock.calls.length === 2) throw new Error("Connection lost.");
    return Response.json({ ...review, phase: "completed" });
  });
  await render();
  await click(button("Reset app…"));
  await click(button("Review reset", dialog()));
  await type(appId);
  await click(button("Reset app", dialog()));
  expect(dialog().textContent).toContain("Connection lost.");
  expect(sessionStorage.length).toBe(1);

  await click(button("Close", dialog()));
  api.actor = "other-operator";
  await render();
  await click(button("Reset app…"));
  expect(button("Retry reset", dialog())).toBeUndefined();
  await click(button("Cancel", dialog()));
  api.actor = "operator";
  await render();
  await click(button("Reset app…"));
  expect(button("Retry reset", dialog())?.disabled).toBe(true);
  await type(appId);
  await click(button("Retry reset", dialog()));
  expect(api.send.mock.calls[2].slice(0, 3)).toEqual(api.send.mock.calls[1].slice(0, 3));
  expect(sessionStorage.length).toBe(0);
});

it("keeps a blocked review unavailable and rejects a different installation in a response", async () => {
  api.read.mockImplementation(async (url: string) => url === endpoint
    ? Response.json({ message: "This application has pending storage changes." }, { status: 409 }) : Response.json(status));
  await render();
  await click(button("Reset app…"));
  expect(dialog().textContent).toContain("pending storage changes");
  expect(button("Review reset", dialog())).toBeUndefined();
  expect(api.send).not.toHaveBeenCalled();

  api.read.mockResolvedValue(Response.json({ ...review, installationId: "previous-installation" }));
  await click(button("Check reset status", dialog()));
  expect(dialog().textContent).toContain("different installation");
  expect(button("Reset app", dialog())).toBeUndefined();
});

it("shows a running reset reported by Core even without local session storage", async () => {
  api.read.mockImplementation(async (url: string) => Response.json(url === endpoint ? { ...review, phase: "starting" } : status));
  api.send.mockResolvedValue(Response.json({ ...review, phase: "completed" }));
  await render();
  await click(button("Reset app…"));
  expect(dialog().textContent).toContain("Waiting for the restarted app to become ready");
  expect(button("Review reset", dialog())).toBeUndefined();
  expect(button("Retry reset", dialog())?.disabled).toBe(true);
  expect(api.send).not.toHaveBeenCalled();
  await type(appId);
  await click(button("Retry reset", dialog()));
  expect(api.send.mock.calls[0].slice(0, 3)).toEqual([endpoint + "/apply", { installationId, requestId, confirmation: appId }, "POST"]);
});

it("lets an operator choose a fresh review without a checkpoint", async () => {
  api.send.mockResolvedValue(Response.json({ ...review, checkpoint: false, coverage: null, wasRunning: false }));
  await render();
  await click(button("Reset app…"));
  const checkbox = dialog().querySelector<HTMLButtonElement>("[role=checkbox]")!;
  await click(checkbox);
  await click(button("Review reset", dialog()));
  expect(api.send.mock.calls[0].slice(0, 3)).toEqual([endpoint + "/preview", { installationId, checkpoint: false }, "POST"]);
  expect(dialog().textContent).toContain("No new backup selected");
  expect(dialog().textContent).toContain("The app remains stopped.");
  expect(button("Reset app", dialog())?.disabled).toBe(true);
});
