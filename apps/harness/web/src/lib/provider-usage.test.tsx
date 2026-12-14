// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useProviderUsage } from "./provider-usage";

const mock = vi.hoisted(() => ({ stream: vi.fn(), get: vi.fn() }));
vi.mock("./event-stream", () => ({ openEventStream: mock.stream }));
vi.mock("./api", () => ({ call: mock.get }));

let root: ReturnType<typeof createRoot>, stream: ReadableStreamDefaultController<Uint8Array>;
let container: HTMLDivElement;
function Indicator() {
  const { usage, refresh } = useProviderUsage("account");
  return <button onClick={refresh}>{usage?.sequence}</button>;
}
const sample = { state: "available", rows: [], observedAt: null, sequence: 2 };
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  container = document.createElement("div");
  root = createRoot(container);
  mock.get.mockReset().mockImplementation(async () => Response.json({ ...sample, sequence: 1 }));
  mock.stream.mockReset().mockImplementation(async (_url: string, options: RequestInit) =>
    new Response(new ReadableStream<Uint8Array>({ start(controller) {
      stream = controller;
      options.signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
    } })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("uses the first streamed observation without a parallel GET and keeps manual refresh", async () => {
  await act(async () => root.render(<><Indicator /><Indicator /></>));
  expect(mock.stream).toHaveBeenCalledTimes(1);
  await act(async () => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(sample)}\n\n`)));
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(mock.get).not.toHaveBeenCalled();
  expect(container.querySelector("button")?.textContent).toBe("2");
  await act(async () => container.querySelector("button")!.click());
  expect(mock.get).toHaveBeenCalledTimes(1);
  expect(container.querySelector("button")?.textContent).toBe("2");
});

it("falls back once for a delayed first sample and cancels pending fallback on hide", async () => {
  await act(async () => root.render(<Indicator />));
  await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
  expect(mock.get).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(mock.get).toHaveBeenCalledTimes(1);
  expect(container.querySelector("button")?.textContent).toBe("1");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(mock.get).toHaveBeenCalledTimes(1);
});
