#!/usr/bin/env node
/**
 * Run this repository's full check battery the same way in every worktree.
 *
 * The command is `.agents/tools/check-all`. It runs fast checks (typecheck, lint, format, docs, build)
 * in parallel, then bun, test and e2e sequentially, stops at the first failure unless told to keep
 * going, and prints one summary table.
 *
 * Around the checks it handles:
 * - Heavy suites timing out under each other: at most `--heavy-slots` of test and e2e share the machine.
 *   Playwright workers bind ephemeral loopback ports, so parallel e2e runs do not need a port lock.
 * - A node_modules that is missing, or older than pnpm-lock.yaml: refuses to run and prints the fix.
 * - WebKit on Linux hosts without WebKit system libraries (e.g. Fedora): runs Chromium on the host and
 *   WebKit in Playwright's digest-pinned noble container under podman, refusing if podman is absent.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { FAST_CHECKS } from "../../scripts/check-parallel.ts";
import { ensurePinnedBun } from "../../scripts/pinned-bun.ts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const FAST_CHECK_NAMES = {
  typecheck: "typecheck",
  lint: "lint",
  "format:check": "format",
  knip: "knip",
  "check:docs": "docs",
  test: "test",
  "build:client": "build",
};
export const FAST_PARALLEL = new Set(["typecheck", "lint", "format", "knip", "docs", "build"]);
export const CHECKS = [
  "typecheck",
  "lint",
  "format",
  "knip",
  "docs",
  "build",
  "bun",
  "test",
  "e2e",
];
for (const script of FAST_CHECKS) {
  const mapped = FAST_CHECK_NAMES[script];
  if (!mapped || !CHECKS.includes(mapped)) {
    throw new Error(`check-all.mjs CHECKS is missing FAST_CHECKS script ${JSON.stringify(script)}`);
  }
}
export const HEAVY = new Set(["test", "e2e"]);
export const NEEDS = { e2e: "build" };
export const COUNTED = new Set(["test", "build", "e2e"]);
export const EXIT_USAGE = 2;
export const EXIT_LOCK_TIMEOUT = 75;
export const WEBKIT_LAUNCH_TIMEOUT = 45;
const ANSI = new RegExp(String.raw`\x1b\[[0-9;?]*[ -/]*[@-~]`, "g");

export class Refusal extends Error {
  constructor(message) {
    super(message);
    this.name = "Refusal";
  }
}

export class LockTimeout extends Refusal {
  constructor(message) {
    super(message);
    this.name = "LockTimeout";
  }
}

export function stripAnsi(text) {
  return text.replace(ANSI, "");
}

export function cacheDir(env = process.env, home = homedir()) {
  if (env.CHECK_ALL_HOME) return resolve(env.CHECK_ALL_HOME);
  if (process.platform === "darwin") {
    return join(home, "Library/Caches/agent-interface/check-all");
  }
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "agent-interface/check-all");
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function machineHeavyLockPath(env = process.env, home = env.HOME || homedir()) {
  return join(home, ".agents", "tools", "linux-heavy-lock.sh");
}

export function findOnPath(name, env = process.env) {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* Try next PATH entry. */
    }
  }
  return null;
}

export function resolveHeavyLock(env = process.env, platform = process.platform) {
  const script = machineHeavyLockPath(env);
  if (existsSync(script)) {
    const check = spawnSync(script, ["--check-held"], { env, stdio: "ignore" });
    if (!check.error && check.status === 0) return { mode: "held", path: script };
    return { mode: "wrap", path: script };
  }
  if (platform === "linux") {
    const flock = findOnPath("flock", env);
    if (flock) return { mode: "flock", path: flock };
  }
  return { mode: "unlocked", path: null };
}

/**
 * Holds a lock for as long as this process wants it, by running a small command under the wrapper
 * `argv` that lives until its input closes. Resolves to null when the wrapper gave up waiting.
 */
function holdLock(argv, env) {
  return new Promise((resolveLock, rejectLock) => {
    const [command, ...args] = [...argv, "sh", "-c", "echo ok; exec cat"];
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let acquired = false;
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const release = () =>
      new Promise((resolveRelease) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveRelease();
          return;
        }
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* Already gone. */
          }
        }, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveRelease();
        });
        try {
          child.stdin.end();
        } catch {
          try {
            child.kill("SIGTERM");
          } catch {
            clearTimeout(timer);
            resolveRelease();
          }
        }
      });

    child.stdout.on("data", (chunk) => {
      if (acquired) return;
      stdout += chunk.toString("utf8");
      if (stdout.includes("ok\n")) {
        acquired = true;
        done(resolveLock, { pid: child.pid, release });
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => done(rejectLock, error));
    child.once("exit", (code) => {
      if (acquired) return;
      if (code === EXIT_LOCK_TIMEOUT) done(resolveLock, null);
      else done(rejectLock, new Error(`${command} exited ${code}: ${stderr.trim()}`));
    });
  });
}

