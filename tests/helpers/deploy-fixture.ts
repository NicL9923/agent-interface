/** Shared temp-repo and fake-CLI fixtures for scripts/deploy.ts tests. */

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const DEPLOY_SCRIPT = join(REPO_ROOT, "scripts", "deploy.ts");

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function makeExecutable(path: string, content: string): void {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

export type DeployRepoTemplate = {
  repo: string;
  originDir: string;
  cleanup: () => void;
};

/** Initialize one source repository and bare origin to copy into each test's temp directory. */
export function createDeployRepoTemplate(): DeployRepoTemplate {
  const root = mkdtempSync(join(tmpdir(), "wildbots-deploy-tpl-"));
  const repo = join(root, "repo");
  const originDir = join(root, "origin.git");
  mkdirSync(repo);
  mkdirSync(originDir);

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
  copyFileSync(join(REPO_ROOT, "scripts", "bun-launch.sh"), join(repo, "scripts", "bun-launch.sh"));
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", originDir], { cwd: repo });
  execFileSync("git", ["push", "-q", "-u", "origin", "main"], { cwd: repo });

  return {
    repo,
    originDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export type DeployFixture = {
  tmp: string;
  binDir: string;
  repo: string;
  originDir: string;
  remoteRoot: string;
  logFile: string;
  prevRelease: string;
  pinnedBun: string;
  cleanup: () => void;
  installGh: () => void;
  installFakes: (healthBody?: string) => NodeJS.ProcessEnv;
  deployFlags: () => string[];
  deployArgs: () => string[];
  restartCount: () => number;
  runningWork: (running: number) => string;
};

export function createDeployFixture(template: DeployRepoTemplate): DeployFixture {
  const tmp = mkdtempSync(join(tmpdir(), "wildbots-deploy-test-"));
  const binDir = join(tmp, "bin");
  const repo = join(tmp, "repo");
  const originDir = join(tmp, "origin.git");
  const remoteRoot = join(tmp, "remote");
  const logFile = join(tmp, "calls.log");
  mkdirSync(binDir);
  mkdirSync(remoteRoot);

  cpSync(template.repo, repo, { recursive: true });
  cpSync(template.originDir, originDir, { recursive: true });
  const gitConfigPath = join(repo, ".git", "config");
  writeFileSync(
    gitConfigPath,
    readFileSync(gitConfigPath, "utf8").replaceAll(template.originDir, originDir),
    "utf8",
  );

  const pinnedBun = join(remoteRoot, "runtime", "bun-v9.9.9", "bun");
  const prevRelease = join(remoteRoot, "releases", "release-prev");
  mkdirSync(join(prevRelease, "dist", "client", "assets"), { recursive: true });
  symlinkSync(prevRelease, join(remoteRoot, "current"));

  /** A `gh` that logs its arguments and answers with GH_CHECK_RUNS, by default one passing run. */
  function installGh() {
    makeExecutable(
      join(binDir, "gh"),
      `#!/usr/bin/env bash
echo "gh $*" >> ${shQuote(logFile)}
if [ -n "\${GH_FAILS:-}" ]; then
  echo "gh: Not Found (HTTP 404)" >&2
  exit 1
fi
DEFAULT_RUNS='[{"id":1,"status":"completed","conclusion":"success","app":{"slug":"github-actions"}}]'
printf '{"check_runs":%s}\n' "\${GH_CHECK_RUNS:-$DEFAULT_RUNS}"
`,
    );
  }

  function installFakes(healthBody = '{"ok":true}'): NodeJS.ProcessEnv {
    installGh();
    makeExecutable(
      join(binDir, "scp"),
      `#!/usr/bin/env bash
src="\${@: -2:1}"
dst="\${@: -1:1}"
cp -- "$src" "\${dst#*:}"
`,
    );
    makeExecutable(
      join(binDir, "ssh"),
      `#!/usr/bin/env bash
if [ "\${1:-}" = "--" ]; then shift; fi
shift
unset SSH_CONNECTION SSH_CLIENT SSH2_CLIENT BASH_ENV
export PATH=${shQuote(binDir)}:"$PATH"
IFS=' '
cmd="$*"
unset IFS
exec bash --norc -c "$cmd"
`,
    );
    makeExecutable(
      join(binDir, "pnpm"),
      `#!/usr/bin/env bash
echo "pnpm $*" >> ${shQuote(logFile)}
mkdir -p dist/client/assets
# A build step that leaves a background child behind, holding whatever descriptors it inherited.
if [ -n "\${LEAVE_CHILD:-}" ] && [ "$1" = install ]; then
  sleep 30 >/dev/null 2>&1 &
  echo $! >> ${shQuote(join(tmp, "children"))}
fi
`,
    );
    mkdirSync(join(remoteRoot, "runtime", "bun-v9.9.9"), { recursive: true });
    makeExecutable(pinnedBun, "#!/usr/bin/env bash\necho 9.9.9\n");
    // The first restart fails when FAIL_FIRST_RESTART is set; later ones pass.
    makeExecutable(
      join(binDir, "systemctl"),
      `#!/usr/bin/env bash
echo "systemctl $*" >> ${shQuote(logFile)}
if [ -n "\${FAIL_FIRST_RESTART:-}" ] && [ ! -e ${shQuote(join(tmp, "restarted"))} ]; then
  touch ${shQuote(join(tmp, "restarted"))}
  exit 1
fi
`,
    );
    // Healthy only while the previous release is current, unless HEALTH_AFTER_ROLLBACK is unset.
    makeExecutable(
      join(binDir, "curl"),
      `#!/usr/bin/env bash
if [ "\${HEALTH_AFTER_ROLLBACK:-}" = "1" ] && [ "$(readlink -f ${shQuote(join(remoteRoot, "current"))})" = "$(readlink -f ${shQuote(prevRelease)})" ]; then
  printf '%s' '{"ok":true}'
else
  printf '%s' ${shQuote(healthBody)}
fi
`,
    );
    return {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      CALLS_LOG: logFile,
    };
  }

  const deployFlags = () => [
    "--repo",
    repo,
    "--host",
    "fake-host",
    "--remote-root",
    remoteRoot,
    "--skip-backup",
  ];
  const deployArgs = () => [DEPLOY_SCRIPT, ...deployFlags()];

  const restartCount = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("systemctl --user restart")).length;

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

  return {
    tmp,
    binDir,
    repo,
    originDir,
    remoteRoot,
    logFile,
    prevRelease,
    pinnedBun,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
    installGh,
    installFakes,
    deployFlags,
    deployArgs,
    restartCount,
    runningWork,
  };
}
