import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  mkdtempSync,
  readdirSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const SHM_DIR = "/dev/shm";
const PREFIX = "wildbots-tests-";
const STALE_DIR_PATTERN = /^wildbots-tests-(\d+)-/;
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;

export interface FastTmpOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  shmDir?: string;
  minFreeBytes?: number;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
  freeBytes?: (dir: string) => number;
  probeExec?: (dir: string) => boolean;
  registerExit?: boolean;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function defaultFreeBytes(dir: string): number {
  const stats = statfsSync(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

function defaultProbeExec(dir: string): boolean {
  const probe = join(dir, ".exec-probe");
  try {
    writeFileSync(probe, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const result = spawnSync(probe, [], { stdio: "ignore", timeout: 5_000 });
    return !result.error && result.status === 0;
  } catch {
    return false;
  } finally {
    rmSync(probe, { force: true });
  }
}

export function cleanupStaleFastTmpDirs(
  shmDir = SHM_DIR,
  currentPid = process.pid,
  isPidAlive = defaultIsPidAlive,
): void {
  let entries: string[];
  try {
    entries = readdirSync(shmDir);
  } catch {
    return;
  }
  for (const name of entries) {
    const match = STALE_DIR_PATTERN.exec(name);
    if (!match) continue;
    const ownerPid = Number(match[1]);
    if (ownerPid === currentPid || isPidAlive(ownerPid)) continue;
    try {
      rmSync(join(shmDir, name), { recursive: true, force: true });
    } catch {
      /* Ignore entries owned by another user or removed concurrently. */
    }
  }
}

export function setupFastTmp(options: FastTmpOptions = {}): (() => void) | undefined {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const shmDir = options.shmDir ?? SHM_DIR;
  const minFreeBytes = options.minFreeBytes ?? MIN_FREE_BYTES;
  const pid = options.pid ?? process.pid;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const freeBytes = options.freeBytes ?? defaultFreeBytes;
  const probeExec = options.probeExec ?? defaultProbeExec;
  const registerExit = options.registerExit ?? true;

  if (platform !== "linux" || env.TMPDIR) return undefined;

  try {
    accessSync(shmDir, constants.W_OK);
  } catch {
    return undefined;
  }

  cleanupStaleFastTmpDirs(shmDir, pid, isPidAlive);

  try {
    if (freeBytes(shmDir) < minFreeBytes) return undefined;
  } catch {
    return undefined;
  }

  let dir: string;
  try {
    dir = mkdtempSync(join(shmDir, `${PREFIX}${pid}-`));
  } catch {
    return undefined;
  }

  if (!probeExec(dir)) {
    rmSync(dir, { recursive: true, force: true });
    return undefined;
  }

  try {
    // mkdtempSync creates 0700; isolation checks require passable parent directories.
    chmodSync(dir, 0o755);
  } catch {
    rmSync(dir, { recursive: true, force: true });
    return undefined;
  }

  env.TMPDIR = dir;
  let cleaned = false;
  const teardown = () => {
    if (cleaned) return;
    cleaned = true;
    if (registerExit) process.off("exit", teardown);
    if (env.TMPDIR === dir) delete env.TMPDIR;
    rmSync(dir, { recursive: true, force: true });
  };
  if (registerExit) process.once("exit", teardown);
  return teardown;
}
