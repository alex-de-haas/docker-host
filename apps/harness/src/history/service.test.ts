import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { SessionStore, type SessionRecord, type StoredEvent } from "../sessions/store.js";
import { corruptFirstEntry, withHistoryDatabase } from "./storage-test-support.js";
import { HistoryService, type HistoryActor } from "./service.js";
import type { HistoryShareCreate } from "@hosty-sdk/app/history";

const provider = { appId: "unrelated.harness.installation", installationId: "installation-one", key: "default" };
const owner: HistoryActor = { userId: "owner", principalId: "manual:owner", hostRole: "host.admin" };
const recipient: HistoryActor = { userId: "recipient", principalId: "oauth:recipient", hostRole: "host.admin" };
let root: string, sessions: SessionStore, history: HistoryService, now: number, record: SessionRecord;
const ref = () => ({ provider, id: record.id });
const entry = (seq: number) => ({ conversation: ref(), id: `event-${seq}` });
const event = async (seq: number, type: string, data: Record<string, unknown>) => sessions.appendEvent(record.id, { seq, type, ts: new Date(now + seq).toISOString(), ...data });
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "hosty-history-")); now = Date.parse("2026-10-31T12:00:00Z");
  sessions = new SessionStore(root); history = new HistoryService(sessions, provider, () => now);
  record = { id: randomUUID(), createdBy: owner.userId, title: "Private title", context: null, status: "idle", createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), harnessSessionId: "secret-native", lastEventSeq: 0 };
  await sessions.createSession(record); await event(1, "user_message", { text: "public needle", attachments: ["private.txt"] });
  await event(2, "user_message", { text: "unselected secret" });
});
afterEach(async () => {
  history.close();
  await history.storage.locked(async () => {});
  await rm(root, { recursive: true, force: true });
});
const share = async (extra: Partial<HistoryShareCreate> = {}) => history.share(owner, { ref: ref(), requestId: randomUUID(), expectedRevision: (await history.conversation(owner, ref())).revision,
  selection: { entryIds: [entry(1).id] }, recipientUserIds: [recipient.userId], includeAttachments: false, ...extra });

it("keeps legacy continuations usable and puts new pages only in cache", async () => {
  const original = await history.read(owner, { conversation: ref(), limit: 1 });
  history.close();
  const cache = path.join(root, "cache");
  sessions = new SessionStore(root, cache);
  history = new HistoryService(sessions, provider, () => now);
  const continued = await history.read(owner, { conversation: ref(), limit: 1, cursor: original.nextCursor! });
  expect(continued.entries[0]!.ref.id).toBe("event-2");
  const fresh = await history.read(owner, { conversation: ref(), limit: 1 });
  expect(await readdir(history.storage.snapshotRoot)).toContain(`snapshot-${fresh.snapshotId}.json`);
  expect(await readdir(history.storage.root)).not.toContain(`snapshot-${fresh.snapshotId}.json`);
  await rm(cache, { recursive: true });
  await expect(history.read(owner, { conversation: ref(), limit: 1, cursor: fresh.nextCursor! }))
    .rejects.toMatchObject({ code: "cursor_expired" });
  expect((await history.get(owner, { entry: entry(1) })).data.kind).toBe("message");
  now += 900001;
  await history.read(owner, { conversation: ref(), limit: 1 });
  expect(await readdir(history.storage.root)).not.toContain(`snapshot-${original.snapshotId}.json`);
});

it("binds history reads to the exact implementation while preserving existing static references", async () => {
  await expect(history.conversation(owner, { ...ref(), provider: { ...provider, implementationId: "different" } }))
    .rejects.toMatchObject({ status: 404 });
  expect(await history.conversation(owner, { ...ref(), provider: { ...provider, implementationId: null } }))
    .toEqual(await history.conversation(owner, ref()));
});

it("reads and rechecks one conversation without scanning unrelated transcripts", async () => {
  const other = { ...record, id: randomUUID(), title: "Unrelated conversation" };
  await sessions.createSession(other);
  const inventory = vi.spyOn(sessions, "listRecordInventory");
  const events = vi.spyOn(sessions, "readEvents");
  try {
    const first = await history.read(owner, { conversation: ref(), limit: 1 });
    const second = await history.read(owner, { conversation: ref(), limit: 1, cursor: first.nextCursor! });
    const single = await history.get(owner, { entry: entry(2) });
    const delivered: string[] = [];
    await history.deliver(owner, first, () => { delivered.push(first.entries[0]!.ref.id); });
    await history.deliver(owner, second, () => { delivered.push(second.entries[0]!.ref.id); });
    await history.deliver(owner, single, () => { delivered.push(single.ref.id); });
    expect(delivered).toEqual(["event-1", "event-2", "event-2"]);
    expect(second.nextCursor).toBeNull();
    expect(inventory).not.toHaveBeenCalled();
    expect(events.mock.calls.map(([id]) => id)).not.toContain(other.id);
  } finally {
    inventory.mockRestore();
    events.mockRestore();
  }
});

