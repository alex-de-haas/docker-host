import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { blobSha, DocumentCache } from "./cache";
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir), stat: vi.fn(actual.stat) };
});
const directories: string[] = [];
async function create(maxBytes?: number) { const directory = await mkdtemp(path.join(tmpdir(), "hosty-documents-cache-")); directories.push(directory); return { directory, cache: new DocumentCache(directory, maxBytes) }; }
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });
describe("blob cache", () => {
  it("indexes a batch once and keeps filesystem work linear as the cache grows", async () => {
    const { cache } = await create();
    const scans = vi.mocked(fs.readdir).mockClear(), stats = vi.mocked(fs.stat).mockClear();
    for (let i = 1; i <= 40; i++) {
      const content = "# Title " + i;
      await cache.write(blobSha(content), "docs/root.md", content);
      if (i === 20 || i === 40) {
        expect(scans).toHaveBeenCalledTimes(1);
        expect(stats.mock.calls.length).toBeLessThanOrEqual(2 * i);
      }
    }
  });
  it("rebuilds the LRU after restart and disk changes, counting rewrites only once", async () => {
    const { directory, cache } = await create();
    const file = (text: string) => path.join(directory, blobSha(text) + ".json");
    const write = (target: DocumentCache, text: string) => target.write(blobSha(text), "docs/root.md", text);
    await write(cache, "one");
    await write(cache, "two");
    const next = new DocumentCache(directory, 2 * (await stat(file("one"))).size);
    await write(next, "two");
    expect(await readdir(directory)).toHaveLength(2);
    await next.read(blobSha("one"), "docs/root.md");
    await write(next, "new");
    expect(await readdir(directory)).toEqual(expect.arrayContaining([blobSha("one") + ".json", blobSha("new") + ".json"]));
    await rm(file("one"));
    expect(await next.read(blobSha("one"), "docs/root.md")).toBeNull();
    await write(next, "end");
    expect(await readdir(directory)).toHaveLength(2);
    expect((await next.read(blobSha("new"), "docs/root.md"))?.content).toBe("new");
  });
  it("stores syntax and content under the actual Git blob SHA and preserves UTF-8 BOM bytes", async () => {
    const { directory, cache } = await create();
    const content = "\uFEFF# Text\nHello";
    const sha = blobSha(content);
    await cache.write(sha, "docs/root.md", content);
    expect((await cache.read(sha, "docs/root.md"))?.content).toBe(content);
    expect(await readdir(directory)).toEqual([`${sha}.json`]);
    const raw = JSON.parse(await readFile(path.join(directory, `${sha}.json`), "utf8"));
    expect(raw.documents["docs/root.md"].title).toBe("docs/root.md");
    expect(raw).not.toHaveProperty("credential");
  });
  it("refuses mismatched SHA and corrupted bytes and cannot escape its directory", async () => {
    const { directory, cache } = await create();
    await expect(cache.write(blobSha("one"), "docs/root.md", "two")).rejects.toThrow("does not match");
    const sha = blobSha("one");
    await writeFile(path.join(directory, `${sha}.json`), JSON.stringify({ version: 1, content: "two", documents: {} }));
    expect(await cache.read(sha, "docs/root.md")).toBeNull();
    await expect(cache.read("../../secret", "docs/root.md")).rejects.toThrow("Invalid blob SHA");
  });
  it("enforces one disk bound under concurrent writes and supports SHA256 repositories", async () => {
    const { directory, cache } = await create(2300);
    await Promise.all(["a", "b", "c", "d"].map(letter => { const content = `# Title\n${letter.repeat(500)}`; return cache.write(blobSha(content), "docs/root.md", content); }));
    const files = await readdir(directory);
    const size = (await Promise.all(files.map(file => stat(path.join(directory, file))))).reduce((sum, item) => sum + item.size, 0);
    expect(size).toBeLessThanOrEqual(2300);
    expect(files.length).toBeLessThan(4);
    const content = "# sha256";
    await cache.write(blobSha(content, 64), "docs/root.md", content);
    expect((await cache.read(blobSha(content, 64), "docs/root.md"))?.content).toBe(content);
  });
  it("bounds validated parse reuse and separates current reference facts", async () => {
    const { cache } = await create(3000);
    const references = [{ path: "apps/test", exists: true, isDirectory: true }];
    const content = "---\nstatus: Ready\ncreated: 2026-10-06\nupdated: 2026-10-07\nsummary: Example.\ncomponents: [apps/test]\n---\n# Example\n## Deliverables\n- [ ] D1. " + "x".repeat(400);
    const first = blobSha(content);
    cache.validate(first, "docs/features/test/plan.md", content, references);
    expect(cache.readValidated(first, "docs/features/test/plan.md", references)?.progress).toEqual({ done: 0, total: 1 });
    expect(cache.readValidated(first, "docs/features/test/plan.md", [{ path: "apps/test", exists: false, isDirectory: false }])).toBeNull();
    const next = content.replace("# Example", "# Another example");
    cache.validate(blobSha(next), "docs/features/test/plan.md", next, references);
    expect(cache.readValidated(first, "docs/features/test/plan.md", references)).toBeNull();
    expect(cache.readValidated(blobSha(next), "docs/features/test/plan.md", references)?.title).toBe("Another example");
  });
});
