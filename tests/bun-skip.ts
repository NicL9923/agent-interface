// Loaded only by vitest.bun.config.ts.
import { beforeEach } from "vitest";
import { BUN_EXCLUSIONS } from "./bun-exclusions";

beforeEach((context) => {
  const excluded = BUN_EXCLUSIONS.find(
    (entry) =>
      context.task.name === entry.test && context.task.file.filepath.endsWith(`/${entry.file}`),
  );
  if (excluded) context.skip(excluded.reason);
});
