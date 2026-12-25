/** Tests for scripts/deploy.ts using temp directories and fake executables on PATH. */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRemoteScript } from "../scripts/deploy.js";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const DEPLOY_SCRIPT = join(REPO_ROOT, "scripts", "deploy.ts");
const TSX_BIN = join(REPO_ROOT, "node_modules", ".bin", "tsx");

function makeExecutable(path: string, content: string): void {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

describe("scripts/deploy.ts", () => {
  let tmp: string;
  let binDir: string;
  let repo: string;
  let originDir: string;
  let remoteRoot: string;
  let logFile: string;
  let prevRelease: string;
  let pinnedBun: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "wildbots-deploy-test-"));
    binDir = join(tmp, "bin");
    repo = join(tmp, "repo");
    originDir = join(tmp, "origin.git");
    remoteRoot = join(tmp, "remote");
    logFile = join(tmp, "calls.log");
    mkdirSync(binDir);
    mkdirSync(repo);
    mkdirSync(originDir);
    mkdirSync(remoteRoot);

    execFileSync("git", ["init", "--bare", "-q", "-b", "main"], { cwd: originDir });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.test"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(join(repo, "package.json"), '{"name":"wildbots"}\n', "utf8");
    writeFileSync(join(repo, ".bun-version"), "9.9.9\n", "utf8");
    mkdirSync(join(repo, "scripts"));
    // The real check needs a built bundle; the deploy script only has to run it before the swap.
    writeFileSync(
      join(repo, "scripts", "bun-service-check.mjs"),
      'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.CALLS_LOG, `bun-check ${process.argv[2]}\\n`);\nprocess.exit(process.env.FAIL_BUN_CHECK ? 1 : 0);\n',
      "utf8",
    );
    copyFileSync(
      join(REPO_ROOT, "scripts", "bun-launch.sh"),
      join(repo, "scripts", "bun-launch.sh"),
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", originDir], { cwd: repo });
    execFileSync("git", ["push", "-q", "-u", "origin", "main"], { cwd: repo });

    pinnedBun = join(remoteRoot, "runtime", "bun-v9.9.9", "bun");
    prevRelease = join(remoteRoot, "releases", "release-prev");
    mkdirSync(join(prevRelease, "dist", "client", "assets"), { recursive: true });
    symlinkSync(prevRelease, join(remoteRoot, "current"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  /** A `gh` that logs its arguments and answers with GH_CHECK_RUNS, by default one passing run. */
  function installGh() {
    makeExecutable(
      join(binDir, "gh"),
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logFile)}, "gh " + process.argv.slice(2).join(" ") + "\\n");
if (process.env.GH_FAILS) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
const passed = [{ id: 1, status: "completed", conclusion: "success", app: { slug: "github-actions" } }];
console.log(JSON.stringify({ check_runs: JSON.parse(process.env.GH_CHECK_RUNS || "null") || passed }));
`,
    );
  }

  function installFakes(healthBody = '{"ok":true}'): NodeJS.ProcessEnv {
    installGh();
    makeExecutable(
      join(binDir, "scp"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const src = args[args.length - 2];
const dst = args[args.length - 1];
const remotePath = dst.slice(dst.indexOf(":") + 1);
fs.copyFileSync(src, remotePath);
`,
    );
    makeExecutable(
      join(binDir, "ssh"),
      `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const rest = process.argv.slice(2);
if (rest[0] === "--") rest.shift();
rest.shift(); // host
const env = { ...process.env, PATH: ${JSON.stringify(binDir)} + ${JSON.stringify(delimiter)} + process.env.PATH };
delete env.SSH_CONNECTION;
delete env.SSH_CLIENT;
delete env.SSH2_CLIENT;
delete env.BASH_ENV;
const command = rest.join(" ");
const proc = command.endsWith("bash -s")
  ? spawnSync("bash", ["--norc", "-c", command], { input: fs.readFileSync(0, "utf8"), encoding: "utf8", env, stdio: ["pipe", "inherit", "inherit"] })
  : spawnSync("bash", ["--norc", "-c", command], { encoding: "utf8", env, stdio: "inherit" });
process.exit(proc.status ?? 1);
`,
    );
    makeExecutable(
      join(binDir, "pnpm"),
      `#!/usr/bin/env bash
echo "pnpm $*" >> ${JSON.stringify(logFile)}
mkdir -p dist/client/assets
# A build step that leaves a background child behind, holding whatever descriptors it inherited.
if [ -n "\${LEAVE_CHILD:-}" ] && [ "$1" = install ]; then
  sleep 30 >/dev/null 2>&1 &
  echo $! >> ${JSON.stringify(join(tmp, "children"))}
fi
`,
    );
    mkdirSync(join(remoteRoot, "runtime", "bun-v9.9.9"), { recursive: true });
    makeExecutable(pinnedBun, "#!/usr/bin/env bash\necho 9.9.9\n");
    // The first restart fails when FAIL_FIRST_RESTART is set; later ones pass.
    makeExecutable(
      join(binDir, "systemctl"),
      `#!/usr/bin/env bash
echo "systemctl $*" >> ${JSON.stringify(logFile)}
if [ -n "\${FAIL_FIRST_RESTART:-}" ] && [ ! -e ${JSON.stringify(join(tmp, "restarted"))} ]; then
  touch ${JSON.stringify(join(tmp, "restarted"))}
  exit 1
fi
`,
    );
    // Healthy only while the previous release is current, unless HEALTH_ALWAYS is set.
    makeExecutable(
      join(binDir, "curl"),
      `#!/usr/bin/env bash
if [ "\${HEALTH_AFTER_ROLLBACK:-}" = "1" ] && [ "$(readlink -f ${JSON.stringify(join(remoteRoot, "current"))})" = "$(readlink -f ${JSON.stringify(prevRelease)})" ]; then
  printf '%s' '{"ok":true}'
else
  printf '%s' ${JSON.stringify(healthBody)}
fi
`,
    );
    return {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      CALLS_LOG: logFile,
    };
  }

  it("resolves commit in --dry-run without touching host", () => {
    const result = spawnSync(
      TSX_BIN,
      [DEPLOY_SCRIPT, "--repo", repo, "--remote-root", remoteRoot, "--dry-run"],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Dry run: would deploy");
    expect(readlinkSync(join(remoteRoot, "current"))).toBe(prevRelease);
  });

  it("deploys release, writes previous-release.json, and flips symlink", () => {
    const env = installFakes('{"ok":true}');
    const result = spawnSync(
      TSX_BIN,
      [
        DEPLOY_SCRIPT,
        "--repo",
        repo,
        "--host",
        "fake-host",
        "--remote-root",
        remoteRoot,
        "--skip-backup",
      ],
      { env, encoding: "utf8" },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const current = readlinkSync(join(remoteRoot, "current"));
    expect(current).not.toBe(prevRelease);
    expect(existsSync(join(current, "package.json"))).toBe(true);
    const prevJson = JSON.parse(
      readFileSync(join(current, "dist", "previous-release.json"), "utf8"),
    );
    expect(prevJson).toEqual({ assets: join(prevRelease, "dist", "client", "assets") });
    const calls = readFileSync(logFile, "utf8");
    expect(calls).toContain("pnpm install --frozen-lockfile");
    expect(calls).toContain("pnpm run build:server:bun");
    expect(calls).toContain("systemctl --user restart agent-interface.service");
  });

  const deployArgs = () => [
    DEPLOY_SCRIPT,
    "--repo",
    repo,
    "--host",
    "fake-host",
    "--remote-root",
    remoteRoot,
    "--skip-backup",
  ];
  const restartCount = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("systemctl --user restart")).length;

  const checkRun = (id: number, conclusion: string | null, slug = "github-actions") => ({
    id,
    status: conclusion ? "completed" : "in_progress",
    conclusion,
    app: { slug },
  });

  it.each([
    ["no run", [], 'has no "Required checks" run on GitHub'],
    ["a run another app posted", [checkRun(1, "success", "other-app")], 'has no "Required checks"'],
    ["a run still going", [checkRun(1, null)], '"Required checks" is in_progress'],
    ["a failed run", [checkRun(1, "failure")], "it ended with failure"],
    ["a cancelled run", [checkRun(1, "cancelled")], "it ended with cancelled"],
    [
      "a failed re-run after a pass",
      [checkRun(1, "success"), checkRun(2, "failure")],
      "it ended with failure",
    ],
  ])("changes nothing for a commit with %s", (_name, runs, reason) => {
    const env = { ...installFakes(), GH_CHECK_RUNS: JSON.stringify(runs) };
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(result.stderr).toContain("--allow-unchecked");
    expect(readlinkSync(join(remoteRoot, "current"))).toBe(prevRelease);
    expect(existsSync(join(remoteRoot, "staging"))).toBe(false);
  });

  it("refuses when gh cannot say, and deploys a passing re-run of the exact commit", () => {
    const env = installFakes();
    const refused = spawnSync(TSX_BIN, deployArgs(), {
      env: { ...env, GH_FAILS: "1" },
      encoding: "utf8",
    });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("could not be checked with gh: gh: Not Found (HTTP 404)");

    const runs = [checkRun(2, "success"), checkRun(1, "failure")];
    const result = spawnSync(TSX_BIN, deployArgs(), {
      env: { ...env, GH_CHECK_RUNS: JSON.stringify(runs) },
      encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    expect(readFileSync(logFile, "utf8")).toContain(
      `gh api --method GET repos/{owner}/{repo}/commits/${sha}/check-runs -f check_name=Required checks`,
    );
  });

  it("deploys an unchecked commit only when told to, and says so", () => {
    const env = { ...installFakes(), GH_CHECK_RUNS: "[]" };
    const result = spawnSync(TSX_BIN, [...deployArgs(), "--allow-unchecked"], {
      env,
      encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("without looking at its GitHub checks");
    expect(readFileSync(logFile, "utf8")).not.toContain("gh api");
  });

  describe("origin/main safety gate", () => {
    function commitFile(name: string, content: string, message: string): string {
      writeFileSync(join(repo, name), content, "utf8");
      execFileSync("git", ["add", name], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", message], { cwd: repo });
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    }

    /** Push two commits to origin/main, then rewind local main and origin/main back to initial. */
    function advanceOriginBehindLocal() {
      const oldSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
      commitFile("step1.txt", "one\n", "first update");
      const newSha = commitFile("step2.txt", "two\n", "latest release subject");
      const newDate = execFileSync("git", ["show", "-s", "--format=%cI", newSha], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
      execFileSync("git", ["push", "-q", "origin", "main"], { cwd: repo });
      execFileSync("git", ["reset", "--hard", "-q", oldSha], { cwd: repo });
      execFileSync("git", ["update-ref", "refs/remotes/origin/main", oldSha], { cwd: repo });
      return { oldSha, newSha, newDate };
    }

    it("fetches origin/main when --ref main is passed even if local main is behind", () => {
      const env = installFakes('{"ok":true}');
      const { newSha, newDate } = advanceOriginBehindLocal();

      const result = spawnSync(TSX_BIN, [...deployArgs(), "--ref", "main"], {
        env,
        encoding: "utf8",
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(newSha.slice(0, 8));
      expect(result.stdout).toContain(newDate);
      expect(result.stdout).toContain("latest release subject");
      const current = readlinkSync(join(remoteRoot, "current"));
      expect(existsSync(join(current, "step2.txt"))).toBe(true);
      expect(readFileSync(logFile, "utf8")).toContain(`commits/${newSha}/check-runs`);
    });

    it("refuses a commit behind origin/main until --allow-older is passed", () => {
      const env = installFakes('{"ok":true}');
      const { oldSha } = advanceOriginBehindLocal();

      const refused = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("2 commits behind origin/main");
      expect(refused.stderr).toContain("--ref main");
      expect(refused.stderr).toContain("--allow-older");
      expect(readlinkSync(join(remoteRoot, "current"))).toBe(prevRelease);
      expect(existsSync(logFile)).toBe(false);
      expect(existsSync(join(remoteRoot, "staging"))).toBe(false);

      const allowed = spawnSync(TSX_BIN, [...deployArgs(), "--ref", oldSha, "--allow-older"], {
        env,
        encoding: "utf8",
      });
      expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
      expect(allowed.stderr).toContain("2 commits behind origin/main");
      const current = readlinkSync(join(remoteRoot, "current"));
      expect(current).not.toBe(prevRelease);
      expect(existsSync(join(current, "step2.txt"))).toBe(false);
      expect(readFileSync(logFile, "utf8")).toContain(`commits/${oldSha}/check-runs`);
    });

    it("refuses an unmerged branch even with --allow-older, and deploys only with --allow-unmerged", () => {
      const env = installFakes('{"ok":true}');
      execFileSync("git", ["checkout", "-q", "-b", "feature"], { cwd: repo });
      const featureSha = commitFile("feature.txt", "wip\n", "unmerged feature");

      const refused = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("is not on origin/main");
      expect(refused.stderr).toContain("--ref main");
      expect(refused.stderr).toContain("--allow-unmerged");
      expect(readlinkSync(join(remoteRoot, "current"))).toBe(prevRelease);
      expect(existsSync(logFile)).toBe(false);

      const stillRefused = spawnSync(TSX_BIN, [...deployArgs(), "--allow-older"], {
        env,
        encoding: "utf8",
      });
      expect(stillRefused.status).toBe(1);
      expect(stillRefused.stderr).toContain("is not on origin/main");
      expect(stillRefused.stderr).toContain("--allow-unmerged");
      expect(existsSync(logFile)).toBe(false);

      const allowed = spawnSync(TSX_BIN, [...deployArgs(), "--allow-unmerged"], {
        env,
        encoding: "utf8",
      });
      expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
      expect(allowed.stderr).toContain("--allow-unmerged");
      const current = readlinkSync(join(remoteRoot, "current"));
      expect(existsSync(join(current, "feature.txt"))).toBe(true);
      expect(readFileSync(logFile, "utf8")).toContain(`commits/${featureSha}/check-runs`);
    });

    it("stops with the git error when fetching origin main fails unless --allow-unmerged is passed", () => {
      const env = installFakes('{"ok":true}');
      execFileSync("git", ["remote", "set-url", "origin", join(tmp, "missing-origin.git")], {
        cwd: repo,
      });

      const refused = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("Could not fetch origin main");
      expect(refused.stderr).toContain("missing-origin.git");
      expect(refused.stderr).toContain("--allow-unmerged");
      expect(readlinkSync(join(remoteRoot, "current"))).toBe(prevRelease);
      expect(existsSync(logFile)).toBe(false);

      const allowed = spawnSync(TSX_BIN, [...deployArgs(), "--allow-unmerged"], {
        env,
        encoding: "utf8",
      });
      expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
      expect(allowed.stderr).toContain("--allow-unmerged");
    });

    it("prints the same findings in --dry-run while exiting 0 and touching nothing remote", () => {
      const env = installFakes('{"ok":true}');
      const { newSha, newDate } = advanceOriginBehindLocal();

      // --ref main behind local main: resolves origin/main and prints short SHA, date, subject.
      const mainDry = spawnSync(
        TSX_BIN,
        [DEPLOY_SCRIPT, "--repo", repo, "--remote-root", remoteRoot, "--ref", "main", "--dry-run"],
        { env, encoding: "utf8" },
      );
      expect(mainDry.status, mainDry.stderr).toBe(0);
      expect(mainDry.stdout).toContain(newSha.slice(0, 8));
      expect(mainDry.stdout).toContain(newDate);
      expect(mainDry.stdout).toContain("latest release subject");
      expect(mainDry.stdout).toContain(`Dry run: would deploy ${newSha}`);

      // HEAD behind origin/main: prints behind finding and exits 0.
      const behindDry = spawnSync(
        TSX_BIN,
        [DEPLOY_SCRIPT, "--repo", repo, "--remote-root", remoteRoot, "--dry-run"],
        { env, encoding: "utf8" },
      );
      expect(behindDry.status).toBe(0);
      expect(behindDry.stderr).toContain("2 commits behind origin/main");
      expect(behindDry.stderr).toContain("--allow-older");
      expect(behindDry.stdout).toContain("Dry run: would deploy");

      // Unmerged branch: prints not on origin/main finding and exits 0.
      execFileSync("git", ["checkout", "-q", "-b", "unmerged-dry"], { cwd: repo });
      commitFile("dry.txt", "x\n", "dry branch");
      const unmergedDry = spawnSync(
        TSX_BIN,
        [DEPLOY_SCRIPT, "--repo", repo, "--remote-root", remoteRoot, "--dry-run"],
        { env, encoding: "utf8" },
      );
      expect(unmergedDry.status).toBe(0);
      expect(unmergedDry.stderr).toContain("is not on origin/main");
      expect(unmergedDry.stderr).toContain("--allow-unmerged");
      expect(unmergedDry.stdout).toContain("Dry run: would deploy");

      // Broken origin fetch: prints fetch failure finding and exits 0.
      execFileSync("git", ["remote", "set-url", "origin", join(tmp, "missing-origin.git")], {
        cwd: repo,
      });
      const fetchDry = spawnSync(
        TSX_BIN,
        [DEPLOY_SCRIPT, "--repo", repo, "--remote-root", remoteRoot, "--dry-run"],
        { env, encoding: "utf8" },
      );
      expect(fetchDry.status).toBe(0);
      expect(fetchDry.stderr).toContain("Could not fetch origin main");
      expect(fetchDry.stderr).toContain("--allow-unmerged");
      expect(fetchDry.stdout).toContain("Dry run: would deploy");

      expect(readlinkSync(join(remoteRoot, "current"))).toBe(prevRelease);
      expect(existsSync(logFile)).toBe(false);
      expect(existsSync(join(remoteRoot, "staging"))).toBe(false);
    });
  });

  it("checks the pinned Bun before the swap and leaves no staging file behind", () => {
    const env = installFakes('{"ok":true}');
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(logFile, "utf8")).toContain(`bun-check ${realpathSync(pinnedBun)}`);
    expect(readdirSync(join(remoteRoot, "staging"))).toEqual([]);
    expect(statSync(join(remoteRoot, "staging")).mode & 0o777).toBe(0o700);
  });

  it("does not swap, restart, or keep the release when the Bun check fails", () => {
    const env = { ...installFakes('{"ok":true}'), FAIL_BUN_CHECK: "1" };
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
    expect(restartCount()).toBe(0);
    expect(readdirSync(join(remoteRoot, "releases"))).toEqual(["release-prev"]);
    expect(readdirSync(join(remoteRoot, "staging"))).toEqual([]);
  });

  it("stops before the swap when an assistant account may not run the incoming Bun", () => {
    const env = installFakes('{"ok":true}');
    mkdirSync(join(remoteRoot, "shared"));
    writeFileSync(
      join(remoteRoot, "shared", "app.env"),
      "WILDBOTS_SHARED_OS_USER=wb-shared\nWILDBOTS_MEMBER_OS_USERS=a@example.test=wb-a, b@example.test=wb-b\n",
    );
    // Sudo refuses whichever account is named in SUDO_REFUSES, as for a Bun with no rule.
    makeExecutable(
      join(binDir, "sudo"),
      `#!/usr/bin/env bash
echo "sudo $*" >> ${JSON.stringify(logFile)}
[ "$3" != "\${SUDO_REFUSES:-}" ]
`,
    );
    const refused = spawnSync(TSX_BIN, deployArgs(), {
      env: { ...env, SUDO_REFUSES: "wb-b" },
      encoding: "utf8",
    });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("cannot run Bun 9.9.9 as wb-b");
    expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
    expect(readdirSync(join(remoteRoot, "releases"))).toEqual(["release-prev"]);
    expect(readFileSync(logFile, "utf8")).not.toContain("restart");

    const allowed = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
    const calls = readFileSync(logFile, "utf8");
    for (const account of ["wb-shared", "wb-a", "wb-b"])
      expect(calls).toContain(`sudo -n -u ${account} -- ${realpathSync(pinnedBun)} -e 0`);
  });

  it("asks sudo nothing when assistants have no accounts of their own", () => {
    const env = installFakes('{"ok":true}');
    runningWork(0);
    makeExecutable(join(binDir, "sudo"), "#!/usr/bin/env bash\nexit 1\n");
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it("rolls back automatically when health check fails and reports a rollback that is not healthy", () => {
    const env = installFakes('{"ok":false}');
    makeExecutable(join(binDir, "sleep"), "#!/usr/bin/env bash\nexit 0\n");
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("rolling back");
    expect(result.stderr).toContain("did not pass its health check");
    expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
    expect(restartCount()).toBe(2);
  });

  it("exits 1 when the rolled back release is healthy again", () => {
    const env = { ...installFakes('{"ok":false}'), HEALTH_AFTER_ROLLBACK: "1" };
    makeExecutable(join(binDir, "sleep"), "#!/usr/bin/env bash\nexit 0\n");
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Health check passed");
    expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
  });

  it("rolls back when the restart itself fails, instead of leaving the broken release live", () => {
    const env = { ...installFakes('{"ok":true}'), FAIL_FIRST_RESTART: "1" };
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("rolling back");
    expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
    expect(restartCount()).toBe(2);
  });

  it("refuses to run while another deploy holds the host lock, leaving the live release alone", () => {
    const env = installFakes('{"ok":true}');
    // Another deploy holds the lock for the length of this one.
    const holder = spawn("flock", [join(remoteRoot, "deploy.lock"), "sleep", "30"], {
      stdio: "ignore",
    });
    try {
      const lock = join(remoteRoot, "deploy.lock");
      const waitHeld =
        'for _ in $(seq 50); do flock -n "$1" true || exit 0; sleep 0.1; done; exit 1';
      execFileSync("bash", ["-c", waitHeld, "_", lock]);
      const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Another deploy is running on this host");
      expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
      expect(readdirSync(join(remoteRoot, "releases"))).toEqual(["release-prev"]);
      expect(readdirSync(join(remoteRoot, "staging"))).toEqual([]);
      expect(existsSync(logFile) ? restartCount() : 0).toBe(0);
    } finally {
      holder.kill();
    }
  });

  it("gives two deploys of the same commit separate releases", () => {
    const env = installFakes('{"ok":true}');
    for (let i = 0; i < 2; i++) {
      const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
    const made = readdirSync(join(remoteRoot, "releases")).filter(
      (name) => name !== "release-prev",
    );
    expect(new Set(made).size).toBe(2);
    expect(made.map((name) => join(remoteRoot, "releases", name))).toContain(
      readlinkSync(join(remoteRoot, "current")),
    );
  });

  it("refuses to build with a Bun from PATH when the pinned Bun is not installed under runtime", () => {
    const env = installFakes('{"ok":true}');
    rmSync(pinnedBun);
    makeExecutable(join(binDir, "bun"), "#!/usr/bin/env bash\necho 9.9.9\n");
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Bun 9.9.9 is not installed at ${pinnedBun}`);
    expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
    expect(readdirSync(join(remoteRoot, "releases"))).toEqual(["release-prev"]);
  });

  it("does not let a child a build step left behind hold the lock against the next deploy", () => {
    const env = { ...installFakes('{"ok":true}'), LEAVE_CHILD: "1" };
    const children = join(tmp, "children");
    try {
      for (let i = 0; i < 2; i++) {
        const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
        expect(result.status, result.stdout + result.stderr).toBe(0);
      }
    } finally {
      if (existsSync(children))
        for (const pid of readFileSync(children, "utf8").split("\n").filter(Boolean))
          spawnSync("kill", [pid]);
    }
  });

  it("rejects --keep-releases below two", () => {
    const result = spawnSync(TSX_BIN, [DEPLOY_SCRIPT, "--keep-releases", "1"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
  });

  it("rejects unsafe --host and --remote-root values before invoking ssh or scp", () => {
    const badHost = spawnSync(TSX_BIN, [DEPLOY_SCRIPT, "--host=-oProxyCommand=bad"], {
      encoding: "utf8",
    });
    expect(badHost.status).toBe(2);
    expect(badHost.stderr).toContain("--host");

    const badRoot = spawnSync(TSX_BIN, [DEPLOY_SCRIPT, "--remote-root", "relative/path"], {
      encoding: "utf8",
    });
    expect(badRoot.status).toBe(2);
    expect(badRoot.stderr).toContain("--remote-root");

    const metacharRoot = spawnSync(TSX_BIN, [DEPLOY_SCRIPT, "--remote-root", "/tmp/a;rm"], {
      encoding: "utf8",
    });
    expect(metacharRoot.status).toBe(2);
    expect(metacharRoot.stderr).toContain("--remote-root");
  });

  it("parses app.env safely with parseEnv, resolves relative paths against PREV, and aborts pre-swap on backup failure", () => {
    const env = installFakes('{"ok":true}');
    const sharedDir = join(remoteRoot, "shared");
    const toolsDir = join(prevRelease, ".agents", "tools");
    mkdirSync(sharedDir, { recursive: true });
    mkdirSync(toolsDir, { recursive: true });
    const marker = join(tmp, "shell-executed");
    const backupLog = join(tmp, "backup-args.json");
    writeFileSync(
      join(sharedDir, "app.env"),
      `APP_DATABASE=data/app.sqlite\nAPP_BACKUP_DIR=backups\nEXTRA=$(touch ${marker})\n`,
      "utf8",
    );
    writeFileSync(
      join(toolsDir, "backup-app.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(backupLog)}, JSON.stringify(process.argv.slice(2)));
process.exit(process.env.FAIL_BACKUP ? 1 : 0);
`,
      "utf8",
    );

    const args = deployArgs().filter((arg) => arg !== "--skip-backup");
    const okResult = spawnSync(TSX_BIN, args, { env, encoding: "utf8" });
    expect(okResult.status, okResult.stdout + okResult.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(JSON.parse(readFileSync(backupLog, "utf8"))).toEqual([
      join(realpathSync(prevRelease), "data", "app.sqlite"),
      join(realpathSync(prevRelease), "backups"),
    ]);

    const failEnv = { ...env, FAIL_BACKUP: "1" };
    const swappedToolsDir = join(realpathSync(join(remoteRoot, "current")), ".agents", "tools");
    mkdirSync(swappedToolsDir, { recursive: true });
    writeFileSync(
      join(swappedToolsDir, "backup-app.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(backupLog)}, JSON.stringify(process.argv.slice(2)));
process.exit(process.env.FAIL_BACKUP ? 1 : 0);
`,
      "utf8",
    );
    const beforeReleases = readdirSync(join(remoteRoot, "releases")).sort();
    const beforeCurrent = readlinkSync(join(remoteRoot, "current"));
    const failResult = spawnSync(TSX_BIN, args, { env: failEnv, encoding: "utf8" });
    expect(failResult.status).not.toBe(0);
    expect(readlinkSync(join(remoteRoot, "current"))).toBe(beforeCurrent);
    expect(readdirSync(join(remoteRoot, "releases")).sort()).toEqual(beforeReleases);
  });

  /** A live database as the previous release left it, with replies and a routine in progress. */
  function runningWork(running: number) {
    mkdirSync(join(remoteRoot, "shared"), { recursive: true });
    const database = join(remoteRoot, "shared", "app.sqlite");
    const db = new DatabaseSync(database);
    db.exec("CREATE TABLE bot_queue(status); CREATE TABLE native_routine_runs(status);");
    // What the backup tool looks for before it takes a file for the household's database.
    for (const table of ["users", "sessions", "metadata", "managed_bots", "transcript_messages"])
      db.exec(`CREATE TABLE ${table}(id)`);
    db.exec("INSERT INTO bot_queue VALUES('completed'),('queued')");
    for (let i = 0; i < running; i++)
      db.prepare(`INSERT INTO ${i ? "bot_queue" : "native_routine_runs"} VALUES('running')`).run();
    db.close();
    writeFileSync(
      join(remoteRoot, "shared", "app.env"),
      `APP_DATABASE=${database}\nAPP_BACKUP_DIR=${join(remoteRoot, "backups")}\n`,
    );
    return database;
  }

  it("warns that the restart interrupts replies in progress, and deploys", () => {
    const env = installFakes('{"ok":true}');
    runningWork(2);
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("will interrupt 2 reply or routine run(s)");
    expect(restartCount()).toBe(1);
  });

  it("says nothing when no reply is running", () => {
    const env = installFakes('{"ok":true}');
    runningWork(0);
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).not.toContain("interrupt");
  });

  it("waits for replies to finish when asked, then deploys", () => {
    const env = installFakes('{"ok":true}');
    const database = runningWork(1);
    // The wait's first sleep is when the reply finishes.
    makeExecutable(
      join(binDir, "sleep"),
      `#!/usr/bin/env node
const { DatabaseSync } = require("node:sqlite");
new DatabaseSync(${JSON.stringify(database)}).exec("DELETE FROM native_routine_runs");
`,
    );
    const result = spawnSync(TSX_BIN, [...deployArgs(), "--wait-for-replies", "60"], {
      env,
      encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Waiting for 1 reply");
    expect(restartCount()).toBe(1);
  });

  it("changes nothing when replies outlast the wait", () => {
    const env = installFakes('{"ok":true}');
    runningWork(1);
    const result = spawnSync(TSX_BIN, [...deployArgs(), "--wait-for-replies", "1"], {
      env,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("nothing was changed");
    expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
    expect(readdirSync(join(remoteRoot, "releases"))).toEqual(["release-prev"]);
    expect(existsSync(logFile) && readFileSync(logFile, "utf8")).not.toContain("restart");
  });

  it("deploys with a warning when it cannot check for replies, unless asked to wait", () => {
    const env = installFakes('{"ok":true}');
    writeFileSync(runningWork(0), "not a database");
    const waiting = spawnSync(TSX_BIN, [...deployArgs(), "--wait-for-replies", "60"], {
      env,
      encoding: "utf8",
    });
    expect(waiting.status).toBe(1);
    expect(waiting.stderr).toContain("nothing was changed");
    expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("could not check for replies");
  });

  it("takes the pre-deploy copy with the incoming release's tool, apart from daily history", () => {
    mkdirSync(join(repo, ".agents", "tools"), { recursive: true });
    for (const name of ["backup-app.mjs", "backup-lib.mjs"])
      copyFileSync(join(REPO_ROOT, ".agents", "tools", name), join(repo, ".agents", "tools", name));
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "tools"], { cwd: repo });
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: repo });
    const env = installFakes('{"ok":true}');
    runningWork(0);
    const args = deployArgs().filter((arg) => arg !== "--skip-backup");
    const result = spawnSync(TSX_BIN, args, { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readdirSync(join(remoteRoot, "backups", "predeploy"))).toHaveLength(1);
    expect(readdirSync(join(remoteRoot, "backups", "daily"))).toEqual([]);
  });

  it("rejects a wait that is not a whole number of seconds", () => {
    const result = spawnSync(TSX_BIN, [DEPLOY_SCRIPT, "--wait-for-replies", "soon"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
  });

  it("removes the failed release directory after rollback restart succeeds", () => {
    const env = { ...installFakes('{"ok":false}'), HEALTH_AFTER_ROLLBACK: "1" };
    makeExecutable(join(binDir, "sleep"), "#!/usr/bin/env bash\nexit 0\n");
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
    expect(readdirSync(join(remoteRoot, "releases"))).toEqual(["release-prev"]);
    expect(readdirSync(remoteRoot)).not.toContain("current.next");
    expect(readdirSync(remoteRoot)).not.toContain("current.rollback");
  });

  it("cleans up current.next and the staged release if the swap itself fails", () => {
    const env = installFakes('{"ok":true}');
    const realMv = execFileSync("which", ["mv"], { encoding: "utf8" }).trim();
    makeExecutable(
      join(binDir, "mv"),
      `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == */current.next ]]; then
    echo "simulated mv failure" >&2
    exit 1
  fi
done
exec ${JSON.stringify(realMv)} "$@"
`,
    );
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
    expect(readdirSync(join(remoteRoot, "releases"))).toEqual(["release-prev"]);
    expect(readdirSync(remoteRoot)).not.toContain("current.next");
    expect(restartCount()).toBe(0);
  });

  describe("an interrupted remote script", () => {
    /**
     * The generated script itself, under fakes that signal it. `hooks` are lines of bash, each run
     * from inside one of the fake tools. "$SCRIPT" is the script's shell, which leads its own
     * process group, so `-$SCRIPT` signals everything it started, as closing a session does.
     */
    function start(hooks: { health?: string; build?: string; swap?: string; restart?: string }) {
      const env = installFakes();
      const current = JSON.stringify(join(remoteRoot, "current"));
      const previous = JSON.stringify(prevRelease);
      const realMv = execFileSync("which", ["mv"], { encoding: "utf8" }).trim();
      const fake = (name: string, body: string) =>
        makeExecutable(join(binDir, name), `#!/usr/bin/env bash\n${body}\n`);
      fake("sleep", "exit 0");
      // Healthy only while the previous release is current, unless a hook answers for the new one.
      fake(
        "curl",
        `if [ ${current} -ef ${previous} ]; then echo '{"ok":true}'; exit 0; fi
${hooks.health ?? ""}
echo '{"ok":false}'`,
      );
      fake(
        "systemctl",
        `echo "systemctl $*" >> ${JSON.stringify(logFile)}
if [ ${current} -ef ${previous} ]; then
  :
  ${hooks.restart ?? ""}
fi`,
      );
      fake("pnpm", `mkdir -p dist/client/assets\n${hooks.build ?? ""}`);
      fake(
        "mv",
        `${JSON.stringify(realMv)} "$@"
case "$*" in *current.next*)
  :
  ${hooks.swap ?? ""}
;; esac`,
      );
      const staging = join(remoteRoot, "staging");
      mkdirSync(staging);
      const tarballRemote = join(staging, "release.tar.gz");
      execFileSync("git", ["archive", "--format=tar.gz", "-o", tarballRemote, "HEAD"], {
        cwd: repo,
      });
      const script = buildRemoteScript({
        remoteRoot,
        releaseName: "release-next",
        tarballRemote,
        service: "agent-interface.service",
        healthUrl: "http://127.0.0.1:1/health",
        skipBackup: true,
        keepReleases: 5,
        waitForRepliesSeconds: 0,
      });
      const child = spawn("bash", ["--norc", "-c", "export SCRIPT=$$; exec bash -s"], {
        env: { ...env, HOME: tmp },
        detached: true,
      });
      let output = "";
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => (output += chunk));
      child.stdin.end(script);
      const done = new Promise<{ status: number | null; output: string }>((resolve) =>
        child.on("close", (status) => resolve({ status, output })),
      );
      return { child, done };
    }
    const next = () => join(remoteRoot, "releases", "release-next");
    const expectRolledBack = () => {
      expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
      expect(readdirSync(join(remoteRoot, "releases"))).toEqual(["release-prev"]);
      expect(readdirSync(remoteRoot)).not.toContain("current.rollback");
      // The new release's one start, and one rollback.
      expect(restartCount()).toBe(2);
    };

    it.each([
      ["TERM", "the script", '"$SCRIPT"'],
      ["HUP", "the script", '"$SCRIPT"'],
      ["INT", "the script", '"$SCRIPT"'],
      ["TERM", "everything it runs", '-- "-$SCRIPT"'],
      ["HUP", "everything it runs", '-- "-$SCRIPT"'],
    ])("rolls back once on %s to %s during the health wait", async (signal, _to, target) => {
      const run = start({ health: `trap '' ${signal}; kill -${signal} ${target}` });
      const { status, output } = await run.done;
      expect(output).toContain("rolling back");
      expect(status, output).toBe(1);
      expectRolledBack();
    });

    it("rolls back when the signal arrives as the release goes live", async () => {
      const run = start({ swap: 'kill -TERM "$SCRIPT"' });
      const { status, output } = await run.done;
      expect(status, output).toBe(1);
      expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
      expect(readdirSync(join(remoteRoot, "releases"))).toEqual(["release-prev"]);
      expect(restartCount()).toBe(1);
    });

    it("finishes the rollback when a second signal arrives during it", async () => {
      const run = start({
        health: 'kill -TERM "$SCRIPT"',
        restart: 'trap "" HUP INT TERM; kill -HUP "$SCRIPT"; kill -TERM "$SCRIPT"',
      });
      const { status, output } = await run.done;
      expect(status, output).toBe(1);
      expectRolledBack();
    });

    it("changes nothing when interrupted before the release goes live", async () => {
      const run = start({ build: 'kill -TERM "$SCRIPT"' });
      const { status, output } = await run.done;
      expect(status, output).toBe(143);
      expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(prevRelease));
      expect(readdirSync(join(remoteRoot, "releases"))).toEqual(["release-prev"]);
      expect(existsSync(logFile)).toBe(false);
    });

    it("keeps a release that passed its health check, whatever arrives afterwards", async () => {
      // The pruning step is the first thing after the check.
      makeExecutable(
        join(binDir, "node"),
        `#!/usr/bin/env bash
if [ "$1" = - ]; then kill -TERM "$SCRIPT"; fi
exec ${JSON.stringify(process.execPath)} "$@"
`,
      );
      const run = start({ health: `echo '{"ok":true}'; exit 0` });
      const { status, output } = await run.done;
      expect(output).toContain("Health check passed");
      expect(status, output).toBe(143);
      expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(next()));
      expect(restartCount()).toBe(1);
    });

    /** A lost SSH session sends no signal to the remote script: its next write fails. */
    async function loseConnection(healthy: boolean) {
      const waiting = join(tmp, "waiting");
      const resume = join(tmp, "resume");
      execFileSync("mkfifo", [resume]);
      const run = start({
        health: `if [ ! -e ${JSON.stringify(waiting)} ]; then touch ${JSON.stringify(waiting)}; read -r _ < ${JSON.stringify(resume)}; fi
${healthy ? `echo '{"ok":true}'; exit 0` : ""}`,
      });
      await vi.waitFor(() => expect(existsSync(waiting)).toBe(true));
      run.child.stdout.destroy();
      run.child.stderr.destroy();
      writeFileSync(resume, "go\n");
      await run.done;
    }

    it("still rolls back an unhealthy release after the connection is lost", async () => {
      await loseConnection(false);
      expectRolledBack();
    });

    it("keeps a healthy release after the connection is lost", async () => {
      await loseConnection(true);
      expect(realpathSync(join(remoteRoot, "current"))).toBe(realpathSync(next()));
      expect(restartCount()).toBe(1);
    });
  });

  it("ignores broken symlinks and non-directories while pruning old releases", () => {
    const env = installFakes('{"ok":true}');
    const oldDir = join(remoteRoot, "releases", "release-old-1");
    mkdirSync(oldDir, { recursive: true });
    execFileSync("touch", ["-t", "202001010000", oldDir]);
    symlinkSync(join(tmp, "does-not-exist"), join(remoteRoot, "releases", "broken-link"));
    symlinkSync(prevRelease, join(remoteRoot, "releases", "alias-link"));
    writeFileSync(join(remoteRoot, "releases", "README.txt"), "note\n", "utf8");

    const result = spawnSync(TSX_BIN, [...deployArgs(), "--keep-releases", "2"], {
      env,
      encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const remaining = readdirSync(join(remoteRoot, "releases")).sort();
    expect(remaining).toContain("release-prev");
    expect(remaining).toContain("broken-link");
    expect(remaining).toContain("alias-link");
    expect(remaining).toContain("README.txt");
    expect(remaining).not.toContain("release-old-1");
  });

  it("prefers the Node binary matching .node-version under runtime/ without hardcoding node-v26*", () => {
    writeFileSync(join(repo, ".node-version"), "28.1.0\n", "utf8");
    execFileSync("git", ["add", ".node-version"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "add node-version"], { cwd: repo });
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: repo });

    const realNode = process.execPath;
    const node28Bin = join(remoteRoot, "runtime", "node-v28.1.0", "bin");
    const node24Bin = join(remoteRoot, "runtime", "node-v24.0.0", "bin");
    mkdirSync(node28Bin, { recursive: true });
    mkdirSync(node24Bin, { recursive: true });
    makeExecutable(
      join(node28Bin, "node"),
      `#!/usr/bin/env bash
echo "node-28" >> ${JSON.stringify(logFile)}
exec ${JSON.stringify(realNode)} "$@"
`,
    );
    makeExecutable(
      join(node24Bin, "node"),
      `#!/usr/bin/env bash
echo "node-24" >> ${JSON.stringify(logFile)}
exec ${JSON.stringify(realNode)} "$@"
`,
    );

    const env = installFakes('{"ok":true}');
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const calls = readFileSync(logFile, "utf8");
    expect(calls).toContain("node-28");
    expect(calls).not.toContain("node-24");
  });

  it("cleans up the staged tarball on any pre-script SSH failure, not just exit 75", () => {
    const env = installFakes('{"ok":true}');
    // Fail the remote lock command with exit 127 (e.g. flock missing on remote host).
    makeExecutable(
      join(binDir, "flock"),
      `#!/usr/bin/env bash
echo "flock unavailable" >&2
exit 127
`,
    );
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(127);
    expect(readdirSync(join(remoteRoot, "staging"))).toEqual([]);
  });

  it("cleans up a partially staged tarball if scp fails", () => {
    const env = installFakes('{"ok":true}');
    makeExecutable(
      join(binDir, "scp"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const dst = process.argv[process.argv.length - 1];
const remotePath = dst.slice(dst.indexOf(":") + 1);
fs.writeFileSync(remotePath, "partial");
process.stderr.write("scp connection reset\\n");
process.exit(1);
`,
    );
    const result = spawnSync(TSX_BIN, deployArgs(), { env, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(readdirSync(join(remoteRoot, "staging"))).toEqual([]);
  });
});
