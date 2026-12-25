/**
 * Claude Code harness driver over the CLI's bidirectional `stream-json` stdio protocol.
 *
 * Adapted from pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.
 * Sources: apps/server/src/provider/ClaudeProvider.ts, Drivers/ClaudeDriver.ts,
 * ClaudeModelCatalog.ts and ClaudeTurnTokenUsage.ts.
 *
 * The driver speaks the same newline-delimited JSON protocol that `@anthropic-ai/claude-agent-sdk`
 * wraps: the host writes `user` and `control_request` frames to stdin, and the CLI streams
 * `system`, `stream_event`, `assistant`, `user`, `control_request`, `control_response` and `result`
 * frames on stdout. Driving the CLI directly keeps the SDK out of the lockfile and behaves the same
 * under Node and Bun.
 */
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chown, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type { ModelInfo, ModelProvider, ReasoningLevel } from "../../shared/types.js";
import {
  checkVendorKey,
  imageMimeTypeFromBytes,
  normalizeModelImageMime,
  type HarnessAttachment,
  type HarnessAccountContext,
  type HarnessAuthContext,
  type HarnessAuthStatus,
  type HarnessDriver,
  type HarnessDriverCapabilities,
  type HarnessEvent,
  type HarnessMcpServerSpec,
  type HarnessProbeResult,
  type HarnessQuestion,
  type HarnessSession,
  type HarnessSessionSpec,
  type HarnessTurnInput,
  BACKGROUND_HOLD_MS,
  MCP_TOOL_TIMEOUT_MS,
  deliverHarnessEvent,
  saysSignedOut,
} from "./driver.js";
import {
  assertValidOsUsername,
  createCrossUserStagingDir,
  filterHarnessEnv,
  grantStagingFileReadAcl,
  otherHarnessUser,
  spawnHarnessProcess,
} from "./process-spawn.js";
import { runAsAccount, startPasteCodeLogin } from "./account-login.js";
import { childEnv, type ChildEnv } from "../child-env.js";
import { execFile, spawn } from "../child-process.js";
import { createJsonlFramer } from "./jsonl-framer.js";
import { createModelCache } from "./model-cache.js";

export { createJsonlFramer as createClaudeJsonlFramer } from "./jsonl-framer.js";

/** One entry of the bundled Claude catalog. `minVersion` is the oldest CLI that serves it. */
export interface ClaudeCatalogModel {
  id: string;
  name: string;
  minVersion?: string;
  /** True when Claude Code's fast mode serves this model. */
  fastMode?: boolean;
  /** Default reasoning level advertised for this model. Defaults to `"medium"`. */
  defaultReasoning?: ReasoningLevel;
}

