import { createHash } from "node:crypto";
import { childEnv } from "./child-env.js";
import { execFileAsync } from "./child-process.js";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { NativeHarnessKind } from "../shared/harness.js";
import type { ProviderUpdateInfo, ProviderUpdateState } from "../shared/provider-accounts.js";

const ANTIGRAVITY_MANIFEST_BASE =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const CLAUDE_NATIVE_LATEST_URL = "https://downloads.claude.ai/claude-code-releases/latest";
const CODEX_NPM_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";
const CODEX_RELEASES_BASE = "https://github.com/openai/codex/releases/download";
const PI_NPM_LATEST_URL = "https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest";
const CHECK_CACHE_TTL_MS = 15 * 60_000;
const CHECK_FAILURE_RETRY_MS = 60_000;
const CHECK_TIMEOUT_MS = 4_000;
const UPDATE_TIMEOUT_MS = 180_000;
/**
 * Claude Code links its native binary in an install script, which npm 12 skips unless it is
 * allowed, while still exiting 0. No other CLI here needs one.
 */
const CLAUDE_PACKAGE = "@anthropic-ai/claude-code";
/** For global installs. npm 10 and 11 accept it too; npm refuses it for a project install. */
const ALLOW_CLAUDE_SCRIPT = `--allow-scripts=${CLAUDE_PACKAGE}`;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

export function compareSemver(left: string | undefined, right: string | undefined): number | null {
  if (!left || !right) return null;
  const a = SEMVER_RE.exec(left.trim());
  const b = SEMVER_RE.exec(right.trim());
  if (!a || !b) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function antigravityTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (!["darwin", "linux"].includes(platform) || !["x64", "arm64"].includes(arch)) return null;
  const os = platform === "darwin" ? "darwin" : "linux";
  return `${os}_${arch === "x64" ? "amd64" : arch}`;
}

function codexStandaloneTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const key = `${platform}-${arch}`;
  const map: Record<string, string> = {
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
    "linux-arm64": "aarch64-unknown-linux-musl",
    "linux-x64": "x86_64-unknown-linux-musl",
  };
  return map[key] ?? null;
}

interface AntigravityManifest {
  version: string;
  url: string;
  sha512: string;
}

