import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppStoragePanel, StorageBreakdown, StoragePage } from "../src/app/shell/storage/storage-view";
import { appStorage } from "../src/app/shell/storage/storage-data";
import { findAppPageLink } from "../src/app/shell/app-helpers";
import type { CoreApp } from "../src/app/shell/types";
import type { StorageResource, StorageSnapshot, StorageState } from "../src/app/shell/storage/storage-data";

const api = vi.hoisted(() => ({
  read: vi.fn(), send: vi.fn(), origin: "https://core.test",
  apps: [] as CoreApp[], canManageApps: false,
}));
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
const option = (name: string) => dialog().querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
const reviewGroup = (label: string) => [...dialog().querySelectorAll("details label")].find(row => row.textContent?.includes(label))!.querySelector("input")!;
const confirm = () => button("Delete selected items", dialog());
const openCleanup = () => click(button("Clean up…"));

const cache = { ownerId: "third.party", installationId: "instance", ownerLabel: "Notes", groupId: "compiled", label: "Compiled files",
  kind: "cache", state: "eligible", eligibleBytes: 1024, eligibleFiles: 2, planDigest: "cache-review" };
const models = { ...cache, groupId: "models", label: "Models", kind: "recoverable", eligibleBytes: 120, planDigest: "models-review", recovery: "Downloads on startup." };
const native = { ...cache, groupId: "context", label: "Native context", eligibleBytes: 12, kind: "optional", planDigest: "context-review", recovery: "The next turn needs a fresh context." };
const backup = { ...cache, source: "backup", kind: "backup", groupId: "backups", label: "Backup archives", eligibleBytes: 4096, eligibleFiles: 3, planDigest: "backup-review" };

it("opens one installation-scoped dialog with cache selected and uses recoverable mode on older Core", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1 }));
  api.send.mockImplementation(async (url: string, body: { mode: string }) => Response.json(url.endsWith("/preview")
    ? { groups: body.mode === "cache" ? [cache] : [cache, models] } : { results: [{ ...models, state: "completed", removedBytes: 120 }] }));
  await render(<AppStoragePanel appId="third.party" installationId="instance" />);
  expect(api.send).not.toHaveBeenCalled();
  await openCleanup();
  expect(dialog().textContent).toContain("third.party");
  expect(option("Include nonessential data").checked).toBe(false);
  expect(option("Delete all backups")).toBeNull();
  expect(reviewGroup(cache.label).checked).toBe(true);
  expect(api.send.mock.calls[0][1]).toEqual({ appId: "third.party", installationId: "instance", mode: "cache" });
  await click(reviewGroup(cache.label));
  expect(confirm().disabled).toBe(true);
  await click(option("Include nonessential data"));
  expect(api.send.mock.calls[1][1]).toEqual({ appId: "third.party", installationId: "instance", mode: "recoverable" });
  expect(reviewGroup(cache.label).checked).toBe(false);
  expect(reviewGroup(models.label).checked).toBe(true);
  expect(dialog().textContent).toContain("Downloads on startup.");
  await click(confirm());
  expect(api.send.mock.calls[2][1].groups).toEqual([{ ownerId: models.ownerId, installationId: "instance", groupId: "models", planDigest: models.planDigest }]);
  expect(dialog()).toBeNull();
  expect(container.textContent).toContain("120 B removed");
});

it("reviews nonessential data and its recovery, allows group selection, and cancels without applying", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsOptionalCleanup: true, supportsBackupCleanup: true }));
  api.send.mockImplementation(async (_url: string, body: { mode: string }) => Response.json({ groups: body.mode === "optional" ? [cache, native] : [cache] }));
  await render(); await openCleanup();
  expect(option("Delete all backups").checked).toBe(false);
  await click(option("Include nonessential data"));
  expect(api.send.mock.calls[1][1]).toMatchObject({ mode: "optional" });
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("permanently deleted");
  expect(dialog().textContent).toContain(native.recovery);
  await click(reviewGroup(native.label));
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  await click(button("Cancel", dialog()));
  expect(dialog()).toBeNull();
  expect(api.send.mock.calls.every(([url]) => url.endsWith("/preview"))).toBe(true);
  expect(sessionStorage.length).toBe(0);
  await openCleanup();
  expect(option("Include nonessential data").checked).toBe(false);
  expect(option("Delete all backups").checked).toBe(false);
});

