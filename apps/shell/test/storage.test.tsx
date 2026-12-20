import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppStoragePanel, StorageBreakdown, StoragePage } from "../src/app/shell/storage/storage-view";
import { appStorage, formatStorageBytes } from "../src/app/shell/storage/storage-data";
import { findAppPageLink } from "../src/app/shell/app-helpers";
import { CoreRequestError } from "../src/app/shell/core-api";
import type { CoreApp } from "../src/app/shell/types";
import type { StorageResource, StorageSnapshot, StorageState } from "../src/app/shell/storage/storage-data";

const api = vi.hoisted(() => ({
  read: vi.fn(), send: vi.fn(), origin: "https://core.test",
  apps: [] as CoreApp[], canManageApps: false,
}));
const notifications = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }));
vi.mock("@/components/reui/operation-toast", () => ({ toast: notifications }));
vi.mock("../src/app/shell/core-transport.js", () => ({ fetchCore: api.read }));
vi.mock("../src/app/shell/shell-context", () => ({
  useShellState: () => ({ activeUser: { id: "operator" }, state: { apps: api.apps }, canManageApps: api.canManageApps }),
  useShellActions: () => ({ coreOrigin: api.origin, sendCsrfJson: api.send }),
}));

function resource(id: string, category: string, bytes: number, extra: Partial<StorageResource> = {}): StorageResource {
  return { id, category, kind: "other", label: id, relativePath: `${category}/${id}`, allocatedBytes: bytes, logicalBytes: bytes,
    partial: false, appId: null, relatedAppIds: [], workspaceId: null, worktreeId: null, parts: [], ...extra };
}
function snapshot(extra: Partial<StorageSnapshot> = {}): StorageSnapshot {
  return { id: "snapshot-one", startedAt: "2026-11-06T12:00:00Z", measuredAt: "2026-11-06T12:00:01Z", durationMs: 1000,
    allocatedBytes: 1000, logicalBytes: 900, partial: false, disk: { totalBytes: 10000, availableBytes: 5000 },
    categories: [{ id: "apps", allocatedBytes: 600, logicalBytes: 500, partial: false }, { id: "sources", allocatedBytes: 400, logicalBytes: 400, partial: false }],
    resources: [resource("application", "apps", 600, { appId: "third.party", parts: [{ id: "data", allocatedBytes: 599, logicalBytes: 499 }, { id: "cache", allocatedBytes: 1, logicalBytes: 1 }] }),
      resource("shared-repository", "sources", 400, { relatedAppIds: ["third.party", "other.party"] })],
    issues: [], issueCount: 0, excludedMountCount: 0, excludedSymlinkCount: 0, ...extra };
}
function status(value: StorageSnapshot | null = snapshot(), isScanning = false): StorageState { return { snapshot: value, isScanning, lastError: null }; }

it("reads only measurements from the same installation when Core scopes a snapshot", () => {
  const data = snapshot({ installationScoped: true });
  data.resources[0].installationId = "installation-one";
  expect(appStorage(data, "third.party", "installation-one").allocatedBytes).toBe(600);
  expect(appStorage(data, "third.party", "installation-two")).toEqual({ own: [], related: [], allocatedBytes: null });
});

it("shows declared groups and recovery costs on app storage", async () => {
  const data = snapshot();
  data.resources[0].parts = [{
    id: "group:models", allocatedBytes: 600, logicalBytes: 500,
    group: { id: "models", label: "Speech models", kind: "recoverable", description: "Model weights.",
      paths: ["cache/models"], recovery: "Downloads on startup." },
  }, {
    id: "group:previews", allocatedBytes: 0, logicalBytes: 0,
    group: { id: "previews", label: "Model previews", kind: "cache", description: "Derived previews.",
      paths: [], withinGroup: "models" },
  }];
  api.read.mockImplementation(async () => Response.json(status(data)));
  await render(<AppStoragePanel appId="third.party" />);
  expect(container.textContent).toContain("Speech models");
  expect(container.textContent).toContain("Excluded from backups");
  expect(container.textContent).toContain("Downloads on startup.");
  expect(container.textContent).toContain("Counted in Speech models");
  expect(container.querySelector('[aria-label="Application contents"]')?.textContent).not.toContain("Model previews");
});

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sessionStorage.clear();
  notifications.success.mockClear();
  notifications.warning.mockClear();
  api.origin = "https://core.test";
  api.apps = [];
  api.canManageApps = false;
  api.read.mockReset().mockImplementation(async () => Response.json(status()));
  api.send.mockReset().mockImplementation(async () => Response.json(status(null, true), { status: 202 }));
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const render = (node = <StoragePage dataRoot="/isolated/hosty" />) => act(async () => { root.render(node); });
const button = (text: string, scope: ParentNode = container) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.includes(text))!;
const click = async (item: HTMLElement) => act(async () => { item.click(); });

it("opens workspace review in a visible independent manager with a reviewed grant and an encoded workspace ID", async () => {
  const workspaceId = "workspace/é?test=a&x=#details";
  const manager: CoreApp = {
    id: "example.independent-manager", displayName: "Worktree Review", version: "1.0.0",
    kind: "app", system: false, source: "", operationStatus: "", runtimeState: "running", capabilities: [],
    grantedCorePermissions: ["apps.workspaces.read"],
    navigation: [{
      label: "Review", path: "/inspect?view=worktrees#changes", workspaceReview: true,
      embeddedUrl: "https://manager.example/inspect?view=worktrees#changes",
    }],
  };
  api.apps = [
    manager,
    { ...manager, id: "not.granted", displayName: "Without grant", grantedCorePermissions: [] },
    { ...manager, id: "unavailable.manager", displayName: "Stopped", runtimeState: "stopped" },
    { ...manager, id: "older.manager", displayName: "Older", navigation: [{ path: "/workspaces", label: "Legacy" }] },
  ];
  const value = snapshot({
    categories: [{ id: "sources", allocatedBytes: 400, logicalBytes: 400, partial: false }],
    resources: [resource("Arbitrary worktree", "sources", 400, { workspaceId })],
  });
  api.read.mockImplementation(async () => Response.json(status(value)));
  await render();
  await click(button("Arbitrary worktree"));

  const links = [...container.querySelectorAll<HTMLAnchorElement>('a[href^="/workspace?"]')];
  expect(links.map(link => link.textContent)).toEqual(["Open workspace in Worktree Review"]);
  const href = new URL(links[0].href);
  expect(href.searchParams.get("app")).toBe(manager.id);
  const page = findAppPageLink(manager, href.searchParams.get("path")!);
  const destination = new URL(page!.redirectUri);
  expect(destination.pathname).toBe("/inspect");
  expect(destination.searchParams.get("view")).toBe("worktrees");
  expect(destination.searchParams.get("workspace")).toBe(workspaceId);
  expect(destination.hash).toBe("#changes");

  // An unassigned app is omitted from the inventory Core returns for the active user.
  api.apps = api.apps.filter(app => app.id !== manager.id);
  await render();
  expect(container.querySelector('a[href^="/workspace?"]')).toBeNull();
  expect(container.textContent).toContain(workspaceId);
});

