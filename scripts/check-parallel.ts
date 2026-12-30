import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  buildEnvironmentInfo,
  buildMachineSummary,
  compareRunWithBaseline,
  loadMachineSummary,
} from "../.agents/tools/check-all-lib/performance.ts";
import { writeMachineSummary } from "../.agents/tools/check-all-lib/reporting.ts";
import { parseSuiteReportFile } from "../.agents/tools/check-all-lib/results.ts";
import type {
  CheckResultRecord,
  ParsedSuiteReport,
  SelectionBreadth,
} from "../.agents/tools/check-all-lib/types.ts";

// All seven checks own their prerequisites. None consumes another check's output;
// running typecheck alongside build:client avoids running tsrs --noEmit twice.
export const FAST_CHECKS = [
  "lint",
  "format:check",
  "typecheck",
  "build:client",
  "test",
  "check:docs",
  "knip",
];

interface CheckResult {
  name: string;
  ok: boolean;
  reason: string;
  durationMs: number;
  output: string;
  vitestReport?: ParsedSuiteReport | undefined;
}

export interface ParsedCliArgs {
  checks: string[];
  summaryJsonPath?: string | undefined;
  baselinePath?: string | undefined;
}

const formatSeconds = (ms: number): string => `${(ms / 1000).toFixed(2)}s`;

export function parseCliArgs(
  argv: readonly string[],
  allChecks: readonly string[] = FAST_CHECKS,
): ParsedCliArgs {
  const skipped = new Set<string>();
  let summaryJsonPath: string | undefined;
  let baselinePath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--skip" || arg.startsWith("--skip=")) {
      const rawValue = arg === "--skip" ? argv[++i] : arg.slice("--skip=".length);
      if (!rawValue) throw new Error("--skip requires a check name.");
      for (const name of rawValue.split(",")) {
        if (!allChecks.includes(name)) {
          throw new Error(`Unknown check "${name}". Expected one of: ${allChecks.join(", ")}.`);
        }
        skipped.add(name);
      }
      continue;
    }
    if (arg === "--summary-json" || arg.startsWith("--summary-json=")) {
      const value = arg === "--summary-json" ? argv[++i] : arg.slice("--summary-json=".length);
      if (!value) throw new Error("--summary-json requires a file path.");
      summaryJsonPath = value;
      continue;
    }
    if (arg === "--baseline" || arg.startsWith("--baseline=")) {
      const value = arg === "--baseline" ? argv[++i] : arg.slice("--baseline=".length);
      if (!value) throw new Error("--baseline requires a file path.");
      baselinePath = value;
      continue;
    }
    throw new Error(
      `Unknown argument: ${arg}. Use --skip <check>, --summary-json <path>, or --baseline <path>.`,
    );
  }
  const checks = allChecks.filter((name) => !skipped.has(name));
  if (checks.length === 0) throw new Error("At least one check must remain selected.");
  return { checks, summaryJsonPath, baselinePath };
}

export function parseSelectedChecks(
  argv: readonly string[],
  allChecks: readonly string[] = FAST_CHECKS,
): string[] {
  return parseCliArgs(argv, allChecks).checks;
}

export function formatParallelSummary(results: readonly CheckResult[]): string {
  const nameWidth = Math.max("Check".length, ...results.map((r) => r.name.length));
  const durationWidth = Math.max(
    "Duration".length,
    ...results.map((r) => formatSeconds(r.durationMs).length),
  );
  const header = `${"Check".padEnd(nameWidth)}  Status  ${"Duration".padStart(durationWidth)}`;
  const divider = `${"-".repeat(nameWidth)}  ------  ${"-".repeat(durationWidth)}`;
  const rows = results.map((r) => {
    const status = r.ok ? "PASS  " : "FAIL  ";
    return `${r.name.padEnd(nameWidth)}  ${status}  ${formatSeconds(r.durationMs).padStart(durationWidth)}`;
  });
  const failed = results.filter((r) => !r.ok);
  const totalMs = Math.max(0, ...results.map((r) => r.durationMs));
  const footer =
    failed.length === 0
      ? `All ${results.length} checks passed in ${formatSeconds(totalMs)}.`
      : `${failed.length} of ${results.length} checks failed: ${failed.map((r) => r.name).join(", ")}.`;
  return [header, divider, ...rows, "", footer].join("\n");
}

