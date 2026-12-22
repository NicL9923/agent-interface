#!/usr/bin/env tsx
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

export function resolveCommit(ref: string, repo: string): { sha: string; short: string } {
  const sha = execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
  return { sha, short: sha.slice(0, 8) };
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

SWAPPED=0
cleanup() {
  status=$?
  rm -f "$TARBALL" "$ROOT/current.next" "$ROOT/current.rollback"
  # A release that failed before it went live leaves nothing behind.
  if [ "$status" -ne 0 ] && [ "$SWAPPED" = "0" ] && [ -n "$REL_NAME" ]; then
    rm -rf "$REL_DIR"
  fi
}
trap cleanup EXIT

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

if [ -n "$PREV" ] && [ -d "$PREV/dist/client/assets" ]; then
  node -e 'console.log(JSON.stringify({ assets: process.argv[1] }))' "$PREV/dist/client/assets" > "$REL_DIR/dist/previous-release.json"
fi

if [ "$SKIP_BACKUP" = "0" ] && [ -n "$PREV" ] && [ -f "$PREV/.agents/tools/backup-app.mjs" ] && [ -f "$ROOT/shared/app.env" ]; then
  node -e '
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { parseEnv } = require("node:util");
const [envFile, prevDir] = process.argv.slice(1);
const env = parseEnv(fs.readFileSync(envFile, "utf8"));
if (env.APP_DATABASE && env.APP_BACKUP_DIR) {
  const db = path.resolve(prevDir, env.APP_DATABASE);
  const backupDir = path.resolve(prevDir, env.APP_BACKUP_DIR);
  execFileSync(process.execPath, [path.join(prevDir, ".agents/tools/backup-app.mjs"), db, backupDir], { stdio: "inherit" });
}
' "$ROOT/shared/app.env" "$PREV"
fi

wait_healthy() {
  for _ in $(seq 1 "$1"); do
    BODY="$(curl -fsS --max-time 2 "$HEALTH_URL" 2>/dev/null || true)"
    if printf '%s' "$BODY" | grep -q '"ok":true'; then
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
    exit 1
  fi
  ln -sfn "$PREV" "$ROOT/current.rollback"
  mv -Tf "$ROOT/current.rollback" "$ROOT/current"
  if ! systemctl --user restart "$SERVICE"; then
    echo "Rollback restart failed; $SERVICE may be down." >&2
    exit 2
  fi
  # current points back to $PREV and restart succeeded; remove the failed release so it cannot
  # eat VPS disk or evict known-good releases from KEEP.
  if [ -n "$REL_NAME" ] && [ "$REL_DIR" != "$PREV" ]; then
    rm -rf "$REL_DIR"
  fi
  if ! wait_healthy 30; then
    echo "Rolled back to $PREV, but it did not pass its health check; $SERVICE may be down." >&2
    exit 2
  fi
  exit 1
}

ln -sfn "$REL_DIR" "$ROOT/current.next"
mv -Tf "$ROOT/current.next" "$ROOT/current"
SWAPPED=1
systemctl --user restart "$SERVICE" || rollback

wait_healthy 30 || rollback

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

export function main(argv = process.argv.slice(2)): number {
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
      "dry-run": { type: "boolean", default: false },
      repo: { type: "string", default: "." },
    },
  });

  const keepReleases = Number(values["keep-releases"]);
  if (!Number.isInteger(keepReleases) || keepReleases < 2) {
    console.error("--keep-releases must be at least 2.");
    return 2;
  }
  if (
    !values.host ||
    values.host.startsWith("-") ||
    /\s/.test(values.host) ||
    hasControlChar(values.host)
  ) {
    console.error("--host must be a valid hostname without leading '-' or whitespace.");
    return 2;
  }
  const remoteRoot = values["remote-root"];
  if (
    !remoteRoot.startsWith("/") ||
    /[\s"'`$;|&><()\\]/.test(remoteRoot) ||
    hasControlChar(remoteRoot)
  ) {
    console.error(
      "--remote-root must be an absolute path without whitespace or shell metacharacters.",
    );
    return 2;
  }

  const repo = resolve(values.repo);
  const { sha, short } = resolveCommit(values.ref, repo);
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  // The random part keeps two deploys of one commit in the same second from sharing a directory or archive.
  const releaseName = `release-${short}-${stamp}-${randomBytes(3).toString("hex")}`;
  // Staged under the app's own folder, in a directory only its owner can enter, not world-visible /tmp.
  const stagingRemote = `${remoteRoot}/staging`;
  const tarballRemote = `${stagingRemote}/wildbots-${releaseName}.tar.gz`;

  if (values["dry-run"]) {
    console.log(`Dry run: would deploy ${sha} as ${releaseName} to ${values.host}:${remoteRoot}`);
    return 0;
  }

  const tmp = mkdtempSync(join(tmpdir(), "wildbots-deploy-"));
  let uploaded = false;
  try {
    const tarballLocal = join(tmp, `${releaseName}.tar.gz`);
    createArchive(sha, repo, tarballLocal);
    execFileSync(
      "ssh",
      ["--", values.host, `umask 077 && mkdir -p -m 700 ${shQuote(stagingRemote)}`],
      { stdio: "inherit" },
    );
    uploaded = true;
    execFileSync("scp", ["-q", "--", tarballLocal, `${values.host}:${tarballRemote}`], {
      stdio: "inherit",
    });
  } catch (error) {
    if (uploaded) {
      spawnSync("ssh", ["--", values.host, `rm -f ${shQuote(tarballRemote)}`], {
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
    service: values.service,
    healthUrl: values["health-url"],
    skipBackup: Boolean(values["skip-backup"]),
    keepReleases,
  });
  // One deploy or rollback at a time per host: two that overlap could prune, roll back or delete
  // the release the other just made live. flock holds the lock until the whole script, cleanup and
  // rollback included, has ended, and --close keeps it out of the processes the script starts, so a
  // build step that leaves a child behind cannot hold the next deploy off.
  const lockPath = `${remoteRoot}/deploy.lock`;
  const result = spawnSync(
    "ssh",
    ["--", values.host, `flock --close -n -E ${LOCK_BUSY} ${shQuote(lockPath)} bash -s`],
    { input: remoteScript, encoding: "utf8", stdio: ["pipe", "inherit", "inherit"] },
  );
  if (result.status === LOCK_BUSY) {
    console.error(
      "Another deploy is running on this host; nothing was changed. Try again when it finishes.",
    );
    spawnSync("ssh", ["--", values.host, `rm -f ${shQuote(tarballRemote)}`], {
      stdio: "inherit",
    });
    return 1;
  }
  if (result.status !== 0) {
    // Pre-script SSH failures (e.g. flock missing, connection drop, spawn error) leave the staged tarball behind.
    spawnSync("ssh", ["--", values.host, `rm -f ${shQuote(tarballRemote)}`], {
      stdio: "ignore",
    });
  }
  return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
