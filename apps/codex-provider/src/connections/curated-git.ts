import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdtemp, opendir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const oid = /^[a-f0-9]{40}$/;
const maxObjects = 24_000;
const maxBytes = 256 * 1024 * 1024;
const reject = () => new Error("The checkout contains unrecognized Git state.");

async function systemGit() {
  const candidates = process.platform === "darwin"
    ? ["/Library/Developer/CommandLineTools/usr/bin/git", "/Applications/Xcode.app/Contents/Developer/usr/bin/git"]
    : ["/usr/bin/git"];
  for (const file of candidates) {
    try { await access(file, constants.X_OK); return file; } catch { /* Check the next system installation. */ }
  }
  throw reject();
}

// Compare a v2 native index with Git's index for the public tree. Only the
// filesystem stat cache and its trailing checksum vary between worktrees.
function comparableIndex(bytes: Buffer): Buffer {
  const end = bytes.length - 20;
  if (end < 12 || bytes.toString("ascii", 0, 4) !== "DIRC" || bytes.readUInt32BE(4) !== 2 ||
      !createHash("sha1").update(bytes.subarray(0, end)).digest().equals(bytes.subarray(end))) throw reject();
  const count = bytes.readUInt32BE(8);
  if (count > maxObjects) throw reject();
  let offset = 12;
  for (let entry = 0; entry < count; entry++) {
    const nul = bytes.indexOf(0, offset + 62);
    if (nul < 0 || nul >= end) throw reject();
    bytes.fill(0, offset, offset + 24);
    bytes.fill(0, offset + 28, offset + 40);
    offset += Math.ceil((nul + 1 - offset) / 8) * 8;
    if (offset > end) throw reject();
  }
  return bytes.subarray(0, end);
}

async function inspectGitDirectory(gitDir: string, mounts: Set<string>, signal: AbortSignal) {
  const device = (await lstat(path.dirname(gitDir), { bigint: true })).dev;
  const files = new Set<string>(), dirs = new Set<string>();
  let bytes = 0;
  async function visit(relative: string) {
    signal.throwIfAborted();
    const file = path.join(gitDir, relative), stat = await lstat(file, { bigint: true });
    if (dirs.size + files.size >= maxObjects || relative.length > 512 || relative.split("/").length > 6 ||
        mounts.has(file) || stat.dev !== device) throw reject();
    if (stat.isDirectory()) {
      if (await realpath(file) !== file) throw reject();
      dirs.add(relative);
      for await (const item of await opendir(file)) await visit(relative ? relative + "/" + item.name : item.name);
    } else {
      if (!stat.isFile() || stat.nlink !== 1n) throw reject();
      bytes += Number(stat.size);
      const limit = relative.startsWith("objects/") ? maxBytes : relative === "index" ? 4 * 1024 * 1024 : 32 * 1024;
      if (bytes > maxBytes || stat.size > BigInt(limit)) throw reject();
      files.add(relative);
    }
  }
  await visit("");
  return { files, dirs };
}

/** Recognize the shallow git-init/fetch/reset checkout produced by pinned Codex.
 * Git only opens the checked object database from an isolated, clean repository.
 * The candidate's config, hooks, refs and index are never used to run commands.
 */