it("keeps other administrators out and excludes native state, tool inputs and account diagnostics", async () => {
  await expect(history.get(recipient, { entry: entry(1) })).rejects.toMatchObject({ code: "not_found", status: 404 });
  await expect(history.get({ ...owner, hostRole: "host.user" }, { entry: entry(1) })).rejects.toMatchObject({ status: 403 });
  await event(3, "tool_use", { toolName: "setup", toolUseId: "call-1", input: { password: "never-export" } });
  await event(4, "provider_usage", { accountToken: "never-export" });
  await event(5, "tool_result", { toolUseId: "call-1", output: "public output", status: "completed", truncated: true });
  const page = await history.read(owner, { conversation: ref() });
  expect(page.entries.map(e => e.data.kind)).toEqual(["message", "message", "tool_call", "tool_result"]);
  expect(page.entries[2]!.data).toMatchObject({ input: null, disclosure: "redacted" });
  expect(page.entries[3]!.data).toMatchObject({ disclosure: "truncated" });
  expect(JSON.stringify(page)).not.toContain("never-export"); expect(JSON.stringify(page)).not.toContain("secret-native");
  expect(page.coverage.state).toBe("partial");
});

it("retains native command outcomes when output is absent and shares metadata with explicit disclosure", async () => {
  const name = "hosty.harness/command-result";
  await event(3, "tool_use", { toolName: "Command", toolUseId: "test-1", input: { command: "private-input" } });
  await event(4, "command_result", { toolUseId: "test-1", status: "failed", exitCode: 2, durationMs: 16,
    summary: "1 failed", stderr: "private-detail" });
  await event(5, "tool_result", { toolUseId: "test-1", status: "failed", output: "null" });
  await event(6, "command_result", { toolUseId: "test-2", status: "unknown", summary: "private-summary" });
  const page = await history.read(owner, { conversation: ref() });
  expect(page.entries.filter(e => e.data.kind === "tool_result")).toHaveLength(1);
  expect((await history.get(owner, { entry: entry(4) })).data).toEqual({ kind: "extension", name, version: 1,
    payload: { callId: "test-1", status: "failed", exitCode: 2, durationMs: 16, summary: "1 failed" },
    fallbackText: "Command failed (exit code 2)", disclosure: "complete" });
  expect((await history.get(owner, { entry: entry(6) })).data).toMatchObject({ payload: { callId: "test-2", status: "unknown" } });
  expect(JSON.stringify(page)).not.toMatch(/private-input|private-detail|private-summary/);
  await share({ selection: { entryIds: [entry(4).id] } });
  await expect(history.get(recipient, { entry: entry(4) })).rejects.toMatchObject({ code: "not_found" });
  await share({ selection: { entryIds: [entry(4).id] }, extensions: [name] });
  expect((await history.get(recipient, { entry: entry(4) })).data).toMatchObject({ name, payload: { exitCode: 2 } });
});

it("retains suggestion choices in owned exports and shares them only with explicit extension disclosure", async () => {
  await event(3, "prompt_suggestion_created", { suggestionId: "suggestion", sessionId: record.id, userId: owner.userId,
    attemptId: "native-attempt", answerSeq: 2, text: "Review <script>literally</script>", contextKey: "private-context" });
  const initial = await history.read(owner, { conversation: ref() });
  expect(initial.entries.at(-1)?.data).toMatchObject({ kind: "extension", payload: { state: "available" } });
  await share({ selection: { entryIds: [entry(3).id] } });
  await expect(history.get(recipient, { entry: entry(3) })).rejects.toMatchObject({ code: "not_found" });
  const declaration = history.capabilities.extensions.find(extension => extension.name === "hosty.harness/prompt-suggestion");
  expect(declaration).toMatchObject({ version: 1, schema: { type: "object", required: ["suggestionId", "text", "state"] } });
  expect(declaration).toMatchObject({ schema: { properties: { state: { enum: ["available", "selected-for-draft", "dismissed", "superseded"] } } } });
  expect(declaration).not.toHaveProperty("schema.properties.expiresAt");
  expect(initial.entries.at(-1)?.data).not.toHaveProperty("payload.expiresAt");
  expect(initial.entries.at(-1)?.data).toMatchObject({ name: declaration!.name, version: declaration!.version });
  await share({ selection: { entryIds: [entry(3).id] }, extensions: [declaration!.name] });
  expect((await history.get(recipient, { entry: entry(3) })).data).toMatchObject({ kind: "extension", fallbackText: expect.stringContaining("Review <script>literally</script>") });
  await event(4, "prompt_suggestion_resolved", { suggestionId: "suggestion", state: "selected-for-draft", requestId: randomUUID(), expectedRevision: 1 });
  const chosen = await history.get(owner, { entry: entry(3) });
  expect(chosen.revision).not.toBe(initial.entries.at(-1)?.revision);
  expect(chosen.data).toMatchObject({ kind: "extension", payload: { state: "selected-for-draft" }, fallbackText: expect.stringContaining("Selected for draft") });
  const invocation = { ...owner, version: 2 as const, callerAppId: null, callerInstallation: null, kind: "conversation-history" as const,
    key: provider.key, operation: "exports.snapshot", resourceIds: [], export: { grantId: "approved", revision: "1", ownerUserId: owner.userId, provider, conversationIds: [record.id] } };
  const snapshot = await history.export(invocation, { scope: invocation.export }, false);
  expect("entries" in snapshot && snapshot.entries.filter(entry => entry.data.kind === "extension")).toEqual([chosen]);
  expect(JSON.stringify(snapshot)).not.toContain("private-context"); expect(JSON.stringify(snapshot)).not.toContain("native-attempt");
});

