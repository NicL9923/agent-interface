export const NATIVE_HARNESS_KINDS = [
  "antigravity",
  "codex",
  "claude-code",
  "grok",
  "pi",
  "opencode",
] as const;
export type NativeHarnessKind = (typeof NATIVE_HARNESS_KINDS)[number];

export const HARNESS_KINDS = NATIVE_HARNESS_KINDS;
export type HarnessKind = (typeof HARNESS_KINDS)[number];

/** Normalizes harness identifiers and legacy aliases (`claude`, `agy`) to a canonical `NativeHarnessKind`. */
export function normalizeHarnessId(id: string | undefined): NativeHarnessKind | undefined {
  if (!id) return undefined;
  const trimmed = id.trim().toLowerCase();
  if (trimmed === "agy" || trimmed === "antigravity") return "antigravity";
  if (trimmed === "claude" || trimmed === "claude-code") return "claude-code";
  if (trimmed === "codex" || trimmed === "grok" || trimmed === "pi" || trimmed === "opencode")
    return trimmed;
  return undefined;
}

/** True when a harness identifier is present. */
export const asksForNativeHarness = (harness: unknown) =>
  typeof harness === "string" && harness.trim().length > 0;

export const CREDENTIAL_KINDS = ["subscription", "api_key"] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

export const CREDENTIAL_SOURCES = ["cli_login", "stored_key", "host_env"] as const;
export type CredentialSource = (typeof CREDENTIAL_SOURCES)[number];

export const CREDENTIAL_VENDORS = [
  "anthropic",
  "openai",
  "xai",
  "openrouter",
  "google",
  "custom",
] as const;
export type CredentialVendor = (typeof CREDENTIAL_VENDORS)[number];

/** Maximum character length for provider account display labels across server, web, and iOS. */
export const MAX_ACCOUNT_LABEL = 120;

export interface ProviderMethodDefaults {
  vendor: CredentialVendor;
  sources: readonly CredentialSource[];
  envVar: string;
}

/** Pure connection metadata per native harness, shared by server routes and client fallbacks. */
export const PROVIDER_METHOD_DEFAULTS: Record<NativeHarnessKind, ProviderMethodDefaults> = {
  codex: {
    vendor: "openai",
    sources: ["cli_login", "stored_key", "host_env"],
    envVar: "OPENAI_API_KEY",
  },
  "claude-code": {
    vendor: "anthropic",
    sources: ["cli_login", "stored_key", "host_env"],
    envVar: "ANTHROPIC_API_KEY",
  },
  antigravity: {
    vendor: "google",
    sources: ["cli_login", "stored_key", "host_env"],
    envVar: "GEMINI_API_KEY",
  },
  grok: {
    vendor: "xai",
    sources: ["cli_login", "stored_key", "host_env"],
    envVar: "XAI_API_KEY",
  },
  opencode: {
    vendor: "openrouter",
    sources: ["stored_key", "host_env"],
    envVar: "OPENROUTER_API_KEY",
  },
  // Pi has no vendor sign-in of its own; it runs on provider keys such as OpenRouter's.
  pi: {
    vendor: "openrouter",
    sources: ["stored_key", "host_env"],
    envVar: "OPENROUTER_API_KEY",
  },
};

/** True when a harness supports interactive sign-in into a per-account isolated CLI home. */
export const supportsIsolatedCliLogin = (harness: NativeHarnessKind): boolean =>
  harness === "codex" || harness === "claude-code";

export const CREDENTIAL_HEALTH_STATES = [
  "connected",
  "signed_out",
  "invalid",
  "unavailable",
] as const;
export type CredentialHealthState = (typeof CREDENTIAL_HEALTH_STATES)[number];

export function credentialSourceOf(
  credential: Pick<CredentialRecord, "kind" | "source" | "envVar">,
): CredentialSource {
  if (credential.source && CREDENTIAL_SOURCES.includes(credential.source)) return credential.source;
  if (credential.kind === "subscription") return "cli_login";
  return credential.envVar ? "host_env" : "stored_key";
}

export const MAX_FALLBACKS = 3;
export interface FallbackTarget {
  harness: NativeHarnessKind;
  provider: string;
  model: string;
  credentialId: string;
}

type ModelTarget = { harness?: string | undefined; model: string };
export function sameFallbackModel(a: ModelTarget, b: ModelTarget): boolean {
  return a.harness === b.harness && a.model === b.model;
}

export interface ManagedBotRecord {
  fallbacks?: FallbackTarget[];
  id: string;
  name: string;
  description: string;
  instructions: string;
  harness: HarnessKind;
  model: string;
  provider: string;
  reasoning: string;
  speed: string;
  ownerId: string;
  ownerOsUser: string;
  shared: boolean;
  /** Required for active bots; an archived bot can have its credential removed. */
  credentialId: string | null;
  enabledTools: string[];
  enabledSkills: string[];
  enabledMcpServers: string[];
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
}

/** References to host configuration or encrypted vault keys. WildBots never reads or stores vendor CLI tokens. */
export interface CredentialRecord {
  id: string;
  label: string;
  vendor: CredentialVendor;
  kind: CredentialKind;
  /** How this credential supplies auth: vendor CLI login, encrypted WildBots secret, or host env var. */
  source?: CredentialSource;
  /** When true for `cli_login`, uses the host user's default CLI home (~/.codex, ~/.claude) instead of an isolated per-account auth home. */
  useHostHome?: boolean;
  /** Required for a subscription; optional for personal API keys. */
  ownerId?: string;
  allowedHarnesses: NativeHarnessKind[];
  /** Environment variable name for a `host_env` API key. */
  envVar?: string;
  /** Unix account that holds the vendor CLI login. */
  osUser?: string;
  /** Last 4 characters of a `stored_key`, for display only. */
  keyHint?: string;
  /** Non-secret account label reported by the vendor CLI or API (e.g. email or plan). */
  accountLabel?: string;
  lastState?: CredentialHealthState;
  lastDetail?: string;
  checkedAt?: number;
  createdAt: number;
  updatedAt: number;
}
