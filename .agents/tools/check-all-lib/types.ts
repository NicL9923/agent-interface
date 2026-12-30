/**
 * Shared constants, error types, and data contracts for the check-all runner and structured reporting.
 */

import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CHECK_REPORT_SCHEMA_VERSION = 1 as const;

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export const FAST_CHECK_NAMES: Readonly<Record<string, CheckName>> = {
  typecheck: "typecheck",
  lint: "lint",
  "format:check": "format",
  knip: "knip",
  "check:docs": "docs",
  test: "test",
  "build:client": "build",
};

export const CHECKS = [
  "typecheck",
  "lint",
  "format",
  "knip",
  "docs",
  "build",
  "bun",
  "test",
  "e2e",
] as const;

export type CheckName = (typeof CHECKS)[number];

export const FAST_PARALLEL = new Set<string>([
  "typecheck",
  "lint",
  "format",
  "knip",
  "docs",
  "build",
]);

export const HEAVY = new Set<string>(["test", "e2e"]);
export const NEEDS: Readonly<Partial<Record<string, CheckName>>> = { e2e: "build" };
export const COUNTED = new Set<string>(["test", "build", "e2e"]);

export const EXIT_USAGE = 2;
export const EXIT_LOCK_TIMEOUT = 75;
export const WEBKIT_LAUNCH_TIMEOUT = 45;

// podman caps a container at 2048 tasks by default, and the cgroup counts every thread. WebKit's thread pools grow
// with the host's CPU count, so four workers on a 32-thread host peaked at 2842 tasks. At the cap a web process
// cannot start a thread, aborts with std::system_error "Resource temporarily unavailable", and Playwright reports
// "Page crashed" for every test that worker had left. 16384 leaves over 5x headroom yet still stops a runaway.
export const CONTAINER_PIDS_LIMIT = 16_384;

export const WEBKIT_PROBE = `
import { webkit } from '@playwright/test';
try {
  const browser = await webkit.launch({ timeout: ${WEBKIT_LAUNCH_TIMEOUT * 1000} });
  await browser.close();
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
} catch (error) {
  console.log(JSON.stringify({ ok: false, message: error?.message ?? String(error) }));
  process.exit(0);
}
`;

export const CONTAINER_NODE_CHECK =
  "import { readFileSync } from 'node:fs'; import { satisfiesEngine } from './scripts/node-engine.ts';" +
  "const range = JSON.parse(readFileSync('package.json', 'utf8')).engines.node;" +
  "if (!satisfiesEngine(process.version, range)) {" +
  " console.error(`Container node ${process.version} is outside package.json engines.node (${range}).`);" +
  " process.exit(1);" +
  "}";

const ANSI = new RegExp(String.raw`\x1b\[[0-9;?]*[ -/]*[@-~]`, "g");

export class Refusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Refusal";
  }
}

export class LockTimeout extends Refusal {
  constructor(message: string) {
    super(message);
    this.name = "LockTimeout";
  }
}

export type CheckStatus = "pass" | "fail" | "timeout" | "interrupted" | "skipped";
export type ReportCompleteness = "complete" | "partial" | "missing" | "invalid" | "not_applicable";
export type SelectionScope = "full" | "filtered" | "sharded" | "unknown";
export type HeavyLockMode = "held" | "wrap" | "flock" | "unlocked";
export type SuiteKind = "vitest" | "playwright";

export interface CheckStep {
  name: string;
  check: CheckName;
  argv: string[];
  container: [string, string] | null;
  reportKind?: SuiteKind | undefined;
  reportPath?: string | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  webkitContainer?: boolean | undefined;
  projects?: readonly string[] | undefined;
}

export interface HeavyLockInfo {
  mode: HeavyLockMode;
  path: string | null;
}

export interface LockLease {
  pid: number | undefined;
  release: () => Promise<void>;
}

export interface AcquiredLock {
  held: LockLease;
  waited?: boolean | undefined;
}

export interface ProcessOutcome {
  code: number;
  output: string;
  timedOut: boolean;
  interrupted: boolean;
  peakRssBytes: number | null;
  memorySource: string | null;
}

export interface StructuredTestCounts {
  files?: number | undefined;
  files_passed?: number | undefined;
  files_failed?: number | undefined;
  files_skipped?: number | undefined;
  suites?: number | undefined;
  tests?: number | undefined;
  tests_passed?: number | undefined;
  tests_failed?: number | undefined;
  tests_skipped?: number | undefined;
  tests_todo?: number | undefined;
  tests_flaky?: number | undefined;
  failed?: number | undefined;
  skipped?: number | undefined;
  flaky?: number | undefined;
  errors?: number | undefined;
  modules?: number | undefined;
}

export interface TimingMetrics {
  durationMs: number;
  queuedMs: number;
  suiteDurationMs: number | null;
  fixtureStartupMs: number | null;
  beforeHooksMs: number | null;
}

export interface RetryMetrics {
  retries: number | null;
  retriedTests: number | null;
  flakyTests: number | null;
  source: "playwright-json" | "vitest-json" | "unavailable";
}

export interface MemoryMetrics {
  peakRssBytes: number | null;
  source: string | null;
}