it("routes a test environment to the owning Dashboard section for host administrators", async () => {
  const value = snapshot({
    categories: [{ id: "environments", allocatedBytes: 400, logicalBytes: 400, partial: false }],
    resources: [resource("Playback QA", "environments", 400)],
  });
  api.read.mockImplementation(async () => Response.json(status(value)));
  api.canManageApps = true;
  await render();
  await click(button("Playback QA"));

  const link = [...container.querySelectorAll("a")].find(item => item.textContent === "Manage test environments");
  expect(link?.getAttribute("href")).toBe("/dashboard#test-environments");
  api.canManageApps = false;
  await render();
  expect(container.querySelector('a[href="/dashboard#test-environments"]')).toBeNull();
  expect(container.textContent).toContain("Use Finish in the owning development workspace");
});

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const checkbox = (name: string) => dialog().querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
function reviewGroup(label: string) {
  return [...dialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"][aria-labelledby]')].find(input =>
    document.getElementById(input.getAttribute("aria-labelledby")!)?.textContent === label)!;
}
const confirm = () => button("Delete selected items", dialog());
const openCleanup = () => click(button("Clean up…"));

const cache = { ownerId: "third.party", installationId: "instance", ownerLabel: "Notes", groupId: "compiled", label: "Compiled files",
  kind: "cache", state: "eligible", eligibleBytes: 1024, eligibleFiles: 2, planDigest: "cache-review" };
const models = { ...cache, groupId: "models", label: "Models", kind: "recoverable", eligibleBytes: 120, planDigest: "models-review", recovery: "Downloads on startup." };
const native = { ...cache, groupId: "context", label: "Native context", eligibleBytes: 12, kind: "optional", planDigest: "context-review", recovery: "The next turn needs a fresh context." };
const backup = { ...cache, source: "backup", kind: "backup", groupId: "backups", label: "Backup archives", eligibleBytes: 4096, eligibleFiles: 3, planDigest: "backup-review",
  recovery: "Review can include manual backups, the last recovery copy and backups used by Return. Deletion is permanent." };

const retained = { ownerId: "old.notes", ownerLabel: "old.notes", installationId: null, groupId: "app-folder", source: "app-folder",
  kind: "app-folder", label: "App folder", state: "eligible", planDigest: "folder-review", eligibleBytes: 120, eligibleFiles: 3,
  recovery: "The Git checkout is incomplete.", parts: [{ label: "Cache", bytes: 10 }, { label: "Local source", bytes: 110 }] };
const selectCleanupTab = (name: string) => act(async () => {
  button(name, dialog()).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
});

it("separates host folder choices from storage groups and applies only confirmed app folders", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsUninstalledCleanup: true,
    supportsOptionalCleanup: true, supportsBackupCleanup: true }));
  const smaller = { ...retained, ownerId: "smaller.app", eligibleBytes: 8, parts: [], planDigest: "small-review" };
  const blocked = { ...retained, ownerId: "busy.app", eligibleBytes: null, state: "blocked", reason: "operation_in_progress", planDigest: null };
  let finish!: (response: Response) => void;
  api.send.mockResolvedValueOnce(Response.json({ groups: [cache, backup, retained] }))
    .mockResolvedValueOnce(Response.json({ groups: [smaller, blocked, cache, backup, retained] }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  await render(); await openCleanup();
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(checkbox(retained.ownerId)).toBeNull();
  await click(checkbox("Select all for Notes"));
  await selectCleanupTab("Uninstalled apps");
  expect(api.send.mock.calls[1][1]).toEqual({ mode: "uninstalled" });
  expect([...dialog().querySelectorAll('input[type="checkbox"]')].map(item => item.getAttribute("aria-label")))
    .toEqual([retained.ownerId, smaller.ownerId, blocked.ownerId]);
  expect(checkbox(blocked.ownerId).disabled).toBe(true);
  expect(dialog().textContent).toContain("operation in progress");
  expect(checkbox(retained.ownerId).checked).toBe(false);
  expect(button("Review folders", dialog()).disabled).toBe(true);
  await click(dialog().querySelector<HTMLButtonElement>(`[aria-label="Show contents of ${retained.ownerId}"]`)!);
  expect(dialog().querySelector("dl")?.textContent).toContain("110 B");
  expect(dialog().textContent).toContain(retained.recovery);
  await click(checkbox(retained.ownerId));
  await selectCleanupTab("Storage groups");
  expect(checkbox("Select all for Notes").checked).toBe(true);
  expect(dialog().querySelector('[aria-label="Cleanup summary"]')?.textContent).toContain(formatStorageBytes(5120));
  await selectCleanupTab("Uninstalled apps");
  expect(checkbox(retained.ownerId).checked).toBe(true);
  expect(dialog().querySelector('[aria-label="Cleanup summary"]')?.textContent).toContain("120 B");
  await click(button("Review folders", dialog()));
  expect(dialog().querySelector("h2")?.textContent).toBe("Delete 1 app folder?");
  expect(dialog().textContent).toContain("apps/old.notes/");
  expect(dialog().textContent).not.toContain(smaller.ownerId);
  expect(dialog().textContent).toContain(retained.recovery);
  expect(dialog().textContent).toContain("Unpublished changes");
  expect(dialog().querySelector('[role="tab"]')).toBeNull();
  await click(button("Back", dialog()));
  expect(checkbox(retained.ownerId).checked).toBe(true);
  await click(button("Review folders", dialog()));
  expect(api.send).toHaveBeenCalledTimes(2);
  await click(button("Delete folders", dialog()));
  expect(api.send.mock.calls[2][1]).toEqual({ mode: "uninstalled", requestId: expect.any(String), groups: [
    { ownerId: retained.ownerId, installationId: null, groupId: "app-folder", source: "app-folder", planDigest: retained.planDigest },
  ] });
  expect(dialog().textContent).toContain("Checking and deleting app folders");
  expect(button("Resume cleanup", dialog()).disabled).toBe(true);
  await act(async () => finish(Response.json({ results: [{ ...retained, state: "completed", removedBytes: 120 }] })));
  expect(dialog()).toBeNull();
  expect(sessionStorage.length).toBe(0);
  expect(notifications.success).toHaveBeenCalledExactlyOnceWith("Cleanup complete", { description: "1 folder cleaned · 120 B removed" });
});

