import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runParallelChecks } from "../scripts/check-parallel.ts";
import { formatSlowFilesSummary } from "../scripts/vitest-slow-summary.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/check-parallel.ts", import.meta.url));
const SLOW_SUMMARY_SCRIPT = fileURLToPath(
  new URL("../scripts/vitest-slow-summary.ts", import.meta.url),
);

describe("scripts/check-parallel.ts", () => {
  let tmp: string;
  let binDir: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "wildbots-check-parallel-"));
    binDir = join(tmp, "bin");
    mkdirSync(binDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function installFakePnpm(scriptBody: string): NodeJS.ProcessEnv {
    const pnpmPath = join(binDir, "pnpm");
    writeFileSync(pnpmPath, `#!/usr/bin/env bash\n${scriptBody}\n`, "utf8");
    chmodSync(pnpmPath, 0o755);
    return {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
    };
  }

  it("buffers passing output and prints a concise summary table when all checks pass", () => {
    const env = installFakePnpm(`
echo "noisy stdout from $2"
echo "noisy stderr from $2" >&2
exit 0
`);
    const result = spawnSync(process.execPath, [SCRIPT], { env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Check");
    expect(result.stdout).toContain("Status");
    expect(result.stdout).toContain("Duration");
    for (const name of [
      "lint",
      "format:check",
      "typecheck",
      "build:client",
      "test",
      "check:docs",
      "knip",
    ]) {
      expect(result.stdout).toMatch(new RegExp(`${name}\\s+PASS\\s+\\d+\\.\\d{2}s`));
    }
    expect(result.stdout).toContain("All 7 checks passed in ");
    expect(result.stdout).not.toContain("noisy stdout from");
    expect(result.stderr).toBe("");
  });

  it("dumps full buffered output only for failing checks and exits non-zero", () => {
    const env = installFakePnpm(`
case "$2" in
  lint)
    echo "lint warning detail" >&2
    echo "lint stdout detail"
    exit 1
    ;;
  typecheck)
    exit 2
    ;;
  *)
    echo "quiet passing output from $2"
    exit 0
    ;;
esac
`);
    const result = spawnSync(process.execPath, [SCRIPT], { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/lint\s+FAIL\s+\d+\.\d{2}s/);
    expect(result.stdout).toMatch(/typecheck\s+FAIL\s+\d+\.\d{2}s/);
    expect(result.stdout).toMatch(/format:check\s+PASS\s+\d+\.\d{2}s/);
    expect(result.stdout).toContain("2 of 7 checks failed: lint, typecheck.");
    expect(result.stdout).not.toContain("quiet passing output from");

    expect(result.stderr).toContain("--- FAIL: lint (exit 1,");
    expect(result.stderr).toContain("lint warning detail");
    expect(result.stderr).toContain("lint stdout detail");
    expect(result.stderr).toContain("--- END: lint ---");
    expect(result.stderr).toContain("--- FAIL: typecheck (exit 2,");
    expect(result.stderr).toContain("(no output)");
    expect(result.stderr).not.toContain("quiet passing output from");
  });

  it("reports a check whose leftover process never closes its output", async () => {
    let stderr = "";
    const leftovers: number[] = [];
    const code = await runParallelChecks({
      checks: ["lint"],
      outputGraceMs: 100,
      spawnImpl: ((_command: string, _args: string[], options: object) =>
        spawn(
          "bash",
          ["-c", "echo broken; sleep 60 & echo pid=$!; exit 1"],
          options,
        )) as typeof spawn,
      writeStdout: () => {},
      writeStderr: (text: string) => {
        stderr += text;
        const pid = /pid=(\d+)/.exec(text);
        if (pid) leftovers.push(Number(pid[1]));
      },
    });
    for (const pid of leftovers) process.kill(pid);
    expect(code).toBe(1);
    expect(leftovers).toHaveLength(1);
    expect(stderr).toContain("broken");
    expect(stderr).toContain("output may be missing");
  });

  it("reports spawn failures cleanly when pnpm is missing from PATH", () => {
    const result = spawnSync(process.execPath, [SCRIPT], {
      env: { PATH: "" },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("7 of 7 checks failed:");
    // Node names the error code; Bun says the same in words.
    expect(result.stderr).toMatch(/ENOENT|Executable not found/);
  });

  it("prints Vitest closing summary lines under the table when the test check passes", () => {
    const env = installFakePnpm(`
if [[ "$2" == "test" ]]; then
  echo " Test Files 0 passed (2)"
  echo "      Tests 0 passed (0)"
  echo "   Duration 120ms"
  # The rest arrives after this process exits, as buffered output can on a busy machine.
  { sleep 0.2
  printf ' ✓ tests/a.test.ts (3 tests) 530ms\\n'
  printf ' \\033[2mTest Files\\033[22m  \\033[32m2 passed\\033[39m (2)\\n'
  printf '      \\033[2mTests\\033[22m  \\033[32m9 passed\\033[39m | \\033[33m1 skipped\\033[39m (10)\\n'
  printf '   \\033[2mStart at\\033[22m  00:36:52\\n'
  printf '   \\033[2mDuration\\033[22m  1.61s (tests 55%%)\\n'
  } &
else
  echo "noisy stdout from $2"
fi
exit 0
`);
    const result = spawnSync(process.execPath, [SCRIPT], { env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("All 7 checks passed in ");
    expect(result.stdout).toContain("Test Files  2 passed (2)");
    expect(result.stdout).toContain("Tests  9 passed | 1 skipped (10)");
    expect(result.stdout).toContain("Duration  1.61s (tests 55%)");
    expect(result.stdout).not.toContain("0 passed (2)");
    expect(result.stdout).not.toContain("noisy stdout from");
  });

  it("supports --skip to exclude specific checks while rejecting invalid names", () => {
    const env = installFakePnpm(`exit 0`);
    const skipped = spawnSync(process.execPath, [SCRIPT, "--skip", "test"], {
      env,
      encoding: "utf8",
    });
    expect(skipped.status, skipped.stderr).toBe(0);
    expect(skipped.stdout).toContain("All 6 checks passed in ");
    expect(skipped.stdout).not.toMatch(/^test\s+PASS/m);

    const invalid = spawnSync(process.execPath, [SCRIPT, "--skip", "bogus"], {
      env,
      encoding: "utf8",
    });
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain('Unknown check "bogus"');
  });

  it("formats the ten slowest files from a Vitest JSON report and appends to GITHUB_STEP_SUMMARY", () => {
    const cwd = "/repo";
    const testResults = Array.from({ length: 12 }, (_, idx) => ({
      name: `/repo/tests/file-${String(idx + 1).padStart(2, "0")}.test.ts`,
      startTime: 1000,
      endTime: 1000 + (idx + 1) * 400,
      status: idx === 11 ? "failed" : "passed",
      assertionResults: Array.from({ length: idx + 1 }, () => ({ status: "passed" })),
    }));
    const report = {
      numTotalTests: 78,
      numPassedTests: 75,
      numFailedTests: 1,
      numPendingTests: 2,
      numTodoTests: 0,
      testResults,
    };

    const markdown = formatSlowFilesSummary(report, { cwd, shard: "2/3" });
    expect(markdown).toContain("### Slowest test files (shard 2/3)");
    expect(markdown).toContain("12 files, 78 tests (75 passed, 1 failed, 2 skipped)");
    const fileRows = markdown.split("\n").filter((line) => line.startsWith("| `tests/"));
    expect(fileRows).toHaveLength(10);
    expect(fileRows[0]).toContain("`tests/file-12.test.ts` | 12 | failed | 4.80s |");
    expect(fileRows[9]).toContain("`tests/file-03.test.ts` | 3 | passed | 1.20s |");
    expect(markdown).not.toContain("file-01.test.ts");

    const reportFile = join(tmp, "vitest-report.json");
    const summaryFile = join(tmp, "step-summary.md");
    writeFileSync(reportFile, JSON.stringify(report), "utf8");
    const cli = spawnSync(process.execPath, [SLOW_SUMMARY_SCRIPT, reportFile, "1/3"], {
      env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile },
      encoding: "utf8",
    });
    expect(cli.status, cli.stderr).toBe(0);
    expect(readFileSync(summaryFile, "utf8")).toContain("### Slowest test files (shard 1/3)");

    const missing = spawnSync(
      process.execPath,
      [SLOW_SUMMARY_SCRIPT, join(tmp, "missing.json"), "1/3"],
      { encoding: "utf8" },
    );
    expect(missing.status).toBe(0);
    expect(missing.stderr).toContain("skipping slow-file summary");
  });
});
