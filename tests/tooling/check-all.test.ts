/** Tests for .agents/tools/check-all.mjs using temp directories and fake executables on PATH. */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM tool script without .d.ts
import * as checkAll from "../../.agents/tools/check-all.mjs";

import { FAST_CHECKS } from "../../scripts/check-parallel.ts";

function lockYaml(packages: Record<string, { optional?: boolean }>): string {
  const lines = ["lockfileVersion: '9.0'", "", "packages:"];
  const optional: string[] = [];
  for (const [key, meta] of Object.entries(packages)) {
    const quoted = key.startsWith("@") ? `'${key}'` : key;
    lines.push(`  ${quoted}:`, "    resolution: {integrity: sha512-test}");
    if (meta.optional) optional.push(quoted);
  }
  if (optional.length) {
    lines.push("", "snapshots:");
    for (const quoted of optional) lines.push(`  ${quoted}:`, "    optional: true");
  }
  return `${lines.join("\n")}\n`;
}

function writeScript(path: string, body: string): void {
  writeFileSync(path, body, "utf8");
  chmodSync(path, 0o700);
}

describe("check-all.mjs lockfile & install checks", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "check-all-test-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function makeCheckout(
    options: {
      lock?: Record<string, { optional?: boolean }> | string;
      installed?: Record<string, { optional?: boolean }> | string | false;
      link?: boolean;
    } = {},
  ) {
    const root = mkdtempSync(join(tmp, "checkout-"));
    const lockText =
      typeof options.lock === "string" ? options.lock : lockYaml(options.lock ?? { "a@1.0.0": {} });
    writeFileSync(join(root, "pnpm-lock.yaml"), lockText, "utf8");
    if (options.installed !== false) {
      const home = options.link ? mkdtempSync(join(tmp, "shared-")) : root;
      mkdirSync(join(home, "node_modules", ".pnpm"), { recursive: true });
      const installedText =
        options.installed === undefined
          ? lockText
          : typeof options.installed === "string"
            ? options.installed
            : lockYaml(options.installed);
      writeFileSync(join(home, "node_modules", ".pnpm", "lock.yaml"), installedText, "utf8");
      if (options.link) symlinkSync(join(home, "node_modules"), join(root, "node_modules"));
    }
    return root;
  }

  it("computes lockfile drift while tolerating missing cross-platform optional packages", () => {
    const wanted = checkAll.parsePnpmLock(
      lockYaml({ "a@1.0.0": {}, "@tsrs/darwin-arm64@2.0.0": { optional: true } }),
    );
    expect(checkAll.lockDrift(wanted, checkAll.parsePnpmLock(lockYaml({ "a@1.0.0": {} })))).toEqual(
      [],
    );
    expect(checkAll.lockDrift(wanted, checkAll.parsePnpmLock(lockYaml({ "a@0.9.0": {} })))).toEqual(
      ["a is 0.9.0 but pnpm-lock.yaml has 1.0.0"],
    );
    expect(
      checkAll.lockDrift(
        checkAll.parsePnpmLock(lockYaml({ "a@1.0.0": {}, "b@1.0.0": {} })),
        checkAll.parsePnpmLock(lockYaml({ "a@1.0.0": {} })),
      ),
    ).toEqual(["b@1.0.0 is in pnpm-lock.yaml but not installed"]);
    expect(
      checkAll.lockDrift(
        checkAll.parsePnpmLock(lockYaml({})),
        checkAll.parsePnpmLock(lockYaml({ "a@1.0.0": {} })),
      ),
    ).toEqual(["a@1.0.0 is installed but not in pnpm-lock.yaml"]);
  });

  it("refuses missing, non-pnpm, stale, or unreadable installs and warns on symlinks", () => {
    expect(() => checkAll.checkInstall(makeCheckout({ installed: false }))).toThrow(
      /node_modules is missing.*pnpm install --frozen-lockfile/,
    );

    const noHidden = makeCheckout();
    unlinkSync(join(noHidden, "node_modules", ".pnpm", "lock.yaml"));
    expect(() => checkAll.checkInstall(noHidden)).toThrow("did not install it");

    expect(() => checkAll.checkInstall(makeCheckout({ installed: { "a@0.9.0": {} } }))).toThrow(
      /pnpm-lock\.yaml changed.*a is 0\.9\.0.*pnpm install --frozen-lockfile/,
    );

    const many = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`p${i}@1.0.0`, {}]));
    expect(() => checkAll.checkInstall(makeCheckout({ lock: {}, installed: many }))).toThrow(
      "and 3 more",
    );

    expect(() => checkAll.checkInstall(makeCheckout({ lock: "not a pnpm lockfile" }))).toThrow(
      "Could not read the lockfiles",
    );

    expect(checkAll.checkInstall(makeCheckout())).toEqual([]);

    const linked = makeCheckout({ link: true });
    const warnings = checkAll.checkInstall(linked);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("symlink");
  });
});

