// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { enterSends, sendsOnKey } from "../src/app/enter-key";
import { firstMessageBelow } from "../src/app/use-conversation";
import { stubMatchMedia } from "./ui-harness";

describe("whether Enter sends", () => {
  it.each([
    ["a phone or tablet with only a finger", ["(any-pointer: coarse)"], false],
    ["a touch-screen laptop", ["(any-pointer: coarse)", "(any-pointer: fine)"], true],
    ["a computer with a mouse", ["(any-pointer: fine)"], true],
    ["a computer driven by its keyboard alone", [], true],
  ])("%s", (_, matching, expected) => {
    stubMatchMedia((query) => matching.includes(query));
    expect(enterSends()).toBe(expected);
  });

  it("sends where the browser cannot answer a media query, as on a computer", () => {
    vi.stubGlobal("matchMedia", undefined);
    expect(enterSends()).toBe(true);
  });
});

describe("whether a key sends", () => {
  const enter = {
    key: "Enter",
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    keyCode: 13,
  };
  // The composers return early for an input method's keys too; this keeps the rule safe for a caller that does not.
  it.each([
    ["Safari's word-confirming Enter", { keyCode: 229 }],
    ["an Enter while composing", { isComposing: true }],
  ])("never sends on %s, not even with Ctrl or Cmd", (_, ime) => {
    expect([
      sendsOnKey({ ...enter, ...ime }, true),
      sendsOnKey({ ...enter, ...ime, ctrlKey: true }, false),
      sendsOnKey({ ...enter, ...ime, metaKey: true }, false),
    ]).toEqual([false, false, false]);
  });
});

describe("transcript reading position", () => {
  it("keeps collapsed bot messages out of the ordered reading-position search", () => {
    const container = document.createElement("div");
    container.innerHTML =
      '<article data-message-id="before"></article><details><summary>Bot messages</summary><article data-message-id="one"></article><article data-message-id="two"></article></details><article data-message-id="after"></article>';
    const bottom: Record<string, number> = { before: 400, one: 0, two: 0, after: 600 };
    for (const row of container.querySelectorAll<HTMLElement>("article")) {
      row.getBoundingClientRect = () => ({ bottom: bottom[row.dataset.messageId!] }) as DOMRect;
    }
    expect(firstMessageBelow(container, 250)?.dataset.messageId).toBe("before");
    container.querySelector("details")!.open = true;
    bottom.one = 450;
    bottom.two = 500;
    expect(firstMessageBelow(container, 410)?.dataset.messageId).toBe("one");
    container.querySelector("details")!.open = false;
    bottom.one = 0;
    bottom.two = 0;
    expect(firstMessageBelow(container, 250)?.dataset.messageId).toBe("before");
    expect(firstMessageBelow(container, 700)).toBeUndefined();
  });
});
