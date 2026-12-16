import { afterEach, expect, it } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_RUN_OUTPUTS } from "@hosty/agent-provider-runtime/harness/output";
import { CodexImages } from "./codex-images.js";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
it("admits only a regular Codex artifact scoped to the current thread and call", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-image-"));
  homes.push(home);
  const thread = path.join(home, "generated_images", "thread");
  mkdirSync(thread, { recursive: true });
  const image = path.join(thread, "call.gif");
  writeFileSync(image, Buffer.from(gif, "base64"));
  const observe = (savedPath: string, id = "call", source = "thread") =>
    new CodexImages().observe({ id, status: "completed", fileId: "native-file", savedPath }, true, source, home);
  expect(observe(image)).toMatchObject({ state: "ready", mimeType: "image/gif" });
  expect(observe(image, "other")?.state).toBe("failed");
  expect(observe(image, "call", "other")?.state).toBe("failed");
  expect(observe(image, "../thread/call")?.state).toBe("failed");
  expect(observe(image, "call", "../generated_images/thread")?.state).toBe("failed");
  const alias = path.join(home, "generated_images", "alias");
  symlinkSync(thread, alias, "junction");
  expect(observe(path.join(alias, "call.gif"), "call", "alias")?.state).toBe("failed");
  const hardlink = path.join(thread, "copy.gif");
  linkSync(image, hardlink);
  expect(observe(hardlink, "copy")?.state).toBe("failed");
});

it("bounds output count, rejects invalid media and deduplicates terminal events", () => {
  const images = new CodexImages();
  const complete = (id: string, result: string, status = "completed") => images.observe({ id, result, status }, true, "thread");
  expect(complete("cancelled", gif, "cancelled")?.state).toBe("cancelled");
  expect(complete("cancelled", gif)).toBeUndefined();
  expect(complete("failed", gif, "failed")?.state).toBe("failed");
  expect(complete("svg", Buffer.from("<svg/>").toString("base64"))?.state).toBe("failed");
  expect(complete("bad", gif + "!")?.state).toBe("failed");
  for (let i = 4; i < MAX_RUN_OUTPUTS; i++) expect(complete(String(i), gif)?.state).toBe("ready");
  expect(complete("excess", gif)).toBeUndefined();
});
