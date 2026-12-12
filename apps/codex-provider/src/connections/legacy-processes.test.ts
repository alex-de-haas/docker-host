import { expect, test } from "vitest";
import { couldUseLegacyHome, windowsInventoryDrained } from "./legacy-processes.js";

const store = "/apps/provider/cache/provider-runtime/codex-provider";
const current = store + "/g-current";
const couldRead = (command: string, name = "node") =>
  couldUseLegacyHome({ pid: process.pid + 1, name, command }, store, current);

test("protects old wrappers, detached helpers, plain native probes and opaque native argv", () => {
  for (const command of [
    'node "' + store + '/g-previous/apps/codex-provider/dist/main.mjs" --hosty-attempt attempt',
    '/usr/local/bin/codex app-server',
    '"D:\\Program Files\\Codex\\codex.exe" app-server -c cli_auth_credentials_store=file',
    'node /external/probe.mjs "app-server" "-c" setting=true',
    "(codex)", "[node]", "",
  ]) expect(couldRead(command)).toBe(true);
  expect(couldRead("/usr/bin/git status", "git")).toBe(false);
  expect(couldRead("/usr/bin/codex --version", "codex")).toBe(false);
});

test("requires both Windows snapshots to see the service and exclude legacy clients", () => {
  const self = { pid: process.pid, name: "node.exe", command: current + "/main.mjs" };
  const clean = { rows: [self] };
  const drained = (...passes: unknown[]) => windowsInventoryDrained("\uFEFF" + JSON.stringify(passes), store, current);
  expect(drained(clean, clean)).toBe(true);
  for (const command of ["", "codex.exe app-server", 'node "' + store + '/g-old/main.mjs"']) {
    const busy = { rows: [self, { pid: process.pid + 1, name: "node.exe", command }] };
    expect(drained(busy, clean)).toBe(false);
    expect(drained(clean, busy)).toBe(false);
  }
  expect(() => drained(clean)).toThrow("Incomplete process inventory");
  expect(() => drained(clean, { rows: [] })).toThrow("Incomplete process inventory");
  expect(() => drained({ rows: [self, { pid: 0 }] }, clean)).toThrow("Invalid process inventory");
  expect(() => drained(clean, { rows: [self, { pid: process.pid + 1 }] })).toThrow("Incomplete process metadata");
});
