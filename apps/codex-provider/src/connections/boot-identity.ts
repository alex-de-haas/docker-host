import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { promisify } from "node:util";
import { readWindowsBootId } from "@hosty/agent-provider-runtime/native";

const execute = promisify(execFile);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const empty = "00000000-0000-0000-0000-000000000000";
const digest = /^[a-f0-9]{64}$/;
export type BootPlatform = "linux" | "darwin" | "win32";
export type BootIdentity = { platform: BootPlatform; digest: string };

export function bootIdentity(platform: BootPlatform, value: string): BootIdentity | undefined {
  if (value.length > 64) return;
  const id = value.trim().toLowerCase();
  if (id === empty || !uuid.test(id)) return;
  return { platform, digest: createHash("sha256").update("hosty-codex-native-boot/1\0" + platform + "\0" + id).digest("hex") };
}

export function validBootIdentity(value: unknown): value is BootIdentity {
  if (!value || typeof value !== "object") return false;
  const identity = value as Partial<BootIdentity>;
  return (identity.platform === "linux" || identity.platform === "darwin" || identity.platform === "win32")
    && typeof identity.digest === "string" && digest.test(identity.digest);
}

async function linuxBootUuid(): Promise<string> {
  const file = await open("/proc/sys/kernel/random/boot_id", "r");
  try {
    const value = Buffer.alloc(65);
    const { bytesRead } = await file.read(value);
    return value.toString("utf8", 0, bytesRead);
  } finally { await file.close(); }
}

export async function readBootIdentity(data: string): Promise<BootIdentity | undefined> {
  try {
    switch (process.platform) {
      case "linux": return bootIdentity("linux", await linuxBootUuid());
      case "darwin": {
        const { stdout } = await execute("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
          encoding: "utf8", maxBuffer: 256, timeout: 3000,
        });
        return bootIdentity("darwin", stdout);
      }
      case "win32": return bootIdentity("win32", await readWindowsBootId(data));
    }
  } catch { /* Unavailable native evidence keeps all ambiguous receipts protected. */ }
}
