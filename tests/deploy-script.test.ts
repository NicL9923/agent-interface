/** Tests for scripts/deploy.ts: CLI, gates, preflight, locking, staging, backups, and deploys. */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDeployFixture,
  createDeployRepoTemplate,
  DEPLOY_SCRIPT,
  makeExecutable,
  REPO_ROOT,
  shQuote,
  type DeployFixture,
  type DeployRepoTemplate,
} from "./helpers/deploy-fixture.js";
import { resolveCommit } from "../scripts/deploy.js";

describe("scripts/deploy.ts", () => {
  let template: DeployRepoTemplate;
  let fx: DeployFixture;

  beforeAll(() => {
    template = createDeployRepoTemplate();
  });

  afterAll(() => {
    template.cleanup();
  });

  beforeEach(() => {
    fx = createDeployFixture(template);
  });

  afterEach(() => {
    fx.cleanup();
  });

  it("resolves commit in --dry-run without touching host", () => {
    const result = spawnSync(
      process.execPath,
      [DEPLOY_SCRIPT, "--repo", fx.repo, "--remote-root", fx.remoteRoot, "--dry-run"],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Dry run: would deploy");
    expect(readlinkSync(join(fx.remoteRoot, "current"))).toBe(fx.prevRelease);
  });

  it("reads a signed commit when git is set to show signatures", () => {
    const signer = join(fx.repo, "..", "fake-gpg");
    writeFileSync(
      signer,
      [
        "#!/bin/sh",
        'case "$*" in',
        '  *--verify*) echo "[GNUPG:] GOODSIG 0 Test"; echo "gpg: Good signature" >&2 ;;',
        '  *) cat >/dev/null; echo "[GNUPG:] SIG_CREATED D" >&2',
        '     printf -- "-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n" ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: fx.repo, encoding: "utf8" }).trim();
    git("config", "gpg.program", signer);
    git("config", "log.showSignature", "true");
    git("commit", "-q", "--allow-empty", "-S", "-m", "Signed work");
    expect(resolveCommit("HEAD", fx.repo)).toMatchObject({
      sha: git("rev-parse", "HEAD"),
      subject: "Signed work",
    });
  });

  it("deploys release, checks pinned Bun, writes previous-release.json, flips symlink, and cleans staging", () => {
    const env = fx.installFakes('{"ok":true}');
    const result = spawnSync(
      process.execPath,
      [
        DEPLOY_SCRIPT,
        "--repo",
        fx.repo,
        "--host",
        "fake-host",
        "--remote-root",
        fx.remoteRoot,
        "--skip-backup",
      ],
      { env, encoding: "utf8" },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const current = readlinkSync(join(fx.remoteRoot, "current"));
    expect(current).not.toBe(fx.prevRelease);
    expect(existsSync(join(current, "package.json"))).toBe(true);
    const prevJson = JSON.parse(
      readFileSync(join(current, "dist", "previous-release.json"), "utf8"),
    );
    expect(prevJson).toEqual({ assets: join(fx.prevRelease, "dist", "client", "assets") });
    const calls = readFileSync(fx.logFile, "utf8");
    expect(calls).toContain("pnpm install --frozen-lockfile");
    expect(calls).toContain("pnpm run build:server:bun");
    expect(calls).toContain("systemctl --user restart agent-interface.service");
    expect(calls).toContain(`bun-check ${realpathSync(fx.pinnedBun)}`);
    expect(readdirSync(join(fx.remoteRoot, "staging"))).toEqual([]);
    expect(statSync(join(fx.remoteRoot, "staging")).mode & 0o777).toBe(0o700);
  });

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
    const env = { ...fx.installFakes(), GH_CHECK_RUNS: JSON.stringify(runs) };
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(result.stderr).toContain("--allow-unchecked");
    expect(readlinkSync(join(fx.remoteRoot, "current"))).toBe(fx.prevRelease);
    expect(existsSync(join(fx.remoteRoot, "staging"))).toBe(false);
  });

  it("refuses when gh cannot say, and deploys a passing re-run of the exact commit", () => {
    const env = fx.installFakes();
    const refused = spawnSync(process.execPath, fx.deployArgs(), {
      env: { ...env, GH_FAILS: "1" },
      encoding: "utf8",
    });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("could not be checked with gh: gh: Not Found (HTTP 404)");

    const runs = [checkRun(2, "success"), checkRun(1, "failure")];
    const result = spawnSync(process.execPath, fx.deployArgs(), {
      env: { ...env, GH_CHECK_RUNS: JSON.stringify(runs) },
      encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: fx.repo,
      encoding: "utf8",
    }).trim();
    expect(readFileSync(fx.logFile, "utf8")).toContain(
      `gh api --method GET repos/{owner}/{repo}/commits/${sha}/check-runs -f check_name=Required checks`,
    );
  });

  it("deploys an unchecked commit only when told to, and says so", () => {
    const env = { ...fx.installFakes(), GH_CHECK_RUNS: "[]" };
    const result = spawnSync(process.execPath, [...fx.deployArgs(), "--allow-unchecked"], {
      env,
      encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("without looking at its GitHub checks");
    expect(readFileSync(fx.logFile, "utf8")).not.toContain("gh api");
  });

  describe("origin/main safety gate", () => {
    function commitFile(name: string, content: string, message: string): string {
      writeFileSync(join(fx.repo, name), content, "utf8");
      execFileSync("git", ["add", name], { cwd: fx.repo });
      execFileSync("git", ["commit", "-q", "-m", message], { cwd: fx.repo });
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: fx.repo, encoding: "utf8" }).trim();
    }

    /** Push two commits to origin/main, then rewind local main and origin/main back to initial. */
    function advanceOriginBehindLocal() {
      const oldSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: fx.repo,
        encoding: "utf8",
      }).trim();
      commitFile("step1.txt", "one\n", "first update");
      const newSha = commitFile("step2.txt", "two\n", "latest release subject");
      const newDate = execFileSync("git", ["show", "-s", "--format=%cI", newSha], {
        cwd: fx.repo,
        encoding: "utf8",
      }).trim();
      execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fx.repo });
      execFileSync("git", ["reset", "--hard", "-q", oldSha], { cwd: fx.repo });
      execFileSync("git", ["update-ref", "refs/remotes/origin/main", oldSha], { cwd: fx.repo });
      return { oldSha, newSha, newDate };
    }

    it("fetches origin/main when --ref main is passed even if local main is behind", () => {
      const env = fx.installFakes('{"ok":true}');
      const { newSha, newDate } = advanceOriginBehindLocal();

      const result = spawnSync(process.execPath, [...fx.deployArgs(), "--ref", "main"], {
        env,
        encoding: "utf8",
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(newSha.slice(0, 8));
      expect(result.stdout).toContain(newDate);
      expect(result.stdout).toContain("latest release subject");
      const current = readlinkSync(join(fx.remoteRoot, "current"));
      expect(existsSync(join(current, "step2.txt"))).toBe(true);
      expect(readFileSync(fx.logFile, "utf8")).toContain(`commits/${newSha}/check-runs`);
    });

    it("refuses a commit behind origin/main until --allow-older is passed", () => {
      const env = fx.installFakes('{"ok":true}');
      const { oldSha } = advanceOriginBehindLocal();

      const refused = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("2 commits behind origin/main");
      expect(refused.stderr).toContain("--ref main");
      expect(refused.stderr).toContain("--allow-older");
      expect(readlinkSync(join(fx.remoteRoot, "current"))).toBe(fx.prevRelease);
      expect(existsSync(fx.logFile)).toBe(false);
      expect(existsSync(join(fx.remoteRoot, "staging"))).toBe(false);

      const allowed = spawnSync(
        process.execPath,
        [...fx.deployArgs(), "--ref", oldSha, "--allow-older"],
        { env, encoding: "utf8" },
      );
      expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
      expect(allowed.stderr).toContain("2 commits behind origin/main");
      const current = readlinkSync(join(fx.remoteRoot, "current"));
      expect(current).not.toBe(fx.prevRelease);
      expect(existsSync(join(current, "step2.txt"))).toBe(false);
      expect(readFileSync(fx.logFile, "utf8")).toContain(`commits/${oldSha}/check-runs`);
    });

    it("refuses an unmerged branch even with --allow-older, and deploys only with --allow-unmerged", () => {
      const env = fx.installFakes('{"ok":true}');
      execFileSync("git", ["checkout", "-q", "-b", "feature"], { cwd: fx.repo });
      const featureSha = commitFile("feature.txt", "wip\n", "unmerged feature");

      const refused = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("is not on origin/main");
      expect(refused.stderr).toContain("--ref main");
      expect(refused.stderr).toContain("--allow-unmerged");
      expect(readlinkSync(join(fx.remoteRoot, "current"))).toBe(fx.prevRelease);
      expect(existsSync(fx.logFile)).toBe(false);

      const stillRefused = spawnSync(process.execPath, [...fx.deployArgs(), "--allow-older"], {
        env,
        encoding: "utf8",
      });
      expect(stillRefused.status).toBe(1);
      expect(stillRefused.stderr).toContain("is not on origin/main");
      expect(stillRefused.stderr).toContain("--allow-unmerged");
      expect(existsSync(fx.logFile)).toBe(false);

      const allowed = spawnSync(process.execPath, [...fx.deployArgs(), "--allow-unmerged"], {
        env,
        encoding: "utf8",
      });
      expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
      expect(allowed.stderr).toContain("--allow-unmerged");
      const current = readlinkSync(join(fx.remoteRoot, "current"));
      expect(existsSync(join(current, "feature.txt"))).toBe(true);
      expect(readFileSync(fx.logFile, "utf8")).toContain(`commits/${featureSha}/check-runs`);
    });

    it("stops with the git error when fetching origin main fails unless --allow-unmerged is passed", () => {
      const env = fx.installFakes('{"ok":true}');
      execFileSync("git", ["remote", "set-url", "origin", join(fx.tmp, "missing-origin.git")], {
        cwd: fx.repo,
      });

      const refused = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("Could not fetch origin main");
      expect(refused.stderr).toContain("missing-origin.git");
      expect(refused.stderr).toContain("--allow-unmerged");
      expect(readlinkSync(join(fx.remoteRoot, "current"))).toBe(fx.prevRelease);
      expect(existsSync(fx.logFile)).toBe(false);

      const allowed = spawnSync(process.execPath, [...fx.deployArgs(), "--allow-unmerged"], {
        env,
        encoding: "utf8",
      });
      expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
      expect(allowed.stderr).toContain("--allow-unmerged");
    });

    it("prints the same findings in --dry-run while exiting 0 and touching nothing remote", () => {
      const env = fx.installFakes('{"ok":true}');
      const { newSha, newDate } = advanceOriginBehindLocal();

      // --ref main behind local main: resolves origin/main and prints short SHA, date, subject.
      const mainDry = spawnSync(
        process.execPath,
        [
          DEPLOY_SCRIPT,
          "--repo",
          fx.repo,
          "--remote-root",
          fx.remoteRoot,
          "--ref",
          "main",
          "--dry-run",
        ],
        { env, encoding: "utf8" },
      );
      expect(mainDry.status, mainDry.stderr).toBe(0);
      expect(mainDry.stdout).toContain(newSha.slice(0, 8));
      expect(mainDry.stdout).toContain(newDate);
      expect(mainDry.stdout).toContain("latest release subject");
      expect(mainDry.stdout).toContain(`Dry run: would deploy ${newSha}`);

      // HEAD behind origin/main: prints behind finding and exits 0.
      const behindDry = spawnSync(
        process.execPath,
        [DEPLOY_SCRIPT, "--repo", fx.repo, "--remote-root", fx.remoteRoot, "--dry-run"],
        { env, encoding: "utf8" },
      );
      expect(behindDry.status).toBe(0);
      expect(behindDry.stderr).toContain("2 commits behind origin/main");
      expect(behindDry.stderr).toContain("--allow-older");
      expect(behindDry.stdout).toContain("Dry run: would deploy");

      // Unmerged branch: prints not on origin/main finding and exits 0.
      execFileSync("git", ["checkout", "-q", "-b", "unmerged-dry"], { cwd: fx.repo });
      commitFile("dry.txt", "x\n", "dry branch");
      const unmergedDry = spawnSync(
        process.execPath,
        [DEPLOY_SCRIPT, "--repo", fx.repo, "--remote-root", fx.remoteRoot, "--dry-run"],
        { env, encoding: "utf8" },
      );
      expect(unmergedDry.status).toBe(0);
      expect(unmergedDry.stderr).toContain("is not on origin/main");
      expect(unmergedDry.stderr).toContain("--allow-unmerged");
      expect(unmergedDry.stdout).toContain("Dry run: would deploy");

      // Broken origin fetch: prints fetch failure finding and exits 0.
      execFileSync("git", ["remote", "set-url", "origin", join(fx.tmp, "missing-origin.git")], {
        cwd: fx.repo,
      });
      const fetchDry = spawnSync(
        process.execPath,
        [DEPLOY_SCRIPT, "--repo", fx.repo, "--remote-root", fx.remoteRoot, "--dry-run"],
        { env, encoding: "utf8" },
      );
      expect(fetchDry.status).toBe(0);
      expect(fetchDry.stderr).toContain("Could not fetch origin main");
      expect(fetchDry.stderr).toContain("--allow-unmerged");
      expect(fetchDry.stdout).toContain("Dry run: would deploy");

      expect(readlinkSync(join(fx.remoteRoot, "current"))).toBe(fx.prevRelease);
      expect(existsSync(fx.logFile)).toBe(false);
      expect(existsSync(join(fx.remoteRoot, "staging"))).toBe(false);
    });
  });

  it("does not swap, restart, or keep the release when the Bun check fails", () => {
    const env = { ...fx.installFakes('{"ok":true}'), FAIL_BUN_CHECK: "1" };
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
    expect(fx.restartCount()).toBe(0);
    expect(readdirSync(join(fx.remoteRoot, "releases"))).toEqual(["release-prev"]);
    expect(readdirSync(join(fx.remoteRoot, "staging"))).toEqual([]);
  });

  it("stops before the swap when an assistant account may not run the incoming Bun", () => {
    const env = fx.installFakes('{"ok":true}');
    mkdirSync(join(fx.remoteRoot, "shared"));
    writeFileSync(
      join(fx.remoteRoot, "shared", "app.env"),
      "WILDBOTS_SHARED_OS_USER=wb-shared\nWILDBOTS_MEMBER_OS_USERS=a@example.test=wb-a, b@example.test=wb-b\n",
    );
    // Sudo refuses whichever account is named in SUDO_REFUSES, as for a Bun with no rule.
    makeExecutable(
      join(fx.binDir, "sudo"),
      `#!/usr/bin/env bash
echo "sudo $*" >> ${shQuote(fx.logFile)}
[ "$3" != "\${SUDO_REFUSES:-}" ]
`,
    );
    const refused = spawnSync(process.execPath, fx.deployArgs(), {
      env: { ...env, SUDO_REFUSES: "wb-b" },
      encoding: "utf8",
    });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("cannot run Bun 9.9.9 as wb-b");
    expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
    expect(readdirSync(join(fx.remoteRoot, "releases"))).toEqual(["release-prev"]);
    expect(readFileSync(fx.logFile, "utf8")).not.toContain("restart");

    const allowed = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
    const calls = readFileSync(fx.logFile, "utf8");
    for (const account of ["wb-shared", "wb-a", "wb-b"])
      expect(calls).toContain(`sudo -n -u ${account} -- ${realpathSync(fx.pinnedBun)} -e 0`);
  });

  it("gives two deploys of the same commit separate releases", () => {
    const env = fx.installFakes('{"ok":true}');
    for (let i = 0; i < 2; i++) {
      const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
    const made = readdirSync(join(fx.remoteRoot, "releases")).filter(
      (name) => name !== "release-prev",
    );
    expect(new Set(made).size).toBe(2);
    expect(made.map((name) => join(fx.remoteRoot, "releases", name))).toContain(
      readlinkSync(join(fx.remoteRoot, "current")),
    );
  });

  it("refuses to build with a Bun from PATH when the pinned Bun is not installed under runtime", () => {
    const env = fx.installFakes('{"ok":true}');
    rmSync(fx.pinnedBun);
    makeExecutable(join(fx.binDir, "bun"), "#!/usr/bin/env bash\necho 9.9.9\n");
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Bun 9.9.9 is not installed at ${fx.pinnedBun}`);
    expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
    expect(readdirSync(join(fx.remoteRoot, "releases"))).toEqual(["release-prev"]);
  });

  it("rejects --keep-releases below two", () => {
    const result = spawnSync(process.execPath, [DEPLOY_SCRIPT, "--keep-releases", "1"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
  });

  it("rejects unsafe --host and --remote-root values before invoking ssh or scp", () => {
    const badHost = spawnSync(process.execPath, [DEPLOY_SCRIPT, "--host=-oProxyCommand=bad"], {
      encoding: "utf8",
    });
    expect(badHost.status).toBe(2);
    expect(badHost.stderr).toContain("--host");

    const badRoot = spawnSync(process.execPath, [DEPLOY_SCRIPT, "--remote-root", "relative/path"], {
      encoding: "utf8",
    });
    expect(badRoot.status).toBe(2);
    expect(badRoot.stderr).toContain("--remote-root");

    const metacharRoot = spawnSync(
      process.execPath,
      [DEPLOY_SCRIPT, "--remote-root", "/tmp/a;rm"],
      {
        encoding: "utf8",
      },
    );
    expect(metacharRoot.status).toBe(2);
    expect(metacharRoot.stderr).toContain("--remote-root");
  });

  it("rejects a wait that is not a whole number of seconds", () => {
    const result = spawnSync(process.execPath, [DEPLOY_SCRIPT, "--wait-for-replies", "soon"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
  });

  it("ignores broken symlinks and non-directories while pruning old releases", () => {
    const env = fx.installFakes('{"ok":true}');
    const oldDir = join(fx.remoteRoot, "releases", "release-old-1");
    mkdirSync(oldDir, { recursive: true });
    execFileSync("touch", ["-t", "202001010000", oldDir]);
    symlinkSync(join(fx.tmp, "does-not-exist"), join(fx.remoteRoot, "releases", "broken-link"));
    symlinkSync(fx.prevRelease, join(fx.remoteRoot, "releases", "alias-link"));
    writeFileSync(join(fx.remoteRoot, "releases", "README.txt"), "note\n", "utf8");

    const result = spawnSync(process.execPath, [...fx.deployArgs(), "--keep-releases", "2"], {
      env,
      encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const remaining = readdirSync(join(fx.remoteRoot, "releases")).sort();
    expect(remaining).toContain("release-prev");
    expect(remaining).toContain("broken-link");
    expect(remaining).toContain("alias-link");
    expect(remaining).toContain("README.txt");
    expect(remaining).not.toContain("release-old-1");
  });

  it("prefers the Node binary matching .node-version under runtime/ without hardcoding node-v26*", () => {
    writeFileSync(join(fx.repo, ".node-version"), "28.1.0\n", "utf8");
    execFileSync("git", ["add", ".node-version"], { cwd: fx.repo });
    execFileSync("git", ["commit", "-q", "-m", "add node-version"], { cwd: fx.repo });
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fx.repo });

    const realNode = process.execPath;
    const node28Bin = join(fx.remoteRoot, "runtime", "node-v28.1.0", "bin");
    const node24Bin = join(fx.remoteRoot, "runtime", "node-v24.0.0", "bin");
    mkdirSync(node28Bin, { recursive: true });
    mkdirSync(node24Bin, { recursive: true });
    makeExecutable(
      join(node28Bin, "node"),
      `#!/usr/bin/env bash
echo "node-28" >> ${shQuote(fx.logFile)}
exec ${shQuote(realNode)} "$@"
`,
    );
    makeExecutable(
      join(node24Bin, "node"),
      `#!/usr/bin/env bash
echo "node-24" >> ${shQuote(fx.logFile)}
exec ${shQuote(realNode)} "$@"
`,
    );

    const env = fx.installFakes('{"ok":true}');
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const calls = readFileSync(fx.logFile, "utf8");
    expect(calls).toContain("node-28");
    expect(calls).not.toContain("node-24");
  });

  it("refuses to run while another deploy holds the host lock, leaving the live release alone", () => {
    const env = fx.installFakes('{"ok":true}');
    // Another deploy holds the lock for the length of this one.
    const holder = spawn("flock", [join(fx.remoteRoot, "deploy.lock"), "sleep", "30"], {
      stdio: "ignore",
    });
    try {
      const lock = join(fx.remoteRoot, "deploy.lock");
      const waitHeld =
        'for _ in $(seq 50); do flock -n "$1" true || exit 0; sleep 0.1; done; exit 1';
      execFileSync("bash", ["-c", waitHeld, "_", lock]);
      const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Another deploy is running on this host");
      expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
      expect(readdirSync(join(fx.remoteRoot, "releases"))).toEqual(["release-prev"]);
      expect(readdirSync(join(fx.remoteRoot, "staging"))).toEqual([]);
      expect(existsSync(fx.logFile) ? fx.restartCount() : 0).toBe(0);
    } finally {
      holder.kill();
    }
  });

  it("does not let a child a build step left behind hold the lock against the next deploy", () => {
    const env = { ...fx.installFakes('{"ok":true}'), LEAVE_CHILD: "1" };
    const children = join(fx.tmp, "children");
    try {
      for (let i = 0; i < 2; i++) {
        const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
        expect(result.status, result.stdout + result.stderr).toBe(0);
      }
    } finally {
      if (existsSync(children))
        for (const pid of readFileSync(children, "utf8").split("\n").filter(Boolean))
          spawnSync("kill", [pid]);
    }
  });

  it("cleans up the staged tarball on any pre-script SSH failure, not just exit 75", () => {
    const env = fx.installFakes('{"ok":true}');
    // Fail the remote lock command with exit 127 (e.g. flock missing on remote host).
    makeExecutable(
      join(fx.binDir, "flock"),
      `#!/usr/bin/env bash
echo "flock unavailable" >&2
exit 127
`,
    );
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(127);
    expect(readdirSync(join(fx.remoteRoot, "staging"))).toEqual([]);
  });

  it("cleans up a partially staged tarball if scp fails", () => {
    const env = fx.installFakes('{"ok":true}');
    makeExecutable(
      join(fx.binDir, "scp"),
      `#!/usr/bin/env bash
dst="\${@: -1:1}"
printf 'partial' > "\${dst#*:}"
echo "scp connection reset" >&2
exit 1
`,
    );
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(readdirSync(join(fx.remoteRoot, "staging"))).toEqual([]);
  });

  it("parses app.env safely with parseEnv, resolves relative paths against PREV, and aborts pre-swap on backup failure", () => {
    const env = fx.installFakes('{"ok":true}');
    const sharedDir = join(fx.remoteRoot, "shared");
    const toolsDir = join(fx.prevRelease, ".agents", "tools");
    mkdirSync(sharedDir, { recursive: true });
    mkdirSync(toolsDir, { recursive: true });
    const marker = join(fx.tmp, "shell-executed");
    const backupLog = join(fx.tmp, "backup-args.json");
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

    const args = fx.deployArgs().filter((arg) => arg !== "--skip-backup");
    const okResult = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    expect(okResult.status, okResult.stdout + okResult.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(JSON.parse(readFileSync(backupLog, "utf8"))).toEqual([
      join(realpathSync(fx.prevRelease), "data", "app.sqlite"),
      join(realpathSync(fx.prevRelease), "backups"),
    ]);

    const failEnv = { ...env, FAIL_BACKUP: "1" };
    const swappedToolsDir = join(realpathSync(join(fx.remoteRoot, "current")), ".agents", "tools");
    mkdirSync(swappedToolsDir, { recursive: true });
    writeFileSync(
      join(swappedToolsDir, "backup-app.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(backupLog)}, JSON.stringify(process.argv.slice(2)));
process.exit(process.env.FAIL_BACKUP ? 1 : 0);
`,
      "utf8",
    );
    const beforeReleases = readdirSync(join(fx.remoteRoot, "releases")).sort();
    const beforeCurrent = readlinkSync(join(fx.remoteRoot, "current"));
    const failResult = spawnSync(process.execPath, args, { env: failEnv, encoding: "utf8" });
    expect(failResult.status).not.toBe(0);
    expect(readlinkSync(join(fx.remoteRoot, "current"))).toBe(beforeCurrent);
    expect(readdirSync(join(fx.remoteRoot, "releases")).sort()).toEqual(beforeReleases);
  });

  it("takes the pre-deploy copy with the incoming release's tool, apart from daily history", () => {
    mkdirSync(join(fx.repo, ".agents", "tools"), { recursive: true });
    for (const name of ["backup-app.mjs", "backup-lib.mjs", "backup-name.mjs"])
      copyFileSync(
        join(REPO_ROOT, ".agents", "tools", name),
        join(fx.repo, ".agents", "tools", name),
      );
    execFileSync("git", ["add", "."], { cwd: fx.repo });
    execFileSync("git", ["commit", "-q", "-m", "tools"], { cwd: fx.repo });
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fx.repo });
    const env = fx.installFakes('{"ok":true}');
    fx.runningWork(0);
    const args = fx.deployArgs().filter((arg) => arg !== "--skip-backup");
    const result = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readdirSync(join(fx.remoteRoot, "backups", "predeploy"))).toHaveLength(1);
    expect(readdirSync(join(fx.remoteRoot, "backups", "daily"))).toEqual([]);
  });
});