function writeVitestReportFromArgs(): string {
  return `for arg in "$@"; do
  case "$arg" in
    --outputFile=*)
      report="\${arg#--outputFile=}"
      mkdir -p "$(dirname "$report")"
      printf '{"numTotalTestSuites":1,"numPassedTestSuites":1,"numFailedTestSuites":0,"numPendingTestSuites":0,"numTotalTests":1,"numPassedTests":1,"numFailedTests":0,"numPendingTests":0,"numTodoTests":0,"startTime":1000,"success":true,"testResults":[{"name":"/repo/tests/a.test.ts","startTime":1100,"endTime":1300,"status":"passed","message":"","assertionResults":[{"title":"ok","status":"passed","duration":200}]}]}\n' > "$report"
      ;;
  esac
done`;
}

function writePlaywrightReportFromEnv(project: string, count: number): string {
  return `if [[ -n "\${PLAYWRIGHT_JSON_OUTPUT_FILE:-}" ]]; then
  mkdir -p "$(dirname "$PLAYWRIGHT_JSON_OUTPUT_FILE")"
  tests_json=""
  for i in $(seq 1 ${count}); do
    [[ -n "$tests_json" ]] && tests_json+=","
    tests_json+='{"title":"spec '"$i"'","ok":true,"tests":[{"projectName":"${project}","status":"expected","results":[{"status":"passed","duration":120,"retry":0,"startTime":"2026-12-30T10:00:00.200Z"}]}]}'
  done
  printf '{"config":{"projects":[{"name":"${project}"}]},"suites":[{"title":"s","file":"e2e/smoke.spec.ts","specs":[%s]}],"errors":[],"stats":{"startTime":"2026-12-30T10:00:00.000Z","duration":500,"expected":${count},"unexpected":0,"flaky":0,"skipped":0}}\n' "$tests_json" > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
fi`;
}

describe("check-all.mjs locks, counts, container checks, and battery", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "check-all-battery-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("releases flock slots immediately on SIGKILL so four waiters run strictly one at a time", async () => {
    const locks = join(tmp, "locks");
    const { held } = await checkAll.acquireFlockSlot(locks, 1, 5);
    await expect(checkAll.acquireFlockSlot(locks, 1, 0)).rejects.toThrow(checkAll.LockTimeout);

    // Simulate an abrupt crash of the lock holder; the kernel releases flock automatically.
    process.kill(held.pid, "SIGKILL");

    let active = 0;
    let maxActive = 0;
    let completed = 0;
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        const lease = await checkAll.acquireFlockSlot(locks, 1, 10);
        try {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 40));
          completed += 1;
        } finally {
          active -= 1;
          await lease.held.release();
        }
      }),
    );
    expect(maxActive).toBe(1);
    expect(completed).toBe(4);
  });

  it("defers to linux-heavy-lock.sh when present, avoids double-queueing when held, and warns when unlocked", async () => {
    const root = join(tmp, "repo-lock-modes");
    const cache = join(tmp, "cache-lock-modes");
    const bin = join(tmp, "bin-lock-modes");
    const fakeHome = join(tmp, "home-lock-modes");
    const callsLog = join(tmp, "lock-calls.log");
    const lockScript = join(fakeHome, ".agents", "tools", "linux-heavy-lock.sh");
    mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(fakeHome, ".agents", "tools"), { recursive: true });

    const lock = lockYaml({ "a@1.0.0": {} });
    writeFileSync(join(root, "pnpm-lock.yaml"), lock, "utf8");
    writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), lock, "utf8");
    writeScript(
      join(bin, "node"),
      `#!/usr/bin/env bash
if [[ "$*" == *"satisfiesEngine"* ]]; then
  echo '{"ok":true,"version":"v24.22.2","range":"^24.22.2"}'
  exit 0
fi
exit 97
`,
    );
    writeScript(
      join(bin, "pnpm"),
      `#!/usr/bin/env bash
echo "pnpm $*" >> ${JSON.stringify(callsLog)}
${writeVitestReportFromArgs()}
echo " Test Files  1 passed (1)"
echo "      Tests  1 passed (1)"
`,
    );
    writeScript(
      lockScript,
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "--check-held" ]]; then
  [[ "\${FAKE_HELD:-0}" == "1" ]] && exit 0 || exit 1
