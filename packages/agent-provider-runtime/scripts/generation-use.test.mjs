import { test } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { initializeGeneration, useGeneration, reclaimGenerations, withOtherGenerationsDrained } from "./generation-use.mjs";

test("previous generation readers and migration exclude each other for the whole transaction", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hosty-generation-cutover-"));
  const previous = path.join(root, "1".repeat(64)), current = path.join(root, "2".repeat(64));
  try {
    for (const directory of [previous, current]) { await mkdir(directory); initializeGeneration(directory); }
    const release = useGeneration(previous);
    try { assert.equal(await withOtherGenerationsDrained(current, () => assert.fail("old reader still live")), false); }
    finally { release(); }
    const { DatabaseSync } = await import("node:sqlite");
    assert.equal(await withOtherGenerationsDrained(current, async () => {
      const contender = new DatabaseSync(path.join(previous, ".generation-use.sqlite"), { readOnly: true });
      try {
        contender.exec("PRAGMA busy_timeout=0; BEGIN");
        assert.throws(() => contender.exec("SELECT id FROM generation"), /locked/);
      } finally { contender.close(); }
    }), true);
    useGeneration(previous)();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("pruning preserves live and selected generations and removes only owned inactive builds", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hosty-generation-test-"));
  const create = async (name, time, owned = true) => {
    const dir = path.join(root, name);
    await mkdir(dir);
    if (owned) initializeGeneration(dir);
    await utimes(dir, time, time);
    return dir;
  };
  let release;
  try {
    const old = await create("1".repeat(64), 1);
    const held = await create("2".repeat(64), 2);
    release = useGeneration(held);
    await create("3".repeat(64), 3);
    await create("4".repeat(64), 4);
    const selected = await create("5".repeat(64), 5);
    const unowned = await create("6".repeat(64), 0, false);
    const partial = await create(".build-00000000-0000-4000-8000-000000000000", 7);
    const key = "7".repeat(64);
    await writeFile(path.join(root, key + ".json"), JSON.stringify({ key, directory: path.basename(old) }));
    await reclaimGenerations(root, selected);
    const entries = await readdir(root);
    for (const dir of [held, selected, unowned]) assert.ok(entries.includes(path.basename(dir)));
    for (const name of [path.basename(old), path.basename(partial), key + ".json"]) assert.ok(!entries.includes(name));
    release();
    await reclaimGenerations(root, selected);
    assert.ok(!(await readdir(root)).includes(path.basename(held)));
  } finally { release?.(); await rm(root, { recursive: true, force: true }); }
});

test("keeps owner-verified staging while a detached builder holds its OS lease", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hosty-generation-builder-"));
  const leased = path.join(root, ".build-00000000-0000-4000-8000-000000000001");
  const legacy = path.join(root, ".build-00000000-0000-4000-8000-000000000002");
  await mkdir(leased); initializeGeneration(leased);
  await mkdir(legacy);
  await writeFile(path.join(legacy, "legacy"), "no historical lease evidence");
  const module = new URL("./generation-use.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { useGeneration } from ${JSON.stringify(module)};
    const release = useGeneration(process.argv[1]);
    process.stdout.write("ready");
    process.stdin.resume();
    process.stdin.on("end", release);
  `, leased], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = once(child, "exit");
  try {
    const first = await Promise.race([once(child.stdout, "data"), exited]);
    assert.equal(String(first[0]), "ready");
    await reclaimGenerations(root, null);
    assert.ok((await readdir(root)).includes(path.basename(leased)));
    child.stdin.end();
    assert.equal((await exited)[0], 0);
    await reclaimGenerations(root, null);
    assert.deepEqual(await readdir(root), [path.basename(legacy)]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(root, { recursive: true, force: true });
  }
});
