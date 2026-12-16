import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import type { StorageCleanupMutation } from "@hosty/agent-provider-runtime";
import { eraseNativeFiles } from "@hosty/agent-provider-runtime/connections/native-context";
import { captureCatalogPair, removeCatalogPair, type CatalogPair } from "./marketplace-cleanup-transaction.js";
import { catalogTree, inspectCatalogTree, publicCatalogTree, readCatalogProof, saveCatalogProof, type PublicTree } from "./marketplace-proof.js";

const revision = "1".repeat(40);
const replacement = "9".repeat(40);
const bundles = "2".repeat(64);
const directory = ".agents/plugins";
const contents = { [directory + "/marketplace.json"]: '{"plugins":[]}', "README.md": "catalogue bytes" };
const official: PublicTree = new Map(Object.entries(contents).map(([name, file]) => [name, {
  executable: false, size: Buffer.byteLength(file),
  sha: createHash("sha1").update(`blob ${Buffer.byteLength(file)}\0`).update(file).digest("hex"),
}]));

function verify(checkout: string, pair: Pick<CatalogPair, "kind" | "revision" | "tree">, mounts: Set<string>, signal: AbortSignal) {
  return inspectCatalogTree(checkout, mounts, signal, pair.tree);
}

async function testFiles() {
  const data = await realpath(await mkdtemp(path.join(os.tmpdir(), "hosty-catalog-cleanup-")));
  const home = path.join(data, "native-sessions", "session");
  const tmp = path.join(home, ".tmp"), checkout = path.join(tmp, "plugins"), marker = checkout + ".sha";
  const putCatalog = async (current = revision) => {
    await mkdir(path.join(checkout, directory), { recursive: true });
    for (const [name, value] of Object.entries(contents)) {
      await writeFile(path.join(checkout, name), value);
      await chmod(path.join(checkout, name), 0o644);
    }
    await writeFile(marker, current + "\n");
  };
  await putCatalog();
  const installed = path.join(home, "plugins/cache/vendor/installed/1.0.0/skill");
  await mkdir(path.dirname(installed), { recursive: true });
  await writeFile(installed, "local-only skill");
  const mounts = new Set<string>();
  const pair = (await captureCatalogPair(checkout, marker, mounts, catalogTree(official), bundles, new AbortController().signal, verify))!;
  const current = await eraseNativeFiles(data, [checkout, marker], "preview");
  const candidate = { id: "session", proof: JSON.stringify(pair), bytes: current.bytes, files: current.files, identity: current.identity };
  const requestId = randomUUID(), stage = path.join(tmp, ".hosty-catalog-cleanup-" + requestId);
  return { data, tmp, checkout, marker, mounts, pair, candidate, requestId, stage, installed, putCatalog,
    remove: () => rm(data, { recursive: true, force: true }) };
}

function receiptState(requestId: string) {
  const state = { started: false, committed: false, proof: undefined as unknown, removed: undefined as Parameters<StorageCleanupMutation["commit"]>[1] };
  const mutation = (authorize: () => Promise<void>): StorageCleanupMutation => ({
    requestId,
    get started() { return state.started; },
    get committed() { return state.committed; },
    proof: state.proof,
    begin() { state.started = true; },
    commit(proof, removed) { state.committed = true; state.proof = structuredClone(proof); state.removed = removed; },
    authorize,
  });
  return { state, mutation };
}

const approve = async () => true;
const authorized = async () => {};

test.skipIf(process.platform === "win32")("a completed durable detachment reaps only the original, including after offline regeneration", async () => {
  const fs = await testFiles();
  const { state, mutation } = receiptState(fs.requestId);
  try {
    await expect(removeCatalogPair(fs.data, fs.tmp, fs.checkout, fs.marker, fs.mounts, fs.candidate, fs.pair,
      mutation(async () => { if (state.committed) throw new Error("test: interrupted after commit"); }), approve, verify))
      .rejects.toThrow("interrupted after commit");
    expect(state.committed).toBe(true);
    expect(state.removed).toEqual({ bytes: fs.candidate.bytes, files: fs.candidate.files });
    await expect(lstat(fs.checkout)).rejects.toHaveProperty("code", "ENOENT");
    await expect(lstat(fs.marker)).rejects.toHaveProperty("code", "ENOENT");
    expect(await readFile(path.join(fs.stage, "plugins", "README.md"), "utf8")).toBe(contents["README.md"]);

    await fs.putCatalog(replacement);
    await writeFile(path.join(fs.checkout, "README.md"), "native replacement");
    const workingWitness = (await lstat(fs.checkout, { bigint: true })).ino;
    const verifyAgain = vi.fn(verify);
    expect(await removeCatalogPair(fs.data, fs.tmp, fs.checkout, fs.marker, fs.mounts, fs.candidate, fs.pair,
      mutation(authorized), vi.fn(approve), verifyAgain)).toBe(true);
    expect(verifyAgain).not.toHaveBeenCalled();
    await expect(lstat(fs.stage)).rejects.toHaveProperty("code", "ENOENT");
    expect((await lstat(fs.checkout, { bigint: true })).ino).toBe(workingWitness);
    expect(await readFile(path.join(fs.checkout, "README.md"), "utf8")).toBe("native replacement");
    expect(await readFile(fs.marker, "utf8")).toBe(replacement + "\n");
    expect(await readFile(fs.installed, "utf8")).toBe("local-only skill");
    expect(await removeCatalogPair(fs.data, fs.tmp, fs.checkout, fs.marker, fs.mounts, fs.candidate, fs.pair,
      mutation(authorized), approve, verify)).toBe(true);
  } finally { await fs.remove(); }
});

