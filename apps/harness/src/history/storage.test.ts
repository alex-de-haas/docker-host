import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { HistoryShare } from "@hosty-sdk/app/history";
import { tmpdir } from "node:os";
import path from "node:path";

vi.mock("../persistence.js", async original => {
  const io = await original<typeof import("../persistence.js")>();
  return { ...io, durableWriteFile: vi.fn(io.durableWriteFile) };
});
import * as io from "../persistence.js";
import { HistoryStorage, type Change, type SourceConversation } from "./storage.js";
import { ExportCursors } from "./export-cursors.js";
import { corruptFirstEntry, withHistoryDatabase } from "./storage-test-support.js";

let root: string;
const stores: HistoryStorage[] = [];
const actual = await vi.importActual<typeof import("../persistence.js")>("../persistence.js");
function openStorage() {
  const storage = new HistoryStorage(root);
  stores.push(storage);
  return storage;
}
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "hosty-history-storage-")); });
afterEach(async () => {
  vi.mocked(io.durableWriteFile).mockReset().mockImplementation(actual.durableWriteFile);
  for (const storage of stores.splice(0)) storage.close();
  await rm(root, { recursive: true, force: true });
});
const provider = { appId: "source", installationId: "installation", key: "default" };
function source(id: string, text: string): SourceConversation {
  const ref = { id, provider };
  return { metadata: { ref, revision: "1", ownerUserId: "owner", title: text, createdAt: "2026-11-12T00:00:00Z", updatedAt: "2026-11-12T00:00:00Z", capabilities: [] },
    entries: [{ ref: { conversation: ref, id: "event-1" }, sequence: "1", revision: "1", createdAt: "2026-11-12T00:00:00Z", updatedAt: "2026-11-12T00:00:00Z", actor: { kind: "user", id: "owner" }, data: { kind: "message", role: "user", parts: [{ type: "text", text, format: "plain" }], state: "complete" } }], fingerprint: "a".repeat(64), acl: 3 };
}
async function fixture() {
  const storage = openStorage(), state = await storage.read();
  state.conversations.one = source("one", "first private payload"); state.conversations.two = source("two", "second private payload");
  state.sequence = 4; state.floor = 4;
  await storage.write(state); return { storage, state };
}
const recovery = { code: "history_recovery_required", status: 503 };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
async function legacyFixture(storage: HistoryStorage) {
  const conversations = { one: source("one", "first private payload"), two: source("two", "second private payload") };
  const directory = path.join(storage.root, "partitions");
  await mkdir(directory, { recursive: true });
  const partitions: Record<string, { hash: string; owner: string; revision: string; acl: number }> = {};
  for (const [id, conversation] of Object.entries(conversations)) {
    const raw = JSON.stringify({ version: 1, conversation });
    partitions[id] = { hash: sha256(raw), owner: conversation.metadata.ownerUserId, revision: conversation.metadata.revision, acl: conversation.acl };
    await writeFile(path.join(directory, `${sha256(raw)}.json`), raw);
  }
  const grant: HistoryShare = { id: "grant", ref: conversations.one.metadata.ref, revision: "1", ownerUserId: "owner",
    recipientUserIds: ["reader"], selection: { entryIds: ["event-1"] }, includeAttachments: false, extensions: [], label: null, expiresAt: null, state: "active" };
  const receipt = { principal: "manual:owner", user: "owner", requestId: "3ebeff2f-69ee-49c7-b044-2431e71932bd",
    fingerprint: sha256("request"), result: { requestId: "3ebeff2f-69ee-49c7-b044-2431e71932bd", grant, conversationRevision: "1" } };
  const changes: Change[] = [{ sequence: "5", at: "2026-11-12T00:00:00Z", owner: "owner", conversation: "one", revision: "1", type: "access_reset" }];
  const data = { floor: 4, sequence: 5, partitions, shares: [grant], receipts: [receipt], changes };
  const rawManifest = JSON.stringify({ version: 2, checksum: sha256(JSON.stringify(data)), data });
  await writeFile(path.join(storage.root, "manifest.json"), rawManifest);
  return { conversations, partitions, grant, receipt, changes, rawManifest };
}

