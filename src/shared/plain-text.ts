/**
 * Plain words from Markdown without external parser dependencies, so code, identifiers like
 * `__init__`, link titles and literal punctuation come out as people wrote them.
 */

/**
 * Text parsed. Previews show 160 characters and event bodies hold 500, and cutting at the last
 * blank line within this window ensures a link or table cut halfway never shows raw Markdown.
 */
const READ_CHARS = 1000;

interface ProseBlock {
  kind: "prose";
  lines: string[];
}
interface CodeBlock {
  kind: "code";
  lines: string[];
}
interface TableBlock {
  kind: "table";
  rows: string[][];
}
type Block = ProseBlock | CodeBlock | TableBlock;

const WORD_CHAR = /[\p{L}\p{N}]/u;
const PUNCT_CHAR = /[\p{P}\p{S}]/u;
const ASCII_PUNCT = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const HTML_TAG = /^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/;
const THEMATIC_BREAK = /^[ \t]{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const LINK_DEF = /^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*\S+/;
const TABLE_SEP =
  /^\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*:?-{1,}:?[ \t]*\|?$|^[ \t]*\|[ \t]*:?-{1,}:?[ \t]*\|[ \t]*$/;

/** Markdown sliced to READ_CHARS at a paragraph boundary when possible. */
function sliceMarkdown(markdown: string, cut = false): string {
  const text = markdown.slice(0, READ_CHARS * 2).replace(/\r\n?/g, "\n");
  if (!cut && text.length <= READ_CHARS) return text;
  const head = text.slice(0, READ_CHARS);
  let blank = -1;
  for (const match of head.matchAll(/\n[ \t]*\n/g)) blank = match.index;
  return blank > 0 ? head.slice(0, blank) : head;
}

/** Strips leading blockquote (`>`) and list markers (`- `, `* `, `+ `, `1. `) in O(line.length). */
function stripContainers(raw: string): {
  text: string;
  listStart: boolean;
  prefixLen: number;
  hadQuote: boolean;
} {
  let i = 0;
  let listStart = false;
  let hadQuote = false;
  while (i < raw.length) {
    let spaces = 0;
    while (i + spaces < raw.length && raw[i + spaces] === " " && spaces < 4) spaces++;
    if (spaces === 4) break;
    const pos = i + spaces;
    if (pos >= raw.length) break;
    const ch = raw[pos];
    if (ch === ">") {
      hadQuote = true;
      i = pos + 1;
      if (raw[i] === " ") i++;
      continue;
    }
    if (
      (ch === "-" || ch === "*" || ch === "+") &&
      (raw[pos + 1] === " " || raw[pos + 1] === "\t")
    ) {
      // Do not consume a thematic break like "- - -" as a list marker.
      if (THEMATIC_BREAK.test(raw.slice(i))) break;
      listStart = true;
      i = pos + 2;
      continue;
    }
    if (ch !== undefined && ch >= "0" && ch <= "9") {
      let digits = pos;
      while (digits < raw.length && digits - pos < 9) {
        const digit = raw[digits];
        if (digit === undefined || digit < "0" || digit > "9") break;
        digits++;
      }
      if (
        digits > pos &&
        (raw[digits] === "." || raw[digits] === ")") &&
        (raw[digits + 1] === " " || raw[digits + 1] === "\t")
      ) {
        listStart = true;
        i = digits + 2;
        continue;
      }
    }
    break;
  }
  return { text: raw.slice(i), listStart, prefixLen: i, hadQuote };
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let inCode = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (trimmed[i + run] === "`") run++;
      if (inCode === 0) inCode = run;
      else if (inCode === run) inCode = 0;
      current += trimmed.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (ch === "|" && inCode === 0) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseBlocks(source: string): Block[] {
  const lines = source.split("\n");
  const blocks: Block[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let fenceIndent = 0;
  let fenceLines: string[] | null = null;
  let inHtmlComment = false;
  let inParagraph = false;
  let afterDefinition = false;
  let openProse: ProseBlock | null = null;
  let openIndentCode: CodeBlock | null = null;

  const flushProse = () => {
    if (openProse) {
      blocks.push(openProse);
      openProse = null;
    }
    inParagraph = false;
  };
  const flushIndentCode = () => {
    if (openIndentCode) {
      blocks.push(openIndentCode);
      openIndentCode = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw === undefined) continue;

    // Multi-line HTML comment
    if (inHtmlComment) {
      const end = raw.indexOf("-->");
      if (end !== -1) {
        inHtmlComment = false;
        const rest = raw.slice(end + 3).trim();
        if (rest) {
          flushProse();
          blocks.push({ kind: "prose", lines: [rest] });
        }
      }
      continue;
    }

    // Open fenced code block
    if (fenceLines !== null) {
      let body = raw;
      // Strip matching blockquote prefix or list item indentation
      const quoteStripped = body.replace(/^(?:[ \t]{0,3}> ?)+/, "");
      if (quoteStripped !== body) body = quoteStripped;
      else if (fenceIndent > 0) {
        let strip = 0;
        while (strip < fenceIndent && body[strip] === " ") strip++;
        body = body.slice(strip);
      }
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(body);
      const closeFence = closeMatch?.[1];
      if (closeFence && closeFence[0] === fenceChar && closeFence.length >= fenceLen) {
        blocks.push({ kind: "code", lines: fenceLines });
        fenceLines = null;
        fenceChar = "";
        fenceLen = 0;
        fenceIndent = 0;
        continue;
      }
      fenceLines.push(body);
      continue;
    }

    // Blank line
    if (/^[ \t]*$/.test(raw)) {
      flushProse();
      flushIndentCode();
      afterDefinition = false;
      continue;
    }

    // Indented code block (4+ spaces or tab when not inside a paragraph or right after a link definition)
    if (!inParagraph && !afterDefinition && /^(?: {4}|\t)/.test(raw)) {
      flushProse();
      const codeLine = raw.startsWith("\t") ? raw.slice(1) : raw.slice(4);
      if (!openIndentCode) openIndentCode = { kind: "code", lines: [] };
      openIndentCode.lines.push(codeLine);
      continue;
    }
    flushIndentCode();

    const { text, listStart, prefixLen } = stripContainers(raw);

    if (listStart) {
      flushProse();
      afterDefinition = false;
    }

    // Blank after container markers (e.g., bare ">")
    if (/^[ \t]*$/.test(text)) {
      flushProse();
      continue;
    }

    // HTML comment start
    const commentStart = /^[ \t]{0,3}<!--/.exec(text);
    if (commentStart) {
      flushProse();
      const closeIdx = text.indexOf("-->", commentStart[0].length);
      if (closeIdx === -1) {
        inHtmlComment = true;
      } else {
        const rest = text.slice(closeIdx + 3).trim();
        if (rest) blocks.push({ kind: "prose", lines: [rest] });
      }
      continue;
    }

    // Fenced code start
    const fenceMatch = /^([ \t]{0,3})(`{3,}|~{3,})(.*)$/.exec(text);
    const openIndent = fenceMatch?.[1];
    const openFence = fenceMatch?.[2];
    const openInfo = fenceMatch?.[3];
    if (
      openFence &&
      openIndent !== undefined &&
      openInfo !== undefined &&
      (openFence[0] === "~" || !openInfo.includes("`"))
    ) {
      flushProse();
      fenceChar = openFence[0] ?? "";
      fenceLen = openFence.length;
      fenceIndent = prefixLen + openIndent.length;
      fenceLines = [];
      afterDefinition = false;
      continue;
    }

    // Thematic break
    if (THEMATIC_BREAK.test(text)) {
      flushProse();
      afterDefinition = false;
      continue;
    }

    // Link reference definition (not inside a paragraph)
    if (!inParagraph && LINK_DEF.test(text)) {
      afterDefinition = true;
      continue;
    }

    // ATX heading
    const heading = /^[ \t]{0,3}#{1,6}(?:[ \t]+(.*?))?[ \t]*$/.exec(text);
    if (heading) {
      flushProse();
      afterDefinition = false;
      const body = (heading[1] ?? "").replace(/[ \t]+#+[ \t]*$/, "");
      if (body) blocks.push({ kind: "prose", lines: [body] });
      continue;
    }

    // GFM table
    if (text.includes("|") && i + 1 < lines.length) {
      const nextLine = lines[i + 1];
      const nextStripped = nextLine === undefined ? "" : stripContainers(nextLine).text.trim();
      if (TABLE_SEP.test(nextStripped)) {
        flushProse();
        afterDefinition = false;
        const rows: string[][] = [splitTableRow(text)];
        i++; // skip separator line
        while (i + 1 < lines.length) {
          const following = lines[i + 1];
          if (following === undefined) break;
          const candidate = stripContainers(following).text;
          if (!candidate.trim() || !candidate.includes("|")) break;
          rows.push(splitTableRow(candidate));
          i++;
        }
        blocks.push({ kind: "table", rows });
        continue;
      }
    }

    // Regular prose line
    afterDefinition = false;
    if (!openProse) openProse = { kind: "prose", lines: [] };
    openProse.lines.push(text.trim());
    inParagraph = true;
  }

  if (fenceLines !== null) blocks.push({ kind: "code", lines: fenceLines });
  flushProse();
  flushIndentCode();
  return blocks;
}

interface DelimRun {
  char: string;
  start: number;
  count: number;
  canOpen: boolean;
  canClose: boolean;
}

/**
 * Strips inline Markdown syntax (code spans, links, images, HTML tags, escapes, emphasis,
 * strikethrough) in O(n) time while preserving literal code, identifiers (`__init__`, `foo__bar`),
 * and unmatched punctuation.
 */
function stripInline(input: string): string {
  // Pass 1: resolve code spans, links/images, HTML tags, and backslash escapes into a flat
  // sequence of segments, marking code/literal ranges as protected so emphasis never touches them.
  const chars: string[] = [];
  const protectedChar: boolean[] = [];

  const pushLiteral = (str: string) => {
    for (const ch of str) {
      chars.push(ch);
      protectedChar.push(true);
    }
  };
  const pushPlain = (str: string) => {
    for (const ch of str) {
      chars.push(ch);
      protectedChar.push(false);
    }
  };

  const failedTicks = new Set<number>();
  let noMoreCloseBracket = false;

  const processRange = (text: string, from: number, to: number) => {
    let i = from;
    while (i < to) {
      const ch = text[i];
      if (ch === undefined) break;

      // Backslash escape
      const escaped = text[i + 1];
      if (ch === "\\" && i + 1 < to && escaped !== undefined && ASCII_PUNCT.test(escaped)) {
        pushLiteral(escaped);
        i += 2;
        continue;
      }

      // Code span
      if (ch === "`") {
        let run = 1;
        while (i + run < to && text[i + run] === "`") run++;
        if (!failedTicks.has(run)) {
          let close = -1;
          let j = i + run;
          while (j < to) {
            if (text[j] === "`") {
              let closeRun = 1;
              while (j + closeRun < to && text[j + closeRun] === "`") closeRun++;
              if (closeRun === run) {
                close = j;
                break;
              }
              j += closeRun;
            } else {
              j++;
            }
          }
          if (close !== -1) {
            let inner = text.slice(i + run, close).replace(/\n/g, " ");
            if (
              inner.length >= 2 &&
              inner.startsWith(" ") &&
              inner.endsWith(" ") &&
              /[^ ]/.test(inner)
            ) {
              inner = inner.slice(1, -1);
            }
            pushLiteral(inner);
            i = close + run;
            continue;
          }
          failedTicks.add(run);
        }
        pushLiteral(text.slice(i, i + run));
        i += run;
        continue;
      }

      // HTML comment or inline HTML tag
      if (ch === "<") {
        if (text.startsWith("<!--", i)) {
          const end = text.indexOf("-->", i + 4);
          if (end !== -1 && end + 3 <= to) {
            i = end + 3;
            continue;
          }
        }
        const tag = HTML_TAG.exec(text.slice(i, to));
        if (tag) {
          i += tag[0].length;
          continue;
        }
      }

      // Image or Link: ![alt](dest) or [label](dest)
      if ((ch === "[" || (ch === "!" && text[i + 1] === "[")) && !noMoreCloseBracket) {
        const isImage = ch === "!";
        const openBracket = isImage ? i + 1 : i;
        const closeBracket = findMatchingBracket(text, openBracket, to);
        if (closeBracket === -1) {
          noMoreCloseBracket = true;
        } else if (closeBracket + 1 < to && text[closeBracket + 1] === "(") {
          const closeParen = findLinkCloseParen(text, closeBracket + 1, to);
          if (closeParen !== -1) {
            processRange(text, openBracket + 1, closeBracket);
            i = closeParen + 1;
            continue;
          }
        }
      }

      pushPlain(ch);
      i++;
    }
  };

  processRange(input, 0, input.length);

  // Pass 2: O(n) emphasis/strikethrough delimiter matching on unprotected characters.
  const runs: DelimRun[] = [];
  for (let i = 0; i < chars.length;) {
    const ch = chars[i];
    if (!protectedChar[i] && (ch === "*" || ch === "_" || ch === "~")) {
      const start = i;
      while (i < chars.length && !protectedChar[i] && chars[i] === ch) i++;
      const count = i - start;
      const prev = start > 0 ? chars[start - 1] : "";
      const next = i < chars.length ? chars[i] : "";
      const prevSpace = !prev || /\s/.test(prev);
      const nextSpace = !next || /\s/.test(next);
      const prevPunct = !!prev && PUNCT_CHAR.test(prev);
      const nextPunct = !!next && PUNCT_CHAR.test(next);
      const leftFlanking = !nextSpace && (!nextPunct || prevSpace || prevPunct);
      const rightFlanking = !prevSpace && (!prevPunct || nextSpace || nextPunct);
      let canOpen: boolean;
      let canClose: boolean;
      if (ch === "_") {
        // CommonMark intraword underscore rule: word__word is never emphasis.
        const prevWord = !!prev && WORD_CHAR.test(prev);
        const nextWord = !!next && WORD_CHAR.test(next);
        canOpen = leftFlanking && (!rightFlanking || prevPunct) && !prevWord;
        canClose = rightFlanking && (!leftFlanking || nextPunct) && !nextWord;
      } else if (ch === "~") {
        canOpen = leftFlanking && count <= 2;
        canClose = rightFlanking && count <= 2;
      } else {
        canOpen = leftFlanking;
        canClose = rightFlanking;
      }
      if (canOpen || canClose) runs.push({ char: ch, start, count, canOpen, canClose });
    } else {
      i++;
    }
  }

  const drop = new Uint8Array(chars.length);
  const stacks: Record<string, DelimRun[]> = { "*": [], _: [], "~": [] };
  for (const run of runs) {
    const stack = stacks[run.char];
    if (!stack) continue;
    if (run.canClose) {
      while (run.count > 0 && stack.length > 0) {
        const opener = stack[stack.length - 1];
        if (!opener) break;
        if (run.char === "~" && opener.count !== run.count) break;
        const used = Math.min(opener.count, run.count, 2);
        for (let k = 0; k < used; k++) {
          drop[opener.start + opener.count - 1 - k] = 1;
          drop[run.start + k] = 1;
        }
        opener.count -= used;
        run.start += used;
        run.count -= used;
        if (opener.count === 0) stack.pop();
      }
    }
    if (run.canOpen && run.count > 0) stack.push(run);
  }

  let out = "";
  for (let i = 0; i < chars.length; i++) {
    if (!drop[i]) out += chars[i];
  }
  return out;
}

function findMatchingBracket(text: string, open: number, limit: number): number {
  let depth = 0;
  for (let i = open; i < limit; i++) {
    const ch = text[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (i + run < limit && text[i + run] === "`") run++;
      let j = i + run;
      let found = false;
      while (j < limit) {
        if (text[j] === "`") {
          let closeRun = 1;
          while (j + closeRun < limit && text[j + closeRun] === "`") closeRun++;
          if (closeRun === run) {
            i = j + closeRun - 1;
            found = true;
            break;
          }
          j += closeRun;
        } else {
          j++;
        }
      }
      if (!found) i += run - 1;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findLinkCloseParen(text: string, open: number, limit: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open; i < limit; i++) {
    const ch = text[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function tableRowText(row: string[]): string {
  return row
    .map((cell) => stripInline(cell).trim())
    .filter(Boolean)
    .join(" · ");
}

function blockWords(blocks: Block[], includeCode: boolean): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.kind === "code") {
      if (includeCode) {
        const text = block.lines.join(" ");
        if (text.trim()) parts.push(text);
      }
    } else if (block.kind === "table") {
      const text = block.rows.map(tableRowText).filter(Boolean).join(" · ");
      if (text) parts.push(text);
    } else {
      const text = stripInline(block.lines.join(" "));
      if (text.trim()) parts.push(text);
    }
  }
  return parts.join(" ");
}

/** One line of plain text from Markdown. A message of only code, fenced, indented or quoted, keeps that code. */
export function markdownPlain(markdown: string, cut = false): string {
  const blocks = parseBlocks(sliceMarkdown(markdown, cut));
  return oneLine(blockWords(blocks, false)) || oneLine(blockWords(blocks, true));
}

const CARD_KEY = /"([a-zA-Z]+)"\s*:/g;
/** The fields of a reply card that a person reads as words. */
const CARD_WORDS =
  /"(?:title|text|time|detail|location|description|subject|body|label|help|placeholder|submitLabel)"\s*:\s*"((?:[^"\\]|\\.)*)/g;
/** The fields that hold none. */
const CARD_SHAPE =
  /^(?:version|cards|items|fields|options|id|type|kind|start|end|url|to|cc|required|value)$/;

/** A reply card quoted in a snippet as the words on the card. A snippet can start or stop inside the card's JSON. */
function cardWords(snippet: string): string {
  const keys = [...snippet.matchAll(CARD_KEY)];
  const first = keys[0];
  if (!first) return snippet;
  const opening = snippet.slice(0, first.index);
  const cut = snippet.startsWith("…") || snippet.endsWith("…");
  // One key is JSON only cut out right after another value. Alone, it may be a sentence that quotes one.
  if (
    keys.length < 2 &&
    !(
      snippet.startsWith("…") &&
      /(?:(?:["\d}\]]|true|false|null)\s*,|^…\s*[,{[]|^…[a-zA-Z]*"\s*:\s*[{[])\s*[{[]*\s*$/.test(
        opening,
      )
    )
  )
    return snippet;
  const words = [...snippet.matchAll(CARD_WORDS)]
    .map((match) => (match[1] ?? "").trim())
    .filter(Boolean);
  // Without words it may be other JSON, unless it is cut out of something longer and has only a card's fields.
  if (!words.length && !(cut && keys.every((key) => CARD_SHAPE.test(key[1] ?? "")))) return snippet;
  const before = opening
    .replace(/(?:```\s*agent-ui\s*)?[\s{[]*$/, "")
    // Cut inside a key, the rest of it and any value that is not words.
    .replace(/^…(?:[a-zA-Z]*")?\s*:\s*(?:"|(?:true|false|null|[\d.]+)?[\s}\],{[]*$)/, "…")
    // Cut between two values, only their punctuation is left, or the end of a number.
    .replace(/^…(?:true|false|null|[\d.]+(?=\s*[}\],]))?[\s}\],{[]*$/, "");
  // Ending in a quote and a comma, it is the tail of a value, and one without a word is a cut time or number.
  const value = /^(.*)"[\s}\],{[]*$/s.exec(before);
  const valueText = value?.[1];
  const lead = valueText !== undefined ? (/\p{L}{2}/u.test(valueText) ? valueText : "") : before;
  const last = keys.at(-1);
  const after = last ? (/[}\]]\s*```(.*)$/s.exec(snippet.slice(last.index))?.[1] ?? "") : "";
  return [lead.trim(), words.join(" · "), after.trim()].filter(Boolean).join(" ") || "…";
}

/** A search snippet as plain words. A snippet can quote stored JSON, so its escaped line breaks become real ones. */
export function snippetPlain(snippet: string): string {
  // Each pattern matches one escape at a time, so a long run of backslashes is read once.
  const text = cardWords(snippet.slice(0, READ_CHARS * 2))
    .replace(/\\n/g, "\n")
    .replace(/\\[rt]/g, " ")
    .replace(/\\"/g, '"');
  // A snippet cut above may end inside a block.
  return markdownPlain(text, snippet.length > READ_CHARS * 2);
}

/** A saved reply's title: the first line a person reads in it, cut at a word. */
export function replyTitle(markdown: string): string {
  const blocks = parseBlocks(sliceMarkdown(markdown));
  let text = "";
  for (const block of blocks) {
    if (block.kind === "code") continue;
    if (block.kind === "table") {
      const header = tableRowText(block.rows[0] ?? []);
      if (header) {
        text = header;
        break;
      }
    } else {
      const firstLine = block.lines.map((line) => oneLine(stripInline(line))).find(Boolean);
      if (firstLine) {
        text = firstLine;
        break;
      }
    }
  }
  const title = oneLine(text);
  if (!title) return "Saved reply";
  const characters = Array.from(title);
  if (characters.length <= 80) return title;
  const prefix = characters.slice(0, 79).join("");
  const boundary = prefix.lastIndexOf(" ");
  return (boundary > 0 ? prefix.slice(0, boundary) : prefix) + "…";
}
