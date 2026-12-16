import { afterEach, expect, it, vi } from "vitest";
import { HttpCatalogDocumentFetcher } from "./fetcher";

vi.mock("./private-host", () => ({ resolvesToPrivateHost: async () => false }));
const url = "https://example.test/";
const quiet = () => {};
afterEach(() => vi.unstubAllGlobals());

it("shares misses and refreshes separately, and a late miss cannot overwrite a refresh", async () => {
  const slow = Promise.withResolvers<Response>(), fresh = Promise.withResolvers<Response>();
  const http = vi.fn().mockReturnValueOnce(slow.promise).mockReturnValueOnce(fresh.promise);
  vi.stubGlobal("fetch", http);
  const cache = new HttpCatalogDocumentFetcher();
  const first = Promise.all(Array.from({ length: 10 }, () => cache.fetch(url)));
  expect(http).toHaveBeenCalledTimes(1);
  const next = [cache.fetch(url, { refresh: true }), cache.fetch(url, { refresh: true }), cache.fetch(url)];
  fresh.resolve(new Response("new"));
  expect(await Promise.all(next)).toEqual(["new", "new", "new"]);
  slow.resolve(new Response("old"));
  expect(await first).toEqual(Array(10).fill("old"));
  expect(await cache.fetch(url)).toBe("new");
  expect(http).toHaveBeenCalledTimes(2);
});

it("retries after a transient failure and keeps separate request policies", async () => {
  const http = vi.fn().mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce(new Response("catalog")).mockResolvedValueOnce(new Response("entry"));
  vi.stubGlobal("fetch", http);
  const cache = new HttpCatalogDocumentFetcher(Date.now, quiet);
  expect(await cache.fetch(url)).toBeNull();
  expect(await cache.fetch(url)).toBe("catalog");
  expect(await cache.fetch(url, { blockPrivateHosts: true })).toBe("entry");
});

it.each([[2, 1024], [100, 70]])("evicts least recently used entries with limits %i and %i", async (count, bytes) => {
  const http = vi.fn(async () => new Response("abc"));
  vi.stubGlobal("fetch", http);
  const cache = new HttpCatalogDocumentFetcher(Date.now, quiet, 60_000, count, bytes);
  for (const id of ["a", "b", "a", "c", "a"]) await cache.fetch(url + id);
  expect(http).toHaveBeenCalledTimes(3);
  await cache.fetch(url + "b");
  expect(http).toHaveBeenCalledTimes(4);
});

it("reclaims expired documents on access to another URL", async () => {
  let now = 0;
  vi.stubGlobal("fetch", async () => new Response("ok"));
  const cache = new HttpCatalogDocumentFetcher(() => now);
  await cache.fetch(url + "a");
  now += 60_001;
  await cache.fetch(url + "b");
  expect(cache["cache"].size).toBe(1);
});
