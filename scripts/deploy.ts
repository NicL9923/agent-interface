#!/usr/bin/env node
/** Deploy WildBots to a Linux host with atomic release swap and automatic rollback. */

import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_HOST = "hermes-prod";
export const DEFAULT_REMOTE_ROOT = "/home/nicolas/.local/share/agent-interface";
export const DEFAULT_SERVICE = "agent-interface.service";
export const DEFAULT_HEALTH_URL = "http://127.0.0.1:3000/api/health/ready";
/** The summary job of .github/workflows/checks.yml, which fails when any check it ran failed. */
export const REQUIRED_CHECK = "Required checks";
/** flock's exit status when another deploy holds the host lock. */
const LOCK_BUSY = 75;

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export type ResolvedCommit = {
  sha: string;
  short: string;
  date: string;
  subject: string;
};

export function resolveCommit(ref: string, repo: string): ResolvedCommit {
  const output = execFileSync(
    "git",
    [
      "show",
      "-s",
      "--no-show-signature",
      "--format=%H%x00%cI%x00%s",
      "--end-of-options",
      `${ref}^{commit}`,
    ],
    { cwd: repo, encoding: "utf8" },
  ).trimEnd();
  const [sha, date, subject] = output.split("\0");
  if (!sha || !date || subject === undefined) {
    throw new Error(`Unexpected git show output for ${ref}: ${output}`);
  }
  return { sha, short: sha.slice(0, 8), date, subject };
}

export function fetchOriginMain(repo: string): string | null {
  try {
    execFileSync(
      "git",
      ["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"],
      {
        cwd: repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      },
    );
    return null;
  } catch (error) {
    const { stderr, message } = error as Error & { stderr?: string };
    return stderr?.trim() || message;
  }
}

export function checkOriginMain(
  sha: string,
  short: string,
  repo: string,
  allowOlder: boolean,
): { problem: string | null; warning: string | null } {
  const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", sha, "origin/main"], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (ancestor.status !== 0) {
    if (ancestor.status === 1) {
      return {
        problem:
          `Commit ${short} is not on origin/main.\n` +
          "Nothing was changed. Merge it into main (or pass --ref main), or pass --allow-unmerged to deploy it anyway.",
        warning: null,
      };
    }
    const reason = ancestor.stderr?.trim() || ancestor.error?.message || "git merge-base failed";
    return {
      problem:
        `Could not compare ${short} with origin/main: ${reason}\n` +
        "Nothing was changed. Pass --allow-unmerged to skip the origin/main check.",
      warning: null,
    };
  }
  const behind = Number(
    execFileSync("git", ["rev-list", "--count", `${sha}..origin/main`], {
      cwd: repo,
      encoding: "utf8",
    }).trim(),
  );
  if (behind > 0) {
    const label = `${behind} ${behind === 1 ? "commit" : "commits"}`;
    if (allowOlder) {
      return {
        problem: null,
        warning: `Warning: deploying ${short}, ${label} behind origin/main (--allow-older).`,
      };
    }
    return {
      problem:
        `Commit ${short} is ${label} behind origin/main.\n` +
        "Nothing was changed. Pass --ref main to deploy the latest origin/main, or --allow-older to deploy an earlier release.",
      warning: null,
    };
  }
  return { problem: null, warning: null };
}

export type CheckRun = {
  id: number;
  status: string;
  conclusion: string | null;
  app: { slug: string } | null;
};

/** Why GitHub check runs do not vouch for a commit, or null when its latest required check passed. */
export function evaluateCheckRuns(runs: CheckRun[]): string | null {
  // Only GitHub Actions' own run counts, not one another app posted under the same name.
  const latest = runs
    .filter((run) => run.app?.slug === "github-actions")
    // A re-run gets a higher id, and its result replaces the earlier one.
    .sort((a, b) => b.id - a.id)[0];
  if (!latest)
    return `has no "${REQUIRED_CHECK}" run on GitHub. Push it and let the Checks workflow finish.`;
  if (latest.status !== "completed")
    return `is still being checked: "${REQUIRED_CHECK}" is ${latest.status}.`;
  if (latest.conclusion !== "success")
    return `did not pass "${REQUIRED_CHECK}": it ended with ${latest.conclusion}.`;
  return null;
}