it("exports attachment display names without changing their resolvable stored identity", async () => {
  await event(3, "user_message", { text: "queued", attachments: ["q-uuid-original.txt"], attachmentDisplayNames: { "q-uuid-original.txt": "original.txt" } });
  expect((await history.get(owner, { entry: entry(3) })).data).toMatchObject({ kind: "message", parts: [expect.anything(), { type: "attachment", attachmentId: "q-uuid-original.txt", name: "original.txt", revision: "3", mediaType: "application/octet-stream" }] });
});

it("shares only selected live entries without adjacent text, private title, attachments or private activity", async () => {
  await share();
  const initial = await history.conversation(recipient, ref());
  expect(initial.title).toBe("Shared conversation"); expect(initial.nativeSessions).toBeUndefined();
  const read = await history.read(recipient, { conversation: ref() });
  expect(read.entries).toHaveLength(1);
  expect(read.entries[0]!.data).toMatchObject({ parts: [{ type: "text", text: "public needle", format: "plain" }] });
  await expect(history.get(recipient, { entry: entry(2) })).rejects.toMatchObject({ code: "not_found" });
  expect((await history.search(recipient, { provider, q: "unselected" })).hits).toEqual([]);
  await event(3, "user_message", { text: "new private activity" });
  expect(await history.conversation(recipient, ref())).toEqual(initial);
  expect((await history.read(recipient, { conversation: ref() })).highWater).toBe(read.highWater);
  await expect(history.share(recipient, { ref: ref(), requestId: randomUUID(), expectedRevision: initial.revision, selection: { includeFutureEntries: true }, recipientUserIds: ["third"], includeAttachments: false })).rejects.toMatchObject({ status: 403 });
});

it("supports explicit future-inclusive sharing and exact replay across restart without repeating mutations", async () => {
  const request: HistoryShareCreate = { ref: ref(), requestId: randomUUID(), expectedRevision: (await history.conversation(owner, ref())).revision, selection: { includeFutureEntries: true }, recipientUserIds: [recipient.userId], includeAttachments: true, label: "Shared work" };
  const receipt = await history.share(owner, request);
  history.close(); history = new HistoryService(sessions, provider, () => now);
  expect(await history.share(owner, request)).toEqual(receipt);
  expect((await history.shares(owner, ref())).shares).toHaveLength(1);
  await expect(history.share(owner, { ...request, label: "changed" })).rejects.toMatchObject({ code: "request_conflict" });
  await event(3, "user_message", { text: "future entry" });
  expect((await history.get(recipient, { entry: entry(3) })).data).toMatchObject({ kind: "message" });
  expect((await history.conversation(recipient, ref())).title).toBe("Shared work");
});

