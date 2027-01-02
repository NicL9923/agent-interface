import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  NATIVE_HARNESS_KINDS,
  normalizeHarnessId,
  type CredentialVendor,
} from "../../shared/harness.js";
import type { ModelProvider, ReasoningLevel, ServiceTier } from "../../shared/types.js";
import { VENDOR_KEY_PROBES } from "../provider-methods.js";

/** Canonical native harness identifiers shared with Web/iOS (`src/shared/harness.ts`). */
export const HARNESS_DRIVER_IDS = NATIVE_HARNESS_KINDS;
export type HarnessDriverId = (typeof HARNESS_DRIVER_IDS)[number];

export { normalizeHarnessId };

export interface HarnessMcpServerSpec {
  name: string;
  transport: "stdio" | "http";
  /** For stdio transport. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** For Streamable HTTP transport. */
  url?: string;
  headers?: Record<string, string>;
  /**
   * Stable identity for session fingerprinting when the server mints ephemeral per-session
   * credentials via `open`. Static servers omit this and fingerprint by their full spec.
   */
  fingerprint?: string;
  /**
   * Materializes a plain server spec for one newly opened harness session and returns optional
   * `touch` (extending ephemeral credentials while the session stays active) and `revoke`
   * callbacks invoked when that harness session is disposed.
   */
  open?: (context: { sessionKey: string } & SessionAccess) => {
    spec: HarnessMcpServerSpec;
    touch?: () => void;
    revoke?: () => void;
  };
}

/**
 * Who a session works for. `mayAct` lets it fill saved logins and use custom MCP tools that change
 * things: true only when a person started the work or a routine's owner allowed it. `ownerOnly`
 * lets it read its owner's connected Google account: true only when nobody else reads what the
 * session writes. Every session opener states all three, so no path gains one by omission.
 */
export type SessionAccess = { scheduled: boolean; mayAct: boolean; ownerOnly: boolean };

export function mcpServerFingerprint(server: HarnessMcpServerSpec): Record<string, unknown> {
  if (server.fingerprint !== undefined) {
    return { name: server.name, transport: server.transport, fingerprint: server.fingerprint };
  }
  return {
    name: server.name,
    transport: server.transport,
    ...(server.command !== undefined ? { command: server.command } : {}),
    ...(server.args !== undefined ? { args: server.args } : {}),
    ...(server.env !== undefined ? { env: server.env } : {}),
    ...(server.url !== undefined ? { url: server.url } : {}),
    ...(server.headers !== undefined ? { headers: server.headers } : {}),
  };
}

function stripMcpLifecycle(server: HarnessMcpServerSpec): HarnessMcpServerSpec {
  const { fingerprint: _fingerprint, open: _open, ...plain } = server;
  return plain;
}

/**
 * Materializes dynamic per-session MCP servers (such as WildBots loopback MCP) into plain specs
 * suitable for harness drivers, returning a `touch` keepalive callback and an idempotent `revoke`
 * callback that cleans up every minted MCP session. Rolls back any already-opened sessions if a
 * later server throws.
 */
export function materializeMcpServers(
  servers: readonly HarnessMcpServerSpec[] | undefined,
  sessionKey: string,
  access: SessionAccess,
): { mcpServers: HarnessMcpServerSpec[] | undefined; touch: () => void; revoke: () => void } {
  if (!servers) return { mcpServers: undefined, touch: () => {}, revoke: () => {} };
  const touchers: (() => void)[] = [];
  const revokers: (() => void)[] = [];
  let revoked = false;
  const touch = () => {
    if (revoked) return;
    for (const fn of touchers) {
      try {
        fn();
      } catch {
        // Best-effort keepalive across all opened MCP sessions.
      }
    }
  };
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    touchers.length = 0;
    for (const fn of revokers.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // Best-effort cleanup across all opened MCP sessions.
      }
    }
  };
  try {
    const mcpServers = servers.map((server) => {
      if (!server.open) return stripMcpLifecycle(server);
      const opened = server.open({ sessionKey, ...access });
      if (opened.touch) touchers.push(opened.touch);
      if (opened.revoke) revokers.push(opened.revoke);
      return stripMcpLifecycle(opened.spec);
    });
    return { mcpServers, touch, revoke };
  } catch (error) {
    revoke();
    throw error;
  }
}

/** Period between proactive MCP session keepalive touches during an active turn. */
export const MCP_KEEPALIVE_INTERVAL_MS = 5 * 60_000;

/**
 * Tool-call timeout advertised to MCP clients so tools that wait on a person (confirmations,
 * vault prompts, desktop handoffs) are bounded by the turn watchdog rather than the client's
 * default tool timeout.
 */