fi
echo "wrapped($LINUX_HEAVY_LOCK_TIMEOUT): $*" >> ${JSON.stringify(callsLog)}
exec "$@"
`,
    );

    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: `${bin}${delimiter}/usr/bin:/bin`,
    };

    // 1. Already held by an ancestor wrapper: run directly without wrapping again.
    const heldRun = await checkAll.runBattery(
      root,
      { only: "test", keepGoing: false, verbose: false, lockTimeout: 42, checkTimeout: 10 },
      cache,
      () => {},
      { ...baseEnv, FAKE_HELD: "1" },
    );
    expect(
      heldRun.results.map((r: { name: string; status: string }) => [r.name, r.status]),
    ).toEqual([["test", "pass"]]);
    expect(readFileSync(callsLog, "utf8").trim().split("\n")).toMatchObject([
      expect.stringMatching(
        /^pnpm run test --reporter=default --reporter=json --outputFile=.+\/test\.json$/,
      ),
    ]);

    // 2. Machine lock exists and is not held: hold it around the heavy step.
    writeFileSync(callsLog, "", "utf8");
    const wrappedRun = await checkAll.runBattery(
      root,
      { only: "test", keepGoing: false, verbose: false, lockTimeout: 42, checkTimeout: 10 },
      cache,
      () => {},
      { ...baseEnv, FAKE_HELD: "0" },
    );
    expect(
      wrappedRun.results.map((r: { name: string; status: string }) => [r.name, r.status]),
    ).toEqual([["test", "pass"]]);
    const wrappedLines = readFileSync(callsLog, "utf8").trim().split("\n");
    expect(wrappedLines[0]).toBe("wrapped(42): sh -c echo ok; exec cat");
    expect(wrappedLines[1]).toMatch(
      /^pnpm run test --reporter=default --reporter=json --outputFile=.+\/test\.json$/,
    );

    // 3. No machine lock and non-Linux (no flock): run unlocked and print one notice line.
    const logs: string[] = [];
    const emptyHome = join(tmp, "no-lock-home");
    mkdirSync(emptyHome, { recursive: true });
    writeFileSync(callsLog, "", "utf8");
    const unlockedRun = await checkAll.runBattery(
      root,
      {
        only: "test",
        keepGoing: false,
        verbose: false,
        lockTimeout: 10,
        checkTimeout: 10,
        platform: "darwin",
      },
      cache,
      (msg: string) => logs.push(msg),
      { ...baseEnv, HOME: emptyHome },
    );
    expect(
      unlockedRun.results.map((r: { name: string; status: string }) => [r.name, r.status]),
    ).toEqual([["test", "pass"]]);
    expect(logs.filter((line) => line.includes("without a lock"))).toHaveLength(1);
    expect(readFileSync(callsLog, "utf8").trim().split("\n")).toMatchObject([
      expect.stringMatching(
        /^pnpm run test --reporter=default --reporter=json --outputFile=.+\/test\.json$/,
      ),
    ]);
  });

  it("pins playwrightImage to a sha256 digest and refuses missing or invalid digests", () => {
    const root = join(tmp, "repo-digest");
    mkdirSync(join(root, "node_modules", "@playwright", "test"), { recursive: true });
    mkdirSync(join(root, ".github"), { recursive: true });
    writeFileSync(
      join(root, "node_modules", "@playwright", "test", "package.json"),
      '{"version":"1.65.0"}',
      "utf8",
    );

    expect(() => checkAll.playwrightImage(root)).toThrow(/Could not read Playwright image digests/);

    writeFileSync(join(root, ".github", "playwright-image-digests.json"), "{}", "utf8");
    expect(() => checkAll.playwrightImage(root)).toThrow(
      /Missing or invalid sha256 digest for @playwright\/test 1\.65\.0/,
    );

    writeFileSync(
      join(root, ".github", "playwright-image-digests.json"),
      '{"1.65.0":"sha256:not-a-digest"}',
      "utf8",
    );
    expect(() => checkAll.playwrightImage(root)).toThrow(/Missing or invalid sha256 digest/);

    const digest = `sha256:${"a".repeat(64)}`;
    writeFileSync(
      join(root, ".github", "playwright-image-digests.json"),
      JSON.stringify({ "1.65.0": digest }),
      "utf8",
    );
    expect(checkAll.playwrightImage(root)).toBe(
      `mcr.microsoft.com/playwright:v1.65.0-noble@${digest}`,
    );
  });

  it("checks container Node version against package.json engines.node before execing the payload", () => {
    const root = join(tmp, "repo-container-node");
    const bin = join(tmp, "bin-container-node");
    mkdirSync(join(root, "scripts"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(root, "scripts", "node-engine.ts"),
      readFileSync(join(process.cwd(), "scripts", "node-engine.ts"), "utf8"),
      "utf8",
    );

    const cmd = checkAll.containerCommand(
      "podman",
      root,
      "mcr.microsoft.com/playwright:v1.65.0-noble@sha256:deadbeef",
      "check-all-webkit-1",
      30,
      ["./node_modules/.bin/playwright", "test", "--project=webkit"],
    );
    expect(cmd).not.toContain("E2E_PORT");
    // The host's Node runs in the container: the image's own can be older than package.json allows.
    expect(cmd).toContain(`${process.execPath}:/usr/local/bin/node:ro`);
    const shIdx = cmd.indexOf("sh");
    expect(shIdx).toBeGreaterThan(-1);
    const shArgs = cmd.slice(shIdx + 1);

    // Matching host node passes the check and execs the payload with its exact arguments.
    // The payload's `node` is the one on PATH, which is not this process when the tests run under Bun.
    const nodeVersion = spawnSync("node", ["-p", "process.version"], {
      encoding: "utf8",
    }).stdout.trim();
    const major = Number(nodeVersion.replace(/^v/, "").split(".")[0]);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ engines: { node: `^${major}.0.0` } }),
      "utf8",
    );
    const okRun = spawnSync(
      "sh",
      [...shArgs.slice(0, 4), process.execPath, "-e", "console.log(process.argv[1])", "ok arg"],
      { cwd: root, encoding: "utf8" },
    );
    expect(okRun.status).toBe(0);
    expect(okRun.stdout.trim()).toBe("ok arg");

    // Out-of-range engine fails before the payload executes.
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ engines: { node: `^${major + 2}.0.0` } }),
      "utf8",
    );
    const badRun = spawnSync(
      "sh",
      [...shArgs.slice(0, 4), process.execPath, "-e", "console.log('should-not-run')"],
      { cwd: root, encoding: "utf8" },
    );
    expect(badRun.status).toBe(1);
    expect(badRun.stdout).toBe("");
    expect(badRun.stderr).toContain(`Container node ${nodeVersion} is outside`);
  });

  it("formats skipped and failed tests from structured counts", () => {
    expect(checkAll.formatCounts("test", { files: 3, tests: 12 })).toBe("3 files, 12 tests");
    expect(checkAll.formatCounts("test", { files: 3, tests: 12, tests_skipped: 2 })).toBe(
      "3 files, 12 tests, 2 skipped",
    );
    expect(
      checkAll.formatCounts("test", { files: 3, tests: 12, tests_failed: 1, tests_skipped: 2 }),
    ).toBe("3 files, 12 tests, 1 failed, 2 skipped");
    expect(
      checkAll.formatCounts("build", checkAll.parseBuildModules("✓ 912 modules transformed.\n")),
    ).toBe("912 modules");
    expect(checkAll.formatCounts("e2e:webkit", { tests: 5, skipped: 1 })).toBe(
      "5 tests, 1 skipped",
    );
  });

  it("runs battery with fake pnpm and falls back to podman for WebKit when host WebKit fails", async () => {
    const root = join(tmp, "repo");
    const cache = join(tmp, "cache");
    const bin = join(tmp, "bin");
    const callsLog = join(tmp, "calls.log");
    mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
    mkdirSync(join(root, "node_modules", "@playwright", "test"), { recursive: true });
    mkdirSync(join(root, ".github"), { recursive: true });
    mkdirSync(join(root, "dist", "client"), { recursive: true });
    mkdirSync(bin, { recursive: true });

    const digest = `sha256:${"b".repeat(64)}`;
    const lock = lockYaml({ "a@1.0.0": {} });
    writeFileSync(join(root, "pnpm-lock.yaml"), lock, "utf8");
    writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), lock, "utf8");
    writeFileSync(
      join(root, "node_modules", "@playwright", "test", "package.json"),
      '{"version":"1.65.0"}',
      "utf8",
    );
    writeFileSync(
      join(root, ".github", "playwright-image-digests.json"),
      JSON.stringify({ "1.65.0": digest }),
      "utf8",
    );
    writeFileSync(join(root, "dist", "client", "index.html"), "<html>", "utf8");

    writeScript(
      join(bin, "node"),
      `#!/usr/bin/env bash