function formatVitestReportLines(report: ParsedSuiteReport): string[] {
  if (report.completeness === "missing" || report.completeness === "invalid") {
    return [
      `Vitest JSON report ${report.completeness}: ${report.diagnostic ?? "no details available."}`,
    ];
  }
  const { counts } = report;
  const lines = [
    `Test Files  ${counts.files ?? 0} total (${counts.files_passed ?? 0} passed, ${counts.files_failed ?? 0} failed, ${counts.files_skipped ?? 0} skipped)`,
    `Tests  ${counts.tests ?? 0} total (${counts.tests_passed ?? 0} passed, ${counts.tests_failed ?? 0} failed, ${counts.tests_skipped ?? 0} skipped)`,
  ];
  const timingParts: string[] = [];
  if (report.suiteDurationMs !== null) {
    timingParts.push(`suite ${formatSeconds(report.suiteDurationMs)}`);
  }
  if (report.fixtureStartupMs !== null) {
    timingParts.push(`startup ${Math.round(report.fixtureStartupMs)}ms`);
  }
  if (timingParts.length > 0) lines.push(`Timing  ${timingParts.join(", ")}`);
  if (report.completeness === "partial") {
    lines.push(`Report status  partial (${report.diagnostic ?? "incomplete data"})`);
  }
  return lines;
}