it("imports a committed v2 history with its shares, request receipts, feed and cursor identity", async () => {
  const storage = openStorage(), old = await legacyFixture(storage);
  const oldCursor = await new ExportCursors(storage.root).issue("owner", "5");
  const expected = { conversations: old.conversations, shares: [old.grant], receipts: [old.receipt], changes: old.changes, sequence: 5, floor: 4, unavailable: [] };
  expect(await storage.read()).toMatchObject(expected);
  expect(await new ExportCursors(storage.root).read("owner", oldCursor)).toBe(5);
  for (const name of ["manifest.json", path.join("partitions", old.partitions.one!.hash + ".json")]) {
    await expect(readFile(path.join(storage.root, name))).rejects.toMatchObject({ code: "ENOENT" });
  }
  // Old copies restored after cutover cannot reset sharing rights or override SQL.
  await writeFile(path.join(storage.root, "manifest.json"), old.rawManifest);
  const state = await storage.read();
  state.shares[0]!.state = "revoked";
  await storage.write(state);
  storage.close();
  const next = await openStorage().read();
  expect(next.shares).toEqual([{ ...old.grant, state: "revoked" }]); expect(next.receipts).toEqual([old.receipt]);
  expect(next.conversations).toEqual(old.conversations);
});

it.each([false, true])("recovers a committed migration when marking SQLite ready is interrupted (marker published=%s)", async published => {
  const storage = openStorage(), old = await legacyFixture(storage);
  const marker = path.join(storage.root, "sqlite-authority");
  vi.mocked(io.durableWriteFile).mockImplementation(async (file, data) => {
    if (file !== marker) return actual.durableWriteFile(file, data);
    if (published) await actual.durableWriteFile(file, data);
    throw new io.DurableWriteError(file, new Error("interrupted migration"));
  });
  await expect(storage.read()).rejects.toMatchObject(recovery);
  expect(await readFile(path.join(storage.root, "manifest.json"), "utf8")).toBe(old.rawManifest);
  expect(withHistoryDatabase(storage.root, db => db.prepare("SELECT count(*) AS n FROM history_entries").get())).toEqual({ n: 2 });
  storage.close();
  vi.mocked(io.durableWriteFile).mockImplementation(actual.durableWriteFile);
  const restored = await openStorage().read();
  expect(restored).toMatchObject({ conversations: old.conversations, shares: [old.grant], receipts: [old.receipt], sequence: 5, changes: old.changes });
  await expect(readFile(path.join(storage.root, "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps the original repair files if an imported entry is damaged before SQLite is marked ready", async () => {
  const storage = openStorage(), old = await legacyFixture(storage);
  const marker = path.join(storage.root, "sqlite-authority");
  const manifest = path.join(storage.root, "manifest.json");
  const file = path.join(storage.root, "partitions", old.partitions.one!.hash + ".json");
  const original = await readFile(file);
  vi.mocked(io.durableWriteFile).mockImplementation(async (target, data) => {
    if (target === marker) throw new io.DurableWriteError(target, new Error("interrupted before publication"));
    await actual.durableWriteFile(target, data);
  });
  await expect(storage.read()).rejects.toMatchObject(recovery);
  storage.close();
  expect(await readFile(marker, "utf8")).toMatch(/^pending /);
  corruptFirstEntry(storage.root, "one");
  vi.mocked(io.durableWriteFile).mockImplementation(actual.durableWriteFile);

  const resumed = openStorage(), state = await resumed.read();
  expect(state.unavailable).toEqual(["one"]); expect(state.conversations.one).toBeUndefined();
  expect(state.conversations.two).toEqual(old.conversations.two);
  expect(await readFile(manifest, "utf8")).toBe(old.rawManifest);
  expect(await readFile(file)).toEqual(original);

  state.shares[0]!.state = "revoked";
  await resumed.write(state);
  resumed.close();
  const after = await openStorage().read();
  expect(after.shares).toEqual([{ ...old.grant, state: "revoked" }]); expect(after.receipts).toEqual([old.receipt]);
  expect(after.unavailable).toEqual(["one"]); expect(after.conversations.two).toEqual(old.conversations.two);
  expect(await readFile(manifest, "utf8")).toBe(old.rawManifest);
  expect(await readFile(file)).toEqual(original);
});

it("imports healthy conversations and retains recovery authority for a damaged v2 partition", async () => {
  const storage = openStorage(), old = await legacyFixture(storage);
  const file = path.join(storage.root, "partitions", old.partitions.one!.hash + ".json");
  const original = await readFile(file);
  await writeFile(file, "{malformed");
  expect(await storage.read()).toMatchObject({ conversations: { two: old.conversations.two }, unavailable: ["one"], shares: [old.grant] });
  storage.close();
  const next = await openStorage().read();
  expect(next.conversations.one).toBeUndefined(); expect(next.partitions!.one).toMatchObject({ owner: "owner", acl: 3, revision: "1" });
  expect(next.unavailable).toEqual(["one"]); expect(next.receipts).toEqual([old.receipt]);
  expect(await readFile(file, "utf8")).toBe("{malformed");
  await writeFile(file, original);
  const repaired = await openStorage().read();
  expect(repaired.conversations).toEqual(old.conversations); expect(repaired.unavailable).toEqual([]);
  expect(repaired.shares).toEqual([old.grant]); expect(repaired.receipts).toEqual([old.receipt]);
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps a damaged v2 file across an unrelated scoped write and removes it when its conversation is deleted", async () => {
  const storage = openStorage(), old = await legacyFixture(storage);
  const damagedFile = path.join(storage.root, "partitions", old.partitions.one!.hash + ".json");
  await writeFile(damagedFile, "corrupt private history");
  const sibling = await storage.read("two");
  sibling.conversations.two!.metadata.title = "healthy edit";
  await storage.write(sibling);
  expect(await readFile(damagedFile, "utf8")).toBe("corrupt private history");

  const damaged = await storage.read("one");
  expect(damaged.unavailable).toEqual(["one"]);
  expect(damaged.partitions!.one).toEqual(old.partitions.one);
  delete damaged.partitions!.one;
  damaged.unavailable = [];
  damaged.shares = [];
  await storage.write(damaged, { conversations: new Map([["one", "all"]]), shares: true });
  await expect(readFile(damagedFile)).rejects.toMatchObject({ code: "ENOENT" });
  withHistoryDatabase(storage.root, db => {
    expect(db.prepare("SELECT id FROM history_conversations WHERE id = 'one'").get()).toBeUndefined();
  });

  storage.close();
  const after = await openStorage().read();
  expect(Object.keys(after.conversations)).toEqual(["two"]);
  expect(after.conversations.two!.metadata.title).toBe("healthy edit");
  expect(after.unavailable).toEqual([]); expect(after.shares).toEqual([]); expect(after.receipts).toEqual([old.receipt]);
});

it("fails closed on a malformed v2 manifest before publishing a new database identity", async () => {
  const storage = openStorage(), old = await legacyFixture(storage);
  await writeFile(path.join(storage.root, "manifest.json"), old.rawManifest.replace('"floor":4', '"floor":3'));
  await expect(storage.read()).rejects.toMatchObject(recovery);
  expect(await readdir(storage.root)).not.toContain("sqlite-authority");
  expect(await readdir(path.join(storage.root, "partitions"))).toHaveLength(2);
});

it("isolates one corrupt stored conversation and preserves its authority during healthy writes", async () => {
  const { storage, state } = await fixture(), broken = state.partitions!.one!;
  corruptFirstEntry(storage.root, "one");
  const partial = await storage.read(); expect(partial.unavailable).toEqual(["one"]); expect(Object.keys(partial.conversations)).toEqual(["two"]);
  partial.conversations.two!.metadata.title = "healthy edit"; await storage.write(partial);
  const next = await openStorage().read(); expect(next.partitions!.one).toEqual(broken); expect(next.unavailable).toEqual(["one"]);
  expect(next.sequence).toBe(4); expect(next.conversations.two!.metadata.title).toBe("healthy edit");
});

it.each(["missing", "corrupt"])("refuses a %s SQLite file after cutover even if the old manifest reappears", async mode => {
  const storage = openStorage(), old = await legacyFixture(storage);
  await storage.read(); storage.close();
  await writeFile(path.join(storage.root, "manifest.json"), old.rawManifest);
  const file = path.join(storage.root, "history.sqlite");
  if (mode === "missing") await rm(file); else await writeFile(file, "damaged database");
  await expect(openStorage().read()).rejects.toMatchObject(recovery);
});

it("rejects a database paired with a different committed authority marker", async () => {
  const { storage } = await fixture();
  storage.close();
  const marker = path.join(storage.root, "sqlite-authority");
  const previous = await readFile(marker, "utf8");
  const other = previous.replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i, "b78fd199-51d6-4efb-8c03-234982f0ae94");
  expect(other).not.toBe(previous);
  await writeFile(marker, other);
  await expect(openStorage().read()).rejects.toMatchObject(recovery);
});

it.each([
  ["removed grant", "DELETE FROM history_shares"],
  ["changed owner", "UPDATE history_conversations SET owner = 'stranger' WHERE id = 'one'"],
  ["missing feed entry", "DELETE FROM history_changes"],
  ["removed request receipt", "DELETE FROM history_receipts"],
])("fails closed on damaged SQL authority (%s)", async (_case, sql) => {
  const storage = openStorage();
  await legacyFixture(storage); await storage.read();
  withHistoryDatabase(storage.root, db => db.exec(sql!));
  await expect(storage.read()).rejects.toMatchObject(recovery);
  await expect(openStorage().read()).rejects.toMatchObject(recovery);
});

it("rolls back a conversation edit and sequence advance when appending its change fails", async () => {
  const { storage, state } = await fixture();
  state.conversations.one!.metadata.title = "candidate title"; state.sequence = 5;
  state.changes.push({ sequence: "5", at: "2026-11-12T00:00:00Z", owner: "owner", conversation: "one", entry: "event-1", revision: "2", type: "upsert" });
  withHistoryDatabase(storage.root, db => db.exec("CREATE TRIGGER interrupt_write BEFORE INSERT ON history_changes BEGIN SELECT RAISE(ABORT, 'simulated failure'); END"));
  await expect(storage.write(state)).rejects.toMatchObject(recovery);
  storage.close();
  const restarted = openStorage();
  const original = await restarted.read();
  expect(original.conversations.one!.metadata.title).toBe("first private payload");
  expect(original.sequence).toBe(4); expect(original.changes).toEqual([]);
  withHistoryDatabase(storage.root, db => db.exec("DROP TRIGGER interrupt_write"));
  original.conversations.one!.metadata.title = "recovered";
  await restarted.write(original);
  expect((await openStorage().read()).conversations.one!.metadata.title).toBe("recovered");
});
it("starts a fresh format without importing legacy transcripts, access grants or cursor identity", async () => {
  const old = path.join(root, "conversation-history"); await mkdir(old);
  await writeFile(path.join(old, "state.json"), "legacy inaccessible private payload");
  const oldCursor = await new ExportCursors(old).issue("scope", "4");
  const storage = openStorage(), state = await storage.read();
  expect(state.conversations).toEqual({}); expect(state.shares).toEqual([]); expect(state.sequence).toBe(0);
  const cursors = new ExportCursors(storage.root); await expect(cursors.read("scope", oldCursor)).rejects.toMatchObject({ code: "rescan_required" });
  const cursor = await cursors.issue("scope", "0"); expect(await new ExportCursors(storage.root).read("scope", cursor)).toBe(0);
});
it("refuses to initialize over interrupted publication evidence", async () => {
  const storage = openStorage(); await mkdir(storage.root); await writeFile(path.join(storage.root, "manifest.json.interrupted.tmp"), "candidate");
  await expect(storage.read()).rejects.toMatchObject({ code: "history_recovery_required" });
});
