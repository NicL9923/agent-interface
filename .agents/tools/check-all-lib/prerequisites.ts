/**
 * Host prerequisite checks: lockfile parity, Node engine version, PATH lookup, podman, WebKit probe, and pinned Bun.
 */

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { ensurePinnedBun } from "../../../scripts/pinned-bun.ts";
import { Refusal, WEBKIT_PROBE, type LockfileEntry, type ParsedLockfile } from "./types.ts";

export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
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

function unquoteYamlKey(raw: string): string {
  const key = raw.trim();
  if (key.length >= 2 && key[0] === key[key.length - 1] && (key[0] === "'" || key[0] === '"')) {
    return key.slice(1, -1);
  }
  return key;
}

function splitPkgKey(key: string): [string, string] {
  const base = key.split("(", 1)[0] ?? "";
  const at = base.lastIndexOf("@");
  if (at <= 0) return [base, ""];
  return [base.slice(0, at), base.slice(at + 1)];
}

export function parsePnpmLock(text: string): ParsedLockfile {
  let hasVersion = false;
  let section: string | null = null;
  let currentPkg: string | null = null;
  let currentSnap: string | null = null;
  const packages: Record<string, LockfileEntry> = {};
  const optionalSnaps = new Set<string>();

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
          const entry = packages[currentPkg];
          if (entry) entry.optional = true;
        }
      }
    } else if (section === "snapshots") {
      if (indent === 2 && stripped.endsWith(":")) {
        currentSnap = unquoteYamlKey(stripped.slice(0, -1)).split("(", 1)[0] ?? null;
      } else if (indent === 4 && currentSnap !== null && stripped === "optional: true") {
        optionalSnaps.add(currentSnap);
      }
    }
  }
  if (!hasVersion) throw new Error("not a pnpm lockfile (missing lockfileVersion)");
  for (const key of optionalSnaps) {
    const entry = packages[key];
    if (entry) entry.optional = true;
  }
  return { packages };
}

export function lockDrift(lock: ParsedLockfile, installed: ParsedLockfile): string[] {
  const wanted = lock.packages;
  const present = installed.packages;
  const wantedByName = new Map<string, Set<string>>();
  for (const key of Object.keys(wanted)) {
    const [name, version] = splitPkgKey(key);
    let versions = wantedByName.get(name);
    if (!versions) {
      versions = new Set<string>();
      wantedByName.set(name, versions);
    }
    versions.add(version);
  }
  const problems: string[] = [];
  const reportedNames = new Set<string>();
  for (const key of Object.keys(present)) {
    if (!(key in wanted)) {
      const [name, version] = splitPkgKey(key);
      const wantedVersions = wantedByName.get(name);
      if (wantedVersions && wantedVersions.size === 1) {
        const expected = [...wantedVersions][0];
        problems.push(`${name} is ${version} but pnpm-lock.yaml has ${expected}`);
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

export function checkInstall(root: string): string[] {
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
  let lock: ParsedLockfile;
  let installed: ParsedLockfile;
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

export function checkNode(root: string, env: NodeJS.ProcessEnv = process.env): void {
  const script =
    "import { readFileSync } from 'node:fs'; import { satisfiesEngine } from './scripts/node-engine.ts';" +
    "const range = JSON.parse(readFileSync('package.json', 'utf8')).engines.node;" +
    "console.log(JSON.stringify({ ok: satisfiesEngine(process.version, range), version: process.version, range }));";
  const result = spawnSync("node", ["--input-type=module", "-e", script], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  if (result.error && "code" in result.error && result.error.code === "ENOENT") {
    throw new Refusal(
      'node is not on PATH. Fix: export PATH="$HOME/.local/share/fnm:$PATH"; eval "$(fnm env)"',
    );
  }
  if (result.status !== 0) {
    throw new Refusal(
      `node could not read scripts/node-engine.ts: ${(result.stderr ?? "").trim().slice(-300)}`,
    );
  }
  const info = JSON.parse(result.stdout) as { ok: boolean; version: string; range: string };
  if (!info.ok) {
    const wantedPath = join(root, ".node-version");
    const wanted = existsSync(wantedPath) ? readFileSync(wantedPath, "utf8").trim() : "";
    throw new Refusal(
      `node ${info.version} is outside package.json engines.node (${info.range}).` +
        (wanted ? ` Fix: fnm use ${wanted}` : ""),
    );
  }
}

function firstSentence(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  const match = cleaned.match(/Host system is missing dependencies[^.]*\./);
  if (match) return match[0];
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !/^[╔═╗║╚╝─]+$/.test(l));
  return (line ?? cleaned).slice(0, 200);
}

export function webkitFailure(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 60_000,
): string | null {
  const result = spawnSync("node", ["--input-type=module", "-e", WEBKIT_PROBE], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (result.error && "code" in result.error && result.error.code === "ETIMEDOUT") {
    return `it did not start within ${timeoutMs / 1000}s`;
  }
  const lines = (result.stdout ?? "").trim().split(/\r?\n/).filter(Boolean);
  const lastLine = lines[lines.length - 1];
  try {
    if (!lastLine) throw new Error("empty output");
    const info = JSON.parse(lastLine) as { ok: boolean; message?: unknown };
    return info.ok ? null : firstSentence(String(info.message));
  } catch {
    const tail = ((result.stderr || result.stdout) ?? "").trim().slice(-300);
    return `the launch check failed: ${tail}`;
  }
}

export function playwrightImage(root: string): string {
  const pkgPath = join(root, "node_modules/@playwright/test/package.json");
  let version: string;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version !== "string" || !parsed.version) throw new Error("missing version");
    version = parsed.version;
  } catch (error) {
    throw new Refusal(
      `Could not read the @playwright/test version from ${pkgPath} (${error instanceof Error ? error.message : String(error)}). Fix: pnpm install --frozen-lockfile`,
    );
  }
  const digestsPath = join(root, ".github/playwright-image-digests.json");
  let digest: unknown;
  try {
    const digests = JSON.parse(readFileSync(digestsPath, "utf8")) as Record<string, unknown>;
    digest = digests[version];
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

export function findPodman(env: NodeJS.ProcessEnv = process.env): string | null {
  const res = spawnSync("which", ["podman"], { env, encoding: "utf8" });
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

export interface ResolvedBun {
  bin?: string | undefined;
  error?: string | undefined;
}

/** The pinned Bun (see scripts/pinned-bun.ts), downloaded on first use, or why it cannot be had. */
export async function resolveBun(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedBun> {
  try {
    return { bin: await ensurePinnedBun({ root, env }) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
