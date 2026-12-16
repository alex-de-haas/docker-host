import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import type { AgentOutput } from "@hosty-sdk/app/agent";
import { MAX_OUTPUT_BYTES, MAX_RUN_OUTPUTS, readyOutput } from "@hosty/agent-provider-runtime/harness/output";

function imageFormat(bytes: Buffer): ["png" | "jpeg" | "gif" | "webp", string] | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return ["png", "png"];
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return ["jpeg", "jpg"];
  if (["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6))) return ["gif", "gif"];
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return ["webp", "webp"];
}

// Codex may return a fileId instead of inline bytes. Never resolve a fileId,
// model-written path, or Markdown link. Only accept the extension's own artifact
// for this exact imageGeneration call in the provider-managed thread home.
function savedImage(home: string | undefined, thread: string, call: string, saved: unknown): Buffer | undefined {
  if (!home || !path.isAbsolute(home) || typeof saved !== "string" || !path.isAbsolute(saved)
    || !/^[a-zA-Z0-9_-]{1,256}$/.test(thread) || !/^[a-zA-Z0-9_-]{1,256}$/.test(call)) return;
  const extension = path.extname(saved);
  if (extension !== ".png" && extension !== ".gif") return;
  const expected = path.join(home, "generated_images", thread, call + extension);
  if (path.normalize(saved) !== expected || lstatSync(home).isSymbolicLink()) return;
  const directory = path.join(realpathSync.native(home), "generated_images");
  const owner = path.join(directory, thread), file = path.join(owner, call + extension);
  const checkDirectory = () => lstatSync(directory).isDirectory() && lstatSync(owner).isDirectory()
    && realpathSync.native(file) === file;
  if (!checkDirectory()) return;
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || !before.size || before.size > BigInt(MAX_OUTPUT_BYTES)) return;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd, { bigint: true });
    if (!current.isFile() || current.nlink !== 1n || current.dev !== before.dev || current.ino !== before.ino
      || current.size !== before.size || !checkDirectory()) return;
    const bytes = Buffer.alloc(Number(current.size));
    for (let at = 0; at < bytes.length;) {
      const read = readSync(fd, bytes, at, bytes.length - at, at);
      if (!read) return;
      at += read;
    }
    return bytes;
  } finally { closeSync(fd); }
}

function inlineImage(value: string): Buffer | undefined {
  if (value.length > 4 * Math.ceil(MAX_OUTPUT_BYTES / 3)) return;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length <= MAX_OUTPUT_BYTES && bytes.toString("base64") === value) return bytes;
}

export class CodexImages {
  private readonly items = new Map<string, { id: string; done: boolean }>();

  observe(item: Record<string, unknown>, completed: boolean, thread: string, home?: string): AgentOutput | undefined {
    if (typeof item.id !== "string" || !item.id || item.id.length > 256) return;
    let entry = this.items.get(item.id);
    if (entry?.done || (entry && !completed)) return;
    if (!entry) {
      if (this.items.size >= MAX_RUN_OUTPUTS) return;
      entry = { id: randomUUID(), done: false };
      this.items.set(item.id, entry);
    }
    const meta = { id: entry.id, kind: "image" as const };
    if (!completed) return { ...meta, state: "generating" };
    entry.done = true;
    if (item.status === "cancelled" || item.status === "canceled") return { ...meta, state: "cancelled" };
    if (item.status === "completed" && !item.failure) {
      try {
        const bytes = typeof item.result === "string" && item.result
          ? inlineImage(item.result) : savedImage(home, thread, item.id, item.savedPath);
        const format = bytes && imageFormat(bytes);
        if (bytes && format) return readyOutput({ ...meta, name: "image-" + entry.id + "." + format[1], mimeType: "image/" + format[0] }, bytes);
      } catch { /* Do not include native paths, prompts, or image data in errors. */ }
    }
    return { ...meta, state: "failed" };
  }
}
