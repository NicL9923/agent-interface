/** Explicit opt-in format. Ordinary HTML code examples remain code. */
export interface InlineDocument {
  version: 1;
  title: string;
  html: string;
}
export const MAX_INLINE_UI = 100_000;
export const MAX_INLINE_UI_DRAFT = 4_000;

/**
 * Strips non-printable control characters (keeping tabs and newlines), trims, and caps an opt-in
 * `wildbots-draft` message from a sandboxed inline UI. Never auto-sent; only prefills the composer.
 */
export function sanitizeInlineDraft(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // oxlint-disable-next-line no-control-regex -- Intentionally strips ASCII control characters from untrusted inline UI draft text.
  const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_INLINE_UI_DRAFT ? cleaned.slice(0, MAX_INLINE_UI_DRAFT) : cleaned;
}
export function parseInlineDocument(code: string): InlineDocument | null {
  if (code.length > MAX_INLINE_UI) return null;
  try {
    const value: unknown = JSON.parse(code);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).some((key) => !["version", "title", "html"].includes(key)) ||
      record.version !== 1 ||
      typeof record.title !== "string" ||
      !record.title.trim() ||
      record.title.length > 200 ||
      typeof record.html !== "string" ||
      !record.html.trim()
    )
      return null;
    return { version: 1, title: record.title.trim(), html: record.html };
  } catch {
    return null;
  }
}

/**
 * Extracts closed CommonMark fenced code blocks for an exact info-string language:
 * backtick or tilde fence of length >= 3, closing fence of the same character and
 * length >= opening length. Nested fences inside another fenced block are ignored.
 * Set `allowIndent: false` when indented fences (e.g. inside list items) must remain code.
 */
export function fencedCodeBlocks(
  text: string,
  language: string,
  { allowIndent = true }: { allowIndent?: boolean } = {},
): string[] {
  if (!text.includes(language)) return [];
  const blocks: string[] = [];
  const lines = text.split(/\r?\n/);
  let open: {
    char: string;
    length: number;
    indent: number;
    match: boolean;
    lines: string[];
  } | null = null;
  for (const line of lines) {
    if (!open) {
      const opener = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
      const leading = opener?.[1];
      const fence = opener?.[2];
      const info = opener?.[3];
      const char = fence?.[0];
      if (leading === undefined || !fence || info === undefined || !char) continue;
      // CommonMark 4.5: backtick fence info strings cannot contain backticks.
      if (char === "`" && info.includes("`")) continue;
      const indent = leading.length;
      open = {
        char,
        length: fence.length,
        indent,
        match: info.trim() === language && (allowIndent || indent === 0),
        lines: [],
      };
      continue;
    }
    const closer = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(line);
    const closerFence = closer?.[2];
    if (closerFence && closerFence[0] === open.char && closerFence.length >= open.length) {
      if (open.match) blocks.push(open.lines.join("\n"));
      open = null;
      continue;
    }
    if (open.match) {
      let stripped = line;
      if (open.indent > 0) {
        let remove = 0;
        while (remove < open.indent && stripped[remove] === " ") remove += 1;
        stripped = stripped.slice(remove);
      }
      open.lines.push(stripped);
    }
  }
  return blocks;
}

/** Extracts valid `wildbots-html` inline view documents from an assistant message's Markdown. */
export function inlineViewsFromText(text: string): InlineDocument[] {
  const views: InlineDocument[] = [];
  for (const block of fencedCodeBlocks(text, "wildbots-html")) {
    const parsed = parseInlineDocument(block.trim());
    if (parsed) views.push(parsed);
  }
  return views;
}

export { default as inlineUiInstructions } from "./inline-ui-instructions.json" with { type: "json" };
export { default as progressLineInstructions } from "./progress-line-instructions.json" with { type: "json" };

/** No network or application authority. The iframe also omits allow-same-origin. */
export const inlineUiPolicy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; frame-src 'none'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
