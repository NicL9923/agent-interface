import {
  PROVIDER_METHOD_DEFAULTS,
  type CredentialRecord,
  type NativeHarnessKind,
  type ProviderMethodDefaults,
} from "../shared/harness.js";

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
