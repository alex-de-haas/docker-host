import { it,expect,vi,afterEach } from "vitest";
import { UsageSubscriptions } from "./usage-subscriptions.js";
import { codexUsage } from "../harness/provider-usage.js";
const sample=()=>codexUsage({rateLimits:{primary:{usedPercent:25}}});
afterEach(()=>vi.useRealTimers());
it("shares snapshot sampling and stops work at the last unsubscribe without refreshing a provider", async () => {
  vi.useFakeTimers();
  const usage = vi.fn(async () => sample());
  const subscriptions = new UsageSubscriptions({ usage });
  const one = vi.fn(), two = vi.fn();
  const stopOne = subscriptions.subscribe("id", one), stopTwo = subscriptions.subscribe("id", two);
  await vi.advanceTimersByTimeAsync(10);
  expect(usage).toHaveBeenCalledTimes(1); expect(one).toHaveBeenCalledOnce(); expect(two).toHaveBeenCalledOnce();
  expect(usage).toHaveBeenLastCalledWith("id", false);
  await vi.advanceTimersByTimeAsync(59_980);
  expect(usage).toHaveBeenCalledTimes(2);
  stopOne(); stopTwo(); await vi.advanceTimersByTimeAsync(60_000);
  expect(usage).toHaveBeenCalledTimes(2); subscriptions.close();
});
it("samples current access when another listener joins an existing subscription", async () => {
  vi.useFakeTimers();
  const usage = vi.fn(async () => sample());
  const subscriptions = new UsageSubscriptions({ usage });
  const first = vi.fn(), later = vi.fn();
  const stopFirst = subscriptions.subscribe("id", first);
  await vi.advanceTimersByTimeAsync(1);
  expect(first.mock.lastCall?.[0].state).toBe("available");
  usage.mockRejectedValueOnce(new Error("Access revoked"));
  const stopLater = subscriptions.subscribe("id", later);
  await vi.advanceTimersByTimeAsync(1);
  expect(later).toHaveBeenCalledOnce();
  expect(later.mock.lastCall?.[0]).toMatchObject({ state: "unavailable", rows: [] });
  expect(first.mock.lastCall?.[0]).toEqual(later.mock.lastCall?.[0]);
  stopLater(); stopFirst(); subscriptions.close();
});

it("uses the remaining listener's live ticket when the first one closes", async () => {
  vi.useFakeTimers();
  const firstTicket = vi.fn(async () => sample()), secondTicket = vi.fn(async () => sample());
  const subscriptions = new UsageSubscriptions({ usage: vi.fn() });
  const stopFirst = subscriptions.subscribe("id", vi.fn(), "same-credential", firstTicket);
  const stopSecond = subscriptions.subscribe("id", vi.fn(), "same-credential", secondTicket);
  await vi.advanceTimersByTimeAsync(1);
  stopFirst();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(firstTicket).toHaveBeenCalledOnce();
  expect(secondTicket).toHaveBeenCalledOnce();
  stopSecond(); subscriptions.close();
});

it("keeps the same account's metadata reads and cached values separate across authorities", async () => {
  vi.useFakeTimers();
  const fallback = vi.fn(async () => sample()), subscriptions = new UsageSubscriptions({ usage: fallback });
  const one = vi.fn(), two = vi.fn(), readOne = vi.fn(async () => ({ ...sample(), reason: "local" as const })),
    readTwo = vi.fn(async () => ({ ...sample(), reason: "unsupported_auth" as const }));
  const stopOne = subscriptions.subscribe("shared-account", one, "authority-one", readOne),
    stopTwo = subscriptions.subscribe("shared-account", two, "authority-two", readTwo);
  await vi.advanceTimersByTimeAsync(10);
  expect(one.mock.lastCall?.[0].reason).toBe("local"); expect(two.mock.lastCall?.[0].reason).toBe("unsupported_auth");
  expect(readOne).toHaveBeenCalledOnce(); expect(readTwo).toHaveBeenCalledOnce(); expect(fallback).not.toHaveBeenCalled();
  stopOne(); await vi.advanceTimersByTimeAsync(30_000);
  expect(readOne).toHaveBeenCalledOnce(); expect(readTwo).toHaveBeenCalledTimes(2);
  stopTwo(); subscriptions.close();
});