export function parseAntigravityManifest(
  raw: unknown,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): AntigravityManifest | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as { version?: unknown; url?: unknown; sha512?: unknown };
  if (
    typeof obj.version !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(obj.version) ||
    typeof obj.url !== "string" ||
    typeof obj.sha512 !== "string" ||
    !/^[a-fA-F0-9]{128}$/.test(obj.sha512)
  ) {
    return null;
  }
  const os = platform === "darwin" ? "mac" : "linux";
  const cpu = arch === "x64" ? "x64" : "arm64";
  const folder = `${platform}-${arch === "arm64" ? "arm" : "x64"}`;
  const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${obj.version}-`;
  const rest = obj.url.startsWith(prefix) ? obj.url.slice(prefix.length) : "";
  if (!/^\d+\//.test(rest) || rest.replace(/^\d+\//, "") !== `${folder}/cli_${os}_${cpu}.tar.gz`) {
    return null;
  }
  return { version: obj.version, url: obj.url, sha512: obj.sha512.toLowerCase() };
}

export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match) map.set(match[2]!, match[1]!.toLowerCase());
  }
  return map;
}

interface InstallStrategy {
  canUpdate: boolean;
  installKind: "native" | "standalone" | "npm_prefix" | "npm_global" | "manual";
  commandPath?: string;
  resolvedPath?: string;
  prefixDir?: string;
  manualCommand?: string;
}

const BINARY_BY_HARNESS: Record<NativeHarnessKind, string> = {
  codex: "codex",
  "claude-code": "claude",
  antigravity: "agy",
  pi: "pi",
  grok: "grok",
};

/** Where an installed CLI keeps its packages. Without these an update could not find them. */
const updaterEnvironment = () =>
  childEnv({
    driver: "claude-code",
    pass: [
      "BUN_INSTALL",
      "COREPACK_HOME",
      "PNPM_HOME",
      "npm_config_cache",
      "npm_config_prefix",
      "npm_config_registry",
      "npm_config_userconfig",
      "NPM_CONFIG_CACHE",
      "NPM_CONFIG_PREFIX",
      "NPM_CONFIG_REGISTRY",
      "NPM_CONFIG_USERCONFIG",
    ],
  });

/** Allows Claude Code's install script in a `--prefix` install, which takes it from package.json. */
async function allowClaudeScript(prefixDir: string): Promise<void> {
  const path = join(prefixDir, "package.json");
  const manifest = await readFile(path, "utf8").then(
    (text) => JSON.parse(text) as { allowScripts?: Record<string, boolean> },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return {} as { allowScripts?: Record<string, boolean> };
    },
  );
  manifest.allowScripts = { ...manifest.allowScripts, [CLAUDE_PACKAGE]: true };
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

async function findExecutable(
  binary: string,
  env = updaterEnvironment(),
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("which", [binary], {
      env,
      timeout: 2_000,
      windowsHide: true,
    });
    const first = stdout.trim().split(/\r?\n/)[0]?.trim();
    return first || undefined;
  } catch {
    return undefined;
  }
}

async function detectInstallStrategy(
  harness: NativeHarnessKind,
  resolveBinary: (binary: string) => Promise<string | undefined>,
): Promise<InstallStrategy> {
  const binary = BINARY_BY_HARNESS[harness];
  const commandPath = await resolveBinary(binary);
  if (!commandPath) {
    return { canUpdate: false, installKind: "manual" };
  }
  const resolvedPath = (await realpath(commandPath).catch(() => commandPath)).replaceAll("\\", "/");
  const normalizedCmd = commandPath.replaceAll("\\", "/");
  const isSymlink = await lstat(commandPath)
    .then((info) => info.isSymbolicLink())
    .catch(() => false);

  if (harness === "claude-code") {
    if (
      resolvedPath.includes("/.local/share/claude/") ||
      resolvedPath.includes("/claude/versions/") ||
      normalizedCmd.endsWith("/.local/bin/claude")
    ) {
      return {
        canUpdate: true,
        installKind: "native",
        commandPath,
        resolvedPath,
        manualCommand: "claude update",
      };
    }
    const npmIdx = resolvedPath.indexOf("/node_modules/@anthropic-ai/claude-code/");
    if (npmIdx > 0) {
      const prefixDir = resolvedPath.slice(0, npmIdx);
      const isGlobal = prefixDir.endsWith("/lib");
      return {
        canUpdate: true,
        installKind: isGlobal ? "npm_global" : "npm_prefix",
        commandPath,
        resolvedPath,
        ...(isGlobal ? {} : { prefixDir }),
        manualCommand: isGlobal
          ? `npm install -g ${ALLOW_CLAUDE_SCRIPT} ${CLAUDE_PACKAGE}@latest`
          : `npm pkg set "allowScripts.${CLAUDE_PACKAGE}=true" --json --prefix ${prefixDir} && ` +
            `npm install --prefix ${prefixDir} ${CLAUDE_PACKAGE}@latest`,
      };
    }
    return {
      canUpdate: false,
      installKind: "manual",
      commandPath,
      resolvedPath,
      manualCommand: "claude update",
    };
  }

  if (harness === "codex") {
    if (
      isSymlink &&
      (resolvedPath.includes("/.codex/packages/standalone/releases/") ||
        resolvedPath.includes("/runtime/codex"))
    ) {
      return {
        canUpdate: Boolean(codexStandaloneTarget()),
        installKind: "standalone",
        commandPath,
        resolvedPath,
      };
    }
    const npmIdx = resolvedPath.indexOf("/node_modules/@openai/codex/");
    if (npmIdx > 0) {
      const prefixDir = resolvedPath.slice(0, npmIdx);
      const isGlobal = prefixDir.endsWith("/lib");
      return {
        canUpdate: true,
        installKind: isGlobal ? "npm_global" : "npm_prefix",
        commandPath,
        resolvedPath,
        ...(isGlobal ? {} : { prefixDir }),
        manualCommand: isGlobal
          ? "npm install -g @openai/codex@latest"
          : `npm install --prefix ${prefixDir} @openai/codex@latest`,
      };
    }
    return {
      canUpdate: false,
      installKind: "manual",
      commandPath,
      resolvedPath,
      manualCommand: "npm install -g @openai/codex@latest",
    };
  }

  if (harness === "antigravity") {
    if (isSymlink && antigravityTarget()) {
      return {
        canUpdate: true,
        installKind: "standalone",
        commandPath,
        resolvedPath,
      };
    }
    return {
      canUpdate: false,
      installKind: "manual",
      commandPath,
      resolvedPath,
    };
  }

  if (harness === "pi") {
    const npmIdx = resolvedPath.indexOf("/node_modules/@earendil-works/pi-coding-agent/");
    if (npmIdx > 0) {
      const prefixDir = resolvedPath.slice(0, npmIdx);
      const isGlobal = prefixDir.endsWith("/lib");
      return {
        canUpdate: true,
        installKind: isGlobal ? "npm_global" : "npm_prefix",
        commandPath,
        resolvedPath,
        ...(isGlobal ? {} : { prefixDir }),
        manualCommand: isGlobal
          ? "npm install -g @earendil-works/pi-coding-agent@latest"
          : `npm install --prefix ${prefixDir} @earendil-works/pi-coding-agent@latest`,
      };
    }
    return {
      canUpdate: false,
      installKind: "manual",
      commandPath,
      resolvedPath,
      manualCommand: "npm install -g @earendil-works/pi-coding-agent@latest",
    };
  }

  return { canUpdate: false, installKind: "manual", commandPath, resolvedPath };
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Request aborted.");
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function fetchWithin<T>(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  read: (response: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`Request timed out after ${timeoutMs}ms.`)),
    timeoutMs,
  );
  timer.unref?.();
  try {
    const response = await raceAbort(
      fetchImpl(url, { signal: controller.signal }),
      controller.signal,
    );
    return await read(response, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    if (bytesWritten <= 0) throw new Error("Failed writing downloaded release archive.");
    offset += bytesWritten;
  }
}

async function downloadAndVerify(
  fetchImpl: typeof fetch,
  url: string,
  algorithm: "sha256" | "sha512",
  expectedHex: string,
  destination: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<void> {
  await fetchWithin(fetchImpl, url, timeoutMs, async (response, signal) => {
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Download failed (HTTP ${response.status}).`);
    }
    if (!response.body) {
      throw new Error("Downloaded release archive had an unexpected size.");
    }
    const reader = response.body.getReader();
    const handle = await open(destination, "w");
    const hash = createHash(algorithm);
    let totalBytes = 0;
    let succeeded = false;
    try {
      while (true) {
        const { done, value } = await raceAbort(reader.read(), signal);
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          throw new Error("Downloaded release archive had an unexpected size.");
        }
        hash.update(value);
        await writeAll(handle, value);
      }
      if (totalBytes === 0) {
        throw new Error("Downloaded release archive had an unexpected size.");
      }
      const actual = hash.digest("hex");
      if (actual !== expectedHex.toLowerCase()) {
        throw new Error("Downloaded release failed checksum verification.");
      }
      succeeded = true;
    } finally {
      if (!succeeded) void reader.cancel().catch(() => undefined);
      await handle.close().catch(() => undefined);
      if (!succeeded) await rm(destination, { force: true }).catch(() => undefined);
    }
  });
}

