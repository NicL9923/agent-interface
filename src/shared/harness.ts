export const NATIVE_HARNESS_KINDS = ["antigravity", "codex", "claude-code", "grok", "pi"] as const;
export type NativeHarnessKind = (typeof NATIVE_HARNESS_KINDS)[number];

export const HARNESS_KINDS = NATIVE_HARNESS_KINDS;
export type HarnessKind = (typeof HARNESS_KINDS)[number];

/** True when a harness identifier is present. */
export const asksForNativeHarness = (harness: unknown) =>
  typeof harness === "string" && harness.trim().length > 0;

export const CREDENTIAL_KINDS = ["subscription", "api_key"] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

export const CREDENTIAL_SOURCES = ["cli_login", "stored_key", "host_env"] as const;
export type CredentialSource = (typeof CREDENTIAL_SOURCES)[number];

export type CredentialHealthState = "connected" | "signed_out" | "invalid" | "unavailable";

export function credentialSourceOf(
  credential: Pick<CredentialRecord, "kind" | "source" | "envVar">,
): CredentialSource {
  if (credential.source && CREDENTIAL_SOURCES.includes(credential.source)) return credential.source;
  if (credential.kind === "subscription") return "cli_login";
  return credential.envVar ? "host_env" : "stored_key";
}

export interface ManagedBotRecord {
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
  /** Hermes has no registry credential. An archived bot can also have its credential removed. */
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
  vendor: "anthropic" | "openai" | "xai" | "openrouter" | "google" | "custom";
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
