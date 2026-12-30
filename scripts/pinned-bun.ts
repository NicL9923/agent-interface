#!/usr/bin/env node
/**
 * The one way to get the Bun that `.bun-version` pins. Builds, tests, `check-all`, the doctor and CI
 * all come here, so another `bun` on PATH is never used by accident.
 *
 *   node scripts/pinned-bun.ts            print its path, downloading it first if needed
 *   node scripts/pinned-bun.ts exec ...   run it with the given arguments
 *
 * WILDBOTS_BUN names a binary to use instead (it must be the pinned version).
 * WILDBOTS_BUN_CACHE moves the download folder. WILDBOTS_BUN_DOWNLOAD=0 never downloads.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface PinnedBunOptions {
  root?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  platform?: string | undefined;
}

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** `${process.platform}-${process.arch}` to the name of Bun's release archive. */
export const ARCHIVES: Readonly<Record<string, string>> = Object.freeze({
  "linux-x64": "bun-linux-x64",
  "linux-arm64": "bun-linux-aarch64",
  "darwin-arm64": "bun-darwin-aarch64",
});

export function readPin(root = ROOT): string {
  return readFileSync(join(root, ".bun-version"), "utf8").trim();
}

/** What `binary --version` prints, or null when it cannot be run. */
export function bunVersion(binary: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const probe = spawnSync(binary, ["--version"], { env, encoding: "utf8", timeout: 10_000 });
  return probe.status === 0 ? probe.stdout.trim() : null;
}

function isExecutable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const homeOf = (env: NodeJS.ProcessEnv): string => env.HOME || homedir();

/** Every `bun` on PATH, in PATH order. */
export function bunsOnPath(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => resolve(dir, "bun"))
    .filter(isExecutable);
}

export function cachedBun(env: NodeJS.ProcessEnv, version: string, platform: string): string {
  const cache =
    env.WILDBOTS_BUN_CACHE ||
    join(env.XDG_CACHE_HOME || join(homeOf(env), ".cache"), "wildbots", "bun");
  return resolve(cache, version, platform, "bun");
}

/** The pinned Bun if this machine already has it, or null. Never downloads. */
export function findPinnedBun({
  root = ROOT,
  env = process.env,
  platform = `${process.platform}-${process.arch}`,
}: PinnedBunOptions = {}): string | null {
  const pin = readPin(root);
  const explicit = env.WILDBOTS_BUN;
  if (explicit) {
    const actual = bunVersion(explicit, env);
    if (actual === pin) return resolve(explicit);
    throw new Error(
      `WILDBOTS_BUN is ${explicit}, which ${actual ? `is Bun ${actual}` : "cannot run"}. This repository pins Bun ${pin}.`,
    );
  }
  const candidates = [
    ...bunsOnPath(env),
    join(homeOf(env), ".bun", "bin", "bun"),
    cachedBun(env, pin, platform),
  ];
  return candidates.find((file) => isExecutable(file) && bunVersion(file, env) === pin) ?? null;
}

/** Why the pinned Bun is unavailable, naming the other Bun a person would expect to be used. */
export function missingBunMessage(root = ROOT, env: NodeJS.ProcessEnv = process.env): string {
  const [other] = bunsOnPath(env);
  const found = other
    ? ` PATH has Bun ${bunVersion(other, env) ?? "(unreadable)"} at ${other}.`
    : "";
  return `Bun ${readPin(root)} (from .bun-version) is not installed.${found}`;
}

async function fetchArchive(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error(`Downloading ${url} failed with HTTP ${response.status}.`);
  return Buffer.from(await response.arrayBuffer());
}

/** The pinned Bun, downloading it into the cache and checking its SHA-256 when it is not here yet. */
export async function ensurePinnedBun({
  root = ROOT,
  env = process.env,
  platform = `${process.platform}-${process.arch}`,
  download = fetchArchive,
}: PinnedBunOptions & {
  download?: ((url: string) => Promise<Uint8Array>) | undefined;
} = {}): Promise<string> {
  const found = findPinnedBun({ root, env, platform });
  if (found) return found;
  const pin = readPin(root);
  const missing = missingBunMessage(root, env);
  if (env.WILDBOTS_BUN_DOWNLOAD === "0")
    throw new Error(`${missing} Downloading is off (WILDBOTS_BUN_DOWNLOAD=0).`);
  const name = ARCHIVES[platform];
  if (!name) throw new Error(`${missing} There is no pinned download for ${platform}.`);
  const checksums = JSON.parse(
    readFileSync(join(root, ".github", "bun-checksums.json"), "utf8"),
  ) as Record<string, Record<string, string>>;
  const expected = checksums[pin]?.[platform];
  if (!expected)
    throw new Error(`No ${platform} checksum for Bun ${pin} in .github/bun-checksums.json.`);

  const url = `https://github.com/oven-sh/bun/releases/download/bun-v${pin}/${name}.zip`;
  const archive = await download(url);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected)
    throw new Error(`Checksum mismatch for ${url}: expected ${expected}, got ${actual}.`);

  const target = cachedBun(env, pin, platform);
  mkdirSync(dirname(target), { recursive: true });
  // Unpacked beside the target and renamed, so an interrupted or parallel download never leaves half a binary.
  const staging = mkdtempSync(join(dirname(target), ".staging-"));
  try {
    const zip = join(staging, "bun.zip");
    writeFileSync(zip, archive);
    const unzip = spawnSync("unzip", ["-qj", zip, "-d", staging], { env, encoding: "utf8" });
    if (unzip.status !== 0)
      throw new Error(`unzip failed: ${unzip.error?.message ?? unzip.stderr.trim()}`);
    const binary = join(staging, "bun");
    chmodSync(binary, 0o755);
    const version = bunVersion(binary, env);
    if (version !== pin)
      throw new Error(`The downloaded Bun reports ${version ?? "nothing"}, expected ${pin}.`);
    renameSync(binary, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return target;
}

async function main([command, ...args]: string[]): Promise<number> {
  if (command !== undefined && command !== "exec") {
    console.error("Usage: pinned-bun.ts [exec ARGS...]");
    return 2;
  }
  const bun = await ensurePinnedBun();
  if (command === undefined) {
    console.log(bun);
    return 0;
  }
  const child = spawn(bun, args, { stdio: "inherit", env: { ...process.env, WILDBOTS_BUN: bun } });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => child.kill(signal));
  return new Promise<number>((done, fail) => {
    child.on("error", fail);
    child.on("exit", (code) => done(code ?? 1));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
