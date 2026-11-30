import { expect, test } from "vitest";
import { couldUseLegacyHome } from "./legacy-processes.js";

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
