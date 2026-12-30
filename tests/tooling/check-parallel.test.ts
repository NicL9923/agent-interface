import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runParallelChecks } from "../../scripts/check-parallel.ts";
import { formatSlowFilesSummary } from "../../scripts/vitest-slow-summary.ts";

const SCRIPT = fileURLToPath(new URL("../../scripts/check-parallel.ts", import.meta.url));
const SLOW_SUMMARY_SCRIPT = fileURLToPath(
  new URL("../../scripts/vitest-slow-summary.ts", import.meta.url),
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
    expect(result.stderr).toContain("Vitest JSON report is missing");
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

  it("prints Vitest structured JSON summary lines when the test check passes and ignores stdout scraping", () => {
    const env = installFakePnpm(`
if [[ "$2" == "test" ]]; then
  # Fake human stdout should not be scraped for totals.
  echo " Test Files  99 passed (99)"
  echo "      Tests  999 passed (999)"
  for arg in "$@"; do
    case "$arg" in
      --outputFile=*)
        report="\${arg#--outputFile=}"
        mkdir -p "$(dirname "$report")"
        printf '{"numTotalTestSuites":2,"numPassedTestSuites":2,"numFailedTestSuites":0,"numPendingTestSuites":0,"numTotalTests":10,"numPassedTests":9,"numFailedTests":0,"numPendingTests":1,"numTodoTests":0,"startTime":1000,"success":true,"testResults":[{"name":"tests/a.test.ts","startTime":1150,"endTime":2610,"status":"passed","assertionResults":[{"status":"passed"}]}]}\n' > "$report"
        ;;
    esac
  done
else
  echo "noisy stdout from $2"
fi
exit 0
`);
    const summaryJson = join(tmp, "parallel-summary.json");
    const result = spawnSync(
      process.execPath,
      [SCRIPT, "--summary-json", summaryJson, "--baseline", join(tmp, "missing.json")],
      {
        env,
        encoding: "utf8",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("All 7 checks passed in ");
    expect(result.stdout).toContain("Test Files  1 total (1 passed, 0 failed, 0 skipped)");
    expect(result.stdout).toContain("Tests  10 total (9 passed, 0 failed, 1 skipped)");
    expect(result.stderr).toContain("skipping comparison");
    expect(result.stdout).toContain("startup 150ms");
    expect(result.stdout).not.toContain("999 passed");
    expect(result.stdout).not.toContain("noisy stdout from");

    const written = JSON.parse(readFileSync(summaryJson, "utf8")) as {
      schemaVersion: number;
      totals: { testsTotal: number; testsPassed: number; testsSkipped: number };
    };
    expect(written.schemaVersion).toBe(1);
    expect(written.totals.testsTotal).toBe(10);
    expect(written.totals.testsPassed).toBe(9);
    expect(written.totals.testsSkipped).toBe(1);
  });

  it("reports missing Vitest JSON report explicitly without scraping stdout", () => {
    const env = installFakePnpm(`
if [[ "$2" == "test" ]]; then
  echo " Test Files  5 passed (5)"
  echo "      Tests  50 passed (50)"
fi
exit 0
`);
    const result = spawnSync(process.execPath, [SCRIPT], { env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Vitest JSON report missing:");
    expect(result.stdout).not.toContain("50 passed");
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
    const summaryJsonFile = join(tmp, "slow-summary.json");
    writeFileSync(reportFile, JSON.stringify(report), "utf8");
    const cli = spawnSync(
      process.execPath,
      [SLOW_SUMMARY_SCRIPT, reportFile, "1/3", "--summary-json", summaryJsonFile],
      {
        env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile },
        encoding: "utf8",
      },
    );
    expect(cli.status, cli.stderr).toBe(0);
    expect(readFileSync(summaryFile, "utf8")).toContain("### Slowest test files (shard 1/3)");
    const writtenJson = JSON.parse(readFileSync(summaryJsonFile, "utf8")) as {
      schemaVersion: number;
      selection: { shard: string };
      totals: { testsTotal: number };
    };
    expect(writtenJson.schemaVersion).toBe(1);
    expect(writtenJson.selection.shard).toBe("1/3");
    expect(writtenJson.totals.testsTotal).toBe(78);

    const missingJsonFile = join(tmp, "missing-summary.json");
    const missing = spawnSync(
      process.execPath,
      [SLOW_SUMMARY_SCRIPT, join(tmp, "missing.json"), "1/3", "--summary-json", missingJsonFile],
      { encoding: "utf8" },
    );
    expect(missing.status).toBe(0);
    expect(missing.stderr).toContain("skipping slow-file summary");
    const missingJson = JSON.parse(readFileSync(missingJsonFile, "utf8")) as {
      checks: Array<{ report: { completeness: string } }>;
    };
    expect(missingJson.checks[0]?.report.completeness).toBe("missing");
  });
});