it("keeps app folders out of previews on older Core and in application scope", async () => {
  api.read.mockResolvedValueOnce(Response.json({ ...status(), cleanupVersion: 1 }))
    .mockResolvedValueOnce(Response.json({ ...status(), cleanupVersion: 1, supportsUninstalledCleanup: true }));
  api.send.mockImplementation(async () => Response.json({ groups: [retained] }));
  for (const view of [<StoragePage key="host" dataRoot="/isolated/hosty" />, <AppStoragePanel key="app" appId="third.party" installationId="instance" />]) {
    await render(view); await openCleanup();
    expect(dialog().querySelector('[role="tab"]')).toBeNull();
    expect(dialog().querySelector('input[type="checkbox"]')).toBeNull();
    expect(confirm().disabled).toBe(true);
    await click(button("Cancel", dialog()));
  }
});

it("aborts stale folder scans and retries a refused preview without mixing scopes", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsUninstalledCleanup: true }));
  let finish!: (response: Response) => void;
  api.send.mockResolvedValueOnce(Response.json({ groups: [] }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json({ message: "Folder inventory unavailable." }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ groups: [], partial: true }));
  await render(); await openCleanup();
  await selectCleanupTab("Uninstalled apps");
  expect(dialog().textContent).toContain("Checking app folders…");
  expect(button("Review folders", dialog()).disabled).toBe(true);
  await selectCleanupTab("Storage groups");
  expect(api.send.mock.calls[1][3].aborted).toBe(true);
  await act(async () => finish(Response.json({ groups: [retained] })));
  expect(dialog().textContent).toContain("Nothing to clean up");
  await selectCleanupTab("Uninstalled apps");
  expect(dialog().textContent).toContain("Folder inventory unavailable.");
  await click(button("Retry review", dialog()));
  expect(api.send.mock.calls[3][1]).toEqual({ mode: "uninstalled" });
  expect(dialog().textContent).toContain("No app folders were found in this partial review.");
  expect(button("Review folders", dialog()).disabled).toBe(true);
});

it("resumes confirmed folder cleanup with the original id after a lost response and reports a skipped folder", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsUninstalledCleanup: true }));
  api.send.mockResolvedValueOnce(Response.json({ groups: [] }))
    .mockResolvedValueOnce(Response.json({ groups: [retained] }))
    .mockRejectedValueOnce(new Error("Connection closed"))
    .mockResolvedValueOnce(Response.json({ results: [{ ...retained, state: "skipped", reason: "storage_folder_changed" }] }));
  await render(); await openCleanup();
  await selectCleanupTab("Uninstalled apps");
  await click(checkbox(retained.ownerId));
  await click(button("Review folders", dialog()));
  await click(button("Delete folders", dialog()));
  await render(<div />); await render(); await openCleanup();
  expect(dialog().textContent).toContain("Confirmed folders (1)");
  expect(dialog().textContent).toContain("apps/old.notes/");
  await click(button("Resume cleanup", dialog()));
  expect(api.send.mock.calls[3][1]).toEqual(api.send.mock.calls[2][1]);
  expect(sessionStorage.length).toBe(0);
  expect(notifications.warning.mock.calls[0][1].description).toBe("1 folder skipped");
  await act(async () => notifications.warning.mock.calls[0][1].action.onClick());
  expect(dialog().textContent).toContain("apps/old.notes/");
  expect(dialog().textContent).toContain("This folder changed or is no longer eligible.");
});

it("shows a flat installation-scoped review with cache selected and uses recoverable mode on older Core", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1 }));
  api.send.mockResolvedValueOnce(Response.json({ groups: [cache, models] }))
    .mockResolvedValueOnce(Response.json({ results: [{ ...models, state: "completed", removedBytes: 120 }] }));
  await render(<AppStoragePanel appId="third.party" installationId="instance" />);
  expect(api.send).not.toHaveBeenCalled();
  await openCleanup();
  expect(checkbox("Include nonessential data")).toBeNull();
  expect(checkbox("Delete all backups")).toBeNull();
  expect(checkbox("Select all for Notes")).toBeNull();
  expect(reviewGroup(cache.label).checked).toBe(true);
  expect(reviewGroup(models.label).checked).toBe(false);
  expect(api.send.mock.calls[0][1]).toEqual({ appId: "third.party", installationId: "instance", mode: "recoverable" });
  await click(reviewGroup(cache.label));
  expect(confirm().disabled).toBe(true);
  await click(reviewGroup(models.label));
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(reviewGroup(cache.label).checked).toBe(false);
  expect(reviewGroup(models.label).checked).toBe(true);
  expect(dialog().textContent).toContain(models.recovery);
  expect(dialog().textContent).toContain("Nonessential data");
  await click(confirm());
  expect(api.send.mock.calls[1][1]).toMatchObject({ appId: "third.party", installationId: "instance", mode: "recoverable",
    groups: [{ ownerId: models.ownerId, installationId: "instance", groupId: "models", planDigest: models.planDigest }],
  });
  expect(dialog()).toBeNull();
  expect(notifications.success).toHaveBeenCalledExactlyOnceWith("Cleanup complete", expect.objectContaining({ description: "1 group cleaned · 120 B removed" }));
  expect(notifications.warning).not.toHaveBeenCalled();
  expect(container.querySelector('[aria-label="Cleanup results"]')).toBeNull();
});

it("requires opt-in to app-scoped optional data and backups, and resets selection after cancel", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsOptionalCleanup: true, supportsBackupCleanup: true }));
  api.send.mockResolvedValueOnce(Response.json({ groups: [cache, native, backup] }))
    .mockResolvedValueOnce(Response.json({ groups: [cache, native, backup] }))
    .mockResolvedValueOnce(Response.json({ results: [{ ...cache, state: "completed", removedBytes: 120 }] }));
  await render(<AppStoragePanel appId="third.party" installationId="instance" />);
  await openCleanup();
  expect(api.send.mock.calls[0][1]).toEqual({ appId: "third.party", installationId: "instance", mode: "optional", includeBackups: true });
  expect(reviewGroup(cache.label).checked).toBe(true);
  expect(reviewGroup(native.label).checked).toBe(false);
  expect(reviewGroup(backup.label).checked).toBe(false);
  expect(dialog().textContent).not.toContain(backup.recovery);
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  await click(reviewGroup(native.label));
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("permanently deleted");
  expect(dialog().textContent).toContain(native.recovery);
  await click(reviewGroup(native.label));
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  await click(reviewGroup(backup.label));
  expect(reviewGroup(native.label).checked).toBe(false);
  expect(dialog().textContent).toContain(backup.recovery);
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("restore points");
  expect(api.send).toHaveBeenCalledTimes(1);
  await click(button("Cancel", dialog()));
  expect(dialog()).toBeNull();
  expect(sessionStorage.length).toBe(0);
  await openCleanup();
  expect(api.send).toHaveBeenCalledTimes(2);
  expect(api.send.mock.calls.every(([url]) => url.endsWith("/preview"))).toBe(true);
  expect(reviewGroup(cache.label).checked).toBe(true);
  expect(reviewGroup(native.label).checked).toBe(false);
  expect(reviewGroup(backup.label).checked).toBe(false);
  await click(confirm());
  expect(api.send.mock.calls[2][1]).toMatchObject({
    ...api.send.mock.calls[1][1],
    groups: [{ ownerId: cache.ownerId, installationId: cache.installationId, groupId: cache.groupId, planDigest: cache.planDigest }],
  });
});