/** `claude --effort` levels, in WildBots reasoning names. */
const CLAUDE_REASONING: readonly ReasoningLevel[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * Current models and the ones assistants may still be saved with, with the minimum Claude Code
 * version each needs, from Claude Code's model and fast mode docs. Newest first, and Fable stays
 * last so a picker never defaults to it.
 */
export const CLAUDE_MODEL_CATALOG: readonly ClaudeCatalogModel[] = [
  { id: "claude-opus-5-6", name: "Claude Opus 5.6", minVersion: "2.1.354" },
  { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", minVersion: "2.1.354" },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    minVersion: "2.1.280",
    fastMode: true,
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    minVersion: "2.1.284",
  },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", minVersion: "2.1.293" },
  {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    minVersion: "2.1.321",
    fastMode: true,
  },
];

export interface ClaudeDriverOptions {
  /** Executable to launch. Defaults to `claude` on PATH. */
  command?: string;
  /** Arguments placed before every driver argument, such as a script path for a test double. */
  args?: string[];
  /** Environment overrides applied on top of the inherited allowlist for every launch. */
  env?: Record<string, string>;
  /** Replaces the bundled catalog. */
  models?: readonly ClaudeCatalogModel[];
  /** Opt in to spawning sessions under another Unix user via `sudo -n -u <osUser>` when non-root. Default false. */
  allowUserSwitch?: boolean;
  /** Effective user id lookup. Defaults to `process.getuid`. */
  getuid?: () => number | undefined;
  probeTimeoutMs?: number;
  startupTimeoutMs?: number;
  interruptTimeoutMs?: number;
  /** How long after a background task ends the CLI may take to start on its result. Default 3s. */
  wakeGraceMs?: number;
  /** How often a turn that waits for background tasks says so. Default 30s. */
  waitReportMs?: number;
  /** How long a replied turn stays open for background tasks that stay quiet. Default 30 minutes. */
  backgroundHoldMs?: number;
  /** Time to wait for a clean exit after stdin closes before sending SIGTERM. */
  closeGraceMs?: number;
  /** Time to wait after SIGTERM before sending SIGKILL. */
  killGraceMs?: number;
  /** How long a discovered model catalog stays cached. Default 5 minutes. */
  modelCacheTtlMs?: number;
  /** Clock for model cache expiry. Defaults to `Date.now`. */
  now?: () => number;
}

const CAPABILITIES: HarnessDriverCapabilities = {
  nativeSteering: false,
  resumable: true,
  supportsMcp: true,
  supportsImages: true,
  supportsReasoning: true,
  supportsSpeed: true,
};

const STREAM_ARGS = [
  "--print",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
  // Echoes each message when the CLI takes it up, which tells its reply from one a finished
  // background task set off just before.
  "--replay-user-messages",
] as const;

/** A finished task wakes the CLI almost at once, so this much quiet means that nothing else will. */
const DEFAULT_WAKE_GRACE_MS = 3_000;
const DEFAULT_WAIT_REPORT_MS = 30_000;

/** Linux caps one argv string at 128 KiB; longer prompts go through a file. */
const INLINE_SYSTEM_PROMPT_LIMIT = 64 * 1024;
const STDERR_TAIL_LIMIT = 4096;
/** Longest text to keep from a reply being written while no turn runs. */
const MAX_LATE_TEXT = 256 * 1024;

/** WildBots reasoning levels mapped onto `claude --effort` (low, medium, high, xhigh, max). */
const EFFORT_BY_REASONING: Record<string, string> = {
  none: "low",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
  ultra: "max",
};

/** Quotes one POSIX shell word for a command the person copies into a terminal. */
function shellWord(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

function accountLabelOf(parsed: Record<string, unknown>): string | undefined {
  for (const field of ["email", "subscriptionType", "orgName", "authMethod"]) {
    const value = parsed[field];
    if (typeof value === "string" && value && value !== "none") return value;
  }
  return undefined;
}

const CLAUDE_SIGN_IN_HOSTS = ["claude.ai", "claude.com", "platform.claude.com"];

export function createClaudeDriver(options: ClaudeDriverOptions = {}): HarnessDriver {
  const command = options.command ?? "claude";
  const prefixArgs = options.args ?? [];
  const catalog = options.models ?? CLAUDE_MODEL_CATALOG;
  const getuid = options.getuid ?? (() => process.getuid?.());
  const probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
  let probed: Promise<HarnessProbeResult> | undefined;
  const modelCache = createModelCache<ModelProvider[]>({
    ttlMs: options.modelCacheTtlMs,
    now: options.now,
  });

  const baseEnv = (ctx?: Pick<HarnessAuthContext, "env" | "unsetEnv">): ChildEnv =>
    childEnv({
      driver: "claude-code",
      configured: options.env,
      unset: ctx?.unsetEnv,
      values: ctx?.env,
    });

  const probe = async (): Promise<HarnessProbeResult> => {
    const result = await runCommand(
      command,
      [...prefixArgs, "--version"],
      baseEnv(),
      probeTimeoutMs,
    );
    if (result.error) return { available: false, reason: result.error };
    if (result.code !== 0) {
      const detail = lastLine(result.stderr) || lastLine(result.stdout);
      return {
        available: false,
        reason: `\`${command} --version\` exited with ${result.code}${detail ? `: ${detail}` : ""}`,
      };
    }
    const version = parseCliVersion(`${result.stdout}\n${result.stderr}`);
    if (!version) {
      return { available: false, reason: `\`${command} --version\` printed no version` };
    }
    return { available: true, version };
  };

  const accountCommand = (ctx: HarnessAccountContext, ...args: string[]) => ({
    command,
    args: [...prefixArgs, ...args],
    osUser: ctx.osUser,
    env: ctx.env,
  });

  async function authStatus(ctx?: HarnessAuthContext): Promise<HarnessAuthStatus> {
    // An API key authenticates every call without a CLI login.
    if (ctx?.env?.ANTHROPIC_API_KEY) return { state: "connected", accountLabel: "API key" };
    let output: string;
    const unanswered: HarnessAuthStatus = {
      state: "unavailable",
      detail: "Claude Code did not answer.",
    };
    if (ctx?.osUser) {
      const account = { ...ctx, osUser: ctx.osUser };
      const result = await runAsAccount(
        accountCommand(account, "auth", "status", "--json"),
        probeTimeoutMs,
      );
      if (result.code === null) return unanswered;
      output = result.output;
    } else {
      const result = await runCommand(
        command,
        [...prefixArgs, "auth", "status", "--json"],
        baseEnv(ctx),
        probeTimeoutMs,
      );
      if (result.error) return { state: "unavailable", detail: result.error };
      output = result.stdout;
    }
    const signedOut: HarnessAuthStatus = {
      state: "signed_out",
      detail: "Claude Code is not signed in.",
    };
    try {
      const parsed: unknown = JSON.parse(output.slice(output.indexOf("{")));
      if (isRecord(parsed) && parsed.loggedIn === true)
        return { state: "connected", accountLabel: accountLabelOf(parsed) };
      if (isRecord(parsed) && parsed.loggedIn === false) return signedOut;
    } catch {
      // A signed-out CLI can print plain text.
    }
    return saysSignedOut(output) ? signedOut : unanswered;
  }

  function catalogModel(model: ClaudeCatalogModel, status: HarnessProbeResult): ModelInfo {
    const tooOld =
      status.version !== undefined &&
      model.minVersion !== undefined &&
      compareVersions(status.version, model.minVersion) < 0;
    const supported = status.version !== undefined && !tooOld;
    return {
      id: model.id,
      name: model.name,
      available: status.available && supported,
      reasoning: { levels: [...CLAUDE_REASONING], default: model.defaultReasoning ?? "medium" },
      ...(model.fastMode ? { speeds: { tiers: ["normal", "fast"], default: "normal" } } : {}),
      ...(tooOld
        ? {
            unavailableReason: `Update Claude Code to ${model.minVersion} or newer to use ${model.name}.`,
          }
        : {}),
    };
  }

  const runProbe = async (force: boolean): Promise<HarnessProbeResult> => {
    const current = force || !probed ? probe() : probed;
    probed = current;
    try {
      const result = await current;
      if (!result.available && probed === current) probed = undefined;
      return result;
    } catch (error) {
      if (probed === current) probed = undefined;
      throw error;
    }
  };

  return {
    id: "claude-code",
    displayName: "Claude Code",
    capabilities: CAPABILITIES,
    probe: () => runProbe(true),
    listModels(ctx): Promise<ModelProvider[]> {
      return modelCache.get(ctx?.cacheKey ?? "", async () => {
        const [status, auth] = await Promise.all([runProbe(false), authStatus(ctx)]);
        const authenticated = auth.state === "connected";
        const warnings: string[] = [];
        if (!status.available) warnings.push(status.reason ?? "Claude Code is unavailable.");
        else if (!authenticated)
          warnings.push("Claude Code is not signed in. Sign in or connect an Anthropic API key.");
        const models = catalog.map((model) => catalogModel(model, status));
        const outdated = catalog.filter(
          (model) =>
            status.version !== undefined &&
            model.minVersion &&
            compareVersions(status.version, model.minVersion) < 0,
        );
        if (outdated.length > 0) {
          warnings.push(
            `Update Claude Code to use ${outdated.map((model) => model.name).join(", ")}.`,
          );
        }
        const providers: ModelProvider[] = [
          {
            id: "anthropic",
            name: "Anthropic",
            aliases: ["claude", "claude-code"],
            authenticated,
            ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
            models,
          },
        ];
        return { value: providers, cacheable: status.available && authenticated };
      });
    },
    invalidateModels(cacheKey) {
      modelCache.invalidate(cacheKey);
    },
    auth: {
      status: authStatus,
      async startLogin(ctx) {
        // `claude auth login` is interactive, so the person runs it on the server host.
        const configDir = ctx.env?.CLAUDE_CONFIG_DIR;
        const words = [command, ...prefixArgs, "auth", "login"].map(shellWord);
        return {
          kind: "host_command",
          command: [
            ...(configDir ? [`CLAUDE_CONFIG_DIR=${shellWord(configDir)}`] : []),
            ...words,
          ].join(" "),
          message: "Run this on the WildBots server, finish signing in, then check the account.",
        };
      },
      async logout(ctx) {
        const result = await runCommand(
          command,
          [...prefixArgs, "auth", "logout"],
          baseEnv(ctx),
          probeTimeoutMs,
        );
        modelCache.invalidate(ctx.cacheKey ?? "");
        if (result.error) throw new Error(result.error);
      },
      validateKey: (key, signal) => checkVendorKey("anthropic", key, signal),
    },
    accountAuth: {
      status: authStatus,
      startLogin: (ctx) =>
        startPasteCodeLogin({
          ...accountCommand(ctx, "auth", "login", "--claudeai"),
          signInUrl: (url) => CLAUDE_SIGN_IN_HOSTS.includes(url.hostname),
          status: () => authStatus(ctx),
        }),
      async logout(ctx) {
        const result = await runAsAccount(accountCommand(ctx, "auth", "logout"), probeTimeoutMs);
        modelCache.invalidate(ctx.cacheKey ?? "");
        if (result.code !== 0) throw new Error("Claude Code could not sign out.");
      },
    },
    openSession: (spec) =>
      openClaudeSession(spec, {
        command,
        prefixArgs,
        environment: (spec) => baseEnv(spec),
        catalog,
        getuid,
        startupTimeoutMs: options.startupTimeoutMs ?? 30_000,
        interruptTimeoutMs: options.interruptTimeoutMs ?? 5_000,
        wakeGraceMs: options.wakeGraceMs ?? DEFAULT_WAKE_GRACE_MS,
        waitReportMs: options.waitReportMs ?? DEFAULT_WAIT_REPORT_MS,
        backgroundHoldMs: options.backgroundHoldMs ?? BACKGROUND_HOLD_MS,
        closeGraceMs: options.closeGraceMs ?? 3_000,
        killGraceMs: options.killGraceMs ?? 2_000,
        allowUserSwitch: options.allowUserSwitch ?? false,
      }),
  };
}

interface LaunchContext {
  command: string;
  prefixArgs: string[];
  /** The server account's environment for a session with this sign-in. */
  environment: (spec: Pick<HarnessSessionSpec, "env" | "unsetEnv">) => ChildEnv;
  catalog: readonly ClaudeCatalogModel[];
  getuid: () => number | undefined;
  startupTimeoutMs: number;
  interruptTimeoutMs: number;
  wakeGraceMs: number;
  waitReportMs: number;
  backgroundHoldMs: number;
  closeGraceMs: number;
  killGraceMs: number;
  allowUserSwitch: boolean;
}

interface LaunchUser {
  name: string;
  uid: number;
  gid: number;
  home: string;
}

interface PendingQuestion {
  input: Record<string, unknown>;
  /** HarnessQuestion id → the question text Claude keys its answers by. */
  textById: Map<string, string>;
}

interface PendingControl {
  resolve: (response: unknown) => void;
  reject: (error: Error) => void;
}

interface ActiveTurn {
  id: string;
  interrupted: boolean;
  text: string;
  contextTokens?: number;
  /** Identifies this turn's message in the CLI's echo. */
  readonly messageId: string;
  /** The CLI has taken this turn's message up. */
  consumed: boolean;
  /** Replies so far: the CLI ends one each time it stops, also when a background task woke it. */
  replies: string[];
  usageReported: boolean;
  /** The CLI has replied and only background tasks keep the turn open. */
  waiting?: { timer: NodeJS.Timeout; since: number };
}

type Frame = Record<string, unknown>;

async function openClaudeSession(
  spec: HarnessSessionSpec,
  ctx: LaunchContext,
): Promise<HarnessSession> {
  const uid = ctx.getuid();
  const osUser = spec.osUser?.trim() || undefined;
  // Claude Code refuses bypassPermissions as root, so fail before spawning with a clear reason.
  if (spec.fullPermissions && uid === 0 && (!osUser || osUser === "root")) {
    throw new Error(
      "Claude Code refuses full permissions (bypassPermissions) when running as root. Set a non-root osUser for this bot.",
    );
  }
  const sudoUser = uid !== 0 && ctx.allowUserSwitch ? otherHarnessUser(osUser) : undefined;
  const launchUser = sudoUser ? undefined : await resolveLaunchUser(osUser, uid);
  if (spec.fullPermissions && uid === 0 && launchUser?.uid === 0) {
    throw new Error(
      `Claude Code refuses full permissions (bypassPermissions) when running as root, and osUser "${osUser}" is uid 0.`,
    );
  }

  let tempDir: string | undefined;
  const ensureTempDir = async () => {
    if (!tempDir) {
      tempDir = sudoUser
        ? await createCrossUserStagingDir("wildbots-claude-", sudoUser, {
            writableByUser: false,
          })
        : await mkdtemp(join(tmpdir(), "wildbots-claude-"));
    }
    return tempDir;
  };
  const fileMode = 0o600;
  const cleanupTemp = async () => {
    const dir = tempDir;
    tempDir = undefined;
    if (dir) await rm(dir, { recursive: true, force: true });
  };

  const providerSessionIdAtLaunch = spec.resumeSessionId ?? randomUUID();
  const args = [...ctx.prefixArgs, ...STREAM_ARGS, "--permission-prompt-tool", "stdio"];
  if (spec.resumeSessionId) args.push("--resume", spec.resumeSessionId);
  else args.push("--session-id", providerSessionIdAtLaunch);
  if (spec.model.trim()) args.push("--model", spec.model.trim());
  const effort = spec.reasoning ? EFFORT_BY_REASONING[spec.reasoning] : undefined;
  if (effort) args.push("--effort", effort);
  // Fast mode serves only some models; a model the catalog knows without it runs at normal speed.
  const known = ctx.catalog.find((model) => model.id === spec.model.trim());
  if ((spec.speed === "fast" || spec.speed === "ultrafast") && (!known || known.fastMode)) {
    args.push("--settings", JSON.stringify({ fastMode: true }));
  }
  if (spec.fullPermissions) {
    args.push("--permission-mode", "bypassPermissions", "--allow-dangerously-skip-permissions");
  }
  // No built-in tools, and with no --mcp-config, no MCP servers from the user's own setup.
  if (spec.noTools) args.push("--tools", "", "--strict-mcp-config");

  // Cross-user spawns (both sudo and direct UID drops) must never inherit ambient server environment variables.
  let env: ChildEnv = sudoUser
    ? childEnv({ inherit: "nothing", values: spec.env })
    : launchUser
      ? childEnv({
          inherit: "locale",
          values: {
            ...filterHarnessEnv(spec.env),
            HOME: launchUser.home,
            USER: launchUser.name,
            LOGNAME: launchUser.name,
            PATH: `${launchUser.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
          },
        })
      : ctx.environment(spec);

  try {
    const privateFiles: string[] = [];
    if (spec.systemPrompt) {
      if (Buffer.byteLength(spec.systemPrompt) <= INLINE_SYSTEM_PROMPT_LIMIT) {
        args.push("--append-system-prompt", spec.systemPrompt);
      } else {
        const file = join(await ensureTempDir(), "system-prompt.md");
        await writeFile(file, spec.systemPrompt, { mode: fileMode });
        privateFiles.push(file);
        args.push("--append-system-prompt-file", file);
      }
    }
    if (spec.mcpServers && spec.mcpServers.length > 0) {
      const file = join(await ensureTempDir(), "mcp.json");
      // Headers and env can carry tokens, so the file is private to the session user.
      await writeFile(file, JSON.stringify(claudeMcpConfig(spec.mcpServers)), { mode: fileMode });
      privateFiles.push(file);
      args.push("--mcp-config", file, "--strict-mcp-config");
      // WildBots supplies memory through its own MCP server.
      env = env.with({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    }
    if (sudoUser) {
      for (const file of privateFiles) await grantStagingFileReadAcl(file, sudoUser);
    } else if (launchUser && tempDir) {
      await chown(tempDir, launchUser.uid, launchUser.gid);
      for (const file of privateFiles) await chown(file, launchUser.uid, launchUser.gid);
    }
  } catch (error) {
    await cleanupTemp();
    throw error;
  }

  let child: ChildProcess;
  let closeSudoProcess: (() => Promise<void>) | undefined;
  try {
    if (sudoUser) {
      const launched = spawnHarnessProcess(ctx.command, args, {
        cwd: spec.cwd,
        osUser: sudoUser,
        env: filterHarnessEnv(env.variables),
      });
      child = launched.child;
      closeSudoProcess = launched.close;
    } else {
      child = spawn(ctx.command, args, {
        cwd: spec.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        // A process group lets close() reach tool subprocesses when it has to force-kill.
        detached: process.platform !== "win32",
        ...(launchUser ? { uid: launchUser.uid, gid: launchUser.gid } : {}),
      });
    }
  } catch (error) {
    await cleanupTemp();
    throw error;
  }

  return new ClaudeSession(
    spec,
    ctx,
    child,
    providerSessionIdAtLaunch,
    cleanupTemp,
    closeSudoProcess,
  ).start();
}

class ClaudeSession implements HarnessSession {
  readonly id: string;
  providerSessionId: string | undefined;

  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private buffered: HarnessEvent[] | undefined = [];
  private readonly pendingControls = new Map<string, PendingControl>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly toolNames = new Map<string, string>();
  private turn: ActiveTurn | undefined;
  private announcedSessionId: string | undefined;
  private stderrTail = "";
  private model: string | undefined;
  private readonly fullPermissions: boolean;
  private readonly resumed: boolean;
  private receivedInit = false;
  /** This CLI echoes messages, so a turn whose message has no echo yet has not started. */
  private echoes = false;
  private readonly backgroundTasks = new Set<string>();
  /** Tasks that outlived their hold. They keep running, and no later turn waits for them. */
  private readonly abandonedTasks = new Set<string>();
  /** A background task ended, so the CLI may be about to wake for it. */
  private taskEnded = false;
  /** Replies that background tasks set off between turns, and one being written. */
  private readonly lateReplies: string[] = [];
  private lateText = "";
  private closing = false;
  private exited = false;
  private readonly exitPromise: Promise<void>;
  private resolveExit!: () => void;

  constructor(
    spec: HarnessSessionSpec,
    private readonly ctx: LaunchContext,
    private readonly child: ChildProcess,
    providerSessionId: string,
    private readonly cleanupTemp: () => Promise<void>,
    private readonly closeSudoProcess?: () => Promise<void>,
  ) {
    this.id = spec.sessionKey;
    this.providerSessionId = providerSessionId;
    this.model = spec.model.trim() || undefined;
    this.fullPermissions = spec.fullPermissions;
    this.resumed = Boolean(spec.resumeSessionId);
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  async start(): Promise<this> {
    const { child } = this;
    let spawnError: Error | undefined;
    child.once("error", (error) => {
      spawnError = error;
      this.onExit(null, null, error);
    });
    child.once("exit", (code, signal) => this.onExit(code, signal));
    child.stdin?.on("error", () => {
      // EPIPE after the CLI exits; the exit handler reports it.
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });
    if (child.stdout) {
      const decoder = new StringDecoder("utf8");
      const frame = createJsonlFramer();
      const handleText = (text: string) => {
        for (const line of frame(text)) this.onLine(line);
      };
      child.stdout.on("data", (chunk: Buffer | string) => {
        handleText(typeof chunk === "string" ? chunk : decoder.write(chunk));
      });
      child.stdout.once("end", () => handleText(`${decoder.end()}\n`));
    }

    // The SDK's initialize handshake proves the CLI is alive and speaking stream-json.
    try {
      await this.request(
        { subtype: "initialize" },
        {
          ms: this.ctx.startupTimeoutMs,
          message: "Claude Code did not answer the initialize request",
        },
      );
    } catch (error) {
      await this.terminate();
      const reason = spawnError
        ? describeSpawnError(this.ctx.command, spawnError)
        : `${errorMessage(error)}${this.stderrSuffix()}`;
      throw new Error(`Claude Code failed to start: ${reason}`);
    }
    // The CLI sends its system/init frame only once the first user message arrives, but the session
    // ID is fixed at launch by --session-id or --resume. Announce it now so callers can wait for it.
    if (this.providerSessionId) {
      this.announcedSessionId = this.providerSessionId;
      this.emit({ type: "session.ready", providerSessionId: this.providerSessionId });
    }
    return this;
  }

  events(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    const buffered = this.buffered;
    if (buffered) {
      this.buffered = undefined;
      for (const event of buffered) deliverHarnessEvent(listener, event);
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  async startTurn(input: HarnessTurnInput): Promise<void> {
    if (this.exited || this.closing) throw new Error("Claude Code session is closed.");
    const content = await userContent(input);
    // Checked after reading attachments so two overlapping calls cannot both start a turn.
    if (this.turn) {
      throw new Error(
        `Claude Code turn ${this.turn.id} is still running; it has no native steering.`,
      );
    }
    // Write first: a failed write must not leave a phantom active turn behind.
    const messageId = randomUUID();
    this.write({
      type: "user",
      uuid: messageId,
      session_id: "",
      message: { role: "user", content },
      parent_tool_use_id: null,
    });
    this.turn = {
      id: input.turnId,
      interrupted: false,
      text: "",
      messageId,
      consumed: false,
      replies: [],
      usageReported: false,
    };
    this.emit({ type: "turn.started", turnId: input.turnId });
    this.showLateReplies(this.turn);
  }

  async answerQuestion(requestId: string, answers: Record<string, string>): Promise<void> {
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) throw new Error(`No pending Claude Code question ${requestId}.`);
    this.pendingQuestions.delete(requestId);
    const byText: Record<string, string> = {};
    for (const [id, text] of pending.textById) {
      const answer = answers[id];
      if (answer !== undefined) byText[text] = answer;
    }
    this.respond(requestId, {
      behavior: "allow",
      updatedInput: { ...pending.input, answers: byText },
    });
  }

  /** Number of in-flight control requests awaiting a CLI response (for diagnostics and tests). */
  get pendingControlCount(): number {
    return this.pendingControls.size;
  }

  async interrupt(turnId?: string): Promise<void> {
    const turn = this.turn;
    if (!turn || (turnId && turnId !== turn.id) || this.exited) return;
    turn.interrupted = true;
    if (turn.waiting) {
      // The CLI is idle, so an interrupt would end nothing. The tasks are what is left to stop.
      const stops = this.awaitedTasks().map((taskId) => {
        // A stopped task has nothing to say, so the next turn must not wait for a wake.
        this.backgroundTasks.delete(taskId);
        return this.request(
          { subtype: "stop_task", task_id: taskId },
          {
            ms: this.ctx.interruptTimeoutMs,
            message: "Claude Code did not stop a background task",
          },
        );
      });
      this.finishReply(turn);
      await Promise.allSettled(stops);
      return;
    }
    try {
      await this.request(
        { subtype: "interrupt" },
        {
          ms: this.ctx.interruptTimeoutMs,
          message: "Claude Code did not acknowledge the interrupt",
        },
      );
    } catch {
      if (!this.exited) this.child.kill("SIGINT");
    }
    if (this.turn === turn && !turn.consumed && this.echoes) {
      // Only a woken reply was stopped. If the message is not taken up now, nothing will end this turn.
      const timer = setTimeout(() => {
        if (this.turn === turn && !turn.consumed) this.finishReply(turn);
      }, this.ctx.interruptTimeoutMs);
      timer.unref?.();
    }
  }

  yieldTurn(turnId: string): void {
    const turn = this.turn;
    if (turn?.id === turnId && turn.waiting) this.finishReply(turn);
  }

  async close(): Promise<void> {
    if (!this.closing) {
      this.closing = true;
      this.child.stdin?.end();
    }
    await this.terminate();
  }

  /** Waits for exit after stdin closes, then escalates via closeSudoProcess or SIGTERM → SIGKILL. */
  private async terminate(): Promise<void> {
    this.closing = true;
    if (!this.exited) {
      this.child.stdin?.end();
      if (!(await this.waitForExit(this.ctx.closeGraceMs))) {
        if (this.closeSudoProcess) {
          await this.closeSudoProcess().catch(() => undefined);
        } else {
          this.signal("SIGTERM");
          if (!(await this.waitForExit(this.ctx.killGraceMs))) {
            this.signal("SIGKILL");
            await this.exitPromise;
          }
        }
      }
    }
    await this.exitPromise;
    await this.cleanupTemp();
  }

  private signal(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (pid !== undefined && Number.isSafeInteger(pid) && pid > 1 && process.platform !== "win32") {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // The group is gone or was never created; fall back to the child itself.
      }
    }
    this.child.kill(signal);
  }

  private async waitForExit(ms: number): Promise<boolean> {
    if (this.exited) return true;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
    });
    const result = await Promise.race([this.exitPromise.then(() => true as const), timedOut]);
    clearTimeout(timer);
    return result;
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    if (this.exited) return;
    this.exited = true;
    // A fresh CLI only writes its session file after system/init; persisting an uninitialized
    // UUID would break subsequent --resume attempts.
    if (!this.resumed && !this.receivedInit) {
      this.providerSessionId = undefined;
    }
    const unexpected = !this.closing;
    const reason = error
      ? describeSpawnError(this.ctx.command, error)
      : signal
        ? `Claude Code exited on ${signal}`
        : `Claude Code exited with code ${code ?? "unknown"}`;
    for (const pending of this.pendingControls.values()) pending.reject(new Error(reason));
    this.pendingControls.clear();
    this.pendingQuestions.clear();
    const turn = this.turn;
    this.turn = undefined;
    if (turn) {
      this.stopWaiting(turn);
      if (unexpected) {
        this.emit({
          type: "turn.failed",
          turnId: turn.id,
          message: `${reason}${this.stderrSuffix()}`,
          recoverable: false,
        });
      } else {
        this.emit({ type: "turn.completed", turnId: turn.id, stopReason: "interrupted" });
      }
    }
    this.emit({
      type: "session.closed",
      reason: unexpected ? `${reason}${this.stderrSuffix()}` : "closed",
      unexpected,
    });
    // Temp files go even when nobody calls close() after a crash.
    void this.cleanupTemp().finally(() => this.resolveExit());
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame: Frame;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed)) return;
      frame = parsed;
    } catch {
      return;
    }
    switch (frame.type) {
      case "system":
        return this.onSystem(frame);
      case "stream_event":
        return this.onStreamEvent(frame);
      case "assistant":
        return this.onAssistant(frame);
      case "user":
        return this.onUser(frame);
      case "control_request":
        return this.onControlRequest(frame);
      case "control_response":
        return this.onControlResponse(frame);
      case "control_cancel_request": {
        const requestId = frame.request_id;
        if (typeof requestId !== "string" || !this.pendingQuestions.delete(requestId)) return;
        if (this.turn) this.emit({ type: "question.dropped", turnId: this.turn.id, requestId });
        return;
      }
      case "result":
        return this.onResult(frame);
    }
  }

  private reportActivity(): void {
    if (this.turn) this.emit({ type: "activity", turnId: this.turn.id });
  }

  private onSystem(frame: Frame): void {
    if (frame.subtype === "compact_boundary")
      this.emit({ type: "context.compacted", ...(this.turn && { turnId: this.turn.id }) });
    if (frame.subtype === "background_tasks_changed") this.onBackgroundTasks(frame);
    if (frame.subtype !== "init") return this.reportActivity();
    // The CLI starts every reply with this frame, also when a background task woke it.
    if (this.turn) this.stopWaiting(this.turn);
    this.receivedInit = true;
    if (typeof frame.model === "string") this.model = frame.model;
    const sessionId = frame.session_id;
    if (typeof sessionId !== "string" || !sessionId) return;
    // session.ready is announced once at startup. A later ID only updates the property.
    this.providerSessionId = sessionId;
    if (this.announcedSessionId) return;
    this.announcedSessionId = sessionId;
    this.emit({ type: "session.ready", providerSessionId: sessionId });
  }

  private onBackgroundTasks(frame: Frame): void {
    const running = new Set(
      arrayOf(frame.tasks).flatMap((task) =>
        isRecord(task) && typeof task.task_id === "string" ? [task.task_id] : [],
      ),
    );
    const { turn } = this;
    for (const taskId of this.backgroundTasks) {
      if (running.has(taskId)) continue;
      this.backgroundTasks.delete(taskId);
      this.abandonedTasks.delete(taskId);
      this.taskEnded = true;
    }
    for (const taskId of running) this.backgroundTasks.add(taskId);
    if (turn?.waiting) {
      this.stopWaiting(turn);
      this.waitForTasks(turn);
    }
  }

  private awaitedTasks(): string[] {
    return [...this.backgroundTasks].filter((taskId) => !this.abandonedTasks.has(taskId));
  }

  /** Keeps a replied turn open while background tasks can still wake the CLI to say more. */
  private waitForTasks(turn: ActiveTurn): void {
    const since = turn.waiting?.since ?? Date.now();
    this.stopWaiting(turn);
    const { wakeGraceMs, waitReportMs, backgroundHoldMs } = this.ctx;
    const awaited = this.awaitedTasks().length > 0;
    const timer = setTimeout(
      () => {
        if (this.turn !== turn) return;
        if (awaited && Date.now() - since < backgroundHoldMs) return this.waitForTasks(turn);
        for (const taskId of this.awaitedTasks()) this.abandonedTasks.add(taskId);
        this.finishReply(turn);
      },
      awaited
        ? Math.max(0, Math.min(waitReportMs, since + backgroundHoldMs - Date.now()))
        : wakeGraceMs,
    );
    timer.unref?.();
    turn.waiting = { timer, since };
    // Last: a listener may answer by yielding the turn.
    this.emit({ type: "turn.waiting", turnId: turn.id });
  }

  /** The CLI went on with its own work, unless the frame is from a sub-agent in the background. */
  private noteWork(turn: ActiveTurn, frame: Frame): void {
    if (!frame.parent_tool_use_id) this.stopWaiting(turn);
    else if (turn.waiting) turn.waiting.since = Date.now();
  }

  /** Files one reply under the turn, and streams it if the CLI only reported its result. */
  private endReply(turn: ActiveTurn, text: string, last: boolean): void {
    const streamed = turn.text !== "";
    turn.text = "";
    if (!text) return;
    if (!streamed && (!last || turn.replies.length > 0))
      this.emit({
        type: "text.delta",
        turnId: turn.id,
        delta: turn.replies.length > 0 ? `\n\n${text}` : text,
      });
    turn.replies.push(text);
  }

  /** Opens a turn with what background tasks made the CLI say since the last one. */
  private showLateReplies(turn: ActiveTurn): void {
    for (const reply of this.lateReplies.splice(0)) this.endReply(turn, reply, false);
    const text = this.lateText;
    this.lateText = "";
    if (text) this.streamText(turn, text);
  }

  private streamText(turn: ActiveTurn, delta: string): void {
    // A new reply starts its own paragraph.
    const startsReply = turn.replies.length > 0 && turn.text === "";
    turn.text += delta;
    this.emit({
      type: "text.delta",
      turnId: turn.id,
      delta: startsReply ? `\n\n${delta}` : delta,
    });
  }

  private stopWaiting(turn: ActiveTurn): void {
    clearTimeout(turn.waiting?.timer);
    turn.waiting = undefined;
  }

  /** Ends the turn with everything it said. */
  private finishReply(turn: ActiveTurn): void {
    this.stopWaiting(turn);
    if (this.turn !== turn) return;
    this.turn = undefined;
    this.pendingQuestions.clear();
    this.toolNames.clear();
    // Several replies are already streamed in full, and the last one alone would drop the others.
    const text = turn.replies.length > 1 ? undefined : (turn.replies[0] ?? turn.text);
    this.emit({
      type: "turn.completed",
      turnId: turn.id,
      ...(text === undefined || (turn.interrupted && !text) ? {} : { text }),
      stopReason: turn.interrupted ? "interrupted" : "end_turn",
    });
  }

  private onStreamEvent(frame: Frame): void {
    const turn = this.turn;
    if (turn) this.noteWork(turn, frame);
    const event = frame.event;
    // Sub-agent output and tool arguments being written are progress with nothing to show.
    if (
      frame.parent_tool_use_id ||
      !isRecord(event) ||
      event.type !== "content_block_delta" ||
      !isRecord(event.delta)
    )
      return this.reportActivity();
    const delta = event.delta;
    if (delta.type === "text_delta" && typeof delta.text === "string") {
      if (turn) this.streamText(turn, delta.text);
      else if (this.lateText.length < MAX_LATE_TEXT) this.lateText += delta.text;
    } else if (!turn) {
      return;
    } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
      this.emit({ type: "reasoning.delta", turnId: turn.id, delta: delta.thinking });
    } else {
      this.reportActivity();
    }
  }

  private onAssistant(frame: Frame): void {
    const turn = this.turn;
    const message = frame.message;
    if (!turn || !isRecord(message)) return;
    this.noteWork(turn, frame);
    if (!frame.parent_tool_use_id && isRecord(message.usage)) {
      const usage = message.usage;
      turn.contextTokens = sumKnown([
        usage.input_tokens,
        usage.cache_read_input_tokens,
        usage.cache_creation_input_tokens,
        usage.output_tokens,
      ]);
    }
    for (const block of arrayOf(message.content)) {
      if (!isRecord(block) || block.type !== "tool_use" || typeof block.id !== "string") continue;
      const name = typeof block.name === "string" ? block.name : "tool";
      this.toolNames.set(block.id, name);
      this.emit({
        type: "tool.started",
        turnId: turn.id,
        callId: block.id,
        name,
        ...(block.input === undefined ? {} : { arguments: JSON.stringify(block.input) }),
      });
    }
  }

  private onUser(frame: Frame): void {
    const turn = this.turn;
    const message = frame.message;
    if (frame.isReplay === true) {
      this.echoes = true;
      if (!turn || frame.uuid !== turn.messageId) return;
      turn.consumed = true;
      // The interrupt came while the CLI was still on a woken reply, so this message outlived it.
      if (turn.interrupted) void this.request({ subtype: "interrupt" }).catch(() => undefined);
      return;
    }
    if (!turn || !isRecord(message)) return;
    for (const block of arrayOf(message.content)) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
      if (!callId) continue;
      const name = this.toolNames.get(callId) ?? "tool";
      this.toolNames.delete(callId);
      const output = toolResultText(block.content);
      this.emit({
        type: "tool.completed",
        turnId: turn.id,
        callId,
        name,
        ...(block.is_error === true
          ? { error: output || "Tool failed" }
          : output
            ? { output }
            : {}),
      });
    }
  }

  private onControlRequest(frame: Frame): void {
    const requestId = frame.request_id;
    const request = frame.request;
    if (typeof requestId !== "string" || !isRecord(request)) return;
    if (request.subtype !== "can_use_tool") {
      this.respondError(
        requestId,
        `Unsupported control request: ${JSON.stringify(request.subtype)}`,
      );
      return;
    }
    const toolName = typeof request.tool_name === "string" ? request.tool_name : "";
    const input = isRecord(request.input) ? request.input : {};
    if (toolName === "AskUserQuestion") {
      this.askQuestion(requestId, input);
      return;
    }
    if (this.fullPermissions) {
      this.respond(requestId, { behavior: "allow", updatedInput: input });
    } else {
      // The harness contract has no approval event, so tools that need a prompt are denied.
      this.respond(requestId, {
        behavior: "deny",
        message: `${toolName || "This tool"} needs approval, and this bot does not have full permissions.`,
      });
    }
  }

  private askQuestion(requestId: string, input: Record<string, unknown>): void {
    const turn = this.turn;
    if (!turn) {
      this.respond(requestId, { behavior: "deny", message: "No turn is active." });
      return;
    }
    const textById = new Map<string, string>();
    const questions: HarnessQuestion[] = [];
    arrayOf(input.questions).forEach((raw, index) => {
      if (!isRecord(raw) || typeof raw.question !== "string") return;
      const id = `q${index + 1}`;
      textById.set(id, raw.question);
      const options = arrayOf(raw.options)
        .map((option) => (isRecord(option) ? option.label : undefined))
        .filter((label): label is string => typeof label === "string");
      questions.push({
        id,
        question: raw.question,
        ...(typeof raw.header === "string" ? { header: raw.header } : {}),
        ...(options.length > 0 ? { options } : {}),
        ...(raw.multiSelect === true ? { multiple: true } : {}),
      });
    });
    this.pendingQuestions.set(requestId, { input, textById });
    const title = questions.length === 1 ? questions[0]?.header : undefined;
    this.emit({
      type: "question.asked",
      turnId: turn.id,
      requestId,
      ...(title ? { title } : {}),
      prompt: questions.map((question) => question.question).join("\n"),
      questions,
    });
  }

  private onControlResponse(frame: Frame): void {
    const response = frame.response;
    if (!isRecord(response) || typeof response.request_id !== "string") return;
    const pending = this.pendingControls.get(response.request_id);
    if (!pending) return;
    this.pendingControls.delete(response.request_id);
    if (response.subtype === "error") {
      pending.reject(new Error(typeof response.error === "string" ? response.error : "error"));
    } else {
      pending.resolve(response.response);
    }
  }

  private onResult(frame: Frame): void {
    const errors = arrayOf(frame.errors).filter((item): item is string => typeof item === "string");
    const isNoConversation =
      errors.some((e) => e.startsWith("No conversation found")) ||
      (typeof frame.result === "string" && frame.result.startsWith("No conversation found"));
    const turn = this.turn;
    const succeeded = frame.subtype === "success" && frame.is_error !== true;
    const text = typeof frame.result === "string" ? frame.result : (turn?.text ?? this.lateText);
    const woken = isRecord(frame.origin) && frame.origin.kind === "task-notification";
    if (!turn) {
      if (isNoConversation) this.providerSessionId = undefined;
      if (woken) {
        this.taskEnded = false;
        if (succeeded && text) this.lateReplies.push(text);
      }
      this.lateText = "";
      return;
    }
    const usage = isRecord(frame.usage) ? frame.usage : {};
    const inputTokens = sumKnown([usage.input_tokens, usage.cache_creation_input_tokens]);
    const cachedInputTokens = finiteNonNegativeInteger(usage.cache_read_input_tokens);
    // The CLI's running total for the provider session, which `--resume` carries over.
    const totalCost =
      typeof frame.total_cost_usd === "number" &&
      frame.total_cost_usd >= 0 &&
      this.providerSessionId
        ? {
            usd: frame.total_cost_usd,
            runningSession: { id: this.providerSessionId, resumed: this.resumed },
          }
        : undefined;
    const outputTokens = finiteNonNegativeInteger(usage.output_tokens);
    const contextWindow = this.contextWindow(frame.modelUsage);
    if (inputTokens !== undefined || outputTokens !== undefined) {
      this.emit({
        type: "usage.reported",
        turnId: turn.id,
        // Each reply counts its own tokens, and a turn can hold several.
        ...(turn.usageReported ? { mode: "delta" as const } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(totalCost ? { cost: totalCost } : {}),
        ...(turn.contextTokens !== undefined ? { contextTokens: turn.contextTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      });
      turn.usageReported = true;
    }
    if (woken && this.echoes && !turn.consumed) {
      // A background task set this reply off before the CLI took the turn's own message up.
      this.taskEnded = false;
      // One that failed has nothing to show beyond what it streamed.
      this.endReply(turn, succeeded ? text : turn.text, false);
      return;
    }
    if (turn.interrupted || succeeded) {
      const waits = !turn.interrupted && (this.taskEnded || this.awaitedTasks().length > 0);
      this.endReply(turn, text, !waits);
      if (waits) {
        this.taskEnded = false;
        this.waitForTasks(turn);
      } else {
        this.finishReply(turn);
      }
    } else {
      if (isNoConversation) this.providerSessionId = undefined;
      this.stopWaiting(turn);
      this.turn = undefined;
      this.pendingQuestions.clear();
      this.toolNames.clear();
      this.emit({
        type: "turn.failed",
        turnId: turn.id,
        message:
          errors.join("\n") ||
          (typeof frame.result === "string" && frame.result) ||
          `Claude Code turn ended with ${typeof frame.subtype === "string" ? frame.subtype : "an error"}`,
        recoverable: !isNoConversation,
      });
    }
  }

  /** The window Claude Code resolved for the session model, adapted from ClaudeTurnTokenUsage. */
  private contextWindow(modelUsage: unknown): number | undefined {
    if (!isRecord(modelUsage)) return undefined;
    const windows = new Map<string, number>();
    for (const [model, entry] of Object.entries(modelUsage)) {
      const window = isRecord(entry) ? finiteNonNegativeInteger(entry.contextWindow) : undefined;
      if (window) windows.set(model, window);
    }
    if (this.model) {
      const exact = windows.get(this.model);
      if (exact !== undefined) return exact;
      if (/\[1m\]$/i.test(this.model)) {
        const unsuffixed = windows.get(this.model.replace(/\[1m\]$/i, ""));
        if (unsuffixed !== undefined) return unsuffixed;
      }
    }
    return windows.size > 0 ? Math.max(...windows.values()) : undefined;
  }

  private request(
    request: Record<string, unknown>,
    timeout?: { ms: number; message: string },
  ): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error("Claude Code session is closed."));
    const requestId = randomUUID();
    const response = new Promise<unknown>((resolve, reject) => {
      this.pendingControls.set(requestId, { resolve, reject });
    });
    try {
      this.write({ type: "control_request", request_id: requestId, request });
    } catch (error) {
      this.pendingControls.delete(requestId);
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    if (!timeout) return response;
    return withTimeout(response, timeout.ms, timeout.message, () => {
      this.pendingControls.delete(requestId);
    });
  }

  private respond(requestId: string, response: Record<string, unknown>): void {
    this.write({
      type: "control_response",
      response: { subtype: "success", request_id: requestId, response },
    });
  }

  private respondError(requestId: string, error: string): void {
    this.write({
      type: "control_response",
      response: { subtype: "error", request_id: requestId, error },
    });
  }

  private write(frame: Frame): void {
    const stdin = this.child.stdin;
    if (this.exited || !stdin || stdin.destroyed || stdin.writableEnded) {
      throw new Error("Claude Code session is closed.");
    }
    stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private emit(event: HarnessEvent): void {
    if (this.buffered) {
      this.buffered.push(event);
      return;
    }
    for (const listener of this.listeners) deliverHarnessEvent(listener, event);
  }

  private stderrSuffix(): string {
    const tail = lastLine(this.stderrTail);
    return tail ? `: ${tail}` : "";
  }
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

function runCommand(
  command: string,
  args: string[],
  env: ChildEnv,
  timeoutMs: number,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        if (failure && typeof failure.code === "string") {
          resolve({ code: null, stdout, stderr, error: describeSpawnError(command, failure) });
        } else if (failure?.killed) {
          resolve({
            code: null,
            stdout,
            stderr,
            error: `\`${command}\` timed out after ${timeoutMs} ms`,
          });
        } else {
          resolve({
            code: failure ? (typeof failure.code === "number" ? failure.code : 1) : 0,
            stdout,
            stderr,
          });
        }
      },
    );
  });
}

