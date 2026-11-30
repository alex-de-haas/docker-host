import { spawn } from "node:child_process";
import { once } from "node:events";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";
import { bootIdentity, type BootIdentity } from "./boot-identity.js";
import { CodexNativeCustody } from "./native-custody.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const data = await mkdtemp(path.join(os.tmpdir(), "hosty-native-custody-"));
  roots.push(data);
  return { data, custody: new CodexNativeCustody(data) };
}

test("native-home maintenance and admission cannot overlap a lease", async () => {
  const { custody } = await fixture();
  const reader = await custody.acquireReader("retained");
  try {
    expect(await custody.withExclusive("retained", async () => "unexpected")).toEqual({ acquired: false });
    expect(await custody.withExclusive("unrelated", async () => "unaffected")).toEqual({ acquired: true, value: "unaffected" });
  } finally { await reader.finish(true); }

  expect(await custody.withExclusive("retained", async () => {
    await expect(custody.acquireReader("retained")).rejects.toMatchObject({ code: "native_home_busy" });
    await expect(custody.withAdmission("retained", async () => "unexpected")).rejects.toMatchObject({ code: "native_home_busy" });
    return "exclusive";
  })).toEqual({ acquired: true, value: "exclusive" });
  expect(await custody.withAdmission("retained", async () => "admitted")).toBe("admitted");
});

test("process death releases the kernel lock but preserves protection until verified startup drainage", async () => {
  const { data, custody } = await fixture();
  const module = new URL("./native-custody.ts", import.meta.url);
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    "const { CodexNativeCustody } = await import(process.argv[1]); " +
    'await new CodexNativeCustody(process.argv[2]).acquireReader("retained"); ' +
    'process.stdout.write("held\\n"); setInterval(() => {}, 1000);',
    module.href, data,
  ]);
  const closed = once(child, "close");
  try {
    const [ready] = await Promise.race([once(child.stdout, "data"), closed.then(() => [null])]);
    expect(ready?.toString().trim()).toBe("held");
    expect(await custody.withExclusive("retained", async () => "unexpected", { legacyReadersDrained: true })).toEqual({ acquired: false });
  } finally {
    child.kill("SIGKILL");
    await closed;
  }

  expect(await custody.withExclusive("retained", async () => "unexpected")).toEqual({ acquired: false });
  await expect(custody.withExclusive("retained", async () => { throw Error("interrupted"); }, { legacyReadersDrained: true })).rejects.toThrow("interrupted");
  expect(await custody.withExclusive("retained", async () => "unexpected")).toEqual({ acquired: false });
  expect(await custody.withExclusive("retained", async () => "recovered", { legacyReadersDrained: true })).toEqual({ acquired: true, value: "recovered" });
  expect(await custody.withExclusive("retained", async () => "again")).toEqual({ acquired: true, value: "again" });
});

test("rejects redirected or multiply linked lock files and WAL databases", async () => {
  const { data, custody } = await fixture();
  expect(await custody.withExclusive("retained", async () => true)).toEqual({ acquired: true, value: true });
  const root = path.join(data, "codex-native-custody");
  const database = path.join(root, "retained", "gate.sqlite");
  const alternate = path.join(data, "hard-link.sqlite");
  await link(database, alternate);
  await expect(custody.withExclusive("retained", async () => true)).rejects.toThrow("coordination lock is unavailable");
  await rm(alternate);

  const target = path.join(data, "different-owner");
  await mkdir(target);
  await symlink(target, path.join(root, "redirected"), process.platform === "win32" ? "junction" : "dir");
  await expect(custody.acquireReader("redirected")).rejects.toThrow("coordination directory is unavailable");

  const db = new DatabaseSync(database);
  try { db.exec("PRAGMA journal_mode=WAL"); } finally { db.close(); }
  await expect(custody.withExclusive("retained", async () => true)).rejects.toThrow("requires DELETE journal mode");
});


const uuidA = "f1179783-5d64-45a7-a1da-20811f3b943e";
const uuidB = "29b8daf3-6c28-4164-980d-72d92b12a49f";
const uuidC = "18a22f07-10c0-4214-9a77-ef724dfe1438";
const firstBoot = bootIdentity("linux", uuidA)!;
const secondBoot = bootIdentity("linux", uuidB)!;
const thirdBoot = bootIdentity("linux", uuidC)!;

function simulateBoot(data: string, identity?: BootIdentity) {
  return new CodexNativeCustody(data, async () => identity);
}