it("selects owner rows independently and keeps backup identity distinct from an app group with the same ID", async () => {
  const sameId = { ...cache, groupId: backup.groupId, label: "Derived files", planDigest: "app-review" };
  const coreCache = { ...cache, ownerId: "hosty:core", ownerLabel: "Hosty Core", installationId: null,
    groupId: "updater", label: "Updater files", planDigest: "core-review" };
  const orphan = { ...backup, ownerId: "removed.app", ownerLabel: "Removed app", installationId: null, eligibleFiles: 1, eligibleBytes: 0, planDigest: "orphan-review" };
  const protectedGroup = { ...backup, ownerId: "other.app", ownerLabel: "Other app", state: "protected", reason: "unknown-owner", planDigest: null };
  const blocked = { ...cache, groupId: "blocked", label: "Blocked cache", state: "blocked", planDigest: null };
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsOptionalCleanup: true, supportsBackupCleanup: true }));
  api.send.mockResolvedValueOnce(Response.json({ partial: true, groups: [sameId, backup, orphan, protectedGroup, blocked, coreCache] }))
    .mockResolvedValueOnce(Response.json({ results: [
      { ...sameId, state: "completed", removedBytes: 512 },
      { ...backup, state: "completed", removedBytes: 4096, removedFiles: 3 },
      { ...orphan, state: "completed", removedBytes: 0, removedFiles: 1 },
    ] }));
  await render(); await openCleanup();
  expect(api.send.mock.calls[0][1]).toEqual({ mode: "optional", includeBackups: true });
  expect(dialog().textContent).not.toContain(protectedGroup.ownerLabel);
  expect(dialog().textContent).toContain("partial");
  const notesExpand = button("Notes", dialog());
  const notesSelect = checkbox("Select all for Notes");
  const orphanSelect = checkbox("Select all for Removed app");
  const coreSelect = checkbox("Select all for Hosty Core");
  expect(notesExpand.getAttribute("aria-expanded")).toBe("false");
  expect(notesSelect.indeterminate || notesSelect.getAttribute("aria-checked") === "mixed").toBe(true);
  expect(orphanSelect.checked).toBe(false);
  expect(coreSelect.checked).toBe(true);

  await click(notesSelect);
  expect(notesSelect.checked).toBe(true);
  expect(notesExpand.getAttribute("aria-expanded")).toBe("false");
  expect(orphanSelect.checked).toBe(false);
  await click(notesExpand);
  expect(notesExpand.getAttribute("aria-expanded")).toBe("true");
  expect(reviewGroup(sameId.label).checked).toBe(true);
  expect(reviewGroup(backup.label).checked).toBe(true);
  expect(dialog().textContent).toContain("3 archives");
  expect(dialog().textContent).not.toContain(blocked.label);
  await click(reviewGroup(backup.label));
  expect(notesSelect.indeterminate || notesSelect.getAttribute("aria-checked") === "mixed").toBe(true);
  expect(reviewGroup(sameId.label).checked).toBe(true);
  await click(notesSelect);
  await click(coreSelect);
  await click(orphanSelect);

  expect(coreSelect.checked).toBe(false);
  expect(orphanSelect.checked).toBe(true);
  expect(dialog().querySelector('[aria-label="Cleanup summary"]')?.textContent).toContain("5 KiB");
  expect(api.send).toHaveBeenCalledTimes(1);
  await click(confirm());
  expect(api.send.mock.calls[1][1]).toMatchObject({ mode: "optional", includeBackups: true });
  expect(api.send.mock.calls[1][1].groups).toHaveLength(3);
  expect(api.send.mock.calls[1][1].groups).toEqual(expect.arrayContaining([
    { ownerId: sameId.ownerId, installationId: "instance", groupId: "backups", planDigest: "app-review" },
    { ownerId: backup.ownerId, installationId: "instance", groupId: "backups", source: "backup", planDigest: "backup-review" },
    { ownerId: orphan.ownerId, installationId: null, groupId: "backups", source: "backup", planDigest: "orphan-review" },
  ]));
  expect(notifications.success).toHaveBeenCalledExactlyOnceWith("Cleanup complete",
    expect.objectContaining({ description: `3 groups cleaned · ${formatStorageBytes(4608)} removed` }));
  expect(container.querySelector('[aria-label="Cleanup results"]')).toBeNull();
});

it("shows selected recovery details in the owner row with its groups collapsed or expanded", async () => {
  const riskGroups = [models, native, backup];
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsOptionalCleanup: true, supportsBackupCleanup: true }));
  api.send.mockResolvedValueOnce(Response.json({ groups: [cache, ...riskGroups] }));
  await render(); await openCleanup();
  const expand = button("Notes", dialog());
  const owner = expand.closest("li")!;
  expect(expand.getAttribute("aria-expanded")).toBe("false");
  for (const group of riskGroups) expect(owner.textContent).not.toContain(group.recovery);

  await click(checkbox("Select all for Notes"));
  expect(expand.getAttribute("aria-expanded")).toBe("false");
  for (const group of riskGroups) {
    expect(reviewGroup(group.label)).toBeUndefined();
    expect(owner.textContent).toContain(group.recovery);
  }
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("restore points");

  await click(expand);
  for (const group of riskGroups) {
    expect(reviewGroup(group.label).checked).toBe(true);
    expect(owner.textContent!.split(group.recovery)).toHaveLength(2);
  }

  await click(reviewGroup(backup.label));
  await click(expand);
  expect(expand.getAttribute("aria-expanded")).toBe("false");
  expect(owner.textContent).not.toContain(backup.recovery);
  expect(owner.textContent).toContain(models.recovery);
  expect(owner.textContent).toContain(native.recovery);
});

