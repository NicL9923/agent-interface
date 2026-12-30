/** Tests for .agents/tools/ios-validation-state.mjs and .agents/tools/validate-ios.sh. */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TOOLS = join(ROOT, ".agents", "tools");

function makeExecutable(path: string, content: string): void {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

function createFixture() {
  const tmp = mkdtempSync(join(tmpdir(), "ios-val-state-"));
  const repo = join(tmp, "repo");
  const bin = join(tmp, "bin");
  mkdirSync(join(repo, ".agents", "tools"), { recursive: true });
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "ios", "AgentInterface"), { recursive: true });
  mkdirSync(bin, { recursive: true });

  for (const file of [
    "ios-validation-state.mjs",
    "patch-xctestrun.mjs",
    "source-state.mjs",
    "validate-ios.sh",
  ]) {
    copyFileSync(join(TOOLS, file), join(repo, ".agents", "tools", file));
  }
  copyFileSync(
    join(TOOLS, "..", "..", "scripts", "ci-changes.ts"),
    join(repo, "scripts", "ci-changes.ts"),
  );
  writeFileSync(join(repo, "ios", "AgentInterface", "App.swift"), "struct App {}\n", "utf8");

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.test",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.test",
  };
  execFileSync("git", ["init", "-q"], { cwd: repo, env: gitEnv });
  execFileSync("git", ["add", "."], { cwd: repo, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, env: gitEnv });

  makeExecutable(
    join(bin, "xcrun"),
    `#!/usr/bin/env bash
case "$1 $2 $3" in
  "simctl list devices")
    echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-26-0":[{"udid":"SIM-1","name":"iPhone 18","state":"Shutdown","deviceTypeIdentifier":"iPhone"}]}}'
    ;;
  "simctl list runtimes")
    echo '{"runtimes":[{"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-26-0","version":"26.0","buildversion":"26A1"}]}'
    ;;
  "--sdk iphonesimulator --show-sdk-build-version")
    echo "26A1"
    ;;
  "xcresulttool get test-results")
    echo '{"result":"Passed","passedTests":42,"failedTests":0,"skippedTests":1,"expectedFailures":0,"testFailures":[]}'
    ;;
  *) exit 1 ;;
esac
`,
  );
  makeExecutable(join(bin, "xcodebuild"), "#!/usr/bin/env bash\necho 'Xcode 27.0'\n");
  makeExecutable(
    join(bin, "xcode-select"),
    "#!/usr/bin/env bash\necho '/Applications/Xcode.app'\n",
  );
  makeExecutable(join(bin, "sw_vers"), "#!/usr/bin/env bash\necho '26A1'\n");

  const sanitizedEnv: NodeJS.ProcessEnv = { ...gitEnv };
  for (const key of Object.keys(sanitizedEnv)) {
    if (
      ["AGENT_INTERFACE_", "TEST_RUNNER_", "SIMCTL_CHILD_", "SWIFT_", "XCODE_", "DYLD_"].some(
        (prefix) => key.startsWith(prefix),
      ) ||
      [
        "MAC_HEAVY_LOCK_OWNER",
        "IOS_VALIDATION_FRESH",
        "DEVELOPER_DIR",
        "SDKROOT",
        "CFLAGS",
        "CXXFLAGS",
        "LDFLAGS",
      ].includes(key)
    ) {
      delete sanitizedEnv[key];
    }
  }
  const baseEnv: NodeJS.ProcessEnv = {
    ...sanitizedEnv,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
  };

  function runState(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    return spawnSync(
      process.execPath,
      [join(repo, ".agents/tools/ios-validation-state.mjs"), ...args],
      {
        cwd: repo,
        env: { ...baseEnv, ...extraEnv },
        encoding: "utf8",
      },
    );
  }

  return {
    tmp,
    repo,
    bin,
    baseEnv,
    runState,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

function runCommandAsync(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    },
  );
}