test("only distinct normalized nonempty kernel boot UUIDs form comparable evidence", () => {
  expect(bootIdentity("linux", uuidA.toUpperCase() + "\r\n")).toEqual(firstBoot);
  expect(bootIdentity("linux", uuidA + uuidB)).toBeUndefined();
  expect(bootIdentity("linux", "00000000-0000-0000-0000-000000000000")).toBeUndefined();
  expect(bootIdentity("linux", "123456789")).toBeUndefined();
  expect(bootIdentity("win32", uuidA)).not.toEqual(firstBoot);
  expect(firstBoot.digest).not.toContain(uuidA);
});

test("a new boot removes old intents only after an exclusive successful operation", async () => {
  const { data } = await fixture();
  const original = simulateBoot(data, firstBoot), rebooted = simulateBoot(data, secondBoot);
  const reader = await original.acquireReader("retained");
  const directory = path.join(data, "codex-native-custody", "retained");
  const oldIntent = (await readdir(directory)).find(name => name.startsWith("reader-"))!;
  expect(await readFile(path.join(directory, oldIntent), "utf8")).not.toContain(uuidA);

  expect(await rebooted.withExclusive("retained", async () => "unexpected")).toEqual({ acquired: false });
  await reader.finish(false);
  const remaining = path.join(directory, (await readdir(directory)).find(name => name.startsWith("reader-unconfirmed"))!);
  expect(JSON.parse(await readFile(remaining, "utf8"))).toEqual({ version: 1, boot: firstBoot });
  expect(await original.withExclusive("retained", async () => "unexpected")).toEqual({ acquired: false });
  await expect(rebooted.withExclusive("retained", async () => { throw Error("interrupted"); })).rejects.toThrow("interrupted");
  expect(JSON.parse(await readFile(remaining, "utf8"))).toEqual({ version: 1, boot: firstBoot });

  // A prior-boot aggregate must never absorb a new uncertain reader on the current boot.
  await (await rebooted.acquireReader("retained")).finish(false);
  expect((await readdir(directory)).filter(name => name.startsWith("reader-unconfirmed"))).toHaveLength(2);
  expect(await rebooted.withExclusive("retained", async () => "unexpected")).toEqual({ acquired: false });
  expect(await simulateBoot(data, thirdBoot).withExclusive("retained", async () => "recovered")).toEqual({ acquired: true, value: "recovered" });
  expect((await readdir(directory)).filter(name => name.startsWith("reader-"))).toEqual([]);
});

test("keeps crash intents protected when the boot source or evidence is unknown", async () => {
  const { data } = await fixture();
  const rebooted = simulateBoot(data, secondBoot);
  await rebooted.withAdmission("retained", async () => {});
  const directory = path.join(data, "codex-native-custody", "retained");
  const receipt = path.join(directory, "reader-00000000-0000-4000-8000-000000000000.json");
  const prior = JSON.stringify({ version: 1, boot: firstBoot });
  await writeFile(receipt, prior);
  expect(await simulateBoot(data).withExclusive("retained", async () => "unexpected")).toEqual({ acquired: false });
  expect(await simulateBoot(data, bootIdentity("darwin", uuidB)).withExclusive("retained", async () => "unexpected")).toEqual({ acquired: false });
  expect(await rebooted.withExclusive("retained", async () => "old-boot-intent")).toEqual({ acquired: true, value: "old-boot-intent" });

  for (const damaged of [
    JSON.stringify({ version: 1 }),
    JSON.stringify({ version: 2, boot: firstBoot }),
    JSON.stringify({ version: 1, boot: { ...firstBoot, digest: uuidA } }),
    prior + " ".repeat(256),
  ]) {
    await writeFile(receipt, damaged);
    expect(await rebooted.withExclusive("retained", async () => "unexpected")).toEqual({ acquired: false });
    expect(await readFile(receipt, "utf8")).toBe(damaged);
  }
});

test("unavailable boot identity coalesces receipts without making them eligible on a later boot", async () => {
  const { data } = await fixture();
  const unknown = simulateBoot(data);
  const directory = path.join(data, "codex-native-custody", "retained");
  for (let index = 0; index < 4; index++) await (await unknown.acquireReader("retained")).finish(false);
  expect((await readdir(directory)).filter(name => name.startsWith("reader-"))).toEqual(["reader-unconfirmed-unknown.json"]);
  expect(await simulateBoot(data, secondBoot).withExclusive("retained", async () => "unexpected")).toEqual({ acquired: false });
});