export async function runParallelChecks({
  checks = FAST_CHECKS,
  spawnImpl = spawn,
  now = () => performance.now(),
  writeStdout = (text: string) => {
    process.stdout.write(text);
  },
  writeStderr = (text: string) => {
    process.stderr.write(text);
  },
  outputGraceMs = 5_000,
  summaryJsonPath,
  baselinePath,
}: {
  checks?: readonly string[] | undefined;
  spawnImpl?: typeof spawn | undefined;
  now?: (() => number) | undefined;
  writeStdout?: ((text: string) => void) | undefined;
  writeStderr?: ((text: string) => void) | undefined;
  /** How long to wait for output a check's leftover processes still hold open. */
  outputGraceMs?: number | undefined;
  summaryJsonPath?: string | undefined;
  baselinePath?: string | undefined;
} = {}): Promise<number> {
  const reportDir = checks.includes("test") ? mkdtempSync(join(tmpdir(), "check-parallel-")) : null;
  const vitestReportPath = reportDir ? join(reportDir, "vitest-report.json") : null;
  const wallStartedAt = now();

  try {
    const results = await Promise.all(
      checks.map(
        (name) =>
          new Promise<CheckResult>((resolveRun) => {
            const startedAt = now();
            let output = "";
            let settled = false;
            let grace: ReturnType<typeof setTimeout> | undefined;
            const finish = (outcome: { ok: boolean; reason: string }): void => {
              if (settled) return;
              settled = true;
              clearTimeout(grace);
              const vitestReport =
                name === "test" && vitestReportPath
                  ? parseSuiteReportFile("vitest", vitestReportPath)
                  : undefined;
              resolveRun({
                name,
                durationMs: Math.max(0, now() - startedAt),
                output,
                vitestReport,
                ...outcome,
              });
            };
            const args =
              name === "test" && vitestReportPath
                ? [
                    "run",
                    name,
                    "--reporter=default",
                    "--reporter=json",
                    `--outputFile=${vitestReportPath}`,
                  ]
                : ["run", name];
            const child: ChildProcess = spawnImpl("pnpm", args, {
              stdio: ["ignore", "pipe", "pipe"],
              shell: false,
            });
            child.stdout?.on("data", (chunk: Buffer | string) => {
              output += chunk.toString();
            });
            child.stderr?.on("data", (chunk: Buffer | string) => {
              output += chunk.toString();
            });
            child.on("error", (error: Error) => {
              finish({ ok: false, reason: error.message });
            });
            const report = (code: number | null, signal: NodeJS.Signals | null): void => {
              if (code === 0) finish({ ok: true, reason: "exit 0" });
              else finish({ ok: false, reason: signal ? `signal ${signal}` : `exit ${code}` });
            };
            // "exit" can come before the last output has been read; "close" cannot. A process the
            // check left running can hold the output open for good, so the wait has a limit.
            child.on("close", report);
            child.on("exit", (code, signal) => {
              grace = setTimeout(() => {
                child.stdout?.destroy();
                child.stderr?.destroy();
                output +=
                  "\n(A process this check started is still running, so output may be missing.)\n";
                report(code, signal);
              }, outputGraceMs);
            });
          }),
      ),
    );

    const wallSeconds = Math.max(0, (now() - wallStartedAt) / 1000);
    writeStdout(`${formatParallelSummary(results)}\n`);

    const testResult = results.find((item) => item.name === "test");
    if (testResult?.vitestReport) {
      writeStdout(`\n${formatVitestReportLines(testResult.vitestReport).join("\n")}\n`);
    }

    const failed = results.filter((r) => !r.ok);
    for (const item of failed) {
      writeStderr(
        `\n--- FAIL: ${item.name} (${item.reason}, ${formatSeconds(item.durationMs)}) ---\n`,
      );
      if (item.output) {
        writeStderr(item.output.endsWith("\n") ? item.output : `${item.output}\n`);
      } else {
        writeStderr("(no output)\n");
      }
      writeStderr(`--- END: ${item.name} ---\n`);
    }

    const warnings: string[] = [];
    if (
      testResult?.ok &&
      testResult.vitestReport &&
      testResult.vitestReport.completeness !== "complete"
    ) {
      warnings.push(
        `test: Vitest JSON report is ${testResult.vitestReport.completeness} (${testResult.vitestReport.diagnostic ?? "no diagnostic"}).`,
      );
    }

    const skippedChecks = FAST_CHECKS.filter((name) => !checks.includes(name));
    const checkRecords: CheckResultRecord[] = results.map((item) => ({
      name: item.name,
      check: item.name,
      status: item.ok ? "pass" : "fail",
      queued: 0,
      seconds: item.durationMs / 1000,
      counts: item.vitestReport?.counts ?? {},
      report: item.vitestReport
        ? {
            kind: "vitest",
            completeness: item.vitestReport.completeness,
            reportPath: item.vitestReport.reportPath,
            diagnostic: item.vitestReport.diagnostic,
            webkitContainer: false,
            projects: [],
            shard: item.vitestReport.shard,
          }
        : undefined,
      metrics: {
        timing: {
          durationMs: Math.round(item.durationMs),
          queuedMs: 0,
          suiteDurationMs: item.vitestReport?.suiteDurationMs ?? null,
          fixtureStartupMs: item.vitestReport?.fixtureStartupMs ?? null,
          beforeHooksMs: item.vitestReport?.beforeHooksMs ?? null,
        },
        retries: item.vitestReport?.retries ?? {
          retries: null,
          retriedTests: null,
          flakyTests: null,
          source: "unavailable",
        },
        memory: { peakRssBytes: null, source: null },
        selection: {
          scope: skippedChecks.length === 0 ? "full" : "filtered",
          selectedFiles: item.vitestReport?.selectedFiles ?? null,
          selectedTests: item.vitestReport?.selectedTests ?? null,
          selectedProjects: [],
          shard: null,
        },
      },
    }));

    const selection: SelectionBreadth = {
      scope: skippedChecks.length === 0 ? "full" : "filtered",
      totalKnownChecks: FAST_CHECKS.length,
      selectedChecks: [...checks],
      skippedChecks,
      selectedFiles: testResult?.vitestReport?.selectedFiles ?? null,
      selectedTests: testResult?.vitestReport?.selectedTests ?? null,
      selectedProjects: [],
      shard: null,
    };

    const preliminary = buildMachineSummary({
      runner: "check-parallel",
      results: checkRecords,
      warnings,
      interrupted: false,
      wallSeconds,
      environment: buildEnvironmentInfo({ ci: Boolean(process.env.CI) }),
      selection,
      exitCode: failed.length > 0 ? 1 : 0,
    });

    let comparison = null;
    if (baselinePath) {
      const baseline = loadMachineSummary(baselinePath);
      if (baseline) {
        comparison = compareRunWithBaseline(preliminary, baseline, { baselinePath });
        for (const advisory of comparison.advisories) {
          writeStdout(`advisory: ${advisory.message}\n`);
        }
      } else {
        warnings.push(
          `baseline summary at ${baselinePath} could not be loaded; skipping comparison.`,
        );
      }
    }

    if (summaryJsonPath) {
      const finalSummary = buildMachineSummary({
        runner: "check-parallel",
        results: checkRecords,
        warnings,
        interrupted: false,
        wallSeconds,
        environment: preliminary.environment,
        selection,
        exitCode: failed.length > 0 ? 1 : 0,
        comparison,
        generatedAt: preliminary.generatedAt,
      });
      writeMachineSummary(summaryJsonPath, finalSummary);
    }

    return failed.length > 0 ? 1 : 0;
  } finally {
    if (reportDir) rmSync(reportDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    process.exitCode = await runParallelChecks(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 2;
  }
}
