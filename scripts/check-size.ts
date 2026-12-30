import { format } from "oxfmt";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const budgetPath = new URL("./size-budgets.json", import.meta.url);
type Budgets = Record<string, number[]>;
interface Diagnostic {
  filename: string;
  code: string;
  labels: { span: { offset: number; length: number; line: number } }[];
}

// Use the pinned linter's source spans. Anonymous callbacks in a file share
// a descending list of ceilings, so adding another oversized one still fails.
export function measure(paths: string[]): Budgets {
  const result = spawnSync(
    "oxlint",
    ["--disable-nested-config", "-c", "scripts/size-rules.json", "-f", "json", ...paths],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  const report = JSON.parse(result.stdout) as {
    diagnostics: Diagnostic[];
    number_of_files: number;
  };
  if (!report.number_of_files || result.status !== (report.diagnostics.length ? 1 : 0))
    throw new Error(result.stderr || "Incomplete Oxlint size report");
  const sizes: Budgets = {};
  for (const { filename, code, labels } of report.diagnostics) {
    const span = labels[0]?.span;
    if (!span || !["eslint(max-lines)", "eslint(max-lines-per-function)"].includes(code))
      throw new Error("Unexpected Oxlint finding in " + filename + ": " + code);
    const file = filename.replaceAll("\\", "/");
    if (code === "eslint(max-lines)") sizes[file] = [span.line];
    else {
      const lines = readFileSync(filename)
        .subarray(span.offset, span.offset + span.length)
        .toString()
        .split("\n").length;
      (sizes[file + " functions"] ??= []).push(lines);
    }
  }
  for (const lengths of Object.values(sizes)) lengths.sort((a, b) => b - a);
  return Object.fromEntries(Object.entries(sizes).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function compareSizes(previous: Budgets, current: Budgets) {
  const growth: string[] = [],
    reductions: string[] = [];
  for (const key of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    const before = previous[key] ?? [],
      after = current[key] ?? [];
    if (before.length === after.length && after.every((n, i) => n === before[i])) continue;
    const larger = after.some((n, i) => n > (before[i] ?? 0));
    (larger ? growth : reductions).push(
      key + " [" + before.join(", ") + "] -> [" + after.join(", ") + "]",
    );
  }
  return { growth, reductions };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const current = measure(["src", "scripts", "tests", "e2e", ".agents/tools", "ios/tools"]);
  const previous = JSON.parse(readFileSync(budgetPath, "utf8")) as Budgets;
  const { growth, reductions } = compareSizes(previous, current);
  if (growth.length) {
    console.error("Split oversized files or functions before merging:\n" + growth.join("\n"));
    process.exitCode = 1;
  } else if (reductions.length) {
    if (process.argv[2] === "--tighten")
      writeFileSync(
        budgetPath,
        (await format("size-budgets.json", JSON.stringify(current), { printWidth: 100 })).code,
      );
    else {
      console.error(
        "Lower stale ceilings with pnpm run lint:size --tighten:\n" + reductions.join("\n"),
      );
      process.exitCode = 1;
    }
  }
}
