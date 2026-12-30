import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  coalesceOutput,
  OUTPUT_MAX_CHARS,
  OUTPUT_WINDOW_MS,
} from "../../src/server/terminal-output.js";

let sent: string[];
let output: ReturnType<typeof coalesceOutput>;
beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  output = coalesceOutput((text) => sent.push(text));
});
afterEach(() => vi.useRealTimers());

it("sends output after a quiet spell at once, so a keystroke's echo is never held", () => {
  output.write("l");
  expect(sent).toEqual(["l"]);
  vi.advanceTimersByTime(OUTPUT_WINDOW_MS * 2);
  output.write("s");
  expect(sent).toEqual(["l", "s"]);
});

it("gathers a burst into one message per window, in order", () => {
  output.write("line 1\r\n");
  for (let line = 2; line <= 200; line++) output.write(`line ${line}\r\n`);
  // The first read went at once; the other 199 wait for the window.
  expect(sent).toHaveLength(1);
  vi.advanceTimersByTime(OUTPUT_WINDOW_MS - 1);
  expect(sent).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(sent).toHaveLength(2);
  output.write("line 201\r\n");
  // Still within the burst: the window restarted when the last message went.
  expect(sent).toHaveLength(2);
  vi.advanceTimersByTime(OUTPUT_WINDOW_MS);
  expect(sent).toHaveLength(3);
  expect(sent.join("")).toBe(
    Array.from({ length: 201 }, (_, index) => `line ${index + 1}\r\n`).join(""),
  );
  // A window with nothing gathered ends the burst, and the next read goes at once.
  vi.advanceTimersByTime(OUTPUT_WINDOW_MS);
  output.write("$ ");
  expect(sent.at(-1)).toBe("$ ");
});

it("sends a burst as soon as it reaches the size cap, never a message past it", () => {
  output.write("start");
  output.write("x".repeat(OUTPUT_MAX_CHARS * 2 + 10));
  expect(sent.slice(1).map((text) => text.length)).toEqual([OUTPUT_MAX_CHARS, OUTPUT_MAX_CHARS]);
  vi.advanceTimersByTime(OUTPUT_WINDOW_MS);
  expect(sent.at(-1)).toBe("x".repeat(10));
  expect(sent.every((text) => text.length <= OUTPUT_MAX_CHARS)).toBe(true);
});

it("flushes what waits at once and ignores empty output", () => {
  output.write("");
  expect(sent).toEqual([]);
  output.write("a");
  output.write("b");
  output.flush();
  expect(sent).toEqual(["a", "b"]);
  // Nothing is left for a timer to send later.
  vi.advanceTimersByTime(OUTPUT_WINDOW_MS * 3);
  expect(sent).toEqual(["a", "b"]);
  output.flush();
  expect(sent).toEqual(["a", "b"]);
});
