import type { ModelProvider, ReasoningLevel, ServiceTier } from "../../shared/types.js";

/**
 * Canonical native harness identifiers matching the Web/iOS picker (`src/shared/types.ts`).
 * `src/shared/harness.ts` currently uses `"claude"` in its registry enum; `normalizeHarnessId`
 * bridges both until unified.
 */
export const HARNESS_DRIVER_IDS = ["antigravity", "codex", "claude-code", "grok", "pi"] as const;
export type HarnessDriverId = (typeof HARNESS_DRIVER_IDS)[number];

export function normalizeHarnessId(id: string | undefined): HarnessDriverId | undefined {
  if (!id) return undefined;
  const trimmed = id.trim().toLowerCase();
  if (trimmed === "agy" || trimmed === "antigravity") return "antigravity";
  if (trimmed === "claude" || trimmed === "claude-code") return "claude-code";
  if (trimmed === "codex" || trimmed === "grok" || trimmed === "pi") return trimmed;
  return undefined;
}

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

export function isModelImageMime(mime: string): boolean {
  return MODEL_IMAGE_MIME_TYPES.has(mime.split(";", 1)[0]!.trim().toLowerCase());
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
  validateKey?(key: string, signal?: AbortSignal): Promise<HarnessAuthStatus>;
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
export async function checkVendorKey(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<HarnessAuthStatus> {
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
