#!/usr/bin/env node
/**
 * Checks the iOS unit test results of a pull request. Any failed test fails the check. The server
 * contract and web parity classes, found by name so a new one joins without editing CI, must also
 * have run.
 *
 *   node ios/tools/ci-gate-tests.ts check build/unit.xcresult
 *
 * Reads the xcresult bundle via xcresulttool and fails closed when the bundle is missing or
 * unreadable, any required class is missing or has no passing tests, or any test fails.
 */

import { writeTestReport } from "./test-report.ts";
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET = "AgentInterfaceTests";
export const TEST_DIRECTORY = fileURLToPath(new URL(`../${TARGET}`, import.meta.url));
const PASSING_CASE_RESULTS = new Set(["Passed", "Expected Failure"]);
const NON_FAILING_CASE_RESULTS = new Set(["Passed", "Expected Failure", "Skipped"]);

export interface GateCheckOutcome {
  ok: boolean;
  reason: string;
  gateFailures: string[];
  missingGateClasses: string[];
  otherFailures: string[];
}

interface XcresultNode {
  name?: unknown;
  nodeType?: unknown;
  result?: unknown;
  children?: unknown;
}

interface CollectedCase {
  name: string;
  result: string;
}

interface CollectedSuite {
  results: string[];
  cases: CollectedCase[];
}

type ExecFileSyncStringFn = (
  file: string,
  args: readonly string[],
  options: ExecFileSyncOptionsWithStringEncoding,
) => string;

export function gateClasses(directory = TEST_DIRECTORY): string[] {
  const classes = readdirSync(directory)
    .filter((name) => name.endsWith(".swift"))
    .flatMap((name) => [
      ...readFileSync(join(directory, name), "utf8").matchAll(
        /^(?:@MainActor )?final class (\w*(?:Contract\w*|Parity)Tests)\b/gm,
      ),
    ])
    .flatMap((match) => (match[1] ? [match[1]] : []))
    .sort();
  // An empty selection would make xcodebuild run nothing, or everything, and pass.
  if (!classes.length) throw new Error(`No contract or parity test class in ${directory}.`);
  return classes;
}

function isTargetBundle(node: XcresultNode): boolean {
  const type = typeof node.nodeType === "string" ? node.nodeType.toLowerCase() : "";
  if (!type.includes("bundle")) return true;
  return node.name === TARGET || node.name === `${TARGET}.xctest`;
}

function collectTestCases(node: unknown, cases: CollectedCase[]): void {
  if (!node || typeof node !== "object") return;
  const entry = node as XcresultNode;
  if (entry.nodeType === "Test Case") {
    cases.push({
      name: typeof entry.name === "string" ? entry.name : "(unnamed test)",
      result: typeof entry.result === "string" ? entry.result : "Unknown",
    });
    return;
  }
  if (!Array.isArray(entry.children)) return;
  for (const child of entry.children) collectTestCases(child, cases);
}

function collectSuites(
  nodes: readonly unknown[],
  suites: Map<string, CollectedSuite>,
  looseFailures: string[],
): void {
  for (const rawNode of nodes) {
    if (!rawNode || typeof rawNode !== "object") continue;
    const node = rawNode as XcresultNode;
    if (!isTargetBundle(node)) continue;
    if (node.nodeType === "Test Suite" && typeof node.name === "string") {
      let suite = suites.get(node.name);
      if (!suite) {
        suite = { results: [], cases: [] };
        suites.set(node.name, suite);
      }
      if (typeof node.result === "string") suite.results.push(node.result);
      if (Array.isArray(node.children)) {
        for (const child of node.children) collectTestCases(child, suite.cases);
      }
      continue;
    }
    if (node.nodeType === "Test Case") {
      const result = typeof node.result === "string" ? node.result : "Unknown";
      if (!NON_FAILING_CASE_RESULTS.has(result)) {
        const name = typeof node.name === "string" ? node.name : "(unnamed test)";
        looseFailures.push(`${name} (${result})`);
      }
      continue;
    }
    if (Array.isArray(node.children)) collectSuites(node.children, suites, looseFailures);
  }
}

