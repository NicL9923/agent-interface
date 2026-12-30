// The server tests under Bun, the runtime production uses: `pnpm run test:bun`.
import { readdirSync, readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

// UI tests run in jsdom on Node; they exercise the browser client, not the server.
const uiTests = readdirSync(new URL("tests", import.meta.url), {
  recursive: true,
  encoding: "utf8",
})
  .map((name) => name.replaceAll("\\", "/"))
  .filter((name) => name.endsWith(".test.ts"))
  .filter((name) =>
    readFileSync(new URL(`tests/${name}`, import.meta.url), "utf8").includes(
      "@vitest-environment jsdom",
    ),
  )
  .map((name) => `tests/${name}`);

export default defineConfig({
  test: {
    isolate: false,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    exclude: uiTests,
    globalSetup: ["tests/global-setup-bun.ts"],
    setupFiles: ["tests/reset-modules.ts", "tests/setup-ui.ts"],
    testTimeout: 15000,
  },
});
