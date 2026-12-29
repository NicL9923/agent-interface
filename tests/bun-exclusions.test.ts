import { execFileSync } from "node:child_process";
import { relative } from "node:path";
import { expect, it } from "vitest";
import { BUN_EXCLUSIONS } from "./bun-exclusions";

type Collected = { file: string; name: string };
function countMatches(entry: { file: string; test: string }, collected: Collected[]) {
  return collected.filter(
    ({ file, name }) =>
      relative(process.cwd(), file).replaceAll("\\", "/") === entry.file &&
      name.split(" > ").at(-1) === entry.test,
  ).length;
}

it("each Bun exclusion matches exactly one collected test by file and leaf title", () => {
  const files = [...new Set(BUN_EXCLUSIONS.map((entry) => entry.file))];
  if (!files.length) return;
  const collected: Collected[] = JSON.parse(
    execFileSync("node", ["node_modules/vitest/vitest.mjs", "list", ...files, "--json"], {
      encoding: "utf8",
    }),
  );
  expect(BUN_EXCLUSIONS.filter((entry) => countMatches(entry, collected) !== 1)).toEqual([]);
});

it("distinguishes a renamed test from duplicates in separate suites", () => {
  const entry = { file: "tests/example.test.ts", test: "uploads" };
  const first = { file: entry.file, name: "desktop > uploads" };
  expect(countMatches(entry, [{ ...first, name: "desktop > uploads data" }])).toBe(0);
  expect(countMatches(entry, [first, { ...first, name: "mobile > uploads" }])).toBe(2);
});