function tryFlockFile(flockBin, lockPath, waitSeconds, env) {
  const wait =
    waitSeconds === null || waitSeconds <= 0 ? ["-n"] : ["-w", String(Math.ceil(waitSeconds))];
  return holdLock([flockBin, "-F", "-E", String(EXIT_LOCK_TIMEOUT), ...wait, lockPath], env);
}

export async function acquireMachineLock(script, timeoutSeconds, env = process.env) {
  const held = await holdLock([script], {
    ...env,
    LINUX_HEAVY_LOCK_TIMEOUT: String(Math.max(0, Math.trunc(timeoutSeconds))),
  });
  if (!held) {
    throw new LockTimeout(`Timed out after ${timeoutSeconds}s waiting for the machine lock.`);
  }
  return { held };
}

export async function acquireFlockSlot(
  locksDir,
  slots,
  timeoutSeconds,
  env = process.env,
  flockBin = findOnPath("flock", env),
) {
  if (!flockBin) throw new Refusal("flock is not on PATH.");
  mkdirSync(locksDir, { recursive: true });
  if (slots === 1) {
    const started = Date.now();
    const held = await tryFlockFile(flockBin, join(locksDir, "heavy-0.lock"), timeoutSeconds, env);
    if (!held) {
      throw new LockTimeout(`Timed out after ${timeoutSeconds}s waiting for a heavy check slot.`);
    }
    return { held, waited: Date.now() - started >= 50 };
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  let waited = false;
  while (true) {
    for (let i = 0; i < slots; i++) {
      const held = await tryFlockFile(flockBin, join(locksDir, `heavy-${i}.lock`), null, env);
      if (held) return { held, waited };
    }
    if (Date.now() >= deadline) {
      throw new LockTimeout(`Timed out after ${timeoutSeconds}s waiting for a heavy check slot.`);
    }
    waited = true;
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// pnpm-lock.yaml vs node_modules/.pnpm/lock.yaml verification.

function unquoteYamlKey(raw) {
  const key = raw.trim();
  if (key.length >= 2 && key[0] === key[key.length - 1] && (key[0] === "'" || key[0] === '"')) {
    return key.slice(1, -1);
  }
  return key;
}

function splitPkgKey(key) {
  const base = key.split("(", 1)[0];
  const at = base.lastIndexOf("@");
  if (at <= 0) return [base, ""];
  return [base.slice(0, at), base.slice(at + 1)];
}

export function parsePnpmLock(text) {
  let hasVersion = false;
  let section = null;
  let currentPkg = null;
  let currentSnap = null;
  const packages = {};
  const optionalSnaps = new Set();

  for (const line of text.split(/\r?\n/)) {
    if (!line || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const stripped = line.trim();
    if (indent === 0) {
      if (stripped.startsWith("lockfileVersion:")) {
        const value = stripped.slice("lockfileVersion:".length).trim();
        if (!value) throw new Error("empty lockfileVersion");
        hasVersion = true;
        section = null;
      } else if (stripped.endsWith(":")) {
        section = stripped.slice(0, -1);
      } else {
        section = null;
      }
      currentPkg = null;
      currentSnap = null;
      continue;
    }
    if (section === "packages") {
      if (indent === 2 && stripped.endsWith(":")) {
        currentPkg = unquoteYamlKey(stripped.slice(0, -1));
        packages[currentPkg] = { optional: false };
      } else if (indent === 4 && currentPkg !== null) {
        if (
          stripped.startsWith("os:") ||
          stripped.startsWith("cpu:") ||
          stripped.startsWith("libc:")
        ) {
          packages[currentPkg].optional = true;
        }
      }
    } else if (section === "snapshots") {
      if (indent === 2 && stripped.endsWith(":")) {
        currentSnap = unquoteYamlKey(stripped.slice(0, -1)).split("(", 1)[0];
      } else if (indent === 4 && currentSnap !== null && stripped === "optional: true") {
        optionalSnaps.add(currentSnap);
      }
    }
  }
  if (!hasVersion) throw new Error("not a pnpm lockfile (missing lockfileVersion)");
  for (const key of optionalSnaps) {
    if (key in packages) packages[key].optional = true;
  }
  return { packages };
}

export function lockDrift(lock, installed) {
  const wanted = lock.packages ?? {};
  const present = installed.packages ?? {};
  const wantedByName = new Map();
  for (const key of Object.keys(wanted)) {
    const [name, version] = splitPkgKey(key);
    if (!wantedByName.has(name)) wantedByName.set(name, new Set());
    wantedByName.get(name).add(version);
  }
  const problems = [];
  const reportedNames = new Set();
  for (const key of Object.keys(present)) {
    if (!(key in wanted)) {
      const [name, version] = splitPkgKey(key);
      const wantedVersions = wantedByName.get(name);
      if (wantedVersions && wantedVersions.size === 1) {
        problems.push(`${name} is ${version} but pnpm-lock.yaml has ${[...wantedVersions][0]}`);
        reportedNames.add(name);
      } else {
        problems.push(`${key} is installed but not in pnpm-lock.yaml`);
      }
    }
  }
  for (const [key, entry] of Object.entries(wanted)) {
    const [name] = splitPkgKey(key);
    if (!(key in present) && !entry.optional && !reportedNames.has(name)) {
      problems.push(`${key} is in pnpm-lock.yaml but not installed`);
    }
  }
  return problems;
}

export function checkInstall(root) {
  const modules = join(root, "node_modules");
  const fix = "Fix: pnpm install --frozen-lockfile";
  let isSymlink = false;
  try {
    isSymlink = lstatSync(modules).isSymbolicLink();
  } catch {
    isSymlink = false;
  }
  if (!existsSync(modules)) {
    const where = isSymlink ? ` (a symlink to ${readlinkSync(modules)}, which does not exist)` : "";
    throw new Refusal(`node_modules is missing${where}. ${fix}`);
  }
  const installedPath = join(modules, ".pnpm/lock.yaml");
  if (!existsSync(installedPath) || !statSync(installedPath).isFile()) {
    throw new Refusal(`node_modules has no .pnpm/lock.yaml, so pnpm did not install it. ${fix}`);
  }
  let lock, installed;
  try {
    lock = parsePnpmLock(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"));
    installed = parsePnpmLock(readFileSync(installedPath, "utf8"));
  } catch (error) {
    throw new Refusal(
      `Could not read the lockfiles to compare them (${error instanceof Error ? error.message : String(error)}). ${fix}`,
    );
  }
  const drift = lockDrift(lock, installed);
  if (drift.length) {
    const shown =
      drift.slice(0, 3).join("; ") + (drift.length > 3 ? `; and ${drift.length - 3} more` : "");
    throw new Refusal(`pnpm-lock.yaml changed since node_modules was installed: ${shown}. ${fix}`);
  }
  if (isSymlink) {
    return [
      `node_modules is a symlink to ${readlinkSync(modules)}. It matches pnpm-lock.yaml, but a shared install lets the other checkout change what this one tests; run pnpm install --frozen-lockfile here to own one.`,
    ];
  }
  return [];
}

export function checkNode(root, env = process.env) {
  const script =
    "import { readFileSync } from 'node:fs'; import { satisfiesEngine } from './scripts/node-engine.ts';" +
    "const range = JSON.parse(readFileSync('package.json', 'utf8')).engines.node;" +
    "console.log(JSON.stringify({ ok: satisfiesEngine(process.version, range), version: process.version, range }));";
  const result = spawnSync("node", ["--input-type=module", "-e", script], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  if (result.error?.code === "ENOENT") {
    throw new Refusal(
      'node is not on PATH. Fix: export PATH="$HOME/.local/share/fnm:$PATH"; eval "$(fnm env)"',
    );
  }
  if (result.status !== 0) {
    throw new Refusal(
      `node could not read scripts/node-engine.ts: ${(result.stderr ?? "").trim().slice(-300)}`,
    );
  }
  const info = JSON.parse(result.stdout);
  if (!info.ok) {
    const wantedPath = join(root, ".node-version");
    const wanted = existsSync(wantedPath) ? readFileSync(wantedPath, "utf8").trim() : "";
    throw new Refusal(
      `node ${info.version} is outside package.json engines.node (${info.range}).` +
        (wanted ? ` Fix: fnm use ${wanted}` : ""),
    );
  }
}

// ---------------------------------------------------------------------------------------------------------------
// WebKit host probe + podman fallback.

export const WEBKIT_PROBE = `
import { webkit } from '@playwright/test';
try {
  const browser = await webkit.launch({ timeout: ${WEBKIT_LAUNCH_TIMEOUT * 1000} });
  await browser.close();
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
} catch (error) {
  console.log(JSON.stringify({ ok: false, message: error?.message ?? String(error) }));
  process.exit(0);
}
`;

function firstSentence(text) {
  const cleaned = text.replace(/\s+/g, " ").trim();
  const match = cleaned.match(/Host system is missing dependencies[^.]*\./);
  if (match) return match[0];
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !/^[╔═╗║╚╝─]+$/.test(l));
  return (line ?? cleaned).slice(0, 200);
}

export function webkitFailure(root, env = process.env, timeoutMs = 60_000) {
  const result = spawnSync("node", ["--input-type=module", "-e", WEBKIT_PROBE], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (result.error?.code === "ETIMEDOUT") return `it did not start within ${timeoutMs / 1000}s`;
  const lines = (result.stdout ?? "").trim().split(/\r?\n/).filter(Boolean);
  try {
    const info = JSON.parse(lines[lines.length - 1]);
    return info.ok ? null : firstSentence(String(info.message));
  } catch {
    const tail = ((result.stderr || result.stdout) ?? "").trim().slice(-300);
    return `the launch check failed: ${tail}`;
  }
}

export function playwrightImage(root) {
  const pkgPath = join(root, "node_modules/@playwright/test/package.json");
  let version;
  try {
    version = JSON.parse(readFileSync(pkgPath, "utf8")).version;
    if (!version) throw new Error("missing version");
  } catch (error) {
    throw new Refusal(
      `Could not read the @playwright/test version from ${pkgPath} (${error instanceof Error ? error.message : String(error)}). Fix: pnpm install --frozen-lockfile`,
    );
  }
  const digestsPath = join(root, ".github/playwright-image-digests.json");
  let digest;
  try {
    const digests = JSON.parse(readFileSync(digestsPath, "utf8"));
    digest = digests?.[version];
  } catch (error) {
    throw new Refusal(
      `Could not read Playwright image digests from ${digestsPath} (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
  if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Refusal(
      `Missing or invalid sha256 digest for @playwright/test ${version} in ${digestsPath}. Add the pinned digest before running WebKit in podman.`,
    );
  }
  return `mcr.microsoft.com/playwright:v${version}-noble@${digest}`;
}

export function findPodman(env = process.env) {
  const res = spawnSync("which", ["podman"], { env, encoding: "utf8" });
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

/** The pinned Bun (see scripts/pinned-bun.ts), downloaded on first use, or why it cannot be had. */
export async function resolveBun(root, env = process.env) {
  try {
    return { bin: await ensurePinnedBun({ root, env }) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

// podman caps a container at 2048 tasks by default, and the cgroup counts every thread. WebKit's thread pools grow
// with the host's CPU count, so four workers on a 32-thread host peaked at 2842 tasks. At the cap a web process
// cannot start a thread, aborts with std::system_error "Resource temporarily unavailable", and Playwright reports
// "Page crashed" for every test that worker had left. 16384 leaves over 5x headroom yet still stops a runaway.
export const CONTAINER_PIDS_LIMIT = 16_384;

export const CONTAINER_NODE_CHECK =
  "import { readFileSync } from 'node:fs'; import { satisfiesEngine } from './scripts/node-engine.ts';" +
  "const range = JSON.parse(readFileSync('package.json', 'utf8')).engines.node;" +
  "if (!satisfiesEngine(process.version, range)) {" +
  " console.error(`Container node ${process.version} is outside package.json engines.node (${range}).`);" +
  " process.exit(1);" +
  "}";

export function containerCommand(podman, root, image, name, timeoutSec, argv) {
  return [
    podman,
    "run",
    "--rm",
    "--init",
    "--name",
    name,
    `--timeout=${Math.trunc(timeoutSec) + 60}`,
    "--userns=keep-id",
    "--security-opt",
    "label=disable",
    "--ipc=host",
    `--pids-limit=${CONTAINER_PIDS_LIMIT}`,
    "-v",
    `${root}:${root}`,
    // Playwright's image can ship an older Node than package.json allows, so the host's checked one runs instead.
    "-v",
    `${process.execPath}:/usr/local/bin/node:ro`,
    "-w",
    root,
    "-e",
    "HOME=/tmp",
    "-e",
    "NO_COLOR",
    image,
    "sh",
    "-c",
    'node --input-type=module -e "$1" && shift && exec "$@"',
    "check-all-container",
    CONTAINER_NODE_CHECK,
    ...argv,
  ];
}

export function removeContainer(podman, name) {
  const res = spawnSync(podman, ["rm", "--force", "--ignore", "--time", "5", name], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (res.error) return `podman rm could not run: ${res.error.message}`;
  if (res.status !== 0) {
    return `podman rm exited ${res.status}: ${(res.stderr || res.stdout || "").trim().slice(-300)}`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Output count parsing & formatting.

function numbers(line) {
  const out = {};
  for (const match of line.matchAll(
    /(\d+) (passed|failed|skipped|todo|flaky|interrupted|did not run)/g,
  )) {
    out[match[2]] = Number(match[1]);
  }
  return out;
}

export function parseCounts(check, output) {
  const text = stripAnsi(output);
  const counts = {};
  if (check === "test") {
    for (const [key, label] of [
      ["files", "Test Files"],
      ["tests", "Tests"],
    ]) {
      const match = text.match(new RegExp(`^\\s*${label}\\s+(.+)$`, "m"));
      if (match) {
        const parts = numbers(match[1]);
        const total = match[1].match(/\((\d+)\)/);
        counts[key] = total ? Number(total[1]) : Object.values(parts).reduce((a, b) => a + b, 0);
        counts[`${key}_failed`] = parts.failed ?? 0;
        counts[`${key}_skipped`] = parts.skipped ?? 0;
      }
    }
  } else if (check === "build") {
    const match = text.match(/✓\s+(\d+)\s+modules transformed\./);
    if (match) counts.modules = Number(match[1]);
  } else if (check.startsWith("e2e")) {
    const summary = {};
    for (const line of text.split(/\r?\n/)) {
      if (/^\s+\d+\s+(?:passed|failed|skipped|flaky|interrupted|did not run)\b/.test(line)) {
        for (const [k, v] of Object.entries(numbers(line))) {
          summary[k] = (summary[k] ?? 0) + v;
        }
      }
    }
    if (Object.keys(summary).length) {
      counts.tests = Object.values(summary).reduce((a, b) => a + b, 0);
      if (summary.failed) counts.failed = summary.failed;
      if (summary.skipped) counts.skipped = summary.skipped;
    }
  }
  return counts;
}

export function formatCounts(check, counts) {
  if (!Object.keys(counts).length) return COUNTED.has(check.split(":")[0]) ? "(no counts)" : "-";
  if (check === "test") {
    const parts = [];
    if ("files" in counts) parts.push(`${counts.files} files`);
    if ("tests" in counts) parts.push(`${counts.tests} tests`);
    if (counts.tests_failed) parts.push(`${counts.tests_failed} failed`);
    if (counts.tests_skipped) parts.push(`${counts.tests_skipped} skipped`);
    else if (counts.files_skipped) parts.push(`${counts.files_skipped} files skipped`);
    return parts.join(", ");
  }
  if (check === "build") return `${counts.modules} modules`;
  if (check.startsWith("e2e")) {
    const parts = [`${counts.tests} tests`];
    if (counts.failed) parts.push(`${counts.failed} failed`);
    if (counts.skipped) parts.push(`${counts.skipped} skipped`);
    return parts.join(", ");
  }
  return "-";
}

export function formatSeconds(seconds) {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------------------------------------------
// Process runner & battery execution.

function stopGroup(pid, graceMs = 10_000) {
  return new Promise((resolveStop) => {
    try {
      process.kill(-pid, "SIGINT");
    } catch {
      resolveStop();
      return;
    }
    const deadline = Date.now() + graceMs;
    const poll = setInterval(() => {
      if (!pidAlive(pid)) {
        clearInterval(poll);
        resolveStop();
      } else if (Date.now() >= deadline) {
        clearInterval(poll);
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* Already gone. */
        }
        resolveStop();
      }
    }, 100);
  });
}

export function runProcess(argv, cwd, env, logFile, timeoutSeconds, verbose) {
  mkdirSync(dirname(logFile), { recursive: true });
  return new Promise((resolveRun) => {
    const chunks = [];
    let timedOut = false;
    let interrupted = false;
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const onData = (buf) => {
      chunks.push(buf);
      if (verbose) process.stderr.write(buf);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) void stopGroup(child.pid);
    }, timeoutSeconds * 1000);

    const onSignal = () => {
      interrupted = true;
      if (child.pid) void stopGroup(child.pid);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    const finish = (code) => {
      clearTimeout(timer);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      const output = Buffer.concat(chunks).toString("utf8");
      writeFileSync(logFile, output, "utf8");
      resolveRun({
        code: code ?? 1,
        output,
        timedOut,
        interrupted,
      });
    };

    child.once("error", (error) => {
      chunks.push(Buffer.from(`${error.message}\n`));
      finish(1);
    });
    child.once("close", (code) => finish(code));
  });
}

export function selectChecks({ only, skip } = {}) {
  const parseList = (raw) =>
    raw
      ? raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  const onlyList = parseList(only);
  const skipList = parseList(skip);
  for (const name of [...onlyList, ...skipList]) {
    if (!CHECKS.includes(name)) {
      throw new Refusal(
        `Unknown check ${JSON.stringify(name)}. Choose from: ${CHECKS.join(", ")}.`,
      );
    }
  }
  const base = onlyList.length ? CHECKS.filter((c) => onlyList.includes(c)) : [...CHECKS];
  return base.filter((c) => !skipList.includes(c));
}

function pruneLogs(directory, keep, current) {
  if (!existsSync(directory)) return;
  const dirs = readdirSync(directory)
    .map((name) => join(directory, name))
    .filter((p) => p !== current && statSync(p).isDirectory())
    .sort();
  for (const old of dirs.slice(0, Math.max(0, dirs.length - keep))) {
    rmSync(old, { recursive: true, force: true });
  }
}

export function planE2e(root, env, checkTimeout, log) {
  const failure = webkitFailure(root, env);
  if (failure === null) {
    return [{ name: "e2e", check: "e2e", argv: ["pnpm", "run", "test:e2e"], container: null }];
  }
  const podman = findPodman(env);
  if (!podman) {
    throw new Refusal(
      `WebKit cannot start on this host: ${failure.replace(/\.$/, "")}. podman is not on PATH to run it in Playwright's container, and check-all does not skip WebKit. Fix: install podman (on Fedora, sudo dnf install podman), or give the host what WebKit needs (pnpm exec playwright install webkit, and on Debian or Ubuntu sudo pnpm exec playwright install-deps webkit).`,
    );
  }
  const image = playwrightImage(root);
  const container = `check-all-webkit-${process.pid}`;
  log(
    `e2e: WebKit cannot start on this host: ${failure.replace(/\.$/, "")}. Chromium runs here and WebKit in ${image} under podman.`,
  );
  return [
    {
      name: "e2e:chromium",
      check: "e2e",
      argv: ["pnpm", "run", "test:e2e", "--project=chromium"],
      container: null,
    },
    {
      name: "e2e:webkit (podman)",
      check: "e2e",
      argv: containerCommand(podman, root, image, container, checkTimeout, [
        "./node_modules/.bin/playwright",
        "test",
        "--project=webkit",
      ]),
      container: [podman, container],
    },
  ];
}

export async function runBattery(
  root,
  options,
  cache,
  log = (msg) => console.error(`check-all: ${msg}`),
  env = process.env,
) {
  const batteryStarted = Date.now();
  const names = selectChecks(options);
  if (!names.length) throw new Refusal("Nothing to run after --only and --skip.");

  const rawSlots = options.heavySlots ?? env.CHECK_ALL_HEAVY_SLOTS ?? "1";
  const slots = Number(rawSlots);
  if (!Number.isInteger(slots) || slots < 1) {
    throw new Refusal(
      `Heavy slot count must be a whole number >= 1, got ${JSON.stringify(rawSlots)}.`,
    );
  }

  checkNode(root, env);
  const warnings = checkInstall(root);
  for (const warning of warnings) log(`warning: ${warning}`);

  if (
    names.includes("e2e") &&
    !names.includes("build") &&
    !existsSync(join(root, "dist/client/index.html"))
  ) {
    throw new Refusal(
      "e2e serves dist/client, which is not built. Fix: pnpm run build, or do not --skip build.",
    );
  }

  const bun = names.includes("bun") ? await resolveBun(root, env) : null;
  const explicitOnly = (options.only ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (bun?.error && explicitOnly.includes("bun")) {
    throw new Refusal(`--only requested bun, but ${bun.error}`);
  }

  const skipBuildTypecheck = names.includes("typecheck") && names.includes("build");
  const commands = {
    typecheck: ["pnpm", "run", "typecheck"],
    lint: ["pnpm", "run", "lint"],
    format: ["pnpm", "run", "format:check"],
    knip: ["pnpm", "run", "knip"],
    docs: ["pnpm", "run", "check:docs"],
    test: ["pnpm", "test"],
    build: ["pnpm", "run", skipBuildTypecheck ? "build:client" : "build"],
  };
  const stepMap = Object.fromEntries(
    Object.entries(commands).map(([name, argv]) => [
      name,
      [{ name, check: name, argv, container: null }],
    ]),
  );
  stepMap.bun = bun?.bin
    ? [
        {
          name: "bun:build",
          check: "bun",
          argv: ["pnpm", "run", "build:server:bun"],
          container: null,
        },
        {
          name: "bun:check",
          check: "bun",
          argv: [
            "node",
            "scripts/bun-service-check.mjs",
            ...(names.includes("build") ? [] : ["--server-only"]),
            bun.bin,
          ],
          container: null,
        },
        { name: "bun:smoke", check: "bun", argv: ["pnpm", "run", "smoke:bun"], container: null },
      ]
    : [];
  stepMap.e2e = [];

  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "");
  const logsDir = join(cache, "logs", `${stamp}-${process.pid}-${root.split("/").pop()}`);
  pruneLogs(join(cache, "logs"), 30, logsDir);

  const locksDir = join(cache, "locks");
  const childEnv = { ...env, NO_COLOR: "1" };
  const results = [];
  const failed = new Set();
  const heavyLock = names.some((check) => HEAVY.has(check))
    ? resolveHeavyLock(env, options.platform)
    : null;
  if (heavyLock?.mode === "unlocked") {
    log("no heavy lock available on this host; running heavy checks without a lock");
  }

  const executeStep = async (check, step, stepEnv, queuedSec) => {
    const safeName = step.name.replace(/[^a-z0-9-]+/gi, "-").replace(/-+$/, "");
    const logFile = join(logsDir, `${safeName}.log`);
    const started = Date.now();
    let outcome;
    try {
      outcome = await runProcess(
        step.argv,
        root,
        stepEnv,
        logFile,
        options.checkTimeout,
        options.verbose,
      );
    } finally {
      if (step.container) {
        const [podmanBin, containerName] = /** @type {[string, string]} */ (step.container);
        const rmErr = removeContainer(podmanBin, containerName);
        if (rmErr) {
          warnings.push(
            `could not remove the container ${containerName} (${rmErr}). Remove it with: ${podmanBin} rm --force ${containerName}`,
          );
        }
      }
    }
    const seconds = (Date.now() - started) / 1000;
    const status = outcome.interrupted
      ? "interrupted"
      : outcome.timedOut
        ? "timeout"
        : outcome.code === 0
          ? "pass"
          : "fail";
    const counts = parseCounts(step.name, outcome.output);
    const tailLines = stripAnsi(outcome.output).trim().split(/\r?\n/).slice(-25).join("\n");
    log(`${step.name}: ${status} in ${formatSeconds(seconds)}`);
    return {
      result: {
        name: step.name,
        check,
        status,
        queued: queuedSec,
        seconds,
        counts,
        log: logFile,
        detail: status === "pass" ? "" : tailLines,
      },
      tailLines,
      logFile,
    };
  };

  const fastNames = names.filter((check) => FAST_PARALLEL.has(check));
  const sequentialNames = names.filter((check) => !FAST_PARALLEL.has(check));
  let completedCount = 0;

  if (fastNames.length > 0) {
    const rangeLabel =
      fastNames.length === 1
        ? `[1/${names.length}] ${fastNames[0]}`
        : `[1-${fastNames.length}/${names.length}] parallel: ${fastNames.join(", ")}`;
    log(rangeLabel);
    const fastOutcomes = await Promise.all(
      fastNames.map((check) => executeStep(check, stepMap[check][0], { ...childEnv }, 0)),
    );
    completedCount = fastNames.length;
    let interruptedFast = false;
    for (const { result, tailLines, logFile } of fastOutcomes) {
      results.push(result);
      if (result.status !== "pass") {
        failed.add(result.check);
        if (tailLines) {
          console.error(
            `\n--- ${result.name}: last lines (full output: ${logFile}) ---\n${tailLines}\n`,
          );
        }
        if (result.status === "interrupted") interruptedFast = true;
      }
    }
    if (interruptedFast) {
      return {
        results,
        warnings,
        interrupted: true,
        wallSeconds: (Date.now() - batteryStarted) / 1000,
      };
    }
    if (failed.size > 0 && !options.keepGoing) {
      return {
        results,
        warnings,
        interrupted: false,
        wallSeconds: (Date.now() - batteryStarted) / 1000,
      };
    }
  }

  for (let idx = 0; idx < sequentialNames.length; idx++) {
    const check = sequentialNames[idx];
    const dep = NEEDS[check];
    if (dep && failed.has(dep)) {
      results.push({
        name: check,
        check,
        status: "skipped",
        queued: 0,
        seconds: 0,
        counts: {},
        detail: `skipped because ${dep} failed`,
      });
      continue;
    }

    log(`[${completedCount + idx + 1}/${names.length}] ${check}`);

    if (check === "bun") {
      if (!bun.bin) {
        warnings.push(
          `skipped bun validation (build:server:bun, bun-service-check.mjs, smoke:bun): ${bun.error}`,
        );
        results.push({
          name: "bun",
          check: "bun",
          status: "skipped",
          queued: 0,
          seconds: 0,
          counts: {},
          detail: bun.error,
        });
        log(`bun: skipped (${bun.error})`);
        continue;
      }
      log(`bun: ${bun.bin}`);
      for (const step of stepMap.bun) {
        log(`${step.name}: started`);
        const stepEnv = { ...childEnv, WILDBOTS_BUN: bun.bin };
        const { result, tailLines, logFile } = await executeStep("bun", step, stepEnv, 0);
        results.push(result);
        if (result.status !== "pass") {
          failed.add("bun");
          if (tailLines) {
            console.error(
              `\n--- ${result.name}: last lines (full output: ${logFile}) ---\n${tailLines}\n`,
            );
          }
          if (result.status === "interrupted") {
            return {
              results,
              warnings,
              interrupted: true,
              wallSeconds: (Date.now() - batteryStarted) / 1000,
            };
          }
          if (!options.keepGoing) break;
        }
      }
      if (failed.has("bun") && !options.keepGoing) break;
      continue;
    }

    let slotLease = null;
    let queuedSec = 0;

    try {
      // Waiting happens here, before a step starts, so it never counts against the step's time limit.
      if (HEAVY.has(check) && (heavyLock?.mode === "flock" || heavyLock?.mode === "wrap")) {
        const qStart = Date.now();
        const { held } =
          heavyLock.mode === "wrap"
            ? await acquireMachineLock(heavyLock.path, options.lockTimeout, env)
            : await acquireFlockSlot(locksDir, slots, options.lockTimeout, env, heavyLock.path);
        slotLease = held;
        queuedSec = (Date.now() - qStart) / 1000;
      }

      // Defer the WebKit probe until e2e actually holds its slot so failed builds never probe.
      const steps =
        check === "e2e" ? planE2e(root, env, options.checkTimeout, log) : stepMap[check];

      for (const step of steps) {
        if (steps.length > 1) log(`${step.name}: started`);
        const { result, tailLines, logFile } = await executeStep(
          check,
          step,
          { ...childEnv },
          queuedSec,
        );
        results.push(result);
        queuedSec = 0;
        if (result.status !== "pass") {
          failed.add(check);
          if (tailLines) {
            console.error(
              `\n--- ${result.name}: last lines (full output: ${logFile}) ---\n${tailLines}\n`,
            );
          }
          if (result.status === "interrupted") {
            return {
              results,
              warnings,
              interrupted: true,
              wallSeconds: (Date.now() - batteryStarted) / 1000,
            };
          }
        }
      }
      if (failed.has(check) && !options.keepGoing) break;
    } finally {
      await slotLease?.release();
    }
  }

  return {
    results,
    warnings,
    interrupted: false,
    wallSeconds: (Date.now() - batteryStarted) / 1000,
  };
}

export function renderSummary(results, warnings, { wallSeconds } = {}) {
  const lines = [];
  const header = ["check", "result", "queued", "run", "counts"];
  const rows = results.map((r) => [
    r.name,
    r.status.toUpperCase() === "PASS" ? "pass" : r.status.toUpperCase(),
    r.queued >= 0.05 ? formatSeconds(r.queued) : "-",
    r.seconds > 0 ? formatSeconds(r.seconds) : "-",
    formatCounts(r.name, r.counts),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const fmt = (cols) =>
    cols
      .map((c, i) => c.padEnd(widths[i]))
      .join("  ")
      .trimEnd();
  lines.push(fmt(header));
  for (const row of rows) lines.push(fmt(row));
  lines.push("");
  const totalQueued = results.reduce((acc, r) => acc + r.queued, 0);
  const elapsedSec =
    typeof wallSeconds === "number" && Number.isFinite(wallSeconds)
      ? wallSeconds
      : results.reduce((acc, r) => acc + r.seconds, 0);
  const timingLabel =
    totalQueued >= 0.05
      ? `${formatSeconds(elapsedSec)} wall, ${formatSeconds(totalQueued)} queued for heavy slots`
      : `${formatSeconds(elapsedSec)} wall`;
  const hardFailed = results.filter((r) => r.status !== "pass" && r.status !== "skipped");
  const skipped = results.filter((r) => r.status === "skipped");
  if (!hardFailed.length && !skipped.length) {
    lines.push(`All ${results.length} checks passed (${timingLabel})`);
  } else if (!hardFailed.length) {
    const passedCount = results.length - skipped.length;
    lines.push(`All ${passedCount} run checks passed, ${skipped.length} skipped (${timingLabel})`);
  } else {
    const failed = results.filter((r) => r.status !== "pass");
    lines.push(`FAILED: ${failed.map((r) => r.name).join(", ")} (${timingLabel})`);
  }
  for (const w of warnings) lines.push(`warning: ${w}`);
  return lines.join("\n");
}

export async function main(argv = process.argv.slice(2), { root = ROOT, cache = cacheDir() } = {}) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        only: { type: "string" },
        skip: { type: "string" },
        "keep-going": { type: "boolean", default: false },
        verbose: { type: "boolean", default: false },
        "heavy-slots": { type: "string" },
        "lock-timeout": { type: "string", default: "1800" },
        "check-timeout": { type: "string", default: "1800" },
      },
    }));
  } catch (error) {
    console.error(`check-all: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_USAGE;
  }

  try {
    const { results, warnings, interrupted, wallSeconds } = await runBattery(
      root,
      {
        only: values.only,
        skip: values.skip,
        keepGoing: Boolean(values["keep-going"]),
        verbose: Boolean(values.verbose),
        heavySlots: values["heavy-slots"],
        lockTimeout: Number(values["lock-timeout"]),
        checkTimeout: Number(values["check-timeout"]),
      },
      cache,
    );
    console.log("\n" + renderSummary(results, warnings, { wallSeconds }));
    if (interrupted) return 130;
    return results.every((r) => r.status === "pass" || r.status === "skipped") ? 0 : 1;
  } catch (error) {
    if (error instanceof LockTimeout) {
      console.error(`check-all: ${error.message}`);
      return EXIT_LOCK_TIMEOUT;
    }
    if (error instanceof Refusal) {
      console.error(`check-all: ${error.message}`);
      return EXIT_USAGE;
    }
    console.error(`check-all: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().then((code) => process.exit(code));
}
