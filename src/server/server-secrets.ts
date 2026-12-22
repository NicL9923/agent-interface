import { CONFIG_ENV_SPECS } from "./config.js";

/** Shorter values are too likely to be ordinary words to blank out everywhere. */
const MINIMUM_LENGTH = 8;

/**
 * Every configured `secret: true` server value, in the raw form and the form it takes inside
 * JSON. Transcripts, tool output and logs replace these.
 */
export function serverSecretLiterals(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  return CONFIG_ENV_SPECS.flatMap((spec) => {
    const value = "secret" in spec ? env[spec.key]?.trim() : undefined;
    if (!value || value.length < MINIMUM_LENGTH) return [];
    const escaped = JSON.stringify(value).slice(1, -1);
    return escaped === value ? [value] : [value, escaped];
  });
}
