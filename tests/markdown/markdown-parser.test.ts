import { describe, expect, it } from "vitest";
import { parseMarkdown, splitTableRow } from "../../src/components/markdown-parser";
import type { Block, Inline } from "../../src/components/markdown-parser";
import { blockHtml, safeUrl } from "../../src/components/markdown-render";
import { streamingBlocks } from "../../src/components/MessageMarkdown";

const html = (text: string, breaks = false) =>
  parseMarkdown(text)
    .map((block) => blockHtml(block, { breaks }))
    .join("\n");
const inlines = (text: string): Inline[] => {
  const [block] = parseMarkdown(text);
  if (block?.type !== "paragraph") throw new Error(`Expected a paragraph, got ${block?.type}`);
  return block.children;
};

describe("static island HTML never carries markup from the reply", () => {
  it.each([
    ["a raw script block", '<script>alert("x")</script>', "alert"],
    ["an inline image with a handler", 'Hi <img src=x onerror="alert(1)"> there', "onerror"],
    ["an HTML comment", "<!-- <b>hidden</b> -->", "hidden"],
    ["an iframe", "<iframe src='https://evil.test'></iframe>", "iframe"],
  ])("drops %s", (_case, text, gone) => {
    expect(html(text)).not.toContain(gone);
  });

  it("escapes text, code and link attributes", () => {
    const out = html(
      'Use `<b onclick="x">` and 5 < 6 & "quotes" [t](https://x.test/"onmouseover="a "ti\\"tle")',
    );
    expect(out).toContain("<code>&lt;b onclick=&quot;x&quot;&gt;</code>");
    expect(out).toContain("5 &lt; 6 &amp; &quot;quotes&quot;");
    // The quote in the destination is percent-encoded and the one in the title escaped, so neither ends the attribute.
    expect(out).toContain('href="https://x.test/%22onmouseover=%22a"');
    expect(out).toContain('title="ti&quot;tle"');
  });

  it.each([
    ["javascript:alert(1)", ""],
    ["JaVaScRiPt:alert(1)", ""],
    ["data:text/html,x", ""],
    ["vbscript:x", ""],
    ["https://x.test", "https://x.test"],
    ["mailto:a@b.test", "mailto:a@b.test"],
    ["/api/files/a:b", "/api/files/a:b"],
    ["./notes:1.md", "./notes:1.md"],
  ])("keeps %s as %j", (url, kept) => {
    expect(safeUrl(url)).toBe(kept);
  });

  it("decodes an entity-hidden scheme before deciding a link is unsafe", () => {
    const out = html("[x](javascript&#58;alert(1)) [y](&#x6A;avascript:alert(1))");
    expect(out).not.toContain("<a");
    expect(out).toBe("<p><span>x</span> <span>y</span></p>");
  });

  it.each(["&constructor;", "&toString;", "&valueOf;"])(
    "leaves Object.prototype property name %s as literal text",
    (entity) => {
      expect(inlines(entity)).toEqual([{ type: "text", value: entity }]);
      expect(html(entity)).toBe(`<p>${entity.replace("&", "&amp;")}</p>`);
      expect(html(`a ${entity} b`)).toBe(`<p>a ${entity.replace("&", "&amp;")} b</p>`);
    },
  );

  it("leaves &__proto__; as literal text without matching a prototype property", () => {
    expect(html('[x](https://x.test "&__proto__;")')).toContain('title="&amp;__proto__;"');
    expect(html("&__proto__;")).toBe("<p>&amp;<strong>proto</strong>;</p>");
  });
});

