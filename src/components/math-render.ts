import katex from "katex";

/**
 * KaTeX, loaded on demand the first time a reply holds math. It emits MathML, which browsers lay out
 * natively, so no KaTeX stylesheet or font files ship. `trust: false` keeps out \href, \url, \html*
 * and other commands that would emit active markup, and the size and macro-expansion limits keep a
 * hostile formula from stalling the page.
 */
const OPTIONS = {
  output: "mathml",
  throwOnError: true,
  trust: false,
  strict: "ignore",
  maxSize: 20,
  maxExpand: 1000,
} as const;

export type Typeset = { html: string } | { error: string };
const cache = new Map<string, Typeset>();
const CACHE_LIMIT = 500;

/** A formula as MathML markup, or why KaTeX could not read it. Results are cached by source. */
export function typesetResult(source: string, display: boolean): Typeset {
  const key = (display ? "D" : "I") + source;
  const cached = cache.get(key);
  if (cached) return cached;
  let result: Typeset;
  try {
    result = { html: katex.renderToString(source, { ...OPTIONS, displayMode: display }) };
  } catch (error) {
    result = {
      error:
        error instanceof Error
          ? error.message.replace(/^KaTeX parse error: /, "")
          : "Unknown TeX error",
    };
  }
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(key, result);
  return result;
}

/** A formula as markup, or null when it is not valid TeX, so the caller shows its source. */
export function typeset(source: string, display: boolean): string | null {
  const result = typesetResult(source, display);
  return "html" in result ? result.html : null;
}
