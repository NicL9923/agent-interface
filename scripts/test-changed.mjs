#!/usr/bin/env node
/**
 * Run only the Vitest files likely affected by changes since origin/main (plus uncommitted files).
 * Combines `vitest related` for JS/TS imports with dynamic folder-scan guards and text-reference
 * matching for spawned/read files.
 * Local inner-loop helper only; does not replace `pnpm run verify:ci`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parseSync } from "vite";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHeavyLock } from "../.agents/tools/check-all.mjs";

const CODE_FILE_RE = /\.[cm]?[jt]sx?$/;
const TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;
const VITEST_CONFIG_RE = /^vitest(?:\.[^/]+)?\.config\.[cm]?[jt]s$/;
const VITE_CONFIG_RE = /^vite\.config\.[cm]?[jt]s$/;
const TSCONFIG_RE = /^tsconfig(?:\.[^/]+)?\.json$/;
const BINARY_FILE_RE =
  /\.(?:png|jpe?g|gif|webp|avif|ico|icns|pdf|woff2?|ttf|otf|mp3|mp4|wav|mov|zip|tar|gz|tgz|sqlite3?|db|wasm|bin|DS_Store)$/i;
const GLOBAL_ROOT_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".npmrc",
  ".node-version",
  ".bun-version",
]);

const IOS_PROJECT_SWIFT_RE =
  /^ios\/(?:AgentInterface|AgentInterfaceShare|AgentInterfaceWidgets|AgentInterfaceNotifications|AgentInterfaceWatch|AgentInterfaceWatchWidgets|AgentInterfaceTests|AgentInterfaceUITests|Shared\/(?:Core|Share|Notifications|Snapshots|Widgets|Watch))\/.+\.swift$/;
const IOS_PROJECT_OUTPUT_RE =
  /^ios\/AgentInterface\.xcodeproj\/(?:project\.pbxproj|xcshareddata\/xcschemes\/(?:AgentInterface|AgentInterfaceWatch)\.xcscheme)$/;

const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const JS_TO_TS_EXTENSIONS = {
  ".js": [".ts", ".tsx", ".js"],
  ".jsx": [".tsx", ".ts", ".jsx"],
  ".mjs": [".mts", ".mjs"],
  ".cjs": [".cts", ".cjs"],
};

/**
 * Isolated Vitest-only helpers that are safe to narrow via `vitest related` plus dynamic guards,
 * provided the file exists and is not reachable from any Vitest globalSetup/setupFiles entry.
 * Unknown, deleted, cross-runner (e2e/smoke), or setup-reachable files fall back to the full suite.
 */
export const NARROWABLE_HELPERS = new Set([
  "tests/helpers/bootstrap-fixture.ts",
  "tests/helpers/bot-settings-harness.ts",
  "tests/helpers/chat-props.ts",
  "tests/helpers/css-declarations.ts",
  "tests/helpers/deploy-fixture.ts",
  "tests/helpers/fake-desktop.ts",
  "tests/helpers/fake-google.ts",
  "tests/helpers/harness-driver-contract.ts",
  "tests/helpers/loopback.ts",
  "tests/helpers/mock-harness.ts",
  "tests/helpers/mock-of.ts",
  "tests/helpers/page-lifecycle.ts",
  "tests/helpers/pinned-bun.ts",
  "tests/helpers/preference-server.ts",
  "tests/helpers/query-plan.ts",
  "tests/helpers/real-chrome.ts",
  "tests/helpers/scripted-driver.ts",
  "tests/helpers/sort.ts",
  "tests/helpers/wire-text.ts",
]);

/**
 * Suites that scan whole folders dynamically rather than referencing individual filenames.
 * Targets are matched by basename so moving tests into domain subfolders keeps them working.
 */
