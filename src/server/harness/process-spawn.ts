import {
  execFile,
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, Option, type Scope } from "effect";
import { sleepUnref, withTimeout } from "../effect-support.js";

const runFile = promisify(execFile);
const TRUSTED_INTERNAL_ENV_KEYS = new Set(["WILDBOTS_PI_MCP_CONFIG", "WILDBOTS_PI_APPROVAL"]);

export const OS_USERNAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const envName = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const locale = ["LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TZ", "TERM"];
const systemPath = "/usr/local/bin:/usr/bin:/bin";
const graceMs = 1_000;
export const HARNESS_PROCESS_GRACE_MS = graceMs;

export function assertValidOsUsername(
  osUser: string,
  message = "Invalid Unix user for a harness process.",
): void {
  if (!OS_USERNAME_PATTERN.test(osUser) || /\s/.test(osUser)) throw new Error(message);
}

export function validateHarnessOsUser(osUser: string): void {
  assertValidOsUsername(osUser);
}

/** The effective account when the server must switch users, also used to provision workspace access. */
export function otherHarnessUser(osUser?: string): string | undefined {
  if (osUser === undefined) return undefined;
  validateHarnessOsUser(osUser);
  return osUser === userInfo().username ? undefined : osUser;
}

export const reservedHarnessEnvironment = (key: string) =>
  /^(?:HOME$|USER$|LOGNAME$|SHELL$|PATH$|LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$|SUDO_|WILDBOTS_|HERMES_|APP_|APNS_|VAPID_|MAC_LINK_|COMPUTER_|SSH_|XDG_|BASH_ENV$|ENV$)/i.test(
    key,
  );

/** Returns only safe, non-reserved string entries from a process environment for cross-user spawns. */
export function filterHarnessEnv(env?: NodeJS.ProcessEnv): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!env) return clean;
  for (const [key, value] of Object.entries(env)) {
    if (
      typeof value !== "string" ||
      !envName.test(key) ||
      reservedHarnessEnvironment(key) ||
      value.includes("\0")
    ) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

/**
 * Creates a service-owned `0o700` staging directory outside `spec.cwd` and grants access
 * strictly to `osUser` via POSIX ACL (`setfacl`), avoiding `0o777` or child-writable parent paths.
 */
export async function createCrossUserStagingDir(
  prefix: string,
  osUser: string,
  options: { writableByUser?: boolean } = {},
): Promise<string> {
  validateHarnessOsUser(osUser);
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const perms = options.writableByUser ? "rwx" : "r-x";
  await runFile("/usr/bin/setfacl", ["-m", `u:${osUser}:${perms}`, "--", dir], {
    env: { PATH: "/usr/bin:/bin" },
  });
  return dir;
}

/** Grants read-only POSIX ACL access on a `0o600` service-owned staging file to `osUser`. */
export async function grantStagingFileReadAcl(filePath: string, osUser: string): Promise<void> {
  validateHarnessOsUser(osUser);
  await runFile("/usr/bin/setfacl", ["-m", `u:${osUser}:r--`, "--", filePath], {
    env: { PATH: "/usr/bin:/bin" },
  });
}

function explicitEnvironment(
  overrides: Record<string, string> = {},
  trustedInternal: Record<string, string> = {},
) {
  const env: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(overrides)) {
    if (!envName.test(key) || reservedHarnessEnvironment(key) || value.includes("\0"))
      throw new Error(`Invalid harness environment override: ${key}`);
    env[key] = value;
  }
  for (const [key, value] of Object.entries(trustedInternal)) {
    if (!TRUSTED_INTERNAL_ENV_KEYS.has(key) || value.includes("\0"))
      throw new Error(`Invalid trusted internal harness environment variable: ${key}`);
    env[key] = value;
  }
  return env;
}

export function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

