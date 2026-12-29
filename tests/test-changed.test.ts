import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain ESM script without .d.ts
import * as testChanged from "../scripts/test-changed.mjs";

const { buildVitestArgs, formatPlanSummary, listChangedFiles, runTestChanged, selectChangedTests } =
  testChanged;

const REPO_ROOT = resolve(__dirname, "..");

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

  it("matches tests that spawn or read a changed file by name, such as watch-app.mjs", () => {
    const plan = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: [".agents/tools/watch-app.mjs"],
    });
    expect(plan.mode).toBe("selected");
    expect(plan.codeFiles).toEqual([".agents/tools/watch-app.mjs"]);
    expect(plan.textMatchedTests).toContain("tests/watch-app.test.ts");
    expect(plan.explicitTests).toContain("tests/watch-app.test.ts");
    const args = buildVitestArgs(plan);
    expect(args).toEqual(
      expect.arrayContaining([
        "exec",
        "vitest",
        "related",
        ".agents/tools/watch-app.mjs",
        "tests/watch-app.test.ts",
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
    expect(plan.textMatchedTests).toContain("tests/ci-workflows.test.ts");
    expect(buildVitestArgs(plan)).toEqual(["exec", "vitest", "run", ...plan.explicitTests]);
  });

  it.each([
    "pnpm-lock.yaml",
    "package.json",
    "tsconfig.json",
    "vitest.config.ts",
    "vitest.bun.config.ts",
    "tests/ui-harness.ts",
    "tests/helpers/fast-tmp.ts",
  ])("runs the full suite when %s changes", (file) => {
    const plan = selectChangedTests({ root: REPO_ROOT, changedFiles: [file] });
    expect(plan.mode).toBe("full");
    expect(buildVitestArgs(plan)).toEqual(["exec", "vitest", "run"]);
    const summary = formatPlanSummary(plan);
    expect(summary).toContain("full suite");
    expect(summary).toContain("verify:ci");
  });

  it("treats a changed test file as selected rather than a full-suite trigger", () => {
    const plan = selectChangedTests({
      root: REPO_ROOT,
      changedFiles: ["tests/watch-app.test.ts"],
    });
    expect(plan.mode).toBe("selected");
    expect(plan.changedTestFiles).toEqual(["tests/watch-app.test.ts"]);
    expect(plan.codeFiles).toEqual([]);
    expect(buildVitestArgs(plan)).toEqual(["exec", "vitest", "run", "tests/watch-app.test.ts"]);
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

  it("maps contract fixtures and recursive source CSS to their owning suites for edits, additions, renames, and deletions", () => {
    for (const file of [
      "ios/AgentInterfaceTests/Contract/bootstrap.json",
      "ios/AgentInterfaceTests/Contract/brand-new-fixture.json",
    ]) {
      const plan = selectChangedTests({ root: REPO_ROOT, changedFiles: [file] });
      expect(plan.mode).toBe("selected");
      expect(plan.explicitTests).toContain("tests/native-contract.test.ts");
    }
    for (const file of ["src/native-terminal.css", "src/nested/new-style.css"]) {
      const plan = selectChangedTests({ root: REPO_ROOT, changedFiles: [file] });
      expect(plan.mode).toBe("selected");
      expect(plan.explicitTests).toContain("tests/css-guards.test.ts");
    }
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