export const DIRECTORY_TEST_MAPPINGS = [
  {
    testName: "native-contract.test.ts",
    matches: (file) => /^ios\/AgentInterfaceTests\/Contract\/[^/]+\.json$/.test(file),
  },
  {
    testName: "css-guards.test.ts",
    matches: (file) => /^src\/.+\.css$/.test(file),
  },
  {
    testName: "ios-button-style.test.ts",
    matches: (file) =>
      /^ios\/AgentInterface\/.+\.swift$/.test(file) ||
      file === "ios/AgentInterfaceWatch/WatchHomeView.swift",
  },
  {
    testName: "ios-project-sync.test.ts",
    matches: (file) =>
      IOS_PROJECT_SWIFT_RE.test(file) ||
      file === "ios/version.json" ||
      IOS_PROJECT_OUTPUT_RE.test(file),
  },
  {
    testName: "helper-guards.test.ts",
    matches: (file) => /^src\/.+\.tsx?$/.test(file) && !file.endsWith(".d.ts"),
  },
  {
    testName: "test-harness-guards.test.ts",
    includeTestFiles: true,
    matches: (file) => /^tests\/.+\.[cm]?[jt]sx?$/.test(file),
  },
  {
    testName: "ci-workflows.test.ts",
    matches: (file) =>
      /^\.github\/workflows\/[^/]+$/.test(file) ||
      /^ios\/AgentInterfaceTests\/.+\.swift$/.test(file),
  },
  {
    testName: "doc-budget.test.ts",
    matches: (file) => /\.md$/i.test(file) && !file.startsWith("node_modules/"),
  },
  {
    testName: "retired-names.test.ts",
    includeTestFiles: true,
    matches: (file, context) =>
      !BINARY_FILE_RE.test(file) &&
      !context.docBudgetExcluded.has(file) &&
      basename(file) !== "retired-names.test.ts",
  },
];

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function toPosix(path) {
  return path.replaceAll("\\", "/");
}

// A dynamic config cannot safely prove that a helper is isolated.
function parseVitestSetupEntries(source) {
  const { program, errors } = parseSync("vitest.config.ts", source);
  const declaration = program.body.find((n) => n.type === "ExportDefaultDeclaration")?.declaration;
  const config =
    declaration?.type === "CallExpression" && declaration.callee.name === "defineConfig"
      ? declaration.arguments[0]
      : declaration;
  const properties = (node) =>
    node?.type === "ObjectExpression" &&
    node.properties.every((p) => p.type === "Property" && !p.computed)
      ? new Map(node.properties.map((p) => [p.key.name ?? p.key.value, p.value]))
      : null;
  const test = properties(properties(config)?.get("test"));
  const dynamic = { ok: false, reason: "dynamic setup expression" };
  if (errors.length || !test || test.has("projects")) return dynamic;
  const entries = [];
  for (const key of ["globalSetup", "setupFiles"]) {
    const value = test.get(key);
    if (!value) continue;
    for (const entry of value.type === "ArrayExpression" ? value.elements : [value]) {
      if (typeof entry?.value !== "string") return dynamic;
      entries.push(entry.value);
    }
  }
  return { ok: true, entries };
}

function extractRuntimeImports(source, file) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) return { ok: false, reason: "invalid syntax" };
  const specifiers = [];
  function visit(node) {
    if (node === null || typeof node !== "object") return;
    if (node.importKind === "type" || node.exportKind === "type") return;
    if (
      node.type === "ImportExpression" ||
      (node.type === "CallExpression" && node.callee.name === "require")
    ) {
      specifiers.push((node.source ?? node.arguments?.[0])?.value);
    } else if (
      node.source &&
      ["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type)
    ) {
      if (
        !node.specifiers?.length ||
        node.specifiers.some((s) => s.importKind !== "type" && s.exportKind !== "type")
      )
        specifiers.push(node.source.value);
    }
    for (const child of Object.values(node)) visit(child);
  }
  visit(program);
  if (specifiers.some((s) => typeof s !== "string"))
    return { ok: false, reason: "non-literal dynamic import" };
  return { ok: true, specifiers };
}

function resolveRelativeModule(root, fromFile, specifier) {
  if (!specifier.startsWith(".")) return null;
  const absRoot = resolve(root);
  const base = resolve(dirname(join(absRoot, fromFile)), specifier);
  const candidates = [base];
  for (const [ext, replacements] of Object.entries(JS_TO_TS_EXTENSIONS)) {
    if (base.endsWith(ext)) {
      const stem = base.slice(0, -ext.length);
      for (const next of replacements) candidates.push(`${stem}${next}`);
    }
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    candidates.push(`${base}${ext}`);
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    candidates.push(join(base, `index${ext}`));
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const rel = toPosix(relative(absRoot, candidate));
    if (rel.startsWith("..") || rel === "") return undefined;
    return rel;
  }
  return undefined;
}

