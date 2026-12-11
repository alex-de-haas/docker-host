// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HostyUiRoot, useHostyUiHost } from "./ui-react";
import { LAUNCH_MODE_ATTRIBUTE, LAUNCH_MODE_STORAGE_KEY, launchModeBootstrapScript } from "./index";
import type { UiHost } from "./ui-host";
import type { UiBootstrap, UiPanel } from "./ui-types";
vi.mock("./browser-auth", () => ({ APP_SESSION_RESTORED: "hosty:app-session-restored", appFetch: (...args: Parameters<typeof fetch>) => fetch(...args) }));
let root: Root, element: HTMLDivElement, host: UiHost | null, bootstrap: UiBootstrap;
let catalog: UiPanel[];
const policy = { microphone: false, popupEscape: false };
const panel: UiPanel = { panel: { appId: "provider", installationId: "provider-1", panelId: "notes" }, label: "Notes", appName: "Notebook", icon: null,
  endpoint: "web", route: "/notes", origin: "https://notes.test", available: true, state: "running", canStart: false, framePolicy: policy };
function Document() { host = useHostyUiHost(); return <textarea aria-label="Document draft" defaultValue="Keep this draft" />; }
beforeEach(() => {
  catalog = [panel];
  bootstrap = { version: 1, coreOrigin: "https://core.test", userId: "alice", canHost: true, pinnedOpen: true,
    app: { appId: "editor", installationId: "editor-1", origins: [location.origin], displayName: "Document Editor", iconUrl: "https://core.test/icon.svg" } };
  localStorage.clear(); document.documentElement.removeAttribute("data-hosty-chrome-hints");
  vi.stubGlobal("innerWidth", 1200); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("bootstrap")) return Response.json(bootstrap);
    if (path.endsWith("navigation")) return Response.json({ appId: "editor", installationId: "editor-1", revision: "1", entries: [
      { key: "home", label: "Home", icon: null, endpoint: "web", origin: location.origin, route: "/", available: true, state: "running", standaloneHref: "/" }] });
    if (path.endsWith("resolve")) { const target = JSON.parse(init!.body as string); return Response.json({target,available:true,state:"running",standaloneHref:"https://core.test/open",
      surface: {...panel.panel,endpoint:panel.endpoint,origin:panel.origin,route:panel.route,framePolicy:policy} }); }
    return Response.json({panels:catalog});
  }));
  element = document.createElement("div"); document.body.append(element); root = createRoot(element);
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const button = (label: string) => element.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const render = async () => { await act(async () => root.render(<HostyUiRoot><Document /></HostyUiRoot>)); await act(async () => host!.refresh()); };
const click = async (label: string) => { expect(button(label)).not.toBeNull(); await act(async () => button(label).click()); };
const settings = () => element.querySelector<HTMLAnchorElement>('.hosty-standalone-header a[aria-label="Settings"]');
const settingsHref = "https://core.test/api/apps/editor/open?installationId=editor-1&endpoint=admin&route=%2Fpreferences&surface=settings";

