import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { compareSizes, measure } from "../../scripts/check-size.ts";

it("distinguishes adding a large callback from shrinking or removing old ones", () => {
  expect(compareSizes({ a: [700], b: [900], c: [401] }, { a: [650, 401], b: [899] })).toEqual({
    growth: ["a [700] -> [650, 401]"],
    reductions: ["b [900] -> [899]", "c [401] -> []"],
  });
});

it("measures real file and function boundaries including UTF-8 prefixes", () => {
  const dir = mkdtempSync(join(tmpdir(), "size-"));
  try {
    const file = join(dir, "feature.ts");
    const sample = (lines: number) =>
      "// 🤠\n".repeat(600) + "function run(){\n" + "  work();\n".repeat(lines - 2) + "}\n";
    writeFileSync(file, sample(400));
    expect(measure([file])).toEqual({});
    writeFileSync(file, sample(401));
    expect(
      Object.values(measure([file]))
        .flat()
        .sort((a, b) => a - b),
    ).toEqual([401, 1001]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
