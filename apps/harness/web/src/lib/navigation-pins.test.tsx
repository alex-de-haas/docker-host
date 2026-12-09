// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useNavigationPins } from "./navigation-pins";

function Probe({ userId, item }: { userId?: string; item: string }) {
  const { pins, togglePin } = useNavigationPins(userId);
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
