import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppStoragePanel, StoragePage } from "../src/app/shell/storage/storage-view";
import type { StorageSnapshot } from "../src/app/shell/storage/storage-data";

const api = vi.hoisted(() => ({ read: vi.fn(), send: vi.fn(), actor: "operator" }));
vi.mock("../src/app/shell/core-transport.js", () => ({ fetchCore: api.read }));
vi.mock("../src/app/shell/shell-context", () => ({
  useShellState: () => ({ activeUser: { id: api.actor } }),
  useShellActions: () => ({ coreOrigin: "https://core.test", sendCsrfJson: api.send }),
}));

const core = "https://core.test";
const storageUrl = core + "/api/storage";
const policyList = storageUrl + "/policies";
const editUrl = storageUrl + "/apps/independent.notes/policies/parsed";
const local = { appId: "independent.notes", installationId: "current", groupId: "parsed", appLabel: "Notes", groupLabel: "Parsed files",
  triggers: ["age", "size"], policy: null, recommendedPolicy: null, revision: "0", lastRun: null };
const saved = { ...local, revision: "revision-1", policy: { intervalMinutes: 1440, maxFiles: 128, maxBytes: 67108864, minAgeHours: 24 } };
const measuredAt = "2026-11-30T12:00:00Z";
const cached: StorageSnapshot = { id: "cached-measurement", startedAt: measuredAt, measuredAt, durationMs: 40,
  allocatedBytes: 1024, logicalBytes: 1024, partial: false, disk: null, categories: [], resources: [], issues: [],
  issueCount: 0, excludedSymlinkCount: 0, excludedMountCount: 0 };
const listing = (policies: unknown[], canManage = true) => Response.json({ version: 1, policies, canManage });
const policyPreview = () => Response.json({ state: "eligible", eligibleFiles: 3, eligibleBytes: 384, measuredAt,
  protectedFiles: 1, busyFiles: 2, wantedFiles: 4, reason: null });
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.actor = "operator";
  api.read.mockReset().mockImplementation(async url => url === policyList ? listing([local]) :
    Response.json({ snapshot: cached, isScanning: false, lastError: null, supportsStoragePolicies: true }));
  api.send.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (node = <AppStoragePanel appId={local.appId} installationId={local.installationId} />) => act(async () => root.render(node));
const panel = () => [...container.querySelectorAll("summary")].find(item => item.textContent === "Automatic cleanup policies")!.parentElement as HTMLDetailsElement;
const button = (label: string) => [...panel().querySelectorAll("button")].find(item => item.textContent?.trim() === label);
const field = (label: string) => [...panel().querySelectorAll("label")].find(item => item.textContent?.trim() === label)!.querySelector<HTMLInputElement>("input")!;
const click = (item: HTMLElement | undefined) => act(async () => item!.click());
const toggle = (open: boolean) => act(async () => {
  panel().open = open;
  panel().dispatchEvent(new Event("toggle"));
});
const setNumber = (target: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(target, value);
  target.dispatchEvent(new Event("input", { bubbles: true }));
});

it("uses the cached measurement on entry and loads policies only on expansion", async () => {
  await render(<StoragePage />);
  expect(container.querySelector("time")?.dateTime).toBe(measuredAt);
  expect(api.read.mock.calls.map(([url]) => url)).toEqual([storageUrl]);
  expect(api.send).not.toHaveBeenCalled();
  await toggle(true);
  expect(api.read.mock.calls.map(([url]) => url)).toEqual([storageUrl, policyList]);
  expect(panel().textContent).toContain("Notes · Parsed files");
});

it("filters to the installed app and keeps a current operator without the management grant read-only", async () => {
  api.read.mockImplementation(async url => url === policyList ? listing([
    { ...saved, installationId: "replaced", groupLabel: "Old group" },
    { ...saved, appId: "other.app", groupLabel: "Other app" },
    saved,
  ], false) : Response.json({ snapshot: cached, isScanning: false, supportsStoragePolicies: true }));
  api.send.mockImplementation(async () => policyPreview());
  await render();
  await toggle(true);
  expect(panel().textContent).toContain("Notes · Parsed files");
  expect(panel().textContent).not.toContain("Old group");
  expect(panel().textContent).not.toContain("Other app");
  expect(field("Minimum age (hours)").matches(":disabled")).toBe(true);
  expect(button("Save policy")).toBeUndefined();
  expect(button("Disable policy")).toBeUndefined();
  await click(button("Preview policy"));
  expect(api.send.mock.calls.map(([url, body, method]) => [url, body, method])).toEqual([
    [editUrl + "/preview", { installationId: "current", revision: "revision-1", policy: saved.policy }, "POST"],
  ]);
  const preview = panel().querySelector("[role=status]");
  expect(preview?.textContent).toContain("3 eligible files · 384 B");
  expect(preview?.textContent).toContain("1 protected · 2 busy · 4 wanted");
  expect(preview?.querySelector("time")?.dateTime).toBe(measuredAt);
});

