import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppPermissions } from "../src/app/shell/dialogs/app-permissions";
import type { AppPermissionObservation, CoreApp } from "../src/app/shell/types";
const api = vi.hoisted(() => ({ prepare: vi.fn(), submit: vi.fn(), status: vi.fn(), refresh: vi.fn(), send: vi.fn() }));
vi.mock("../src/app/shell/shell-context", () => ({ useShellActions: () => ({ coreOrigin: "https://core.test", shellAppId: "legacy", sendCsrfJson: api.send, refresh: api.refresh }) }));
vi.mock("@hosty-sdk/app/install", () => ({ InstallationError: class extends Error {}, createInstallationClient: () => api, openInstallationConfirmation: () => null, showInstallationConfirmation: vi.fn() }));
let root: Root, container: HTMLDivElement;
let state: AppPermissionObservation;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state = { status: "known", required: ["apps.skills.read"], optional: ["providers.speech-to-text"], acceptedRequired: [], acceptedOptional: [], granted: [], missingRequired: ["apps.skills.read"], reviewRequired: true, unconfirmedRoles: [], error: null, checkedAt: "now", descriptions: { "apps.skills.read": "Read skills" } };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(state)));
  api.prepare.mockImplementation(async () => ({ id: "review", permissionPlan: state }));
  api.submit.mockResolvedValue({ id: "review", approvalUrl: "https://core.test/install/confirm/review" });
  api.status.mockResolvedValue({ status: "denied" });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.resetAllMocks(); vi.unstubAllGlobals(); });
const render = () => act(async () => root.render(<AppPermissions app={{ id: "legacy" } as CoreApp} />));
const review = () => act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === "Review permissions")!.click());
it("shows exact permission codes with their status and manifest changes in each group", async () => {
  state = { ...state, required: ["apps.sources.read"], optional: ["apps.sources.full"],
    acceptedOptional: ["apps.sources.read"], acceptedRequired: ["apps.logs"], granted: ["apps.logs"],
    missingRequired: ["apps.sources.read"] };
  await render();
  const required = container.querySelector('[aria-label="Required permissions"] li')!;
  const optional = container.querySelector('[aria-label="Optional permissions"] li')!;
  const previous = container.querySelector('[aria-label="Previously declared permissions"] li')!;
  expect(required.querySelector("code")?.textContent).toBe("apps.sources.read");
  expect(required.textContent).toContain("Optional → required");
  expect(required.textContent).toContain("Approval needed");
  expect(optional.querySelector("code")?.textContent).toBe("apps.sources.full");
  expect(optional.textContent).toContain("New in manifest");
  expect(optional.textContent).toContain("Not allowed");
  expect(previous.querySelector("code")?.textContent).toBe("apps.logs");
  expect(previous.textContent).toContain("Removal pending review");
  expect(previous.textContent).toContain("Allowed");
  expect(container.querySelector("details")).toBeNull();
});
it("shows permission grants read-only, including Shell's own optional permissions", async () => {
  state = { ...state, optional: ["providers.speech-to-text", "providers.assistant"],
    acceptedOptional: ["providers.speech-to-text"], granted: ["providers.speech-to-text"] };
  await render();
  expect(container.textContent).toContain("Required permissions need approval");
  expect(container.textContent).toContain("apps.skills.read");
  expect(container.textContent).not.toContain("Read skills");
  expect(container.textContent).not.toContain("Agent skills");
  expect(container.querySelector('[aria-label="Optional permissions"]')?.textContent).toContain("Allowed");
  expect(container.querySelector('[aria-label="Optional permissions"]')?.textContent).toContain("Not allowed");
  expect(container.querySelectorAll('[role="switch"], input[type="checkbox"]')).toHaveLength(0);
});
it("opens Core for Shell itself without submitting selections, with a blocked-popup fallback", async () => {
  const popup = vi.spyOn(window, "open").mockReturnValue(null);
  await render();
  await review();
  expect(popup).toHaveBeenCalledWith("https://core.test/install/permissions/legacy", "_blank", "noopener,noreferrer");
  expect(api.prepare).not.toHaveBeenCalled();
  expect(api.submit).not.toHaveBeenCalled();
  expect(container.querySelector("a")?.href).toBe("https://core.test/install/permissions/legacy");
  popup.mockRestore();
});
it("refreshes grants and dashboard on returning from Core", async () => {
  await render();
  state = { ...state, granted: state.required, missingRequired: [], reviewRequired: false };
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(api.refresh).toHaveBeenCalledOnce();
  expect(container.textContent).not.toContain("Required permissions need approval");
  expect(container.querySelector('[aria-label="Required permissions"]')?.textContent).toContain("Allowed");
});
it("shows explicit empty and unavailable states", async () => {
  state = { ...state, required: [], optional: [], missingRequired: [], reviewRequired: false };
  await render();
  expect(container.textContent).toContain("requests no Core permissions");
  state = { ...state, status: "stale", error: "Invalid JSON" };
  await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === "Refresh")!.click());
  expect(container.textContent).toContain("The manifest could not be checked");
  expect([...container.querySelectorAll("button")].some(b => b.textContent === "Review permissions")).toBe(false);
});

