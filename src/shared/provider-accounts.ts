import type {
  FallbackTarget,
  CredentialHealthState,
  CredentialRecord,
  CredentialSource,
  NativeHarnessKind,
} from "./harness.js";
import type { IntegrationFlow } from "./integrations.js";

export type ProviderAccountState = CredentialHealthState;
export type ProviderAccountScope = "personal" | "household";

export interface ProviderAccount {
  id: string;
  label: string;
  vendor: CredentialRecord["vendor"];
  harnesses: NativeHarnessKind[];
  source: CredentialSource;
  /** True when reusing the host CLI's default home (~/.codex or ~/.claude). */
  useHostHome?: boolean;
  scope: ProviderAccountScope;
  mine: boolean;
  state: ProviderAccountState;
  detail?: string;
  accountLabel?: string;
  keyHint?: string;
  envVar?: string;
  checkedAt?: string;
  usedBy: number;
  canManage: boolean;
  /** Under isolation, whose assistants the CLI sign-in was made for. */
  signInFor?: "mine" | "shared";
}

export type ProviderUpdateState = "idle" | "running" | "succeeded" | "failed";

export interface ProviderUpdateInfo {
  latestVersion?: string;
  updateAvailable: boolean;
  canUpdate: boolean;
  state: ProviderUpdateState;
  message?: string;
  startedAt?: string;
  finishedAt?: string;
  manualCommand?: string;
}

export const IMAGE_ROUTES = ["prefer_native", "native_only", "openai"] as const;
export interface HouseholdRouting {
  fallbacks: FallbackTarget[] | null;
  serverDefault: Omit<FallbackTarget, "credentialId"> | null;
  images: (typeof IMAGE_ROUTES)[number];
  openaiConfigured: boolean;
  xaiConfigured: boolean;
}
export type RoutingSettings = Pick<HouseholdRouting, "fallbacks" | "images">;
export interface ProviderMethodInfo {
  capabilities?: {
    mcp: boolean;
    imageInput: boolean;
    reasoning: boolean;
    speed: boolean;
    nativeImages?: string;
    nativeVideo?: string;
    steering?: boolean;
    resume?: boolean;
  };
  harness: NativeHarnessKind;
  displayName: string;
  vendor: CredentialRecord["vendor"];
  cliAvailable: boolean;
  cliVersion?: string;
  cliReason?: string;
  /** Sources this harness can be connected with. */
  sources: CredentialSource[];
  /** Default host environment variable name for `host_env` (e.g. OPENAI_API_KEY). */
  defaultEnvVar?: string;
  /** True when the host's default CLI home (~/.codex, ~/.claude, etc.) is already signed in. */
  hostLoginDetected?: boolean;
  hostLoginLabel?: string;
  /** Under isolation, whether this CLI can sign in to an assistant account from here. */
  accountSignIn?: boolean;
  /** CLI release check and in-app update capability/status. */
  update?: ProviderUpdateInfo;
}

export interface ProviderUpdateBatch {
  id: string;
  items: Array<{
    harness: NativeHarnessKind;
    state: "queued" | "running" | "succeeded" | "failed";
    message?: string;
  }>;
}
export interface ProviderUpdatesOverview {
  methods: ProviderMethodInfo[];
  batch?: ProviderUpdateBatch;
}

export interface ProviderUpdateResult {
  method: ProviderMethodInfo;
  message: string;
}

export interface ProviderAccountsOverview {
  routing?: HouseholdRouting;
  accounts: ProviderAccount[];
  methods: ProviderMethodInfo[];
  canManageHousehold: boolean;
  /**
   * Present when assistants run as their own Unix accounts: CLI sign-ins are then made in those
   * accounts. Says which this person can sign in for.
   */
  signInAccounts?: { mine: boolean; shared: boolean };
}

export type ProviderLoginFlow = Pick<
  IntegrationFlow,
  "status" | "url" | "userCode" | "message" | "expiresAt"
> & {
  flowId: string;
  kind: "device_code" | "paste_code" | "host_command" | "connected";
  command?: string;
  accountId: string;
};

export interface CreateProviderAccountInput {
  harness: NativeHarnessKind;
  source: CredentialSource;
  scope: ProviderAccountScope;
  label?: string;
  vendor?: CredentialRecord["vendor"];
  /** Write-only API key for `stored_key`. Never returned or logged. */
  apiKey?: string;
  /** Host environment variable name for `host_env` (admin only). */
  envVar?: string;
  /** Reuse the host user's default CLI login (~/.codex, ~/.claude) for `cli_login`. */
  useHostHome?: boolean;
  /** Under isolation, sign in for shared assistants rather than your own (admin only). */
  forShared?: boolean;
}

export interface UpdateProviderAccountInput {
  label?: string;
  /** Write-only replacement API key for `stored_key`. Never returned or logged. */
  apiKey?: string;
}