describe("ios-validation-state.mjs", () => {
  it.concurrent("fingerprints iOS inputs and ignores Markdown changes", () => {
    const f = createFixture();
    try {
      const src1 = f.runState(["source"]);
      expect(src1.status, src1.stderr).toBe(0);
      const sourceHash = src1.stdout.trim();
      expect(sourceHash).toMatch(/^[0-9a-f]{64}$/);

      writeFileSync(join(f.repo, "ios", "README.md"), "# docs\n", "utf8");
      expect(f.runState(["source"]).stdout.trim()).toBe(sourceHash);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("checks full-run cache eligibility for operations, progress env, and file selections", () => {
    const f = createFixture();
    try {
      expect(f.runState(["eligible", "test"]).status).toBe(0);
      expect(f.runState(["eligible", "build"]).status).toBe(1);
      expect(f.runState(["eligible", "test"], { AGENT_INTERFACE_UI_PROGRESS: "1" }).status).toBe(1);
      expect(f.runState(["eligible", "test", "-only-testing:@file"]).status).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("records partial and full receipts and invalidates full-run evidence on Swift edits", () => {
    const f = createFixture();
    try {
      const src1 = f.runState(["source"]);
      expect(src1.status, src1.stderr).toBe(0);
      const sourceHash = src1.stdout.trim();

      const keyRes = f.runState(["key", "test", "SIM-1"]);
      expect(keyRes.status, keyRes.stderr).toBe(0);
      const key = keyRes.stdout.trim();
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      expect(f.runState(["lookup", key]).status).toBe(1);
      expect(f.runState(["full-run"]).status).toBe(1);

      const resultDir = join(f.repo, ".private", "r.xcresult");
      const summaryFile = join(f.repo, ".private", "r.txt");
      mkdirSync(resultDir, { recursive: true });
      writeFileSync(summaryFile, "summary\n", "utf8");

      const recPartial = f.runState([
        "record",
        key,
        sourceHash,
        resultDir,
        summaryFile,
        "-scheme",
        "AgentInterface",
        "build-for-testing",
        "--test-invocation--",
        "test-without-building",
        "-only-testing:AgentInterfaceTests/One",
      ]);
      expect(recPartial.status, recPartial.stderr).toBe(0);
      expect(f.runState(["lookup", key]).status).toBe(0);
      const partialFull = f.runState(["full-run"]);
      expect(partialFull.status).toBe(1);
      expect(partialFull.stderr).toContain("Only a partial run");

      const recFull = f.runState([
        "record",
        key,
        sourceHash,
        resultDir,
        summaryFile,
        "-scheme",
        "AgentInterface",
        "build-for-testing",
        "--test-invocation--",
        "test-without-building",
      ]);
      expect(recFull.status, recFull.stderr).toBe(0);
      const full = f.runState(["full-run"]);
      expect(full.status, full.stderr).toBe(0);
      expect(JSON.parse(full.stdout)).toMatchObject({
        source: sourceHash,
        key,
        tests: { passed: 42, failed: 0, skipped: 1, expectedFailures: 0 },
      });

      writeFileSync(
        join(f.repo, "ios", "AgentInterface", "App.swift"),
        "struct App { let x = 1 }\n",
      );
      expect(f.runState(["full-run"]).status).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("invalidates receipts when external iOS inputs change or disappear, while ignoring unrelated web files", () => {
    const f = createFixture();
    try {
      const helpPath = join(f.repo, "src", "shared", "computer-help.json");
      mkdirSync(join(f.repo, "src", "shared"), { recursive: true });
      writeFileSync(helpPath, '{"title":"Help"}\n', "utf8");
      const before = f.runState(["source"]).stdout.trim();

      // Unrelated web edit keeps the fingerprint intact.
      writeFileSync(join(f.repo, "src", "unrelated.ts"), "export const ok = true;\n", "utf8");
      expect(f.runState(["source"]).stdout.trim()).toBe(before);

      // Editing the shared external JSON invalidates it.
      writeFileSync(helpPath, '{"title":"Updated"}\n', "utf8");
      const edited = f.runState(["source"]).stdout.trim();
      expect(edited).not.toBe(before);

      // Deleting it changes the fingerprint again.
      rmSync(helpPath);
      expect(f.runState(["source"]).stdout.trim()).not.toBe(edited);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("filters receipts by source before calling xcresulttool and reads counts once on record", () => {
    const f = createFixture();
    try {
      const xcLog = join(f.tmp, "xcresult.log");
      makeExecutable(
        join(f.bin, "xcrun"),
        `#!/usr/bin/env bash
case "$1 $2 $3" in
  "simctl list devices")
    echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-26-0":[{"udid":"SIM-1","deviceTypeIdentifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-16"}]}}'
    ;;
  "simctl list runtimes")
    echo '{"runtimes":[{"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-26-0","version":"26.0","buildversion":"23A1"}]}'
    ;;
  "xcresulttool get test-results")
    path=""
    while [ $# -gt 0 ]; do
      if [ "$1" = "--path" ]; then path="$2"; shift 2; else shift; fi
    done
    echo "$path" >> ${JSON.stringify(xcLog)}
    if [ -f "$path/corrupt" ]; then
      echo '{"result":"Failed","failedTests":1,"passedTests":0,"skippedTests":0,"expectedFailures":0}'
    else
      echo '{"result":"Passed","failedTests":0,"passedTests":42,"skippedTests":1,"expectedFailures":0}'
    fi
    ;;
  "--sdk iphonesimulator --show-sdk-build-version")
    echo "23A1"
    ;;
  *)
    exit 1
    ;;
esac
`,
      );
      const source = f.runState(["source"]).stdout.trim();
      const cacheDir = join(f.repo, ".private", "ios-validation-cache");
      mkdirSync(cacheDir, { recursive: true });
      const goodResult = join(f.repo, ".private", "good.xcresult");
      const corruptResult = join(f.repo, ".private", "corrupt.xcresult");
      const staleResult = join(f.repo, ".private", "stale.xcresult");
      const summary = join(f.repo, ".private", "summary.txt");
      for (const dir of [goodResult, corruptResult, staleResult])
        mkdirSync(dir, { recursive: true });
      writeFileSync(join(corruptResult, "corrupt"), "1");
      writeFileSync(summary, "ok\n");

      const args = [
        "-scheme",
        "AgentInterface",
        "build-for-testing",
        "--test-invocation--",
        "test-without-building",
      ];
      // Recording reads xcresulttool exactly once.
      const goodKey = "a".repeat(64);
      expect(f.runState(["record", goodKey, source, goodResult, summary, ...args]).status).toBe(0);
      expect(readFileSync(xcLog, "utf8").trim().split("\n")).toHaveLength(1);

      // Write stale-source receipt and corrupt newer matching receipt.
      const staleKey = "b".repeat(64);
      writeFileSync(
        join(cacheDir, `${staleKey}.json`),
        JSON.stringify({
          schema: 2,
          key: staleKey,
          exit: 0,
          result: staleResult,
          summary,
          source: "0".repeat(64),
          full: true,
          tests: { passed: 42, failed: 0, skipped: 1, expectedFailures: 0 },
          arguments: args,
        }),
      );
      const corruptKey = "c".repeat(64);
      const corruptReceiptPath = join(cacheDir, `${corruptKey}.json`);
      writeFileSync(
        corruptReceiptPath,
        JSON.stringify({
          schema: 2,
          key: corruptKey,
          exit: 0,
          result: corruptResult,
          summary,
          source,
          full: true,
          tests: { passed: 42, failed: 0, skipped: 1, expectedFailures: 0 },
          arguments: args,
        }),
      );
      const future = Date.now() / 1000 + 60;
      const past = Date.now() / 1000 - 60;
      execFileSync("node", [
        "-e",
        `const fs = require("node:fs"); fs.utimesSync(${JSON.stringify(corruptReceiptPath)}, ${future}, ${future}); fs.utimesSync(${JSON.stringify(join(cacheDir, `${goodKey}.json`))}, ${past}, ${past});`,
      ]);

      writeFileSync(xcLog, "");
      const full = f.runState(["full-run"]);
      expect(full.status, full.stderr).toBe(0);
      expect(JSON.parse(full.stdout).key).toBe(goodKey);
      const probed = readFileSync(xcLog, "utf8").trim().split("\n");
      expect(probed).toEqual([corruptResult, goodResult]);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("caps default full-suite workers at 2 on <=24 GiB hosts and keeps 4 on larger hosts", async () => {
    const f = createFixture();
    try {
      const homeDir = join(f.tmp, "home");
      mkdirSync(join(homeDir, ".agents", "tools"), { recursive: true });
      makeExecutable(
        join(homeDir, ".agents", "tools", "mac-heavy-lock.sh"),
        '#!/usr/bin/env bash\nif [ "$1" = "--check-held" ]; then exit 0; fi\nshift\nexec "$@"\n',
      );
      makeExecutable(
        join(f.bin, "xcodebuild"),
        `#!/usr/bin/env bash
if [ -n "\${TEST_XCB_LOG:-}" ]; then
  echo "$*" >> "$TEST_XCB_LOG"
fi
if [[ "$*" == *"build-for-testing"* ]]; then
  dd=""
  for ((i=1; i<=$#; i++)); do
    if [ "\${!i}" = "-derivedDataPath" ]; then
      j=$((i+1))
      dd="\${!j}"
    fi
  done
  mkdir -p "$dd/Build/Products"
  echo '<plist version="1.0"><dict></dict></plist>' > "$dd/Build/Products/Test.xctestrun"
fi
exit 0
`,
      );
      writeFileSync(
        join(f.repo, ".agents", "tools", "patch-xctestrun.mjs"),
        'import { copyFileSync } from "node:fs"; copyFileSync(process.argv[2], process.argv[3]);\n',
        "utf8",
      );

      const runValidate = async (
        label: string,
        extraEnv: NodeJS.ProcessEnv,
        args: string[] = ["SIM-1", "test", "--allow-full-suite"],
      ) => {
        const xcbLog = join(f.tmp, `xcodebuild-${label}.log`);
        writeFileSync(xcbLog, "", "utf8");
        const res = await runCommandAsync(
          "bash",
          [join(f.repo, ".agents/tools/validate-ios.sh"), ...args],
          {
            cwd: f.repo,
            env: {
              ...f.baseEnv,
              HOME: homeDir,
              IOS_VALIDATION_FRESH: "1",
              IOS_DERIVED_DATA: join(f.tmp, `dd-${label}`),
              TEST_XCB_LOG: xcbLog,
              ...extraEnv,
            },
          },
        );
        return { res, log: readFileSync(xcbLog, "utf8") };
      };

      const [mini, mbp, custom, bad] = await Promise.all([
        runValidate("mini", { IOS_HOST_MEM_BYTES: String(16 * 1024 ** 3) }),
        runValidate("mbp", { IOS_HOST_MEM_BYTES: String(48 * 1024 ** 3) }),
        runValidate("custom", {
          IOS_HOST_MEM_BYTES: String(16 * 1024 ** 3),
          IOS_FULL_SUITE_WORKERS: "3",
        }),
        runValidate("bad", { IOS_FULL_SUITE_WORKERS: "0" }),
      ]);

      expect(mini.res.status, mini.res.stderr).toBe(0);
      expect(mini.log).toContain("-parallel-testing-worker-count 2");

      expect(mbp.res.status, mbp.res.stderr).toBe(0);
      expect(mbp.log).toContain("-parallel-testing-worker-count 4");

      expect(custom.res.status, custom.res.stderr).toBe(0);
      expect(custom.log).toContain("-parallel-testing-worker-count 3");

      expect(bad.res.status).toBe(2);
      expect(bad.res.stderr).toContain("IOS_FULL_SUITE_WORKERS");
    } finally {
      f.cleanup();
    }
  });
});
