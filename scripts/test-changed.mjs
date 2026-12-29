#!/usr/bin/env node
/**
 * Run only the Vitest files likely affected by changes since origin/main (plus uncommitted files).
 * Combines `vitest related` for JS/TS imports with text-reference matching for spawned/read files.
 * Local inner-loop helper only; does not replace `pnpm run verify:ci`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHeavyLock } from "../.agents/tools/check-all.mjs";

const CODE_FILE_RE = /\.[cm]?[jt]sx?$/;
const TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;
const VITEST_CONFIG_RE = /^vitest(?:\.[^/]+)?\.config\.[cm]?[jt]s$/;
const TSCONFIG_RE = /^tsconfig(?:\.[^/]+)?\.json$/;

/** Suites that scan whole folders dynamically rather than referencing individual filenames. */
const DIRECTORY_TEST_MAPPINGS = [
  {
    testFile: "tests/native-contract.test.ts",
    matches: (file) => /^ios\/AgentInterfaceTests\/Contract\/[^/]+\.json$/.test(file),
  },
  {
    testFile: "tests/css-guards.test.ts",
    matches: (file) => /^src\/.+\.css$/.test(file),
  },
];

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function toPosix(path) {
  return path.replaceAll("\\", "/");
}

function gitPaths(cwd, args) {
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out
      .split("\0")
      .filter((entry) => entry.length > 0)
      .map(toPosix);
  } catch (error) {
    const detail = (error?.stderr ? String(error.stderr) : error?.message || String(error)).trim();
    throw new Error(`git ${args.join(" ")} failed: ${detail || "unknown error"}`);
  }
}

function tryGitRef(cwd, ref) {
  try {
    const out = execFileSync("git", ["merge-base", "HEAD", ref], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return out || null;
  } catch (error) {
    return {
      error: (error?.stderr ? String(error.stderr) : error?.message || String(error)).trim(),
    };
  }
}

export function resolveMergeBase(
  cwd = process.cwd(),
  baseRef = "origin/main",
  { workingTreeOnly = false } = {},
) {
  if (baseRef !== "origin/main") {
    const result = tryGitRef(cwd, baseRef);
    if (typeof result === "string") return result;
    const detail = result?.error ? `: ${result.error}` : "";
    throw new Error(`Invalid --base ref "${baseRef}"${detail}`);
  }
  for (const ref of ["origin/main", "main"]) {
    const result = tryGitRef(cwd, ref);
    if (typeof result === "string") return result;
  }
  if (workingTreeOnly) return null;
  throw new Error("Could not resolve origin/main or main. Pass --base REF or --working-tree-only.");
}

export function listChangedFiles({
  cwd = process.cwd(),
  baseRef = "origin/main",
  workingTreeOnly = false,
} = {}) {
  const files = new Set();
  const base = workingTreeOnly ? null : resolveMergeBase(cwd, baseRef, { workingTreeOnly });
  if (base) {
    for (const file of gitPaths(cwd, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      `${base}...HEAD`,
    ])) {
      files.add(file);
    }
  }
  for (const args of [
    ["diff", "--name-only", "--no-renames", "-z"],
    ["diff", "--cached", "--name-only", "--no-renames", "-z"],
    ["ls-files", "--others", "--exclude-standard", "-z"],
  ]) {
    for (const file of gitPaths(cwd, args)) files.add(file);
  }
  return [...files].sort(byName);
}

export function fullSuiteReason(file) {
  const normalized = toPosix(file);
  if (normalized === "package.json" || normalized === "pnpm-lock.yaml") {
    return `${normalized} changed`;
  }
  if (TSCONFIG_RE.test(normalized)) return `${normalized} changed`;
  if (VITEST_CONFIG_RE.test(normalized)) return `${normalized} changed`;
  if (normalized.startsWith("tests/") && !TEST_FILE_RE.test(normalized)) {
    return `shared test file ${normalized} changed`;
  }
  return null;
}

export function fullSuiteReasons(changedFiles) {
  const reasons = [];
  for (const file of changedFiles) {
    const reason = fullSuiteReason(file);
    if (reason) reasons.push({ file: toPosix(file), reason });
  }
  return reasons;
}

export function listTestFiles(root) {
  const testsDir = join(root, "tests");
  if (!existsSync(testsDir)) return [];
  const results = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) results.push(`tests/${rel}`);
    }
  };
  walk(testsDir, "");
  return results.sort(byName);
}

