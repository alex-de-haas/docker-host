import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: { alias: { "@hosty-sdk/app/install/react": fileURLToPath(new URL("../../packages/app-sdk/src/install-react.tsx", import.meta.url)), "@": fileURLToPath(new URL("./web/src", import.meta.url)) } },
  test: {
    environment: "node",
    // A native provider may launch the test runner with NODE_ENV=production.
    // React's act helper is available in its test/development build.
    env: { NODE_ENV: "test" },
    // The suites configure the harness through process.env (the Codex binary override, the
    // delegated-token public key, the app id) and clean up after themselves. Run test files one at
    // a time so one file's afterEach cannot delete a variable another file is mid-test relying on —
    // observed once as a spurious failure that then took seven green runs to not reproduce.
    fileParallelism: false,
  },
});