// sudo relays signals to this supervisor. It owns the actual command's group, so it can
// reach every member even when the server's Unix user has no permission to signal them.
export const SUPERVISE_SCRIPT = `
  const { spawn } = require("node:child_process");
  const { userInfo } = require("node:os");
  const [keys, headless, command, ...args] = process.argv.slice(1);
  const { homedir, username, shell } = userInfo();
  const env = {
    HOME: homedir, USER: username, LOGNAME: username, SHELL: shell ?? "/bin/sh",
    PATH: homedir + "/.local/bin:${systemPath}",
  };
  if (headless === "1") env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
  for (const key of JSON.parse(keys)) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const child = spawn(command, args, { env, detached: true, stdio: "inherit" });
  let closing = false;
  let exitCode = 1;
  let killTimer;
  let pollTimer;
  function signal(value) {
    if (!Number.isSafeInteger(child.pid) || child.pid <= 1) return false;
    try {
      process.kill(-child.pid, value);
      return true;
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      return false;
    }
  }
  function finish(code) {
    clearTimeout(killTimer);
    clearInterval(pollTimer);
    process.exit(code);
  }
  function watchGroupGone() {
    if (!signal(0)) finish(exitCode);
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (!signal(0)) finish(exitCode);
      }, 25);
      pollTimer.unref?.();
    }
  }
  function close(code) {
    if (closing) return;
    closing = true;
    exitCode = code;
    if (!signal("SIGTERM")) finish(code);
    killTimer = setTimeout(() => {
      signal("SIGKILL");
      finish(code);
    }, ${graceMs});
    if (child.exitCode !== null || child.signalCode !== null) watchGroupGone();
  }
  process.on("SIGTERM", () => close(143));
  process.on("SIGHUP", () => close(129));
  process.on("SIGINT", () => {
    if (!signal("SIGINT")) finish(130);
  });
  child.once("exit", (code, sig) => {
    const resolved = code ?? (sig === "SIGINT" ? 130 : sig === "SIGTERM" ? 143 : 1);
    if (closing) {
      watchGroupGone();
      return;
    }
    if (!signal(0)) finish(resolved);
    close(resolved);
  });
  child.once("error", (error) => {
    console.error(error.message);
    close(1);
  });
`;

export interface HarnessProcessOptions {
  cwd: string;
  osUser?: string;
  /** Session-scoped values supplied by trusted server configuration. */
  env?: Record<string, string>;
  /** Ambient names the child must not inherit. Explicit `env` values still apply. */
  unsetEnv?: readonly string[];
  /** Strictly allowlisted internal driver control variables (e.g. Pi bridge config path). */
  trustedInternalEnv?: Record<string, string>;
  /** Sets a loopback SSH_CONNECTION inside the child so headless CLIs (e.g. Antigravity) use file storage. */
  headlessFileStorage?: boolean;
}

export interface TerminateProcessOptions {
  /** How long to wait after SIGTERM before escalating to SIGKILL. Defaults to `HARNESS_PROCESS_GRACE_MS`. */
  graceMs?: number;
  /** Maximum time to wait for exit after SIGKILL. Defaults to 1000 ms. */
  killWaitMs?: number;
  /** When true, signals the detached process group (`-pid`) rather than only `proc`. */
  processGroup?: boolean;
}

function awaitProcessExit(proc: ChildProcess): Effect.Effect<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Effect.void;
  return Effect.callback<void>((resume) => {
    const done = () => {
      proc.off("exit", done);
      proc.off("error", done);
      resume(Effect.void);
    };
    proc.once("exit", done);
    proc.once("error", done);
    return Effect.sync(() => {
      proc.off("exit", done);
      proc.off("error", done);
    });
  });
}

/**
 * Effectful child-process teardown with graceful SIGTERM -> bounded grace -> SIGKILL escalation.
 * Suitable as an `Effect.acquireRelease` release finalizer.
 */
export function terminateChildProcessEffect(
  proc: ChildProcess | undefined,
  options: TerminateProcessOptions = {},
): Effect.Effect<void> {
  const { graceMs: termGraceMs = graceMs, killWaitMs = 1_000, processGroup = false } = options;
  if (!proc || proc.pid === undefined) return Effect.void;
  const pid = proc.pid;

  return Effect.gen(function* () {
    const exitEffect = awaitProcessExit(proc);
    if (processGroup) {
      if (signalGroup(pid, "SIGTERM")) {
        // The group can outlive its leader, including when the leader just exited on TERM.
        const deadline = Date.now() + termGraceMs;
        while (Date.now() < deadline && signalGroup(pid, 0)) {
          yield* sleepUnref(25);
        }
        signalGroup(pid, "SIGKILL");
      }
      yield* withTimeout(exitEffect, killWaitMs, { unref: true });
      return;
    }

    if (proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      return;
    }
    const exited = yield* withTimeout(exitEffect, termGraceMs, { unref: true });
    if (Option.isNone(exited) && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        return;
      }
      yield* withTimeout(exitEffect, killWaitMs, { unref: true });
    }
  });
}