/** Same pattern as t3code's `parseGenericCliVersion`: `2.1.330 (Claude Code)` → `2.1.330`. */
export function parseCliVersion(output: string): string | undefined {
  return output.match(/\bv?(\d+\.\d+\.\d+)\b/)?.[1];
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Resolves the account to drop to. Only root can switch users; anyone else runs as themselves. */
async function resolveLaunchUser(
  osUser: string | undefined,
  uid: number | undefined,
): Promise<LaunchUser | undefined> {
  if (!osUser) return undefined;
  let current: string | undefined;
  try {
    current = userInfo().username;
  } catch {
    current = undefined;
  }
  if (osUser === current) return undefined;
  assertValidOsUsername(osUser, `Invalid osUser "${osUser}".`);
  if (uid !== 0) {
    throw new Error(
      `Claude Code cannot run as osUser "${osUser}": switching users needs the server to run as root, and it runs as "${current ?? uid}".`,
    );
  }
  const env = childEnv();
  const [userId, groupId] = await Promise.all([
    runCommand("id", ["-u", osUser], env, 5_000),
    runCommand("id", ["-g", osUser], env, 5_000),
  ]);
  const parsedUid = Number.parseInt(userId.stdout.trim(), 10);
  const parsedGid = Number.parseInt(groupId.stdout.trim(), 10);
  if (userId.code !== 0 || !Number.isInteger(parsedUid) || !Number.isInteger(parsedGid)) {
    throw new Error(`Unknown osUser "${osUser}".`);
  }
  const home =
    process.platform === "darwin"
      ? (
          await runCommand(
            "dscl",
            [".", "-read", `/Users/${osUser}`, "NFSHomeDirectory"],
            env,
            5_000,
          )
        ).stdout
          .split(":")
          .slice(1)
          .join(":")
          .trim()
      : ((await runCommand("getent", ["passwd", osUser], env, 5_000)).stdout.trim().split(":")[5] ??
        "");
  if (!home) throw new Error(`Could not find the home directory of osUser "${osUser}".`);
  return { name: osUser, uid: parsedUid, gid: parsedGid, home };
}

/** `--mcp-config` file shape: `{ mcpServers: { name: { type, command | url, ... } } }`. */
export function claudeMcpConfig(servers: readonly HarnessMcpServerSpec[]): {
  mcpServers: Record<string, Record<string, unknown>>;
} {
  const mcpServers: Record<string, Record<string, unknown>> = {};
  for (const server of servers) {
    if (server.transport === "http") {
      if (!server.url) throw new Error(`MCP server "${server.name}" needs a url.`);
      mcpServers[server.name] = {
        type: "http",
        url: server.url,
        ...(server.headers ? { headers: server.headers } : {}),
        timeout: MCP_TOOL_TIMEOUT_MS,
      };
    } else {
      if (!server.command) throw new Error(`MCP server "${server.name}" needs a command.`);
      mcpServers[server.name] = {
        type: "stdio",
        command: server.command,
        args: server.args ?? [],
        ...(server.env ? { env: server.env } : {}),
        timeout: MCP_TOOL_TIMEOUT_MS,
      };
    }
  }
  return { mcpServers };
}

async function userContent(input: HarnessTurnInput): Promise<Record<string, unknown>[]> {
  // The CLI runs a message that starts with "/" as its own command. Chat text is never one.
  const text = input.text.startsWith("/") ? ` ${input.text}` : input.text;
  const content: Record<string, unknown>[] = [];
  const references: string[] = [];
  for (const attachment of input.attachments ?? []) {
    const imageMime = normalizeModelImageMime(attachment.mime);
    if (imageMime) {
      content.push(await imageBlock(attachment, imageMime));
    } else {
      references.push(`- ${attachment.name} (${attachment.mime}): ${attachment.path}`);
    }
  }
  const body =
    references.length > 0
      ? `${text}\n\nAttached files (read them from disk):\n${references.join("\n")}`
      : text;
  content.push({ type: "text", text: body });
  return content;
}

async function imageBlock(
  attachment: HarnessAttachment,
  mediaType: string,
): Promise<Record<string, unknown>> {
  const data = await readFile(attachment.path);
  const sniffed = imageMimeTypeFromBytes(data);
  const resolvedMediaType = sniffed && normalizeModelImageMime(sniffed) ? sniffed : mediaType;
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: resolvedMediaType,
      data: data.toString("base64"),
    },
  };
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  return arrayOf(content)
    .map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  onTimeout?: () => void,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`${message} within ${ms} ms`));
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function describeSpawnError(command: string, error: Error): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return `\`${command}\` was not found on PATH`;
  if (code === "EACCES") return `\`${command}\` is not executable`;
  return error.message;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function lastLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1) ?? ""
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function finiteNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

/** Sum of the known counts, or undefined when none is known. */
function sumKnown(values: unknown[]): number | undefined {
  const known = values.map(finiteNonNegativeInteger).filter((value) => value !== undefined);
  return known.length === 0 ? undefined : known.reduce((sum, value) => sum + value, 0);
}