it("binds snapshot cursors to principal/query/lifetime and rechecks revocation before returning bytes", async () => {
  const grant = await share({ selection: { includeFutureEntries: true } });
  const first = await history.read(recipient, { conversation: ref(), limit: 1 }); expect(first.nextCursor).not.toBeNull();
  const query = { conversation: ref(), limit: 1, cursor: first.nextCursor! };
  const second = await history.read(recipient, query); expect(second.entries[0]!.ref.id).toBe("event-2");
  expect(await history.read(recipient, query)).toEqual(second);
  await expect(history.read({ ...recipient, principalId: "other-client" }, query)).rejects.toMatchObject({ code: "cursor_expired" });
  await expect(history.read(recipient, { ...query, limit: 2 })).rejects.toMatchObject({ code: "cursor_expired" });
  await history.share(owner, { ref: ref(), grantId: grant.grant.id, requestId: randomUUID(), expectedRevision: (await history.conversation(owner, ref())).revision }, true);
  await expect(history.read(recipient, query)).rejects.toMatchObject({ code: "not_found" });
  expect((await history.search(recipient, { provider, q: "needle" })).hits).toEqual([]);
  const own = await history.read(owner, { conversation: ref(), limit: 1 }); now += 900001;
  await expect(history.read(owner, { conversation: ref(), limit: 1, cursor: own.nextCursor! })).rejects.toMatchObject({ code: "cursor_expired" });
});

it("removes deleted source payloads from the projection and all snapshots without waiting for another reader", async () => {
  await history.read(owner, { conversation: ref(), limit: 1 });
  expect((await readdir(history.storage.root)).some(f => f.startsWith("snapshot-"))).toBe(true);
  await sessions.deleteSession(record.id);
  for (const name of await readdir(history.storage.root, { recursive: true })) {
    if (!name.endsWith(".json")) continue;
    const text = await readFile(path.join(history.storage.root, name), "utf8");
    expect(text).not.toContain("public needle"); expect(text).not.toContain("unselected secret");
  }
  withHistoryDatabase(history.storage.root, db => {
    expect(db.prepare("SELECT body FROM history_entries WHERE conversation = ?").all(record.id)).toEqual([]);
    const tombstones = db.prepare("SELECT body FROM history_changes").all();
    expect(JSON.stringify(tombstones)).not.toContain("public needle"); expect(JSON.stringify(tombstones)).not.toContain("unselected secret");
  });
  const state = await history.storage.read(); expect(state.changes.filter(c => c.type === "delete")).toHaveLength(2);
  expect(state.changes.every(c => !("payload" in c))).toBe(true);
  await expect(history.get(owner, { entry: entry(1) })).rejects.toMatchObject({ code: "not_found" });
});

it("appends one message without rewriting existing entries, feed items, shares or receipts", async () => {
  await share();
  const before = await history.storage.read();
  const initialSequence = before.sequence;
  withHistoryDatabase(history.storage.root, db => {
    db.exec("CREATE TABLE history_write_trace (name TEXT, op TEXT)");
    const watched = [
      { table: "history_entries", match: (row: string) => `${row}.id IN ('event-1','event-2')` },
      { table: "history_changes", match: (row: string) => `${row}.sequence <= ${initialSequence}` },
      { table: "history_shares", match: () => "1" },
      { table: "history_receipts", match: () => "1" },
    ];
    for (const { table, match } of watched) for (const op of ["UPDATE", "INSERT", "DELETE"]) {
      const row = op === "INSERT" ? "NEW" : "OLD";
      db.exec(`CREATE TRIGGER trace_${table}_${op} AFTER ${op} ON ${table} WHEN ${match(row)}
        BEGIN INSERT INTO history_write_trace VALUES ('${table}','${op}'); END`);
    }
  });
  await event(3, "user_message", { text: "one more message" });
  await sessions.settleObservers();
  expect(await history.get(owner, { entry: entry(3) })).toMatchObject({ ref: entry(3) });
  withHistoryDatabase(history.storage.root, db => {
    expect(db.prepare("SELECT name, op FROM history_write_trace").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM history_entries WHERE conversation = ? ORDER BY position").all(record.id)).toEqual([
      { id: "event-1" }, { id: "event-2" }, { id: "event-3" },
    ]);
    expect(db.prepare("SELECT sequence FROM history_changes WHERE sequence > ?").all(initialSequence)).toEqual([{ sequence: initialSequence + 1 }]);
  });
  expect(await readdir(history.storage.root)).not.toContain("manifest.json");
});

it("keeps entry ordering identity while a streamed entry revision advances and normalizes literal source search", async () => {
  await event(3, "assistant_text", { text: "Straße " });
  const first = await history.get(owner, { entry: entry(3) });
  await event(4, "assistant_text", { text: "Σίσυφος" });
  const next = await history.get(owner, { entry: entry(3) });
  expect(next.sequence).toBe(first.sequence); expect(BigInt(next.revision)).toBeGreaterThan(BigInt(first.revision));
  await expect(history.get(owner, { entry: entry(3), expectedRevision: first.revision })).rejects.toMatchObject({ code: "revision_conflict" });
  const hits = await history.search(owner, { provider, q: "ＳＴＲＡＳＳＥ" }); expect(hits.hits).toHaveLength(1);
  expect(hits.hits[0]!.entry).toEqual(entry(3));
  expect((await history.search(owner, { provider, q: ".*" })).hits).toHaveLength(0);
});

