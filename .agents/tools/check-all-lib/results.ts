/**
 * Structured JSON report ingestion for Vitest and Playwright.
 * Never scrapes console output for test counts; reports missing, invalid, and partial results explicitly.
 */

import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import {
  stripAnsi,
  type ParsedSuiteReport,
  type RetryMetrics,
  type StructuredTestCounts,
  type SuiteFileSummary,
  type SuiteKind,
} from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function relativeDisplay(filePath: string | undefined, cwd: string): string {
  if (!filePath) return "(unknown)";
  const rel = relative(cwd, filePath).replaceAll("\\", "/");
  return rel && !rel.startsWith("..") ? rel : filePath;
}

function unavailableReport(
  kind: SuiteKind,
  completeness: "missing" | "invalid",
  reportPath: string | null,
  diagnostic: string,
  shard: string | null = null,
): ParsedSuiteReport {
  return {
    kind,
    completeness,
    reportPath,
    diagnostic,
    counts: {},
    suiteDurationMs: null,
    fixtureStartupMs: null,
    beforeHooksMs: null,
    retries: { retries: null, retriedTests: null, flakyTests: null, source: "unavailable" },
    selectedFiles: null,
    selectedTests: null,
    selectedProjects: [],
    shard,
    files: [],
  };
}

export interface ParseReportOptions {
  cwd?: string | undefined;
  reportPath?: string | null | undefined;
  shard?: string | null | undefined;
}