export function resolveGlobalSupportFiles(root) {
  if (!existsSync(root)) return { files: new Set(), reason: null };
  let configs;
  try {
    configs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && VITEST_CONFIG_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort(byName);
  } catch {
    return { files: null, reason: "could not read Vitest configs" };
  }
  if (configs.length === 0) return { files: new Set(), reason: null };

  const files = new Set();
  const queue = [];

  for (const configFile of configs) {
    let source;
    try {
      source = readFileSync(join(root, configFile), "utf8");
    } catch {
      return { files: null, reason: `could not read ${configFile}` };
    }
    const parsed = parseVitestSetupEntries(source);
    if (!parsed.ok) return { files: null, reason: `${configFile} has ${parsed.reason}` };
    for (const entry of parsed.entries) {
      const normalized = toPosix(entry.replace(/^\.\//, ""));
      if (!existsSync(join(root, normalized))) {
        return { files: null, reason: `Vitest setup file ${normalized} is missing` };
      }
      if (!files.has(normalized)) {
        files.add(normalized);
        queue.push(normalized);
      }
    }
  }

  while (queue.length > 0) {
    const current = queue.shift();
    let source;
    try {
      source = readFileSync(join(root, current), "utf8");
    } catch {
      return { files: null, reason: `could not read global setup file ${current}` };
    }
    const parsed = extractRuntimeImports(source, current);
    if (!parsed.ok) {
      return { files: null, reason: `global setup file ${current} has ${parsed.reason}` };
    }
    for (const specifier of parsed.specifiers) {
      if (!specifier.startsWith(".")) continue;
      const resolved = resolveRelativeModule(root, current, specifier);
      if (resolved === undefined) {
        return {
          files: null,
          reason: `global setup file ${current} has unresolved import "${specifier}"`,
        };
      }
      if (resolved && !files.has(resolved)) {
        files.add(resolved);
        queue.push(resolved);
      }
    }
  }

  return { files, reason: null };
}

function readDocBudgetExcluded(root) {
  const configPath = join(root, "scripts", "doc-budget.json");
  if (!existsSync(configPath)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    return new Set(
      Array.isArray(parsed?.excluded)
        ? parsed.excluded.filter((entry) => typeof entry === "string").map(toPosix)
        : [],
    );
  } catch {
    return new Set();
  }
}

function findTestsByName(allTests, target) {
  return allTests.filter((file) => file === target || basename(file) === target);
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

export function fullSuiteReason(file, context = {}) {
  const normalized = toPosix(file);
  if (GLOBAL_ROOT_FILES.has(normalized)) return `${normalized} changed`;
  if (TSCONFIG_RE.test(normalized)) return `${normalized} changed`;
  if (VITEST_CONFIG_RE.test(normalized)) return `${normalized} changed`;
  if (VITE_CONFIG_RE.test(normalized)) return `${normalized} changed`;
  if (context.globalSupportFiles?.has(normalized)) {
    return `global test setup dependency ${normalized} changed`;
  }
  if (normalized.startsWith("tests/") && !TEST_FILE_RE.test(normalized)) {
    if (context.globalSupportReason) return context.globalSupportReason;
    if (!NARROWABLE_HELPERS.has(normalized)) {
      return `shared test file ${normalized} changed`;
    }
    if (context.root && !existsSync(join(context.root, normalized))) {
      return `deleted shared test file ${normalized} changed`;
    }
    return null;
  }
  if (
    context.root &&
    CODE_FILE_RE.test(normalized) &&
    !TEST_FILE_RE.test(normalized) &&
    !existsSync(join(context.root, normalized))
  ) {
    return `deleted code file ${normalized} changed`;
  }
  return null;
}

export function fullSuiteReasons(changedFiles, context = {}) {
  const reasons = [];
  for (const file of changedFiles) {
    const reason = fullSuiteReason(file, context);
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

  const { files: globalSupportFiles, reason: globalSupportReason } =
    resolveGlobalSupportFiles(root);
  const reasons = fullSuiteReasons(normalized, {
    root,
    globalSupportFiles,
    globalSupportReason,
  });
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
  const mappingContext = {
    docBudgetExcluded: readDocBudgetExcluded(root),
  };

  for (const mapping of DIRECTORY_TEST_MAPPINGS) {
    const targets = findTestsByName(allTests, mapping.testName);
    if (targets.length === 0) continue;
    const candidates = mapping.includeTestFiles ? normalized : nonTestFiles;
    const hits = candidates.filter((file) => mapping.matches(file, mappingContext));
    if (hits.length === 0) continue;
    for (const target of targets) {
      if (changedTestSet.has(target)) continue;
      textMatchReasons[target] = [...new Set([...(textMatchReasons[target] ?? []), ...hits])];
    }
  }

  // Match test files whose source mentions any changed non-test file's basename (covers spawned
  // tools, workflows, Swift files, CSS, JSON, and fixtures that Vitest's import graph cannot see).
  const needles = nonTestFiles
    .map((file) => ({ file, name: basename(file) }))
    .filter((entry) => entry.name.length > 0);

  if (needles.length > 0) {
    for (const testFile of allTests) {
      if (changedTestSet.has(testFile)) continue;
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