it("reviews all eligible backup archives in scope and keeps their typed identity distinct from app groups", async () => {
  const sameId = { ...cache, groupId: backup.groupId, label: "Derived files", planDigest: "app-review" };
  const orphan = { ...backup, ownerId: "removed.app", ownerLabel: "Removed app", installationId: null, eligibleFiles: 1, eligibleBytes: 0, planDigest: "orphan-review" };
  const protectedGroup = { ...backup, ownerId: "other.app", ownerLabel: "Other app", state: "protected", reason: "unknown-owner", planDigest: null };
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsOptionalCleanup: true, supportsBackupCleanup: true }));
  api.send.mockImplementation(async (url: string, body: { includeBackups?: boolean }) => Response.json(url.endsWith("/preview")
    ? { partial: true, groups: body.includeBackups ? [sameId, backup, orphan, protectedGroup] : [sameId] }
    : { results: [{ ...backup, state: "completed", removedBytes: 4096, removedFiles: 3 }] }));
  await render(); await openCleanup();
  await click(option("Delete all backups"));
  expect(api.send.mock.calls[1][1]).toMatchObject({ mode: "cache", includeBackups: true });
  const summary = dialog().querySelector('[aria-label="Cleanup summary"]')!;
  for (const label of ["Notes", "Removed app", "3 archives", "1 archive", "5 KiB", "Derived files", "4 backup archives"]) expect(summary.textContent).toContain(label);
  expect(summary.textContent).not.toContain(protectedGroup.ownerLabel);
  expect(dialog().textContent).toContain("Other backup archives may remain.");
  expect(reviewGroup(sameId.label).disabled).toBe(false);
  expect(reviewGroup(backup.label).disabled).toBe(true);
  await click(confirm());
  expect(api.send.mock.calls[2][1]).toMatchObject({ mode: "cache", includeBackups: true, groups: [
    { ownerId: sameId.ownerId, installationId: "instance", groupId: "backups", planDigest: "app-review" },
    { ownerId: backup.ownerId, installationId: "instance", groupId: "backups", source: "backup", planDigest: "backup-review" },
    { ownerId: orphan.ownerId, installationId: null, groupId: "backups", source: "backup", planDigest: "orphan-review" },
  ] });
  expect(container.textContent).toContain("3 archives");
});

it("ignores stale previews when options change or a review is dismissed", async () => {
  let finish!: (response: Response) => void, finishClosed!: (response: Response) => void;
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsBackupCleanup: true }));
  api.send.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json({ groups: [backup] }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finishClosed = resolve; }));
  await render(); await openCleanup();
  expect(confirm().disabled).toBe(true);
  await click(option("Delete all backups"));
  expect((api.send.mock.calls[0][3] as AbortSignal).aborted).toBe(true);
  await act(async () => finish(Response.json({ groups: [models] })));
  expect(dialog().querySelector('[aria-label="Cleanup summary"]')?.textContent).toContain("3 archives");
  await click(option("Delete all backups"));
  await click(button("Cancel", dialog()));
  expect((api.send.mock.calls[2][3] as AbortSignal).aborted).toBe(true);
  await act(async () => finishClosed(Response.json({ groups: [cache] })));
  expect(dialog()).toBeNull();
  expect(api.send.mock.calls.every(([url]) => url.endsWith("/preview"))).toBe(true);
});