if [[ "$*" == *"satisfiesEngine"* ]]; then
  echo '{"ok":true,"version":"v24.22.2","range":"^24.22.2"}'
  exit 0
fi
if [[ "$*" == *"webkit.launch"* ]]; then
  echo '{"ok":false,"message":"Host system is missing dependencies to run browsers."}'
  exit 0
fi
exit 97
`,
    );
    writeScript(
      join(bin, "pnpm"),
      `#!/usr/bin/env bash
echo "pnpm $*" >> ${JSON.stringify(callsLog)}
${writePlaywrightReportFromEnv("chromium", 3)}
echo "  3 passed (2s)"
`,
    );
    writeScript(
      join(bin, "podman"),
      `#!/usr/bin/env bash
echo "podman $*" >> ${JSON.stringify(callsLog)}
if [[ "$1" == "run" ]]; then
  for arg in "$@"; do
    case "$arg" in
      PLAYWRIGHT_JSON_OUTPUT_FILE=*)
        export "$arg"
        ;;
    esac
  done
  ${writePlaywrightReportFromEnv("webkit", 2)}
  echo "  2 passed (2s)"
fi
`,
    );

    const env = { ...process.env, HOME: tmp, PATH: `${bin}${delimiter}/usr/bin:/bin` };
    const { results, summary } = await checkAll.runBattery(
      root,
      { only: "e2e", keepGoing: false, verbose: false, lockTimeout: 10, checkTimeout: 30 },
      cache,
      () => {},
      env,
    );
    expect(results.map((r: { name: string; status: string }) => [r.name, r.status])).toEqual([
      ["e2e:chromium", "pass"],
      ["e2e:webkit (podman)", "pass"],
    ]);
    expect(results[0]?.counts.tests).toBe(3);
    expect(results[0]?.report?.completeness).toBe("complete");
    expect(results[1]?.counts.tests).toBe(2);
    expect(results[1]?.report?.completeness).toBe("complete");
    expect(results[1]?.report?.webkitContainer).toBe(true);
    // Container step never records host podman client RSS as WebKit memory.
    expect(results[1]?.metrics?.memory.peakRssBytes).toBeNull();
    expect(summary.schemaVersion).toBe(checkAll.CHECK_REPORT_SCHEMA_VERSION);
    expect(summary.environment.webkitContainerUsed).toBe(true);
    expect(summary.totals.testsTotal).toBe(5);
    const logged = readFileSync(callsLog, "utf8");
    expect(logged).toContain("pnpm run test:e2e --project=chromium");
    expect(logged).toContain("./node_modules/.bin/playwright test --project=webkit");
    // podman's default 2048-task cap starves WebKit's threads and crashes pages mid-suite.
    expect(logged).toMatch(/^podman run .*--pids-limit=16384 /m);
    expect(logged).toContain("-e PLAYWRIGHT_JSON_OUTPUT_FILE=");
    expect(logged).toContain(`-v ${cache}/logs/`);
    expect(logged).toContain(`mcr.microsoft.com/playwright:v1.65.0-noble@${digest}`);
    expect(logged).not.toContain("E2E_PORT");
    expect(logged).toContain("podman rm --force --ignore --time 5 check-all-webkit-");
  });

  it("includes format, docs, and bun in CHECKS, covers FAST_CHECKS, and uses build:client only when typecheck is also selected", async () => {
    expect(checkAll.CHECKS).toEqual([
      "typecheck",
      "lint",
      "format",
      "knip",
      "docs",
      "build",
      "bun",
      "test",
      "e2e",
    ]);
    for (const script of FAST_CHECKS) {
      const checkName = checkAll.FAST_CHECK_NAMES[script];
      expect(checkName, `FAST_CHECKS script ${script} must map to a check-all check`).toBeTruthy();
      expect(checkAll.CHECKS).toContain(checkName);
    }
    expect(checkAll.selectChecks({ only: "format,docs,build" })).toEqual([
      "format",
      "docs",
      "build",
    ]);
    expect(checkAll.selectChecks({ skip: "e2e,test,bun" })).toEqual([
      "typecheck",
      "lint",
      "format",
      "knip",
      "docs",
      "build",
    ]);

    const root = join(tmp, "repo-build");
    const cache = join(tmp, "cache-build");
    const bin = join(tmp, "bin-build");
    const callsLog = join(tmp, "calls-build.log");
    mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
    mkdirSync(bin, { recursive: true });

    const lock = lockYaml({ "a@1.0.0": {} });
    writeFileSync(join(root, "pnpm-lock.yaml"), lock, "utf8");
    writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), lock, "utf8");

    writeScript(
      join(bin, "node"),
      `#!/usr/bin/env bash