export const MCP_TOOL_TIMEOUT_MS = 24 * 60 * 60_000;

/**
 * Runs an unref'd interval that calls `touch` every 5 minutes so an MCP bearer token stays valid
 * through long quiet turns. Returns an idempotent stop callback.
 */
export function keepAlive(touch: () => void, intervalMs = MCP_KEEPALIVE_INTERVAL_MS): () => void {
  const timer = setInterval(() => {
    try {
      touch();
    } catch {
      // Best-effort keepalive.
    }
  }, intervalMs);
  timer.unref();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}

export interface HarnessSessionSpec {
  botId: string;
  /** WildBots-owned logical session ID. */
  sessionKey: string;
  /** Provider-specific session/thread ID to resume when continuing a live thread. */
  resumeSessionId?: string | undefined;
  cwd: string;
  /** Optional Unix user account for per-owner isolation when spawning the child process. */
  osUser?: string | undefined;
  model: string;
  provider?: string | undefined;
  reasoning?: string | undefined;
  speed?: string | undefined;
  /** Generated system/developer instructions (persona + memory/skills bootstrap). */
  systemPrompt?: string | undefined;
  /** Scoped MCP servers to attach to this harness session (including WildBots local MCP). */
  mcpServers?: HarnessMcpServerSpec[] | undefined;
  /** Explicit non-secret or API-key env overrides for this session. */
  env?: Record<string, string> | undefined;
  /**
   * Ambient variable names the harness process must not inherit, such as a host `OPENAI_API_KEY`
   * that would silently flip a subscription session onto API billing. Never removes `env` keys.
   */
  unsetEnv?: string[] | undefined;
  /** When true, run without interactive tool/command approval prompts. */
  fullPermissions: boolean;
  /**
   * The session only reads its prompt and answers: the driver turns off every tool it can. Set with
   * no `mcpServers` and without `fullPermissions`.
   */
  noTools?: true | undefined;
}

export interface HarnessAttachment {
  id: string;
  name: string;
  mime: string;
  /** Absolute local path on disk accessible to the harness process. */
  path: string;
}

/**
 * Exact raster image MIME types accepted as multimodal image inputs across all harness providers.
 * Other `image/*` formats (such as SVG, AVIF, BMP, or ICO) pass as regular file attachments so
 * providers never reject them as unsupported images.
 */
export const MODEL_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export function normalizeModelImageMime(mime: string): string | undefined {
  const base = (mime.split(";", 1)[0] ?? "").trim().toLowerCase();
  return MODEL_IMAGE_MIME_TYPES.has(base) ? base : undefined;
}

export function isModelImageMime(mime: string): boolean {
  return normalizeModelImageMime(mime) !== undefined;
}

/**
 * Sniffs raster image MIME type from magic bytes so providers never reject an image whose
 * declared Content-Type or extension disagrees with its payload (adapted from pingdotgg/t3code).
 */
export function imageMimeTypeFromBytes(bytes: Uint8Array): string | undefined {
  const startsWith = (signature: readonly number[], offset = 0) =>
    bytes.length >= offset + signature.length &&
    signature.every((byte, index) => bytes[offset + index] === byte);
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (
    startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  )
    return "image/gif";
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8))
    return "image/webp";
  return undefined;
}

/**
 * Reads an attachment as base64 when its declared MIME is a supported model image, replacing the
 * declared type with the magic-byte type when those bytes identify another supported model image.
 */
export async function readModelImage(
  attachment: HarnessAttachment,
): Promise<{ data: string; mimeType: string } | undefined> {
  const declared = normalizeModelImageMime(attachment.mime);
  if (!declared) return undefined;
  const bytes = await readFile(attachment.path);
  const sniffed = imageMimeTypeFromBytes(bytes);
  const mimeType = (sniffed ? normalizeModelImageMime(sniffed) : undefined) ?? declared;
  return { data: bytes.toString("base64"), mimeType };
}

const LINUX_CA_BUNDLE_CANDIDATES = [
  "/etc/ssl/certs/ca-bundle.crt",
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/cert.pem",
] as const;

/** Resolves a host CA bundle path on Linux for bundled runtimes whose embedded TLS paths differ. */
export function resolveLinuxCaBundlePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  if (platform !== "linux") return undefined;
  if (env.SSL_CERT_FILE !== undefined || env.SSL_CERT_DIR !== undefined) return undefined;
  const candidates = [env.NIX_SSL_CERT_FILE, ...LINUX_CA_BUNDLE_CANDIDATES];
  for (const candidate of candidates) {
    if (candidate && isAbsolute(candidate) && exists(candidate)) return candidate;
  }
  return undefined;
}