describe("GFM", () => {
  it("reads a table's alignment, escaped pipes, and pads or cuts rows to the header", () => {
    const table = parseMarkdown(
      "| Left | Mid | Right |\n| :--- | :-: | --: |\n| a \\| b | `c` |\n| 1 | 2 | 3 | 4 |",
    )[0] as Extract<Block, { type: "table" }>;
    expect(table.align).toEqual(["left", "center", "right"]);
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]![0]).toEqual([{ type: "text", value: "a | b" }]);
    expect(table.rows[0]![2]).toEqual([]);
    expect(table.rows[1]).toHaveLength(3);
  });

  it("takes a header row without pipes when the delimiter row has them, but not a setext underline", () => {
    expect(parseMarkdown("Name\n| --- |\n| Ada |")[0]!.type).toBe("table");
    expect(parseMarkdown("Name\n---")[0]).toMatchObject({ type: "heading", level: 2 });
    // A header whose cell count differs from the delimiter row is a paragraph.
    expect(parseMarkdown("| a | b |\n| --- |")[0]!.type).toBe("paragraph");
  });

  it("keeps a paragraph above the header row", () => {
    expect(parseMarkdown("Intro line\n| a | b |\n| - | - |").map((block) => block.type)).toEqual([
      "paragraph",
      "table",
    ]);
  });

  it("splits a row on unescaped pipes only", () => {
    expect(splitTableRow("| a \\| b | c\\\\| d |")).toEqual(["a | b", "c\\\\", "d"]);
  });

  it("marks task items and leaves a bare [ ] alone", () => {
    const list = parseMarkdown("- [ ] Feed\n- [x] Water\n- [ ]\n- [X] Gate")[0] as Extract<
      Block,
      { type: "list" }
    >;
    expect(list.items.map((item) => item.checked)).toEqual([false, true, null, true]);
    expect(html("- [x] Water")).toBe(
      '<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" disabled checked> Water</li></ul>',
    );
  });

  it("strikes through with one or two tildes but not three", () => {
    expect(html("~a~ ~~b~~ ~~~c~~~")).toBe("<p><del>a</del> <del>b</del> ~~~c~~~</p>");
  });

  it("links URL literals whole, so underscores and stars in them never become emphasis", () => {
    // Underscores inside the URLs stay in the links. GFM trims a trailing `_`, which then closes the emphasis.
    expect(html("_see https://en.test/wiki/Foo_(bar) and www.x.test/a_b_c_")).toBe(
      '<p><em>see <a href="https://en.test/wiki/Foo_(bar)" target="_blank" rel="noopener noreferrer">https://en.test/wiki/Foo_(bar)</a> and <a href="http://www.x.test/a_b_c" target="_blank" rel="noopener noreferrer">www.x.test/a_b_c</a></em></p>',
    );
    expect(html("https://x.test/a_b_c and _em_")).toBe(
      '<p><a href="https://x.test/a_b_c" target="_blank" rel="noopener noreferrer">https://x.test/a_b_c</a> and <em>em</em></p>',
    );
    // Trailing punctuation and an unbalanced paren stay outside the link.
    expect(html("(https://x.test/a).")).toContain('href="https://x.test/a"');
    // A URL inside link text is not a second link.
    expect(html("[https://a.test](https://b.test)").match(/<a /g)).toHaveLength(1);
    // Mid-word is not a boundary.
    expect(html("xhttps://a.test")).not.toContain("<a");
  });

  it("links bare email addresses as mailto", () => {
    expect(html("Write ada@ranch.test.")).toContain(
      '<a href="mailto:ada@ranch.test" target="_blank" rel="noopener noreferrer">ada@ranch.test</a>.',
    );
  });

  it("numbers footnotes by first use and lists only used ones at the end", () => {
    const blocks = parseMarkdown(
      "Gate[^g] and barn[^b] and gate again[^g].\n\n[^b]: Barn note\n[^g]: Gate note\n[^unused]: Never",
    );
    expect(blocks.map((block) => block.type)).toEqual(["paragraph", "footnotes"]);
    expect(html("Gate[^g].\n\n[^g]: Gate note")).toBe(
      '<p>Gate<sup class="markdown-footnote-ref">1</sup>.</p>\n<section class="markdown-footnotes"><ol><li><p>Gate note</p></li></ol></section>',
    );
    const footnotes = blocks[1] as Extract<Block, { type: "footnotes" }>;
    expect(footnotes.items.map((item) => blockHtml(item[0]!, {}))).toEqual([
      "<p>Gate note</p>",
      "<p>Barn note</p>",
    ]);
    // Without a definition, the reference is text.
    expect(html("Then [^b] again.")).toBe("<p>Then [^b] again.</p>");
  });

  it("resolves reference links in any letter case, and keeps undefined ones as text", () => {
    expect(html("See [the Docs][d] and [missing][x].\n\n[D]: https://docs.test 'Docs'")).toBe(
      '<p>See <a href="https://docs.test" title="Docs" target="_blank" rel="noopener noreferrer">the Docs</a> and [missing][x].</p>',
    );
  });
});