if [[ "$*" == *"satisfiesEngine"* ]]; then
  echo '{"ok":true,"version":"v24.22.2","range":"^24.22.2"}'
  exit 0
fi
exit 97
`,
    );
    writeScript(
      join(bin, "pnpm"),
      `#!/usr/bin/env bash
echo "pnpm $*" >> ${JSON.stringify(callsLog)}
if [[ "$*" == *"build"* ]]; then echo "✓ 921 modules transformed."; fi
`,
    );

    const env = { ...process.env, HOME: tmp, PATH: `${bin}${delimiter}/usr/bin:/bin` };
    const combined = await checkAll.runBattery(
      root,
      {
        only: "typecheck,format,docs,build",
        keepGoing: false,
        verbose: false,
        lockTimeout: 10,
        checkTimeout: 30,
      },
      cache,
      () => {},
      env,
    );
    expect(
      combined.results.map(
        (r: { name: string; status: string; counts: Record<string, number> }) => [
          r.name,
          r.status,
          r.counts,
        ],
      ),
    ).toEqual([
      ["typecheck", "pass", {}],
      ["format", "pass", {}],
      ["docs", "pass", {}],
      ["build", "pass", { modules: 921 }],
    ]);

    const standalone = await checkAll.runBattery(
      root,
      {
        only: "build",
        keepGoing: false,
        verbose: false,
        lockTimeout: 10,
        checkTimeout: 30,
      },
      cache,
      () => {},
      env,
    );
    expect(
      standalone.results.map((r: { name: string; status: string }) => [r.name, r.status]),
    ).toEqual([["build", "pass"]]);

    const logged = readFileSync(callsLog, "utf8").trim().split("\n");
    expect(logged.slice(0, 4).sort()).toEqual([
      "pnpm run build:client",
      "pnpm run check:docs",
      "pnpm run format:check",
      "pnpm run typecheck",
    ]);
    expect(logged[4]).toBe("pnpm run build");
  });

  it("runs fast checks in parallel before heavy slots", async () => {
    const root = join(tmp, "repo-parallel");
    const cache = join(tmp, "cache-parallel");
    const bin = join(tmp, "bin-parallel");
    const barrierDir = join(tmp, "barrier");
    mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(barrierDir, { recursive: true });

    const lock = lockYaml({ "a@1.0.0": {} });
    writeFileSync(join(root, "pnpm-lock.yaml"), lock, "utf8");
    writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), lock, "utf8");

    writeScript(
      join(bin, "node"),
      `#!/usr/bin/env bash
