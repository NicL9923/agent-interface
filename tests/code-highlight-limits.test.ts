import { describe, expect, it } from "vitest";
import { HIGHLIGHT_LIMITS, highlight, highlightPieces } from "../src/components/code-highlight";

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

  // About 35 ms, a quarter of the budget, so a loaded machine still highlights all of it; 99 KB
  // takes about 70 ms.
  it("highlights the whole of a 50 KB file", () => {
    const code = snippet.repeat(Math.floor(50_000 / snippet.length));
    highlight(snippet, "typescript"); // compiles the grammar, as the first block on a page does
    const html = highlight(code, "typescript");
    expect(text(html!)).toBe(code);
    // The last function is highlighted too: the budget did not cut the file short.
    const tail = html!.slice(html!.lastIndexOf("Loads a user"));
    expect(tail).toContain('<span class="hljs-keyword">export</span>');
    expect(tail).toContain(
      '<span class="hljs-comment">/* The server sends dates as ISO strings. */</span>',
    );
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