it("admits one of two conflicting share revisions and treats decimal null options from Core as omitted", async () => {
  const request: HistoryShareCreate = { ref: ref(), requestId: randomUUID(), expectedRevision: (await history.conversation(owner, ref())).revision,
    selection: { includeFutureEntries: true }, recipientUserIds: [recipient.userId], includeAttachments: false };
  const results = await Promise.allSettled([history.share(owner, request), history.share(owner, { ...request, requestId: randomUUID() })]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "revision_conflict" } });
  expect((await history.list(owner, { provider, title: null, cursor: null, limit: 50 } as unknown as Parameters<HistoryService["list"]>[1])).conversations).toHaveLength(1);
  expect((await history.read(owner, { conversation: ref(), kinds: null } as unknown as Parameters<HistoryService["read"]>[1])).entries).toHaveLength(2);
});

it("checks current attachment disclosure and file revision, refuses links and bounds source ranges", async () => {
  const { writeFile, symlink, unlink } = await import("node:fs/promises");
  await sessions.settleObservers(); history.close(); sessions = new SessionStore(root, path.join(root, "cache")); history = new HistoryService(sessions, provider, () => now);
  await sessions.ensureWorkspace(record.id);
  const file = sessions.attachmentPath(record.id, "private.txt")!; await writeFile(file, "attachment text");
  const current = await history.get(owner, { entry: entry(1) });
  const part = current.data.kind === "message" ? current.data.parts.find(p => p.type === "attachment")! : undefined;
  expect(part?.type).toBe("attachment"); if (part?.type !== "attachment") throw new Error("Missing attachment");
  const input = { entry: entry(1), attachmentId: "private.txt", revision: part.revision };
  expect(await history.attachment(owner, input)).toMatchObject({ name: "private.txt", sizeBytes: 15 });
  expect((await history.attachment(owner, { ...input, offset: 0, length: 10 }, true)).toString()).toBe("attachment");
  await expect(history.attachment(owner, { ...input, offset: 0, length: 1024 * 1024 + 1 }, true)).rejects.toMatchObject({ code: "invalid_range" });
  await share(); await expect(history.attachment(recipient, input)).rejects.toMatchObject({ code: "not_found" });
  await writeFile(file, "changed"); await expect(history.attachment(owner, input)).rejects.toMatchObject({ code: "not_found" });
  await unlink(file); await writeFile(path.join(root, "outside.txt"), "outside secret"); await symlink(path.join(root, "outside.txt"), file);
  const absent = await history.get(owner, { entry: entry(1) });
  const absentPart = absent.data.kind === "message" ? absent.data.parts.find(p => p.type === "attachment") : undefined;
  await expect(history.attachment(owner, { ...input, revision: absentPart?.type === "attachment" ? absentPart.revision : "1" })).rejects.toMatchObject({ code: "not_found" });
});

it("exports only an approved owned partition and supplies deletion changes without retaining old payloads", async () => {
  const invocation = { ...owner, version: 2 as const, callerAppId: null, callerInstallation: null, kind: "conversation-history" as const,
    key: provider.key, operation: "exports.snapshot", resourceIds: [], export: { grantId: "approved", revision: "1", ownerUserId: owner.userId, provider, conversationIds: [record.id] } };
  const snapshot = await history.export(invocation, { scope: invocation.export }, false);
  expect("entries" in snapshot && snapshot.entries).toHaveLength(2);
  if (!("changeCursor" in snapshot)) throw new Error("Missing snapshot");
  await event(3, "assistant_text", { text: "will be deleted" });
  await sessions.deleteSession(record.id);
  const changes = await history.export({ ...invocation, operation: "exports.changes" }, { scope: invocation.export, cursor: snapshot.changeCursor }, true);
  expect("changes" in changes && changes.changes.some(c => c.type === "delete")).toBe(true);
  let delivered = false; await history.deliver(owner, changes, () => { delivered = true; }); expect(delivered).toBe(true);
  expect(JSON.stringify(changes)).not.toContain("will be deleted");
  expect(JSON.stringify(changes)).not.toContain("public needle");
  await expect(history.export(invocation, { scope: { ...invocation.export, conversationIds: null } }, false)).rejects.toMatchObject({ code: "permission_denied" });
  const unapproved = { ...invocation, export: null };
  await expect(history.export(unapproved, { scope: invocation.export }, false)).rejects.toMatchObject({ code: "permission_denied" });
});

