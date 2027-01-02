import { DEFAULT_OPENROUTER_MODEL } from "./harness/openrouter-models.js";
import { dirname, join } from "node:path";
import type { DirectRouteKind } from "../shared/api.js";
import {
  NATIVE_HARNESS_KINDS,
  PROVIDER_METHOD_DEFAULTS,
  normalizeHarnessId,
  type NativeHarnessKind,
} from "../shared/harness.js";
import { assertValidOsUsername } from "./harness/process-spawn.js";
import {
  headnetProjectForScope,
  validateHeadnetVaultUrl,
  type HeadnetVaultConfig,
} from "./headnet-vault.js";
import { parseAllowedPrivateHostPattern } from "./net/safe-http.js";
export interface HarnessFallbackConfig {
  harness: NativeHarnessKind;
  model: string;
  provider: string;
  credentialId?: string;
}
export interface DirectRoutesConfig {
  kinds: DirectRouteKind[];
  port: number;
  /** Holds the listeners' private key and certificate. Owner-private. */
  stateDirectory: string;
}
export interface ComputerDesktopConfig {
  stateDirectory: string;
  /** False only by COMPUTER_CHROME_SANDBOX=false: Chrome then runs with `--no-sandbox`. */
  chromeSandbox: boolean;
  display: string;
  geometry: string;
  vncBin?: string;
  chromeBin?: string;
  allowedPrivateHosts?: string[];
}
export interface Config {
  production: boolean;
  host: string;
  port: number;
  origin: string;
  database: string;
  localDevAuth: boolean;
  googleClientId: string;
  householdEmails: string[];
  vapidPublicKey: string;
  vapidPrivateKey: string;
  vapidSubject: string;
  /** Unset in embedded and test servers, which stay silent; the entrypoint defaults to info. */
  logLevel?: LogLevel;
  backupDirectory?: string;
  /** Where .agents/tools/offhost-backup.mjs sends bundles. Set means readiness expects them. */
  offhostDestination?: string;
  integrationAdmins?: string[];
  computerTerminalAdmins?: string[];
  computerTerminal?: { stateDirectory: string; cwd: string; runtime: string };
  computerDesktop?: ComputerDesktopConfig;
  /** Optional LAN and tailnet listeners the iOS app prefers when it can reach them. */
  directRoutes?: DirectRoutesConfig;
  /** Shared secret authenticating Mac link relay requests. Unset turns Mac links off. */
  macLinkKey?: string;
  /**
   * Native agent harnesses with their workspaces and uploads under
   * `workspaceRoot`. Present whenever the database is on disk or `WILDBOTS_WORKSPACE_ROOT` is set.
   */
  nativeHarness?: {
    workspaceRoot: string;
    maxScheduledRuns?: number;
    fallback?: HarnessFallbackConfig;
    /** Optional dedicated Unix account (e.g. `wildbots-shared`) for shared assistants. */
    sharedOsUser?: string;
    /** Each household member's own Unix account, by lowercase email, for personal assistants. */
    memberOsUsers?: Record<string, string>;
    /** Opt-in flag enabling cross-user `sudo -n -u <osUser>` spawning in native harness drivers. */
    userIsolation?: boolean;
  };
  /** Optional read-only Headnet Vault backend for `SecretRepository`. Opt-in via `HEADNET_VAULT_ENABLED=true`. */
  headnetVault?: HeadnetVaultConfig;
  /** The newest distributed iOS build and where to get it, for the app's update banner. */
  nativeApp?: { latestBuild: number; updateUrl: string };
  apns?: {
    teamId: string;
    keyId: string;
    topic: string;
    privateKeyFile: string;
    environment: "sandbox" | "production";
  };
}
const logLevels = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof logLevels)[number];

export type EnvKeySection =
  | "core"
  | "backup"
  | "auth"
  | "push"
  | "apns"
  | "direct-routes"
  | "computer"
  | "harness"
  | "vault"
  | "native-app"
  | "mac-link"
  | "voice";

