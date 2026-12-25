// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MessageMarkdown,
  StreamingMarkdown,
  loadMath,
  resetMarkdownModulesForTest,
} from "../src/components/MessageMarkdown";
import { MAX_NESTING, parseMarkdown } from "../src/components/markdown-parser";
import { blockHtml } from "../src/components/markdown-render";
import { quietConsoleErrors } from "./act-guard";
import { mountRoot } from "./ui-harness";

// KaTeX is a lazily loaded chunk; this stands in for a typesetter that throws on one formula, the
// way a bug in it would, so a render failure can be forced inside one message.
vi.mock("../src/components/math-render", async (original) => {
  const real = await original<typeof import("../src/components/math-render")>();
  return {
    ...real,
    typeset(source: string, display: boolean) {
      if (source === "\\boom") throw new Error("typesetter bug");
      return real.typeset(source, display);
    },
  };
});

afterEach(() => resetMarkdownModulesForTest());

const DEPTH = 10_000;
const nest = (open: string, inner: string, close = "") =>
  open.repeat(DEPTH) + inner + close.repeat(DEPTH);

describe("deeply nested replies", () => {
  // Each shape overflowed the stack at a depth of one to seven thousand before nesting was capped.
  // The element each level renders as; nested images flatten into one image's text instead.
  const shapes: [string, string, string | null][] = [
    ["blockquotes", nest(">", " a"), "blockquote"],
    ["bullet lists", nest("- ", "a"), "ul"],
    ["ordered lists", nest("1. ", "a"), "ol"],
    ["lists in quotes", nest("> - ", "a"), "ul"],
    ["images in image text", nest("![", "a", "](x)"), null],
    ["emphasis", nest("*a ", "x", " a*"), "em"],
    ["strong emphasis", nest("**a ", "x", " a**"), "strong"],
    ["strikethrough", nest("~~a ", "x", " a~~"), "del"],
  ];

  it.each(shapes)("%s parse and render to HTML without overflowing", (_, text) => {
    expect(() => parseMarkdown(text).map((block) => blockHtml(block, {}))).not.toThrow();
  });

  it.each(shapes)(
    "%s render through MessageMarkdown, capped, with the rest as literal text",
    async (_, text, tag) => {
      const { container, render } = mountRoot();
      await render(createElement(MessageMarkdown, { text }));
      // The reply rendered as Markdown, not through the per-message fallback.
      expect(container.querySelector(".markdown-fallback")).toBeNull();
      expect(container.textContent).toContain("a");
      if (!tag) return;
      const depth = container.querySelectorAll(tag).length;
      expect(depth).toBeGreaterThan(10);
      expect(depth).toBeLessThanOrEqual(MAX_NESTING);
    },
  );

  it("keeps markers past the cap as literal text", () => {
    const [quote] = parseMarkdown(">".repeat(MAX_NESTING + 3) + " deep");
    const html = blockHtml(quote, {});
    expect(html.match(/<blockquote>/g)).toHaveLength(MAX_NESTING);
    expect(html).toContain("&gt;&gt;&gt; deep");

    const [paragraph] = parseMarkdown(
      "*a ".repeat(MAX_NESTING + 5) + "x" + " a*".repeat(MAX_NESTING + 5),
    );
    const inline = blockHtml(paragraph, {});
    expect(inline.match(/<em>/g)!.length).toBeLessThanOrEqual(MAX_NESTING);
    expect(inline).toContain("*a *a");
  });

  it("nests up to the cap exactly as before", () => {
    const [quote] = parseMarkdown(">".repeat(MAX_NESTING) + " a");
    expect(blockHtml(quote, {}).match(/<blockquote>/g)).toHaveLength(MAX_NESTING);
    const [list] = parseMarkdown("- ".repeat(5) + "a");
    expect(blockHtml(list, {})).toBe(
      "<ul><li><ul><li><ul><li><ul><li><ul><li>a</li></ul></li></ul></li></ul></li></ul></li></ul>",
    );
  });
});

describe("a message that fails to render", () => {
  it("shows its own text and leaves the other messages rendered", async () => {
    await loadMath();
    const { container, render } = mountRoot();
    const errors = quietConsoleErrors();
    await render(
      createElement(
        "div",
        null,
        createElement(MessageMarkdown, { key: "a", text: "First **reply**" }),
        createElement(MessageMarkdown, { key: "b", text: "Broken $\\boom$ reply\n\nline two" }),
        createElement(StreamingMarkdown, { key: "c", text: "Live $\\boom$", live: true }),
        createElement(MessageMarkdown, { key: "d", text: "Last *reply*" }),
      ),
    );
    errors.mockRestore();
    expect(container.querySelector("strong")?.textContent).toBe("reply");
    expect(container.querySelector("em")?.textContent).toBe("reply");
    const fallbacks = [...container.querySelectorAll(".markdown-fallback")].map(
      (node) => node.textContent,
    );
    expect(fallbacks).toEqual(["Broken $\\boom$ reply\n\nline two", "Live $\\boom$"]);
  });

  it("renders Markdown again once the text changes to something that renders", async () => {
    await loadMath();
    const { container, render } = mountRoot();
    const errors = quietConsoleErrors();
    await render(createElement(StreamingMarkdown, { text: "Live $\\boom$", live: true }));
    errors.mockRestore();
    expect(container.querySelector(".markdown-fallback")?.textContent).toBe("Live $\\boom$");
    await render(createElement(StreamingMarkdown, { text: "Live **fixed**", live: true }));
    expect(container.querySelector(".markdown-fallback")).toBeNull();
    expect(container.querySelector("strong")?.textContent).toBe("fixed");
  });
});

