import { createHash } from "node:crypto";
import { unsupportedCliVersion } from "./harness/cli-version-policy.js";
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
const CODEX_RELEASES_BASE = "https://github.com/openai/codex/releases/download";
const NPM_REGISTRY_BASE = "https://registry.npmjs.org";
const CHECK_CACHE_TTL_MS = 15 * 60_000;
const CHECK_FAILURE_RETRY_MS = 60_000;
const CHECK_TIMEOUT_MS = 4_000;
const UPDATE_TIMEOUT_MS = 180_000;
// npm 12 skips the postinstall that links the native binary unless explicitly allowed.
const nativeLaunchers = new Set(["@anthropic-ai/claude-code", "@opencode/cli"]);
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
    if (match?.[1] && match[2]) map.set(match[2], match[1].toLowerCase());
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

interface LatestResult {
  latestVersion: string | null;
  manifest?: AntigravityManifest;
  /** True only when the live registry/manifest lookup returned this version (not a stale cache fallback). */
  fresh?: boolean;
}

function preflightVersionedUpdate(
  label: string,
  installedVersion: string | undefined,
  latest: LatestResult,
): UpdateOutcome | null {
  if (!latest.fresh || !latest.latestVersion) {
    throw new Error(`Could not determine the latest ${label} release.`);
  }
  if (!installedVersion) return null;
  const cmp = compareSemver(installedVersion, latest.latestVersion);
  if (cmp === null) {
    throw new Error(
      `Could not compare installed ${label} ${installedVersion} with ${latest.latestVersion}.`,
    );
  }
  if (cmp === 0) {
    return {
      ok: true,
      version: installedVersion,
      message: `${label} ${installedVersion} is already up to date.`,
    };
  }
  if (cmp > 0) {
    return {
      ok: true,
      version: installedVersion,
      message: `${label} ${installedVersion} is newer than the latest published release (${latest.latestVersion}).`,
    };
  }
  return null;
}

interface UpdateOutcome {
  ok: boolean;
  version?: string;
  message: string;
}

