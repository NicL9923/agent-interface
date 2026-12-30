/**
 * Versioned machine summary construction, bounded run history, and advisory performance comparison.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import {
  CHECK_REPORT_SCHEMA_VERSION,
  type AdvisoryWarning,
  type BaselineComparison,
  type CheckResultRecord,
  type ComparisonThresholds,
  type EnvironmentInfo,
  type HeavyLockMode,
  type MachineSummary,
  type MachineSummaryTotals,
  type SelectionBreadth,
  type SkippedComparison,
} from "./types.ts";

export const DEFAULT_COMPARISON_THRESHOLDS: ComparisonThresholds = {
  durationRatio: 1.25,
  durationMinDeltaMs: 500,
  startupRatio: 1.3,
  startupMinDeltaMs: 250,
  memoryRatio: 1.25,
  memoryMinDeltaBytes: 64 * 1024 * 1024,
  selectionDropRatio: 0.1,
};

function parseNodeMajor(version: string): number | null {
  const match = version.replace(/^v/, "").match(/^(\d+)/);
  return match?.[1] ? Number(match[1]) : null;
}

export function buildEnvironmentInfo({
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
  cpuCount = cpus().length,
  ci = Boolean(process.env.CI),
  lockMode = null,
  heavySlots = 1,
  webkitContainerUsed = false,
}: {
  platform?: string | undefined;
  arch?: string | undefined;
  nodeVersion?: string | undefined;
  cpuCount?: number | undefined;
  ci?: boolean | undefined;
  lockMode?: HeavyLockMode | null | undefined;
  heavySlots?: number | undefined;
  webkitContainerUsed?: boolean | undefined;
} = {}): EnvironmentInfo {
  return {
    platform,
    arch,
    nodeVersion,
    nodeMajor: parseNodeMajor(nodeVersion),
    cpuCount,
    ci,
    lockMode,
    heavySlots,
    webkitContainerUsed,
  };
}

function sumNullable(values: readonly (number | null)[]): number | null {
  let sawAny = false;
  let total = 0;
  for (const value of values) {
    if (value === null) continue;
    sawAny = true;
    total += value;
  }
  return sawAny ? total : null;
}

function maxNullable(values: readonly (number | null)[]): number | null {
  let best: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    best = best === null ? value : Math.max(best, value);
  }
  return best;
}

export function computeSummaryTotals(
  results: readonly CheckResultRecord[],
  wallSeconds: number,
): MachineSummaryTotals {
  const checksPassed = results.filter((r) => r.status === "pass").length;
  const checksSkipped = results.filter((r) => r.status === "skipped").length;
  const checksFailed = results.filter((r) => r.status !== "pass" && r.status !== "skipped").length;
  const incompleteReports = results
    .filter(
      (r) =>
        r.report &&
        r.report.kind !== null &&
        r.report.completeness !== "complete" &&
        r.report.completeness !== "not_applicable",
    )
    .map((r) => `${r.name} (${r.report?.completeness ?? "unknown"})`);

  const suiteResults = results.filter(
    (r) => r.report?.kind === "vitest" || r.report?.kind === "playwright",
  );
  const testsTotal = sumNullable(suiteResults.map((r) => r.counts.tests ?? null));
  const testsPassed = sumNullable(suiteResults.map((r) => r.counts.tests_passed ?? null));
  const testsFailed = sumNullable(
    suiteResults.map((r) => r.counts.tests_failed ?? r.counts.failed ?? null),
  );
  const testsSkipped = sumNullable(
    suiteResults.map((r) => r.counts.tests_skipped ?? r.counts.skipped ?? null),
  );
  const testsFlaky = sumNullable(
    suiteResults.map((r) => r.counts.tests_flaky ?? r.counts.flaky ?? null),
  );
  const retriesTotal = sumNullable(suiteResults.map((r) => r.metrics?.retries.retries ?? null));
  const peakRssBytes = maxNullable(results.map((r) => r.metrics?.memory.peakRssBytes ?? null));
  const queuedSeconds = results.reduce((acc, r) => acc + r.queued, 0);

  return {
    checksTotal: results.length,
    checksPassed,
    checksFailed,
    checksSkipped,
    testsTotal,
    testsPassed,
    testsFailed,
    testsSkipped,
    testsFlaky,
    retriesTotal,
    incompleteReports,
    peakRssBytes,
    wallSeconds,
    queuedSeconds,
  };
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.length === sortedB.length && sortedA.every((value, idx) => value === sortedB[idx]);
}

function comparabilityMismatchReason(
  current: MachineSummary,
  baseline: MachineSummary,
  curCheck: CheckResultRecord,
  baseCheck: CheckResultRecord,
): string | null {
  const baseSchemaVersion: number = baseline.schemaVersion;
  if (baseSchemaVersion !== CHECK_REPORT_SCHEMA_VERSION) {
    return `baseline schemaVersion ${baseSchemaVersion} does not match ${CHECK_REPORT_SCHEMA_VERSION}`;
  }
  if (current.environment.platform !== baseline.environment.platform) {
    return `platform differs (${current.environment.platform} vs ${baseline.environment.platform})`;
  }
  if (current.environment.arch !== baseline.environment.arch) {
    return `arch differs (${current.environment.arch} vs ${baseline.environment.arch})`;
  }
  if (current.environment.nodeMajor !== baseline.environment.nodeMajor) {
    return `node major differs (${current.environment.nodeMajor ?? "?"} vs ${baseline.environment.nodeMajor ?? "?"})`;
  }
  if (current.environment.ci !== baseline.environment.ci) {
    return `CI mode differs (${current.environment.ci} vs ${baseline.environment.ci})`;
  }
  if (current.runner !== baseline.runner) return "runner differs";
  if (
    current.environment.cpuCount !== baseline.environment.cpuCount ||
    current.environment.heavySlots !== baseline.environment.heavySlots
  )
    return "parallelism differs";
  if (!sameStringSet(current.selection.selectedChecks, baseline.selection.selectedChecks))
    return "selected checks differ";
  if (!eligibleBaseline(baseline)) return "baseline failed or is incomplete";
  if (curCheck.status !== "pass" || baseCheck.status !== "pass") {
    return `check did not pass in both runs (${curCheck.status} vs ${baseCheck.status})`;
  }
  const curKind = curCheck.report?.kind ?? null;
  const baseKind = baseCheck.report?.kind ?? null;
  if (curKind !== baseKind)
    return `report kind differs (${curKind ?? "none"} vs ${baseKind ?? "none"})`;
  if (curKind !== null) {
    if (curCheck.report?.completeness !== "complete") {
      return `current report is ${curCheck.report?.completeness ?? "missing"}`;
    }
    if (baseCheck.report?.completeness !== "complete") {
      return `baseline report is ${baseCheck.report?.completeness ?? "missing"}`;
    }
  }
  if (Boolean(curCheck.report?.webkitContainer) !== Boolean(baseCheck.report?.webkitContainer)) {
    return "WebKit container mode differs";
  }
  const curShard = curCheck.metrics?.selection.shard ?? curCheck.report?.shard ?? null;
  const baseShard = baseCheck.metrics?.selection.shard ?? baseCheck.report?.shard ?? null;
  if (curShard !== baseShard) {
    return `shard differs (${curShard ?? "unsharded"} vs ${baseShard ?? "unsharded"})`;
  }
  const curProjects =
    curCheck.metrics?.selection.selectedProjects ?? curCheck.report?.projects ?? [];
  const baseProjects =
    baseCheck.metrics?.selection.selectedProjects ?? baseCheck.report?.projects ?? [];
  if (!sameStringSet(curProjects, baseProjects)) {
    return `projects differ (${curProjects.join(",") || "none"} vs ${baseProjects.join(",") || "none"})`;
  }
  return null;
}

function formatRatioPercent(baseline: number, current: number): string {
  if (baseline <= 0) return "new";
  return `+${Math.round(((current - baseline) / baseline) * 100)}%`;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(0)} MiB`;
}

export function compareRunWithBaseline(
  current: MachineSummary,
  baseline: MachineSummary,
  {
    baselinePath = null,
    thresholds = DEFAULT_COMPARISON_THRESHOLDS,
  }: {
    baselinePath?: string | null | undefined;
    thresholds?: ComparisonThresholds | undefined;
  } = {},
): BaselineComparison {
  const baseByName = new Map(baseline.checks.map((c) => [c.name, c]));
  const comparableChecks: string[] = [];
  const skippedComparisons: SkippedComparison[] = [];
  const advisories: AdvisoryWarning[] = [];

  for (const curCheck of current.checks) {
    const baseCheck = baseByName.get(curCheck.name);
    if (!baseCheck) {
      skippedComparisons.push({ check: curCheck.name, reason: "absent from baseline" });
      continue;
    }
    const mismatch = comparabilityMismatchReason(current, baseline, curCheck, baseCheck);
    if (mismatch) {
      skippedComparisons.push({ check: curCheck.name, reason: mismatch });
      continue;
    }
    comparableChecks.push(curCheck.name);

    const curTiming = curCheck.metrics?.timing;
    const baseTiming = baseCheck.metrics?.timing;
    if (curTiming && baseTiming) {
      const durDelta = curTiming.durationMs - baseTiming.durationMs;
      if (
        baseTiming.durationMs > 0 &&
        durDelta >= thresholds.durationMinDeltaMs &&
        curTiming.durationMs >= baseTiming.durationMs * thresholds.durationRatio
      ) {
        advisories.push({
          severity: "advisory",
          check: curCheck.name,
          metric: "durationMs",
          message: `${curCheck.name} duration regressed from ${(baseTiming.durationMs / 1000).toFixed(2)}s to ${(curTiming.durationMs / 1000).toFixed(2)}s (${formatRatioPercent(baseTiming.durationMs, curTiming.durationMs)})`,
          baselineValue: baseTiming.durationMs,
          currentValue: curTiming.durationMs,
          delta: durDelta,
          ratio: curTiming.durationMs / baseTiming.durationMs,
        });
      }

      if (curTiming.fixtureStartupMs !== null && baseTiming.fixtureStartupMs !== null) {
        const startupDelta = curTiming.fixtureStartupMs - baseTiming.fixtureStartupMs;
        if (
          baseTiming.fixtureStartupMs > 0 &&
          startupDelta >= thresholds.startupMinDeltaMs &&
          curTiming.fixtureStartupMs >= baseTiming.fixtureStartupMs * thresholds.startupRatio
        ) {
          advisories.push({
            severity: "advisory",
            check: curCheck.name,
            metric: "fixtureStartupMs",
            message: `${curCheck.name} fixture startup regressed from ${Math.round(baseTiming.fixtureStartupMs)}ms to ${Math.round(curTiming.fixtureStartupMs)}ms (${formatRatioPercent(baseTiming.fixtureStartupMs, curTiming.fixtureStartupMs)})`,
            baselineValue: baseTiming.fixtureStartupMs,
            currentValue: curTiming.fixtureStartupMs,
            delta: startupDelta,
            ratio: curTiming.fixtureStartupMs / baseTiming.fixtureStartupMs,
          });
        }
      }
    }

    const curMem = curCheck.metrics?.memory.peakRssBytes ?? null;
    const baseMem = baseCheck.metrics?.memory.peakRssBytes ?? null;
    if (curMem !== null && baseMem !== null && baseMem > 0) {
      const memDelta = curMem - baseMem;
      if (
        memDelta >= thresholds.memoryMinDeltaBytes &&
        curMem >= baseMem * thresholds.memoryRatio
      ) {
        advisories.push({
          severity: "advisory",
          check: curCheck.name,
          metric: "peakRssBytes",
          message: `${curCheck.name} peak RSS grew from ${formatMiB(baseMem)} to ${formatMiB(curMem)} (${formatRatioPercent(baseMem, curMem)})`,
          baselineValue: baseMem,
          currentValue: curMem,
          delta: memDelta,
          ratio: curMem / baseMem,
        });
      }
    }

    const curRetries = curCheck.metrics?.retries.retries ?? null;
    const baseRetries = baseCheck.metrics?.retries.retries ?? null;
    if (curRetries !== null && baseRetries !== null && curRetries > baseRetries) {
      advisories.push({
        severity: "advisory",
        check: curCheck.name,
        metric: "retries",
        message: `${curCheck.name} retries increased from ${baseRetries} to ${curRetries}`,
        baselineValue: baseRetries,
        currentValue: curRetries,
        delta: curRetries - baseRetries,
        ratio: baseRetries > 0 ? curRetries / baseRetries : null,
      });
    }

    const curFlaky = curCheck.metrics?.retries.flakyTests ?? null;
    const baseFlaky = baseCheck.metrics?.retries.flakyTests ?? null;
    if (curFlaky !== null && baseFlaky !== null && curFlaky > baseFlaky) {
      advisories.push({
        severity: "advisory",
        check: curCheck.name,
        metric: "flakyTests",
        message: `${curCheck.name} flaky tests increased from ${baseFlaky} to ${curFlaky}`,
        baselineValue: baseFlaky,
        currentValue: curFlaky,
        delta: curFlaky - baseFlaky,
        ratio: baseFlaky > 0 ? curFlaky / baseFlaky : null,
      });
    }

    const curTests = curCheck.metrics?.selection.selectedTests ?? null;
    const baseTests = baseCheck.metrics?.selection.selectedTests ?? null;
    if (curTests !== null && baseTests !== null && baseTests > 0) {
      const dropRatio = (baseTests - curTests) / baseTests;
      if (dropRatio >= thresholds.selectionDropRatio) {
        advisories.push({
          severity: "advisory",
          check: curCheck.name,
          metric: "selection",
          message: `${curCheck.name} selection narrowed from ${baseTests} tests to ${curTests} tests (-${Math.round(dropRatio * 100)}%)`,
          baselineValue: baseTests,
          currentValue: curTests,
          delta: curTests - baseTests,
          ratio: curTests / baseTests,
        });
      }
    }
  }

  return {
    baselineGeneratedAt: baseline.generatedAt,
    baselinePath,
    comparableChecks,
    skippedComparisons,
    advisories,
  };
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((name) => typeof name === "string");
}

function objectRecord(value: unknown) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Validate every nested field group the comparison reads from on-disk history.
function isMachineSummary(value: unknown): value is MachineSummary {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Partial<MachineSummary>;
  return (
    record.schemaVersion === CHECK_REPORT_SCHEMA_VERSION &&
    typeof record.generatedAt === "string" &&
    objectRecord(record.environment) &&
    stringList(record.selection?.selectedChecks) &&
    Array.isArray(record.checks) &&
    record.checks.every(
      (c) =>
        typeof c?.name === "string" &&
        (!c.report || stringList(c.report.projects)) &&
        (!c.metrics ||
          (stringList(c.metrics.selection?.selectedProjects) &&
            typeof c.metrics.timing?.durationMs === "number" &&
            objectRecord(c.metrics.memory) &&
            objectRecord(c.metrics.retries))),
    )
  );
}

export function loadMachineSummary(path: string): MachineSummary | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isMachineSummary(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function findLatestComparableBaseline(
  cache: string,
  current: MachineSummary,
): { summary: MachineSummary; path: string } | null {
  const historyDir = join(cache, "history");
  if (!existsSync(historyDir)) return null;
  const files = readdirSync(historyDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .reverse();
  for (const name of files) {
    const fullPath = join(historyDir, name);
    const candidate = loadMachineSummary(fullPath);
    if (!candidate) continue;
    const comparison = compareRunWithBaseline(current, candidate, { baselinePath: fullPath });
    if (comparison.comparableChecks.length > 0) {
      return { summary: candidate, path: fullPath };
    }
  }
  return null;
}

function eligibleBaseline(summary: MachineSummary) {
  return (
    summary.interrupted === false &&
    summary.exitCode === 0 &&
    summary.checks.some((c) => c.status === "pass") &&
    summary.checks.every(
      (c) =>
        c.status === "skipped" ||
        (c.status === "pass" && (!c.report?.kind || c.report.completeness === "complete")),
    )
  );
}

export function persistRunHistory(
  cache: string,
  summary: MachineSummary,
  keep = 30,
): string | null {
  if (!eligibleBaseline(summary)) return null;

  const historyDir = join(cache, "history");
  mkdirSync(historyDir, { recursive: true });
  const stamp = summary.generatedAt.replace(/[-:.]/g, "").replace(/Z$/, "");
  const filePath = join(historyDir, `${stamp}-${process.pid}.json`);
  writeFileSync(filePath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

  const entries = readdirSync(historyDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(historyDir, name))
    .sort();
  for (const old of entries.slice(0, Math.max(0, entries.length - keep))) {
    rmSync(old, { force: true });
  }
  return filePath;
}

export function buildMachineSummary({
  runner,
  results,
  warnings,
  interrupted,
  wallSeconds,
  environment,
  selection,
  exitCode,
  comparison = null,
  generatedAt = new Date().toISOString(),
}: {
  runner: MachineSummary["runner"];
  results: readonly CheckResultRecord[];
  warnings: readonly string[];
  interrupted: boolean;
  wallSeconds: number;
  environment: EnvironmentInfo;
  selection: SelectionBreadth;
  exitCode: number;
  comparison?: BaselineComparison | null | undefined;
  generatedAt?: string | undefined;
}): MachineSummary {
  const advisoryWarnings = comparison
    ? comparison.advisories.map((a) => `advisory: ${a.message}`)
    : [];
  return {
    schemaVersion: CHECK_REPORT_SCHEMA_VERSION,
    generatedAt,
    runner,
    exitCode,
    interrupted,
    environment,
    selection,
    totals: computeSummaryTotals(results, wallSeconds),
    checks: [...results],
    performance: { comparison },
    warnings: [...warnings, ...advisoryWarnings],
  };
}
