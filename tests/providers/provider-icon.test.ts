import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { providerIconPaths, resolveProviderIconKey } from "../../src/shared/provider-icon";

const vectors = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../ios/AgentInterfaceTests/Vectors/ui-parity.json", import.meta.url)),
    "utf8",
  ),
) as {
  providerIcons: Array<{ provider: string | null; harness: string | null; key: string }>;
};

describe("providerIconKey", () => {
  it.each(vectors.providerIcons)(
    "$provider / $harness gets the $key mark",
    ({ provider, harness, key }) =>
      expect(resolveProviderIconKey(provider ?? undefined, harness ?? undefined)).toBe(key),
  );
  it("draws the iOS marks from the same paths, as ios/tools/sync-provider-icons.mjs writes them", () => {
    const catalog = "ios/AgentInterface/Assets.xcassets/ProviderIcons";
    for (const [key, path] of Object.entries(providerIconPaths)) {
      const svg = readFileSync(`${catalog}/provider-${key}.imageset/provider-${key}.svg`, "utf8");
      expect(
        svg,
        `Run node --import tsx ios/tools/sync-provider-icons.mjs: ${key} is out of step`,
      ).toContain(`<path d="${path}"/>`);
    }
  });
  it("lists every mark in the Swift table", () => {
    const swift = readFileSync("ios/AgentInterface/ProviderIcon.swift", "utf8");
    const keys = /case ([a-z, ]+)\n  var assetName/
      .exec(swift)![1]!
      .split(",")
      .map((key) => key.trim());
    expect(keys.sort()).toEqual(Object.keys(providerIconPaths).sort());
  });
});
