#!/usr/bin/env node
/**
 * The iOS test classes that must pass on every pull request: the server contract and web parity
 * classes, found by name so a new one joins without editing CI.
 *
 *   node ios/tools/ci-gate-tests.mjs check build/unit.xcresult
 *
 * Reads the xcresult bundle via xcresulttool and fails closed when the bundle is missing or
 * unreadable, any gate class is missing or has no passing tests, or any gate test fails.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET = "AgentInterfaceTests";
export const TEST_DIRECTORY = fileURLToPath(new URL(`../${TARGET}`, import.meta.url));
const PASSING_CASE_RESULTS = new Set(["Passed", "Expected Failure"]);
const NON_FAILING_CASE_RESULTS = new Set(["Passed", "Expected Failure", "Skipped"]);

export function gateClasses(directory = TEST_DIRECTORY) {
  const classes = readdirSync(directory)
    .filter((name) => name.endsWith(".swift"))
    .flatMap((name) => [
      ...readFileSync(join(directory, name), "utf8").matchAll(
        /^(?:@MainActor )?final class (\w*(?:Contract\w*|Parity)Tests)\b/gm,
      ),
    ])
    .map((match) => match[1])
    .sort();
  // An empty selection would make xcodebuild run nothing, or everything, and pass.
  if (!classes.length) throw new Error(`No contract or parity test class in ${directory}.`);
  return classes;
}

function isTargetBundle(node) {
  const type = typeof node?.nodeType === "string" ? node.nodeType.toLowerCase() : "";
  if (!type.includes("bundle")) return true;
  return node.name === TARGET || node.name === `${TARGET}.xctest`;
}

function collectTestCases(node, cases) {
  if (!node || typeof node !== "object") return;
  if (node.nodeType === "Test Case") {
    cases.push({
      name: typeof node.name === "string" ? node.name : "(unnamed test)",
      result: typeof node.result === "string" ? node.result : "Unknown",
    });
    return;
  }
  if (!Array.isArray(node.children)) return;
  for (const child of node.children) collectTestCases(child, cases);
}

function collectSuites(nodes, suites, looseFailures) {
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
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
        looseFailures.push(`${node.name ?? "(unnamed test)"} (${result})`);
      }
      continue;
    }
    if (Array.isArray(node.children)) collectSuites(node.children, suites, looseFailures);
  }
}

export function evaluateGateResults(payload, requiredClasses, { testExitFailed = false } = {}) {
  const required = [...requiredClasses];
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    !Array.isArray(payload.testNodes) ||
    payload.testNodes.length === 0
  ) {
    return {
      ok: false,
      reason: "Test result bundle has no testNodes.",
      gateFailures: [],
      missingGateClasses: required,
      otherFailures: [],
      warning: false,
    };
  }

  const suites = new Map();
  const looseFailures = [];
  collectSuites(payload.testNodes, suites, looseFailures);

  const requiredSet = new Set(required);
  const missingGateClasses = [];
  const gateFailures = [];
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

  const ok = missingGateClasses.length === 0 && gateFailures.length === 0;
  return {
    ok,
    reason: ok
      ? ""
      : [
          missingGateClasses.length ? `Missing gate classes: ${missingGateClasses.join(", ")}` : "",
          gateFailures.length ? `Failed gate tests: ${gateFailures.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("; "),
    gateFailures,
    missingGateClasses,
    otherFailures,
    warning: ok && (otherFailures.length > 0 || testExitFailed),
  };
}

export function readResultBundle(bundlePath, execFileSyncImpl = execFileSync) {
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
  bundlePath,
  {
    directory = TEST_DIRECTORY,
    testExitFailed = false,
    execFileSyncImpl = execFileSync,
    writeStdout = (text) => process.stdout.write(text),
    writeStderr = (text) => process.stderr.write(text),
  } = {},
) {
  const required = gateClasses(directory);
  let payload;
  try {
    payload = readResultBundle(bundlePath, execFileSyncImpl);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderr(`Unable to read iOS test results from ${bundlePath}: ${message}\n`);
    return 1;
  }

  const outcome = evaluateGateResults(payload, required, { testExitFailed });
  if (!outcome.ok) {
    writeStderr(`iOS gate check failed: ${outcome.reason}\n`);
    return 1;
  }

  writeStdout(`All ${required.length} required iOS contract and parity test classes passed.\n`);
  if (outcome.warning) {
    const detail = outcome.otherFailures.length
      ? `Failed outside the gate: ${outcome.otherFailures.slice(0, 10).join(", ")}${
          outcome.otherFailures.length > 10 ? ` (+${outcome.otherFailures.length - 10} more)` : ""
        }.`
      : "xcodebuild exited non-zero after the gate classes passed.";
    writeStdout(
      `::warning title=iOS unit tests::${detail} This does not block yet; see the result bundle.\n`,
    );
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, bundlePath] = process.argv.slice(2);
  if (command !== "check" || !bundlePath) {
    console.error("Usage: ci-gate-tests.mjs check <result-bundle.xcresult>");
    process.exit(2);
  }
  process.exitCode = runGateCheck(bundlePath, {
    testExitFailed: process.env.TEST_OUTCOME === "failure",
  });
}