describe("parse time stays linear", () => {
  const fill = (unit: string, bytes: number) => unit.repeat(Math.ceil(bytes / unit.length));
  const KB = 1000;
  // Before each scan was bounded, every shape took 8 s or more at these sizes (the cheapest,
  // unclosed CDATA, grows from 0.5 s at 200 KB); after, the slowest takes about 200 ms on a busy
  // machine. The budget is over 10x that, so load cannot flake it and a quadratic scan cannot pass.
  const BUDGET_MS = 2_500;
  const shapes: [string, string][] = [
    ["unclosed inline math openers", fill("$a ", 200 * KB)],
    ["paragraph lines starting with a colon", fill(":a\n", 200 * KB)],
    ["paragraph lines starting with a pipe", fill("|a\n", 200 * KB)],
    ["delimiter rows that never match their header", "a\n" + fill("-|-\n-|-|-\n", 200 * KB)],
    ["unclosed link destinations", fill("[a](b", 200 * KB)],
    ["a URL literal followed by closing parentheses", "www.a" + fill(")", 200 * KB)],
    ["a URL literal followed by entities", "www.a" + fill("&a;", 200 * KB)],
    ["unclosed HTML comments", "a " + fill("<!-- ", 800 * KB)],
    ["unclosed processing instructions", "a " + fill("<? ", 800 * KB)],
    ["unclosed declarations", "a " + fill("<!X ", 800 * KB)],
    ["unclosed CDATA sections", "a " + fill("<![CDATA[ ", 800 * KB)],
    ["repeated URL literals", fill("http://a ", 800 * KB)],
    ["unclosed open brackets followed by links", "[".repeat(50 * KB) + fill("[a](b)", 50 * KB)],
  ];
  it.each(shapes)("%s", (_, text) => {
    const started = performance.now();
    parseMarkdown(text).map((block) => blockHtml(block, {}));
    expect(performance.now() - started).toBeLessThan(BUDGET_MS);
  });

  // Outputs as they were before the scans were bounded: the fixes change speed, not results.
  const RTB = 'target="_blank" rel="noopener noreferrer"';
  it.each([
    ["$a $b c$ d", '<p><span class="markdown-math" data-math="inline">$a $b c$</span> d</p>'],
    ["a <!-- x --> b <!-- c", "<p>a  b &lt;!-- c</p>"],
    ["a <? x ?> b <? c", "<p>a  b &lt;? c</p>"],
    ["a <![CDATA[ x ]]> b <![CDATA[ c", "<p>a  b &lt;![CDATA[ c</p>"],
    ["a <!X y> b <!X c", "<p>a  b &lt;!X c</p>"],
    [
      "[a](https://b [c](https://d)",
      `<p>[a](<a href="https://b" ${RTB}>https://b</a> <a href="https://d" ${RTB}>c</a></p>`,
    ],
    ["[a](b(c) [d](https://e)", `<p>[a](b(c) <a href="https://e" ${RTB}>d</a></p>`],
    [
      "see www.a.com/x_(y)))",
      `<p>see <a href="http://www.a.com/x_(y)" ${RTB}>www.a.com/x_(y)</a>))</p>`,
    ],
    [
      "see www.a.com/&amp;&b;",
      `<p>see <a href="http://www.a.com/" ${RTB}>www.a.com/</a>&amp;&amp;b;</p>`,
    ],
    [
      "see www.a.com/a&b;c&d;",
      `<p>see <a href="http://www.a.com/a&amp;b;c" ${RTB}>www.a.com/a&amp;b;c</a>&amp;d;</p>`,
    ],
    ["a\n-|-\n-|-|-\n-|-", "<p>a\n-|-\n-|-|-\n-|-</p>"],
    ["a|b\n:a\n|-|-|", "<p>a|b\n:a\n|-|-|</p>"],
    [
      "x\n|a|b|\n|-|-|\n|c|d|",
      "<p>x</p>\n<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>c</td><td>d</td></tr></tbody></table>",
    ],
    [
      "http://a http://b x_y_",
      `<p><a href="http://a" ${RTB}>http://a</a> <a href="http://b" ${RTB}>http://b</a> x_y_</p>`,
    ],
    [
      "![img [a](https://x.test) [b](https://y.test)](https://z.test) [outer [inner](https://i.test)](https://o.test)",
      `<p><a href="https://z.test" ${RTB}>Open image: img a b</a> [outer <a href="https://i.test" ${RTB}>inner</a>](<a href="https://o.test" ${RTB}>https://o.test</a>)</p>`,
    ],
  ])("still reads %j as before", (text, expected) => {
    expect(
      parseMarkdown(text)
        .map((block) => blockHtml(block, {}))
        .join("\n"),
    ).toBe(expected);
  });
});
