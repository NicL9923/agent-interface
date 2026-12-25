import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const iosDir = fileURLToPath(new URL("../ios/AgentInterface", import.meta.url));
const allowed = new Set(["RootView.swift", "PreferencesView.swift", "TalkViews.swift"]);

/** What a call's parentheses hold, with up to three more pairs nested inside. */
const inside = [1, 2, 3].reduce(
  (nested) => String.raw`(?:[^()]|\(${nested}\))*`,
  String.raw`[^()]*`,
);
/** A borderless button with its 44-point frame outside, in either order, whatever modifiers sit between. */
const between = String.raw`(?:\s*\.\w+\(${inside}\))*?\s*`;
const borderless = String.raw`\.buttonStyle\(\.borderless\)`;
const frame = String.raw`\.frame\([^)]*(?:minH|h)eight: 44\b[^)]*\)`;
const framedOutside = new RegExp(
  `${borderless}${between}${frame}|${frame}${between}${borderless}`,
  "g",
);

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
        return [
          ...source.matchAll(
            new RegExp(String.raw`\b(?:TextField|SecureField)\((?!hint:)${inside}\)`, "g"),
          ),
        ].flatMap((match) =>
          // The app's own prompts carry their color.
          /prompt: Text\(.*\.foreground(?:Style|Color)\(Palette\./s.test(match[0])
            ? []
            : [`ios/AgentInterface/${name}:${source.slice(0, match.index).split("\n").length}`],
        );
      });
    expect(violations).toEqual([]);
  });
});

describe("Watch button contrast guard", () => {
  it("colors the label of every teal or destructive button, where the system's color is too faint", () => {
    const source = readFileSync(join(iosDir, "../AgentInterfaceWatch/WatchHomeView.swift"), "utf8");
    // A titled button takes the system's label color. Inside a dialog that is readable, and it has no style there.
    const titled = [
      ...source.matchAll(/Button\("[^"]*"[^{}]*\{[^{}]*\}((?:\s*\.\w+\([^()]*\))+)/g),
    ];
    expect(
      titled
        .filter(
          (match) => /borderedProminent/.test(match[1]) || /role: \.destructive/.test(match[0]),
        )
        .map((match) => match[0]),
    ).toEqual([]);
  });
});

describe("iOS touch target guard", () => {
  it("puts a borderless button's 44-point frame in its label, where it takes the tap", () => {
    const violations = readdirSync(iosDir)
      .filter((name) => name.endsWith(".swift"))
      .sort()
      .flatMap((name) => {
        const source = readFileSync(join(iosDir, name), "utf8");
        return [...source.matchAll(framedOutside)].map(
          (match) =>
            `ios/AgentInterface/${name}:${source.slice(0, match.index).split("\n").length}: use Button(touch:)`,
        );
      });
    expect(violations).toEqual([]);
  });
});
