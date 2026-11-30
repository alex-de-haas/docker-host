import { expect, it } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OllamaConnections } from "./connections.js";

it("requires the Ollama file's conversation owner and preserves other conversations in the same account", async () => {
  const data = await mkdtemp(path.join(os.tmpdir(), "ollama-context-"));
  const provider = new OllamaConnections(data, null, { get: async () => null, set: async () => {}, delete: async () => {} });
  try {
    const root = path.join(data, "provider-sessions", "account", "1", "ollama"); await mkdir(root, { recursive: true });
    const target = { sessionId: "chat", nativeId: "native", bindings: [{ connectionId: "account", connectionRevision: 1, harnessKind: "ollama" }] };
    const payload = { version: 1, id: "native", conversation: "other", resource: "{}", messages: [], effects: [], summary: "private" };
    const file = path.join(root, "native.json"); await writeFile(file, JSON.stringify(payload));
    await writeFile(path.join(root, "other.json"), "sibling");
    await expect(provider.eraseNativeContext(target, "apply")).rejects.toMatchObject({ code: "native_context_conflict" });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(payload);
    await writeFile(file, JSON.stringify({ ...payload, conversation: "chat" }));
    expect((await provider.eraseNativeContext(target, "apply")).files).toBe(1);
    await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(root, "other.json"), "utf8")).toBe("sibling");
  } finally { await provider.shutdown(); await rm(data, { recursive: true, force: true }); }
});
