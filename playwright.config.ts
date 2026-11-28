import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { defineConfig, devices } from "@playwright/test";

// Run `pnpm run build` first: each worker starts its own e2e/server.ts serving dist/client.
if (!existsSync("dist/client/index.html"))
  throw new Error("Run `pnpm run build` first: the suite serves dist/client.");

export default defineConfig({
  testDir: "e2e",
  // Only TypeScript specs, which lint holds to the suite's own fixtures and their route guard. A spec in any other
  // form is never collected.
  testMatch: "**/*.spec.ts",
  fullyParallel: true,
  // Cap default workers so parallel runs stay fast without saturating CPU or memory with too many Chromium instances.
  workers: process.env.CI ? 4 : Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2))),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { trace: "retain-on-failure" },
  // Full Chromium, not Playwright's headless shell: the shell crashes the page when a service worker calls the
  // badge API, which the worker does for every page it controls (see src/app/badge.ts), and it has no
  // back-forward cache. `pnpm exec playwright install chromium` installs both builds.
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], channel: "chromium" } },
    {
      name: "webkit",
      use: { ...devices["Desktop Safari"] },
      // Engine-independent CSS cascade, stylesheet-order and axe contrast specs run in Chromium only.
      testIgnore: [
        "**/cascade-layers.spec.ts",
        "**/stylesheet-order.spec.ts",
        "**/accessibility.spec.ts",
      ],
    },
  ],
});