export async function verifyCuratedGit(checkout: string, revision: string, treeId: string, mounts: Set<string>,
  signal: AbortSignal, liveCheckout = checkout): Promise<boolean> {
  if (!oid.test(revision) || !oid.test(treeId)) return false;
  let scratch: string | undefined;
  try {
    const gitDir = path.join(checkout, ".git"), objects = path.join(gitDir, "objects");
    if (/[:\r\n"]/.test(objects)) return false;
    const { files, dirs } = await inspectGitDirectory(gitDir, mounts, signal);
    const read = (name: string) => readFile(path.join(gitDir, name), "utf8");
    const head = /^ref: refs\/heads\/([A-Za-z0-9_-]{1,80})\n$/.exec(await read("HEAD"));
    if (!head) return false;
    const branch = "refs/heads/" + head[1];
    const revisionLine = revision + "\n";
    for (const name of [branch, "refs/codex/curated-sync", "shallow"]) {
      if (await read(name) !== revisionLine) return false;
    }
    const fetchHead = await read("FETCH_HEAD");
    const fetchSources = ["https://github.com/openai/plugins", "https://github.com/openai/plugins.git", liveCheckout];
    if (!fetchSources.some(source => fetchHead === `${revision}\t\t'${revision}' of ${source}\n` ||
        source === liveCheckout && fetchHead === `${revision}\t\t'refs/codex/curated-sync' of ${source}\n`)) return false;

    const logs = ["logs/HEAD", "logs/" + branch];
    if (logs.some(log => files.has(log))) {
      const headLog = await read(logs[0]!);
      const reset = new RegExp("^0{40} " + revision + " [^\\r\\n<>\\t]{1,128} <[^\\r\\n<>\\t]{1,254}> [0-9]{1,12} [+-][0-9]{4}\\treset: moving to refs/codex/curated-sync\\n$");
      if (!reset.test(headLog) || headLog !== await read(logs[1]!)) return false;
    }

    const allowedDirs = new Set(["", "branches", "hooks", "info", "logs", "logs/refs", "logs/refs/heads",
      "objects", "objects/info", "objects/pack", "refs", "refs/codex", "refs/heads", "refs/tags"]);
    for (const dir of dirs) if (!allowedDirs.has(dir) && !/^objects\/[a-f0-9]{2}$/.test(dir)) return false;
    const known = new Set(["HEAD", "FETCH_HEAD", "index", "shallow", branch, "refs/codex/curated-sync", ...logs]);
    scratch = await mkdtemp(path.join(os.tmpdir(), "hosty-curated-git-"));
    const git = await systemGit();
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: scratch, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" };
    const run = async (...args: string[]) => (await execute(git, args, {
      cwd: scratch, env, signal, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
    })).stdout;
    await run("init", "--quiet");
    let packed: string | undefined;
    for (const name of files) {
      if (known.has(name) || /^objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(name)) continue;
      if (/^objects\/pack\/pack-[0-9a-f]{40}\.(idx|pack|rev)$/.test(name)) {
        const prefix = name.slice(0, name.lastIndexOf("."));
        if (packed && packed !== prefix || !files.has(prefix + ".idx") || !files.has(prefix + ".pack")) return false;
        packed = prefix;
        continue;
      }
      if (!(["config", "description", "info/exclude"].includes(name) || /^hooks\/[a-z0-9-]+\.sample$/.test(name))) return false;
      const original = await readFile(path.join(gitDir, name));
      if (!original.equals(await readFile(path.join(scratch, ".git", name)))) return false;
    }
    if (!files.has("config")) return false;
    // No alternates, replacements, custom refs, maintenance files or other
    // repository-controlled settings have been admitted into the object store.
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
    await writeFile(path.join(scratch, ".git/shallow"), revisionLine);
    if ((await run("rev-parse", revision + "^{tree}")).trim() !== treeId) return false;
    const reachable = new Set((await run("rev-list", "--objects", "--no-object-names", revision)).trimEnd().split("\n"));
    const stored = (await run("cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objectsize)")).trimEnd().split("\n");
    if (stored.length !== reachable.size || stored.length > maxObjects) return false;
    let unpacked = 0;
    for (const row of stored) {
      const match = /^([a-f0-9]{40}) ([0-9]{1,10})$/.exec(row);
      if (!match || !reachable.delete(match[1]!)) return false;
      unpacked += Number(match[2]);
      if (unpacked > maxBytes) return false;
    }
    if (packed && files.has(packed + ".rev"))
      await run("index-pack", "--verify", "--rev-index", path.join(gitDir, packed + ".pack"));
    await run("fsck", "--full", "--strict", "--no-reflogs", "--no-dangling", revision);
    await run("read-tree", treeId);
    const index = comparableIndex(await readFile(path.join(gitDir, "index")));
    return index.equals(comparableIndex(await readFile(path.join(scratch, ".git/index"))));
  } catch { return false; }
  finally { if (scratch) await rm(scratch, { recursive: true, force: true }); }
}
