import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const iosDir = fileURLToPath(new URL("../ios/AgentInterface", import.meta.url));
const allowed = new Set(["RootView.swift", "PreferencesView.swift", "TalkViews.swift"]);

describe("iOS prominent button style guard", () => {
  it("uses .accentProminent instead of raw .borderedProminent outside approved files", () => {
    const violations: string[] = [];
    for (const name of readdirSync(iosDir).sort()) {
      if (!name.endsWith(".swift") || allowed.has(name)) continue;
      const lines = readFileSync(join(iosDir, name), "utf8").split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].includes(".borderedProminent")) {
          violations.push(`ios/AgentInterface/${name}:${i + 1}: ${lines[i].trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("iOS text contrast guard", () => {
  it("draws supporting text in Palette.secondaryText, not the system's fainter .secondary or .tertiary", () => {
    const violations = readdirSync(iosDir)
      .filter((name) => name.endsWith(".swift"))
      .sort()
      .flatMap((name) =>
        readFileSync(join(iosDir, name), "utf8")
          .split("\n")
          .flatMap((line, index) =>
            /(?:foregroundStyle|AnyShapeStyle|foregroundColor)\([^)]*\.(?:secondary|tertiary)\b/.test(
              line,
            )
              ? [`ios/AgentInterface/${name}:${index + 1}: ${line.trim()}`]
              : [],
          ),
      );
    expect(violations).toEqual([]);
  });

  it("gives every text field a readable hint, not the system's faint placeholder", () => {
    const violations = readdirSync(iosDir)
      .filter((name) => name.endsWith(".swift"))
      .sort()
      .flatMap((name) => {
        const source = readFileSync(join(iosDir, name), "utf8");
        return [...source.matchAll(/\b(?:TextField|SecureField)\((?!hint:)/g)].flatMap((match) =>
          // The app's own prompts carry their color, on this line or the next.
          /prompt: Text\(.*\.foreground(?:Style|Color)\(Palette\./.test(
            source.slice(match.index).split("\n", 2).join("\n"),
          )
            ? []
            : [`ios/AgentInterface/${name}:${source.slice(0, match.index).split("\n").length}`],
        );
      });
    expect(violations).toEqual([]);
  });
});

describe("iOS touch target guard", () => {
  it("puts a borderless button's 44-point frame in its label, where it takes the tap", () => {
    const violations = readdirSync(iosDir)
      .filter((name) => name.endsWith(".swift"))
      .sort()
      .flatMap((name) => {
        const source = readFileSync(join(iosDir, name), "utf8");
        return [
          ...source.matchAll(/\.buttonStyle\(\.borderless\)\s*\.frame\([^)]*minHeight: 44/g),
        ].map(
          (match) =>
            `ios/AgentInterface/${name}:${source.slice(0, match.index).split("\n").length}: use Button(touch:)`,
        );
      });
    expect(violations).toEqual([]);
  });
});
