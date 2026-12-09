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
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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
  let remoteRoot: string;
  let logFile: string;
  let prevRelease: string;
  let pinnedBun: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "wildbots-deploy-test-"));
    binDir = join(tmp, "bin");
    repo = join(tmp, "repo");
    remoteRoot = join(tmp, "remote");
    logFile = join(tmp, "calls.log");
    mkdirSync(binDir);
    mkdirSync(repo);
    mkdirSync(remoteRoot);

    execFileSync("git", ["init", "-q"], { cwd: repo });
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

    pinnedBun = join(remoteRoot, "runtime", "bun-v9.9.9", "bun");
    prevRelease = join(remoteRoot, "releases", "release-prev");
    mkdirSync(join(prevRelease, "dist", "client", "assets"), { recursive: true });
    symlinkSync(prevRelease, join(remoteRoot, "current"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function installFakes(healthBody = '{"ok":true}'): NodeJS.ProcessEnv {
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
const rest = process.argv.slice(3);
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
});
