/** Tests for scripts/deploy.ts: reply wait, rollback, cleanup, and interrupted remote scripts. */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRemoteScript } from "../scripts/deploy.js";
import {
  createDeployFixture,
  createDeployRepoTemplate,
  makeExecutable,
  shQuote,
  type DeployFixture,
  type DeployRepoTemplate,
} from "./helpers/deploy-fixture.js";

describe("scripts/deploy.ts lifecycle", () => {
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

  it("rolls back automatically when health check fails and reports a rollback that is not healthy", () => {
    const env = fx.installFakes('{"ok":false}');
    makeExecutable(join(fx.binDir, "sleep"), "#!/usr/bin/env bash\nexit 0\n");
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("rolling back");
    expect(result.stderr).toContain("did not pass its health check");
    expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
    expect(fx.restartCount()).toBe(2);
  });

  it("rolls back when the restart itself fails, instead of leaving the broken release live", () => {
    const env = { ...fx.installFakes('{"ok":true}'), FAIL_FIRST_RESTART: "1" };
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("rolling back");
    expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
    expect(fx.restartCount()).toBe(2);
  });

  it("exits 1 and removes the failed release directory when the rolled back release is healthy again", () => {
    const env = { ...fx.installFakes('{"ok":false}'), HEALTH_AFTER_ROLLBACK: "1" };
    makeExecutable(join(fx.binDir, "sleep"), "#!/usr/bin/env bash\nexit 0\n");
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Health check passed");
    expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
    expect(readdirSync(join(fx.remoteRoot, "releases"))).toEqual(["release-prev"]);
    expect(readdirSync(fx.remoteRoot)).not.toContain("current.next");
    expect(readdirSync(fx.remoteRoot)).not.toContain("current.rollback");
  });

  it("cleans up current.next and the staged release if the swap itself fails", () => {
    const env = fx.installFakes('{"ok":true}');
    const realMv = execFileSync("which", ["mv"], { encoding: "utf8" }).trim();
    makeExecutable(
      join(fx.binDir, "mv"),
      `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == */current.next ]]; then
    echo "simulated mv failure" >&2
    exit 1
  fi
done
exec ${shQuote(realMv)} "$@"
`,
    );
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
    expect(readdirSync(join(fx.remoteRoot, "releases"))).toEqual(["release-prev"]);
    expect(readdirSync(fx.remoteRoot)).not.toContain("current.next");
    expect(fx.restartCount()).toBe(0);
  });

  it("warns that the restart interrupts replies in progress, and deploys", () => {
    const env = fx.installFakes('{"ok":true}');
    fx.runningWork(2);
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("will interrupt 2 reply or routine run(s)");
    expect(fx.restartCount()).toBe(1);
  });

  it("says nothing when no reply is running and asks sudo nothing without separate assistant accounts", () => {
    const env = fx.installFakes('{"ok":true}');
    fx.runningWork(0);
    makeExecutable(join(fx.binDir, "sudo"), "#!/usr/bin/env bash\nexit 1\n");
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).not.toContain("interrupt");
  });

  it("waits for replies to finish when asked, then deploys", () => {
    const env = fx.installFakes('{"ok":true}');
    const database = fx.runningWork(1);
    // The wait's first sleep is when the reply finishes.
    makeExecutable(
      join(fx.binDir, "sleep"),
      `#!/usr/bin/env node
const { DatabaseSync } = require("node:sqlite");
new DatabaseSync(${JSON.stringify(database)}).exec("DELETE FROM native_routine_runs");
`,
    );
    const result = spawnSync(process.execPath, [...fx.deployArgs(), "--wait-for-replies", "60"], {
      env,
      encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Waiting for 1 reply");
    expect(fx.restartCount()).toBe(1);
  });

  it("rechecks after the pre-deploy backup and aborts without swapping if work started during it", () => {
    mkdirSync(join(fx.repo, ".agents", "tools"), { recursive: true });
    writeFileSync(
      join(fx.repo, ".agents", "tools", "backup-app.mjs"),
      `import { DatabaseSync } from "node:sqlite";
const [dbPath] = process.argv.slice(2);
new DatabaseSync(dbPath).exec("UPDATE bot_queue SET status = 'running' WHERE status = 'queued'");
`,
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: fx.repo });
    execFileSync("git", ["commit", "-q", "-m", "fake backup"], { cwd: fx.repo });
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fx.repo });

    const env = fx.installFakes('{"ok":true}');
    fx.runningWork(0);
    const args = fx.deployArgs().filter((arg) => arg !== "--skip-backup");
    const result = spawnSync(process.execPath, [...args, "--wait-for-replies", "1"], {
      env,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("nothing was changed");
    expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
    const calls = existsSync(fx.logFile) ? readFileSync(fx.logFile, "utf8") : "";
    expect(calls).not.toContain("restart");
  });

  it("changes nothing when replies outlast the wait", () => {
    const env = fx.installFakes('{"ok":true}');
    fx.runningWork(1);
    const realSleep = execFileSync("which", ["sleep"], { encoding: "utf8" }).trim();
    makeExecutable(
      join(fx.binDir, "sleep"),
      `#!/usr/bin/env bash
echo "sleep $*" >> ${shQuote(fx.logFile)}
exec ${shQuote(realSleep)} "$@"
`,
    );
    const result = spawnSync(process.execPath, [...fx.deployArgs(), "--wait-for-replies", "1"], {
      env,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("nothing was changed");
    expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
    expect(readdirSync(join(fx.remoteRoot, "releases"))).toEqual(["release-prev"]);
    const calls = existsSync(fx.logFile) ? readFileSync(fx.logFile, "utf8") : "";
    expect(calls).not.toContain("restart");
    expect(calls).not.toContain("sleep 5");
  });

  it("deploys with a warning when it cannot check for replies, unless asked to wait", () => {
    const env = fx.installFakes('{"ok":true}');
    writeFileSync(fx.runningWork(0), "not a database");
    const waiting = spawnSync(process.execPath, [...fx.deployArgs(), "--wait-for-replies", "60"], {
      env,
      encoding: "utf8",
    });
    expect(waiting.status).toBe(1);
    expect(waiting.stderr).toContain("nothing was changed");
    expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
    const result = spawnSync(process.execPath, fx.deployArgs(), { env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("could not check for replies");
  });

  describe("an interrupted remote script", () => {
    /**
     * The generated script itself, under fakes that signal it. `hooks` are lines of bash, each run
     * from inside one of the fake tools. "$SCRIPT" is the script's shell, which leads its own
     * process group, so `-$SCRIPT` signals everything it started, as closing a session does.
     */
    function start(hooks: { health?: string; build?: string; swap?: string; restart?: string }) {
      const env = fx.installFakes();
      const current = shQuote(join(fx.remoteRoot, "current"));
      const previous = shQuote(fx.prevRelease);
      const realMv = execFileSync("which", ["mv"], { encoding: "utf8" }).trim();
      const fake = (name: string, body: string) =>
        makeExecutable(join(fx.binDir, name), `#!/usr/bin/env bash\n${body}\n`);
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
        `echo "systemctl $*" >> ${shQuote(fx.logFile)}
if [ ${current} -ef ${previous} ]; then
  :
  ${hooks.restart ?? ""}
fi`,
      );
      fake("pnpm", `mkdir -p dist/client/assets\n${hooks.build ?? ""}`);
      fake(
        "mv",
        `${shQuote(realMv)} "$@"
case "$*" in *current.next*)
  :
  ${hooks.swap ?? ""}
;; esac`,
      );
      const staging = join(fx.remoteRoot, "staging");
      mkdirSync(staging);
      const tarballRemote = join(staging, "release.tar.gz");
      execFileSync("git", ["archive", "--format=tar.gz", "-o", tarballRemote, "HEAD"], {
        cwd: fx.repo,
      });
      const script = buildRemoteScript({
        remoteRoot: fx.remoteRoot,
        releaseName: "release-next",
        tarballRemote,
        service: "agent-interface.service",
        healthUrl: "http://127.0.0.1:1/health",
        skipBackup: true,
        keepReleases: 5,
        waitForRepliesSeconds: 0,
      });
      const child = spawn("bash", ["--norc", "-c", "export SCRIPT=$$; exec bash -s"], {
        env: { ...env, HOME: fx.tmp },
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
    const next = () => join(fx.remoteRoot, "releases", "release-next");
    const expectRolledBack = () => {
      expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
      expect(readdirSync(join(fx.remoteRoot, "releases"))).toEqual(["release-prev"]);
      expect(readdirSync(fx.remoteRoot)).not.toContain("current.rollback");
      // The new release's one start, and one rollback.
      expect(fx.restartCount()).toBe(2);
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
      expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
      expect(readdirSync(join(fx.remoteRoot, "releases"))).toEqual(["release-prev"]);
      expect(fx.restartCount()).toBe(1);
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
      expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(fx.prevRelease));
      expect(readdirSync(join(fx.remoteRoot, "releases"))).toEqual(["release-prev"]);
      expect(existsSync(fx.logFile)).toBe(false);
    });

    it("keeps a release that passed its health check, whatever arrives afterwards", async () => {
      // The pruning step is the first thing after the check.
      makeExecutable(
        join(fx.binDir, "node"),
        `#!/usr/bin/env bash
if [ "$1" = - ]; then kill -TERM "$SCRIPT"; fi
exec ${shQuote(process.execPath)} "$@"
`,
      );
      const run = start({ health: `echo '{"ok":true}'; exit 0` });
      const { status, output } = await run.done;
      expect(output).toContain("Health check passed");
      expect(status, output).toBe(143);
      expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(next()));
      expect(fx.restartCount()).toBe(1);
    });

    /** A lost SSH session sends no signal to the remote script: its next write fails. */
    async function loseConnection(healthy: boolean) {
      const waiting = join(fx.tmp, "waiting");
      const resume = join(fx.tmp, "resume");
      execFileSync("mkfifo", [resume]);
      const run = start({
        health: `if [ ! -e ${shQuote(waiting)} ]; then touch ${shQuote(waiting)}; read -r _ < ${shQuote(resume)}; fi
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
      expect(realpathSync(join(fx.remoteRoot, "current"))).toBe(realpathSync(next()));
      expect(fx.restartCount()).toBe(1);
    });
  });
});