it("does not export shared-to-me history and preserves stable cursor binding across consent revision acknowledgements", async () => {
  await share({ selection: { includeFutureEntries: true } });
  const invocation = { ...recipient, version: 2 as const, callerAppId: null, callerInstallation: null, kind: "conversation-history" as const,
    key: provider.key, operation: "exports.snapshot", resourceIds: [], export: { grantId: "recipient-approved", revision: "1", ownerUserId: recipient.userId, provider, conversationIds: null } };
  const snapshot = await history.export(invocation, { scope: invocation.export }, false);
  expect("entries" in snapshot && snapshot.entries).toEqual([]);
  if (!("changeCursor" in snapshot)) throw new Error("Missing snapshot");
  const next = { ...invocation, export: { ...invocation.export, revision: "2" } };
  expect(await history.export(next, { scope: next.export, cursor: snapshot.changeCursor }, true)).toMatchObject({ changes: [] });
  await expect(history.export({ ...next, principalId: "another-consumer" }, { scope: next.export, cursor: snapshot.changeCursor }, true)).rejects.toMatchObject({ code: "rescan_required" });
});

it("returns an explicit rescan after a retained change gap instead of pretending the old index is current", async () => {
  const invocation = { ...owner, version: 2 as const, callerAppId: null, callerInstallation: null, kind: "conversation-history" as const,
    key: provider.key, operation: "exports.snapshot", resourceIds: [], export: { grantId: "approved", revision: "1", ownerUserId: owner.userId, provider, conversationIds: null } };
  const snapshot = await history.export(invocation, { scope: invocation.export }, false);
  if (!("changeCursor" in snapshot)) throw new Error("Missing snapshot");
  await event(3, "user_message", { text: "later" }); await sessions.settleObservers(); now += 8 * 86400000;
  await expect(history.export(invocation, { scope: invocation.export, cursor: snapshot.changeCursor }, true)).rejects.toMatchObject({ code: "rescan_required" });
});


it("scopes live notifications to visible entry IDs and rechecks sharing on reconnect", async () => {
  const grant = await share();
  const first = await history.notifications(recipient, { conversation: ref(), waitSeconds: 0 });
  expect(first.rescanRequired).toBe(true);
  await event(3, "user_message", { text: "private new message" });
  const hidden = await history.notifications(recipient, { conversation: ref(), cursor: first.cursor, waitSeconds: 0 });
  expect(hidden.changes).toEqual([]); expect(hidden.revision).toBe(first.revision);
  expect(hidden.rescanRequired).toBe(false);
  const another = await history.notifications({ ...recipient, principalId: "another-client" }, { conversation: ref(), cursor: hidden.cursor, waitSeconds: 0 });
  expect(another.rescanRequired).toBe(true);
  await history.share(owner, { ref: ref(), grantId: grant.grant.id, requestId: randomUUID(), expectedRevision: (await history.conversation(owner, ref())).revision }, true);
  await expect(history.notifications(recipient, { conversation: ref(), cursor: hidden.cursor, waitSeconds: 0 })).rejects.toMatchObject({ code: "not_found" });
});

it("wakes a bounded live wait on source writes and serves no transcript in notification data", async () => {
  const first = await history.notifications(owner, { conversation: ref(), waitSeconds: 0 });
  const waiting = history.notifications(owner, { conversation: ref(), cursor: first.cursor, waitSeconds: 20 });
  await event(3, "user_message", { text: "new text stays at source" });
  const change = await waiting;
  expect(change.changes).toEqual([{ type: "upsert", entryId: "event-3", revision: "1" }]);
  expect(JSON.stringify(change)).not.toContain("new text stays at source");
  let delivered = false; await history.deliver(owner, change, () => { delivered = true; }); expect(delivered).toBe(true);
});

