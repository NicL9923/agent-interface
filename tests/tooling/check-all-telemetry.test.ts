/**
 * Unit tests for structured Vitest/Playwright JSON ingestion, advisory performance comparisons,
 * peak RSS parsing, and Playwright reporter configuration.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parsePeakRssKb } from "../../.agents/tools/check-all-lib/execution.ts";
import {
  buildEnvironmentInfo,
  buildMachineSummary,
  compareRunWithBaseline,
  findLatestComparableBaseline,
  persistRunHistory,
} from "../../.agents/tools/check-all-lib/performance.ts";
import { containerCommand } from "../../.agents/tools/check-all-lib/planning.ts";
import {
  parsePlaywrightJsonReport,
  parseSuiteReportFile,
  parseVitestJsonReport,
} from "../../.agents/tools/check-all-lib/results.ts";
import type { CheckResultRecord, MachineSummary } from "../../.agents/tools/check-all-lib/types.ts";

function makeSummary(overrides: {
  generatedAt?: string;
  platform?: string;
  arch?: string;
  nodeVersion?: string;
  ci?: boolean;
  checks: CheckResultRecord[];
}): MachineSummary {
  return buildMachineSummary({
    runner: "check-all",
    results: overrides.checks,
    warnings: [],
    interrupted: false,
    wallSeconds: 10,
    environment: buildEnvironmentInfo({
      platform: overrides.platform ?? "linux",
      arch: overrides.arch ?? "x64",
      nodeVersion: overrides.nodeVersion ?? "v26.15.1",
      ci: overrides.ci ?? false,
    }),
    selection: {
      scope: "full",
      totalKnownChecks: 1,
      selectedChecks: overrides.checks.map((c) => c.name),
      skippedChecks: [],
      selectedFiles: 1,
      selectedTests: 10,
      selectedProjects: ["chromium"],
      shard: null,
    },
    exitCode: 0,
    generatedAt: overrides.generatedAt ?? "2026-12-30T10:00:00.000Z",
  });
}

function makeSuiteCheck(overrides: Partial<CheckResultRecord> = {}): CheckResultRecord {
  return {
    name: "e2e:chromium",
    check: "e2e",
    status: "pass",
    queued: 0,
    seconds: 10,
    counts: { tests: 20, tests_passed: 20, tests_failed: 0, tests_skipped: 0, tests_flaky: 0 },
    report: {
      kind: "playwright",
      completeness: "complete",
      reportPath: "/tmp/e2e.json",
      diagnostic: null,
      webkitContainer: false,
      projects: ["chromium"],
      shard: null,
    },
    metrics: {
      timing: {
        durationMs: 10_000,
        queuedMs: 0,
        suiteDurationMs: 9_800,
        fixtureStartupMs: 500,
        beforeHooksMs: 300,
      },
      retries: { retries: 0, retriedTests: 0, flakyTests: 0, source: "playwright-json" },
      memory: { peakRssBytes: 200 * 1024 * 1024, source: "usr-bin-time-max-rss" },
      selection: {
        scope: "full",
        selectedFiles: 4,
        selectedTests: 20,
        selectedProjects: ["chromium"],
        shard: null,
      },
    },
    ...overrides,
  };
}

describe("structured Vitest and Playwright JSON parsing", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "check-all-telemetry-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("extracts real totals, startup, suite duration, and optional retries from Vitest JSON", () => {
    const parsed = parseVitestJsonReport(
      {
        startTime: 1000,
        numTotalTestSuites: 4,
        numTotalTests: 5,
        numPassedTests: 3,
        numFailedTests: 1,
        numPendingTests: 1,
        numTodoTests: 0,
        testResults: [
          {
            name: "/repo/tests/alpha.test.ts",
            startTime: 1200,
            endTime: 2600,
            status: "failed",
            assertionResults: [
              { status: "passed" },
              { status: "failed", retryCount: 2 },
              { status: "skipped" },
            ],
          },
          {
            name: "/repo/tests/beta.test.ts",
            startTime: 1300,
            endTime: 1900,
            status: "passed",
            assertionResults: [{ status: "passed" }, { status: "passed" }],
          },
        ],
      },
      { cwd: "/repo", shard: "1/3" },
    );
    expect(parsed.completeness).toBe("complete");
    expect(parsed.counts).toEqual({
      files: 2,
      files_passed: 1,
      files_failed: 1,
      files_skipped: 0,
      suites: 4,
      tests: 5,
      tests_passed: 3,
      tests_failed: 1,
      tests_skipped: 1,
      tests_todo: 0,
    });
    expect(parsed.fixtureStartupMs).toBe(200);
    expect(parsed.suiteDurationMs).toBe(1600);
    expect(parsed.retries).toEqual({
      retries: 2,
      retriedTests: 1,
      flakyTests: null,
      source: "vitest-json",
    });
    expect(parsed.shard).toBe("1/3");
  });

  it("flags partial Vitest reports for unfinished tests or missing counters", () => {
    const teardownFailure = parseVitestJsonReport({
      success: false,
      numTotalTests: 1,
      numPassedTests: 1,
      numFailedTests: 0,
      testResults: [
        {
          name: "a.test.ts",
          status: "passed",
          startTime: 1,
          endTime: 2,
          assertionResults: [{ status: "passed" }],
        },
      ],
    });
    expect(teardownFailure.completeness).toBe("partial");
    expect(teardownFailure.counts.errors).toBe(1);
    const unfinished = parseVitestJsonReport({
      numTotalTests: 1,
      numPassedTests: 0,
      numFailedTests: 0,
      testResults: [
        {
          name: "tests/stuck.test.ts",
          startTime: 100,
          endTime: 200,
          status: "passed",
          assertionResults: [{ status: "run" }],
        },
      ],
    });
    expect(unfinished.completeness).toBe("partial");
    expect(unfinished.diagnostic).toContain('"run"');

    const missingCounters = parseVitestJsonReport({
      testResults: [
        {
          name: "tests/partial.test.ts",
          startTime: 100,
          endTime: 200,
          status: "passed",
          assertionResults: [{ status: "passed" }],
        },
      ],
    });
    expect(missingCounters.completeness).toBe("partial");
    expect(missingCounters.diagnostic).toContain("missing top-level test summary counters");
  });

  it("extracts retries, flaky tests, startup, hook duration, and projects from Playwright JSON", () => {
    const parsed = parsePlaywrightJsonReport(
      {
        config: { shard: { current: 2, total: 2 } },
        errors: [],
        stats: {
          startTime: "2026-12-30T10:00:00.000Z",
          duration: 4200,
          expected: 1,
          unexpected: 0,
          flaky: 1,
          skipped: 1,
        },
        suites: [
          {
            title: "root",
            file: "e2e/chat.spec.ts",
            specs: [
              {
                title: "first",
                tests: [
                  {
                    projectName: "chromium",
                    status: "expected",
                    results: [
                      {
                        status: "passed",
                        duration: 300,
                        retry: 0,
                        startTime: "2026-12-30T10:00:00.400Z",
                        steps: [{ title: "Before Hooks", duration: 150 }],
                      },
                    ],
                  },
                ],
              },
            ],
            suites: [
              {
                title: "nested",
                file: "e2e/scroll.spec.ts",
                specs: [
                  {
                    title: "flaky scroll",
                    tests: [
                      {
                        projectName: "webkit",
                        status: "flaky",
                        results: [
                          {
                            status: "failed",
                            duration: 500,
                            retry: 0,
                            startTime: "2026-12-30T10:00:00.500Z",
                            steps: [{ title: "Before Hooks", duration: 420 }],
                          },
                          {
                            status: "passed",
                            duration: 450,
                            retry: 1,
                            startTime: "2026-12-30T10:00:01.100Z",
                          },
                        ],
                      },
                      {
                        projectName: "webkit",
                        status: "skipped",
                        results: [],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      { cwd: "/repo" },
    );

    expect(parsed.completeness).toBe("complete");
    expect(parsed.counts).toEqual({
      files: 2,
      tests: 3,
      tests_passed: 1,
      tests_failed: 0,
      tests_flaky: 1,
      tests_skipped: 1,
      failed: 0,
      flaky: 1,
      skipped: 1,
    });
    expect(parsed.fixtureStartupMs).toBe(400);
    expect(parsed.beforeHooksMs).toBe(420);
    expect(parsed.suiteDurationMs).toBe(4200);
    expect(parsed.retries).toEqual({
      retries: 1,
      retriedTests: 1,
      flakyTests: 1,
      source: "playwright-json",
    });
    expect(parsed.selectedProjects).toEqual(["chromium", "webkit"]);
    expect(parsed.shard).toBe("2/2");
  });

  it("handles missing, empty, malformed, and partial report files explicitly", () => {
    expect(parseSuiteReportFile("vitest", join(tmp, "absent.json")).completeness).toBe("missing");

    const empty = join(tmp, "empty.json");
    writeFileSync(empty, "   \n", "utf8");
    expect(parseSuiteReportFile("playwright", empty).completeness).toBe("invalid");

    const broken = join(tmp, "broken.json");
    writeFileSync(broken, "{not json", "utf8");
    expect(parseSuiteReportFile("vitest", broken).completeness).toBe("invalid");

    const zeroWithError = parsePlaywrightJsonReport({
      errors: [{ message: "globalSetup failed" }],
      stats: {
        startTime: "2026-12-30T10:00:00.000Z",
        duration: 100,
        expected: 0,
        unexpected: 0,
        flaky: 0,
        skipped: 0,
      },
      suites: [],
    });
    expect(zeroWithError.completeness).toBe("partial");
    expect(zeroWithError.diagnostic).toContain("top-level error");
  });

  it("parses GNU time max RSS even after non-zero exit message lines", () => {
    expect(parsePeakRssKb("Command exited with non-zero status 1\n123456\n")).toBe(123456);
    expect(parsePeakRssKb("9876\n")).toBe(9876);
    expect(parsePeakRssKb("not-a-number")).toBeNull();
  });

  it("adds non-overlapping mount and env flags for container JSON output", () => {
    const cmd = containerCommand(
      "podman",
      "/repo",
      "mcr.microsoft.com/playwright:v1.65.0-noble@sha256:abc",
      "webkit-1",
      60,
      ["./node_modules/.bin/playwright", "test", "--project=webkit"],
      {
        env: { PLAYWRIGHT_JSON_OUTPUT_FILE: "/cache/reports/e2e-webkit.json" },
        mounts: ["/cache/reports", "/repo/sub-already-mounted"],
      },
    );
    expect(cmd).toContain("/cache/reports:/cache/reports");
    expect(cmd).not.toContain("/repo/sub-already-mounted:/repo/sub-already-mounted");
    expect(cmd).toContain("PLAYWRIGHT_JSON_OUTPUT_FILE=/cache/reports/e2e-webkit.json");
  });
});

describe("advisory performance comparison and history", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "check-all-perf-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("emits advisory warnings across duration, startup, memory, retries, flaky, and selection drops", () => {
    const baseline = makeSummary({ checks: [makeSuiteCheck()] });
    const current = makeSummary({
      generatedAt: "2026-12-30T11:00:00.000Z",
      checks: [
        makeSuiteCheck({
          metrics: {
            timing: {
              durationMs: 14_000,
              queuedMs: 0,
              suiteDurationMs: 13_800,
              fixtureStartupMs: 900,
              beforeHooksMs: 400,
            },
            retries: { retries: 2, retriedTests: 2, flakyTests: 1, source: "playwright-json" },
            memory: { peakRssBytes: 320 * 1024 * 1024, source: "usr-bin-time-max-rss" },
            selection: {
              scope: "full",
              selectedFiles: 3,
              selectedTests: 15,
              selectedProjects: ["chromium"],
              shard: null,
            },
          },
        }),
      ],
    });

    const comparison = compareRunWithBaseline(current, baseline);
    expect(comparison.comparableChecks).toEqual(["e2e:chromium"]);
    expect(comparison.skippedComparisons).toEqual([]);
    expect(comparison.advisories.map((a) => a.metric).sort()).toEqual([
      "durationMs",
      "fixtureStartupMs",
      "flakyTests",
      "peakRssBytes",
      "retries",
      "selection",
    ]);
    expect(comparison.advisories.every((a) => a.severity === "advisory")).toBe(true);
  });

  it("skips non-comparable baselines and ignores sub-threshold noise", () => {
    const baseline = makeSummary({ platform: "darwin", checks: [makeSuiteCheck()] });
    const current = makeSummary({ platform: "linux", checks: [makeSuiteCheck()] });
    const mismatch = compareRunWithBaseline(current, baseline);
    expect(mismatch.comparableChecks).toEqual([]);
    expect(mismatch.skippedComparisons[0]?.reason).toContain("platform differs");

    const sameBase = makeSummary({ checks: [makeSuiteCheck()] });
    const tinyBump = makeSummary({
      checks: [
        makeSuiteCheck({
          metrics: {
            timing: {
              durationMs: 10_200,
              queuedMs: 0,
              suiteDurationMs: 10_000,
              fixtureStartupMs: 550,
              beforeHooksMs: 300,
            },
            retries: { retries: 0, retriedTests: 0, flakyTests: 0, source: "playwright-json" },
            memory: { peakRssBytes: 210 * 1024 * 1024, source: "usr-bin-time-max-rss" },
            selection: {
              scope: "full",
              selectedFiles: 4,
              selectedTests: 20,
              selectedProjects: ["chromium"],
              shard: null,
            },
          },
        }),
      ],
    });
    expect(compareRunWithBaseline(tinyBump, sameBase).advisories).toEqual([]);
  });

  it("persists only complete non-interrupted runs and finds the newest comparable baseline", () => {
    const interrupted = makeSummary({
      generatedAt: "2026-12-30T09:00:00.000Z",
      checks: [makeSuiteCheck()],
    });
    interrupted.interrupted = true;
    expect(persistRunHistory(tmp, interrupted)).toBeNull();

    const complete = makeSummary({
      generatedAt: "2026-12-30T10:00:00.100Z",
      checks: [makeSuiteCheck()],
    });
    expect(persistRunHistory(tmp, { ...complete, exitCode: 1 })).toBeNull();
    expect(
      persistRunHistory(
        tmp,
        makeSummary({ checks: [makeSuiteCheck(), makeSuiteCheck({ status: "fail" })] }),
      ),
    ).toBeNull();
    const other = makeSummary({ checks: [makeSuiteCheck()] });
    other.environment.heavySlots++;
    expect(compareRunWithBaseline(complete, other).comparableChecks).toEqual([]);
    const saved = persistRunHistory(tmp, complete);
    expect(saved).not.toBeNull();

    // Corrupt newer file is safely skipped.
    mkdirSync(join(tmp, "history"), { recursive: true });
    writeFileSync(join(tmp, "history", "20261230T120000000-1.json"), "{bad", "utf8");

    for (const [i, checks] of [[null], [{ name: "test", metrics: {} }]].entries()) {
      writeFileSync(
        join(tmp, "history", `20261230T120000001-${i}.json`),
        JSON.stringify({ ...complete, checks }),
      );
    }
    const found = findLatestComparableBaseline(
      tmp,
      makeSummary({ generatedAt: "2026-12-30T13:00:00.000Z", checks: [makeSuiteCheck()] }),
    );
    expect(found?.path).toBe(saved);
  });

  it("configures Playwright JSON reporter only when PLAYWRIGHT_JSON_OUTPUT_FILE is set", async () => {
    const repo = join(tmp, "pw-repo");
    mkdirSync(join(repo, "dist", "client"), { recursive: true });
    writeFileSync(join(repo, "dist", "client", "index.html"), "<html>", "utf8");
    const prevCwd = process.cwd();
    process.chdir(repo);
    try {
      const { buildPlaywrightReporters } = await import("../../playwright.config.ts");
      expect(buildPlaywrightReporters({})).toEqual([["list"]]);
      expect(buildPlaywrightReporters({ CI: "true" })).toEqual([
        ["list"],
        ["html", { open: "never" }],
      ]);
      expect(
        buildPlaywrightReporters({ CI: "true", PLAYWRIGHT_JSON_OUTPUT_FILE: "/tmp/pw.json" }),
      ).toEqual([["list"], ["html", { open: "never" }], ["json", { outputFile: "/tmp/pw.json" }]]);
    } finally {
      process.chdir(prevCwd);
    }
  });
});

it("keeps stdout parseable and compares CLI runs against a saved summary", () => {
  const tmp = mkdtempSync(join(tmpdir(), "check-all-cli-"));
  try {
    writeFileSync(join(tmp, "pnpm"), "#!/bin/sh\necho 'noisy output'\n", { mode: 0o700 });
    const summary = join(tmp, "result.json");
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [".agents/tools/check-all.mjs", "--only", "docs", "--json", ...args],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: tmp + delimiter + process.env.PATH,
            CHECK_ALL_HOME: tmp,
            CHECK_ALL_SUMMARY_FILE: summary,
          },
        },
      );
    const first = run();
    expect(first.status, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual(JSON.parse(readFileSync(summary, "utf8")));
    const explicit = join(tmp, "explicit.json");
    const second = run("--baseline", summary, "--summary-json", explicit);
    expect(second.status, second.stderr).toBe(0);
    expect(
      JSON.parse(readFileSync(explicit, "utf8")).performance.comparison.comparableChecks,
    ).toEqual(["docs"]);
    expect(run("--unknown").status).toBe(2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
