import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Conflict, InvalidInput } from "../shared/errors.js";
import {
  credentialSourceOf,
  type CredentialRecord,
  type NativeHarnessKind,
} from "../shared/harness.js";
import { reservedHarnessEnvironment } from "./harness/process-spawn.js";
import { providerKeyScope, providerKeySecretName } from "./provider-keys.js";
import { inferVendorFromEnvVar, VENDOR_KEY_ENVIRONMENT } from "./provider-methods.js";
import type { SecretRepository } from "./store-secrets.js";

/** The env one credential gives a harness process, and the ambient names it must not inherit. */
export interface CredentialEnv {
  env?: Record<string, string>;
  unset: string[];
}

/** Variables that would bill an API account or redirect traffic instead of the signed-in subscription. */
export const BILLING_FLIP_ENVIRONMENT: Partial<Record<NativeHarnessKind, readonly string[]>> = {
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"],
  "claude-code": [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "ANTHROPIC_BASE_URL",
  ],
  antigravity: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  grok: ["XAI_API_KEY"],
};

/** The variable that points a vendor CLI at an isolated login home. */
export const ISOLATED_HOME_VARIABLE: Partial<Record<NativeHarnessKind, string>> = {
  codex: "CODEX_HOME",
  "claude-code": "CLAUDE_CONFIG_DIR",
  antigravity: "GEMINI_HOME",
};

/** The per-harness subdirectory under `<authRoot>/<credentialId>/` for isolated CLI logins. */
export const ISOLATED_HOME_SUBDIR: Partial<Record<NativeHarnessKind, string>> = {
  codex: "codex",
  "claude-code": "claude",
  antigravity: "antigravity",
};

const accountId = /^[A-Za-z0-9_-]{1,128}$/;

function privateDirectory(path: string) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory()) throw new Error("Invalid provider account auth directory.");
}

/** `<authRoot>/<credentialId>`, the private directory that holds one account's isolated CLI logins. */
export function accountAuthRoot(authRoot: string, credentialId: string): string {
  if (!accountId.test(credentialId)) throw new InvalidInput("Choose a valid provider account.");
  return join(authRoot, credentialId);
}

/**
 * `<authRoot>/<credentialId>/{codex,claude,antigravity}`, created mode 0700 under the server auth
 * root (separate from bot workspaces, within the server process's OS-user trust boundary).
 */
export function isolatedAuthHome(
  authRoot: string,
  credentialId: string,
  harness: NativeHarnessKind,
): string {
  const subdir = ISOLATED_HOME_SUBDIR[harness];
  if (!subdir) throw new InvalidInput(`Isolated auth home is not supported for ${harness}.`);
  const root = accountAuthRoot(authRoot, credentialId);
  privateDirectory(authRoot);
  privateDirectory(root);
  const home = join(root, subdir);
  privateDirectory(home);
  return home;
}

/** True when this sign-in keeps its own auth home instead of the host CLI's default one. */
export const usesIsolatedHome = (
  credential: Pick<CredentialRecord, "kind" | "source" | "envVar" | "useHostHome">,
  harness: NativeHarnessKind,
) =>
  credentialSourceOf(credential) === "cli_login" &&
  credential.useHostHome === false &&
  ISOLATED_HOME_VARIABLE[harness] !== undefined;

export function storedProviderKey(
  secrets: Pick<SecretRepository, "listScopeSecrets">,
  credential: Pick<CredentialRecord, "id" | "ownerId">,
): string | undefined {
  const name = providerKeySecretName(credential.id);
  return secrets
    .listScopeSecrets(providerKeyScope(credential), name)
    .find((entry) => entry.name === name)?.value;
}

/**
 * Resolves a credential for one harness. A CLI sign-in strips host API keys that would flip it
 * onto API billing and, unless it reuses the host login, points the CLI at its isolated home. A
 * stored key reads the encrypted vault; a host key reads the server's own environment.
 */
export function resolveCredentialEnv(
  credential: CredentialRecord,
  harness: NativeHarnessKind,
  deps: {
    authRoot: string;
    secrets: Pick<SecretRepository, "listScopeSecrets">;
  },
): CredentialEnv {
  const source = credentialSourceOf(credential);
  if (source === "cli_login") {
    const unset = [...(BILLING_FLIP_ENVIRONMENT[harness] ?? [])];
    const home = ISOLATED_HOME_VARIABLE[harness];
    if (!home || !usesIsolatedHome(credential, harness)) return { unset };
    return {
      env: { [home]: isolatedAuthHome(deps.authRoot, credential.id, harness) },
      unset: [...unset, home],
    };
  }
  const variable = VENDOR_KEY_ENVIRONMENT[credential.vendor];
  if (source === "stored_key") {
    const key = storedProviderKey(deps.secrets, credential);
    if (!key || !variable)
      throw new Conflict("This provider account's API key is unavailable.", "not_configured");
    return { env: { [variable]: key }, unset: [] };
  }
  const name = credential.envVar;
  const key = name && Object.hasOwn(process.env, name) ? process.env[name] : undefined;
  if (!name || !key)
    throw new Conflict("The configured harness API key is unavailable.", "not_configured");
  if (reservedHarnessEnvironment(name))
    throw new InvalidInput("Choose a vendor API-key environment variable.");
  // Pi routes across many providers: map prefixed known vendor vars (e.g. WILDBOTS_OPENROUTER_API_KEY)
  // to the vendor's canonical env name, while preserving custom provider vars (e.g. DEEPSEEK_API_KEY).
  if (harness === "pi") {
    const inferred = inferVendorFromEnvVar(name);
    const canonical = inferred !== "custom" ? VENDOR_KEY_ENVIRONMENT[inferred] : undefined;
    return { env: { [canonical ?? name]: key }, unset: [] };
  }
  return { env: { [variable ?? name]: key }, unset: [] };
}