it("warns about unsupported requirements while allowing the ordinary Core review", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  state = { ...state, required: ["removed.permission"], unsupportedRequired: ["removed.permission"], missingRequired: [],
    descriptions: { "removed.permission": "removed.permission" } };
  await render();
  expect(container.textContent).toContain("Core does not support these requested permissions: removed.permission");
  expect(container.querySelector('[aria-label="Required permissions"] li')?.textContent).toContain("Unsupported by Core");
  expect(container.querySelector("[role=group] button")).toBeNull();
  expect(container.textContent).not.toContain("Required permissions need approval");
  const button = [...container.querySelectorAll("button")].find(b => b.textContent === "Review permissions")!;
  expect(button.disabled).toBe(false);
  await review();
  expect(open).toHaveBeenCalledWith("https://core.test/install/permissions/legacy", "_blank", "noopener,noreferrer");
  open.mockRestore();
  expect(api.prepare).not.toHaveBeenCalled();
});

it("opens Core-owned permission review for another app without asking Shell to change its grants", async () => {
  const popup = vi.spyOn(window, "open").mockReturnValue(null);
  await act(async () => root.render(<AppPermissions app={{ id: "other.app" } as CoreApp} />));
  expect(container.querySelectorAll('[role="switch"]')).toHaveLength(0);
  await review();
  expect(popup).toHaveBeenCalledWith("https://core.test/install/permissions/other.app", "_blank", "noopener,noreferrer");
  expect(api.prepare).not.toHaveBeenCalled(); expect(api.send).not.toHaveBeenCalled(); popup.mockRestore();
});

it("shows confirmed and unconfirmed provider roles separately without offering local grant controls", async () => {
  state = { ...state, unconfirmedRoles: ["assistant"] };
  await act(async () => root.render(<AppPermissions app={{ id: "legacy", confirmedRoles: ["telemetry"] } as CoreApp} />));
  expect(container.querySelector('[aria-label="Confirmed provider roles"]')?.textContent).toContain("telemetry");
  expect(container.textContent).toContain("separate app update review: assistant");
  expect(container.querySelectorAll('[role="switch"], input')).toHaveLength(0);
});
it("reports failed reads and recovers without retaining stale error text", async () => {
  vi.mocked(fetch).mockRejectedValueOnce(new Error("Permission service unavailable"));
  await render(); expect(container.querySelector('[role="alert"]')?.textContent).toContain("Permission service unavailable");
  await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "Refresh")!.click());
  expect(container.textContent).not.toContain("Permission service unavailable");
  expect(container.querySelector('[aria-label="Required permissions"]')).not.toBeNull();
});

it("does not let an older read overwrite refreshed grant evidence", async () => {
  let complete!: (value: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>(resolve => { complete = resolve; }));
  await render();
  state = { ...state, granted: state.required, missingRequired: [], reviewRequired: false };
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => complete(Response.json({ ...state, granted: [], missingRequired: state.required })));
  expect(container.textContent).not.toContain("Required permissions need approval");
  expect(container.querySelector('[aria-label="Required permissions"]')?.textContent).toContain("Allowed");
});

it("uses Core's description on hover for a new permission without a Shell label", async () => {
  const description = "Invoke independently installed agent providers on your behalf";
  state = { ...state, required: ["providers.agent"], acceptedRequired: ["providers.agent"], granted: ["providers.agent"],
    missingRequired: [], descriptions: { "providers.agent": description } };
  await render();
  const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Required permissions"] button')!;
  expect(trigger.textContent).toBe("providers.agent");
  expect(document.body.textContent).not.toContain(description);
  await act(async () => trigger.dispatchEvent(new MouseEvent("pointermove", { bubbles: true })));
  await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(description));
  expect(trigger.getAttribute("aria-describedby")).toBe(document.querySelector('[role="tooltip"]')?.id);
});

it("shows the description on keyboard focus and lets a tap open it without expanding the row", async () => {
  await render();
  const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Required permissions"] button')!;
  await act(async () => trigger.focus());
  expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Read skills");
  await act(async () => trigger.click());
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  expect(document.querySelector('[role="dialog"][aria-label="apps.skills.read"]')?.textContent).toBe("Read skills");
  expect(container.textContent).not.toContain("Read skills");
  await act(async () => root.render(<AppPermissions app={{ id: "legacy" } as CoreApp} active={false} />));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