test.skipIf(process.platform === "win32")("a crash after the marker moved does not authorize a regenerated pair", async () => {
  const fs = await testFiles();
  const { state, mutation } = receiptState(fs.requestId);
  try {
    state.started = true;
    await mkdir(fs.stage, { mode: 0o700 });
    await rename(fs.marker, path.join(fs.stage, "plugins.sha"));
    // The native HTTP path rereads a missing marker and replaces the checkout under its lock.
    await rename(fs.checkout, path.join(fs.tmp, "native-retired"));
    await fs.putCatalog(replacement);
    await rm(path.join(fs.tmp, "native-retired"), { recursive: true, force: true });
    const bundleCheck = vi.fn(approve);
    expect(await removeCatalogPair(fs.data, fs.tmp, fs.checkout, fs.marker, fs.mounts, fs.candidate, fs.pair,
      mutation(authorized), bundleCheck, verify)).toBe(true);
    expect(state.removed).toEqual({ bytes: 41, files: 1 });
    expect(bundleCheck).not.toHaveBeenCalled(); // No live bytes authorized or moved by this retry.
    await expect(lstat(fs.stage)).rejects.toHaveProperty("code", "ENOENT");
    expect(await readFile(fs.marker, "utf8")).toBe(replacement + "\n");
    expect(await readFile(fs.installed, "utf8")).toBe("local-only skill");
  } finally { await fs.remove(); }
});

test.skipIf(process.platform === "win32")("a pending or working request protects changed contents and refuses a private stage collision", async () => {
  const fs = await testFiles();
  const { state, mutation } = receiptState(fs.requestId);
  try {
    await writeFile(path.join(fs.checkout, "README.md"), "same size change");
    expect(await removeCatalogPair(fs.data, fs.tmp, fs.checkout, fs.marker, fs.mounts, fs.candidate, fs.pair,
      mutation(authorized), approve, verify)).toBe(false);
    expect(state.started).toBe(false);
    await mkdir(fs.stage, { mode: 0o700 });
    await writeFile(path.join(fs.stage, "unreviewed"), "protect");
    state.started = true;
    await expect(removeCatalogPair(fs.data, fs.tmp, fs.checkout, fs.marker, fs.mounts, fs.candidate, fs.pair,
      mutation(authorized), approve, verify)).rejects.toHaveProperty("code", "storage_owner_busy");
    expect(await readFile(path.join(fs.stage, "unreviewed"), "utf8")).toBe("protect");
    expect(await readFile(path.join(fs.checkout, "README.md"), "utf8")).toBe("same size change");
  } finally { await fs.remove(); }
});

test.skipIf(process.platform === "win32")("cached official proof survives unavailable HEAD and still rejects modified bytes", async () => {
  const fs = await testFiles();
  const treeId = "3".repeat(40);
  const fetch = vi.fn(async (url: string) => url.endsWith("commits?per_page=1")
    ? Response.json([{ sha: revision, commit: { tree: { sha: treeId } } }])
    : Response.json({ sha: treeId, truncated: false, tree: [...official].map(([path, member]) =>
      ({ type: "blob", mode: "100644", path, sha: member.sha, size: member.size })) }));
  vi.stubGlobal("fetch", fetch);
  try {
    const known = await publicCatalogTree(revision, new AbortController().signal);
    expect(known.treeId).toBe(treeId);
    await saveCatalogProof(fs.data, revision, known, fs.mounts);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline and HEAD advanced"); }));
    const recovered = await readCatalogProof(fs.data, revision, fs.mounts);
    expect(recovered).toEqual(known);
    expect(await inspectCatalogTree(fs.checkout, fs.mounts, new AbortController().signal, recovered!)).toBe(true);
    await writeFile(path.join(fs.checkout, "README.md"), "C" + contents["README.md"].slice(1));
    expect(await inspectCatalogTree(fs.checkout, fs.mounts, new AbortController().signal, recovered!)).toBe(false);
    expect(await readCatalogProof(fs.data, replacement, fs.mounts)).toBeUndefined();
  } finally { vi.unstubAllGlobals(); await fs.remove(); }
});