it("invalidates shared continuations and pending delivery when overlapping disclosure expires", async () => {
  await event(3, "user_message", { text: "later shared needle", attachments: ["private.txt"] });
  await share({ selection: { includeFutureEntries: true } });
  await share({ selection: { includeFutureEntries: true }, includeAttachments: true, expiresAt: new Date(now + 1000).toISOString(), label: "Temporary attachment access" });
  const first = await history.read(recipient, { conversation: ref(), limit: 1 });
  expect(first.nextCursor).toBeTruthy();
  const pending = await history.get(recipient, { entry: entry(3) });
  expect(pending.data).toMatchObject({ kind: "message", parts: expect.arrayContaining([expect.objectContaining({ type: "attachment" })]) });
  now += 1001;
  await expect(history.read(recipient, { conversation: ref(), limit: 1, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "cursor_expired" });
  let delivered = false;
  await expect(history.deliver(recipient, pending, () => { delivered = true; })).rejects.toMatchObject({ code: "revision_conflict" });
  expect(delivered).toBe(false);
  const current = await history.get(recipient, { entry: entry(3) });
  expect(current.data).toMatchObject({ kind: "message", parts: [{ type: "text", text: "later shared needle" }] });
  await history.deliver(recipient, current, () => { delivered = true; }); expect(delivered).toBe(true);
});

it.each([false, true])("requires a notification rescan after overlapping disclosure expires (attachments=%s)", async attachments => {
  await share();
  await share({ selection: { entryIds: [entry(attachments ? 1 : 2).id] }, includeAttachments: attachments, expiresAt: new Date(now + 1000).toISOString() });
  const first = await history.notifications(recipient, { conversation: ref(), waitSeconds: 0 });
  now += 1001;
  const changed = await history.notifications(recipient, { conversation: ref(), cursor: first.cursor, waitSeconds: 0 });
  expect(changed).toMatchObject({ changes: [], rescanRequired: true });
  const continued = await history.notifications(recipient, { conversation: ref(), cursor: changed.cursor, waitSeconds: 0 });
  expect(continued).toMatchObject({ changes: [], rescanRequired: false });
  const current = await history.read(recipient, { conversation: ref() });
  expect(current.entries.map(e => e.ref.id)).toEqual([entry(1).id]);
  expect(JSON.stringify(current)).not.toContain('"type":"attachment"');
});


it("keeps healthy conversations and global receipts available when one committed shard is corrupt", async () => {
  const receipt = await share();
  const second = { ...record, id: randomUUID(), title: "Healthy second" }; await sessions.createSession(second);
  await sessions.appendEvent(second.id, { seq: 1, type: "user_message", ts: new Date(now).toISOString(), text: "healthy transcript" });
  const state = await history.storage.read(), broken = state.partitions![record.id]!;
  corruptFirstEntry(history.storage.root, record.id);
  history.close(); history = new HistoryService(sessions, provider, () => now);
  const page = await history.list(owner, { provider });
  expect(page.conversations.map(value => value.ref.id)).toEqual([second.id]);
  expect(page.coverage.reasons).toContain("Some source history requires storage recovery and is omitted.");
  await expect(history.read(owner, { conversation: ref() })).rejects.toMatchObject({ code: "history_recovery_required", status: 503 });
  await expect(history.read(recipient, { conversation: ref() })).rejects.toMatchObject({ code: "history_recovery_required", status: 503 });
  await expect(history.read({ ...recipient, userId: "unrelated" }, { conversation: ref() })).rejects.toMatchObject({ code: "not_found" });
  await sessions.appendEvent(second.id, { seq: 2, type: "user_message", ts: new Date(now).toISOString(), text: "healthy update" });
  const next = await history.storage.read(); expect(next.partitions![record.id]).toEqual(broken);
  expect(next.receipts[0]!.result).toEqual(receipt); expect(next.shares).toHaveLength(1);
  expect(next.changes.filter(change => change.conversation === record.id && change.type === "access_reset")).toHaveLength(1);
});

it("does not infer deletion or revoke sharing from a corrupt source record", async () => {
  const grant = await share(), before = await history.storage.read();
  const snapshot = await history.read(owner, { conversation: ref() });
  await writeFile(path.join(root, "sessions", record.id, "record.json"), "\0".repeat(100));
  expect((await history.list(owner, { provider })).conversations).toEqual([]);
  const next = await history.storage.read(); expect(next.shares[0]!.id).toBe(grant.grant.id);
  expect(next.sequence).toBe(before.sequence); expect(next.partitions![record.id]).toEqual(before.partitions![record.id]);
  await expect(history.get(owner, { entry: entry(1) })).rejects.toMatchObject({ code: "history_recovery_required" });
  let delivered = false;
  await expect(history.deliver(owner, snapshot, () => { delivered = true; })).rejects.toMatchObject({ code: "history_recovery_required" });
  await rm(path.join(root, "sessions", record.id, "record.json"));
  await expect(history.deliver(owner, snapshot, () => { delivered = true; })).rejects.toMatchObject({ code: "history_recovery_required" });
  expect(delivered).toBe(false);
});

it("isolates malformed query snapshots and expires their continuations without blocking source deletion", async () => {
  const first = await history.read(owner, { conversation: ref(), limit: 1 });
  await writeFile(path.join(history.storage.root, `snapshot-${first.snapshotId}.json`), "{broken");
  await expect(history.read(owner, { conversation: ref(), limit: 1, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "cursor_expired" });
  expect((await history.read(owner, { conversation: ref() })).entries).toHaveLength(2);
  const bad = path.join(history.storage.root, `snapshot-${"0".repeat(32)}.json`); await writeFile(bad, "\0");
  await sessions.deleteSession(record.id); expect((await history.storage.read()).conversations).toEqual({});
  await expect(readFile(bad)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains one global sharing request namespace across conversation partitions and restart", async () => {
  const requestId = randomUUID(); await share({ requestId });
  const second = { ...record, id: randomUUID(), title: "Second" }; await sessions.createSession(second);
  const secondRef = { provider, id: second.id }, revision = (await history.conversation(owner, secondRef)).revision;
  history.close(); history = new HistoryService(sessions, provider, () => now);
  await expect(history.share(owner, { ref: secondRef, requestId, expectedRevision: revision, selection: { includeFutureEntries: true }, recipientUserIds: [recipient.userId], includeAttachments: false })).rejects.toMatchObject({ code: "request_conflict" });
  expect((await history.storage.read()).receipts).toHaveLength(1);
});

it("serves accepted attachment generations after cache removal and preserves earlier same-name bytes", async () => {
  const bytes = [Buffer.from("original accepted bytes"), Buffer.from("second accepted bytes")];
  const digests = bytes.map(value => createHash("sha256").update(value).digest("hex"));
  const directory = path.join(sessions.messageQueueDirectory(record.id), "files"); await mkdir(directory, { recursive: true });
  for (const [index, digest] of digests.entries()) await writeFile(path.join(directory, digest), bytes[index]!);
  const saved = (await sessions.readRecord(record.id))!;
  saved.sourceAttachments = digests.map((digest, index) => ({ id: `file-${index}`, name: "same.txt", digest, size: bytes[index]!.length }));
  await sessions.saveRecord(saved);
  await event(3, "user_message", { text: "first", attachments: ["same.txt"], attachmentDigests: { "same.txt": digests[0] } });
  await event(4, "user_message", { text: "second", attachments: ["same.txt"], attachmentDigests: { "same.txt": digests[1] } });
  history.close(); history = new HistoryService(new SessionStore(root), provider, () => now);
  for (const [index, digest] of digests.entries()) {
    const revision = BigInt("0x" + digest.slice(0, 32)).toString();
    const input = { entry: entry(index + 3), attachmentId: "same.txt", revision };
    expect(await history.attachment(owner, input)).toMatchObject({ revision, sizeBytes: bytes[index]!.length });
    expect(await history.attachment(owner, { ...input, offset: 0, length: bytes[index]!.length }, true)).toEqual(bytes[index]);
  }
});


it("deletes a corrupt shard using its trusted monotonic revision and revokes access", async () => {
  await share();
  await event(3, "user_message", { text: "advance metadata revision" });
  await sessions.settleObservers();
  const state = await history.storage.read(), pointer = state.partitions![record.id]!;
  expect(BigInt(pointer.revision)).toBeGreaterThan(1n);
  corruptFirstEntry(history.storage.root, record.id);
  await sessions.deleteSession(record.id);
  const deleted = await history.storage.read();
  expect(deleted.partitions![record.id]).toBeUndefined(); expect(deleted.shares).toEqual([]);
  expect(deleted.changes.at(-1)).toMatchObject({ type: "access_reset", conversation: record.id, revision: String(BigInt(pointer.revision) + 1n) });
  withHistoryDatabase(history.storage.root, db => {
    expect(db.prepare("SELECT id FROM history_entries WHERE conversation = ?").all(record.id)).toEqual([]);
    expect(db.prepare("SELECT id FROM history_conversations WHERE id = ?").all(record.id)).toEqual([]);
  });
});


it("marks missing admitted attachment identity as recovery instead of resolving a recreated cache file", async () => {
  await sessions.settleObservers(); history.close(); sessions = new SessionStore(root, path.join(root, "cache")); history = new HistoryService(sessions, provider, () => now);
  await sessions.ensureWorkspace(record.id);
  const recreated = sessions.attachmentPath(record.id, "original.txt")!; await writeFile(recreated, "different recreated cache bytes");
  const before = await history.storage.read();
  await event(3, "user_message", { text: "accepted attachment", attachments: ["original.txt"], attachmentDigests: { "original.txt": "a".repeat(64) } });
  await expect(history.get(owner, { entry: entry(3) })).rejects.toMatchObject({ code: "history_recovery_required", status: 503 });
  const listed = await history.list(owner, { provider }); expect(listed.conversations).toEqual([]);
  expect(listed.coverage.reasons).toContain("Some source history requires storage recovery and is omitted.");
  const retained = await history.storage.read(); expect(retained.partitions![record.id]).toEqual(before.partitions![record.id]);
  expect(await readFile(recreated, "utf8")).toBe("different recreated cache bytes");
});
