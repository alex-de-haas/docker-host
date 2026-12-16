import { execFile } from "node:child_process";
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { verifyCuratedGit } from "./curated-git.js";

const execute = promisify(execFile);

test.skipIf(process.platform === "win32").each([3, 128])("recognizes a shallow native Git catalog with %i files and protects local Git state", async count => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), "hosty-curated-git-test-")));
  const source = path.join(tmp, "source"), checkout = path.join(tmp, "checkout");
  const env = { ...process.env, HOME: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.test",
    GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.test" };
  const git = async (cwd: string, ...args: string[]) => (await execute("/usr/bin/git", args, { cwd, env })).stdout.trim();
  try {
    await mkdir(source);
    await mkdir(checkout);
    await git(source, "init", "-q");
    await git(checkout, "init", "-q");
    for (let i = 0; i < count; i++) await writeFile(path.join(source, "plugin-" + i), "fixture " + i);
    await git(source, "add", ".");
    await git(source, "commit", "-qm", "fixture");
    const revision = await git(source, "rev-parse", "HEAD"), tree = await git(source, "rev-parse", "HEAD^{tree}");
    await git(checkout, "fetch", "--depth", "1", "--no-tags", pathToFileURL(source).href, "+" + revision + ":refs/codex/curated-sync");
    await git(checkout, "reset", "--hard", "refs/codex/curated-sync");
    const meta = path.join(checkout, ".git");
    const inspect = () => verifyCuratedGit(checkout, revision, tree, new Set(), AbortSignal.timeout(10000));
    expect(await inspect(), "local Git remotes stay protected").toBe(false);
    await writeFile(path.join(meta, "FETCH_HEAD"), revision + "\t\t'" + revision + "' of https://github.com/openai/plugins\n");
    expect(await inspect(), "pristine native Git metadata").toBe(true);
    await writeFile(path.join(meta, "local-notes"), "private");
    expect(await inspect()).toBe(false);
    await rm(path.join(meta, "local-notes"));
    const config = await readFile(path.join(meta, "config"));
    await appendFile(path.join(meta, "config"), "[user]\n\tname = local\n");
    expect(await inspect()).toBe(false);
    await writeFile(path.join(meta, "config"), config);
    // The new blob has no ref. A clean working tree and a matching HEAD alone
    // cannot establish that the Git directory has nothing local to preserve.
    await writeFile(path.join(tmp, "unreferenced"), "unique draft");
    await git(checkout, "hash-object", "-w", path.join(tmp, "unreferenced"));
    expect(await inspect()).toBe(false);
  } finally { await rm(tmp, { recursive: true, force: true }); }
}, 30000);