it("keeps app cleanup available when Core refuses backup scope", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsOptionalCleanup: true, supportsBackupCleanup: true }));
  api.send.mockRejectedValueOnce(new CoreRequestError("Core returned 403.", null, 403, { error: {
    code: "storage_backup_authority_required", message: "Backup cleanup requires a Host administrator session or approved app.", retryable: false,
  } }))
    .mockResolvedValueOnce(Response.json({ groups: [cache] }))
    .mockResolvedValueOnce(Response.json({ results: [{ ...cache, state: "completed", removedBytes: 120 }] }));
  await render(); await openCleanup();
  expect(api.send.mock.calls[0][1]).toEqual({ mode: "optional", includeBackups: true });
  expect(api.send.mock.calls[1][1]).toEqual({ mode: "optional" });
  expect(dialog().textContent).toContain("Backup cleanup is unavailable for this session.");
  expect(confirm().disabled).toBe(false);
  await click(confirm());
  expect(api.send.mock.calls[2][1]).toMatchObject({ mode: "optional", groups: [
    { ownerId: cache.ownerId, installationId: cache.installationId, groupId: cache.groupId, planDigest: cache.planDigest },
  ] });
  expect(api.send.mock.calls[2][1]).not.toHaveProperty("includeBackups");
  expect(notifications.success).toHaveBeenCalledTimes(1);
});

it("surfaces broader cleanup permission refusals without retrying without backups", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsBackupCleanup: true }));
  api.send.mockRejectedValueOnce(new CoreRequestError("Core returned 403.", null, 403, { error: {
    code: "permission_denied", message: "Cleanup is unavailable.", retryable: false,
  } }));
  await render(); await openCleanup();
  expect(dialog().textContent).toContain("Cleanup is unavailable.");
  expect(api.send).toHaveBeenCalledTimes(1);
});

it.each([false, true])("shows the empty cleanup review when partial is %s", async partial => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1 }));
  api.send.mockImplementation(async () => Response.json({ partial, groups: [
    { ...cache, state: "protected", eligibleBytes: 0, eligibleFiles: 0, planDigest: null },
  ] }));
  await render(); await openCleanup();
  expect(dialog().textContent).toContain(partial ? "No removable groups were found in this partial review." : "Nothing to clean up right now.");
  expect(dialog().textContent).not.toContain(cache.label);
  expect(confirm().disabled).toBe(true);
});

it("ignores stale previews after closing and reopening a review", async () => {
  let finish!: (response: Response) => void, finishClosed!: (response: Response) => void;
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsBackupCleanup: true }));
  api.send.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json({ groups: [backup] }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finishClosed = resolve; }));
  await render(); await openCleanup();
  expect(confirm().disabled).toBe(true);
  await click(button("Cancel", dialog()));
  expect((api.send.mock.calls[0][3] as AbortSignal).aborted).toBe(true);
  await openCleanup();
  await act(async () => finish(Response.json({ groups: [models] })));
  await click(button("Notes", dialog()));
  expect(reviewGroup(backup.label).checked).toBe(false);
  expect(reviewGroup(models.label)).toBeUndefined();
  await click(button("Cancel", dialog()));
  await openCleanup();
  await click(button("Cancel", dialog()));
  expect((api.send.mock.calls[2][3] as AbortSignal).aborted).toBe(true);
  await act(async () => finishClosed(Response.json({ groups: [cache] })));
  expect(dialog()).toBeNull();
  expect(api.send.mock.calls.every(([url]) => url.endsWith("/preview"))).toBe(true);
});

it("resumes the exact confirmed batch after reloading, including backup selection and an uncertain retry", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsBackupCleanup: true }));
  api.send.mockResolvedValueOnce(Response.json({ groups: [backup] }))
    .mockRejectedValueOnce(new Error("Connection closed"))
    .mockRejectedValueOnce(new CoreRequestError("Core returned 409.", null, 409, { error: {
      code: "storage_cleanup_busy", message: "Receipt busy", retryable: true,
    } }))
    .mockResolvedValueOnce(Response.json({ results: [{ ...backup, state: "completed", removedBytes: 4096 }] }));
  await render(); await openCleanup();
  await click(checkbox("Select all for Notes"));
  await click(confirm());
  const original = api.send.mock.calls[1][1];
  expect(sessionStorage.length).toBe(1);
  await render(<div />); await render();
  expect(container.textContent).toContain("A confirmed cleanup is waiting to finish");
  await openCleanup();
  expect(checkbox("Select all for Notes")).toBeNull();
  await click(button("Resume cleanup", dialog()));
  expect(dialog().textContent).toContain("Receipt busy");
  expect(sessionStorage.length).toBe(1);
  expect(notifications.success).not.toHaveBeenCalled();
  expect(notifications.warning).not.toHaveBeenCalled();
  await click(button("Resume cleanup", dialog()));
  expect(notifications.success).toHaveBeenCalledExactlyOnceWith("Cleanup complete", expect.objectContaining({ description: "1 group cleaned · 4 KiB removed" }));
  expect(api.send.mock.calls[2][1]).toEqual(original);
  expect(api.send.mock.calls[3][1]).toEqual(original);
  expect(original.includeBackups).toBe(true);
  expect(sessionStorage.length).toBe(0);
  expect(dialog()).toBeNull();
});

it("requires a fresh review after Core definitively refuses a stale cleanup selection", async () => {
  const refreshed = { ...cache, planDigest: "refreshed-review" };
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1 }));
  api.send.mockResolvedValueOnce(Response.json({ groups: [cache] }))
    .mockRejectedValueOnce(new CoreRequestError("Core returned 409.", null, 409, { error: {
      code: "storage_cleanup_preview_stale", message: "A selected group has no valid preview for this caller and scope. Preview again.", retryable: false,
    } }))
    .mockResolvedValueOnce(Response.json({ groups: [refreshed] }))
    .mockResolvedValueOnce(Response.json({ results: [{ ...refreshed, state: "completed", removedBytes: 120 }] }));
  await render(); await openCleanup(); await click(confirm());
  const rejected = api.send.mock.calls[1][1];
  expect(dialog().textContent).toContain("Preview again.");
  expect(sessionStorage.length).toBe(0);
  expect(notifications.success).not.toHaveBeenCalled();
  expect(notifications.warning).not.toHaveBeenCalled();

  await click(button("Retry review", dialog()));
  await click(confirm());
  const applied = api.send.mock.calls[3][1];
  expect(applied.requestId).not.toBe(rejected.requestId);
  expect(applied.groups[0].planDigest).toBe(refreshed.planDigest);
  expect(notifications.success).toHaveBeenCalledTimes(1);
});