export interface EnvKeySpec {
  key: string;
  section: EnvKeySection;
  secret?: boolean;
}

/**
 * Canonical registry of application environment variables consumed by `loadConfig()` and server
 * runtime modules. Shared by `scripts/setup.ts` (`pnpm run setup` / `doctor`) and
 * `scripts/check-doc-budget.ts` so setup shadowing detection and hosting docs cannot drift.
 */
export const CONFIG_ENV_SPECS = [
  // Core server & storage
  { key: "NODE_ENV", section: "core" },
  { key: "HOST", section: "core" },
  { key: "PORT", section: "core" },
  { key: "APP_ORIGIN", section: "core" },
  { key: "APP_DATABASE", section: "core" },
  { key: "APP_BACKUP_DIR", section: "core" },
  { key: "LOG_LEVEL", section: "core" },

  // Off-host backups (.agents/tools/offhost-backup.mjs)
  { key: "OFFHOST_BACKUP_DESTINATION", section: "backup" },
  { key: "OFFHOST_BACKUP_PUBLIC_KEY", section: "backup" },
  { key: "OFFHOST_BACKUP_KEEP_DAILY", section: "backup" },
  { key: "OFFHOST_BACKUP_KEEP_WEEKLY", section: "backup" },
  { key: "OFFHOST_BACKUP_SIGNIN_PATHS", section: "backup" },
  { key: "OFFHOST_BACKUP_EXTRA_PATHS", section: "backup" },

  // Authentication & administration
  { key: "LOCAL_DEV_AUTH", section: "auth" },
  { key: "GOOGLE_CLIENT_ID", section: "auth" },
  { key: "HOUSEHOLD_EMAILS", section: "auth" },
  { key: "INTEGRATION_ADMINS", section: "auth" },
  { key: "COMPUTER_TERMINAL_ADMINS", section: "auth" },

  // Web Push (VAPID)
  { key: "VAPID_PUBLIC_KEY", section: "push" },
  { key: "VAPID_PRIVATE_KEY", section: "push", secret: true },
  { key: "VAPID_SUBJECT", section: "push" },

  // Apple Push Notifications (APNs)
  { key: "APNS_TEAM_ID", section: "apns" },
  { key: "APNS_KEY_ID", section: "apns" },
  { key: "APNS_TOPIC", section: "apns" },
  { key: "APNS_PRIVATE_KEY_FILE", section: "apns" },
  { key: "APNS_ENVIRONMENT", section: "apns" },

  // Direct LAN / tailnet routes
  { key: "DIRECT_ROUTES", section: "direct-routes" },
  { key: "DIRECT_PORT", section: "direct-routes" },
  { key: "DIRECT_TLS_DIR", section: "direct-routes" },

  // Shared computer (terminal & desktop)
  { key: "COMPUTER_TERMINAL_ENABLED", section: "computer" },
  { key: "COMPUTER_STATE_DIR", section: "computer" },
  { key: "COMPUTER_TERMINAL_CWD", section: "computer" },
  { key: "COMPUTER_TERMINAL_RUNTIME", section: "computer" },
  { key: "COMPUTER_DESKTOP_ENABLED", section: "computer" },
  { key: "COMPUTER_DESKTOP_DIR", section: "computer" },
  { key: "COMPUTER_DISPLAY", section: "computer" },
  { key: "COMPUTER_GEOMETRY", section: "computer" },
  { key: "COMPUTER_VNC_BIN", section: "computer" },
  { key: "COMPUTER_CHROME_BIN", section: "computer" },
  { key: "COMPUTER_CHROME_SANDBOX", section: "computer" },
  { key: "COMPUTER_ALLOWED_PRIVATE_HOSTS", section: "computer" },

  // Native agent harnesses & fallback
  { key: "WILDBOTS_WORKSPACE_ROOT", section: "harness" },
  { key: "WILDBOTS_MAX_SCHEDULED_RUNS", section: "harness" },
  { key: "WILDBOTS_FALLBACK_ENABLED", section: "harness" },
  { key: "WILDBOTS_FALLBACK_HARNESS", section: "harness" },
  { key: "WILDBOTS_FALLBACK_MODEL", section: "harness" },
  { key: "WILDBOTS_FALLBACK_PROVIDER", section: "harness" },
  { key: "WILDBOTS_FALLBACK_CREDENTIAL", section: "harness" },
  { key: "WILDBOTS_USER_ISOLATION", section: "harness" },
  { key: "WILDBOTS_SHARED_OS_USER", section: "harness" },
  { key: "WILDBOTS_MEMBER_OS_USERS", section: "harness" },

  // Secrets & Headnet Vault
  { key: "WILDBOTS_VAULT_KEY", section: "vault", secret: true },
  { key: "HEADNET_VAULT_ENABLED", section: "vault" },
  { key: "HEADNET_VAULT_URL", section: "vault" },
  { key: "HEADNET_VAULT_PASSWORD_FILE", section: "vault" },
  { key: "HEADNET_VAULT_PASSWORD_COMMAND", section: "vault" },
  { key: "HEADNET_VAULT_BIN", section: "vault" },
  { key: "HEADNET_VAULT_PREFIX", section: "vault" },

  // Provider API keys & direct voice
  { key: "OPENAI_API_KEY", section: "voice", secret: true },
  { key: "XAI_API_KEY", section: "voice", secret: true },
  { key: "ANTHROPIC_API_KEY", section: "voice", secret: true },
  { key: "GEMINI_API_KEY", section: "voice", secret: true },
  { key: "OPENROUTER_API_KEY", section: "voice", secret: true },

  // Native iOS update banner & Mac link
  { key: "IOS_APP_LATEST_BUILD", section: "native-app" },
  { key: "IOS_APP_UPDATE_URL", section: "native-app" },
  { key: "MAC_LINK_KEY", section: "mac-link", secret: true },
] as const satisfies readonly EnvKeySpec[];

