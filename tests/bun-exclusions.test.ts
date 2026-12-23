import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BUN_EXCLUSIONS } from "./bun-exclusions";

it("lists only tests that exist, so an exclusion cannot outlive a rename or a fix that moved it", () => {
  const stale = BUN_EXCLUSIONS.filter(
    ({ file, test }) =>
      !readFileSync(new URL(`../${file}`, import.meta.url), "utf8").includes(test),
  );
  expect(stale).toEqual([]);
});