it("continues mixed groups with the same request while an owner finishes or reports more files or bytes", async () => {
  const app = { ...cache, groupId: backup.groupId };
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsBackupCleanup: true }));
  const pendingApp = { ...app, state: "pending", removedBytes: 0 };
  const stoppedApp = { ...pendingApp, state: "skipped", removedBytes: 40 };
  const pendingBackup = { ...backup, state: "pending", removedFiles: 0, removedBytes: 0 };
  const replies = [
    [pendingApp, { ...pendingBackup, removedFiles: 1 }],
    [stoppedApp, pendingBackup],
    [stoppedApp, { ...pendingBackup, removedFiles: 1, removedBytes: 120 }],
    [stoppedApp, { ...pendingBackup, removedFiles: 1, removedBytes: 120, reason: "busy" }],
    [stoppedApp, { ...pendingBackup, removedFiles: 1, removedBytes: 120 }],
    [stoppedApp, { ...pendingBackup, removedFiles: 2, removedBytes: 120 }],
    [stoppedApp, { ...pendingBackup, state: "completed", removedFiles: 3, removedBytes: 180 }],
  ];
  const applyBodies: unknown[] = [];
  api.send.mockImplementation(async (url: string, body: { includeBackups?: boolean }) => {
    if (url.endsWith("/preview")) return Response.json({ groups: body.includeBackups ? [app, backup] : [app] });
    applyBodies.push(body);
    return Response.json({ results: replies.shift() });
  });
  await render(); await openCleanup();
  await click(checkbox("Select all for Notes"));
  await click(confirm());
  expect(applyBodies).toHaveLength(4);
  expect(notifications.success).not.toHaveBeenCalled();
  expect(notifications.warning).not.toHaveBeenCalled();
  expect(button("Resume cleanup", dialog()).disabled).toBe(false);
  expect(dialog().querySelector('[aria-label="Cleanup results"]')?.textContent).toContain("busy");
  await render(<div />); await render(); await openCleanup();
  await click(button("Resume cleanup", dialog()));
  // A replay after reload already includes these same 120 bytes. It makes no further requests.
  expect(applyBodies).toHaveLength(5);
  expect(notifications.warning).not.toHaveBeenCalled();
  await click(button("Resume cleanup", dialog()));
  expect(replies).toHaveLength(0);
  expect(applyBodies).toHaveLength(7);
  expect(applyBodies.every(body => JSON.stringify(body) === JSON.stringify(applyBodies[0]))).toBe(true);
  expect(dialog()).toBeNull();
  expect(sessionStorage.length).toBe(0);
  expect(notifications.success).not.toHaveBeenCalled();
  expect(notifications.warning).toHaveBeenCalledExactlyOnceWith("Cleanup incomplete", expect.objectContaining({
    description: "1 group cleaned · 220 B removed · 1 group skipped",
    action: expect.objectContaining({ label: "View details", onClick: expect.any(Function) }),
  }));
  expect(container.querySelector('[aria-label="Cleanup results"]')).toBeNull();

  const { action } = notifications.warning.mock.calls[0][1];
  await act(async () => { action.onClick(new MouseEvent("click")); });
  expect(dialog().querySelector("h2")?.textContent).toBe("Cleanup results");
  const results = dialog().querySelector('[aria-label="Cleanup results"]')!;
  expect(results.textContent).toContain("skipped");
  expect(results.textContent).toContain("3 archives");
  expect(results.textContent).toContain("180 B removed");
  await click(button("Close", dialog()));
  expect(dialog()).toBeNull();
});

it("shows a failed group's reviewed name and reason from the cleanup warning", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1 }));
  api.send.mockResolvedValueOnce(Response.json({ groups: [cache] }))
    .mockResolvedValueOnce(Response.json({ results: [
      { ownerId: cache.ownerId, groupId: cache.groupId, state: "failed", removedBytes: null, reason: "storage_owner_denied" },
    ] }));
  await render(); await openCleanup(); await click(confirm());
  expect(dialog()).toBeNull();
  expect(notifications.success).not.toHaveBeenCalled();
  expect(notifications.warning).toHaveBeenCalledExactlyOnceWith("Cleanup incomplete", expect.objectContaining({
    action: expect.objectContaining({ label: "View details", onClick: expect.any(Function) }),
  }));
  const { action } = notifications.warning.mock.calls[0][1];
  await act(async () => { action.onClick(new MouseEvent("click")); });
  const result = dialog().querySelector('[aria-label="Cleanup results"] li')!;
  expect(result.textContent).toContain(cache.ownerLabel);
  expect(result.textContent).toContain(cache.label);
  expect(result.textContent).toContain("storage owner denied");
});

it("leaves a first pending response with no progress for manual resume", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1 }));
  api.send.mockResolvedValueOnce(Response.json({ groups: [cache] }))
    .mockResolvedValueOnce(Response.json({ results: [{ ...cache, state: "pending", removedFiles: 0, removedBytes: null }] }));
  await render(); await openCleanup(); await click(confirm());
  expect(api.send).toHaveBeenCalledTimes(2);
  expect(button("Resume cleanup", dialog()).disabled).toBe(false);
});

it.each(["close", "pagehide", "unmount"])("pauses automatic continuation on %s and keeps the confirmed request for manual resume", async leave => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1 }));
  const advanced = { ...cache, state: "pending", removedBytes: 48 };
  const completed = { ...cache, state: "completed", removedBytes: 96 };
  let finishOld!: (response: Response) => void;
  api.send.mockResolvedValueOnce(Response.json({ groups: [cache] }))
    .mockResolvedValueOnce(Response.json({ results: [advanced] }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finishOld = resolve; }))
    .mockResolvedValueOnce(Response.json({ results: [completed] }));
  await render(); await openCleanup(); await click(confirm());
  const confirmed = api.send.mock.calls[1][1];
  expect(api.send.mock.calls[2][1]).toEqual(confirmed);
  const signal = api.send.mock.calls[2][3] as AbortSignal;
  if (leave === "close") await click(button("Close", dialog()));
  else if (leave === "pagehide") await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  else await render(<div />);
  expect(signal.aborted).toBe(true);
  await act(async () => finishOld(Response.json({ results: [{ ...completed, removedBytes: 90 }] })));
  expect(notifications.success).not.toHaveBeenCalled();
  expect(notifications.warning).not.toHaveBeenCalled();
  expect(api.send).toHaveBeenCalledTimes(3);
  expect(sessionStorage.length).toBe(1);
  if (leave === "unmount") await render();
  if (!dialog()) await openCleanup();
  await click(button("Resume cleanup", dialog()));
  expect(api.send.mock.calls[3][1]).toEqual(confirmed);
  expect(sessionStorage.length).toBe(0);
  expect(notifications.success).toHaveBeenCalledExactlyOnceWith("Cleanup complete", expect.objectContaining({ description: "1 group cleaned · 96 B removed" }));
});

