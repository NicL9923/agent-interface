import { afterEach, describe, expect, it, vi } from "vitest";
import { HIGHLIGHT_LIMITS, highlight, highlightPieces } from "../../src/components/code-highlight";

const fill = (unit: string, length: number) =>
  unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
const lines = (unit: string, width: number, total: number) =>
  Array.from({ length: Math.floor(total / (width + 1)) }, () => fill(unit, width)).join("\n");
const timed = (code: string, language: string) => {
  const started = performance.now();
  const html = highlight(code, language);
  return { html, ms: performance.now() - started };
};
// What a reader sees: the HTML's text with its entities read back.
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");

// The escaping highlight() gives plain pieces.
const escaped = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");

describe("highlighting hostile code", () => {
  // Each took from 1 s to past a minute before blocks were highlighted in bounded pieces; after,
  // each stops near the 150 ms budget. The bound leaves room for a loaded machine.
  const BOUND_MS = 1_000;
  it.each([
    ["markdown", "one 100 KB line of [](", fill("[](", 99_000)],
    ["markdown", "100 KB of [](-lines", lines("[](", 1_000, 99_000)],
    ["java", "one 32 KB word", fill("_a_", 32_000)],
    ["ini", "one 32 KB word", fill("_a_", 32_000)],
    ["typescript", "one 32 KB word", fill("_a_", 32_000)],
    ["shell", "100 KB of ${` lines", lines("${`", 20, 99_000)],
    ["rust", '100 KB of r#" lines', lines('r#"', 500, 99_000)],
    ["cpp", "100 KB of _a lines", lines("_a", 500, 99_000)],
    ["ruby", "100 KB of a: [ lines", lines("a: [", 500, 99_000)],
  ])("%s: %s returns promptly and keeps every character", (language, _, code) => {
    const { html, ms } = timed(code, language);
    expect(ms).toBeLessThan(BOUND_MS);
    expect(text(html!)).toBe(code);
  });
});