const QUOTA_OR_RATE_LIMIT_PATTERN =
  /\b(?:RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|RATE_LIMIT(?:_EXCEEDED)?|(?:HTTP|code|status)["':=\s]*429|429\s+(?:status|too many)|resource has been exhausted|check quota|exceeded your (?:current )?quota|quota\s+(?:for\s+this\s+period|exceeded|exhausted|limit|reached|will reset)|reached your .*quota|usage[_\s-]?limit|rate[_\s-]?limit(?:ed|s)?|too many requests)\b/i;

const AUTHENTICATION_FAILURE_PATTERN =
  /\b(?:(?:HTTP|status|code|error)["':=\s]*401|401\s+unauthorized|unauthorized|authentication(?:_|\s+)(?:error|failed)|invalid[\s_-]+(?:x-)?api[\s_-]?key|invalid_grant|not (?:logged|signed) in|(?:please )?(?:run \/login|log ?in again|sign in again)|(?:refresh|access|oauth|auth) token (?:is |has )?(?:been )?(?:revoked|expired|invalid))\b/i;

/** True when a harness or provider error message says the account's sign-in was refused. */
export function isAuthenticationFailure(text: string | undefined): boolean {
  return Boolean(text && AUTHENTICATION_FAILURE_PATTERN.test(text));
}

/**
 * True when a sign-in status command says in words that nobody is signed in. A command that fails
 * for any other reason, such as no network, says nothing about the sign-in.
 */
export function saysSignedOut(output: string): boolean {
  return /\bnot (?:logged|signed) in\b/i.test(output);
}

/** True when a harness or provider error message indicates quota exhaustion or rate limiting. */
export function isQuotaOrRateLimitMessage(text: string | undefined): boolean {
  return Boolean(text && QUOTA_OR_RATE_LIMIT_PATTERN.test(text));
}

export interface UsageCountsInput {
  inputTokens?: number | null | undefined;
  outputTokens?: number | null | undefined;
  contextTokens?: number | null | undefined;
  contextWindow?: number | null | undefined;
  cachedInputTokens?: number | null | undefined;
}

export interface SanitizedUsage {
  cachedInputTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  contextTokens?: number;
  contextWindow?: number;
}

function sanitizeNonNegativeInt(value: number | null | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

function sanitizePositiveInt(value: number | null | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : undefined;
}

/** Normalizes raw token/context counts: finite non-negative rounded ints, and contextWindow > 0. */
export function sanitizeUsage(input: UsageCountsInput): SanitizedUsage {
  const inputTokens = sanitizeNonNegativeInt(input.inputTokens);
  const outputTokens = sanitizeNonNegativeInt(input.outputTokens);
  const contextTokens = sanitizeNonNegativeInt(input.contextTokens);
  const contextWindow = sanitizePositiveInt(input.contextWindow);
  const cachedInputTokens = sanitizeNonNegativeInt(input.cachedInputTokens);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

export interface HarnessTurnInput {
  turnId: string;
  text: string;
  attachments?: HarnessAttachment[];
}

export interface HarnessQuestion {
  id: string;
  header?: string | undefined;
  question: string;
  options?: string[] | undefined;
  multiple?: boolean | undefined;
}

/** A provider's own estimate of what it used. */
export interface UsageCost {
  usd: number;
  /** Set when `usd` is the running total of a provider session rather than this turn's cost. */
  runningSession?: { id: string; resumed: boolean };
}

export type HarnessEvent =
  | { type: "session.ready"; providerSessionId: string }
  | { type: "turn.started"; turnId: string }
  /**
   * The provider compacted the session's context, so what it was told may be gone. A fact about
   * the session: report it whenever it happens, with the running turn's id when there is one.
   */
  | { type: "context.compacted"; turnId?: string }
  /**
   * The harness was heard from but there is nothing to show: command output, a tool progress report,
   * an item WildBots does not map. It only tells the watchdog that the turn is still working.
   */
  | { type: "activity"; turnId: string }
  /**
   * The assistant has replied, and work it left in the background (a long command, a subagent) will
   * wake it to say more. The turn stays open for that, and this repeats while it does.
   */
  | { type: "turn.waiting"; turnId: string }
  | { type: "text.delta"; turnId: string; delta: string }
  | { type: "reasoning.delta"; turnId: string; delta: string }
  | {
      type: "tool.started";
      turnId: string;
      callId: string;
      name: string;
      arguments?: string | undefined;
    }
  | {
      type: "tool.completed";
      turnId: string;
      callId: string;
      name: string;
      output?: string | undefined;
      error?: string | undefined;
    }
  | {
      type: "question.asked";
      /** Unattended turns must cancel these requests instead of submitting placeholder text. */
      requiresPerson?: true;
      turnId: string;
      requestId: string;
      title?: string | undefined;
      prompt: string;
      questions: HarnessQuestion[];
    }
  | {
      /** The harness withdrew a question, so no answer to it can be delivered any more. */
      type: "question.dropped";
      turnId: string;
      requestId: string;
    }
  | {
      type: "usage.reported";
      turnId: string;
      /** Cumulative turn totals by default; `"delta"` adds input/output tokens to the turn total. */
      mode?: "cumulative" | "delta" | undefined;
      /** Input not read from the provider's cache, including cache writes. */
      inputTokens?: number | undefined;
      /** Input read from the provider's cache, where the provider tells them apart. */
      cachedInputTokens?: number | undefined;
      outputTokens?: number | undefined;
      contextTokens?: number | undefined;
      contextWindow?: number | undefined;
      cost?: UsageCost | undefined;
    }
  | {
      type: "turn.completed";
      turnId: string;
      text?: string | undefined;
      stopReason?: "end_turn" | "refusal" | "interrupted" | "error" | undefined;
    }
  | {
      type: "turn.failed";
      turnId: string;
      message: string;
      /**
       * The driver could not restore the provider session (for example a hidden respawn that
       * runs `session/resume`) before the turn produced any output. The turn engine treats this
       * like a failed resumed session and retries on a fresh session with history. Also set when
       * the provider will refuse this conversation from now on, so the next turn starts fresh.
       */
      resumeFailed?: boolean | undefined;
    }
  | {
      type: "session.closed";
      reason?: string | undefined;
      unexpected: boolean;
    };

export interface HarnessDriverCapabilities {
  nativeSteering: boolean;
  resumable: boolean;
  supportsMcp: boolean;
  supportsImages: boolean;
  supportsReasoning: boolean;
  supportsSpeed: boolean;
}

export interface HarnessProbeResult {
  available: boolean;
  version?: string;
  reason?: string;
}

/**
 * The account a harness call runs as: the env a credential resolved to, the ambient variables it
 * strips, and a cache key that keeps one account's catalog or auth status from answering another's.
 */
export interface HarnessAuthContext {
  /** Stable per-account key (for example a credential ID). Omitted means the host default login. */
  cacheKey?: string | undefined;
  env?: Record<string, string> | undefined;
  unsetEnv?: string[] | undefined;
  osUser?: string | undefined;
}

export interface HarnessAuthStatus {
  state: "connected" | "signed_out" | "invalid" | "unavailable";
  /** Non-secret account label such as an email or plan name. */
  accountLabel?: string | undefined;
  detail?: string | undefined;
}

export type HarnessLoginFlow =
  | {
      kind: "device_code";
      url: string;
      /** Some device links already include the authorization challenge. */
      userCode?: string;
      expiresAt?: number;
      /** Resolves when the vendor reports completion. Rejects with a user-facing reason. */
      completion: Promise<HarnessAuthStatus>;
      cancel(): Promise<void>;
    }
  | {
      /** The person signs in at the link and pastes back the code the vendor shows them. */
      kind: "paste_code";
      url: string;
      submit(code: string): void;
      /** Resolves once the CLI reports the account signed in. Rejects with a user-facing reason. */
      completion: Promise<HarnessAuthStatus>;
      cancel(): Promise<void>;
    }
  | {
      kind: "host_command";
      /** The exact command the person runs on the server host. */
      command: string;
      message: string;
    };

/** Optional sign-in and key checks a driver supports for provider accounts. */
export interface HarnessDriverAuth {
  status?(ctx: HarnessAuthContext): Promise<HarnessAuthStatus>;
  startLogin?(ctx: HarnessAuthContext): Promise<HarnessLoginFlow>;
  logout?(ctx: HarnessAuthContext): Promise<void>;
  /** Checks an API key against the vendor without storing it. */
  validateKey?(
    key: string,
    signal?: AbortSignal,
    vendor?: CredentialVendor,
  ): Promise<HarnessAuthStatus>;
}

export type HarnessAccountContext = HarnessAuthContext & { osUser: string };

/**
 * A CLI sign-in kept in one Unix account's own home. Separate from `HarnessDriverAuth` so that a
 * driver without it cannot silently answer for the server's account instead.
 */
export interface HarnessAccountAuth {
  status(ctx: HarnessAccountContext): Promise<HarnessAuthStatus>;
  startLogin(ctx: HarnessAccountContext): Promise<HarnessLoginFlow>;
  logout(ctx: HarnessAccountContext): Promise<void>;
}

/** Per-model reasoning metadata for a catalog entry, omitting empty lists. */
export function reasoningInfo(
  levels: readonly ReasoningLevel[],
  fallback?: ReasoningLevel,
): { levels: ReasoningLevel[]; default?: ReasoningLevel } | undefined {
  if (!levels.length) return undefined;
  return {
    levels: [...levels],
    ...(fallback && levels.includes(fallback) ? { default: fallback } : {}),
  };
}

export function speedInfo(
  tiers: readonly ServiceTier[],
  fallback?: ServiceTier,
): { tiers: ServiceTier[]; default?: ServiceTier } | undefined {
  if (!tiers.length) return undefined;
  return {
    tiers: [...tiers],
    ...(fallback && tiers.includes(fallback) ? { default: fallback } : {}),
  };
}

/** Bounded vendor key check: true for 2xx, a reason for 401/403, unavailable otherwise. */
export function checkVendorKey(
  vendor: CredentialVendor,
  apiKey: string,
  signal?: AbortSignal,
  fetcher?: typeof fetch,
): Promise<HarnessAuthStatus>;
export function checkVendorKey(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
  fetcher?: typeof fetch,
): Promise<HarnessAuthStatus>;
export async function checkVendorKey(
  urlOrVendor: string,
  headersOrKey: Record<string, string> | string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<HarnessAuthStatus> {
  let url: string;
  let headers: Record<string, string>;
  if (typeof headersOrKey === "string") {
    const probe = VENDOR_KEY_PROBES[urlOrVendor as CredentialVendor];
    if (!probe) return { state: "connected" };
    url = probe.url;
    headers = probe.headers(headersOrKey);
  } else {
    url = urlOrVendor;
    headers = headersOrKey;
  }
  try {
    const response = await fetcher(url, {
      headers,
      signal: signal ?? AbortSignal.timeout(10_000),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { state: "connected" };
    if (response.status === 401 || response.status === 403)
      return {
        state: "invalid",
        detail: "The provider rejected this API key.",
      };
    return {
      state: "unavailable",
      detail: `The provider answered ${response.status}.`,
    };
  } catch {
    return {
      state: "unavailable",
      detail: "Could not reach the provider to check this key.",
    };
  }
}

/** A single live harness process/thread session driven through a structured protocol. */
export interface HarnessSession {
  readonly id: string;
  readonly providerSessionId: string | undefined;
  events(listener: (event: HarnessEvent) => void): () => void;
  startTurn(input: HarnessTurnInput): Promise<void>;
  /** Present only when `driver.capabilities.nativeSteering` is true. */
  steer?(input: HarnessTurnInput): Promise<void>;
  answerQuestion(requestId: string, answers: Record<string, string>): Promise<void>;
  interrupt(turnId?: string): Promise<void>;
  /**
   * Completes a turn that reported `turn.waiting` with what it has said so far, and leaves the work
   * running. A later turn picks up whatever that work reports. Does nothing to any other turn.
   */
  yieldTurn?(turnId: string): void;
  close(): Promise<void>;
}

/** How long a replied turn stays open for background work that has gone quiet. */
export const BACKGROUND_HOLD_MS = 30 * 60_000;

/**
 * Contract for one wrapped agent harness.
 * Pattern adapted from pingdotgg/t3code (MIT License, Copyright (c) 2026 T3 Tools Inc.).
 */
export interface HarnessDriver {
  readonly id: HarnessDriverId;
  readonly displayName: string;
  readonly capabilities: HarnessDriverCapabilities;
  probe(): Promise<HarnessProbeResult>;
  /** Lists models for the account in `ctx`, or the host default login when omitted. */
  listModels(ctx?: HarnessAuthContext): Promise<ModelProvider[]>;
  /** Drops a cached catalog for one account key, or every key when omitted. */
  invalidateModels?(cacheKey?: string): void;
  auth?: HarnessDriverAuth;
  accountAuth?: HarnessAccountAuth;
  openSession(spec: HarnessSessionSpec): Promise<HarnessSession>;
  close?(): Promise<void>;
}

/** Hands an event to one listener. A listener that throws is reported and never stops the reader. */
export function deliverHarnessEvent(
  listener: (event: HarnessEvent) => void,
  event: HarnessEvent,
): void {
  try {
    listener(event);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.emitWarning(
      `A listener failed on ${event.type}: ${reason.slice(0, 300)}`,
      "HarnessListenerWarning",
    );
  }
}