it("links to the settings destination advertised for the current actor, independently of the tool catalog", async () => {
  await render();
  expect(settings()).toBeNull();
  bootstrap = { ...bootstrap, canHost: false, settingsHref };
  await act(async () => host!.refresh());
  expect(settings()?.href).toBe(settingsHref);
  expect(settings()?.target).toBe("");
  expect(settings()?.querySelector("svg")).not.toBeNull();
  expect(button("Tools").compareDocumentPosition(settings()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await act(async () => host!.setViewChrome("root", { navigation: "hide", tools: { launcher: "hide" } }));
  expect(button("Tools")).toBeNull();
  expect(settings()?.href).toBe(settingsHref);

  bootstrap = { ...bootstrap, userId: "bob", settingsHref: null };
  await act(async () => host!.refresh());
  expect(settings()).toBeNull();
});

it.each(["embedded", "native"] as const)("resolves settings on a direct visit after a previous %s launch", async previous => {
  sessionStorage.setItem(LAUNCH_MODE_STORAGE_KEY, previous);
  try {
    window.eval(launchModeBootstrapScript);
    bootstrap = { ...bootstrap, settingsHref };
    await render();
    expect(settings()?.href ?? null).toBe(previous === "native" ? null : settingsHref);
  } finally {
    sessionStorage.removeItem(LAUNCH_MODE_STORAGE_KEY);
    document.documentElement.removeAttribute(LAUNCH_MODE_ATTRIBUTE);
  }
});

it.each(["native", "embedded"])("omits app settings in a %s launch even with a top-level window", async mode => {
  window.history.replaceState(null, "", "/?hosty_launch=" + mode);
  try {
    bootstrap = { ...bootstrap, settingsHref };
    await render();
    expect(settings()).toBeNull();
  } finally {
    window.history.replaceState(null, "", "/");
  }
});

it("renders manifest Lucide icons for each pin and keeps legacy or unknown icons usable", async () => {
  catalog = [
    { ...panel, label: "Assistant", icon: "bot", panel: { ...panel.panel, panelId: "assistant" } },
    { ...panel, label: "Feedback", icon: "MessageSquare", panel: { ...panel.panel, panelId: "feedback" } },
    { ...panel, label: "Unknown", icon: "not-a-lucide-icon", panel: { ...panel.panel, panelId: "unknown" } },
    { ...panel, label: "Legacy", icon: null, panel: { ...panel.panel, panelId: "legacy" } },
  ];
  await render(); await click("Tools");
  for (const item of catalog) await click(`Pin Notebook — ${item.label} to top bar`);
  await click("Close tool chooser");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(button("Open Notebook — Assistant").querySelector("svg.lucide-bot")).not.toBeNull();
    expect(button("Open Notebook — Feedback").querySelector("svg.lucide-message-square")).not.toBeNull();
  });
  const fallback = button("Tools").querySelector("svg")!.outerHTML;
  for (const label of ["Unknown", "Legacy"]) expect(button(`Open Notebook — ${label}`).querySelector("svg")!.outerHTML).toBe(fallback);
  expect(button("Open Notebook — Assistant").querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
  expect(element.querySelector("iframe")).toBeNull();
  await click("Open Notebook — Assistant"); const frame = element.querySelector("iframe");
  expect(frame).not.toBeNull();
  catalog = catalog.map(item => item.label === "Assistant" ? { ...item, icon: "git-pull-request" } : item);
  await act(async () => host!.refresh());
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(button("Open Notebook — Assistant").querySelector("svg.lucide-git-pull-request")).not.toBeNull();
  });
  expect(element.querySelector("iframe")).toBe(frame);
});
it("pins without opening, retains a selected tool when unpinned, and restores choices across reload", async () => {
  await render(); expect(element.querySelector('.hosty-panel-rail')).toBeNull();
  expect(element.querySelector('.hosty-standalone-identity')?.textContent).toBe('Document Editor');
  expect(element.querySelector('.hosty-standalone-identity img')?.getAttribute('src')).toBe(bootstrap.app.iconUrl);
  await click('Tools'); await click('Pin Notebook — Notes to top bar');
  expect(element.querySelector('iframe')).toBeNull(); expect(button('Pin Notebook — Notes to top bar').getAttribute('aria-pressed')).toBe('true');
  await click('Close tool chooser'); await click('Open Notebook — Notes');
  const frame = element.querySelector('iframe'), draft = element.querySelector('textarea'); expect(frame).not.toBeNull();
  await click('Tools'); await click('Pin Notebook — Notes to top bar'); await click('Close tool chooser');
  expect(button('Open Notebook — Notes')).toBeNull(); expect(element.querySelector('iframe')).toBe(frame); expect(element.querySelector('textarea')).toBe(draft);
  await click('Tools'); await click('Pin Notebook — Notes to top bar'); await click('Close tool chooser');
  await act(async () => root.unmount()); root = createRoot(element); await render();
  expect(button('Open Notebook — Notes')).not.toBeNull(); expect(element.querySelector('iframe')).toBeNull();
});
it("hides navigation without replacing the document, restores it and honors host policy", async () => {
  await render(); const draft = element.querySelector('textarea');
  await act(async () => element.querySelector<HTMLElement>('nav[aria-label="App pages"] a')!.focus());
  await click('Hide navigation');
  expect(element.querySelector('[data-hosty-navigation-boundary]')?.hasAttribute('hidden')).toBe(true);
  expect(document.activeElement?.hasAttribute('data-hosty-content')).toBe(true); expect(element.querySelector('textarea')).toBe(draft);
  await click('Show navigation'); expect(element.querySelector('[data-hosty-navigation-boundary]')?.hasAttribute('hidden')).toBe(false);
  await act(async () => host!.setViewChrome('root',{navigation:'hide',tools:{launcher:'hide'}}));
  expect(element.querySelector('.hosty-standalone-header')).toBeNull(); expect(element.querySelector('textarea')).toBe(draft);
});
it("uses the header navigation control on narrow screens and returns focus on dismissal", async () => {
  vi.stubGlobal('innerWidth',600); await render();
  expect(button('Page navigation')).toBeNull(); await click('Show navigation');
  const dialog = element.querySelector<HTMLDialogElement>('.hosty-navigation-dialog')!; expect(dialog.open).toBe(true);
  await act(async () => dialog.dispatchEvent(new Event('cancel'))); expect(dialog.open).toBe(false);
  expect(document.activeElement).toBe(button('Show navigation'));
  await click('Show navigation'); await act(async () => host!.openToolPicker({requestId:crypto.randomUUID()}));
  expect(dialog.open).toBe(false); expect(element.querySelector<HTMLDialogElement>('.hosty-tool-menu')!.open).toBe(true);
});
it("does not carry pins or navigation visibility to another actor", async () => {
  await render(); await click('Tools'); await click('Pin Notebook — Notes to top bar'); await click('Close tool chooser'); await click('Hide navigation');
  bootstrap = {...bootstrap,userId:'bob'}; await act(async () => host!.refresh());
  expect(button('Open Notebook — Notes')).toBeNull(); expect(button('Hide navigation')).not.toBeNull();
});