/** Why GitHub does not vouch for commit `sha`, or null when its latest required check passed. */
export function checksProblem(
  sha: string,
  repo: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  try {
    const output = execFileSync(
      "gh",
      [
        "api",
        "--method",
        "GET",
        // gh fills in the owner and repository from the checkout's remote.
        `repos/{owner}/{repo}/commits/${sha}/check-runs`,
        "-f",
        `check_name=${REQUIRED_CHECK}`,
      ],
      { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
    );
    return evaluateCheckRuns((JSON.parse(output) as { check_runs: CheckRun[] }).check_runs);
  } catch (error) {
    const { stderr, message } = error as Error & { stderr?: string };
    return `could not be checked with gh: ${stderr?.trim() || message}`;
  }
}

export function createArchive(sha: string, repo: string, dest: string): void {
  execFileSync("git", ["archive", "--format=tar.gz", "-o", dest, sha], { cwd: repo });
}

export function buildRemoteScript(options: {
  remoteRoot: string;
  releaseName: string;
  tarballRemote: string;
  service: string;
  healthUrl: string;
  skipBackup: boolean;
  keepReleases: number;
  waitForRepliesSeconds: number;
}): string {
  const qRoot = shQuote(options.remoteRoot);
  const qRel = shQuote(options.releaseName);
  const qTar = shQuote(options.tarballRemote);
  const qSvc = shQuote(options.service);
  const qUrl = shQuote(options.healthUrl);
  const backupFlag = options.skipBackup ? "1" : "0";

  return `set -euo pipefail
ROOT=${qRoot}
for candidate in "$ROOT"/runtime/node-v*/bin "$ROOT"/runtime/bun-v*; do
  if [ -d "$candidate" ]; then
    PATH="$candidate:$PATH"
  fi
done
export PATH="$PATH:$HOME/.local/share/pnpm:$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
REL_NAME=${qRel}
REL_DIR="$ROOT/releases/$REL_NAME"
TARBALL=${qTar}
SERVICE=${qSvc}
HEALTH_URL=${qUrl}
SKIP_BACKUP=${backupFlag}
KEEP=${options.keepReleases}
WAIT=${options.waitForRepliesSeconds}

# Set once the new release has answered its health check. Nothing rolls it back after that.
HEALTHY=0
# The only place a rollback starts, and it runs once, however the script ends: a failure, a signal,
# or a lost connection, which shows as a write that fails.
cleanup() {
  status=$?
  # Nothing may cut this short, neither a second signal nor another write to a closed connection.
  trap '' HUP INT TERM PIPE
  set +e
  # The link says whether the release went live, even if a signal arrived during the swap.
  if [ "$ROOT/current" -ef "$REL_DIR" ]; then
    if [ "$HEALTHY" = 0 ]; then
      rollback
      status=$?
    fi
  elif [ "$status" -ne 0 ] && [ -n "$REL_NAME" ]; then
    # A release that failed before it went live leaves nothing behind.
    rm -rf "$REL_DIR"
  fi
  rm -f "$TARBALL" "$ROOT/current.next" "$ROOT/current.rollback"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 141' PIPE

mkdir -p "$ROOT/releases" "$REL_DIR"
PREV=""
if [ -L "$ROOT/current" ]; then
  PREV="$(readlink -f "$ROOT/current" || true)"
fi

tar -xzf "$TARBALL" -C "$REL_DIR"
rm -f "$TARBALL"

cd "$REL_DIR"
# Prefer the exact Node runtime named by the release's .node-version when installed under runtime/.
if [ -f .node-version ]; then
  NODE_VERSION="$(tr -d '[:space:]' < .node-version)"
  NODE_BIN_DIR="$ROOT/runtime/node-v$NODE_VERSION/bin"
  if [ -d "$NODE_BIN_DIR" ]; then
    PATH="$NODE_BIN_DIR:$PATH"
  fi
fi
# One pin for CI and production: the release's own .bun-version names the Bun under runtime/
# that builds it, and the launcher systemd runs (scripts/bun-launch.sh) uses that same binary.
BUN_VERSION="$(tr -d '[:space:]' < .bun-version)"
BUN_BIN="$ROOT/runtime/bun-v$BUN_VERSION/bun"
if [ ! -x "$BUN_BIN" ]; then
  echo "Bun $BUN_VERSION is not installed at $BUN_BIN; install it there before deploying." >&2
  exit 1
fi
PATH="$(dirname "$BUN_BIN"):$PATH"

pnpm install --frozen-lockfile
pnpm run build
pnpm run build:server:bun
# The same check systemd runs before start, through the same launcher, so a wrong Bun or a missing
# bundle fails here, before the release goes live.
WILDBOTS_RUNTIME_DIR="$ROOT/runtime" sh scripts/bun-launch.sh check

# With separate assistant accounts the sudo rule names each Bun by path. Find a missing one here,
# while the old release still serves, not after the swap when no assistant could start.
if [ -f "$ROOT/shared/app.env" ]; then
  ACCOUNTS="$(node -e '
const fs = require("node:fs");
const { parseEnv } = require("node:util");
const env = parseEnv(fs.readFileSync(process.argv[1], "utf8"));
const members = (env.WILDBOTS_MEMBER_OS_USERS || "").split(",").map((pair) => pair.split("=")[1]);
const names = [env.WILDBOTS_SHARED_OS_USER, ...members].map((name) => (name || "").trim());
console.log([...new Set(names.filter(Boolean))].join(" "));
' "$ROOT/shared/app.env")"
  for account in $ACCOUNTS; do
    if ! (cd / && sudo -n -u "$account" -- "$(readlink -f "$BUN_BIN")" -e 0); then
      echo "The app cannot run Bun $BUN_VERSION as $account. Run user-isolation.mjs apply on the host (docs/Hosting.md), then deploy again. Nothing was changed." >&2
      exit 1
    fi
  done
fi

if [ -n "$PREV" ] && [ -d "$PREV/dist/client/assets" ]; then
  node -e 'console.log(JSON.stringify({ assets: process.argv[1] }))' "$PREV/dist/client/assets" > "$REL_DIR/dist/previous-release.json"
fi

# The restart interrupts any reply in progress. Say so, or with --wait-for-replies hold the swap.
running_work() {
  node -e '
const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");
const { DatabaseSync } = require("node:sqlite");
const [envFile, prevDir] = process.argv.slice(1);
const env = parseEnv(fs.readFileSync(envFile, "utf8"));
if (!env.APP_DATABASE) process.exit(0);
const file = path.resolve(prevDir, env.APP_DATABASE);
const db = new DatabaseSync(file, { readOnly: true });
let total = 0;
for (const table of ["bot_queue", "native_routine_runs"])
  total += db.prepare("SELECT count(*) AS n FROM " + table + " WHERE status=?").get("running").n;
console.log(total);
' "$ROOT/shared/app.env" "$PREV"
}

wait_for_replies() {
  [ -n "$PREV" ] && [ -f "$ROOT/shared/app.env" ] || return 0
  while true; do
    if ! RUNNING="$(running_work)"; then
      if [ "$WAIT" -gt 0 ]; then
        echo "Could not check for replies in progress, so waiting is impossible; nothing was changed." >&2
        exit 1
      fi
      echo "Warning: could not check for replies in progress." >&2
      break
    fi
    [ "\${RUNNING:-0}" -gt 0 ] || break
    if [ "$WAIT" -eq 0 ]; then
      echo "Warning: the restart will interrupt $RUNNING reply or routine run(s) in progress." >&2
      break
    fi
    REMAINING=$((WAIT_UNTIL - SECONDS))
    if [ "$REMAINING" -le 0 ]; then
      echo "Still $RUNNING reply or routine run(s) in progress after \${WAIT}s; nothing was changed." >&2
      exit 1
    fi
    echo "Waiting for $RUNNING reply or routine run(s) to finish..."
    if [ "$REMAINING" -gt 5 ]; then
      sleep 5
    else
      sleep "$REMAINING"
    fi
  done
}

WAIT_UNTIL=$((SECONDS + WAIT))
if [ "$WAIT" -gt 0 ]; then
  wait_for_replies
fi

# The incoming release's backup tool where it has one, filed apart from the daily history.
BACKUP_TOOL="$REL_DIR/.agents/tools/backup-app.mjs"
[ -f "$BACKUP_TOOL" ] || BACKUP_TOOL="$PREV/.agents/tools/backup-app.mjs"
if [ "$SKIP_BACKUP" = "0" ] && [ -n "$PREV" ] && [ -f "$BACKUP_TOOL" ] && [ -f "$ROOT/shared/app.env" ]; then
  WILDBOTS_BACKUP_SET=predeploy node -e '
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { parseEnv } = require("node:util");
const [envFile, prevDir, tool] = process.argv.slice(1);
const env = parseEnv(fs.readFileSync(envFile, "utf8"));
if (env.APP_DATABASE && env.APP_BACKUP_DIR) {
  const db = path.resolve(prevDir, env.APP_DATABASE);
  const backupDir = path.resolve(prevDir, env.APP_BACKUP_DIR);
  execFileSync(process.execPath, [tool, db, backupDir], { stdio: "inherit" });
}
' "$ROOT/shared/app.env" "$PREV" "$BACKUP_TOOL"
fi

# Recheck right before swapping so work started during the backup is observed within the original deadline.
wait_for_replies

wait_healthy() {
  for _ in $(seq 1 "$1"); do
    BODY="$(curl -fsS --max-time 2 "$HEALTH_URL" 2>/dev/null || true)"
    if printf '%s' "$BODY" | grep -q '"ok":true'; then
      HEALTHY=1
      echo "Health check passed: $BODY"
      return 0
    fi
    sleep 1
  done
  return 1
}

rollback() {
  echo "Deploy failed; rolling back to \${PREV:-nothing}" >&2
  if [ -z "$PREV" ] || [ ! -d "$PREV" ]; then
    echo "There is no previous release to roll back to." >&2
    return 1
  fi
  if ! { ln -sfn "$PREV" "$ROOT/current.rollback" && mv -Tf "$ROOT/current.rollback" "$ROOT/current"; }; then
    echo "Could not point current back at $PREV; $SERVICE may be down." >&2
    return 2
  fi
  if ! systemctl --user restart "$SERVICE"; then
    echo "Rollback restart failed; $SERVICE may be down." >&2
    return 2
  fi
  # current points back to $PREV and restart succeeded; remove the failed release so it cannot
  # eat VPS disk or evict known-good releases from KEEP.
  if [ -n "$REL_NAME" ] && [ "$REL_DIR" != "$PREV" ]; then
    rm -rf "$REL_DIR"
  fi
  if ! wait_healthy 30; then
    echo "Rolled back to $PREV, but it did not pass its health check; $SERVICE may be down." >&2
    return 2
  fi
  return 1
}

ln -sfn "$REL_DIR" "$ROOT/current.next"
mv -Tf "$ROOT/current.next" "$ROOT/current"
# From here, ending before the release is healthy rolls it back in cleanup.
systemctl --user restart "$SERVICE" || exit 1

wait_healthy 30 || exit 1

# Prune old releases, always keeping current, previous, and the newest KEEP releases.
node - "$ROOT/releases" "$REL_DIR" "$PREV" "$KEEP" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [releasesDir, currentArg, prevArg, keepArg] = process.argv.slice(2);
const safeRealpath = (target) => {
  try {
    return fs.realpathSync(target);
  } catch {
    return "";
  }
};
const current = fs.realpathSync(currentArg);
const prev = prevArg ? safeRealpath(prevArg) : "";
const keep = Number(keepArg);
const entries = [];
for (const name of fs.readdirSync(releasesDir)) {
  const entry = path.join(releasesDir, name);
  let lstat;
  try {
    lstat = fs.lstatSync(entry);
  } catch {
    continue;
  }
  if (!lstat.isDirectory()) continue;
  const real = safeRealpath(entry);
  if (!real) continue;
  entries.push({ entry, real, mtimeMs: lstat.mtimeMs });
}
entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
const keepSet = new Set([current]);
if (prev) keepSet.add(prev);
for (const item of entries.slice(0, keep)) keepSet.add(item.real);
for (const item of entries) {
  if (!keepSet.has(item.real)) {
    fs.rmSync(item.entry, { recursive: true, force: true });
  }
}
NODE

echo "Deployed $REL_NAME"
`;
}

export type ParsedDeployArgs = {
  host: string;
  ref: string;
  remoteRoot: string;
  service: string;
  healthUrl: string;
  skipBackup: boolean;
  keepReleases: number;
  waitForRepliesSeconds: number;
  dryRun: boolean;
  allowUnchecked: boolean;
  allowUnmerged: boolean;
  allowOlder: boolean;
  repo: string;
};

export function parseDeployArgs(
  argv: string[],
): { ok: true; args: ParsedDeployArgs } | { ok: false; error: string } {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      host: { type: "string", default: DEFAULT_HOST },
      ref: { type: "string", default: "HEAD" },
      "remote-root": { type: "string", default: DEFAULT_REMOTE_ROOT },
      service: { type: "string", default: DEFAULT_SERVICE },
      "health-url": { type: "string", default: DEFAULT_HEALTH_URL },
      "skip-backup": { type: "boolean", default: false },
      "keep-releases": { type: "string", default: "5" },
      "wait-for-replies": { type: "string", default: "0" },
      "dry-run": { type: "boolean", default: false },
      "allow-unchecked": { type: "boolean", default: false },
      "allow-unmerged": { type: "boolean", default: false },
      "allow-older": { type: "boolean", default: false },
      repo: { type: "string", default: "." },
    },
  });

  const keepReleases = Number(values["keep-releases"]);
  if (!Number.isInteger(keepReleases) || keepReleases < 2) {
    return { ok: false, error: "--keep-releases must be at least 2." };
  }
  const waitForRepliesSeconds = Number(values["wait-for-replies"]);
  if (!Number.isInteger(waitForRepliesSeconds) || waitForRepliesSeconds < 0) {
    return { ok: false, error: "--wait-for-replies must be a whole number of seconds." };
  }
  if (
    !values.host ||
    values.host.startsWith("-") ||
    /\s/.test(values.host) ||
    hasControlChar(values.host)
  ) {
    return {
      ok: false,
      error: "--host must be a valid hostname without leading '-' or whitespace.",
    };
  }
  const remoteRoot = values["remote-root"];
  if (
    !remoteRoot.startsWith("/") ||
    /[\s"'`$;|&><()\\]/.test(remoteRoot) ||
    hasControlChar(remoteRoot)
  ) {
    return {
      ok: false,
      error: "--remote-root must be an absolute path without whitespace or shell metacharacters.",
    };
  }

  return {
    ok: true,
    args: {
      host: values.host,
      ref: values.ref,
      remoteRoot,
      service: values.service,
      healthUrl: values["health-url"],
      skipBackup: Boolean(values["skip-backup"]),
      keepReleases,
      waitForRepliesSeconds,
      dryRun: Boolean(values["dry-run"]),
      allowUnchecked: Boolean(values["allow-unchecked"]),
      allowUnmerged: Boolean(values["allow-unmerged"]),
      allowOlder: Boolean(values["allow-older"]),
      repo: resolve(values.repo),
    },
  };
}

