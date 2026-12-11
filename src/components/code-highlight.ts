// Loaded on demand as its own chunk, so replies without code never download a grammar.
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

for (const [name, language] of Object.entries({
  bash,
  c,
  cpp,
  css,
  diff,
  go,
  ini,
  java,
  javascript,
  json,
  kotlin,
  markdown,
  php,
  python,
  ruby,
  rust,
  shell,
  sql,
  swift,
  typescript,
  xml,
  yaml,
})) {
  hljs.registerLanguage(name, language);
}
// Fences name the shell many ways; commands read better with the Bash grammar than as a console session.
hljs.registerAliases(["sh", "zsh", "terminal"], { languageName: "bash" });
hljs.registerAliases(["toml"], { languageName: "ini" });
hljs.registerAliases(["jsonc", "json5"], { languageName: "json" });

/** Larger blocks stay plain, so one long paste cannot stall typing in the composer. */
const MAX_LENGTH = 100_000;
/**
 * highlight.js has no time limit, and some grammars backtrack on dense punctuation far faster
 * than the code grows: a 4 KB line of `[](` takes 1 s in the Markdown grammar and 100 KB of
 * `${\`` lines 12 s in the shell one. So a block highlights in pieces of at most CHUNK
 * characters, which take tens of milliseconds at worst; a line longer than MAX_LINE stays plain,
 * as editors skip tokenizing long lines (VS Code's `editor.maxTokenizationLineLength`); and once
 * BUDGET_MS have passed, the rest of the block stays plain. Ordinary 100 KB code takes about 70 ms.
 * A piece that ends inside a string or comment is highlighted again together with the next one,
 * up to JOINED characters, so a docstring that spans a cut still reads as one string.
 */
export const HIGHLIGHT_LIMITS = { CHUNK: 2_000, MAX_LINE: 1_000, BUDGET_MS: 150, JOINED: 8_000 };
const results = new Map<string, string>();

const escapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#x27;",
};
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => escapes[c]);

/**
 * A block cut into pieces to highlight one at a time, each up to CHUNK characters. Past half a
 * chunk, a piece ends before a blank or unindented line, where most code is between statements;
 * `highlight` joins the pieces a multi-line string or comment does span. A line over MAX_LINE is
 * a plain piece of its own.
 */
export function highlightPieces(code: string): { text: string; plain: boolean }[] {
  const { CHUNK, MAX_LINE } = HIGHLIGHT_LIMITS;
  const pieces: { text: string; plain: boolean }[] = [];
  let lines: string[] = [];
  let size = 0;
  const flush = () => {
    if (lines.length) pieces.push({ text: lines.join("\n"), plain: false });
    lines = [];
    size = 0;
  };
  for (const line of code.split("\n")) {
    if (line.length > MAX_LINE) {
      flush();
      pieces.push({ text: line, plain: true });
      continue;
    }
    if (size + line.length > CHUNK || (size >= CHUNK / 2 && /^(?:\S|\s*$)/.test(line))) flush();
    lines.push(line);
    size += line.length + 1;
  }
  flush();
  return pieces;
}

/**
 * The block as highlighted HTML, or null for a language not registered here. highlight.js escapes
 * the code itself, and plain pieces are escaped here, so the result is safe to set as markup.
 */
export function highlight(code: string, language: string): string | null {
  const name = language.toLowerCase();
  if (code.length > MAX_LENGTH || !hljs.getLanguage(name)) return null;
  const key = `${name}\n${code}`;
  let html = results.get(key);
  if (html === undefined) {
    const started = performance.now();
    const spent = () => performance.now() - started > HIGHLIGHT_LIMITS.BUDGET_MS;
    const run = (text: string) => hljs.highlight(text, { language: name, ignoreIllegals: true });
    const pieces = highlightPieces(code);
    const parts: string[] = [];
    for (let at = 0; at < pieces.length;) {
      let { text, plain } = pieces[at++];
      if (plain || spent()) {
        parts.push(escapeHtml(text));
        continue;
      }
      let result = run(text);
      // highlight.js reports the mode a piece ended in; only the language itself has no parent.
      // Inside any other, the next piece would start in the wrong state, so the two go together.
      while (
        (result._top as { parent?: unknown } | undefined)?.parent &&
        at < pieces.length &&
        !pieces[at].plain &&
        text.length + pieces[at].text.length < HIGHLIGHT_LIMITS.JOINED &&
        !spent()
      ) {
        text += "\n" + pieces[at++].text;
        result = run(text);
      }
      parts.push(result.value);
    }
    html = parts.join("\n");
    // Recently shown blocks stay ready, so a transcript that remounts paints them highlighted.
    if (results.size >= 200) results.delete(results.keys().next().value!);
    results.set(key, html);
  }
  return html;
}
