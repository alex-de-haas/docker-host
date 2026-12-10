// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useNavigationPins } from "./navigation-pins";
import type { DevelopmentWorkspace } from "./development-api";

function Probe({ userId, item, workspaces }: { userId?: string; item: string; workspaces?: DevelopmentWorkspace[] }) {
  const { pins, togglePin } = useNavigationPins(userId, workspaces);
  return <button aria-pressed={pins.has(item)} onClick={() => togglePin(item)}>{item}</button>;
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });
const buttons = () => [...container.querySelectorAll("button")];
const pressed = () => buttons().map(button => button.getAttribute("aria-pressed") === "true");

it("synchronizes mounted lists, isolates owners and keeps equal session and workspace IDs independent", async () => {
  const views = (userId?: string) => <>
    <Probe userId={userId} item="session:same" /><Probe userId={userId} item="session:same" />
    <Probe userId={userId} item="workspace:same" />
  </>;
  await act(async () => root.render(views("a")));
  await act(async () => buttons()[0].click());
  expect(pressed()).toEqual([true, true, false]);
  await act(async () => root.render(views("b")));
  expect(pressed()).toEqual([false, false, false]);
  await act(async () => root.render(views()));
  await act(async () => buttons()[2].click());
  expect(pressed()).toEqual([false, false, false]);
  expect(localStorage.length).toBe(1);

  await act(async () => root.render(views("a")));
  expect(pressed()).toEqual([true, true, false]);
  await act(async () => buttons()[1].click());
  expect(pressed()).toEqual([false, false, false]);
  expect(localStorage.length).toBe(0);
});

it("restores pinned IDs after remount and receives removal from another tab", async () => {
  const view = <Probe userId="a" item="workspace:one" />;
  await act(async () => root.render(view));
  await act(async () => buttons()[0].click());
  await act(async () => root.render(null));
  expect(renderToString(view)).toContain('aria-pressed="false"');
  await act(async () => root.render(view));
  expect(pressed()).toEqual([true]);
  const key = localStorage.key(0)!;
  await act(async () => {
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });
  expect(pressed()).toEqual([false]);
});

it("keeps the pin usable for this page when browser storage is full", async () => {
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
  try {
    await act(async () => root.render(<Probe userId="quota" item="session:one" />));
    await act(async () => buttons()[0].click());
    expect(pressed()).toEqual([true]);
    expect(localStorage.length).toBe(0);
    await act(async () => buttons()[0].click());
    expect(pressed()).toEqual([false]);
  } finally { write.mockRestore(); }
});

const workspace: DevelopmentWorkspace = {
  id: "work", state: "active", worktrees: [], workflow: { state: "in-progress", revision: 1 },
  owner: { kind: "assistant", appId: "hosty.harness", label: "Chat", reference: "chat" },
};
const chatAndWorkspace = (userId: string, workspaces: DevelopmentWorkspace[]) => <>
  <Probe userId={userId} item="session:chat" workspaces={workspaces} />
  <Probe userId={userId} item="workspace:work" workspaces={workspaces} />
</>;

it("keeps an explicit shortcut to the origin chat pinned across reloads", async () => {
  const view = chatAndWorkspace("explicit", [workspace]);
  await act(async () => root.render(view));
  await act(async () => buttons()[0].click());
  expect(pressed()).toEqual([true, false]);
  await act(async () => root.render(null));
  await act(async () => root.render(view));
  expect(pressed()).toEqual([true, false]);
});

it("retains a saved session pin if persisting its replacement fails, and honors unpin", async () => {
  await act(async () => root.render(chatAndWorkspace("full", [])));
  await act(async () => buttons()[0].click());
  const saved = localStorage.key(0)!;
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
  try {
    await act(async () => root.render(chatAndWorkspace("full", [workspace])));
    expect(pressed()).toEqual([false, true]);
    expect(localStorage.getItem(saved)).toBe("1");
    await act(async () => buttons()[1].click());
    expect(pressed()).toEqual([false, false]);
    expect(localStorage.length).toBe(0);
  } finally { write.mockRestore(); }
});

it("persists an unrelated unpin and retries a blocked transfer when storage recovers", async () => {
  const user = "independent";
  const prefix = `hosty.harness.navigation-pins.v1.${user}:`;
  localStorage.setItem(prefix + "session:chat", "1");
  localStorage.setItem(prefix + "session:other", "1");
  const view = <>
    {chatAndWorkspace(user, [workspace])}
    <Probe userId={user} item="session:other" />
  </>;
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
  try {
    await act(async () => root.render(view));
    await act(async () => buttons()[2].click());
    expect(pressed()).toEqual([false, true, false]);
    expect(localStorage.getItem(prefix + "session:other")).toBeNull();
    expect(localStorage.getItem(prefix + "session:chat")).toBe("1");
    expect(localStorage.getItem(prefix + "workspace:work")).toBeNull();
  } finally { write.mockRestore(); }

  await act(async () => buttons()[2].click());
  expect(localStorage.getItem(prefix + "workspace:work")).toBe("1");
  expect(localStorage.getItem(prefix + "session:chat")).toBeNull();
  expect(localStorage.getItem(prefix + "session:other")).toBe("1");
});