if [[ "$*" == *"satisfiesEngine"* ]]; then
  echo '{"ok":true,"version":"v24.22.2","range":"^24.22.2"}'
  exit 0
fi
exit 97
`,
    );
    // Synchronization barrier: typecheck and lint each wait for the other's marker file.
    // Sequential execution would time out; parallel execution completes immediately.
    writeScript(
      join(bin, "pnpm"),
      `#!/usr/bin/env bash
set -euo pipefail
BARRIER=${JSON.stringify(barrierDir)}
if [[ "\${2:-}" == "typecheck" ]]; then
  touch "$BARRIER/typecheck"
  for _ in $(seq 1 50); do
    [[ -f "$BARRIER/lint" ]] && exit 0
    sleep 0.05
  done
  echo "lint did not start concurrently with typecheck" >&2
  exit 1
fi
if [[ "\${2:-}" == "lint" ]]; then
  touch "$BARRIER/lint"
  for _ in $(seq 1 50); do
    [[ -f "$BARRIER/typecheck" ]] && exit 0
    sleep 0.05
  done
  echo "typecheck did not start concurrently with lint" >&2
  exit 1
fi
echo " Test Files  1 passed (1)"
echo "      Tests  1 passed (1)"
`,
    );

    const env = { ...process.env, HOME: tmp, PATH: `${bin}${delimiter}/usr/bin:/bin` };
    const { results } = await checkAll.runBattery(
      root,
      {
        only: "typecheck,lint,test",
        keepGoing: false,
        verbose: false,
        lockTimeout: 10,
        checkTimeout: 10,
      },
      cache,
      () => {},
      env,
    );
    expect(results.map((r: { name: string; status: string }) => [r.name, r.status])).toEqual([
      ["typecheck", "pass"],
      ["lint", "pass"],
      ["test", "pass"],
    ]);
  });

  it("handles bun fallback on PATH for test, runs bun:check between build and smoke, and refuses --only bun when missing", async () => {
    const root = join(tmp, "repo-bun");
    const cache = join(tmp, "cache-bun");
    const bin = join(tmp, "bin-bun");
    const fakeHome = join(tmp, "home-with-bun");
    const emptyHome = join(tmp, "home-without-bun");
    const callsLog = join(tmp, "calls-bun.log");
    mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(fakeHome, ".bun", "bin"), { recursive: true });
    mkdirSync(emptyHome, { recursive: true });

    const lock = lockYaml({ "a@1.0.0": {} });
    writeFileSync(join(root, "pnpm-lock.yaml"), lock, "utf8");
    writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), lock, "utf8");
    writeFileSync(join(root, ".bun-version"), "1.4.5\n", "utf8");

    writeScript(
      join(bin, "node"),
      `#!/usr/bin/env bash
if [[ "$*" == *"satisfiesEngine"* ]]; then
  echo '{"ok":true,"version":"v24.22.2","range":"^24.22.2"}'
  exit 0
fi
if [[ "\${1:-}" == "scripts/bun-service-check.mjs" ]]; then
  echo "node $*" >> ${JSON.stringify(callsLog)}
  exit 0