export function parseVitestJsonReport(
  report: unknown,
  options: ParseReportOptions = {},
): ParsedSuiteReport {
  const cwd = options.cwd ?? process.cwd();
  const reportPath = options.reportPath ?? null;
  const shard = options.shard ?? null;

  if (!isRecord(report) || !Array.isArray(report.testResults)) {
    return unavailableReport(
      "vitest",
      "invalid",
      reportPath,
      "Invalid Vitest JSON report: missing testResults array.",
      shard,
    );
  }

  const partialReasons: string[] = [];
  let countedTotal = 0;
  let countedPassed = 0;
  let countedFailed = 0;
  let countedSkipped = 0;
  let countedTodo = 0;
  let filesPassed = 0;
  let filesFailed = 0;
  let filesSkipped = 0;
  let sawRetryField = false;
  let totalRetries = 0;
  let retriedTests = 0;

  let firstFileStart: number | null = null;
  let lastFileEnd: number | null = null;
  const files: SuiteFileSummary[] = [];

  for (const rawEntry of report.testResults) {
    if (!isRecord(rawEntry)) {
      partialReasons.push("non-object entry in testResults");
      continue;
    }
    const name = typeof rawEntry.name === "string" ? rawEntry.name : undefined;
    const start = finiteNumber(rawEntry.startTime);
    const end = finiteNumber(rawEntry.endTime);
    if (start !== null) {
      firstFileStart = firstFileStart === null ? start : Math.min(firstFileStart, start);
    }
    if (end !== null) {
      lastFileEnd = lastFileEnd === null ? end : Math.max(lastFileEnd, end);
    } else if (start !== null) {
      lastFileEnd = lastFileEnd === null ? start : Math.max(lastFileEnd, start);
    }
    const durationMs = start !== null && end !== null ? Math.max(0, end - start) : 0;

    let fileTests = 0;
    let fileHasFailure = false;
    let fileHasPass = false;
    let fileHasSkip = false;

    if (!Array.isArray(rawEntry.assertionResults)) {
      partialReasons.push(`missing assertionResults for ${relativeDisplay(name, cwd)}`);
    } else {
      fileTests = rawEntry.assertionResults.length;
      for (const rawAssertion of rawEntry.assertionResults) {
        if (!isRecord(rawAssertion)) {
          partialReasons.push("non-object entry in assertionResults");
          continue;
        }
        countedTotal += 1;
        const status = typeof rawAssertion.status === "string" ? rawAssertion.status : "unknown";
        if (status === "passed") {
          countedPassed += 1;
          fileHasPass = true;
        } else if (status === "failed") {
          countedFailed += 1;
          fileHasFailure = true;
        } else if (status === "todo") {
          countedTodo += 1;
          fileHasSkip = true;
        } else if (status === "skipped" || status === "pending" || status === "disabled") {
          countedSkipped += 1;
          fileHasSkip = true;
        } else if (status === "run" || status === "queued") {
          countedSkipped += 1;
          partialReasons.push(`test still in "${status}" state`);
        } else {
          partialReasons.push(`unknown assertion status "${status}"`);
        }

        const meta = isRecord(rawAssertion.meta) ? rawAssertion.meta : null;
        const assertionRetry =
          finiteNumber(rawAssertion.retryCount) ?? (meta ? finiteNumber(meta.retryCount) : null);
        if (assertionRetry !== null) {
          sawRetryField = true;
          const clamped = Math.max(0, Math.trunc(assertionRetry));
          totalRetries += clamped;
          if (clamped > 0) retriedTests += 1;
        }
      }
    }

    const rawStatus = typeof rawEntry.status === "string" ? rawEntry.status : "unknown";
    if (rawStatus === "failed" || fileHasFailure) filesFailed += 1;
    else if (rawStatus === "passed" && !fileHasPass && fileHasSkip) filesSkipped += 1;
    else if (rawStatus === "passed") filesPassed += 1;
    else if (rawStatus === "skipped" || rawStatus === "pending") filesSkipped += 1;
    else partialReasons.push(`unknown file status "${rawStatus}"`);

    files.push({
      file: relativeDisplay(name, cwd),
      testCount: fileTests,
      status: rawStatus,
      durationMs,
    });
  }

  const numPassed = finiteNumber(report.numPassedTests);
  const numFailed = finiteNumber(report.numFailedTests);
  const numPending = finiteNumber(report.numPendingTests);
  const numTodo = finiteNumber(report.numTodoTests);
  const numTotal = finiteNumber(report.numTotalTests);
  const numSuites = finiteNumber(report.numTotalTestSuites);

  if (numPassed === null || numFailed === null || numTotal === null) {
    partialReasons.push("missing top-level test summary counters");
  }

  const testsPassed = numPassed ?? countedPassed;
  const testsFailed = numFailed ?? countedFailed;
  const testsPending = numPending ?? countedSkipped;
  const testsTodo = numTodo ?? countedTodo;
  const testsSkipped = testsPending + testsTodo;
  const testsTotal = numTotal ?? Math.max(countedTotal, testsPassed + testsFailed + testsSkipped);

  if (
    numTotal !== null &&
    numPassed !== null &&
    numFailed !== null &&
    numTotal < testsPassed + testsFailed + testsSkipped
  ) {
    partialReasons.push("numTotalTests is smaller than the sum of reported test states");
  }

  const reportStart = parseTimestampMs(report.startTime);
  const fixtureStartupMs =
    reportStart !== null && firstFileStart !== null
      ? Math.max(0, firstFileStart - reportStart)
      : null;
  const suiteDurationMs =
    reportStart !== null && lastFileEnd !== null
      ? Math.max(0, lastFileEnd - reportStart)
      : firstFileStart !== null && lastFileEnd !== null
        ? Math.max(0, lastFileEnd - firstFileStart)
        : null;

  const counts: StructuredTestCounts = {
    files: report.testResults.length,
    files_passed: filesPassed,
    files_failed: filesFailed,
    files_skipped: filesSkipped,
    tests: testsTotal,
    tests_passed: testsPassed,
    tests_failed: testsFailed,
    tests_skipped: testsSkipped,
    tests_todo: testsTodo,
  };
  if (report.success === false && testsFailed === 0 && filesFailed === 0) {
    counts.errors = 1;
    partialReasons.push("Vitest reported failure outside an individual test");
  }
  if (numSuites !== null) counts.suites = numSuites;

  const retries: RetryMetrics = sawRetryField
    ? { retries: totalRetries, retriedTests, flakyTests: null, source: "vitest-json" }
    : { retries: null, retriedTests: null, flakyTests: null, source: "unavailable" };

  return {
    kind: "vitest",
    completeness: partialReasons.length > 0 ? "partial" : "complete",
    reportPath,
    diagnostic: partialReasons.length > 0 ? [...new Set(partialReasons)].join("; ") : null,
    counts,
    suiteDurationMs,
    fixtureStartupMs,
    beforeHooksMs: null,
    retries,
    selectedFiles: report.testResults.length,
    selectedTests: testsTotal,
    selectedProjects: [],
    shard,
    files,
  };
}

function maxBeforeHooksMsFromSteps(steps: unknown): number | null {
  if (!Array.isArray(steps)) return null;
  let best: number | null = null;
  for (const step of steps) {
    if (!isRecord(step)) continue;
    const title = typeof step.title === "string" ? step.title : "";
    const duration = finiteNumber(step.duration);
    if (title === "Before Hooks" && duration !== null) {
      best = best === null ? duration : Math.max(best, duration);
    }
    const nested = maxBeforeHooksMsFromSteps(step.steps);
    if (nested !== null) {
      best = best === null ? nested : Math.max(best, nested);
    }
  }
  return best;
}

