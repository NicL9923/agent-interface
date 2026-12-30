#!/usr/bin/env node
/**
 * Formats the slowest test files from a Vitest JSON report as Markdown for GITHUB_STEP_SUMMARY.
 *
 *   node scripts/vitest-slow-summary.ts path/to/vitest-report.json [shard-label]
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function relativeDisplay(filePath: string | undefined, cwd: string): string {
  if (!filePath) return "(unknown)";
  const rel = relative(cwd, filePath).replaceAll("\\", "/");
  return rel && !rel.startsWith("..") ? rel : filePath;
}

export function formatSlowFilesSummary(
  report: unknown,
  {
    cwd = process.cwd(),
    limit = 10,
    shard = "",
  }: { cwd?: string | undefined; limit?: number | undefined; shard?: string | undefined } = {},
): string {
  const data = report as {
    testResults?: unknown;
    numPassedTests?: unknown;
    numFailedTests?: unknown;
    numPendingTests?: unknown;
    numTodoTests?: unknown;
    numTotalTests?: unknown;
  } | null;
  if (!data || typeof data !== "object" || !Array.isArray(data.testResults)) {
    throw new Error("Invalid Vitest JSON report: missing testResults array.");
  }
  const files = (
    data.testResults as Array<{
      name?: string;
      startTime?: unknown;
      endTime?: unknown;
      status?: unknown;
      assertionResults?: unknown;
    }>
  )
    .map((entry) => {
      const start = typeof entry.startTime === "number" ? entry.startTime : 0;
      const end = typeof entry.endTime === "number" ? entry.endTime : start;
      const durationMs = Math.max(0, end - start);
      const testCount = Array.isArray(entry.assertionResults) ? entry.assertionResults.length : 0;
      return {
        file: relativeDisplay(entry.name, cwd),
        testCount,
        status: typeof entry.status === "string" ? entry.status : "unknown",
        durationMs,
      };
    })
    .sort((a, b) => b.durationMs - a.durationMs || a.file.localeCompare(b.file))
    .slice(0, limit);

  const heading = shard ? `### Slowest test files (shard ${shard})` : "### Slowest test files";
  const passed = Number(data.numPassedTests ?? 0);
  const failed = Number(data.numFailedTests ?? 0);
  const skipped = Number(data.numPendingTests ?? 0) + Number(data.numTodoTests ?? 0);
  const total = Number(data.numTotalTests ?? passed + failed + skipped);
  const counts = `${data.testResults.length} files, ${total} tests (${passed} passed, ${failed} failed, ${skipped} skipped)`;

  const rows = files.map(
    (entry) =>
      `| \`${entry.file}\` | ${entry.testCount} | ${entry.status} | ${formatDuration(entry.durationMs)} |`,
  );

  return [
    heading,
    "",
    counts,
    "",
    "| File | Tests | Status | Duration |",
    "| --- | ---: | --- | ---: |",
    ...rows,
    "",
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [reportPath, shard = ""] = process.argv.slice(2);
  if (!reportPath) {
    process.stderr.write("Usage: vitest-slow-summary.ts <report.json> [shard-label]\n");
    process.exit(2);
  }
  if (!existsSync(reportPath)) {
    process.stderr.write(
      `Vitest JSON report not found at ${reportPath}; skipping slow-file summary.\n`,
    );
    process.exit(0);
  }
  try {
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as unknown;
    const markdown = formatSlowFilesSummary(report, { shard });
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
    } else {
      process.stdout.write(markdown);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Unable to summarize Vitest JSON report: ${message}\n`);
  }
}