describe("math", () => {
  const math = (text: string) =>
    inlines(text).flatMap((node) => (node.type === "math" ? [[node.value, node.display]] : []));

  it.each([
    ["$5 to $10", []],
    ["between $5-$10", []],
    ["$20,000 and $30,000", []],
    ["costs $ 5$", []],
    ["escaped \\$x\\$", []],
    ["a $x^2 + y$ b", [["x^2 + y", false]]],
    ["$\\$5$ in TeX", [["\\$5", false]]],
    ["$$\\frac{a}{b}$$ inline", [["\\frac{a}{b}", true]]],
    ["no closer $x\nnext$", []],
  ])("reads %j", (text, expected) => {
    expect(math(text)).toEqual(expected);
  });

  it("never reads math inside code", () => {
    expect(math("`$x$` stays code")).toEqual([]);
  });

  it("reads `$$` blocks alone or on one line, and an unclosed one as still open", () => {
    expect(parseMarkdown("$$\na\n\nb\n$$\n\nAfter")).toEqual([
      { type: "math", value: "a\n\nb", closed: true },
      { type: "paragraph", children: [{ type: "text", value: "After" }] },
    ]);
    expect(parseMarkdown("$$ E = mc^2 $$")).toEqual([
      { type: "math", value: " E = mc^2 ", closed: true },
    ]);
    expect(parseMarkdown("$$\nx = 1")).toEqual([{ type: "math", value: "x = 1", closed: false }]);
    // Text after the closing `$$` on the opening line makes it a paragraph of inline math.
    expect(parseMarkdown("$$x$$ is the area")[0]!.type).toBe("paragraph");
  });

  it("leaves `$` literal when math is off", () => {
    expect(parseMarkdown("$x$", { math: false })).toEqual([
      { type: "paragraph", children: [{ type: "text", value: "$x$" }] },
    ]);
  });

  it("splits a streamed reply around a `$$` block without splitting inside it", () => {
    expect(streamingBlocks("Intro.\n\n$$\na\n\nb\n$$\n\nAfter.")).toEqual([
      "Intro.",
      "$$\na\n\nb\n$$",
      "After.",
    ]);
    expect(streamingBlocks("Intro.\n\n$$ x $$\n\nAfter.")).toEqual(["Intro.", "$$ x $$", "After."]);
    expect(streamingBlocks("Intro.\n\n$$\na\n\nb")).toEqual(["Intro.", "$$\na\n\nb"]);
    // Inside a code fence, `$$` is code.
    expect(streamingBlocks("```\n$$\n```\n\nAfter.")).toEqual(["```\n$$\n```", "After."]);
    // A `$$` opened behind a quote marker is beyond the splitter.
    expect(streamingBlocks("> $$\n> a\n\nb")).toBeNull();
  });
});

describe("CommonMark details the splitter relies on", () => {
  it("makes a list loose only for blank lines between its items or their blocks", () => {
    const tight = (text: string) => (parseMarkdown(text)[0] as { tight: boolean }).tight;
    expect(tight("- a\n- b\n\nAfter")).toBe(true);
    expect(tight("- a\n\n- b")).toBe(false);
    expect(tight("- a\n\n  more\n- b")).toBe(false);
    expect(tight("- a\n  - b\n\n- c")).toBe(false);
    expect(tight("- ```\n  x\n\n  ```\n- b")).toBe(true);
  });

  it("only lets an ordered list starting at 1 interrupt a paragraph", () => {
    expect(parseMarkdown("Text\n2. two").map((block) => block.type)).toEqual(["paragraph"]);
    expect(parseMarkdown("Text\n1. one").map((block) => block.type)).toEqual(["paragraph", "list"]);
  });

  it("parses a long run of unmatched delimiters quickly", () => {
    const started = performance.now();
    parseMarkdown("*a ".repeat(4000) + "b_ ".repeat(4000) + "[".repeat(4000));
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("renders hard and soft breaks, and soft ones as breaks when asked", () => {
    expect(html("a  \nb\nc")).toBe("<p>a<br>\nb\nc</p>");
    expect(html("a\nb", true)).toBe("<p>a<br>\nb</p>");
  });
});