it("resumes receipts saved by an earlier Shell without changing the confirmed request body", async () => {
  const request = { mode: "cache", requestId: "4f371bbe-777a-4f46-9840-c754033524de", groups: [
    { ownerId: cache.ownerId, installationId: cache.installationId, groupId: cache.groupId, planDigest: cache.planDigest },
  ] };
  sessionStorage.setItem(JSON.stringify(["storage-cleanup-v1", api.origin, "operator", null, null]), JSON.stringify(request));
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1 }));
  api.send.mockResolvedValueOnce(Response.json({ results: [{ ...cache, state: "completed", removedBytes: 120 }] }));
  await render(); await openCleanup(); await click(button("Resume cleanup", dialog()));
  expect(api.send.mock.calls[0][1]).toEqual(request);
  expect(sessionStorage.length).toBe(0);
});

it("uses Hosty usage as the bar denominator, with capacity separate, and lets the legend open sorted categories", async () => {
  await render();
  expect(container.textContent).toContain(formatStorageBytes(1000));
  expect(container.textContent).toContain(`${formatStorageBytes(5000)} available on the volume`);
  expect(container.textContent).toContain("/isolated/hosty");
  const categories = container.querySelector('[aria-label="Storage categories"]')!;
  expect([...categories.querySelectorAll("button")].map(item => item.textContent)).toEqual(["Applications600 B · 60%", "Sources & workspaces400 B · 40%"]);
  const bars = container.querySelectorAll<HTMLElement>('[aria-hidden="true"] button[tabindex="-1"]');
  expect(bars[0].style.width).toBe("60%");
  expect(bars[1].style.width).toBe("40%");
  const sources = button("Sources & workspaces", categories);
  sources.focus(); expect(document.activeElement).toBe(sources);
  await click(sources);
  expect(sources.getAttribute("aria-pressed")).toBe("true");
  expect(container.querySelector("#storage-category-title")?.textContent).toBe("Sources & workspaces");
  const row = container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
  await click(row);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(container.textContent).toContain("Linked applications: third.party, other.party");
});

it("keeps tiny bar segments accessible by the full-size legend and shows their details", async () => {
  await render(<AppStoragePanel appId="third.party" />);
  const contents = container.querySelector('[aria-label="Application contents"]')!;
  const cache = button("Cache", contents);
  expect(cache.textContent).toContain("1 B");
  cache.focus(); expect(document.activeElement).toBe(cache);
  await click(cache);
  expect(cache.getAttribute("aria-pressed")).toBe("true");
  expect(container.textContent).toContain("Logical file size: 1 B");
});

it("counts owned app files once and keeps shared related resources outside its amount", async () => {
  const data = snapshot();
  expect(appStorage(data, "third.party")).toEqual({ own: [data.resources[0]], related: [data.resources[1]], allocatedBytes: 600 });
  await render(<AppStoragePanel appId="third.party" />);
  expect(container.querySelector(".text-2xl")?.textContent).toBe("600 B");
  expect(container.textContent).toContain("Related resources");
  expect(container.textContent).toContain("shared-repository");
  expect(container.textContent).toContain("excluded from the application files total");
  expect([...container.querySelectorAll("a")].find(link => link.textContent?.includes("Hosty storage overview"))?.getAttribute("href"))
    .toBe("/settings?tab=host&section=storage");
});

it("shows a missing app as unavailable instead of inventing a zero measurement", async () => {
  await render(<AppStoragePanel appId="new.application" />);
  expect(container.querySelector(".text-2xl")?.textContent).toBe("Unavailable");
  expect(container.textContent).toContain("not present in the measurement");
});

it("does not substitute logical sizes for unknown allocation or hide partial scan issues", async () => {
  api.read.mockResolvedValue(Response.json(status(snapshot({ allocatedBytes: null, partial: true, issueCount: 3,
    issues: [{ relativePath: "apps/restricted", code: "access_denied" }], excludedMountCount: 2, excludedSymlinkCount: 1,
    categories: [{ id: "apps", allocatedBytes: null, logicalBytes: 900, partial: true }] }))));
  await render();
  expect(container.querySelector(".text-3xl")?.textContent).toBe("Unavailable");
  expect(container.textContent).toContain("Allocated space is unavailable");
  expect(container.textContent).toContain("Measured partially");
  expect(container.textContent).toContain("Showing 1 of 3 issues");
  expect(container.textContent).toContain("2 mounted folders · 1 symbolic links");
});

it("only loads the cached snapshot on entry and observes an explicitly started recount until completion", async () => {
  vi.useFakeTimers();
  const previous = snapshot();
  api.send.mockResolvedValue(Response.json(status(previous, true), { status: 202 }));
  await render();
  expect(api.send).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(api.read).toHaveBeenCalledTimes(1);
  await click(button("Recount now"));
  expect(api.send).toHaveBeenCalledWith("https://core.test/api/storage/refresh", { requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) }, "POST", expect.any(AbortSignal));
  expect(container.textContent).toContain("previous measurement remains visible");
  expect(button("Recounting").disabled).toBe(true);
  api.read.mockResolvedValue(Response.json(status(snapshot({ id: "snapshot-two", allocatedBytes: 2000 }))));
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(container.querySelector(".text-3xl")?.textContent).toBe("2 KiB");
  expect(button("Recount now").disabled).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(api.read).toHaveBeenCalledTimes(2);
});

it("stops automatically observing a long scan, keeps the last snapshot, and offers a status check", async () => {
  vi.useFakeTimers();
  api.read.mockImplementation(async () => Response.json(status(snapshot(), true)));
  await render();
  for (let index = 0; index < 61; index++) await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(api.read).toHaveBeenCalledTimes(61);
  expect(container.textContent).toContain("Check its status to see the result");
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(api.read).toHaveBeenCalledTimes(61);
  await click(button("Check status"));
  expect(api.read).toHaveBeenCalledTimes(62);
});

it("keeps the same request UUID when retrying an uncertain refresh response", async () => {
  await render();
  api.send.mockRejectedValueOnce(new Error("Network response was lost."));
  await click(button("Recount now"));
  expect(container.textContent).toContain("Network response was lost");
  const originalRequest = api.send.mock.calls[0][1];
  await click(button("Retry recount"));
  expect(api.send.mock.calls[1][1]).toEqual(originalRequest);
});

