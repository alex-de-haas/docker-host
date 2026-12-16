import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { codexEngine } from "./provider.js";

it("declares its agent, named speech and storage maintenance interfaces", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  expect(manifest.provides).toEqual(["agent", "speech-to-text", "text-to-speech", "storage-maintenance"]);
  expect(Object.keys(manifest.interfaces)).toEqual(["agent", "speech-to-text", "text-to-speech", "storage-maintenance"]);
  expect(manifest.interfaces["storage-maintenance"]).toEqual([{
    key: "default", endpoint: "http", path: "/api/storage/v1", version: 1, capabilities: ["preview", "apply"],
  }]);
  const mutableGroups = manifest.storageGroups.groups.filter((group: { cleanupInterface?: string }) => group.cleanupInterface === "default");
  expect(mutableGroups.map((group: { id: string }) => group.id).sort()).toEqual(["attachment-upload-staging", "codex-discovery", "codex-marketplace", "native-context", "provider-runtime"]);
  expect(mutableGroups.find((group: { id: string }) => group.id === "native-context").kind).toBe("optional");
  expect(mutableGroups.find((group: { id: string }) => group.id === "provider-runtime").kind).toBe("cache");
  expect(mutableGroups.find((group: { id: string }) => group.id === "attachment-upload-staging")).toMatchObject({
    kind: "cache", paths: ["cache/attachment-upload-staging"],
  });
  expect(codexEngine.storageMaintenance).toMatchObject({ runtimeName: "codex-provider", nativeContext: true });
  expect(manifest.interfaces.agent[0].capabilities.some((capability: string) => capability.startsWith("translation."))).toBe(false);
  for (const kind of ["speech-to-text", "text-to-speech"]) expect(manifest.interfaces[kind][0].capabilities).toContain("implementations.named");
  const choices = codexEngine.settings.authentication.filter(auth => auth.interfaceChoices?.length);
  expect(choices.map(auth => auth.id)).toEqual(["api-key"]);
  expect(choices[0]?.interfaceChoices?.map(choice => choice.label)).toEqual(["Provide speech to text", "Provide text to speech"]);
  expect(codexEngine.capabilities.version).toBe(2);
  expect(codexEngine.capabilities.capabilities).toContain("output.images");
  expect(manifest.interfaces.agent[0].capabilities).toContain("output.images");
  expect(codexEngine.settings.authentication.length).toBeGreaterThan(0);
});