interface RecipeContext {
  resolveBinary: typeof findExecutable;
  fetchImpl: typeof fetch;
  runCommand: (
    command: string,
    args: string[],
    options?: { timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  platform: NodeJS.Platform;
  arch: string;
  checkTimeoutMs: number;
  updateTimeoutMs: number;
  maxDownloadBytes: number;
  lookupLatest: (harness: NativeHarnessKind, force?: boolean) => Promise<LatestResult>;
}

interface NativeDetectInput {
  commandPath: string;
  resolvedPath: string;
  normalizedCmd: string;
  isSymlink: boolean;
  platform: NodeJS.Platform;
  arch: string;
}

interface ProviderRecipe {
  label: string;
  binary: string;
  npmPackage?: string;
  manualCommand?: string;
  detectNative?: (input: NativeDetectInput) => InstallStrategy | null;
  latest: (ctx: RecipeContext) => Promise<LatestResult>;
  native?: (
    ctx: RecipeContext,
    strategy: InstallStrategy,
    installedVersion: string | undefined,
  ) => Promise<UpdateOutcome | void>;
}

/** Where an installed CLI keeps its packages. Without these an update could not find them. */
const updaterEnvironment = (command?: string) =>
  childEnv({
    driver: command && basename(command) === "grok" ? "grok" : "claude-code",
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

async function allowLauncherScript(prefixDir: string, pkg: string): Promise<void> {
  const path = join(prefixDir, "package.json");
  const manifest: { allowScripts?: Record<string, boolean> } = await readFile(path, "utf8").then(
    (text) => JSON.parse(text) as { allowScripts?: Record<string, boolean> },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return {};
    },
  );
  manifest.allowScripts = { ...manifest.allowScripts, [pkg]: true };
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

async function lookupNpmLatest(ctx: RecipeContext, pkg: string): Promise<LatestResult> {
  const data = await fetchWithin(
    ctx.fetchImpl,
    `${NPM_REGISTRY_BASE}/${pkg}/latest`,
    ctx.checkTimeoutMs,
    async (resp, signal) => {
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => undefined);
        return null;
      }
      return (await raceAbort(resp.json(), signal)) as { version?: unknown };
    },
  );
  if (data && typeof data.version === "string" && SEMVER_RE.test(data.version)) {
    return { latestVersion: data.version };
  }
  return { latestVersion: null };
}

const npmTarget = (pkg: string) => (pkg === "@opencode/cli" ? "@opencode/cli@2" : `${pkg}@latest`);

async function npmInstall(
  ctx: RecipeContext,
  strategy: InstallStrategy,
  pkg: string,
): Promise<void> {
  if (strategy.installKind === "npm_prefix" && strategy.prefixDir) {
    if (nativeLaunchers.has(pkg)) await allowLauncherScript(strategy.prefixDir, pkg);
    await ctx.runCommand("npm", ["install", "--prefix", strategy.prefixDir, npmTarget(pkg)]);
  } else {
    const allow = nativeLaunchers.has(pkg) ? [`--allow-scripts=${pkg}`] : [];
    await ctx.runCommand("npm", ["install", "-g", ...allow, npmTarget(pkg)]);
  }
}

async function installedVersionOf(
  ctx: RecipeContext,
  commandPath: string,
): Promise<string | undefined> {
  const { stdout } = await ctx.runCommand(commandPath, ["--version"], { timeoutMs: 10_000 });
  return /\bv?(\d+\.\d+\.\d+(?:-[\w.-]+)?)\b/.exec(stdout)?.[1];
}

async function installArchive(
  ctx: RecipeContext,
  spec: {
    stagingPrefix: string;
    archiveName: string;
    url: string;
    algorithm: "sha256" | "sha512";
    hash: string;
    targetDir: string;
    binPath: string;
    linkPath: string;
  },
): Promise<void> {
  const staging = await mkdtemp(join(tmpdir(), spec.stagingPrefix));
  try {
    const archivePath = join(staging, spec.archiveName);
    await downloadAndVerify(
      ctx.fetchImpl,
      spec.url,
      spec.algorithm,
      spec.hash,
      archivePath,
      ctx.updateTimeoutMs,
      ctx.maxDownloadBytes,
    );
    await mkdir(spec.targetDir, { recursive: true });
    await ctx.runCommand("tar", ["-xzf", archivePath, "-C", spec.targetDir]);
    await chmod(spec.binPath, 0o755);
    await ctx.runCommand(spec.binPath, ["--version"], { timeoutMs: 10_000 });
    await swapSymlink(spec.linkPath, spec.binPath);
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

const RECIPES: Record<NativeHarnessKind, ProviderRecipe> = {
  "claude-code": {
    label: "Claude Code",
    binary: "claude",
    npmPackage: "@anthropic-ai/claude-code",
    manualCommand: "claude update",
    detectNative: ({ commandPath, resolvedPath, normalizedCmd }) =>
      resolvedPath.includes("/.local/share/claude/") ||
      resolvedPath.includes("/claude/versions/") ||
      normalizedCmd.endsWith("/.local/bin/claude")
        ? {
            canUpdate: true,
            installKind: "native",
            commandPath,
            resolvedPath,
            manualCommand: "claude update",
          }
        : null,
    latest: async (ctx) => {
      const text = await fetchWithin(
        ctx.fetchImpl,
        CLAUDE_NATIVE_LATEST_URL,
        ctx.checkTimeoutMs,
        async (resp, signal) => {
          if (!resp.ok) {
            await resp.body?.cancel().catch(() => undefined);
            return null;
          }
          return (await raceAbort(resp.text(), signal)).trim();
        },
      );
      return { latestVersion: text && /^\d+\.\d+\.\d+/.test(text) ? text : null };
    },
    native: async (ctx, strategy) => {
      await ctx.runCommand(strategy.commandPath!, ["update"]);
    },
  },
  codex: {
    label: "Codex",
    binary: "codex",
    npmPackage: "@openai/codex",
    manualCommand: "npm install -g @openai/codex@latest",
    detectNative: ({ commandPath, resolvedPath, isSymlink, platform, arch }) =>
      isSymlink &&
      (resolvedPath.includes("/.codex/packages/standalone/releases/") ||
        resolvedPath.includes("/runtime/codex"))
        ? {
            canUpdate: Boolean(codexStandaloneTarget(platform, arch)),
            installKind: "standalone",
            commandPath,
            resolvedPath,
          }
        : null,
    latest: (ctx) => lookupNpmLatest(ctx, "@openai/codex"),
    native: async (ctx, strategy, installedVersion) => {
      const target = codexStandaloneTarget(ctx.platform, ctx.arch);
      const latest = await ctx.lookupLatest("codex", true);
      if (!target) {
        throw new Error("Could not determine the latest standalone Codex release.");
      }
      const skip = preflightVersionedUpdate("Codex", installedVersion, latest);
      if (skip) return skip;
      const latestVersion = latest.latestVersion;
      if (!latestVersion) {
        throw new Error("Could not determine the latest standalone Codex release.");
      }
      const releaseBase = `${CODEX_RELEASES_BASE}/rust-v${latestVersion}`;
      const sumsText = await fetchWithin(
        ctx.fetchImpl,
        `${releaseBase}/codex-package_SHA256SUMS`,
        Math.min(15_000, ctx.updateTimeoutMs),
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
      await installArchive(ctx, {
        stagingPrefix: "wildbots-codex-update-",
        archiveName: fileName,
        url: `${releaseBase}/${fileName}`,
        algorithm: "sha256",
        hash: sha256,
        targetDir,
        binPath: join(targetDir, "bin", "codex"),
        linkPath: strategy.commandPath!,
      });
      return undefined;
    },
  },
  antigravity: {
    label: "Antigravity",
    binary: "agy",
    detectNative: ({ commandPath, resolvedPath, isSymlink, platform, arch }) =>
      isSymlink && antigravityTarget(platform, arch)
        ? {
            canUpdate: true,
            installKind: "standalone",
            commandPath,
            resolvedPath,
          }
        : null,
    latest: async (ctx) => {
      const target = antigravityTarget(ctx.platform, ctx.arch);
      if (!target) return { latestVersion: null };
      const parsed = await fetchWithin(
        ctx.fetchImpl,
        `${ANTIGRAVITY_MANIFEST_BASE}/${target}.json`,
        ctx.checkTimeoutMs,
        async (resp, signal) => {
          if (!resp.ok) {
            await resp.body?.cancel().catch(() => undefined);
            return null;
          }
          return parseAntigravityManifest(
            await raceAbort(resp.json(), signal),
            ctx.platform,
            ctx.arch,
          );
        },
      );
      return parsed ? { latestVersion: parsed.version, manifest: parsed } : { latestVersion: null };
    },
    native: async (ctx, strategy, installedVersion) => {
      const latest = await ctx.lookupLatest("antigravity", true);
      if (!latest.manifest) {
        throw new Error("Could not read the latest Antigravity release manifest.");
      }
      const skip = preflightVersionedUpdate("Antigravity", installedVersion, latest);
      if (skip) return skip;
      const latestVersion = latest.latestVersion!;
      const manifest = latest.manifest;
      const runtimeParent =
        strategy.resolvedPath && /\/antigravity-v[^/]+\//.test(strategy.resolvedPath)
          ? dirname(dirname(strategy.resolvedPath))
          : join(homedir(), ".local", "share", "agent-interface", "runtime");
      const targetDir = join(runtimeParent, `antigravity-v${latestVersion}`);
      await installArchive(ctx, {
        stagingPrefix: "wildbots-agy-update-",
        archiveName: "antigravity.tar.gz",
        url: manifest.url,
        algorithm: "sha512",
        hash: manifest.sha512,
        targetDir,
        binPath: join(targetDir, "antigravity"),
        linkPath: strategy.commandPath!,
      });
      return {
        ok: true,
        version: latestVersion,
        message: `Updated Antigravity to ${latestVersion}.`,
      };
    },
  },
  opencode: {
    label: "OpenCode",
    binary: "opencode",
    npmPackage: "@opencode/cli",
    manualCommand: "npm install -g --allow-scripts=@opencode/cli @opencode/cli@2",
    latest: (ctx) => lookupNpmLatest(ctx, "@opencode/cli"),
  },
  pi: {
    label: "Pi",
    binary: "pi",
    npmPackage: "@earendil-works/pi-coding-agent",
    manualCommand: "npm install -g @earendil-works/pi-coding-agent@latest",
    latest: (ctx) => lookupNpmLatest(ctx, "@earendil-works/pi-coding-agent"),
  },
  grok: {
    label: "Grok",
    binary: "grok",
    detectNative: ({ commandPath, resolvedPath }) =>
      /\/downloads\/agent-host-2\.\d+\.\d+-/.test(resolvedPath)
        ? { commandPath, resolvedPath, canUpdate: true, installKind: "native" }
        : null,
    latest: async (ctx) => {
      const command = await ctx.resolveBinary("grok");
      if (!command) return { latestVersion: null };
      const { stdout } = await ctx.runCommand(command, ["update", "--check", "--json"], {
        timeoutMs: ctx.checkTimeoutMs,
      });
      const result = JSON.parse(stdout) as {
        currentVersion?: string;
        installedVersion?: string;
        latestVersion?: unknown;
        error?: unknown;
      };
      return {
        latestVersion:
          !result.error &&
          !unsupportedCliVersion("grok", result.currentVersion) &&
          !unsupportedCliVersion("grok", result.installedVersion) &&
          typeof result.latestVersion === "string" &&
          !unsupportedCliVersion("grok", result.latestVersion)
            ? result.latestVersion
            : null,
      };
    },
    native: async (ctx, strategy, installedVersion) => {
      const latest = await ctx.lookupLatest("grok", true);
      const done = preflightVersionedUpdate("Grok", installedVersion, latest);
      if (done) return done;
      await ctx.runCommand(strategy.commandPath!, ["update", "--version", latest.latestVersion!]);
      return undefined;
    },
  },
};

function detectNpmStrategy(
  recipe: ProviderRecipe,
  commandPath: string,
  resolvedPath: string,
): InstallStrategy | null {
  const pkg = recipe.npmPackage;
  if (!pkg) return null;
  const npmIdx = resolvedPath.indexOf(`/node_modules/${pkg}/`);
  if (npmIdx <= 0) return null;
  const prefixDir = resolvedPath.slice(0, npmIdx);
  const isGlobal = prefixDir.endsWith("/lib");
  const allow = nativeLaunchers.has(pkg);
  const manualCommand = isGlobal
    ? `npm install -g ${allow ? `--allow-scripts=${pkg} ` : ""}${npmTarget(pkg)}`
    : (allow ? `npm pkg set "allowScripts.${pkg}=true" --json --prefix ${prefixDir} && ` : "") +
      `npm install --prefix ${prefixDir} ${npmTarget(pkg)}`;
  return {
    canUpdate: true,
    installKind: isGlobal ? "npm_global" : "npm_prefix",
    commandPath,
    resolvedPath,
    ...(isGlobal ? {} : { prefixDir }),
    manualCommand,
  };
}

async function detectInstallStrategy(
  harness: NativeHarnessKind,
  resolveBinary: (binary: string) => Promise<string | undefined>,
  platform: NodeJS.Platform,
  arch: string,
): Promise<InstallStrategy> {
  const recipe = RECIPES[harness];
  const commandPath = await resolveBinary(recipe.binary);
  if (!commandPath) {
    return { canUpdate: false, installKind: "manual" };
  }
  const resolvedPath = (await realpath(commandPath).catch(() => commandPath)).replaceAll("\\", "/");
  const normalizedCmd = commandPath.replaceAll("\\", "/");
  const isSymlink = await lstat(commandPath)
    .then((info) => info.isSymbolicLink())
    .catch(() => false);

  const nativeStrategy = recipe.detectNative?.({
    commandPath,
    resolvedPath,
    normalizedCmd,
    isSymlink,
    platform,
    arch,
  });
  if (nativeStrategy) return nativeStrategy;

  const npmStrategy = detectNpmStrategy(recipe, commandPath, resolvedPath);
  if (npmStrategy) return npmStrategy;

  return {
    canUpdate: false,
    installKind: "manual",
    commandPath,
    resolvedPath,
    ...(recipe.manualCommand ? { manualCommand: recipe.manualCommand } : {}),
  };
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
        env: updaterEnvironment(command),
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
  const latestGenerations = new Map<NativeHarnessKind, number>();
  const latestInFlight = new Map<
    NativeHarnessKind,
    { generation: number; promise: Promise<LatestResult> }
  >();
  const nextLatestGeneration = (harness: NativeHarnessKind) => {
    const next = (latestGenerations.get(harness) ?? 0) + 1;
    latestGenerations.set(harness, next);
    return next;
  };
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

  const recipeCtx: RecipeContext = {
    resolveBinary,
    fetchImpl,
    runCommand,
    platform,
    arch,
    checkTimeoutMs,
    updateTimeoutMs,
    maxDownloadBytes,
    lookupLatest,
  };

  async function lookupLatest(harness: NativeHarnessKind, force = false): Promise<LatestResult> {
    const cached = latestCache.get(harness);
    if (!force && cached && now() < cached.expiresAt) {
      return {
        latestVersion: cached.latestVersion,
        ...(cached.manifest !== undefined ? { manifest: cached.manifest } : {}),
        fresh: false,
      };
    }
    const currentGen = latestGenerations.get(harness) ?? 0;
    if (!force) {
      const active = latestInFlight.get(harness);
      if (active && active.generation === currentGen) return active.promise;
    }
    const generation = force ? nextLatestGeneration(harness) : currentGen;
    const work = (async (): Promise<LatestResult> => {
      let result: LatestResult = { latestVersion: null };
      try {
        result = await RECIPES[harness].latest(recipeCtx);
        if (unsupportedCliVersion(harness, result.latestVersion ?? undefined))
          result = { latestVersion: null };
      } catch {
        result = { latestVersion: null };
      }
      // Drop stale writes if a forced refresh or completed update superseded this request.
      if ((latestGenerations.get(harness) ?? 0) !== generation) {
        const latest = latestCache.get(harness);
        return {
          latestVersion: latest?.latestVersion ?? null,
          ...(latest?.manifest !== undefined ? { manifest: latest.manifest } : {}),
          fresh: false,
        };
      }
      if (result.latestVersion) {
        latestCache.set(harness, {
          expiresAt: now() + CHECK_CACHE_TTL_MS,
          latestVersion: result.latestVersion,
          ...(result.manifest !== undefined ? { manifest: result.manifest } : {}),
        });
        return { ...result, fresh: true };
      }
      const fallback = latestCache.get(harness);
      if (fallback?.latestVersion) {
        latestCache.set(harness, {
          expiresAt: now() + CHECK_FAILURE_RETRY_MS,
          latestVersion: fallback.latestVersion,
          ...(fallback.manifest !== undefined ? { manifest: fallback.manifest } : {}),
        });
        return {
          latestVersion: fallback.latestVersion,
          ...(fallback.manifest !== undefined ? { manifest: fallback.manifest } : {}),
          fresh: false,
        };
      }
      latestCache.set(harness, {
        expiresAt: now() + CHECK_FAILURE_RETRY_MS,
        latestVersion: null,
      });
      return { latestVersion: null, fresh: false };
    })().finally(() => {
      if (latestInFlight.get(harness)?.promise === work) latestInFlight.delete(harness);
    });
    latestInFlight.set(harness, { generation, promise: work });
    return work;
  }

  async function executeUpdate(
    harness: NativeHarnessKind,
    installedVersion: string | undefined,
  ): Promise<UpdateOutcome> {
    const reason = unsupportedCliVersion(harness, installedVersion);
    if (reason) throw new Error(reason);
    const recipe = RECIPES[harness];
    const strategy = await detectInstallStrategy(harness, resolveBinary, platform, arch);
    if (!strategy.canUpdate || !strategy.commandPath) {
      throw new Error(
        strategy.manualCommand
          ? `Automatic update is unavailable for this install. Run: ${strategy.manualCommand}`
          : "Automatic update is unavailable for this provider installation.",
      );
    }

    if (strategy.installKind === "npm_prefix" || strategy.installKind === "npm_global") {
      if (!recipe.npmPackage)
        throw new Error("Automatic update is not supported for this provider.");
      await npmInstall(recipeCtx, strategy, recipe.npmPackage);
    } else if (recipe.native) {
      const direct = await recipe.native(recipeCtx, strategy, installedVersion);
      if (direct) return direct;
    } else {
      throw new Error("Automatic update is not supported for this provider.");
    }

    const nextVersion = await installedVersionOf(recipeCtx, strategy.commandPath);
    return {
      ok: true,
      ...(nextVersion !== undefined ? { version: nextVersion } : {}),
      message: nextVersion
        ? `Updated ${recipe.label} to ${nextVersion}.`
        : `Updated ${recipe.label}.`,
    };
  }

  return {
    async inspect(harness, installedVersion, opts) {
      const reason = unsupportedCliVersion(harness, installedVersion);
      const [strategy, latest] = await Promise.all([
        detectInstallStrategy(harness, resolveBinary, platform, arch),
        installedVersion && !reason
          ? lookupLatest(harness, opts?.refresh)
          : Promise.resolve({ latestVersion: null }),
      ]);
      const cmp = compareSemver(installedVersion, latest.latestVersion ?? undefined);
      const updateAvailable = cmp !== null && cmp < 0;
      const status = states.get(harness);
      return {
        ...(latest.latestVersion ? { latestVersion: latest.latestVersion } : {}),
        updateAvailable,
        canUpdate: !reason && strategy.canUpdate,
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
          nextLatestGeneration(harness);
          latestInFlight.delete(harness);
          latestCache.delete(harness);
          states.set(harness, {
            state: "succeeded",
            message: result.message,
            startedAt,
            finishedAt: new Date(now()).toISOString(),
          });
          return result;
        } catch (error) {
          const message = "Provider update failed. Refresh and try again.";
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