it("shows older-Core and permission refusals without a scan or recurring retries", async () => {
  vi.useFakeTimers();
  api.read.mockResolvedValue(Response.json({ code: "permission_denied", message: "Review Shell's storage permission in Core." }, { status: 403 }));
  await render();
  expect(container.textContent).toContain("Review Shell's storage permission in Core.");
  expect(button("Check status")).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(api.read).toHaveBeenCalledTimes(1);
  expect(api.send).not.toHaveBeenCalled();
});

it("does not draw a capacity bar or percentage for unavailable allocation", async () => {
  await render(<StorageBreakdown label="Unknown" total={null} segments={[{ id: "unknown", label: "Unknown", allocatedBytes: null, logicalBytes: 100 }]} />);
  expect(container.querySelector('[aria-hidden="true"] button')).toBeNull();
  expect(container.textContent).not.toContain("100%");
  expect(container.textContent).toContain("Unavailable");
});

it("orders resources with unavailable allocation by their known logical size", async () => {
  api.read.mockResolvedValue(Response.json(status(snapshot({ allocatedBytes: null,
    categories: [{ id: "sources", allocatedBytes: null, logicalBytes: 900, partial: false }],
    resources: [resource("a-small", "sources", 100, { allocatedBytes: null }), resource("z-large", "sources", 800, { allocatedBytes: null })],
  }))));
  await render();
  const legend = container.querySelector('[aria-label="Sources & workspaces resources"]')!;
  expect([...legend.querySelectorAll("button")].map(item => item.textContent)).toEqual(["z-largeUnavailable", "a-smallUnavailable"]);
  expect([...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')].map(item => item.textContent)).toEqual([
    "z-largesources/z-largeUnavailable", "a-smallsources/a-smallUnavailable",
  ]);
  expect(container.querySelector(".text-3xl")?.textContent).toBe("Unavailable");
});

it("discards a late recount response from a previous Core without overwriting the current measurement", async () => {
  let finishOld!: (response: Response) => void;
  let finishCurrent!: (response: Response) => void;
  api.send.mockImplementationOnce(() => new Promise<Response>(resolve => { finishOld = resolve; }));
  await render();
  await click(button("Recount now"));
  const oldSignal = api.send.mock.calls[0][3] as AbortSignal;
  api.origin = "https://other-core.test";
  api.read.mockImplementation(async () => Response.json(status(snapshot({ id: "other-core", allocatedBytes: 4000 }))));
  await render();
  expect(oldSignal.aborted).toBe(true);
  expect(container.querySelector(".text-3xl")?.textContent).toBe(formatStorageBytes(4000));
  expect(button("Recount now").disabled).toBe(false);
  api.send.mockImplementationOnce(() => new Promise<Response>(resolve => { finishCurrent = resolve; }));
  await click(button("Recount now"));
  await act(async () => { finishOld(Response.json(status(snapshot({ id: "old-recount", allocatedBytes: 8000 })))); });
  expect(container.querySelector(".text-3xl")?.textContent).toBe(formatStorageBytes(4000));
  expect(button("Starting recount").disabled).toBe(true);
  await act(async () => { finishCurrent(Response.json(status(snapshot({ id: "current-recount", allocatedBytes: 5000 })))); });
  expect(container.querySelector(".text-3xl")?.textContent).toBe(formatStorageBytes(5000));
  expect(button("Recount now").disabled).toBe(false);
});

it("shows a stale server measurement and its timestamp in both views without requesting a recount", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), isStale: true }));
  await render();
  const measuredAt = container.querySelector("time")?.dateTime;
  expect(container.textContent).toContain("The last measurement is stale");
  await render(<AppStoragePanel appId="third.party" />);
  expect(container.textContent).toContain("The last measurement is stale");
  expect(container.querySelector("time")?.dateTime).toBe(measuredAt);
  expect(api.send).not.toHaveBeenCalled();
});

it.each(["host", "app"] as const)("keeps measured bytes separate from owner eligibility in %s Storage", async scope => {
  const data = snapshot({ installationScoped: true });
  data.resources[0].installationId = "instance";
  data.resources[0].parts = [
    { id: "group:compiled", allocatedBytes: 400, logicalBytes: 390, backupCoverage: "excluded",
      group: { id: "compiled", label: "Compiled files", kind: "cache", paths: ["cache/compiled"], description: "Disposable parse results.",
        recovery: "Rebuilt when opened." } },
    { id: "group:other-cache", allocatedBytes: 190, logicalBytes: 100, backupCoverage: "excluded",
      group: { id: "other-cache", label: "Other cache", kind: "cache", paths: ["cache/other"], description: "Derived state." } },
    { id: "group:settings", allocatedBytes: 10, logicalBytes: 10, backupCoverage: "included",
      group: { id: "settings", label: "App settings", kind: "essential", paths: ["data/settings"], description: "Private choices." } },
  ];
  api.read.mockImplementation(async () => Response.json({ ...status(data), cleanupVersion: 1 }));
  api.send.mockImplementation(async () => Response.json({ groups: [
    { ...cache, eligibleFiles: 1, eligibleBytes: 96 },
    { ...cache, groupId: "other-cache", label: "Other cache", state: "blocked", reason: "storage_owner_unavailable",
      eligibleBytes: null, eligibleFiles: null, planDigest: null },
  ] }));
  await render(scope === "host" ? <StoragePage /> : <AppStoragePanel appId="third.party" installationId="instance" />);
  if (scope === "host") await click(button("application"));
  const group = (label: string) => [...container.querySelectorAll("dt")].find(item => item.textContent === label)?.parentElement;
  expect(group("Compiled files")?.textContent).toContain("400 B");
  expect(group("Compiled files")?.textContent).toContain("Rebuilt when opened.");
  expect(group("Compiled files")?.textContent).toContain("Review cleanup to check current eligibility");
  expect(group("App settings")?.textContent).toContain("Included in app data backups");
  expect(group("App settings")?.textContent).toContain("Protected from cleanup");
  expect(api.send).not.toHaveBeenCalled();

  await openCleanup();
  if (scope === "host") await click(button("Notes", dialog()));
  expect(reviewGroup(cache.label).checked).toBe(true);
  expect(dialog().textContent).not.toContain("Other cache");
  expect(group("Compiled files")?.textContent).toContain("400 B");
  expect(group("Compiled files")?.textContent).toContain("Last cleanup review · eligible · 96 B eligible");
  expect(group("Other cache")?.textContent).toContain("190 B");
  expect(group("Other cache")?.textContent).toContain("Last cleanup review · blocked · storage owner unavailable");
  expect(group("Other cache")?.textContent).not.toContain("0 B eligible");
  expect(group("App settings")?.textContent).toContain("Protected from cleanup");
});
