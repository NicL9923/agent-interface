import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    isolate: false,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    setupFiles: ["tests/reset-modules.ts", "tests/setup-ui.ts"],
    testTimeout: 15000,
  },
});