async function swapSymlink(linkPath: string, targetPath: string): Promise<void> {
  const dir = dirname(linkPath);
  const tmpLink = join(dir, `.${basename(linkPath)}.tmp-${process.pid}-${Date.now()}`);
  await symlink(targetPath, tmpLink);
  try {
    await rename(tmpLink, linkPath);
  } catch (error) {
    await rm(tmpLink, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface ProviderUpdater {
  inspect(
    harness: NativeHarnessKind,
    installedVersion: string | undefined,
    options?: { refresh?: boolean },
  ): Promise<ProviderUpdateInfo>;
  update(
    harness: NativeHarnessKind,
    installedVersion: string | undefined,
  ): Promise<{ ok: boolean; version?: string; message: string }>;
}

export interface ProviderUpdaterOptions {
  fetchImpl?: typeof fetch;
  resolveBinary?: (binary: string) => Promise<string | undefined>;
  runCommand?: (
    command: string,
    args: string[],
    options?: { timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  now?: () => number;
  platform?: NodeJS.Platform;
  arch?: string;
  checkTimeoutMs?: number;
  updateTimeoutMs?: number;
  maxDownloadBytes?: number;
}

export function createProviderUpdater(options: ProviderUpdaterOptions = {}): ProviderUpdater {
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveBinary = options.resolveBinary ?? findExecutable;
  const checkTimeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  const updateTimeoutMs = options.updateTimeoutMs ?? UPDATE_TIMEOUT_MS;
  const maxDownloadBytes = options.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES;
  const runCommand =
    options.runCommand ??
    (async (command: string, args: string[], opts?: { timeoutMs?: number }) => {
      const { stdout, stderr } = await execFileAsync(command, args, {
        env: updaterEnvironment(),
        timeout: opts?.timeoutMs ?? updateTimeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      return { stdout, stderr };
    });
  const now = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  const latestCache = new Map<
    NativeHarnessKind,
    { expiresAt: number; latestVersion: string | null; manifest?: AntigravityManifest }
  >();
  const states = new Map<
    NativeHarnessKind,
    {
      state: ProviderUpdateState;
      message?: string;
      startedAt?: string;
      finishedAt?: string;
      inFlight?: Promise<{ ok: boolean; version?: string; message: string }>;
    }
  >();

  async function lookupLatest(
    harness: NativeHarnessKind,
    force = false,
  ): Promise<{ latestVersion: string | null; manifest?: AntigravityManifest }> {
    const cached = latestCache.get(harness);
    if (!force && cached && now() < cached.expiresAt) {
      return { latestVersion: cached.latestVersion, manifest: cached.manifest };
    }
    let latestVersion: string | null = null;
    let manifest: AntigravityManifest | undefined;
    try {
      if (harness === "antigravity") {
        const target = antigravityTarget(platform, arch);
        if (target) {
          const parsed = await fetchWithin(
            fetchImpl,
            `${ANTIGRAVITY_MANIFEST_BASE}/${target}.json`,
            checkTimeoutMs,
            async (resp, signal) => {
              if (!resp.ok) {
                await resp.body?.cancel().catch(() => undefined);
                return null;
              }
              return parseAntigravityManifest(await raceAbort(resp.json(), signal), platform, arch);
            },
          );
          if (parsed) {
            latestVersion = parsed.version;
            manifest = parsed;
          }
        }
      } else if (harness === "claude-code") {
        const text = await fetchWithin(
          fetchImpl,
          CLAUDE_NATIVE_LATEST_URL,
          checkTimeoutMs,
          async (resp, signal) => {
            if (!resp.ok) {
              await resp.body?.cancel().catch(() => undefined);
              return null;
            }
            return (await raceAbort(resp.text(), signal)).trim();
          },
        );
        if (text && /^\d+\.\d+\.\d+/.test(text)) latestVersion = text;
      } else if (harness === "codex") {
        const data = await fetchWithin(
          fetchImpl,
          CODEX_NPM_LATEST_URL,
          checkTimeoutMs,
          async (resp, signal) => {
            if (!resp.ok) {
              await resp.body?.cancel().catch(() => undefined);
              return null;
            }
            return (await raceAbort(resp.json(), signal)) as { version?: unknown };
          },
        );
        if (data && typeof data.version === "string" && SEMVER_RE.test(data.version)) {
          latestVersion = data.version;
        }
      } else if (harness === "pi") {
        const data = await fetchWithin(
          fetchImpl,
          PI_NPM_LATEST_URL,
          checkTimeoutMs,
          async (resp, signal) => {
            if (!resp.ok) {
              await resp.body?.cancel().catch(() => undefined);
              return null;
            }
            return (await raceAbort(resp.json(), signal)) as { version?: unknown };
          },
        );
        if (data && typeof data.version === "string" && SEMVER_RE.test(data.version)) {
          latestVersion = data.version;
        }
      }
    } catch {
      latestVersion = null;
      manifest = undefined;
    }
    if (latestVersion) {
      latestCache.set(harness, {
        expiresAt: now() + CHECK_CACHE_TTL_MS,
        latestVersion,
        manifest,
      });
      return { latestVersion, manifest };
    }
    if (cached?.latestVersion) {
      latestCache.set(harness, {
        expiresAt: now() + CHECK_FAILURE_RETRY_MS,
        latestVersion: cached.latestVersion,
        manifest: cached.manifest,
      });
      return { latestVersion: cached.latestVersion, manifest: cached.manifest };
    }
    latestCache.set(harness, {
      expiresAt: now() + CHECK_FAILURE_RETRY_MS,
      latestVersion: null,
    });
    return { latestVersion: null };
  }

  async function executeUpdate(
    harness: NativeHarnessKind,
    installedVersion: string | undefined,
  ): Promise<{ ok: boolean; version?: string; message: string }> {
    const strategy = await detectInstallStrategy(harness, resolveBinary);
    if (!strategy.canUpdate || !strategy.commandPath) {
      throw new Error(
        strategy.manualCommand
          ? `Automatic update is unavailable for this install. Run: ${strategy.manualCommand}`
          : "Automatic update is unavailable for this provider installation.",
      );
    }

    if (harness === "claude-code") {
      if (strategy.installKind === "native") {
        await runCommand(strategy.commandPath, ["update"]);
      } else if (strategy.installKind === "npm_prefix" && strategy.prefixDir) {
        await allowClaudeScript(strategy.prefixDir);
        await runCommand("npm", [
          "install",
          "--prefix",
          strategy.prefixDir,
          `${CLAUDE_PACKAGE}@latest`,
        ]);
      } else {
        await runCommand("npm", ["install", "-g", ALLOW_CLAUDE_SCRIPT, `${CLAUDE_PACKAGE}@latest`]);
      }
      const { stdout } = await runCommand(strategy.commandPath, ["--version"], {
        timeoutMs: 10_000,
      });
      const nextVersion = /\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/.exec(stdout)?.[0];
      return {
        ok: true,
        version: nextVersion,
        message: nextVersion ? `Updated Claude Code to ${nextVersion}.` : "Updated Claude Code.",
      };
    }

    if (harness === "pi") {
      if (strategy.installKind === "npm_prefix" && strategy.prefixDir) {
        await runCommand("npm", [
          "install",
          "--prefix",
          strategy.prefixDir,
          "@earendil-works/pi-coding-agent@latest",
        ]);
      } else {
        await runCommand("npm", ["install", "-g", "@earendil-works/pi-coding-agent@latest"]);
      }
      const { stdout } = await runCommand(strategy.commandPath, ["--version"], {
        timeoutMs: 10_000,
      });
      const nextVersion = /\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/.exec(stdout)?.[0];
      return {
        ok: true,
        version: nextVersion,
        message: nextVersion ? `Updated Pi to ${nextVersion}.` : "Updated Pi.",
      };
    }

    if (harness === "antigravity") {
      const { latestVersion, manifest } = await lookupLatest("antigravity", true);
      if (!manifest || !latestVersion) {
        throw new Error("Could not read the latest Antigravity release manifest.");
      }
      if (installedVersion && compareSemver(installedVersion, latestVersion) === 0) {
        return {
          ok: true,
          version: installedVersion,
          message: `Antigravity ${installedVersion} is already up to date.`,
        };
      }
      const runtimeParent =
        strategy.resolvedPath && /\/antigravity-v[^/]+\//.test(strategy.resolvedPath)
          ? dirname(dirname(strategy.resolvedPath))
          : join(homedir(), ".local", "share", "agent-interface", "runtime");
      const targetDir = join(runtimeParent, `antigravity-v${latestVersion}`);
      const staging = await mkdtemp(join(tmpdir(), "wildbots-agy-update-"));
      try {
        const archivePath = join(staging, "antigravity.tar.gz");
        await downloadAndVerify(
          fetchImpl,
          manifest.url,
          "sha512",
          manifest.sha512,
          archivePath,
          updateTimeoutMs,
          maxDownloadBytes,
        );
        await mkdir(targetDir, { recursive: true });
        await runCommand("tar", ["-xzf", archivePath, "-C", targetDir]);
        const binPath = join(targetDir, "antigravity");
        await chmod(binPath, 0o755);
        await runCommand(binPath, ["--version"], { timeoutMs: 10_000 });
        await swapSymlink(strategy.commandPath, binPath);
        return {
          ok: true,
          version: latestVersion,
          message: `Updated Antigravity to ${latestVersion}.`,
        };
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (harness === "codex") {
      if (strategy.installKind === "npm_prefix" && strategy.prefixDir) {
        await runCommand("npm", [
          "install",
          "--prefix",
          strategy.prefixDir,
          "@openai/codex@latest",
        ]);
      } else if (strategy.installKind === "npm_global") {
        await runCommand("npm", ["install", "-g", "@openai/codex@latest"]);
      } else {
        const target = codexStandaloneTarget(platform, arch);
        const { latestVersion } = await lookupLatest("codex", true);
        if (!target || !latestVersion) {
          throw new Error("Could not determine the latest standalone Codex release.");
        }
        if (installedVersion && compareSemver(installedVersion, latestVersion) === 0) {
          return {
            ok: true,
            version: installedVersion,
            message: `Codex ${installedVersion} is already up to date.`,
          };
        }
        const releaseBase = `${CODEX_RELEASES_BASE}/rust-v${latestVersion}`;
        const sumsText = await fetchWithin(
          fetchImpl,
          `${releaseBase}/codex-package_SHA256SUMS`,
          Math.min(15_000, updateTimeoutMs),
          async (resp, signal) => {
            if (!resp.ok) {
              await resp.body?.cancel().catch(() => undefined);
              throw new Error(`Could not fetch Codex checksums (HTTP ${resp.status}).`);
            }
            return await raceAbort(resp.text(), signal);
          },
        );
        const fileName = `codex-package-${target}.tar.gz`;
        const sha256 = parseSha256Sums(sumsText).get(fileName);
        if (!sha256) throw new Error(`No checksum published for ${fileName}.`);

        const releasesRoot =
          strategy.resolvedPath && strategy.resolvedPath.includes("/releases/")
            ? strategy.resolvedPath.slice(
                0,
                strategy.resolvedPath.indexOf("/releases/") + "/releases".length,
              )
            : join(homedir(), ".codex", "packages", "standalone", "releases");
        const targetDir = join(releasesRoot, `${latestVersion}-${target}`);
        const staging = await mkdtemp(join(tmpdir(), "wildbots-codex-update-"));
        try {
          const archivePath = join(staging, fileName);
          await downloadAndVerify(
            fetchImpl,
            `${releaseBase}/${fileName}`,
            "sha256",
            sha256,
            archivePath,
            updateTimeoutMs,
            maxDownloadBytes,
          );
          await mkdir(targetDir, { recursive: true });
          await runCommand("tar", ["-xzf", archivePath, "-C", targetDir]);
          const binPath = join(targetDir, "bin", "codex");
          await chmod(binPath, 0o755);
          await runCommand(binPath, ["--version"], { timeoutMs: 10_000 });
          await swapSymlink(strategy.commandPath, binPath);
        } finally {
          await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      const { stdout } = await runCommand(strategy.commandPath, ["--version"], {
        timeoutMs: 10_000,
      });
      const nextVersion = /\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/.exec(stdout)?.[0];
      return {
        ok: true,
        version: nextVersion,
        message: nextVersion ? `Updated Codex to ${nextVersion}.` : "Updated Codex.",
      };
    }

    throw new Error("Automatic update is not supported for this provider.");
  }

  return {
    async inspect(harness, installedVersion, opts) {
      const [strategy, latest] = await Promise.all([
        detectInstallStrategy(harness, resolveBinary),
        installedVersion
          ? lookupLatest(harness, opts?.refresh)
          : Promise.resolve({ latestVersion: null }),
      ]);
      const cmp = compareSemver(installedVersion, latest.latestVersion ?? undefined);
      const updateAvailable = cmp !== null && cmp < 0;
      const status = states.get(harness);
      return {
        ...(latest.latestVersion ? { latestVersion: latest.latestVersion } : {}),
        updateAvailable,
        canUpdate: strategy.canUpdate,
        state: status?.state ?? "idle",
        ...(status?.message ? { message: status.message } : {}),
        ...(status?.startedAt ? { startedAt: status.startedAt } : {}),
        ...(status?.finishedAt ? { finishedAt: status.finishedAt } : {}),
        ...(strategy.manualCommand ? { manualCommand: strategy.manualCommand } : {}),
      };
    },

    async update(harness, installedVersion) {
      const existing = states.get(harness);
      if (existing?.inFlight) return existing.inFlight;
      const startedAt = new Date(now()).toISOString();
      const work = (async () => {
        try {
          const result = await executeUpdate(harness, installedVersion);
          latestCache.delete(harness);
          states.set(harness, {
            state: "succeeded",
            message: result.message,
            startedAt,
            finishedAt: new Date(now()).toISOString(),
          });
          return result;
        } catch (error) {
          const message = error instanceof Error ? error.message : "Provider update failed.";
          states.set(harness, {
            state: "failed",
            message,
            startedAt,
            finishedAt: new Date(now()).toISOString(),
          });
          throw error;
        }
      })();
      states.set(harness, { state: "running", message: "Updating…", startedAt, inFlight: work });
      return work;
    },
  };
}