describe("highlighting ordinary code", () => {
  const snippet = `// Loads a user and their settings.
export async function loadUser(id: string, options: { fresh?: boolean } = {}) {
  const response = await fetch(\`/api/users/\${encodeURIComponent(id)}\`, {
    headers: { accept: "application/json" },
    cache: options.fresh ? "no-store" : "default",
  });
  if (!response.ok) throw new Error(\`Could not load user \${id}: \${response.status}\`);
  /* The server sends dates as ISO strings. */
  const body = (await response.json()) as { name: string; joined: string; tags: string[] };
  return { ...body, joined: new Date(body.joined), tags: body.tags.filter(Boolean) };
}

`;

  afterEach(() => vi.restoreAllMocks());

  // About 35 ms on this machine, a quarter of the budget; 99 KB takes about 55 ms. The clock is
  // held still here, so a loaded machine cannot spend the budget and leave the tail plain.
  it("highlights the whole of a 50 KB file", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const code = snippet.repeat(Math.floor(50_000 / snippet.length));
    const html = highlight(code, "typescript");
    expect(text(html!)).toBe(code);
    // The last function is highlighted too: no cut left a piece plain or in the wrong state.
    const tail = html!.slice(html!.lastIndexOf("Loads a user"));
    expect(tail).toContain('<span class="hljs-keyword">export</span>');
    expect(tail).toContain(
      '<span class="hljs-comment">/* The server sends dates as ISO strings. */</span>',
    );
  });

  it("leaves the rest of a block plain once the time budget is spent", () => {
    // Each look at the clock finds 100 ms gone, so the budget runs out after the first piece.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 100) - 100);
    const code = "const spent = 1;\n" + snippet.repeat(Math.floor(10_000 / snippet.length));
    const html = highlight(code, "typescript")!;
    expect(text(html)).toBe(code);
    const [first, ...rest] = highlightPieces(code);
    expect(rest.length).toBeGreaterThan(1);
    expect(html.startsWith('<span class="hljs-keyword">const</span> spent')).toBe(true);
    expect(first!.plain).toBe(false);
    // Every piece after the first is plain escaped text: no keyword in them got a span.
    expect(html.endsWith("\n" + escaped(rest.map((piece) => piece.text).join("\n")))).toBe(true);
  });

  it("stops joining a piece that ends inside a string once the time budget is spent", () => {
    // The first piece ends inside a docstring, so it would take the next piece with it, but the
    // clock runs out first: the next piece stays plain rather than being highlighted again.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 100) - 100);
    const lead = "x = 1\n".repeat((HIGHLIGHT_LIMITS.CHUNK / 2 - 4) / 6);
    const code = lead + 'def f():\n    """Summary.\n\n    Longer text.\n    """\n    return "ok"';
    const html = highlight(code, "python")!;
    expect(text(html)).toBe(code);
    const [, ...rest] = highlightPieces(code);
    expect(html.endsWith("\n" + escaped(rest.map((piece) => piece.text).join("\n")))).toBe(true);
  });

  // The first cut is due at the blank or unindented line inside the string or comment. Its
  // closing quotes then opened a string that swallowed the code after it.
  it.each([
    [
      "a Python docstring with a blank line",
      "python",
      'def f():\n    """Summary.\n\n    Longer text.\n    """\n    return "ok"\ndef g(): return 1',
      "\n    Longer text.",
      '<span class="hljs-keyword">return</span> <span class="hljs-string">&quot;ok&quot;</span>\n<span class="hljs-keyword">def</span>',
    ],
    [
      "an unindented SQL string in Python",
      "python",
      'query = """\nSELECT *\nFROM t\n"""\ncount = 1',
      "SELECT *",
      '&quot;&quot;&quot;</span>\ncount = <span class="hljs-number">1</span>',
    ],
    [
      "a block comment with a blank line",
      "typescript",
      "/* One.\n\nTwo.\n*/\nconst a = 1;",
      "\nTwo.",
      '*/</span>\n<span class="hljs-keyword">const</span> a = <span class="hljs-number">1</span>;',
    ],
    [
      "a template literal with a blank line",
      "typescript",
      "const s = `one\n\ntwo\n`;\nconst a = 1;",
      "\ntwo",
      '`</span>;\n<span class="hljs-keyword">const</span> a = <span class="hljs-number">1</span>;',
    ],
    [
      "a fenced code block in Markdown",
      "markdown",
      "```js\nconst a = 1;\n\nconst b = 2;\n```\n# Title",
      "const a = 1;",
      '```</span>\n<span class="hljs-section"># Title</span>',
    ],
  ])("keeps %s in one piece when a cut falls inside it", (_, language, tail, inside, expected) => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    // Just under half a chunk of top-level lines, so the tail's first line still joins them.
    const lead = "x = 1\n".repeat((HIGHLIGHT_LIMITS.CHUNK / 2 - 4) / 6);
    const code = lead + tail;
    expect(highlightPieces(code)[1]!.text.startsWith(inside)).toBe(true);
    const html = highlight(code, language)!;
    expect(text(html)).toBe(code);
    expect(html).toContain(expected);
  });

  it("stops joining at the size limit, so one endless string cannot become one huge piece", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const code = '"""\n' + "plain words in a long string\n".repeat(1_000);
    const original = HIGHLIGHT_LIMITS.JOINED;
    try {
      HIGHLIGHT_LIMITS.JOINED = 3_000;
      const html = highlight(code, "python")!;
      expect(text(html)).toBe(code);
      // The string takes the next piece with it once, then the limit ends the joining: one span,
      // longer than a single piece and no longer than the limit, and plain words after it.
      const spans = [...html.matchAll(/<span class="hljs-string">([^<]*)<\/span>/g)];
      expect(spans).toHaveLength(1);
      expect(spans[0]![1]!.length).toBeGreaterThan(HIGHLIGHT_LIMITS.CHUNK);
      expect(spans[0]![1]!.length).toBeLessThanOrEqual(3_000);
    } finally {
      HIGHLIGHT_LIMITS.JOINED = original;
    }
  });

  it("highlights a small block in one piece, as before", () => {
    expect(highlightPieces(snippet)).toEqual([{ text: snippet, plain: false }]);
    expect(highlight("const a = 1;", "javascript")).toBe(
      '<span class="hljs-keyword">const</span> a = <span class="hljs-number">1</span>;',
    );
  });

  it("cuts a long block between top-level lines, and leaves an overlong line plain", () => {
    const long = "x".repeat(HIGHLIGHT_LIMITS.MAX_LINE + 1);
    const code = fill(snippet, 5_000) + "\n" + long + "\nconst b = 2;";
    const pieces = highlightPieces(code);
    expect(pieces.map((piece) => piece.text).join("\n")).toBe(code);
    for (const piece of pieces)
      expect(piece.text.length).toBeLessThanOrEqual(HIGHLIGHT_LIMITS.CHUNK);
    // Every cut falls before a blank or unindented line, never inside the function body.
    for (const piece of pieces.slice(1, -2)) expect(piece.text).toMatch(/^(?:\S|$)/);
    expect(pieces.at(-2)).toEqual({ text: long, plain: true });
    expect(pieces.at(-1)).toEqual({ text: "const b = 2;", plain: false });
    expect(highlight(code, "typescript")).toContain(
      `\n${long}\n<span class="hljs-keyword">const</span>`,
    );
  });

  it("escapes a plain piece as highlight.js escapes code", () => {
    const long = `<img src=x onerror="alert('1')">&` + "y".repeat(HIGHLIGHT_LIMITS.MAX_LINE);
    expect(highlight(long, "javascript")).toBe(
      "&lt;img src=x onerror=&quot;alert(&#x27;1&#x27;)&quot;&gt;&amp;" +
        "y".repeat(HIGHLIGHT_LIMITS.MAX_LINE),
    );
  });
});