it("requires a preview for the exact draft and consumes the authoritative PUT row for save and disable", async () => {
  api.send.mockImplementation(async (url: string, body: { policy: unknown }) => url.endsWith("/preview") ? policyPreview()
    : Response.json(body.policy ? saved : { ...saved, revision: "revision-2", policy: null }));
  await render();
  await toggle(true);
  const age = field("Minimum age (hours)");
  expect(button("Save policy")?.disabled).toBe(true);
  await setNumber(age, "48");
  await click(button("Preview policy"));
  expect(button("Save policy")?.disabled).toBe(false);
  await setNumber(age, "24");
  expect(button("Save policy")?.disabled).toBe(true);
  await click(button("Preview policy"));
  await click(button("Save policy"));
  expect(api.send.mock.calls[2].slice(0, 3)).toEqual([editUrl, {
    installationId: "current", revision: "0", policy: saved.policy,
  }, "PUT"]);
  expect(panel().textContent).toContain("Automatic cleanup enabled");
  expect(button("Save policy")?.disabled).toBe(true);
  expect(api.read.mock.calls.filter(([url]) => url === policyList)).toHaveLength(1);
  await click(button("Disable policy"));
  expect(api.send.mock.calls[3].slice(0, 3)).toEqual([editUrl, {
    installationId: "current", revision: "revision-1", policy: null,
  }, "PUT"]);
  expect(panel().textContent).toContain("Automatic cleanup off");
  expect(button("Disable policy")).toBeUndefined();
  expect(api.read.mock.calls.filter(([url]) => url === policyList)).toHaveLength(1);
});

it("reloads a stale revision, preserves the unsaved draft and requires a new preview", async () => {
  let reads = 0;
  api.read.mockImplementation(async url => url === policyList ? listing([++reads === 1 ? local : saved])
    : Response.json({ snapshot: cached, isScanning: false, supportsStoragePolicies: true }));
  api.send.mockImplementation(async (url: string, body: { revision: string }) => {
    if (url.endsWith("/preview")) return policyPreview();
    return body.revision === "0" ? Response.json({ error: { code: "storage_policy_revision_changed", message: "Core policy revision changed." } }, { status: 409 })
      : Response.json({ ...saved, revision: "revision-2", policy: { ...saved.policy, minAgeHours: 48 } });
  });
  await render();
  await toggle(true);
  await setNumber(field("Minimum age (hours)"), "48");
  await click(button("Preview policy"));
  await click(button("Save policy"));
  expect(reads).toBe(2);
  expect(field("Minimum age (hours)").value).toBe("48");
  expect(button("Save policy")?.disabled).toBe(true);
  expect(panel().textContent).toContain("Preview your draft again");
  await click(button("Preview policy"));
  expect(api.send.mock.calls[2][1]).toMatchObject({ installationId: "current", revision: "revision-1", policy: { minAgeHours: 48 } });
  await click(button("Save policy"));
  expect(api.send.mock.calls[3][1]).toMatchObject({ revision: "revision-1", policy: { minAgeHours: 48 } });
  expect(button("Save policy")?.disabled).toBe(true);
});

it("shows unknown eligibility while allowing the reviewed settings to be saved for a stopped owner", async () => {
  api.send.mockImplementation(async () => Response.json({ state: "blocked", reason: "storage_owner_unavailable", eligibleFiles: null, eligibleBytes: null }));
  await render();
  await toggle(true);
  await setNumber(field("Minimum age (hours)"), "24");
  await click(button("Preview policy"));
  expect(panel().querySelector("[role=status]")?.textContent).toContain("blocked · storage owner unavailable");
  expect(panel().querySelector("[role=status]")?.textContent).not.toContain("0 eligible files");
  expect(button("Save policy")?.disabled).toBe(false);
});

it("keeps an older Core measurement usable without attempting policy discovery", async () => {
  api.read.mockImplementation(async () => Response.json({ snapshot: cached, isScanning: false, lastError: null }));
  await render(<StoragePage />);
  expect(container.querySelector("time")?.dateTime).toBe(measuredAt);
  expect(container.textContent).not.toContain("Automatic cleanup policies");
  expect(api.read.mock.calls.map(([url]) => url)).toEqual([storageUrl]);
});

it("drops the previous operator’s grant and draft before loading policies for another user", async () => {
  api.read.mockImplementation(async url => url === policyList ? listing([saved], api.actor === "operator")
    : Response.json({ snapshot: cached, isScanning: false, supportsStoragePolicies: true }));
  await render();
  await toggle(true);
  await setNumber(field("Minimum age (hours)"), "48");
  expect(button("Save policy")).toBeDefined();

  api.actor = "new-operator";
  await render();
  expect(panel().open).toBe(false);
  expect(panel().textContent).not.toContain("Parsed files");
  expect(api.read.mock.calls.filter(([url]) => url === policyList)).toHaveLength(1);
  await toggle(true);
  expect(field("Minimum age (hours)").value).toBe("24");
  expect(field("Minimum age (hours)").matches(":disabled")).toBe(true);
  expect(button("Save policy")).toBeUndefined();
  expect(api.read.mock.calls.filter(([url]) => url === policyList)).toHaveLength(2);
});
