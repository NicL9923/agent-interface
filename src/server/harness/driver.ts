import { existsSync } from "node:fs";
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
  open?: (context: { sessionKey: string; scheduled?: boolean }) => {
    spec: HarnessMcpServerSpec;
    touch?: () => void;
    revoke?: () => void;
  };
}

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
  options?: { scheduled?: boolean },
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
      const opened = server.open({
        sessionKey,
        ...(options?.scheduled !== undefined ? { scheduled: options.scheduled } : {}),
      });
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

export interface HarnessSessionSpec {
  botId: string;
  /** WildBots-owned logical session ID. */
  sessionKey: string;
  /** Provider-specific session/thread ID to resume when continuing a live thread. */
  resumeSessionId?: string;
  cwd: string;
  /** Optional Unix user account for per-owner isolation when spawning the child process. */
  osUser?: string;
  model: string;
  provider?: string;
  reasoning?: string;
  speed?: string;
  /** Generated system/developer instructions (persona + memory/skills bootstrap). */
  systemPrompt?: string;
  /** Scoped MCP servers to attach to this harness session (including WildBots local MCP). */
  mcpServers?: HarnessMcpServerSpec[];
  /** Explicit non-secret or API-key env overrides for this session. */
  env?: Record<string, string>;
  /**
   * Ambient variable names the harness process must not inherit, such as a host `OPENAI_API_KEY`
   * that would silently flip a subscription session onto API billing. Never removes `env` keys.
   */
  unsetEnv?: string[];
  /** When true, run without interactive tool/command approval prompts. */
  fullPermissions: boolean;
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
  const base = mime.split(";", 1)[0]!.trim().toLowerCase();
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

/** True when a harness or provider error message indicates quota exhaustion or rate limiting. */
export function isQuotaOrRateLimitMessage(text: string | undefined): boolean {
  return Boolean(text && QUOTA_OR_RATE_LIMIT_PATTERN.test(text));
}

export interface UsageCountsInput {
  inputTokens?: number | null;
  outputTokens?: number | null;
  contextTokens?: number | null;
  contextWindow?: number | null;
}

export interface SanitizedUsage {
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
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

export interface HarnessTurnInput {
  turnId: string;
  text: string;
  attachments?: HarnessAttachment[];
  senderName?: string;
}

export interface HarnessQuestion {
  id: string;
  header?: string;
  question: string;
  options?: string[];
  multiple?: boolean;
}

export type HarnessEvent =
  | { type: "session.ready"; providerSessionId: string }
  | { type: "turn.started"; turnId: string }
  | { type: "text.delta"; turnId: string; delta: string }
  | { type: "reasoning.delta"; turnId: string; delta: string }
  | {
      type: "tool.started";
      turnId: string;
      callId: string;
      name: string;
      arguments?: string;
    }
  | {
      type: "tool.completed";
      turnId: string;
      callId: string;
      name: string;
      output?: string;
      error?: string;
    }
  | {
      type: "question.asked";
      turnId: string;
      requestId: string;
      title?: string;
      prompt: string;
      questions: HarnessQuestion[];
    }
  | {
      type: "usage.reported";
      turnId: string;
      /** Cumulative turn totals by default; `"delta"` adds input/output tokens to the turn total. */
      mode?: "cumulative" | "delta";
      inputTokens?: number;
      outputTokens?: number;
      contextTokens?: number;
      contextWindow?: number;
    }
  | {
      type: "turn.completed";
      turnId: string;
      text?: string;
      stopReason?: "end_turn" | "interrupted" | "error";
    }
  | {
      type: "turn.failed";
      turnId: string;
      message: string;
      recoverable?: boolean;
      /**
       * The driver could not restore the provider session (for example a hidden respawn that
       * runs `session/resume`) before the turn produced any output. The turn engine treats this
       * like a failed resumed session and retries on a fresh session with history.
       */
      resumeFailed?: boolean;
    }
  | {
      type: "session.closed";
      reason?: string;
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
  cacheKey?: string;
  env?: Record<string, string>;
  unsetEnv?: string[];
  osUser?: string;
}

export interface HarnessAuthStatus {
  state: "connected" | "signed_out" | "invalid" | "unavailable";
  /** Non-secret account label such as an email or plan name. */
  accountLabel?: string;
  detail?: string;
}

export type HarnessLoginFlow =
  | {
      kind: "device_code";
      url: string;
      userCode: string;
      expiresAt?: number;
      /** Resolves when the vendor reports completion. Rejects with a user-facing reason. */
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

/** Applies a session's env and `unsetEnv` on top of an inherited base environment. */
export function launchEnvironment(
  base: NodeJS.ProcessEnv,
  overrides: Record<string, string> | undefined,
  unset: readonly string[] | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of unset ?? []) delete env[key];
  return { ...env, ...overrides };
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
  close(): Promise<void>;
}

/**
 * Contract for one wrapped agent harness (Codex, Claude Code, Grok, Pi).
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
  openSession(spec: HarnessSessionSpec): Promise<HarnessSession>;
  close?(): Promise<void>;
}
