import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { formatModelSlugName } from "../src/shared/model-name.js";

const vectors = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../ios/AgentInterfaceTests/Vectors/ui-parity.json", import.meta.url)),
    "utf8",
  ),
) as { modelNames: Array<{ slug: string; formatted: string }> };

describe("formatModelSlugName", () => {
  it.each(vectors.modelNames)("$slug reads as $formatted", ({ slug, formatted }) =>
    expect(formatModelSlugName(slug)).toBe(formatted),
  );
});
