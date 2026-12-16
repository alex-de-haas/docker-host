// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActionToastProvider, useActionToast } from "./action-feedback";

function Actions() {
  const notify = useActionToast();
  return <>
    <button onClick={() => notify("Profile saved.")}>Save profile</button>
    <button onClick={() => notify("Could not reload profiles.", "error")}>Reload profiles</button>
  </>;
}

let container: HTMLDivElement, root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<ActionToastProvider><Actions /></ActionToastProvider>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const toasts = () => [...container.querySelectorAll<HTMLElement>('[data-slot="action-toast"]')];
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it("keeps keyboard focus on the triggering action and dismisses repeated notices independently", async () => {
  const save = container.querySelector("button")!;
  save.focus();
  await act(async () => save.click());
  await act(async () => save.click());
  const notices = toasts();
  expect(notices.map(toast => toast.textContent)).toEqual(["Profile saved.", "Profile saved."]);
  expect(document.activeElement).toBe(save);
  const dismiss = notices[0]!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss notification"]')!;
  await act(async () => dismiss.click());
  expect(toasts()).toHaveLength(1);
  expect(toasts()[0]).toBe(notices[1]);
});

it("expires successful actions after six seconds and gives errors twelve seconds", async () => {
  const [save, reload] = container.querySelectorAll("button");
  await act(async () => { save!.click(); reload!.click(); });
  await advance(5_999);
  expect(toasts().map(toast => toast.dataset.variant)).toEqual(["success", "error"]);
  await advance(1);
  expect(toasts().map(toast => toast.textContent)).toEqual(["Could not reload profiles."]);
  await advance(5_999);
  expect(toasts()).toHaveLength(1);
  await advance(1);
  expect(toasts()).toHaveLength(0);
});
