/**
 * Heavy-job lock discovery and acquisition (shared linux-heavy-lock.sh wrapper or flock slots).
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findOnPath } from "./prerequisites.ts";
import {
  EXIT_LOCK_TIMEOUT,
  LockTimeout,
  Refusal,
  type AcquiredLock,
  type HeavyLockInfo,
  type LockLease,
} from "./types.ts";

export function machineHeavyLockPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = env.HOME || homedir(),
): string {
  return join(home, ".agents", "tools", "linux-heavy-lock.sh");
}

export function resolveHeavyLock(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): HeavyLockInfo {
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
function holdLock(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<LockLease | null> {
  return new Promise((resolveLock, rejectLock) => {
    const [command, ...args] = [...argv, "sh", "-c", "echo ok; exec cat"];
    if (!command) {
      rejectLock(new Error("Empty lock command."));
      return;
    }
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let acquired = false;
    let settled = false;
    const done = <T>(fn: (value: T) => void, value: T): void => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const release = (): Promise<void> =>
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

    child.stdout.on("data", (chunk: Buffer) => {
      if (acquired) return;
      stdout += chunk.toString("utf8");
      if (stdout.includes("ok\n")) {
        acquired = true;
        done(resolveLock, { pid: child.pid, release });
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error: Error) => done(rejectLock, error));
    child.once("exit", (code: number | null) => {
      if (acquired) return;
      if (code === EXIT_LOCK_TIMEOUT) done(resolveLock, null);
      else done(rejectLock, new Error(`${command} exited ${code}: ${stderr.trim()}`));
    });
  });
}

function tryFlockFile(
  flockBin: string,
  lockPath: string,
  waitSeconds: number | null,
  env: NodeJS.ProcessEnv,
): Promise<LockLease | null> {
  const wait =
    waitSeconds === null || waitSeconds <= 0 ? ["-n"] : ["-w", String(Math.ceil(waitSeconds))];
  return holdLock([flockBin, "-F", "-E", String(EXIT_LOCK_TIMEOUT), ...wait, lockPath], env);
}

export async function acquireMachineLock(
  script: string,
  timeoutSeconds: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AcquiredLock> {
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
  locksDir: string,
  slots: number,
  timeoutSeconds: number,
  env: NodeJS.ProcessEnv = process.env,
  flockBin: string | null = findOnPath("flock", env),
): Promise<AcquiredLock> {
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