export type DeployRunOptions = {
  env?: NodeJS.ProcessEnv;
  capture?: boolean;
};

export type DeployRunResult = {
  status: number;
  stdout: string;
  stderr: string;
};

function runChecked(command: string, args: string[], env: NodeJS.ProcessEnv, capture: boolean) {
  if (!capture) {
    execFileSync(command, args, { env, stdio: "inherit" });
    return { stdout: "", stderr: "" };
  }
  const res = spawnSync(command, args, {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = res.stderr?.trim();
    throw new Error(
      `Command failed: ${command} ${args.join(" ")} (exit ${res.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

export function runDeploy(
  argv = process.argv.slice(2),
  options: DeployRunOptions = {},
): DeployRunResult {
  const capture = Boolean(options.capture);
  const env = options.env ?? process.env;
  let stdout = "";
  let stderr = "";
  const log = (message: string) => {
    if (capture) stdout += `${message}\n`;
    else console.log(message);
  };
  const warn = (message: string) => {
    if (capture) stderr += `${message}\n`;
    else console.warn(message);
  };
  const err = (message: string) => {
    if (capture) stderr += `${message}\n`;
    else console.error(message);
  };

  const parsed = parseDeployArgs(argv);
  if (!parsed.ok) {
    err(parsed.error);
    return { status: 2, stdout, stderr };
  }

  const {
    host,
    ref,
    remoteRoot,
    service,
    healthUrl,
    skipBackup,
    keepReleases,
    waitForRepliesSeconds,
    dryRun,
    allowUnchecked,
    allowUnmerged,
    allowOlder,
    repo,
  } = parsed.args;

  let originProblem: string | null = null;
  let originWarning: string | null = null;
  let refToResolve = ref;

  if (!allowUnmerged) {
    const fetchError = fetchOriginMain(repo);
    if (fetchError) {
      originProblem =
        `Could not fetch origin main: ${fetchError}\n` +
        "Nothing was changed. Check the origin remote and network, or pass --allow-unmerged to skip the origin/main check.";
      if (!dryRun) {
        err(originProblem);
        return { status: 1, stdout, stderr };
      }
    } else if (ref === "main") {
      refToResolve = "origin/main";
    }
  }

  const { sha, short, date, subject } = resolveCommit(refToResolve, repo);
  if (refToResolve === "origin/main" && ref === "main") {
    log(`Resolved --ref main to origin/main: ${short} (${date}) ${subject}`);
  } else {
    log(`Commit ${short} (${date}) ${subject}`);
  }

  if (allowUnmerged) {
    warn(`Warning: deploying ${short} without checking origin/main (--allow-unmerged).`);
  } else if (!originProblem) {
    const checked = checkOriginMain(sha, short, repo, allowOlder);
    originProblem = checked.problem;
    originWarning = checked.warning;
  }

  if (originWarning) warn(originWarning);
  if (originProblem) {
    err(originProblem);
    if (!dryRun) return { status: 1, stdout, stderr };
  }

  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  // The random part keeps two deploys of one commit in the same second from sharing a directory or archive.
  const releaseName = `release-${short}-${stamp}-${randomBytes(3).toString("hex")}`;
  // Staged under the app's own folder, in a directory only its owner can enter, not world-visible /tmp.
  const stagingRemote = `${remoteRoot}/staging`;
  const tarballRemote = `${stagingRemote}/wildbots-${releaseName}.tar.gz`;

  if (dryRun) {
    log(`Dry run: would deploy ${sha} as ${releaseName} to ${host}:${remoteRoot}`);
    return { status: 0, stdout, stderr };
  }

  if (allowUnchecked) {
    warn(`Warning: deploying ${short} without looking at its GitHub checks.`);
  } else {
    const problem = checksProblem(sha, repo, env);
    if (problem) {
      err(
        `Commit ${short} ${problem}\nNothing was changed. Pass --allow-unchecked to deploy it anyway.`,
      );
      return { status: 1, stdout, stderr };
    }
  }

  const tmp = mkdtempSync(join(tmpdir(), "wildbots-deploy-"));
  let uploaded = false;
  try {
    const tarballLocal = join(tmp, `${releaseName}.tar.gz`);
    createArchive(sha, repo, tarballLocal);
    const mkdirOut = runChecked(
      "ssh",
      ["--", host, `umask 077 && mkdir -p -m 700 ${shQuote(stagingRemote)}`],
      env,
      capture,
    );
    stdout += mkdirOut.stdout;
    stderr += mkdirOut.stderr;
    uploaded = true;
    const scpOut = runChecked(
      "scp",
      ["-q", "--", tarballLocal, `${host}:${tarballRemote}`],
      env,
      capture,
    );
    stdout += scpOut.stdout;
    stderr += scpOut.stderr;
  } catch (error) {
    if (uploaded) {
      spawnSync("ssh", ["--", host, `rm -f ${shQuote(tarballRemote)}`], {
        env,
        stdio: "ignore",
      });
    }
    throw error;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const remoteScript = buildRemoteScript({
    remoteRoot,
    releaseName,
    tarballRemote,
    service,
    healthUrl,
    skipBackup,
    keepReleases,
    waitForRepliesSeconds,
  });
  // One deploy or rollback at a time per host: two that overlap could prune, roll back or delete
  // the release the other just made live. flock holds the lock until the whole script, cleanup and
  // rollback included, has ended, and --close keeps it out of the processes the script starts, so a
  // build step that leaves a child behind cannot hold the next deploy off.
  const lockPath = `${remoteRoot}/deploy.lock`;
  const result = spawnSync(
    "ssh",
    ["--", host, `flock --close -n -E ${LOCK_BUSY} ${shQuote(lockPath)} bash -s`],
    {
      env,
      input: remoteScript,
      encoding: "utf8",
      stdio: capture ? ["pipe", "pipe", "pipe"] : ["pipe", "inherit", "inherit"],
    },
  );
  if (capture) {
    if (result.stdout) stdout += result.stdout;
    if (result.stderr) stderr += result.stderr;
  }
  if (result.status === LOCK_BUSY) {
    err("Another deploy is running on this host; nothing was changed. Try again when it finishes.");
    spawnSync("ssh", ["--", host, `rm -f ${shQuote(tarballRemote)}`], {
      env,
      stdio: capture ? "ignore" : "inherit",
    });
    return { status: 1, stdout, stderr };
  }
  if (result.status !== 0) {
    // Pre-script SSH failures (e.g. flock missing, connection drop, spawn error) leave the staged tarball behind.
    spawnSync("ssh", ["--", host, `rm -f ${shQuote(tarballRemote)}`], {
      env,
      stdio: "ignore",
    });
  }
  return { status: result.status ?? 1, stdout, stderr };
}

export function main(argv = process.argv.slice(2)): number {
  return runDeploy(argv).status;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
