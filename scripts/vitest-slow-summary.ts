#!/usr/bin/env node
/**
 * Formats the slowest test files and structured metrics from a Vitest JSON report as Markdown for
 * GITHUB_STEP_SUMMARY, and optionally writes a versioned machine summary JSON file.
 *
 *   node scripts/vitest-slow-summary.ts <report.json> [shard-label] [--summary-json <path>] [--baseline <path>] [--limit <n>]
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildEnvironmentInfo,
  buildMachineSummary,
  compareRunWithBaseline,
  loadMachineSummary,
} from "../.agents/tools/check-all-lib/performance.ts";
import { writeMachineSummary } from "../.agents/tools/check-all-lib/reporting.ts";
import { parseVitestJsonReport } from "../.agents/tools/check-all-lib/results.ts";
import type {
  BaselineComparison,
  CheckResultRecord,
  MachineSummary,
  ParsedSuiteReport,
  SelectionBreadth,
} from "../.agents/tools/check-all-lib/types.ts";

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

export function summarizeVitestReport(
  report: unknown,
  {
    cwd = process.cwd(),
    shard = "",
    reportPath = null,
    baseline = null,
    baselinePath = null,
  }: {
    cwd?: string | undefined;
    shard?: string | undefined;
    reportPath?: string | null | undefined;
    baseline?: MachineSummary | null | undefined;
    baselinePath?: string | null | undefined;
  } = {},
): { parsed: ParsedSuiteReport; summary: MachineSummary; comparison: BaselineComparison | null } {
  const parsed = parseVitestJsonReport(report, {
    cwd,
    reportPath,
    shard: shard || null,
  });
  return buildSummaryFromParsedVitest(parsed, { shard, baseline, baselinePath });
}

function buildSummaryFromParsedVitest(
  parsed: ParsedSuiteReport,
  {
    shard = "",
    baseline = null,
    baselinePath = null,
  }: {
    shard?: string | undefined;
    baseline?: MachineSummary | null | undefined;
    baselinePath?: string | null | undefined;
  } = {},
): { parsed: ParsedSuiteReport; summary: MachineSummary; comparison: BaselineComparison | null } {
  const hasFailure =
    parsed.completeness === "invalid" ||
    parsed.completeness === "missing" ||
    (parsed.counts.tests_failed ?? 0) > 0 ||
    (parsed.counts.files_failed ?? 0) > 0;
  const warnings =
    parsed.completeness === "complete"
      ? []
      : [
          `test: Vitest JSON report is ${parsed.completeness} (${parsed.diagnostic ?? "no details"}).`,
        ];

  const durationMs = parsed.suiteDurationMs ?? 0;
  const checkRecord: CheckResultRecord = {
    name: "test",
    check: "test",
    status: hasFailure ? "fail" : "pass",
    queued: 0,
    seconds: durationMs / 1000,
    counts: parsed.counts,
    report: {
      kind: "vitest",
      completeness: parsed.completeness,
      reportPath: parsed.reportPath,
      diagnostic: parsed.diagnostic,
      webkitContainer: false,
      projects: [],
      shard: shard || null,
    },
    metrics: {
      timing: {
        durationMs: Math.round(durationMs),
        queuedMs: 0,
        suiteDurationMs: parsed.suiteDurationMs,
        fixtureStartupMs: parsed.fixtureStartupMs,
        beforeHooksMs: parsed.beforeHooksMs,
      },
      retries: parsed.retries,
      memory: { peakRssBytes: null, source: null },
      selection: {
        scope: shard ? "sharded" : "unknown",
        selectedFiles: parsed.selectedFiles,
        selectedTests: parsed.selectedTests,
        selectedProjects: [],
        shard: shard || null,
      },
    },
  };

  const selection: SelectionBreadth = {
    scope: shard ? "sharded" : "unknown",
    totalKnownChecks: 1,
    selectedChecks: ["test"],
    skippedChecks: [],
    selectedFiles: parsed.selectedFiles,
    selectedTests: parsed.selectedTests,
    selectedProjects: [],
    shard: shard || null,
  };

  const environment = buildEnvironmentInfo({ ci: Boolean(process.env.CI) });
  const preliminary = buildMachineSummary({
    runner: "vitest-slow-summary",
    results: [checkRecord],
    warnings,
    interrupted: false,
    wallSeconds: durationMs / 1000,
    environment,
    selection,
    exitCode: hasFailure ? 1 : 0,
  });

  const comparison = baseline
    ? compareRunWithBaseline(preliminary, baseline, { baselinePath })
    : null;
  const summary = buildMachineSummary({
    runner: "vitest-slow-summary",
    results: [checkRecord],
    warnings,
    interrupted: false,
    wallSeconds: durationMs / 1000,
    environment,
    selection,
    exitCode: hasFailure ? 1 : 0,
    comparison,
    generatedAt: preliminary.generatedAt,
  });

  return { parsed, summary, comparison };
}

export function formatSlowFilesSummary(
  report: unknown,
  {
    cwd = process.cwd(),
    limit = 10,
    shard = "",
    comparison = null,
  }: {
    cwd?: string | undefined;
    limit?: number | undefined;
    shard?: string | undefined;
    comparison?: BaselineComparison | null | undefined;
  } = {},
): string {
  const parsed = parseVitestJsonReport(report, { cwd, shard: shard || null });
  if (parsed.completeness === "invalid" || parsed.completeness === "missing") {
    throw new Error(parsed.diagnostic ?? "Invalid Vitest JSON report: missing testResults array.");
  }

  const files = [...parsed.files]
    .sort((a, b) => b.durationMs - a.durationMs || a.file.localeCompare(b.file))
    .slice(0, limit);

  const heading = shard ? `### Slowest test files (shard ${shard})` : "### Slowest test files";
  const passed = parsed.counts.tests_passed ?? 0;
  const failed = parsed.counts.tests_failed ?? 0;
  const skipped = parsed.counts.tests_skipped ?? 0;
  const total = parsed.counts.tests ?? passed + failed + skipped;
  const counts = `${parsed.counts.files ?? files.length} files, ${total} tests (${passed} passed, ${failed} failed, ${skipped} skipped)`;

  const metaParts: string[] = [];
  if (parsed.suiteDurationMs !== null) {
    metaParts.push(`elapsed ${formatDuration(parsed.suiteDurationMs)}`);
  }
  if (parsed.fixtureStartupMs !== null) {
    metaParts.push(`startup ${formatDuration(parsed.fixtureStartupMs)}`);
  }
  if (parsed.retries.retries !== null) {
    metaParts.push(`retries ${parsed.retries.retries}`);
  }

  const rows = files.map(
    (entry) =>
      `| \`${entry.file}\` | ${entry.testCount} | ${entry.status} | ${formatDuration(entry.durationMs)} |`,
  );

  const lines = [heading, "", counts];
  if (metaParts.length > 0) lines.push("", metaParts.join(" · "));
  if (parsed.completeness === "partial" && parsed.diagnostic) {
    lines.push("", `Warning: partial report (${parsed.diagnostic})`);
  }
  lines.push("", "| File | Tests | Status | Duration |", "| --- | ---: | --- | ---: |", ...rows);
  if (comparison && comparison.advisories.length > 0) {
    lines.push("", "Advisory performance changes:");
    for (const advisory of comparison.advisories) {
      lines.push(`- ${advisory.message}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function parseCliArgs(argv: readonly string[]): {
  reportPath?: string | undefined;
  shard: string;
  summaryJsonPath?: string | undefined;
  baselinePath?: string | undefined;
  limit: number;
} {
  const positionals: string[] = [];
  let shard = "";
  let summaryJsonPath: string | undefined;
  let baselinePath: string | undefined;
  let limit = 10;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--summary-json" || arg.startsWith("--summary-json=")) {
      summaryJsonPath = arg === "--summary-json" ? argv[++i] : arg.slice("--summary-json=".length);
      if (!summaryJsonPath) throw new Error("--summary-json requires a path.");
    } else if (arg === "--baseline" || arg.startsWith("--baseline=")) {
      baselinePath = arg === "--baseline" ? argv[++i] : arg.slice("--baseline=".length);
      if (!baselinePath) throw new Error("--baseline requires a path.");
    } else if (arg === "--shard" || arg.startsWith("--shard=")) {
      const value = arg === "--shard" ? argv[++i] : arg.slice("--shard=".length);
      if (!value) throw new Error("--shard requires a label.");
      shard = value;
    } else if (arg === "--limit" || arg.startsWith("--limit=")) {
      const raw = arg === "--limit" ? argv[++i] : arg.slice("--limit=".length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--limit must be a positive integer, got ${JSON.stringify(raw)}.`);
      }
      limit = parsed;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  return {
    reportPath: positionals[0],
    shard: shard || positionals[1] || "",
    summaryJsonPath,
    baselinePath,
    limit,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let cli;
  try {
    cli = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  if (!cli.reportPath) {
    process.stderr.write(
      "Usage: vitest-slow-summary.ts <report.json> [shard-label] [--summary-json <path>] [--baseline <path>] [--limit <n>]\n",
    );
    process.exit(2);
  }
  if (!existsSync(cli.reportPath)) {
    process.stderr.write(
      `Vitest JSON report not found at ${cli.reportPath}; skipping slow-file summary.\n`,
    );
    if (cli.summaryJsonPath) {
      const missing: ParsedSuiteReport = {
        kind: "vitest",
        completeness: "missing",
        reportPath: cli.reportPath,
        diagnostic: `Vitest JSON report not found at ${cli.reportPath}.`,
        counts: {},
        suiteDurationMs: null,
        fixtureStartupMs: null,
        beforeHooksMs: null,
        retries: { retries: null, retriedTests: null, flakyTests: null, source: "unavailable" },
        selectedFiles: null,
        selectedTests: null,
        selectedProjects: [],
        shard: cli.shard || null,
        files: [],
      };
      const { summary } = buildSummaryFromParsedVitest(missing, { shard: cli.shard });
      writeMachineSummary(cli.summaryJsonPath, summary);
    }
    process.exit(0);
  }
  try {
    const report = JSON.parse(readFileSync(cli.reportPath, "utf8")) as unknown;
    const baseline = cli.baselinePath ? loadMachineSummary(cli.baselinePath) : null;
    if (cli.baselinePath && !baseline) {
      process.stderr.write(
        `Warning: baseline summary at ${cli.baselinePath} could not be loaded; skipping comparison.\n`,
      );
    }
    const { summary, comparison } = summarizeVitestReport(report, {
      shard: cli.shard,
      reportPath: cli.reportPath,
      baseline,
      baselinePath: cli.baselinePath ?? null,
    });
    if (cli.summaryJsonPath) {
      writeMachineSummary(cli.summaryJsonPath, summary);
    }
    const markdown = formatSlowFilesSummary(report, {
      shard: cli.shard,
      limit: cli.limit,
      comparison,
    });
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
    } else {
      process.stdout.write(markdown);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (cli.summaryJsonPath) {
      const invalid: ParsedSuiteReport = {
        kind: "vitest",
        completeness: "invalid",
        reportPath: cli.reportPath,
        diagnostic: message,
        counts: {},
        suiteDurationMs: null,
        fixtureStartupMs: null,
        beforeHooksMs: null,
        retries: { retries: null, retriedTests: null, flakyTests: null, source: "unavailable" },
        selectedFiles: null,
        selectedTests: null,
        selectedProjects: [],
        shard: cli.shard || null,
        files: [],
      };
      const { summary } = buildSummaryFromParsedVitest(invalid, { shard: cli.shard });
      writeMachineSummary(cli.summaryJsonPath, summary);
    }
    process.stderr.write(`Unable to summarize Vitest JSON report: ${message}\n`);
  }
}
