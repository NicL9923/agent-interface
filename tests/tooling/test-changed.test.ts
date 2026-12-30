import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain ESM script without .d.ts
import * as testChanged from "../../scripts/test-changed.mjs";

const {
  buildVitestArgs,
  DIRECTORY_TEST_MAPPINGS,
  formatPlanSummary,
  listChangedFiles,
  listTestFiles,
  NARROWABLE_HELPERS,
  resolveGlobalSupportFiles,
  runTestChanged,
  selectChangedTests,
} = testChanged;

const REPO_ROOT = resolve(__dirname, "../..");
const VITEST_BIN = resolve(REPO_ROOT, "node_modules/vitest/vitest.mjs");

describe("test:changed selection", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempRepo() {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-test-changed-"));
    temps.push(dir);
    return dir;
  }

  function writeRepoFile(root: string, rel: string, content = "export {};\n") {
    const full = join(root, rel);
    mkdirSync(resolve(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }

  it("matches tests that spawn or read a changed file by name, such as watch-app.mjs", () => {
    const plan = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: [".agents/tools/watch-app.mjs"],
    });
    expect(plan.mode).toBe("selected");
    expect(plan.codeFiles).toEqual([".agents/tools/watch-app.mjs"]);
    expect(plan.textMatchedTests).toContain("tests/tooling/watch-app.test.ts");
    expect(plan.explicitTests).toContain("tests/tooling/watch-app.test.ts");
    const args = buildVitestArgs(plan);
    expect(args).toEqual(
      expect.arrayContaining([
        "exec",
        "vitest",
        "related",
        ".agents/tools/watch-app.mjs",
        "tests/tooling/watch-app.test.ts",
        "--run",
        "--passWithNoTests",
      ]),
    );
  });

  it("selects non-JS files referenced by tests without passing them to vitest related", () => {
    const plan = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: [".github/workflows/checks.yml"],
    });
    expect(plan.mode).toBe("selected");
    expect(plan.codeFiles).toEqual([]);
    expect(plan.textMatchedTests).toContain("tests/tooling/ci-workflows.test.ts");
    expect(buildVitestArgs(plan)).toEqual(["exec", "vitest", "run", ...plan.explicitTests]);
  });

  it.each([
    "pnpm-lock.yaml",
    "package.json",
    "pnpm-workspace.yaml",
    ".npmrc",
    ".node-version",
    ".bun-version",
    "tsconfig.json",
    "vitest.config.ts",
    "vitest.bun.config.ts",
    "vite.config.ts",
    "tests/ui-harness.ts",
    "tests/act-guard.ts",
    "tests/helpers/fast-tmp.ts",
    "tests/helpers/request-mock.ts",
    "tests/helpers/web-locks.ts",
    "scripts/node-engine.ts",
    "scripts/pinned-bun.ts",
    "src/shared/api.ts",
    "src/shared/merge-patch.ts",
    "tests/helpers/runtime-fixtures.ts",
    "tests/helpers/file-signer.ts",
    "tests/helpers/fake-runtime.ts",
    "tests/helpers/server.ts",
    "tests/helpers/unlisted-new-helper.ts",
    "src/server/deleted-module.ts",
  ])("runs the full suite when %s changes", (file) => {
    const plan = selectChangedTests({ root: REPO_ROOT, changedFiles: [file] });
    expect(plan.mode).toBe("full");
    expect(buildVitestArgs(plan)).toEqual(["exec", "vitest", "run"]);
    const summary = formatPlanSummary(plan);
    expect(summary).toContain("full suite");
    expect(summary).toContain("verify:ci");
  });

  it("treats a changed test file as selected along with dynamic test and text guards", () => {
    const plan = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: ["tests/tooling/watch-app.test.ts"],
    });
    expect(plan.mode).toBe("selected");
    expect(plan.changedTestFiles).toEqual(["tests/tooling/watch-app.test.ts"]);
    expect(plan.codeFiles).toEqual([]);
    expect(plan.textMatchedTests).toEqual([
      "tests/tooling/retired-names.test.ts",
      "tests/tooling/test-harness-guards.test.ts",
    ]);
    expect(buildVitestArgs(plan)).toEqual([
      "exec",
      "vitest",
      "run",
      "tests/tooling/retired-names.test.ts",
      "tests/tooling/test-harness-guards.test.ts",
      "tests/tooling/watch-app.test.ts",
    ]);
  });

  it("resolves every dynamic guard rule to an existing test file in the repository", () => {
    const allTests = listTestFiles(REPO_ROOT);
    for (const mapping of DIRECTORY_TEST_MAPPINGS) {
      const found = allTests.filter((file: string) => basename(file) === mapping.testName);
      expect(found, mapping.testName).not.toEqual([]);
    }
  });

  it("covers every top-level iOS app Swift file plus additions, deletions, and project targets", () => {
    const swiftFiles = readdirSync(join(REPO_ROOT, "ios", "AgentInterface"))
      .filter((name) => name.endsWith(".swift"))
      .map((name) => `ios/AgentInterface/${name}`);
    const swiftPlan = selectChangedTests({ root: REPO_ROOT, changedFiles: swiftFiles });
    expect(swiftPlan.mode).toBe("selected");
    for (const guard of [
      "tests/presentation/ios-button-style.test.ts",
      "tests/tooling/ios-project-sync.test.ts",
      "tests/tooling/retired-names.test.ts",
    ]) {
      expect(swiftPlan.textMatchReasons[guard], guard).toEqual([...swiftFiles].sort());
    }

    for (const file of [
      "ios/AgentInterface/BrandNewView.swift",
      "ios/AgentInterface/DeletedView.swift",
      "ios/AgentInterface/Subdir/NestedView.swift",
    ]) {
      const plan = selectChangedTests({ root: REPO_ROOT, changedFiles: [file] });
      expect(plan.mode).toBe("selected");
      expect(plan.explicitTests).toEqual(
        expect.arrayContaining([
          "tests/presentation/ios-button-style.test.ts",
          "tests/tooling/ios-project-sync.test.ts",
          "tests/tooling/retired-names.test.ts",
        ]),
      );
    }

    const watchView = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: ["ios/AgentInterfaceWatch/WatchHomeView.swift"],
    });
    expect(watchView.explicitTests).toEqual(
      expect.arrayContaining([
        "tests/presentation/ios-button-style.test.ts",
        "tests/tooling/ios-project-sync.test.ts",
      ]),
    );

    for (const file of [
      "ios/Shared/Core/NewShared.swift",
      "ios/AgentInterfaceWatch/Deleted.swift",
      "ios/version.json",
      "ios/AgentInterface.xcodeproj/project.pbxproj",
      "ios/AgentInterface.xcodeproj/xcshareddata/xcschemes/AgentInterfaceWatch.xcscheme",
    ]) {
      const plan = selectChangedTests({ root: REPO_ROOT, changedFiles: [file] });
      expect(plan.mode).toBe("selected");
      expect(plan.explicitTests).toContain("tests/tooling/ios-project-sync.test.ts");
    }

    const swiftTest = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: ["ios/AgentInterfaceTests/NewParityTests.swift"],
    });
    expect(swiftTest.explicitTests).toEqual(
      expect.arrayContaining([
        "tests/tooling/ios-project-sync.test.ts",
        "tests/tooling/ci-workflows.test.ts",
      ]),
    );
  });

  it("maps contract fixtures, source CSS, source guards, workflows and docs including deletions", () => {
    for (const file of [
      "ios/AgentInterfaceTests/Contract/bootstrap.json",
      "ios/AgentInterfaceTests/Contract/brand-new-fixture.json",
      "ios/AgentInterfaceTests/Contract/deleted-fixture.json",
    ]) {
      const plan = selectChangedTests({ root: REPO_ROOT, changedFiles: [file] });
      expect(plan.mode).toBe("selected");
      expect(plan.explicitTests).toContain("tests/native-contract.test.ts");
    }

    for (const file of ["src/native-terminal.css", "src/nested/deleted-style.css"]) {
      const plan = selectChangedTests({ root: REPO_ROOT, changedFiles: [file] });
      expect(plan.mode).toBe("selected");
      expect(plan.explicitTests).toContain("tests/presentation/css-guards.test.ts");
    }

    const srcChange = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: ["src/server/app.ts"],
    });
    expect(srcChange.mode).toBe("selected");
    expect(srcChange.explicitTests).toEqual(
      expect.arrayContaining([
        "tests/tooling/helper-guards.test.ts",
        "tests/tooling/retired-names.test.ts",
      ]),
    );

    const dtsChange = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: ["src/shared/types.d.ts"],
    });
    expect(dtsChange.explicitTests).not.toContain("tests/tooling/helper-guards.test.ts");

    const workflow = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: [".github/workflows/deleted-workflow.yml"],
    });
    expect(workflow.explicitTests).toContain("tests/tooling/ci-workflows.test.ts");

    const docChange = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: ["docs/NewGuide.md"],
    });
    expect(docChange.explicitTests).toEqual(
      expect.arrayContaining([
        "tests/tooling/doc-budget.test.ts",
        "tests/tooling/retired-names.test.ts",
      ]),
    );

    const historyDoc = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: ["docs/history/NativeParity.md"],
    });
    expect(historyDoc.explicitTests).toContain("tests/tooling/doc-budget.test.ts");
    expect(historyDoc.explicitTests).not.toContain("tests/tooling/retired-names.test.ts");

    const binaryAsset = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: ["ios/AgentInterface/Assets.xcassets/AppIcon.appiconset/AppIcon.png"],
    });
    expect(binaryAsset.explicitTests).not.toContain("tests/tooling/retired-names.test.ts");

    const binaryRepo = tempRepo();
    writeRepoFile(binaryRepo, "tests/tooling/retired-names.test.ts");
    expect(selectChangedTests({ root: binaryRepo, changedFiles: ["assets/logo.png"] }).mode).toBe(
      "none",
    );

    for (const file of ["tests/notifications/apns.test.ts", "tests/domain/apns.test.ts"]) {
      const plan = selectChangedTests({ root: REPO_ROOT, changedFiles: [file] });
      expect(plan.mode).toBe("selected");
      expect(plan.explicitTests).toEqual(
        expect.arrayContaining(["tests/tooling/test-harness-guards.test.ts"]),
      );
    }
  });

  it("narrows isolated allowlisted helpers to vitest related plus dynamic guards", () => {
    const global = resolveGlobalSupportFiles(REPO_ROOT);
    expect(global.reason).toBeNull();
    expect(global.files).not.toBeNull();

    for (const helper of NARROWABLE_HELPERS) {
      expect(existsSync(join(REPO_ROOT, helper)), helper).toBe(true);
      expect(global.files.has(helper), `${helper} must not be in global setup closure`).toBe(false);
    }

    for (const helper of [
      "tests/helpers/loopback.ts",
      "tests/helpers/sort.ts",
      "tests/helpers/css-declarations.ts",
    ]) {
      const plan = selectChangedTests({ root: REPO_ROOT, changedFiles: [helper] });
      expect(plan.mode).toBe("selected");
      expect(plan.codeFiles).toEqual([helper]);
      expect(plan.explicitTests).toEqual(
        expect.arrayContaining([
          "tests/tooling/retired-names.test.ts",
          "tests/tooling/test-harness-guards.test.ts",
        ]),
      );
      expect(buildVitestArgs(plan)).toEqual([
        "exec",
        "vitest",
        "related",
        helper,
        ...plan.explicitTests,
        "--run",
        "--passWithNoTests",
      ]);
    }
  });

  it("falls back to full suite when an allowlisted helper is deleted or becomes globally reachable", () => {
    const repo = tempRepo();
    writeRepoFile(
      repo,
      "vitest.config.ts",
      'export default { test: { setupFiles: ["tests/setup-ui.ts"] } };\n',
    );
    writeRepoFile(repo, "tests/setup-ui.ts", 'import "./helpers/loopback";\n');
    writeRepoFile(repo, "tests/helpers/loopback.ts", "export const x = 1;\n");
    writeRepoFile(repo, "tests/domain/sample.test.ts", "export {};\n");

    const globalReachable = selectChangedTests({
      root: repo,
      changedFiles: ["tests/helpers/loopback.ts"],
    });
    expect(globalReachable.mode).toBe("full");
    expect(globalReachable.fullSuiteReasons[0].reason).toContain("global test setup dependency");

    const deletedHelper = selectChangedTests({
      root: repo,
      changedFiles: ["tests/helpers/sort.ts"],
    });
    expect(deletedHelper.mode).toBe("full");
    expect(deletedHelper.fullSuiteReasons[0].reason).toContain("deleted shared test file");

    // Non-literal dynamic import in setup fails safe to full.
    writeRepoFile(
      repo,
      "tests/setup-ui.ts",
      "export async function load(p: string) { return import(p); }\n",
    );
    const dynamicImport = selectChangedTests({
      root: repo,
      changedFiles: ["tests/helpers/sort.ts"],
    });
    expect(dynamicImport.mode).toBe("full");
    expect(dynamicImport.fullSuiteReasons[0].reason).toContain("non-literal dynamic import");

    // Unparseable Vitest config setup entry fails safe to full.
    writeRepoFile(
      repo,
      "vitest.config.ts",
      "export default { test: { setupFiles: loadSetup() } };\n",
    );
    const dynamicConfig = selectChangedTests({
      root: repo,
      changedFiles: ["tests/helpers/sort.ts"],
    });
    expect(dynamicConfig.mode).toBe("full");
    expect(dynamicConfig.fullSuiteReasons[0].reason).toContain("dynamic setup expression");
  });

  it("supports nested domain subfolders for moved guards and contracts", () => {
    const repo = tempRepo();
    writeRepoFile(
      repo,
      "vitest.config.ts",
      'export default { test: { include: ["tests/**/*.test.ts"] } };\n',
    );
    writeRepoFile(repo, "tests/ios/ios-button-style.test.ts");
    writeRepoFile(repo, "tests/ios/ios-project-sync.test.ts");
    writeRepoFile(repo, "tests/contracts/native-contract.test.ts");
    writeRepoFile(repo, "tests/guards/helper-guards.test.ts");
    writeRepoFile(repo, "tests/guards/test-harness-guards.test.ts");
    writeRepoFile(repo, "tests/guards/retired-names.test.ts");
    writeRepoFile(repo, "tests/ui/css-guards.test.ts");
    writeRepoFile(repo, "tests/domain/apns.test.ts");
    writeRepoFile(repo, "tests/helpers/sort.ts");
    writeRepoFile(repo, "src/feature.ts");

    expect(
      selectChangedTests({ root: repo, changedFiles: ["ios/AgentInterface/Home.swift"] })
        .explicitTests,
    ).toEqual([
      "tests/guards/retired-names.test.ts",
      "tests/ios/ios-button-style.test.ts",
      "tests/ios/ios-project-sync.test.ts",
    ]);

    expect(
      selectChangedTests({ root: repo, changedFiles: ["ios/AgentInterfaceTests/Contract/a.json"] })
        .explicitTests,
    ).toEqual(["tests/contracts/native-contract.test.ts", "tests/guards/retired-names.test.ts"]);

    expect(selectChangedTests({ root: repo, changedFiles: ["src/a.css"] }).explicitTests).toEqual([
      "tests/guards/retired-names.test.ts",
      "tests/ui/css-guards.test.ts",
    ]);

    expect(
      selectChangedTests({ root: repo, changedFiles: ["src/feature.ts"] }).explicitTests,
    ).toEqual(["tests/guards/helper-guards.test.ts", "tests/guards/retired-names.test.ts"]);

    // Moving a test into a domain subfolder keeps selection narrow (no full suite for deleted old path).
    const movePlan = selectChangedTests({
      root: repo,
      changedFiles: ["tests/notifications/apns.test.ts", "tests/domain/apns.test.ts"],
    });
    expect(movePlan.mode).toBe("selected");
    expect(movePlan.changedTestFiles).toEqual(["tests/domain/apns.test.ts"]);
    expect(movePlan.explicitTests).toEqual([
      "tests/domain/apns.test.ts",
      "tests/guards/retired-names.test.ts",
      "tests/guards/test-harness-guards.test.ts",
    ]);

    const helperPlan = selectChangedTests({
      root: repo,
      changedFiles: ["tests/helpers/sort.ts"],
    });
    expect(helperPlan.mode).toBe("selected");
    expect(helperPlan.explicitTests).toEqual([
      "tests/guards/retired-names.test.ts",
      "tests/guards/test-harness-guards.test.ts",
    ]);
  });

  it("executes both related and explicit tests via real Vitest and propagates explicit failures", () => {
    const repo = tempRepo();
    writeRepoFile(
      repo,
      "vitest.config.ts",
      'export default { test: { include: ["tests/**/*.test.ts"] } };\n',
    );
    writeRepoFile(repo, "src/lib.ts", "export const answer = 42;\n");
    writeRepoFile(
      repo,
      "tests/domain/related.test.ts",
      'import { expect, it } from "vitest";\nimport { answer } from "../../src/lib";\nit("reads lib", () => { expect(answer).toBe(42); });\n',
    );
    writeRepoFile(
      repo,
      "tests/guards/helper-guards.test.ts",
      'import { expect, it } from "vitest";\nit("runs guard", () => { expect(true).toBe(true); });\n',
    );
    writeRepoFile(
      repo,
      "tests/domain/unrelated.test.ts",
      'import { expect, it } from "vitest";\nit("stays skipped", () => { expect(true).toBe(true); });\n',
    );

    const reportPath = join(repo, "vitest-report.json");
    const realSpawn = (command: string, args: string[], options: { cwd: string }) => {
      expect(command).toBe("pnpm");
      expect(args.slice(0, 2)).toEqual(["exec", "vitest"]);
      return spawnSync(process.execPath, [VITEST_BIN, ...args.slice(2)], {
        cwd: options.cwd,
        encoding: "utf8",
      });
    };

    const okStatus = runTestChanged({
      root: repo,
      argv: ["--reporter=json", `--outputFile=${reportPath}`],
      changedFiles: ["src/lib.ts"],
      spawnImpl: realSpawn,
      log: () => {},
    });
    expect(okStatus).toBe(0);
    const okReport = JSON.parse(readFileSync(reportPath, "utf8")) as {
      testResults: Array<{ name: string; status: string }>;
    };
    expect(
      okReport.testResults.map((entry) => relative(repo, entry.name).replaceAll("\\", "/")).sort(),
    ).toEqual(["tests/domain/related.test.ts", "tests/guards/helper-guards.test.ts"]);

    // Breaking the explicit guard test must fail the combined `vitest related` invocation.
    writeRepoFile(
      repo,
      "tests/guards/helper-guards.test.ts",
      'import { expect, it } from "vitest";\nit("runs guard", () => { expect(1).toBe(2); });\n',
    );
    const failStatus = runTestChanged({
      root: repo,
      argv: ["--reporter=json", `--outputFile=${reportPath}`],
      changedFiles: ["src/lib.ts"],
      spawnImpl: realSpawn,
      log: () => {},
    });
    expect(failStatus).toBe(1);
    const failReport = JSON.parse(readFileSync(reportPath, "utf8")) as {
      testResults: Array<{ name: string; status: string }>;
    };
    expect(
      failReport.testResults
        .map((entry) => [relative(repo, entry.name).replaceAll("\\", "/"), entry.status] as const)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    ).toEqual([
      ["tests/domain/related.test.ts", "passed"],
      ["tests/guards/helper-guards.test.ts", "failed"],
    ]);
  });

  it("collects committed branch changes, staged edits, unstaged edits, and untracked files", () => {
    const repo = tempRepo();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
        cwd: repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "base\n");
    writeFileSync(join(repo, "b.txt"), "base\n");
    writeFileSync(join(repo, "c.txt"), "base\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, "a.txt"), "committed\n");
    git("add", "a.txt");
    git("commit", "-q", "-m", "branch change");
    writeFileSync(join(repo, "b.txt"), "staged\n");
    git("add", "b.txt");
    writeFileSync(join(repo, "c.txt"), "unstaged\n");
    writeFileSync(join(repo, "d.txt"), "untracked\n");

    expect(listChangedFiles({ cwd: repo, baseRef: "main" })).toEqual([
      "a.txt",
      "b.txt",
      "c.txt",
      "d.txt",
    ]);
  });

  it("prints selection summary and verify:ci notice, and supports --dry-run", () => {
    const repo = tempRepo();
    mkdirSync(join(repo, "tests"), { recursive: true });
    writeFileSync(join(repo, "tests", "sample.test.ts"), 'import "../tool.mjs";\n');
    writeFileSync(join(repo, "tool.mjs"), "export const x = 1;\n");
    const spawnImpl = vi.fn(() => ({ status: 0 }));
    const logs: string[] = [];

    const dryCode = runTestChanged({
      root: repo,
      argv: ["--dry-run"],
      changedFiles: ["tool.mjs"],
      spawnImpl,
      log: (line: string) => logs.push(line),
    });
    expect(dryCode).toBe(0);
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("does not replace pnpm run verify:ci");

    const runCode = runTestChanged({
      root: repo,
      argv: ["--maxWorkers=2"],
      changedFiles: ["tool.mjs"],
      spawnImpl,
      log: () => {},
    });
    expect(runCode).toBe(0);
    expect(spawnImpl).toHaveBeenCalledWith(
      "pnpm",
      [
        "exec",
        "vitest",
        "related",
        "tool.mjs",
        "tests/sample.test.ts",
        "--run",
        "--passWithNoTests",
        "--maxWorkers=2",
      ],
      { cwd: repo, stdio: "inherit" },
    );
  });

  it("fails on an invalid explicit --base ref, supports --working-tree-only, and preserves spaced filenames", () => {
    const repo = tempRepo();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
        cwd: repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    git("init", "-q", "-b", "trunk");
    writeFileSync(join(repo, "initial.txt"), "base\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    writeFileSync(join(repo, "file with spaces.txt"), "hello\n");

    const badLogs: string[] = [];
    const badCode = runTestChanged({
      root: repo,
      argv: ["--base", "mainn"],
      log: () => {},
      errorLog: (line: string) => badLogs.push(line),
    });
    expect(badCode).toBe(1);
    expect(badLogs.join("\n")).toContain('Invalid --base ref "mainn"');

    // Without origin/main or main, default fails instead of looking clean.
    expect(() => listChangedFiles({ cwd: repo })).toThrow(/origin\/main or main/);

    // With --working-tree-only, fresh checkouts still see local changes verbatim.
    expect(listChangedFiles({ cwd: repo, workingTreeOnly: true })).toEqual([
      "file with spaces.txt",
    ]);
  });

  it("wraps only full-suite expansions when a machine heavy lock is available and not held", () => {
    const repo = tempRepo();
    mkdirSync(join(repo, "tests"), { recursive: true });
    writeFileSync(join(repo, "tests", "a.test.ts"), "export {};\n");
    const spawnImpl = vi.fn(() => ({ status: 0 }));

    // Full mode with unheld lock wraps with the lock script.
    runTestChanged({
      root: repo,
      argv: ["--maxWorkers=2"],
      changedFiles: ["tests/setup-ui.ts"],
      spawnImpl,
      resolveHeavyLockImpl: () => ({ mode: "wrap", path: "/fake/linux-heavy-lock.sh" }),
      log: () => {},
    });
    expect(spawnImpl).toHaveBeenLastCalledWith(
      "/fake/linux-heavy-lock.sh",
      ["pnpm", "exec", "vitest", "run", "--maxWorkers=2"],
      { cwd: repo, stdio: "inherit" },
    );

    // Full mode with already-held lock runs pnpm directly without requeueing.
    runTestChanged({
      root: repo,
      changedFiles: ["tests/setup-ui.ts"],
      spawnImpl,
      resolveHeavyLockImpl: () => ({ mode: "held", path: "/fake/linux-heavy-lock.sh" }),
      log: () => {},
    });
    expect(spawnImpl).toHaveBeenLastCalledWith("pnpm", ["exec", "vitest", "run"], {
      cwd: repo,
      stdio: "inherit",
    });

    // Selected focused tests never consult or wrap with the heavy lock.
    const lockSpy = vi.fn(() => ({ mode: "wrap", path: "/fake/linux-heavy-lock.sh" }));
    runTestChanged({
      root: repo,
      changedFiles: ["tests/a.test.ts"],
      spawnImpl,
      resolveHeavyLockImpl: lockSpy,
      log: () => {},
    });
    expect(lockSpy).not.toHaveBeenCalled();
    expect(spawnImpl).toHaveBeenLastCalledWith(
      "pnpm",
      ["exec", "vitest", "run", "tests/a.test.ts"],
      { cwd: repo, stdio: "inherit" },
    );
  });
});