test("an online older revision requires both ancestry witnesses from the official default head", async () => {
  const treeId = "3".repeat(40);
  let mergeBase = revision;
  let status = "ahead";
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("commits?per_page=1")) return Response.json([{ sha: replacement }]);
    if (url.endsWith(`compare/${revision}...${replacement}?per_page=1`)) return Response.json({
      status,
      base_commit: { sha: revision, commit: { tree: { sha: treeId } } },
      merge_base_commit: { sha: mergeBase },
    });
    if (url.endsWith(`git/trees/${treeId}?recursive=1`)) return Response.json({
      sha: treeId, truncated: false, tree: [...official].map(([path, member]) =>
        ({ type: "blob", mode: "100644", path, sha: member.sha, size: member.size })),
    });
    throw new Error("unreviewed request");
  });
  vi.stubGlobal("fetch", fetch);
  try {
    const signal = new AbortController().signal;
    expect(await publicCatalogTree(revision, signal)).toEqual({ ...catalogTree(official), treeId });
    expect(fetch).toHaveBeenCalledTimes(3);
    fetch.mockClear();
    mergeBase = "8".repeat(40);
    await expect(publicCatalogTree(revision, signal)).rejects.toHaveProperty("code", "storage_owner_busy");
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockClear();
    mergeBase = revision;
    status = "behind";
    await expect(publicCatalogTree(revision, signal)).rejects.toHaveProperty("code", "storage_owner_busy");
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});

test.skipIf(process.platform === "win32")("concurrent proof publication is immutable and rejects a conflicting tree ID", async () => {
  const fs = await testFiles();
  const tree = { ...catalogTree(official), treeId: "3".repeat(40) };
  try {
    await Promise.all([saveCatalogProof(fs.data, revision, tree, fs.mounts), saveCatalogProof(fs.data, revision, tree, fs.mounts)]);
    await expect(saveCatalogProof(fs.data, revision, { ...tree, treeId: "4".repeat(40) }, fs.mounts))
      .rejects.toHaveProperty("code", "storage_owner_busy");
    expect(await readCatalogProof(fs.data, revision, fs.mounts)).toEqual(tree);
  } finally { await fs.remove(); }
});

test.skipIf(process.platform === "win32")("working retry verifies detached bytes again and preserves a mutation during final authorization", async () => {
  const fs = await testFiles();
  const { state, mutation } = receiptState(fs.requestId);
  try {
    state.started = true;
    await mkdir(fs.stage, { mode: 0o700 });
    await rename(fs.marker, path.join(fs.stage, "plugins.sha"));
    await expect(removeCatalogPair(fs.data, fs.tmp, fs.checkout, fs.marker, fs.mounts, fs.candidate, fs.pair,
      mutation(authorized), async () => false, verify)).resolves.toBe(false);
    expect(await readFile(path.join(fs.checkout, "README.md"), "utf8")).toBe(contents["README.md"]);

    let liveVerified = false;
    const verifyVersion: typeof verify = async (checkout, pair, mounts, signal) => {
      const matches = await verify(checkout, pair, mounts, signal);
      if (checkout === fs.checkout) liveVerified = true;
      return matches;
    };
    const changed = "C" + contents["README.md"].slice(1);
    await expect(removeCatalogPair(fs.data, fs.tmp, fs.checkout, fs.marker, fs.mounts, fs.candidate, fs.pair,
      mutation(async () => { if (liveVerified) await writeFile(path.join(fs.checkout, "README.md"), changed); }),
      approve, verifyVersion)).rejects.toHaveProperty("code", "storage_owner_busy");
    expect(state.committed).toBe(false);
    expect(await readFile(path.join(fs.stage, "plugins", "README.md"), "utf8")).toBe(changed);
  } finally { await fs.remove(); }
});

test.skipIf(process.platform === "win32")("a staged file changed after content verification never enters the reclaim receipt", async () => {
  const fs = await testFiles();
  const { state, mutation } = receiptState(fs.requestId);
  try {
    const changed = "C" + contents["README.md"].slice(1);
    const verifyVersion: typeof verify = async (checkout, pair, mounts, signal) => {
      const matches = await verify(checkout, pair, mounts, signal);
      if (checkout.startsWith(fs.stage)) await writeFile(path.join(checkout, "README.md"), changed);
      return matches;
    };
    await expect(removeCatalogPair(fs.data, fs.tmp, fs.checkout, fs.marker, fs.mounts, fs.candidate, fs.pair,
      mutation(authorized), approve, verifyVersion)).rejects.toHaveProperty("code", "storage_owner_busy");
    expect(state.committed).toBe(false);
    expect(await readFile(path.join(fs.stage, "plugins", "README.md"), "utf8")).toBe(changed);
  } finally { await fs.remove(); }
});

test.skipIf(process.platform === "win32")("a malformed marker introduced after admission is preserved in the stage", async () => {
  const fs = await testFiles();
  const { state, mutation } = receiptState(fs.requestId);
  try {
    let changed = false;
    const malformed = "x".repeat(40) + "\n";
    await expect(removeCatalogPair(fs.data, fs.tmp, fs.checkout, fs.marker, fs.mounts, fs.candidate, fs.pair,
      mutation(async () => {
        if (!state.started || changed) return;
        changed = true;
        await writeFile(fs.marker, malformed);
      }), approve, verify)).rejects.toHaveProperty("code", "storage_owner_busy");
    expect(state.committed).toBe(false);
    expect(await readFile(path.join(fs.stage, "plugins.sha"), "utf8")).toBe(malformed);
    expect(await readFile(fs.installed, "utf8")).toBe("local-only skill");
  } finally { await fs.remove(); }
});
