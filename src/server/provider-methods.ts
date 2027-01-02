import { InvalidInput } from "../shared/errors.js";
import { reservedHarnessEnvironment } from "./harness/process-spawn.js";
import {
  PROVIDER_METHOD_DEFAULTS,
  type CredentialRecord,
  type CredentialVendor,
  type NativeHarnessKind,
  type ProviderMethodDefaults,
} from "../shared/harness.js";

/** Shared bounds and pattern for provider API keys and host env variable names. */
export const API_KEY_MIN_LENGTH = 8;
export const API_KEY_MAX_LENGTH = 4096;
export const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** How each native harness can be connected, and the vendor its keys bill. */
export interface ProviderMethod extends ProviderMethodDefaults {
  /** Allowed `host_env` variable pattern so unrelated server tokens (e.g. GITHUB_TOKEN) are refused. */
  hostEnvPattern: RegExp;
}

export const PROVIDER_METHODS: Record<NativeHarnessKind, ProviderMethod> = {
  codex: {
    ...PROVIDER_METHOD_DEFAULTS.codex,
    hostEnvPattern: /(?:^|_)(?:OPENAI|CODEX)_API_KEY$/,
  },
  "claude-code": {
    ...PROVIDER_METHOD_DEFAULTS["claude-code"],
    hostEnvPattern: /(?:^|_)(?:ANTHROPIC|CLAUDE)_API_KEY$/,
  },
  antigravity: {
    ...PROVIDER_METHOD_DEFAULTS.antigravity,
    hostEnvPattern: /(?:^|_)(?:GEMINI|GOOGLE)_API_KEY$/,
  },
  grok: {
    ...PROVIDER_METHOD_DEFAULTS.grok,
    hostEnvPattern: /(?:^|_)XAI_API_KEY$/,
  },
  opencode: {
    ...PROVIDER_METHOD_DEFAULTS.opencode,
    hostEnvPattern: /(?:^|_)OPENROUTER_API_KEY$/,
  },
  // Pi has no vendor sign-in of its own; it runs on provider keys such as OpenRouter's.
  pi: {
    ...PROVIDER_METHOD_DEFAULTS.pi,
    hostEnvPattern:
      /(?:^|_)(?:OPENROUTER|OPENAI|ANTHROPIC|GEMINI|GOOGLE|XAI|DEEPSEEK|MISTRAL|GROQ|TOGETHER|FIREWORKS|PERPLEXITY|COHERE)_API_KEY$/,
  },
};

/** The variable each vendor's API key is passed in. */
export const VENDOR_KEY_ENVIRONMENT: Partial<Record<CredentialRecord["vendor"], string>> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  xai: "XAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  google: "GEMINI_API_KEY",
};

/** Infers the canonical credential vendor from an API-key environment variable name. */
export function inferVendorFromEnvVar(envVar: string): CredentialVendor {
  const upper = envVar.trim().toUpperCase();
  if (/(?:^|_)(?:OPENAI|CODEX)_API_KEY$/.test(upper)) return "openai";
  if (/(?:^|_)(?:ANTHROPIC|CLAUDE)_API_KEY$/.test(upper)) return "anthropic";
  if (/(?:^|_)(?:GEMINI|GOOGLE)_API_KEY$/.test(upper)) return "google";
  if (/(?:^|_)XAI_API_KEY$/.test(upper)) return "xai";
  if (/(?:^|_)OPENROUTER_API_KEY$/.test(upper)) return "openrouter";
  return "custom";
}

export interface VendorKeyProbe {
  url: string;
  headers: (apiKey: string) => Record<string, string>;
}

/** Canonical HTTP validation endpoints for each model vendor's API keys. */
export const VENDOR_KEY_PROBES: Partial<Record<CredentialVendor, VendorKeyProbe>> = {
  openai: {
    url: "https://api.openai.com/v1/models",
    headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/models",
    headers: (apiKey) => ({ "x-api-key": apiKey, "anthropic-version": "2023-06-01" }),
  },
  xai: {
    url: "https://api.x.ai/v1/models",
    headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/auth/key",
    headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
  },
  google: {
    url: "https://generativelanguage.googleapis.com/v1beta/models",
    headers: (apiKey) => ({ "x-goog-api-key": apiKey }),
  },
};

export function vendorKeyProbeForEnvVar(envVar: string): VendorKeyProbe | undefined {
  return VENDOR_KEY_PROBES[inferVendorFromEnvVar(envVar)];
}

const keyEnvName = /_API_KEY$|_TOKEN$/;
export function validEnvVar(harness: NativeHarnessKind, value: string | undefined): string {
  const name = value?.trim();
  const method = PROVIDER_METHODS[harness];
  if (
    !name ||
    !ENV_VAR_NAME_PATTERN.test(name) ||
    reservedHarnessEnvironment(name) ||
    !keyEnvName.test(name) ||
    !method.hostEnvPattern.test(name)
  )
    throw new InvalidInput(
      `Enter a valid ${method.vendor} API-key environment variable name (for example ${method.envVar}).`,
    );
  return name;
}

export function validApiKey(value: string | undefined): string {
  const key = value?.trim();
  if (!key || key.length < API_KEY_MIN_LENGTH || key.length > API_KEY_MAX_LENGTH || /\s/.test(key))
    throw new InvalidInput("Paste the whole API key.");
  return key;
}
