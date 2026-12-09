import type { z } from "zod";
import { toJSONSchema } from "zod";

function findRe2IncompatibleConstruct(pattern: string): string | undefined {
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === "u") return "JS-only Unicode escape (\\u)";
      if (next === "x") return "JS-only hex escape (\\x)";
      if (!inCharClass && next !== undefined && next >= "1" && next <= "9") {
        return `backreference (\\${next})`;
      }
      i += 1;
      continue;
    }
    if (!inCharClass && ch === "[") {
      inCharClass = true;
      if (pattern[i + 1] === "^") i += 1;
      if (pattern[i + 1] === "]") i += 1;
      continue;
    }
    if (inCharClass && ch === "]") {
      inCharClass = false;
      continue;
    }
    if (!inCharClass && ch === "(" && pattern[i + 1] === "?") {
      if (pattern.startsWith("(?<=", i)) return "lookbehind assertion ((?<=)";
      if (pattern.startsWith("(?<!", i)) return "negative lookbehind assertion ((?<!)";
      if (pattern.startsWith("(?=", i)) return "lookahead assertion ((?=)";
      if (pattern.startsWith("(?!", i)) return "negative lookahead assertion ((?!)";
    }
  }
  return undefined;
}

function checkPattern(pattern: string, path: string, toolName?: string): void {
  const issue = findRe2IncompatibleConstruct(pattern);
  if (!issue) return;
  const label = toolName ? `MCP tool "${toolName}"` : "MCP tool schema";
  throw new Error(
    `${label} has an RE2-incompatible regex at ${path}: ${issue} in pattern ${JSON.stringify(pattern)}. Validate this constraint in Zod .refine() instead of advertising a JS-only regex in JSON Schema.`,
  );
}

/**
 * Recursively asserts that every regex pattern in a JSON Schema is compatible with RE2 / Go JSON
 * Schema 2020-12 validators (rejecting JS-only `\u`, `\x`, lookarounds, and backreferences).
 */
export function assertRe2SafeJsonSchema(schema: unknown, toolName?: string): void {
  const seen = new WeakSet<object>();

  const walk = (node: unknown, path: string): void => {
    if (typeof node !== "object" || node === null) return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${path}[${i}]`);
      }
      return;
    }

    const record = node as Record<string, unknown>;
    if (typeof record.pattern === "string") {
      checkPattern(record.pattern, `${path}.pattern`, toolName);
    }
    if (
      typeof record.patternProperties === "object" &&
      record.patternProperties !== null &&
      !Array.isArray(record.patternProperties)
    ) {
      for (const patternKey of Object.keys(record.patternProperties as Record<string, unknown>)) {
        checkPattern(
          patternKey,
          `${path}.patternProperties[${JSON.stringify(patternKey)}]`,
          toolName,
        );
      }
    }
    for (const [key, value] of Object.entries(record)) {
      walk(value, `${path}.${key}`);
    }
  };

  walk(schema, "$");
}

/**
 * Converts a Zod object schema into an MCP-ready JSON Schema object with top-level `$schema`
 * removed and all regex patterns verified for RE2 / Go JSON Schema 2020-12 compatibility.
 */
export function mcpInputSchema(schema: z.ZodObject, toolName?: string): Record<string, unknown> {
  const { $schema: _meta, ...jsonSchema } = toJSONSchema(schema) as Record<string, unknown>;
  assertRe2SafeJsonSchema(jsonSchema, toolName);
  return jsonSchema;
}
