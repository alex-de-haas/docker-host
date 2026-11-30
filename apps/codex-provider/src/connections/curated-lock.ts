import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { nativeStat } from "@hosty/agent-provider-runtime/connections/native-context";

export const curatedLockSupported = process.platform === "linux" || process.platform === "darwin";

// Both helpers call flock on the inherited open file description. Node keeps its
// descriptor open throughout the action, including after the helper exits.
function tryLock(fd: number): Promise<boolean> {
  const linux = process.platform === "linux";
  const command = linux ? "/usr/bin/flock" : "/usr/bin/perl";
  const args = linux ? ["--nonblock", "--exclusive", "0"] :
    ["-T", "-MFcntl=:flock", "-e", "exit(flock(STDIN, LOCK_EX | LOCK_NB) ? 0 : 1)"];
  return new Promise(resolve => {
    const helper = spawn(command, args, { env: {}, stdio: [fd, "ignore", "ignore"], signal: AbortSignal.timeout(1000) });
    helper.once("error", () => resolve(false));
    helper.once("exit", code => resolve(code === 0));
  });
}

export async function withCuratedLock<T>(tmp: string, action: () => Promise<T>): Promise<T | undefined> {
  if (!curatedLockSupported) return undefined;
  const lock = path.join(tmp, "plugins.sync.lock");
  const metadata = await nativeStat(lock);
  if (!metadata?.isFile() || metadata.nlink !== 1n || metadata.dev !== (await lstat(tmp, { bigint: true })).dev) return undefined;
  const held = await open(lock, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const opened = await held.stat({ bigint: true });
    if (opened.dev !== metadata.dev || opened.ino !== metadata.ino || opened.nlink !== 1n || !await tryLock(held.fd)) return undefined;
    const current = await nativeStat(lock);
    if (!current || current.dev !== opened.dev || current.ino !== opened.ino || current.nlink !== 1n) return undefined;
    return await action();
  } finally { await held.close(); }
}
