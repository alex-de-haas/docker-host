import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { claudeEngine } from "./provider.js";

it("declares its agent and storage maintenance interfaces and owns its runtime engine definition", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  expect(manifest.provides).toEqual(["agent", "storage-maintenance"]);
  expect(Object.keys(manifest.interfaces)).toEqual(["agent", "storage-maintenance"]);
  expect(manifest.interfaces["storage-maintenance"]).toEqual([{
    key: "default", endpoint: "http", path: "/api/storage/v1", version: 1, capabilities: ["preview", "apply"],
  }]);
  const mutableGroups = manifest.storageGroups.groups.filter((group: { cleanupInterface?: string }) => group.cleanupInterface === "default");
  expect(mutableGroups.map((group: { id: string }) => group.id).sort()).toEqual(["attachment-upload-staging", "native-context", "provider-runtime"]);
  expect(mutableGroups.find((group: { id: string }) => group.id === "native-context").kind).toBe("optional");
  expect(mutableGroups.find((group: { id: string }) => group.id === "provider-runtime").kind).toBe("cache");
  expect(mutableGroups.find((group: { id: string }) => group.id === "attachment-upload-staging")).toMatchObject({
    kind: "cache", paths: ["cache/attachment-upload-staging"],
  });
  expect(claudeEngine.storageMaintenance).toMatchObject({ runtimeName: "claude-code-provider", nativeContext: true });
  expect(manifest.interfaces.agent[0].capabilities.some((capability: string) => capability.startsWith("translation."))).toBe(false);
  expect(claudeEngine.capabilities.version).toBe(2);
  expect(claudeEngine.settings.authentication.length).toBeGreaterThan(0);
});