/**
 * Acquires a child process inside an Effect `Scope`, guaranteeing SIGTERM -> SIGKILL teardown
 * whenever the scope closes or the owning fiber is interrupted.
 */
export function acquireProcess<P extends ChildProcess>(
  spawnFn: () => P,
  options?: TerminateProcessOptions,
): Effect.Effect<P, unknown, Scope.Scope> {
  return Effect.acquireRelease(Effect.try({ try: spawnFn, catch: (error) => error }), (proc) =>
    terminateChildProcessEffect(proc, options),
  );
}

/**
 * Effect-scoped version of `spawnHarnessProcess`: guarantees full process-group or cross-user
 * supervisor teardown when the owning `Scope` closes.
 */
export function acquireHarnessProcess(
  command: string,
  args: readonly string[],
  options: HarnessProcessOptions,
): Effect.Effect<ChildProcessWithoutNullStreams, unknown, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.try({
      try: () => spawnHarnessProcess(command, args, options),
      catch: (error) => error,
    }),
    ({ close }) => Effect.promise(() => close().catch(() => {})),
  ).pipe(Effect.map(({ child }) => child));
}

export function spawnHarnessProcess(
  command: string,
  args: readonly string[],
  options: HarnessProcessOptions,
): { child: ChildProcessWithoutNullStreams; close: () => Promise<void> } {
  const otherUser = otherHarnessUser(options.osUser);
  const explicit = explicitEnvironment(options.env, options.trustedInternalEnv);
  const unset = new Set(options.unsetEnv ?? []);
  const ambient = Object.fromEntries(
    locale.filter((key) => !unset.has(key)).map((key) => [key, process.env[key]]),
  );
  const { homedir, username, shell } = userInfo();
  const env = otherUser
    ? { PATH: systemPath, ...ambient, ...explicit }
    : {
        PATH: `${homedir}/.local/bin:${systemPath}`,
        HOME: homedir,
        USER: username,
        LOGNAME: username,
        SHELL: shell ?? "/bin/sh",
        ...ambient,
        ...explicit,
      };
  const argv = otherUser
    ? [
        "-n",
        "-u",
        otherUser,
        ...(Object.keys(explicit).length
          ? [`--preserve-env=${Object.keys(explicit).join(",")}`]
          : []),
        "--",
        process.execPath,
        "-e",
        SUPERVISE_SCRIPT,
        "--",
        JSON.stringify([...locale.filter((key) => !unset.has(key)), ...Object.keys(explicit)]),
        options.headlessFileStorage ? "1" : "0",
        command,
        ...args,
      ]
    : args;
  const child = spawn(otherUser ? "/usr/bin/sudo" : command, argv, {
    cwd: options.cwd,
    env,
    detached: true,
    shell: false,
    stdio: "pipe",
  });
  let exited = false;
  const exit = new Promise<void>((resolve) => {
    const done = () => {
      exited = true;
      resolve();
    };
    child.once("exit", done);
    child.once("error", done);
  });
  let closing: Promise<void> | undefined;

  const teardownEffect = Effect.gen(function* () {
    const pid = child.pid;
    if (pid === undefined) return;
    if (otherUser) {
      if (exited || !child.kill("SIGTERM")) return;
      const finished = yield* withTimeout(
        Effect.promise(() => exit),
        graceMs * 2,
        {
          unref: true,
        },
      );
      if (Option.isNone(finished)) child.kill("SIGKILL");
    } else if (signalGroup(pid, "SIGTERM")) {
      // The group can outlive its leader, including when the leader just exited on TERM.
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && signalGroup(pid, 0)) yield* sleepUnref(25);
      signalGroup(pid, "SIGKILL");
    }
    yield* Effect.promise(() => exit);
  });

  const close = () => (closing ??= Effect.runPromise(teardownEffect));
  if (!otherUser) child.once("exit", () => void close().catch(() => {}));
  return { child, close };
}
