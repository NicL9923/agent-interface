import type { ModelProvider } from "../../shared/types.js";
import { OPENROUTER_BACKUP_MODELS } from "./openrouter-models.js";

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  google: "Google Gemini",
  "google-vertex": "Google Vertex",
  ollama: "Ollama",
  openai: "OpenAI",
  "openai-codex": "OpenAI Codex",
  openrouter: "OpenRouter",
  xai: "xAI",
};

export function providerName(id: string): string {
  return (
    PROVIDER_NAMES[id] ??
    id
      .split(/[-_]/)
      .filter(Boolean)
      .map((part) => (part[0]?.toUpperCase() ?? "") + part.slice(1))
      .join(" ")
  );
}

/** Keep provider warnings visible without guessing which models a local Pi installation has. */
const PI_FALLBACK_CATALOG = [
  { provider: "openrouter", models: OPENROUTER_BACKUP_MODELS },
  { provider: "google", models: [] },
  { provider: "anthropic", models: [] },
  { provider: "openai", models: [] },
  { provider: "ollama", models: [] },
] as const;

export function fallbackModelProviders(warning: string): ModelProvider[] {
  return PI_FALLBACK_CATALOG.map((entry) => ({
    id: entry.provider,
    name: providerName(entry.provider),
    authenticated: false,
    warning,
    models: entry.models.map((model) => ({ ...model, available: false })),
  }));
}
