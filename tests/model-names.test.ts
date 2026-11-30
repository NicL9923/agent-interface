import { describe, expect, it } from "vitest";
import { formatModelSlugName } from "../src/shared/model-name.js";

describe("formatModelSlugName", () => {
  it.each([
    ["claude-opus-5-5", "Claude Opus 5.5"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["claude-haiku-5-5-20261001", "Claude Haiku 5.5 20261001"],
    ["anthropic/claude-opus-5-5", "anthropic/Claude Opus 5.5"],
    ["gpt-6.1-terra", "GPT-6.1-Terra"],
    ["openai/gpt-6-luna", "openai/GPT-6-Luna"],
    ["gemini-3-pro", "Gemini 3 Pro"],
    ["grok-4-7", "Grok 4 7"],
    // Other families are the provider's own names, so they stay as they are.
    ["llama3.1:8b", "llama3.1:8b"],
    ["house-model-7", "house-model-7"],
    ["Inherited", "Inherited"],
  ])("%s reads as %s", (slug, name) => expect(formatModelSlugName(slug)).toBe(name));
});
