import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const mcpToken = process.env.VELOCITRON_MCP_TOKEN ??
  "0123456789abcdef0123456789abcdef";

const workspaceFixtureRoot = fileURLToPath(
  new URL("tests/browser/fixtures/workspace", import.meta.url),
);

export default defineConfig({
  testDir: "tests/browser",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  use: {
    baseURL: "http://127.0.0.1:4173",
    browserName: "chromium",
    permissions: ["clipboard-read", "clipboard-write"],
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: "pnpm run start",
      env: {
        VELOCITRON_MCP_TOKEN: mcpToken,
      },
      url: "http://127.0.0.1:4173",
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      // The 4173 server above owns the single build (via `pnpm run start`);
      // this one only starts the already-built server on a second port with a
      // workspace root so workspace mode can be exercised end-to-end. It waits
      // for the primary server to answer (proof the shared build finished)
      // before starting, so it never races the first server's
      // `tsc -b --clean` rebuild of dist.
      command: "node tests/wait-for-primary.mjs && pnpm run start:prebuilt",
      env: {
        VELOCITRON_MCP_TOKEN: mcpToken,
        VELOCITRON_WORKSPACE: workspaceFixtureRoot,
        PORT: "4174",
      },
      url: "http://127.0.0.1:4174",
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