it("resumes the exact confirmed batch after reloading, including backup selection and an uncertain retry", async () => {
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsBackupCleanup: true }));
  api.send.mockResolvedValueOnce(Response.json({ groups: [cache] })).mockResolvedValueOnce(Response.json({ groups: [backup] }))
    .mockRejectedValueOnce(new Error("Connection closed"))
    .mockResolvedValueOnce(Response.json({ error: { message: "Receipt busy", retryable: true } }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ results: [{ ...backup, state: "completed", removedBytes: 4096 }] }));
  await render(); await openCleanup(); await click(option("Delete all backups")); await click(confirm());
  const original = api.send.mock.calls[2][1];
  expect(sessionStorage.length).toBe(1);
  await render(<div />); await render();
  expect(container.textContent).toContain("A confirmed cleanup is waiting to finish");
  await openCleanup();
  expect(option("Delete all backups")).toBeNull();
  await click(button("Resume cleanup", dialog())); await click(button("Resume cleanup", dialog()));
  expect(api.send.mock.calls[3][1]).toEqual(original);
  expect(api.send.mock.calls[4][1]).toEqual(original);
  expect(original.includeBackups).toBe(true);
  expect(sessionStorage.length).toBe(0);
  expect(dialog()).toBeNull();
});

it("continues mixed groups with the same request while an owner finishes or reports more files or bytes", async () => {
  const app = { ...cache, groupId: backup.groupId };
  api.read.mockImplementation(async () => Response.json({ ...status(), cleanupVersion: 1, supportsBackupCleanup: true }));
  const pendingApp = { ...app, state: "pending", removedBytes: 0 };
  const stoppedApp = { ...pendingApp, state: "skipped" };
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
  await render(); await openCleanup(); await click(option("Delete all backups")); await click(confirm());
  expect(applyBodies).toHaveLength(4);
  expect(button("Resume cleanup", dialog()).disabled).toBe(false);
  expect(dialog().querySelector('[aria-label="Cleanup results"]')?.textContent).toContain("busy");
  await render(<div />); await render(); await openCleanup();
  await click(button("Resume cleanup", dialog()));
  // A replay after reload already includes these same 120 bytes. It makes no further requests.
  expect(applyBodies).toHaveLength(5);
  await click(button("Resume cleanup", dialog()));
  expect(replies).toHaveLength(0);
  expect(applyBodies).toHaveLength(7);
  expect(applyBodies.every(body => JSON.stringify(body) === JSON.stringify(applyBodies[0]))).toBe(true);
  expect(dialog()).toBeNull();
  expect(sessionStorage.length).toBe(0);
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
  await act(async () => finishOld(Response.json({ results: [{ ...advanced, removedBytes: 90 }] })));
  expect(api.send).toHaveBeenCalledTimes(3);
  expect(sessionStorage.length).toBe(1);
  if (leave === "unmount") await render();
  if (!dialog()) await openCleanup();
  await click(button("Resume cleanup", dialog()));
  expect(api.send.mock.calls[3][1]).toEqual(confirmed);
  expect(sessionStorage.length).toBe(0);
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
  expect(container.textContent).toContain("1,000 B");
  expect(container.textContent).toContain("4.9 KiB available on the volume");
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
  expect(container.querySelector(".text-3xl")?.textContent).toBe("3.9 KiB");
  expect(button("Recount now").disabled).toBe(false);
  api.send.mockImplementationOnce(() => new Promise<Response>(resolve => { finishCurrent = resolve; }));
  await click(button("Recount now"));
  await act(async () => { finishOld(Response.json(status(snapshot({ id: "old-recount", allocatedBytes: 8000 })))); });
  expect(container.querySelector(".text-3xl")?.textContent).toBe("3.9 KiB");
  expect(button("Starting recount").disabled).toBe(true);
  await act(async () => { finishCurrent(Response.json(status(snapshot({ id: "current-recount", allocatedBytes: 5000 })))); });
  expect(container.querySelector(".text-3xl")?.textContent).toBe("4.9 KiB");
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
  expect(group("Compiled files")?.textContent).toContain("400 B");
  expect(group("Compiled files")?.textContent).toContain("Last cleanup review · eligible · 96 B eligible");
  expect(group("Other cache")?.textContent).toContain("190 B");
  expect(group("Other cache")?.textContent).toContain("Last cleanup review · blocked · storage owner unavailable");
  expect(group("Other cache")?.textContent).not.toContain("0 B eligible");
  expect(group("App settings")?.textContent).toContain("Protected from cleanup");
});