export interface SelectionBreadth {
  scope: SelectionScope;
  totalKnownChecks: number;
  selectedChecks: readonly string[];
  skippedChecks: readonly string[];
  selectedFiles: number | null;
  selectedTests: number | null;
  selectedProjects: readonly string[];
  shard: string | null;
}

export interface SuiteFileSummary {
  file: string;
  testCount: number;
  status: string;
  durationMs: number;
}

export interface ParsedSuiteReport {
  kind: SuiteKind;
  completeness: Exclude<ReportCompleteness, "not_applicable">;
  reportPath: string | null;
  diagnostic: string | null;
  counts: StructuredTestCounts;
  suiteDurationMs: number | null;
  fixtureStartupMs: number | null;
  beforeHooksMs: number | null;
  retries: RetryMetrics;
  selectedFiles: number | null;
  selectedTests: number | null;
  selectedProjects: string[];
  shard: string | null;
  files: SuiteFileSummary[];
}

export interface CheckReportMetadata {
  kind: SuiteKind | null;
  completeness: ReportCompleteness;
  reportPath: string | null;
  diagnostic: string | null;
  webkitContainer: boolean;
  projects: readonly string[];
  shard: string | null;
}

export interface CheckPerformanceMetrics {
  timing: TimingMetrics;
  retries: RetryMetrics;
  memory: MemoryMetrics;
  selection: {
    scope: SelectionScope;
    selectedFiles: number | null;
    selectedTests: number | null;
    selectedProjects: readonly string[];
    shard: string | null;
  };
}

export interface CheckResultRecord {
  name: string;
  check: string;
  status: CheckStatus;
  queued: number;
  seconds: number;
  counts: StructuredTestCounts;
  log?: string | undefined;
  detail?: string | undefined;
  report?: CheckReportMetadata | undefined;
  metrics?: CheckPerformanceMetrics | undefined;
}

export interface EnvironmentInfo {
  platform: string;
  arch: string;
  nodeVersion: string;
  nodeMajor: number | null;
  cpuCount: number;
  ci: boolean;
  lockMode: HeavyLockMode | null;
  heavySlots: number;
  webkitContainerUsed: boolean;
}

export interface AdvisoryWarning {
  severity: "advisory";
  check: string;
  metric:
    | "durationMs"
    | "fixtureStartupMs"
    | "peakRssBytes"
    | "retries"
    | "flakyTests"
    | "selection";
  message: string;
  baselineValue: number;
  currentValue: number;
  delta: number;
  ratio: number | null;
}

export interface SkippedComparison {
  check: string;
  reason: string;
}

export interface ComparisonThresholds {
  durationRatio: number;
  durationMinDeltaMs: number;
  startupRatio: number;
  startupMinDeltaMs: number;
  memoryRatio: number;
  memoryMinDeltaBytes: number;
  selectionDropRatio: number;
}

export interface BaselineComparison {
  baselineGeneratedAt: string | null;
  baselinePath: string | null;
  comparableChecks: string[];
  skippedComparisons: SkippedComparison[];
  advisories: AdvisoryWarning[];
}

export interface MachineSummaryTotals {
  checksTotal: number;
  checksPassed: number;
  checksFailed: number;
  checksSkipped: number;
  testsTotal: number | null;
  testsPassed: number | null;
  testsFailed: number | null;
  testsSkipped: number | null;
  testsFlaky: number | null;
  retriesTotal: number | null;
  incompleteReports: string[];
  peakRssBytes: number | null;
  wallSeconds: number;
  queuedSeconds: number;
}

export interface MachineSummary {
  schemaVersion: typeof CHECK_REPORT_SCHEMA_VERSION;
  generatedAt: string;
  runner: "check-all" | "check-parallel" | "vitest-slow-summary";
  exitCode: number;
  interrupted: boolean;
  environment: EnvironmentInfo;
  selection: SelectionBreadth;
  totals: MachineSummaryTotals;
  checks: CheckResultRecord[];
  performance: {
    comparison: BaselineComparison | null;
  };
  warnings: string[];
}

export interface BatteryOptions {
  only?: string | undefined;
  skip?: string | undefined;
  keepGoing?: boolean | undefined;
  verbose?: boolean | undefined;
  heavySlots?: string | number | undefined;
  lockTimeout: number;
  checkTimeout: number;
  platform?: NodeJS.Platform | undefined;
  baselinePath?: string | undefined;
  summaryJsonPath?: string | undefined;
  now?: (() => number) | undefined;
}

export interface BatteryResult {
  results: CheckResultRecord[];
  warnings: string[];
  interrupted: boolean;
  wallSeconds: number;
  summary: MachineSummary;
  summaryPath: string | null;
  logsDir: string;
}

export interface LockfileEntry {
  optional: boolean;
}

export interface ParsedLockfile {
  packages: Record<string, LockfileEntry>;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

export function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

export function cacheDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.CHECK_ALL_HOME) return resolve(env.CHECK_ALL_HOME);
  if (platform === "darwin") {
    return join(home, "Library/Caches/agent-interface/check-all");
  }
  return resolve(env.XDG_CACHE_HOME || join(home, ".cache"), "agent-interface/check-all");
}