fi
exit 97
`,
    );
    writeScript(
      join(bin, "pnpm"),
      `#!/usr/bin/env bash
echo "pnpm $* | bun=\${WILDBOTS_BUN:-none}" >> ${JSON.stringify(callsLog)}
${writeVitestReportFromArgs()}
if [[ "$*" == *"build:client"* || "$*" == "run build" ]]; then echo "✓ 10 modules transformed."; fi
if [[ "$*" == "run test"* ]]; then echo " Test Files  1 passed (1)"; echo "      Tests  1 passed (1)"; fi
`,
    );
    const bunBin = join(fakeHome, ".bun", "bin", "bun");
    writeScript(bunBin, "#!/usr/bin/env bash\necho 1.4.5\n");
    writeScript(join(bin, "bun"), "#!/usr/bin/env bash\necho 1.5.0\n");
    // Only what is set up here can supply a Bun.
    const bunEnv = (home: string) => ({
      ...process.env,
      HOME: home,
      XDG_CACHE_HOME: join(home, ".cache"),
      WILDBOTS_BUN: "",
      WILDBOTS_BUN_CACHE: "",
      WILDBOTS_BUN_DOWNLOAD: "0",
      PATH: `${bin}${delimiter}/usr/bin:/bin`,
    });

    // 1. Only another version on PATH + explicit --only bun -> Refusal (exit 2).
    const envMissing = bunEnv(emptyHome);
    await expect(
      checkAll.runBattery(
        root,
        { only: "bun", keepGoing: false, verbose: false, lockTimeout: 10, checkTimeout: 30 },
        cache,
        () => {},
        envMissing,
      ),
    ).rejects.toThrow(
      /--only requested bun, but Bun 1\.4\.5 .* is not installed. PATH has Bun 1\.5\.0/,
    );

    // 2. No pinned Bun + non-explicit battery -> skipped + explicit warning.
    const skippedRun = await checkAll.runBattery(
      root,
      {
        skip: "typecheck,lint,format,knip,docs,build,test,e2e",
        keepGoing: false,
        verbose: false,
        lockTimeout: 10,
        checkTimeout: 30,
      },
      cache,
      () => {},
      envMissing,
    );
    expect(
      skippedRun.results.map((r: { name: string; status: string }) => [r.name, r.status]),
    ).toEqual([["bun", "skipped"]]);
    expect(skippedRun.warnings).toEqual([expect.stringContaining("skipped bun validation")]);
    expect(skippedRun.warnings[0]).toContain("bun-service-check.mjs");
    expect(skippedRun.warnings[0]).toContain("1.4.5");
    const skippedSummary = checkAll.renderSummary(skippedRun.results, skippedRun.warnings);
    expect(skippedSummary).toContain("SKIPPED");
    expect(skippedSummary).toContain("0 run checks passed, 1 skipped");
    expect(skippedSummary).toContain("warning: skipped bun validation");

    // 3. Pinned Bun in ~/.bun/bin behind another version on PATH -> every step uses the pinned one.
    const envFallback = bunEnv(fakeHome);
    expect(await checkAll.resolveBun(root, envFallback)).toEqual({ bin: bunBin });
    const bunOnlyRun = await checkAll.runBattery(
      root,
      { only: "bun", keepGoing: false, verbose: false, lockTimeout: 10, checkTimeout: 30 },
      cache,
      () => {},
      envFallback,
    );
    expect(
      bunOnlyRun.results.map((r: { name: string; status: string }) => [r.name, r.status]),
    ).toEqual([
      ["bun:build", "pass"],
      ["bun:check", "pass"],
      ["bun:smoke", "pass"],
    ]);
    expect(bunOnlyRun.warnings).toEqual([]);
    expect(readFileSync(callsLog, "utf8").trim().split("\n")).toEqual([
      `pnpm run build:server:bun | bun=${bunBin}`,
      `node scripts/bun-service-check.mjs --server-only ${bunBin}`,
      `pnpm run smoke:bun | bun=${bunBin}`,
    ]);

    // 4. build,bun,test -> no --server-only; only the Bun steps are told which binary to use.
    writeFileSync(callsLog, "", "utf8");
    const withBuildAndTest = await checkAll.runBattery(
      root,
      {
        only: "build,bun,test",
        keepGoing: false,
        verbose: false,
        lockTimeout: 10,
        checkTimeout: 30,
      },
      cache,
      () => {},
      envFallback,
    );
    expect(
      withBuildAndTest.results.map((r: { name: string; status: string }) => [r.name, r.status]),
    ).toEqual([
      ["build", "pass"],
      ["bun:build", "pass"],
      ["bun:check", "pass"],
      ["bun:smoke", "pass"],
      ["test", "pass"],
    ]);
    const combinedLines = readFileSync(callsLog, "utf8").trim().split("\n");
    expect(combinedLines.slice(0, 4)).toEqual([
      "pnpm run build | bun=none",
      `pnpm run build:server:bun | bun=${bunBin}`,
      `node scripts/bun-service-check.mjs ${bunBin}`,
      `pnpm run smoke:bun | bun=${bunBin}`,
    ]);
    expect(combinedLines[4]).toMatch(
      /^pnpm run test --reporter=default --reporter=json --outputFile=.+\/test\.json \| bun=none$/,
    );
  });

  it("defers the WebKit probe until e2e holds its slot so a failed build never probes", async () => {
    const root = join(tmp, "repo-defer-probe");
    const cache = join(tmp, "cache-defer-probe");
    const bin = join(tmp, "bin-defer-probe");
    const orderLog = join(tmp, "order.log");
    mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
    mkdirSync(bin, { recursive: true });

    const lock = lockYaml({ "a@1.0.0": {} });
    writeFileSync(join(root, "pnpm-lock.yaml"), lock, "utf8");
    writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), lock, "utf8");

    writeScript(
      join(bin, "node"),
      `#!/usr/bin/env bash
