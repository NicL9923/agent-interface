import type { CredentialRecord, CredentialSource, NativeHarnessKind } from "../shared/harness.js";

/** How each native harness can be connected, and the vendor its keys bill. */
export interface ProviderMethod {
  vendor: CredentialRecord["vendor"];
  sources: readonly CredentialSource[];
  /** The variable a key for this harness is passed in, and the default `host_env` name. */
  envVar: string;
  /** Allowed `host_env` variable pattern so unrelated server tokens (e.g. GITHUB_TOKEN) are refused. */
  hostEnvPattern: RegExp;
}

export const PROVIDER_METHODS: Record<NativeHarnessKind, ProviderMethod> = {
  codex: {
    vendor: "openai",
    sources: ["cli_login", "stored_key", "host_env"],
    envVar: "OPENAI_API_KEY",
    hostEnvPattern: /(?:^|_)(?:OPENAI|CODEX)_API_KEY$/,
  },
  "claude-code": {
    vendor: "anthropic",
    sources: ["cli_login", "stored_key", "host_env"],
    envVar: "ANTHROPIC_API_KEY",
    hostEnvPattern: /(?:^|_)(?:ANTHROPIC|CLAUDE)_API_KEY$/,
  },
  antigravity: {
    vendor: "google",
    sources: ["cli_login", "stored_key", "host_env"],
    envVar: "GEMINI_API_KEY",
    hostEnvPattern: /(?:^|_)(?:GEMINI|GOOGLE)_API_KEY$/,
  },
  grok: {
    vendor: "xai",
    sources: ["cli_login", "stored_key", "host_env"],
    envVar: "XAI_API_KEY",
    hostEnvPattern: /(?:^|_)XAI_API_KEY$/,
  },
  // Pi has no vendor sign-in of its own; it runs on provider keys such as OpenRouter's.
  pi: {
    vendor: "openrouter",
    sources: ["stored_key", "host_env"],
    envVar: "OPENROUTER_API_KEY",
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