export type ConfigEnvKey = (typeof CONFIG_ENV_SPECS)[number]["key"];
export const CONFIG_ENV_KEYS: readonly ConfigEnvKey[] = CONFIG_ENV_SPECS.map((spec) => spec.key);

export const loopback = (host: string) => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host);
export function parseAppOrigin(value: string): URL {
  let origin: URL;
  try {
    origin = new URL(value);
  } catch {
    throw new Error("APP_ORIGIN must be a valid HTTP or HTTPS origin, including its protocol");
  }
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== value)
    throw new Error("APP_ORIGIN must be an HTTP or HTTPS origin with no trailing slash or path");
  return origin;
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config: Config = {
    production: env.NODE_ENV === "production",
    host: env.HOST ?? "127.0.0.1",
    port: Number(env.PORT ?? 3000),
    origin: env.APP_ORIGIN ?? `http://127.0.0.1:${env.PORT ?? 3000}`,
    database: env.APP_DATABASE ?? "./data/app.sqlite",
    localDevAuth: env.LOCAL_DEV_AUTH === "true",
    googleClientId: env.GOOGLE_CLIENT_ID ?? "",
    householdEmails: (env.HOUSEHOLD_EMAILS ?? "")
      .split(",")
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean),
    vapidPublicKey: env.VAPID_PUBLIC_KEY ?? "",
    vapidPrivateKey: env.VAPID_PRIVATE_KEY ?? "",
    vapidSubject: env.VAPID_SUBJECT ?? "",
    ...(env.LOG_LEVEL ? { logLevel: env.LOG_LEVEL as LogLevel } : {}),
    ...(env.APP_BACKUP_DIR ? { backupDirectory: env.APP_BACKUP_DIR } : {}),
    ...(env.OFFHOST_BACKUP_DESTINATION
      ? { offhostDestination: env.OFFHOST_BACKUP_DESTINATION }
      : {}),
    ...(env.MAC_LINK_KEY ? { macLinkKey: env.MAC_LINK_KEY } : {}),
  };
  if (config.logLevel && !logLevels.includes(config.logLevel))
    throw new Error(`LOG_LEVEL must be one of ${logLevels.join(", ")}`);
  const origin = parseAppOrigin(config.origin);
  if (env.COMPUTER_TERMINAL_ENABLED && !["true", "false"].includes(env.COMPUTER_TERMINAL_ENABLED))
    throw new Error("COMPUTER_TERMINAL_ENABLED must be true or false");
  if (env.COMPUTER_TERMINAL_ENABLED === "true") {
    const runtime =
      env.COMPUTER_TERMINAL_RUNTIME?.trim() || (process.versions.bun ? process.execPath : "bun");
    if (
      ![env.COMPUTER_STATE_DIR, env.COMPUTER_TERMINAL_CWD].every(
        (path) => path?.startsWith("/") && !path.includes("\0"),
      ) ||
      (env.COMPUTER_TERMINAL_RUNTIME && (!runtime.startsWith("/") || runtime.includes("\0")))
    )
      throw new Error("The computer terminal requires absolute state, workspace and runtime paths");
    config.computerTerminal = {
      stateDirectory: env.COMPUTER_STATE_DIR!,
      cwd: env.COMPUTER_TERMINAL_CWD!,
      runtime,
    };
  }
  if (env.COMPUTER_DESKTOP_ENABLED && !["true", "false"].includes(env.COMPUTER_DESKTOP_ENABLED))
    throw new Error("COMPUTER_DESKTOP_ENABLED must be true or false");
  if (env.COMPUTER_DESKTOP_ENABLED === "true") {
    const stateDirectory =
      env.COMPUTER_DESKTOP_DIR?.trim() ||
      (config.database === ":memory:" ? "" : join(dirname(config.database), "computer"));
    if (!stateDirectory.startsWith("/") || stateDirectory.includes("\0"))
      throw new Error("COMPUTER_DESKTOP_DIR must be an absolute path");
    if (env.COMPUTER_CHROME_SANDBOX && !["true", "false"].includes(env.COMPUTER_CHROME_SANDBOX))
      throw new Error("COMPUTER_CHROME_SANDBOX must be true or false");
    const display = env.COMPUTER_DISPLAY?.trim() || ":99";
    if (!/^:\d{1,3}$/.test(display))
      throw new Error("COMPUTER_DISPLAY must be an X display such as :99");
    const geometry = env.COMPUTER_GEOMETRY?.trim() || "1280x800";
    if (!/^\d{3,4}x\d{3,4}$/.test(geometry))
      throw new Error("COMPUTER_GEOMETRY must be WIDTHxHEIGHT such as 1280x800");
    const rawAllowedPrivateHosts = (env.COMPUTER_ALLOWED_PRIVATE_HOSTS ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const allowedPrivateHosts = [
      ...new Set(
        rawAllowedPrivateHosts.map((entry) => {
          try {
            return parseAllowedPrivateHostPattern(entry);
          } catch (error) {
            throw new Error(
              `COMPUTER_ALLOWED_PRIVATE_HOSTS: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
        }),
      ),
    ];
    config.computerDesktop = {
      stateDirectory,
      chromeSandbox: env.COMPUTER_CHROME_SANDBOX !== "false",
      display,
      geometry,
      ...(env.COMPUTER_VNC_BIN?.trim() ? { vncBin: env.COMPUTER_VNC_BIN.trim() } : {}),
      ...(env.COMPUTER_CHROME_BIN?.trim() ? { chromeBin: env.COMPUTER_CHROME_BIN.trim() } : {}),
      ...(allowedPrivateHosts.length ? { allowedPrivateHosts } : {}),
    };
  }
  if (config.macLinkKey !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(config.macLinkKey))
    throw new Error("MAC_LINK_KEY must be a generated 32-byte base64url key");
  config.production = config.production || !loopback(config.host) || !loopback(origin.hostname);
  const rawIntegrationAdmins = env.INTEGRATION_ADMINS;
  config.integrationAdmins =
    rawIntegrationAdmins === undefined
      ? []
      : [
          ...new Set(
            rawIntegrationAdmins
              .split(",")
              .map((email) => email.trim().toLowerCase())
              .filter(Boolean),
          ),
        ];
  if (
    config.production &&
    config.integrationAdmins.some((email) => !config.householdEmails.includes(email))
  )
    throw new Error("Integration administrators must belong to the household allowlist");
  config.computerTerminalAdmins =
    env.COMPUTER_TERMINAL_ADMINS === undefined
      ? [...config.integrationAdmins]
      : [
          ...new Set(
            env.COMPUTER_TERMINAL_ADMINS.split(",")
              .map((email) => email.trim().toLowerCase())
              .filter(Boolean),
          ),
        ];
  if (
    config.production &&
    config.computerTerminalAdmins.some((email) => !config.householdEmails.includes(email))
  )
    throw new Error("Terminal administrators must belong to the household allowlist");
  if (
    config.localDevAuth &&
    (config.production || !loopback(config.host) || !loopback(origin.hostname))
  )
    throw new Error(
      "Local development auth requires development mode and a loopback host and origin",
    );
  if (
    config.production &&
    (origin.protocol !== "https:" || !config.googleClientId || !config.householdEmails.length)
  )
    throw new Error(
      "Production requires HTTPS, Google client ID, and an explicit household allowlist",
    );
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
    throw new Error("Invalid port");
  if (
    [config.vapidPublicKey, config.vapidPrivateKey, config.vapidSubject].some(Boolean) &&
    ![config.vapidPublicKey, config.vapidPrivateKey, config.vapidSubject].every(Boolean)
  )
    throw new Error("All VAPID settings must be supplied together");
  const apns = [env.APNS_TEAM_ID, env.APNS_KEY_ID, env.APNS_TOPIC, env.APNS_PRIVATE_KEY_FILE];
  if (apns.some(Boolean)) {
    if (!apns.every(Boolean))
      throw new Error("All APNs signing settings must be supplied together");
    if (!/^[A-Z0-9]{10}$/.test(env.APNS_TEAM_ID!) || !/^[A-Z0-9]{10}$/.test(env.APNS_KEY_ID!))
      throw new Error("APNs team and key IDs must contain 10 uppercase letters or digits");
    if (!/^[A-Za-z0-9.-]{1,255}$/.test(env.APNS_TOPIC!)) throw new Error("Invalid APNs bundle ID");
    if (!["sandbox", "production"].includes(env.APNS_ENVIRONMENT ?? ""))
      throw new Error("APNS_ENVIRONMENT must be sandbox or production when APNs is configured");
    config.apns = {
      teamId: env.APNS_TEAM_ID!,
      keyId: env.APNS_KEY_ID!,
      topic: env.APNS_TOPIC!,
      privateKeyFile: env.APNS_PRIVATE_KEY_FILE!,
      environment: env.APNS_ENVIRONMENT as "sandbox" | "production",
    };
  } else if (env.APNS_ENVIRONMENT)
    throw new Error("APNs signing settings are required with APNS_ENVIRONMENT");
  if (env.DIRECT_ROUTES) {
    const kinds = [
      ...new Set(
        env.DIRECT_ROUTES.split(",")
          .map((kind) => kind.trim())
          .filter(Boolean),
      ),
    ];
    if (!kinds.length || kinds.some((kind) => kind !== "lan" && kind !== "tailnet"))
      throw new Error("DIRECT_ROUTES must list lan, tailnet or both, separated by commas");
    const port = Number(env.DIRECT_PORT || 3443);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("DIRECT_PORT must be a port number");
    if (port === config.port) throw new Error("DIRECT_PORT must differ from PORT");
    const stateDirectory =
      env.DIRECT_TLS_DIR ||
      (config.database === ":memory:" ? "" : join(dirname(config.database), "direct-tls"));
    if (!stateDirectory)
      throw new Error("DIRECT_TLS_DIR is required when APP_DATABASE is in memory");
    config.directRoutes = { kinds: kinds as DirectRoutesConfig["kinds"], port, stateDirectory };
  } else if (env.DIRECT_PORT || env.DIRECT_TLS_DIR)
    throw new Error("DIRECT_PORT and DIRECT_TLS_DIR require DIRECT_ROUTES");
  const workspaceRoot =
    env.WILDBOTS_WORKSPACE_ROOT?.trim() ||
    (config.database === ":memory:" ? undefined : join(dirname(config.database), "harness"));
  if (workspaceRoot) {
    const fallbackDisabled =
      env.WILDBOTS_FALLBACK_ENABLED === "false" ||
      env.WILDBOTS_FALLBACK_MODEL?.trim().toLowerCase() === "off";
    const fallbackRequested =
      !fallbackDisabled &&
      Boolean(
        env.WILDBOTS_FALLBACK_ENABLED === "true" ||
        env.WILDBOTS_FALLBACK_CREDENTIAL?.trim() ||
        env.WILDBOTS_FALLBACK_MODEL?.trim() ||
        env.OPENROUTER_API_KEY?.trim(),
      );
    let fallback: HarnessFallbackConfig | undefined;
    if (fallbackRequested) {
      const rawHarness = env.WILDBOTS_FALLBACK_HARNESS?.trim() || "pi";
      const normalizedHarness = normalizeHarnessId(rawHarness);
      if (!normalizedHarness) {
        throw new Error(
          `WILDBOTS_FALLBACK_HARNESS must be one of ${NATIVE_HARNESS_KINDS.join(", ")}`,
        );
      }
      fallback = {
        harness: normalizedHarness,
        model: env.WILDBOTS_FALLBACK_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL,
        provider:
          env.WILDBOTS_FALLBACK_PROVIDER?.trim() ||
          PROVIDER_METHOD_DEFAULTS[normalizedHarness].vendor,
        ...(env.WILDBOTS_FALLBACK_CREDENTIAL?.trim()
          ? { credentialId: env.WILDBOTS_FALLBACK_CREDENTIAL.trim() }
          : {}),
      };
    }
    if (env.WILDBOTS_USER_ISOLATION && !["true", "false"].includes(env.WILDBOTS_USER_ISOLATION)) {
      throw new Error("WILDBOTS_USER_ISOLATION must be true or false");
    }
    const sharedOsUser = env.WILDBOTS_SHARED_OS_USER?.trim() || undefined;
    if (sharedOsUser) {
      assertValidOsUsername(
        sharedOsUser,
        "WILDBOTS_SHARED_OS_USER must be a valid lowercase Unix username (e.g. wildbots-shared)",
      );
    }
    const memberOsUsers = parseMemberOsUsers(env.WILDBOTS_MEMBER_OS_USERS, sharedOsUser);
    const userIsolation =
      env.WILDBOTS_USER_ISOLATION === "true" || Boolean(sharedOsUser || memberOsUsers);
    const limit = env.WILDBOTS_MAX_SCHEDULED_RUNS?.trim();
    if (limit && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit))))
      throw new Error("WILDBOTS_MAX_SCHEDULED_RUNS must be a positive integer");
    config.nativeHarness = {
      workspaceRoot,
      ...(limit ? { maxScheduledRuns: Number(limit) } : {}),
      ...(fallback ? { fallback } : {}),
      ...(sharedOsUser ? { sharedOsUser } : {}),
      ...(memberOsUsers ? { memberOsUsers } : {}),
      ...(userIsolation ? { userIsolation } : {}),
    };
  }
  if (env.HEADNET_VAULT_ENABLED && !["true", "false"].includes(env.HEADNET_VAULT_ENABLED)) {
    throw new Error("HEADNET_VAULT_ENABLED must be true or false");
  }
  if (env.HEADNET_VAULT_ENABLED === "true") {
    const url = env.HEADNET_VAULT_URL?.trim()
      ? validateHeadnetVaultUrl(env.HEADNET_VAULT_URL)
      : undefined;
    const bin = env.HEADNET_VAULT_BIN?.trim() || undefined;
    if (bin && bin.includes("\0")) throw new Error("HEADNET_VAULT_BIN must not contain NUL bytes");
    const passwordFile = env.HEADNET_VAULT_PASSWORD_FILE?.trim() || undefined;
    if (passwordFile && (!passwordFile.startsWith("/") || passwordFile.includes("\0"))) {
      throw new Error("HEADNET_VAULT_PASSWORD_FILE must be an absolute path");
    }
    const passwordCommand = env.HEADNET_VAULT_PASSWORD_COMMAND?.trim() || undefined;
    if (!url && !bin) {
      throw new Error("HEADNET_VAULT_ENABLED=true requires HEADNET_VAULT_URL or HEADNET_VAULT_BIN");
    }
    if (!bin && !passwordFile && !passwordCommand) {
      throw new Error(
        "HEADNET_VAULT_ENABLED=true with HTTP requires HEADNET_VAULT_PASSWORD_FILE or HEADNET_VAULT_PASSWORD_COMMAND",
      );
    }
    const projectPrefix = env.HEADNET_VAULT_PREFIX?.trim() || "wildbots";
    headnetProjectForScope({ kind: "household", id: "" }, projectPrefix);
    config.headnetVault = {
      ...(url ? { url } : {}),
      ...(bin ? { bin } : {}),
      ...(passwordFile ? { passwordFile } : {}),
      ...(passwordCommand ? { passwordCommand } : {}),
      projectPrefix,
    };
  }
  if (env.IOS_APP_LATEST_BUILD || env.IOS_APP_UPDATE_URL) {
    if (!env.IOS_APP_LATEST_BUILD || !env.IOS_APP_UPDATE_URL)
      throw new Error("IOS_APP_LATEST_BUILD and IOS_APP_UPDATE_URL must be supplied together");
    if (!/^[1-9][0-9]{0,8}$/.test(env.IOS_APP_LATEST_BUILD))
      throw new Error(
        "IOS_APP_LATEST_BUILD must be the whole-number CFBundleVersion of the latest distributed build",
      );
    let url: URL | undefined;
    try {
      url = new URL(env.IOS_APP_UPDATE_URL);
    } catch {
      /* Reported below. */
    }
    if (url?.protocol !== "https:")
      throw new Error("IOS_APP_UPDATE_URL must be an HTTPS link, such as a TestFlight invitation");
    config.nativeApp = { latestBuild: Number(env.IOS_APP_LATEST_BUILD), updateUrl: url.href };
  }
  return config;
}

/** `email=account` pairs. Two members on one account would not be isolated from each other. */
function parseMemberOsUsers(raw: string | undefined, sharedOsUser: string | undefined) {
  const accounts: Record<string, string> = {};
  const taken = new Set(sharedOsUser ? [sharedOsUser, "root"] : ["root"]);
  for (const pair of (raw ?? "").split(",").map((entry) => entry.trim())) {
    if (!pair) continue;
    const [email = "", account = "", ...rest] = pair.split("=").map((part) => part.trim());
    const member = email.toLowerCase();
    if (rest.length || !member.includes("@") || !account)
      throw new Error("WILDBOTS_MEMBER_OS_USERS must be a list of email=account pairs");
    assertValidOsUsername(
      account,
      `WILDBOTS_MEMBER_OS_USERS: ${account} is not a valid lowercase Unix username`,
    );
    if (Object.hasOwn(accounts, member))
      throw new Error(`WILDBOTS_MEMBER_OS_USERS names ${member} twice`);
    if (taken.has(account))
      throw new Error(
        `WILDBOTS_MEMBER_OS_USERS: ${member} needs an account of their own, not ${account}`,
      );
    taken.add(account);
    accounts[member] = account;
  }
  return Object.keys(accounts).length ? accounts : undefined;
}

export type HouseholdConfig = Pick<Config, "householdEmails" | "localDevAuth" | "production">;
export function allowedIdentity(config: HouseholdConfig, user: { id: string; email: string }) {
  return user.id.startsWith("local-")
    ? config.localDevAuth && !config.production && ["local-one", "local-two"].includes(user.id)
    : config.householdEmails.includes(user.email.toLowerCase());
}