export function selectChangedTests({ root = process.cwd(), changedFiles }) {
  const normalized = [...new Set(changedFiles.map(toPosix))].sort(byName);
  if (normalized.length === 0) {
    return {
      mode: "none",
      changedFiles: normalized,
      fullSuiteReasons: [],
      codeFiles: [],
      changedTestFiles: [],
      textMatchedTests: [],
      textMatchReasons: {},
      explicitTests: [],
    };
  }

  const reasons = fullSuiteReasons(normalized);
  if (reasons.length > 0) {
    return {
      mode: "full",
      changedFiles: normalized,
      fullSuiteReasons: reasons,
      codeFiles: [],
      changedTestFiles: [],
      textMatchedTests: [],
      textMatchReasons: {},
      explicitTests: [],
    };
  }

  const allTests = listTestFiles(root);
  const allTestSet = new Set(allTests);
  const changedTestFiles = normalized.filter((file) => allTestSet.has(file));
  const changedTestSet = new Set(changedTestFiles);
  const codeFiles = normalized.filter(
    (file) => CODE_FILE_RE.test(file) && !changedTestSet.has(file) && existsSync(join(root, file)),
  );

  const textMatchedTests = [];
  const textMatchReasons = {};
  const nonTestFiles = normalized.filter((file) => !changedTestSet.has(file));

  for (const mapping of DIRECTORY_TEST_MAPPINGS) {
    if (!allTestSet.has(mapping.testFile)) continue;
    const hits = nonTestFiles.filter((file) => mapping.matches(file));
    if (hits.length > 0) {
      textMatchReasons[mapping.testFile] = [...(textMatchReasons[mapping.testFile] ?? []), ...hits];
    }
  }

  // Match test files whose source mentions any changed file's basename (covers spawned tools,
  // workflows, Swift files, CSS, JSON, and fixtures that Vitest's import graph cannot see).
  const needles = nonTestFiles
    .map((file) => ({ file, name: basename(file) }))
    .filter((entry) => entry.name.length > 0);

  if (needles.length > 0) {
    for (const testFile of allTests) {
      let text;
      try {
        text = readFileSync(join(root, testFile), "utf8");
      } catch {
        continue;
      }
      const hits = [];
      for (const { file, name } of needles) {
        if (text.includes(name)) hits.push(file);
      }
      if (hits.length > 0) {
        textMatchReasons[testFile] = [...new Set([...(textMatchReasons[testFile] ?? []), ...hits])];
      }
    }
  }
  textMatchedTests.push(...Object.keys(textMatchReasons).sort(byName));

  const explicitTests = [...new Set([...changedTestFiles, ...textMatchedTests])].sort(byName);
  return {
    mode: codeFiles.length === 0 && explicitTests.length === 0 ? "none" : "selected",
    changedFiles: normalized,
    fullSuiteReasons: [],
    codeFiles,
    changedTestFiles,
    textMatchedTests,
    textMatchReasons,
    explicitTests,
  };
}

export function buildVitestArgs(plan, extraArgs = []) {
  if (plan.mode === "none") return null;
  if (plan.mode === "full") return ["exec", "vitest", "run", ...extraArgs];
  if (plan.codeFiles.length > 0) {
    return [
      "exec",
      "vitest",
      "related",
      ...plan.codeFiles,
      ...plan.explicitTests,
      "--run",
      "--passWithNoTests",
      ...extraArgs,
    ];
  }
  return ["exec", "vitest", "run", ...plan.explicitTests, ...extraArgs];
}

export function formatPlanSummary(plan) {
  const lines = [];
  if (plan.changedFiles.length === 0) {
    lines.push("test:changed: 0 changed files found; nothing to run.");
  } else if (plan.mode === "full") {
    const why = plan.fullSuiteReasons.map((item) => item.reason).join(", ");
    lines.push(
      `test:changed: running the full suite (${plan.changedFiles.length} changed file(s); ${why}).`,
    );
  } else if (plan.mode === "none") {
    lines.push(
      `test:changed: 0 test files matched ${plan.changedFiles.length} changed file(s); nothing to run.`,
    );
  } else {
    const parts = [];
    if (plan.codeFiles.length > 0) {
      parts.push(`${plan.codeFiles.length} code file(s) via vitest related`);
    }
    if (plan.changedTestFiles.length > 0) {
      parts.push(`${plan.changedTestFiles.length} changed test file(s)`);
    }
    if (plan.textMatchedTests.length > 0) {
      parts.push(`${plan.textMatchedTests.length} text-matched test file(s)`);
    }
    lines.push(
      `test:changed: selected ${plan.explicitTests.length} explicit test file(s) plus related tests (${parts.join(", ")}).`,
    );
  }
  lines.push("test:changed: this is a local shortcut and does not replace pnpm run verify:ci.");
  return lines.join("\n");
}

export function parseCliArgs(argv) {
  let dryRun = false;
  let workingTreeOnly = false;
  let baseRef = "origin/main";
  const extraArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--working-tree-only") {
      workingTreeOnly = true;
    } else if (arg === "--base") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --base.");
      baseRef = argv[++i];
    } else if (arg.startsWith("--base=")) {
      const value = arg.slice("--base=".length);
      if (!value) throw new Error("Missing value for --base.");
      baseRef = value;
    } else {
      extraArgs.push(arg);
    }
  }
  return { dryRun, workingTreeOnly, baseRef, extraArgs };
}

export function runTestChanged({
  root = process.cwd(),
  argv = [],
  changedFiles,
  spawnImpl = spawnSync,
  resolveHeavyLockImpl = resolveHeavyLock,
  env = process.env,
  log = (text) => console.log(text),
  errorLog = (text) => console.error(text),
} = {}) {
  let parsed;
  let files;
  try {
    parsed = parseCliArgs(argv);
    files =
      changedFiles ??
      listChangedFiles({
        cwd: root,
        baseRef: parsed.baseRef,
        workingTreeOnly: parsed.workingTreeOnly,
      });
  } catch (error) {
    errorLog(`test:changed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const { dryRun, extraArgs } = parsed;
  const plan = selectChangedTests({ root, changedFiles: files });
  log(formatPlanSummary(plan));
  const vitestArgs = buildVitestArgs(plan, extraArgs);
  if (dryRun || !vitestArgs) return 0;

  // Use the shared machine lock only when expanding to the full suite and not already held.
  const heavyLock = plan.mode === "full" ? resolveHeavyLockImpl(env) : null;
  const command = heavyLock?.mode === "wrap" ? heavyLock.path : "pnpm";
  const commandArgs = heavyLock?.mode === "wrap" ? ["pnpm", ...vitestArgs] : vitestArgs;
  const result = spawnImpl(command, commandArgs, { cwd: root, stdio: "inherit" });
  if (result.error) {
    errorLog(`test:changed: failed to run ${command}: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runTestChanged({ argv: process.argv.slice(2) }));
}