export function parsePlaywrightJsonReport(
  report: unknown,
  options: ParseReportOptions = {},
): ParsedSuiteReport {
  const cwd = options.cwd ?? process.cwd();
  const reportPath = options.reportPath ?? null;
  const shard = options.shard ?? null;

  if (!isRecord(report) || !Array.isArray(report.suites) || !isRecord(report.stats)) {
    return unavailableReport(
      "playwright",
      "invalid",
      reportPath,
      "Invalid Playwright JSON report: missing suites array or stats object.",
      shard,
    );
  }

  const partialReasons: string[] = [];
  const filesSet = new Set<string>();
  const projectsSet = new Set<string>();
  const fileStats = new Map<string, { tests: number; failed: number; durationMs: number }>();

  let walkedExpected = 0;
  let walkedUnexpected = 0;
  let walkedFlaky = 0;
  let walkedSkipped = 0;
  let totalRetries = 0;
  let retriedTests = 0;
  let firstResultStart: number | null = null;
  let maxBeforeHooksMs: number | null = null;

  const walkSuite = (suite: unknown, inheritedFile?: string): void => {
    if (!isRecord(suite)) {
      partialReasons.push("non-object entry in suites");
      return;
    }
    const suiteFile = typeof suite.file === "string" && suite.file ? suite.file : inheritedFile;
    if (Array.isArray(suite.specs)) {
      for (const spec of suite.specs) {
        if (!isRecord(spec)) {
          partialReasons.push("non-object entry in specs");
          continue;
        }
        const specFile = typeof spec.file === "string" && spec.file ? spec.file : suiteFile;
        const fileKey = relativeDisplay(specFile, cwd);
        if (specFile) filesSet.add(fileKey);

        const tests = Array.isArray(spec.tests) ? spec.tests : null;
        if (!tests) {
          const title = typeof spec.title === "string" ? spec.title : "(untitled)";
          partialReasons.push(`missing tests array in spec ${title}`);
          continue;
        }

        for (const test of tests) {
          if (!isRecord(test)) {
            partialReasons.push("non-object entry in tests");
            continue;
          }
          if (typeof test.projectName === "string" && test.projectName) {
            projectsSet.add(test.projectName);
          }

          const status = typeof test.status === "string" ? test.status : "unknown";
          if (status === "expected") walkedExpected += 1;
          else if (status === "unexpected") walkedUnexpected += 1;
          else if (status === "flaky") walkedFlaky += 1;
          else if (status === "skipped") walkedSkipped += 1;
          else partialReasons.push(`unknown Playwright test status "${status}"`);

          const entry = fileStats.get(fileKey) ?? { tests: 0, failed: 0, durationMs: 0 };
          entry.tests += 1;
          if (status === "unexpected") entry.failed += 1;

          const results = Array.isArray(test.results) ? test.results : null;
          if (!results) {
            partialReasons.push(`missing results array for test in ${fileKey}`);
          } else {
            if (results.length === 0 && status !== "skipped") {
              partialReasons.push(`test in ${fileKey} has status "${status}" with no results`);
            }
            let retryFieldCount = 0;
            for (const result of results) {
              if (!isRecord(result)) continue;
              const startMs = parseTimestampMs(result.startTime);
              if (startMs !== null) {
                firstResultStart =
                  firstResultStart === null ? startMs : Math.min(firstResultStart, startMs);
              }
              const duration = finiteNumber(result.duration);
              if (duration !== null) entry.durationMs += Math.max(0, duration);
              if (typeof result.retry === "number" && result.retry > 0) {
                retryFieldCount += 1;
              }
              if (result.status === "interrupted") {
                partialReasons.push(`test in ${fileKey} was interrupted`);
              }
              // Max single-test Before Hooks duration avoids multiplying by worker or test count.
              const hookMs = maxBeforeHooksMsFromSteps(result.steps);
              if (hookMs !== null) {
                maxBeforeHooksMs =
                  maxBeforeHooksMs === null ? hookMs : Math.max(maxBeforeHooksMs, hookMs);
              }
            }
            const attemptRetries = Math.max(retryFieldCount, Math.max(0, results.length - 1));
            if (attemptRetries > 0) {
              totalRetries += attemptRetries;
              retriedTests += 1;
            }
          }
          fileStats.set(fileKey, entry);
        }
      }
    }
    if (Array.isArray(suite.suites)) {
      for (const child of suite.suites) walkSuite(child, suiteFile);
    }
  };

  for (const suite of report.suites) walkSuite(suite);

  const statsExpected = finiteNumber(report.stats.expected);
  const statsUnexpected = finiteNumber(report.stats.unexpected);
  const statsFlaky = finiteNumber(report.stats.flaky);
  const statsSkipped = finiteNumber(report.stats.skipped);
  if (
    statsExpected === null ||
    statsUnexpected === null ||
    statsFlaky === null ||
    statsSkipped === null
  ) {
    partialReasons.push("missing numeric counters in Playwright stats");
  }

  const expected = statsExpected ?? walkedExpected;
  const unexpected = statsUnexpected ?? walkedUnexpected;
  const flaky = statsFlaky ?? walkedFlaky;
  const skipped = statsSkipped ?? walkedSkipped;
  const walkedTotal = walkedExpected + walkedUnexpected + walkedFlaky + walkedSkipped;
  const statsTotal = expected + unexpected + flaky + skipped;

  if (
    statsExpected !== null &&
    statsUnexpected !== null &&
    statsFlaky !== null &&
    statsSkipped !== null &&
    walkedTotal !== statsTotal
  ) {
    partialReasons.push(`stats total (${statsTotal}) does not match walked tests (${walkedTotal})`);
  }

  const errorCount = Array.isArray(report.errors) ? report.errors.length : 0;
  if (errorCount > 0 && statsTotal === 0) {
    partialReasons.push(`report recorded ${errorCount} top-level error(s) with zero tests`);
  }

  const suiteDurationMs = finiteNumber(report.stats.duration);
  const statsStart = parseTimestampMs(report.stats.startTime);
  const fixtureStartupMs =
    statsStart !== null && firstResultStart !== null
      ? Math.max(0, firstResultStart - statsStart)
      : null;

  const counts: StructuredTestCounts = {
    files: filesSet.size,
    tests: statsTotal,
    tests_passed: expected,
    tests_failed: unexpected,
    tests_flaky: flaky,
    tests_skipped: skipped,
    failed: unexpected,
    flaky,
    skipped,
  };
  if (errorCount > 0) counts.errors = errorCount;

  const files: SuiteFileSummary[] = [...fileStats.entries()].map(([file, info]) => ({
    file,
    testCount: info.tests,
    status: info.failed > 0 ? "failed" : "passed",
    durationMs: info.durationMs,
  }));

  const configShard =
    isRecord(report.config) && isRecord(report.config.shard)
      ? typeof report.config.shard.current === "number" &&
        typeof report.config.shard.total === "number"
        ? `${report.config.shard.current}/${report.config.shard.total}`
        : null
      : null;

  return {
    kind: "playwright",
    completeness: partialReasons.length > 0 ? "partial" : "complete",
    reportPath,
    diagnostic: partialReasons.length > 0 ? [...new Set(partialReasons)].join("; ") : null,
    counts,
    suiteDurationMs: suiteDurationMs !== null ? Math.max(0, suiteDurationMs) : null,
    fixtureStartupMs,
    beforeHooksMs: maxBeforeHooksMs,
    retries: {
      retries: totalRetries,
      retriedTests,
      flakyTests: flaky,
      source: "playwright-json",
    },
    selectedFiles: filesSet.size,
    selectedTests: statsTotal,
    selectedProjects: [...projectsSet].sort(),
    shard: shard ?? configShard,
    files,
  };
}

