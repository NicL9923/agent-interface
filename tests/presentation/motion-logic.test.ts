// @vitest-environment jsdom
import { expect, it } from "vitest";
import { tapeSteps, toolGlyph } from "../../src/app/work-tape";
import { botTint, tintProps } from "../../src/app/bot-tint";
import type { Bot, ToolCall } from "../../src/shared/types";

it("draws each tool with its family's glyph and folds old steps into a count", () => {
  expect(
    [
      "web_search",
      "browser_navigate",
      "terminal",
      "read_file",
      "patch",
      "delegate_task",
      "mystery",
    ].map(toolGlyph),
  ).toEqual(["search", "computer", "terminal", "file", "pencil", "robot", "sparkle"]);
  const calls = Array.from({ length: 15 }, (_, index): ToolCall => ({
    id: `c${index}`,
    name: "terminal",
    status: "completed",
  }));
  const { shown, folded } = tapeSteps(calls);
  expect(folded).toBe(3);
  expect(shown.map((call) => call.id)).toEqual(calls.slice(3).map((call) => call.id));
  expect(tapeSteps(calls.slice(0, 2))).toEqual({ shown: calls.slice(0, 2), folded: 0 });
});

it("tints a chat with a drawn avatar's color, and never with a photo or an unexpected value", () => {
  const drawn = {
    avatar: { mode: "geometric", shape: "fox", color: "#C46F2C", eyes: "round", accessory: "none" },
  } as Bot;
  expect(botTint(drawn)).toBe("#C46F2C");
  expect(tintProps(drawn)).toEqual({
    "data-tint": "",
    style: { "--bot-tint": "#C46F2C", "--solid-fill": "#9F5000" },
  });
  expect(
    botTint({ avatar: { mode: "portrait", src: "/a.png", origin: "uploaded" } } as Bot),
  ).toBeUndefined();
  expect(
    botTint({
      avatar: {
        mode: "geometric",
        shape: "blob",
        color: "red; background: url(x)",
        eyes: "round",
        accessory: "none",
      },
    } as unknown as Bot),
  ).toBeUndefined();
  expect(tintProps(undefined)).toEqual({});
});