if [[ "$*" == *"satisfiesEngine"* ]]; then
  echo '{"ok":true,"version":"v24.22.2","range":"^24.22.2"}'
  exit 0
fi
if [[ "$*" == *"webkit.launch"* ]]; then
  echo "webkit-probe" >> ${JSON.stringify(orderLog)}
  echo '{"ok":true}'
  exit 0
fi
exit 97
`,
    );
    writeScript(
      join(bin, "pnpm"),
      `#!/usr/bin/env bash
echo "pnpm $*" >> ${JSON.stringify(orderLog)}
if [[ "$*" == "run build" ]]; then exit 1; fi
echo "  1 passed (1s)"
`,
    );
    const env = { ...process.env, HOME: tmp, PATH: `${bin}${delimiter}/usr/bin:/bin` };
    const { results } = await checkAll.runBattery(
      root,
      { only: "build,e2e", keepGoing: false, verbose: false, lockTimeout: 10, checkTimeout: 10 },
      cache,
      () => {},
      env,
    );
    expect(results.map((r: { name: string; status: string }) => [r.name, r.status])).toEqual([
      ["build", "fail"],
    ]);
    expect(readFileSync(orderLog, "utf8").trim().split("\n")).toEqual(["pnpm run build"]);
  });

  it("does not scrape stdout for test counts when JSON report is missing", async () => {
    const root = join(tmp, "repo-no-json");
    const cache = join(tmp, "cache-no-json");
    const bin = join(tmp, "bin-no-json");
    mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
    mkdirSync(bin, { recursive: true });

    const lock = lockYaml({ "a@1.0.0": {} });
    writeFileSync(join(root, "pnpm-lock.yaml"), lock, "utf8");
    writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), lock, "utf8");

    writeScript(
      join(bin, "node"),
      `#!/usr/bin/env bash
if [[ "$*" == *"satisfiesEngine"* ]]; then
  echo '{"ok":true,"version":"v24.22.2","range":"^24.22.2"}'
  exit 0
fi
exit 97
`,
    );
    writeScript(
      join(bin, "pnpm"),
      `#!/usr/bin/env bash
echo " Test Files  99 passed (99)"
echo "      Tests  999 passed (999)"
exit 0
`,
    );

    const env = { ...process.env, HOME: tmp, PATH: `${bin}${delimiter}/usr/bin:/bin` };
    const { results, warnings, summary } = await checkAll.runBattery(
      root,
      { only: "test", keepGoing: false, verbose: false, lockTimeout: 10, checkTimeout: 10 },
      cache,
      () => {},
      env,
    );
    expect(results[0]?.counts).toEqual({});
    expect(results[0]?.report?.completeness).toBe("missing");
    expect(warnings.some((w: string) => w.includes("missing"))).toBe(true);
    expect(summary.totals.incompleteReports).toEqual(["test (missing)"]);
    expect(checkAll.renderSummary(results, warnings)).toContain("(missing report)");
  });

  it("reports wall time and queue time separately in the summary", () => {
    const summary = checkAll.renderSummary(
      [
        {
          name: "typecheck",
          check: "typecheck",
          status: "pass",
          queued: 0,
          seconds: 10,
          counts: {},
        },
        { name: "lint", check: "lint", status: "pass", queued: 0, seconds: 10, counts: {} },
        { name: "test", check: "test", status: "pass", queued: 35, seconds: 2, counts: {} },
      ],
      [],
      { wallSeconds: 47 },
    );
    expect(summary).toContain("47.0s wall, 35.0s queued for heavy slots");
    expect(summary).not.toContain("of it queued");
  });
});