export function parseSuiteReportFile(
  kind: SuiteKind,
  reportPath: string,
  options: Omit<ParseReportOptions, "reportPath"> = {},
): ParsedSuiteReport {
  if (!existsSync(reportPath)) {
    return unavailableReport(
      kind,
      "missing",
      reportPath,
      `${kind} JSON report not found at ${reportPath}.`,
      options.shard ?? null,
    );
  }
  let raw: string;
  try {
    raw = readFileSync(reportPath, "utf8");
  } catch (error) {
    return unavailableReport(
      kind,
      "invalid",
      reportPath,
      `Could not read ${kind} JSON report at ${reportPath}: ${error instanceof Error ? error.message : String(error)}.`,
      options.shard ?? null,
    );
  }
  if (!raw.trim()) {
    return unavailableReport(
      kind,
      "invalid",
      reportPath,
      `${kind} JSON report at ${reportPath} is empty.`,
      options.shard ?? null,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return unavailableReport(
      kind,
      "invalid",
      reportPath,
      `Malformed ${kind} JSON report at ${reportPath}: ${error instanceof Error ? error.message : String(error)}.`,
      options.shard ?? null,
    );
  }
  return kind === "vitest"
    ? parseVitestJsonReport(parsed, { ...options, reportPath })
    : parsePlaywrightJsonReport(parsed, { ...options, reportPath });
}

export function parseBuildModules(output: string): StructuredTestCounts {
  const match = stripAnsi(output).match(/✓\s+(\d+)\s+modules transformed\./);
  return match ? { modules: Number(match[1]) } : {};
}