export function evaluateGateResults(
  payload: unknown,
  requiredClasses: readonly string[],
): GateCheckOutcome {
  const required = [...requiredClasses];
  const testNodes =
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    Array.isArray((payload as { testNodes?: unknown }).testNodes)
      ? ((payload as { testNodes: unknown[] }).testNodes ?? [])
      : null;
  if (!testNodes || testNodes.length === 0) {
    return {
      ok: false,
      reason: "Test result bundle has no testNodes.",
      gateFailures: [],
      missingGateClasses: required,
      otherFailures: [],
    };
  }

  const suites = new Map<string, CollectedSuite>();
  const looseFailures: string[] = [];
  collectSuites(testNodes, suites, looseFailures);

  const requiredSet = new Set(required);
  const missingGateClasses: string[] = [];
  const gateFailures: string[] = [];
  const otherFailures = [...looseFailures];

  for (const className of required) {
    const suite = suites.get(className);
    if (!suite) {
      missingGateClasses.push(className);
      continue;
    }
    let classFailed = false;
    for (const testCase of suite.cases) {
      if (!NON_FAILING_CASE_RESULTS.has(testCase.result)) {
        gateFailures.push(`${className}/${testCase.name} (${testCase.result})`);
        classFailed = true;
      }
    }
    for (const suiteResult of suite.results) {
      if (suiteResult === "Failed" || suiteResult === "Unknown") {
        if (!classFailed) gateFailures.push(`${className} (suite ${suiteResult})`);
        classFailed = true;
      }
    }
    const passedCases = suite.cases.filter((c) => PASSING_CASE_RESULTS.has(c.result)).length;
    if (!classFailed && passedCases === 0) {
      gateFailures.push(`${className} (no passing test cases)`);
    }
  }

  for (const [suiteName, suite] of suites.entries()) {
    if (requiredSet.has(suiteName)) continue;
    let suiteFailed = false;
    for (const testCase of suite.cases) {
      if (!NON_FAILING_CASE_RESULTS.has(testCase.result)) {
        otherFailures.push(`${suiteName}/${testCase.name} (${testCase.result})`);
        suiteFailed = true;
      }
    }
    if (!suiteFailed && suite.results.some((r) => r === "Failed" || r === "Unknown")) {
      otherFailures.push(`${suiteName} (suite failed)`);
    }
  }

  const failures = [...gateFailures, ...otherFailures];
  const ok = missingGateClasses.length === 0 && failures.length === 0;
  return {
    ok,
    reason: ok
      ? ""
      : [
          missingGateClasses.length ? `Missing gate classes: ${missingGateClasses.join(", ")}` : "",
          failures.length
            ? `Failed tests: ${failures.slice(0, 20).join(", ")}${
                failures.length > 20 ? ` (+${failures.length - 20} more)` : ""
              }`
            : "",
        ]
          .filter(Boolean)
          .join("; "),
    gateFailures,
    missingGateClasses,
    otherFailures,
  };
}

export function readResultBundle(
  bundlePath: string,
  execFileSyncImpl: ExecFileSyncStringFn = execFileSync,
): unknown {
  if (!bundlePath || !existsSync(bundlePath)) {
    throw new Error(`Result bundle not found: ${bundlePath || "(empty path)"}`);
  }
  const raw = execFileSyncImpl(
    "xcrun",
    ["xcresulttool", "get", "test-results", "tests", "--path", bundlePath],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(raw);
}

export function runGateCheck(
  bundlePath: string,
  {
    directory = TEST_DIRECTORY,
    execFileSyncImpl = execFileSync,
    writeStdout = (text: string) => {
      process.stdout.write(text);
    },
    writeStderr = (text: string) => {
      process.stderr.write(text);
    },
  }: {
    directory?: string;
    execFileSyncImpl?: ExecFileSyncStringFn;
    writeStdout?: (text: string) => void;
    writeStderr?: (text: string) => void;
  } = {},
): number {
  const required = gateClasses(directory);
  let payload: unknown;
  try {
    payload = readResultBundle(bundlePath, execFileSyncImpl);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderr(`Unable to read iOS test results from ${bundlePath}: ${message}\n`);
    return 1;
  }

  const outcome = evaluateGateResults(payload, required);
  if (process.env.IOS_TEST_REPORT) {
    try {
      writeTestReport(payload, process.env.IOS_TEST_REPORT);
    } catch (error) {
      writeStderr(
        `Unable to write iOS test timings: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
  if (!outcome.ok) {
    writeStderr(`iOS gate check failed: ${outcome.reason}\n`);
    return 1;
  }

  writeStdout(
    `No iOS unit test failed, and all ${required.length} contract and parity classes ran.\n`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, bundlePath] = process.argv.slice(2);
  if (command !== "check" || !bundlePath) {
    console.error("Usage: ci-gate-tests.ts check <result-bundle.xcresult>");
    process.exit(2);
  }
  process.exitCode = runGateCheck(bundlePath);
}
