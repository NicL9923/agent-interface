/**
 * A dependency-free CommonMark + GFM parser for chat replies. It follows commonmark.js's block
 * algorithm (open containers matched line by line, then new block starts, then lazy paragraph
 * continuation) and its delimiter-stack inline algorithm, with the GFM pieces replies use: tables,
 * task list items, strikethrough, autolink literals and footnotes, plus `$`/`$$` math. Raw HTML is
 * recognized so it can be dropped, never kept. The output is a small immutable tree that
 * `markdown-render.ts` turns into escaped HTML.
 */

export type Align = "left" | "center" | "right" | null;

export type Inline =
  | { type: "text"; value: string }
  | { type: "softbreak" }
  | { type: "hardbreak" }
  | { type: "code"; value: string }
  | { type: "emphasis" | "strong" | "delete"; children: Inline[] }
  | { type: "link"; href: string; title?: string; children: Inline[] }
  | { type: "image"; src: string; title?: string; alt: string }
  | { type: "math"; value: string; display: boolean }
  | { type: "footnoteRef"; index: number };

export interface ListItem {
  /** A GFM task item's state; null for an ordinary item. */
  checked: boolean | null;
  children: Block[];
}

export type Block =
  | { type: "paragraph"; children: Inline[] }
  | { type: "heading"; level: number; children: Inline[] }
  | { type: "thematicBreak" }
  | {
      type: "code";
      /** The fence's info string as written, trimmed; empty for indented code. */
      info: string;
      /** The info string's first word, which names the language. */
      lang: string;
      value: string;
      fenced: boolean;
      /** Whether a closing fence ended it. An indented block never closes this way. */
      closed: boolean;
      /** Spaces before the opening fence. */
      indent: number;
    }
  | { type: "math"; value: string; closed: boolean }
  | { type: "blockquote"; children: Block[] }
  | { type: "list"; ordered: boolean; start: number; tight: boolean; items: ListItem[] }
  | { type: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { type: "footnotes"; items: Block[][] };

/**
 * The deepest a reply nests, counted separately for containers (quotes, lists, list items,
 * footnotes) and for inline spans (emphasis, links, images). A marker past it reads as literal
 * text, so no reply can overflow the stack. 100 is markdown-it's default `maxNesting` and comrak's
 * `MAX_LIST_DEPTH`.
 */
export const MAX_NESTING = 100;
/** Balanced parentheses a link destination may nest, as cmark-gfm and pulldown-cmark allow. */
const MAX_LINK_PARENS = 32;

export interface ParseOptions {
  /** Whether `$…$` and `$$…$$` read as math. Defaults to true. */
  math?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Shared character classes and helpers

const ESCAPABLE = "[!\"#$%&'()*+,./:;<=>?@[\\\\\\]^_`{|}~-]";
const reEscapable = new RegExp("^" + ESCAPABLE);
const reEntityHere = /^&(?:#x[a-f0-9]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});/i;
const reBackslashOrAmp = /[\\&]/;
const reEntityOrEscapedChar = new RegExp(
  "\\\\" + ESCAPABLE + "|&(?:#x[a-f0-9]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});",
  "gi",
);
const reWhitespaceChar = /^[ \t\n\v\f\r]/;
const reUnicodeWhitespace = /^\s/u;
const rePunctuation = /^[\p{P}\p{S}]/u;
const reLinkTitle =
  // oxlint-disable-next-line no-control-regex -- CommonMark excludes NUL and ASCII controls here
  /^(?:"(?:\\[\s\S]|[^"\\\x00])*"|'(?:\\[\s\S]|[^'\\\x00])*'|\((?:\\[\s\S]|[^()\\\x00])*\))/;
// oxlint-disable-next-line no-control-regex -- CommonMark excludes NUL and ASCII controls here
const reLinkDestinationBraces = /^<(?:[^<>\n\\\x00]|\\.)*>/;
const reSpnl = /^ *(?:\n *)?/;
const reSpaceAtEndOfLine = /^ *(?:\n|$)/;
const reLinkLabel = /^\[(?:[^\\[\]]|\\.){0,1000}\]/s;
const reFinalSpace = / *$/;
const reInitialSpace = /^ */;
const reEmailAutolink =
  /^<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/;
// oxlint-disable-next-line no-control-regex -- CommonMark excludes NUL and ASCII controls here
const reAutolink = /^<[A-Za-z][A-Za-z0-9.+-]{1,31}:[^<>\x00-\x20]*>/i;

const TAGNAME = "[A-Za-z][A-Za-z0-9-]*";
const ATTRIBUTE =
  "(?:\\s+[a-zA-Z_:][a-zA-Z0-9:._-]*(?:\\s*=\\s*(?:[^\"'=<>`\\x00-\\x20]+|'[^']*'|\"[^\"]*\"))?)";
const OPENTAG = "<" + TAGNAME + ATTRIBUTE + "*\\s*/?>";
const CLOSETAG = "</" + TAGNAME + "\\s*[>]";
// Comments, processing instructions, declarations and CDATA are found by `parseHtmlTag`, which
// remembers where none closes so unclosed openers cannot rescan the rest of the paragraph.
const reHtmlTag = new RegExp("^(?:" + OPENTAG + "|" + CLOSETAG + ")", "i");
const reHtmlBlockOpen = [
  /./,
  /^<(?:script|pre|textarea|style)(?:\s|>|$)/i,
  /^<!--/,
  /^<[?]/,
  /^<![A-Za-z]/,
  /^<!\[CDATA\[/,
  /^<[/]?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[123456]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|[/]?[>]|$)/i,
  new RegExp("^(?:" + OPENTAG + "|" + CLOSETAG + ")\\s*$", "i"),
];
const reHtmlBlockClose = [/./, /<\/(?:script|pre|textarea|style)>/i, /-->/, /\?>/, />/, /\]\]>/];
const reThematicBreak = /^(?:\*[ \t]*){3,}$|^(?:_[ \t]*){3,}$|^(?:-[ \t]*){3,}$/;
const reMaybeSpecial = /^[#`~*+_=<>0-9|:[$-]/;
const reNonSpace = /[^ \t\f\v\r\n]/;
const reBulletListMarker = /^[*+-]/;
const reOrderedListMarker = /^(\d{1,9})([.)])/;
const reATXHeadingMarker = /^#{1,6}(?:[ \t]+|$)/;
const reCodeFence = /^`{3,}(?!.*`)|^~{3,}/;
const reClosingCodeFence = /^(?:`{3,}|~{3,})(?=[ \t]*$)/;
const reSetextHeadingLine = /^(?:=+|-+)[ \t]*$/;
const reLineEnding = /\r\n|\n|\r/;
const reFootnoteDef = /^\[\^([^\]\s\\]+)\]:[ \t]?/;
const reTaskMarker = /^\[([ xX])\](?=[ \t]+\S|[ \t]*\n[ \t]*\S)[ \t]*/;
const reDelimiterCell = /^:?-+:?$/;

/** The few named entities replies use; unknown names stay literal text. */
const ENTITIES = new Map<string, string>(
  Object.entries({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: "\u00a0",
    copy: "©",
    reg: "®",
    trade: "™",
    hellip: "…",
    mdash: "—",
    ndash: "–",
    lsquo: "‘",
    rsquo: "’",
    ldquo: "“",
    rdquo: "”",
    laquo: "«",
    raquo: "»",
    times: "×",
    divide: "÷",
    deg: "°",
    plusmn: "±",
    middot: "·",
    bull: "•",
    larr: "←",
    rarr: "→",
    uarr: "↑",
    darr: "↓",
    harr: "↔",
    le: "≤",
    ge: "≥",
    ne: "≠",
    infin: "∞",
    sect: "§",
    para: "¶",
    euro: "€",
    pound: "£",
    yen: "¥",
    cent: "¢",
    check: "✓",
    shy: "\u00ad",
    ensp: "\u2002",
    emsp: "\u2003",
    thinsp: "\u2009",
    zwj: "\u200d",
    zwnj: "\u200c",
  }),
);

function decodeEntity(entity: string): string {
  const body = entity.slice(1, -1);
  if (body[0] === "#") {
    const code =
      body[1] === "x" || body[1] === "X"
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
    if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\uFFFD";
    return String.fromCodePoint(code);
  }
  return ENTITIES.get(body) ?? entity;
}

function unescapeString(value: string): string {
  if (!reBackslashOrAmp.test(value)) return value;
  return value.replace(reEntityOrEscapedChar, (match) =>
    match[0] === "\\" ? (match[1] ?? match) : decodeEntity(match),
  );
}

const asciiAlphanumeric = (code: number) =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const reUriSafe = /[!#$&-;=?-Z_a-z~]/;
/** Percent-encodes what a URL cannot hold, keeping valid escapes, as micromark does. */
export function normalizeUri(value: string): string {
  let result = "";
  let start = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    let replace = "";
    let skip = 0;
    if (
      code === 37 &&
      asciiAlphanumeric(value.charCodeAt(index + 1)) &&
      asciiAlphanumeric(value.charCodeAt(index + 2))
    ) {
      skip = 2;
    } else if (code < 128) {
      if (!reUriSafe.test(String.fromCharCode(code))) replace = String.fromCharCode(code);
    } else if (code > 55295 && code < 57344) {
      const next = value.charCodeAt(index + 1);
      if (code < 56320 && next > 56319 && next < 57344) {
        replace = String.fromCharCode(code, next);
        skip = 1;
      } else replace = "\uFFFD";
    } else replace = String.fromCharCode(code);
    if (replace) {
      result += value.slice(start, index) + encodeURIComponent(replace);
      start = index + skip + 1;
    }
    index += skip;
  }
  return result + value.slice(start);
}

/** A reference or footnote label as CommonMark compares it. */
const normalizeLabel = (label: string) =>
  label
    .slice(1, -1)
    .trim()
    .replace(/[ \t\r\n]+/g, " ")
    .toLowerCase()
    .toUpperCase();

// ---------------------------------------------------------------------------------------------
// Block structure

type BlockType =
  | "document"
  | "blockquote"
  | "list"
  | "item"
  | "footnote"
  | "paragraph"
  | "heading"
  | "thematicBreak"
  | "code"
  | "html"
  | "math"
  | "table";

interface ListData {
  type: "bullet" | "ordered";
  tight: boolean;
  bulletChar?: string | undefined;
  start: number;
  delimiter?: string | undefined;
  padding: number;
  markerOffset: number;
}

interface BNode {
  type: BlockType;
  parent: BNode | null;
  children: BNode[];
  open: boolean;
  startLine: number;
  endLine: number;
  content: string;
  /** Containers around this node, counting itself if it is one. */
  depth: number;
  /** The last line `addLine` added, kept apart so reading it never flattens `content`. */
  lastLine?: string;
  level?: number;
  listData?: ListData;
  fenced?: boolean;
  fenceChar?: string | undefined;
  fenceLength?: number;
  fenceOffset?: number;
  info?: string;
  closed?: boolean;
  htmlType?: number;
  label?: string;
  align?: Align[];
  head?: string[];
  checked?: boolean | null;
}

const node = (type: BlockType, startLine: number): BNode => ({
  type,
  parent: null,
  children: [],
  open: true,
  startLine,
  endLine: startLine,
  content: "",
  depth: 0,
});
const lastChild = (block: BNode): BNode | undefined => block.children[block.children.length - 1];
const isContainer = (type: BlockType) =>
  type === "document" ||
  type === "blockquote" ||
  type === "list" ||
  type === "item" ||
  type === "footnote";
const acceptsLines = (type: BlockType) =>
  type === "paragraph" || type === "code" || type === "html" || type === "math" || type === "table";
const canContain = (parent: BlockType, child: BlockType) =>
  parent === "list" ? child === "item" : isContainer(parent) && child !== "item";

/** Splits a table row on unescaped pipes; an escaped pipe becomes part of its cell. */
export function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let index = 0; index < row.length; index++) {
    const c = row[index];
    if (c === "\\" && row[index + 1] === "|") {
      cell += "|";
      index++;
    } else if (c === "\\" && index + 1 < row.length) {
      cell += c + row[index + 1];
      index++;
    } else if (c === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += c;
  }
  cells.push(cell.trim());
  return cells;
}
function delimiterRow(line: string): Align[] | null {
  if (!line.includes("-")) return null;
  const cells = splitTableRow(line);
  if (cells.length === 1 && !line.includes("|")) return null;
  const align: Align[] = [];
  for (const cell of cells) {
    if (!reDelimiterCell.test(cell)) return null;
    const left = cell.startsWith(":"),
      right = cell.endsWith(":");
    align.push(left && right ? "center" : right ? "right" : left ? "left" : null);
  }
  return align;
}

/** `$$` opening a display-math block, as `streamingBlocks` reads it: alone, or closed on its line. */
export function mathFenceOpening(content: string): "open" | "line" | null {
  if (!content.startsWith("$$")) return null;
  const rest = content.slice(2);
  if (!rest.includes("$$")) return /^[ \t]*$/.test(rest) ? "open" : null;
  return /\$\$[ \t]*$/.test(rest) && rest.trimEnd().length > 2 ? "line" : null;
}
/** A line that closes a display-math block: it ends in `$$`. */
export const closesMath = (line: string) => /\$\$[ \t]*$/.test(line);

class BlockParser {
  doc = node("document", 1);
  tip = this.doc;
  oldtip = this.doc;
  currentLine = "";
  lineNumber = 0;
  offset = 0;
  column = 0;
  nextNonspace = 0;
  nextNonspaceColumn = 0;
  indent = 0;
  indented = false;
  blank = false;
  partiallyConsumedTab = false;
  allClosed = true;
  lastMatchedContainer = this.doc;
  refmap = new Map<string, { destination: string; title: string }>();
  footnotes = new Map<string, BNode>();
  math: boolean;

  constructor(options: ParseOptions) {
    this.math = options.math !== false;
  }

  parse(input: string): BNode {
    const lines = input.split(reLineEnding);
    let length = lines.length;
    if (/[\r\n]$/.test(input)) length -= 1;
    for (let index = 0; index < length; index++) {
      const line = lines[index];
      if (line !== undefined) this.incorporateLine(line);
    }
    for (let block: BNode | null = this.tip; block; block = block.parent)
      this.finalize(block, length);
    return this.doc;
  }

  advanceOffset(count: number, columns: boolean) {
    const line = this.currentLine;
    let c: string | undefined;
    while (count > 0 && (c = line[this.offset])) {
      if (c === "\t") {
        const charsToTab = 4 - (this.column % 4);
        if (columns) {
          this.partiallyConsumedTab = charsToTab > count;
          const advance = charsToTab > count ? count : charsToTab;
          this.column += advance;
          this.offset += this.partiallyConsumedTab ? 0 : 1;
          count -= advance;
        } else {
          this.partiallyConsumedTab = false;
          this.column += charsToTab;
          this.offset += 1;
          count -= 1;
        }
      } else {
        this.partiallyConsumedTab = false;
        this.offset += 1;
        this.column += 1;
        count -= 1;
      }
    }
  }
  advanceNextNonspace() {
    this.offset = this.nextNonspace;
    this.column = this.nextNonspaceColumn;
    this.partiallyConsumedTab = false;
  }
  findNextNonspace() {
    const line = this.currentLine;
    let index = this.offset;
    let columns = this.column;
    let c = "";
    while ((c = line.charAt(index)) !== "") {
      if (c === " ") {
        index++;
        columns++;
      } else if (c === "\t") {
        index++;
        columns += 4 - (columns % 4);
      } else break;
    }
    this.blank = c === "";
    this.nextNonspace = index;
    this.nextNonspaceColumn = columns;
    this.indent = columns - this.column;
    this.indented = this.indent >= 4;
  }
  addLine() {
    let tab = "";
    if (this.partiallyConsumedTab) {
      this.offset += 1;
      tab = " ".repeat(4 - (this.column % 4));
    }
    const line = tab + this.currentLine.slice(this.offset);
    this.tip.lastLine = line;
    this.tip.content += line + "\n";
  }
  addChild(type: BlockType): BNode {
    while (!canContain(this.tip.type, type)) this.finalize(this.tip, this.lineNumber - 1);
    const child = node(type, this.lineNumber);
    child.parent = this.tip;
    child.depth = this.tip.depth + (isContainer(type) ? 1 : 0);
    this.tip.children.push(child);
    this.tip = child;
    return child;
  }
  closeUnmatchedBlocks() {
    if (this.allClosed) return;
    while (this.oldtip !== this.lastMatchedContainer) {
      const parent = this.oldtip.parent!;
      this.finalize(this.oldtip, this.lineNumber - 1);
      this.oldtip = parent;
    }
    this.allClosed = true;
  }

  /** 0: matched, 1: not matched, 2: line consumed. */
  continueBlock(container: BNode): 0 | 1 | 2 {
    const line = this.currentLine;
    switch (container.type) {
      case "document":
      case "list":
        return 0;
      case "blockquote":
        if (!this.indented && line.charAt(this.nextNonspace) === ">") {
          this.advanceNextNonspace();
          this.advanceOffset(1, false);
          if (/[ \t]/.test(line.charAt(this.offset))) this.advanceOffset(1, true);
          return 0;
        }
        return 1;
      case "item": {
        const data = container.listData!;
        if (this.blank) {
          if (!container.children.length) return 1;
          this.advanceNextNonspace();
        } else if (this.indent >= data.markerOffset + data.padding) {
          this.advanceOffset(data.markerOffset + data.padding, true);
        } else return 1;
        return 0;
      }
      case "footnote":
        if (this.blank) {
          if (!container.children.length) return 1;
          this.advanceNextNonspace();
        } else if (this.indent >= 4) this.advanceOffset(4, true);
        else return 1;
        return 0;
      case "heading":
      case "thematicBreak":
        return 1;
      case "code":
        if (container.fenced) {
          const match =
            this.indent <= 3 &&
            line.charAt(this.nextNonspace) === container.fenceChar &&
            reClosingCodeFence.exec(line.slice(this.nextNonspace));
          if (match && match[0].length >= container.fenceLength!) {
            container.closed = true;
            this.finalize(container, this.lineNumber);
            return 2;
          }
          let skip = container.fenceOffset!;
          while (skip > 0 && /[ \t]/.test(line.charAt(this.offset))) {
            this.advanceOffset(1, true);
            skip--;
          }
          return 0;
        }
        if (this.indent >= 4) this.advanceOffset(4, true);
        else if (this.blank) this.advanceNextNonspace();
        else return 1;
        return 0;
      case "math":
        if (closesMath(line)) {
          if (!this.indented) this.advanceNextNonspace();
          const rest = line.slice(this.offset).replace(/\$\$[ \t]*$/, "");
          if (rest.trim()) container.content += rest + "\n";
          container.closed = true;
          this.finalize(container, this.lineNumber);
          return 2;
        }
        return 0;
      case "html":
        return this.blank && (container.htmlType === 6 || container.htmlType === 7) ? 1 : 0;
      case "paragraph":
      case "table":
        return this.blank ? 1 : 0;
    }
  }

  /** 0: no match, 1: container started, 2: leaf started (line consumed). */
  tryStart(container: BNode): 0 | 1 | 2 {
    const line = this.currentLine;
    const rest = line.slice(this.nextNonspace);
    const c = rest.charAt(0);
    // Room for one more container inside this one; past the cap a marker is literal text.
    const room = MAX_NESTING - container.depth;
    if (!this.indented) {
      if (c === ">" && room >= 1) {
        this.advanceNextNonspace();
        this.advanceOffset(1, false);
        if (/[ \t]/.test(line.charAt(this.offset))) this.advanceOffset(1, true);
        this.closeUnmatchedBlocks();
        this.addChild("blockquote");
        return 1;
      }
      let match: RegExpExecArray | null;
      if (c === "#" && (match = reATXHeadingMarker.exec(rest))) {
        this.advanceNextNonspace();
        this.advanceOffset(match[0].length, false);
        this.closeUnmatchedBlocks();
        const heading = this.addChild("heading");
        heading.level = match[0].trim().length;
        heading.content = line
          .slice(this.offset)
          .replace(/^[ \t]*#+[ \t]*$/, "")
          .replace(/[ \t]+#+[ \t]*$/, "");
        this.advanceOffset(line.length - this.offset, false);
        return 2;
      }
      if ((c === "`" || c === "~") && (match = reCodeFence.exec(rest))) {
        const fenceLength = match[0].length;
        this.closeUnmatchedBlocks();
        const code = this.addChild("code");
        code.fenced = true;
        code.fenceLength = fenceLength;
        code.fenceChar = match[0][0];
        code.fenceOffset = this.indent;
        code.closed = false;
        this.advanceNextNonspace();
        this.advanceOffset(fenceLength, false);
        return 2;
      }
      if (c === "$" && this.math) {
        const opening = mathFenceOpening(rest);
        if (opening) {
          this.closeUnmatchedBlocks();
          const math = this.addChild("math");
          math.closed = opening === "line";
          if (opening === "line") {
            math.content = rest.replace(/^\$\$/, "").replace(/\$\$[ \t]*$/, "") + "\n";
            this.finalize(math, this.lineNumber);
          }
          this.advanceOffset(line.length - this.offset, false);
          return 2;
        }
      }
      if (c === "<") {
        for (let type = 1; type <= 7; type++) {
          if (
            reHtmlBlockOpen[type]?.test(rest) &&
            (type < 7 ||
              (container.type !== "paragraph" &&
                !(!this.allClosed && !this.blank && this.tip.type === "paragraph")))
          ) {
            this.closeUnmatchedBlocks();
            const html = this.addChild("html");
            html.htmlType = type;
            return 2;
          }
        }
      }
      if (c === "[" && room >= 1 && (match = reFootnoteDef.exec(rest))) {
        this.advanceNextNonspace();
        this.advanceOffset(match[0].length, true);
        this.closeUnmatchedBlocks();
        const footnote = this.addChild("footnote");
        footnote.label = "[^" + match[1] + "]";
        return 1;
      }
      if (container.type === "paragraph" && /[|:-]/.test(c)) {
        const align = delimiterRow(rest);
        // Only the paragraph's last line is the header, so the rest of it is never split or copied.
        const header = container.lastLine ?? "";
        const head = align && splitTableRow(header);
        if (align && head && head.length === align.length) {
          this.closeUnmatchedBlocks();
          container.content = container.content.slice(
            0,
            Math.max(0, container.content.length - header.length - 1),
          );
          const parent = container.parent!;
          if (container.content) this.finalize(container, this.lineNumber - 2);
          else parent.children.pop();
          this.tip = parent;
          const table = this.addChild("table");
          table.startLine = this.lineNumber - 1;
          table.align = align;
          table.head = head;
          this.advanceOffset(line.length - this.offset, false);
          return 2;
        }
      }
      if (container.type === "paragraph" && (match = reSetextHeadingLine.exec(rest))) {
        this.closeUnmatchedBlocks();
        let content = container.content;
        let consumed: number;
        while (content.charAt(0) === "[" && (consumed = parseReference(content, this.refmap))) {
          content = content.slice(consumed);
        }
        if (content.length > 0) {
          const parent = container.parent!;
          const heading = node("heading", container.startLine);
          heading.parent = parent;
          heading.level = match[0][0] === "=" ? 1 : 2;
          heading.content = content;
          parent.children[parent.children.indexOf(container)] = heading;
          this.tip = heading;
          this.advanceOffset(line.length - this.offset, false);
          return 2;
        }
        container.content = content;
      }
      if (reThematicBreak.test(rest)) {
        this.closeUnmatchedBlocks();
        this.addChild("thematicBreak");
        this.advanceOffset(line.length - this.offset, false);
        return 2;
      }
    }
    // A new item needs room for itself, and for its list unless it joins this one.
    if (
      (!this.indented || container.type === "list") &&
      room >= (container.type === "list" ? 1 : 2)
    ) {
      const data = this.parseListMarker(container);
      if (data) {
        this.closeUnmatchedBlocks();
        if (this.tip.type !== "list" || !listsMatch(container.listData!, data)) {
          const list = this.addChild("list");
          list.listData = data;
        }
        const item = this.addChild("item");
        item.listData = data;
        return 1;
      }
    }
    if (this.indented && this.tip.type !== "paragraph" && !this.blank) {
      this.advanceOffset(4, true);
      this.closeUnmatchedBlocks();
      this.addChild("code").fenced = false;
      return 2;
    }
    return 0;
  }

  parseListMarker(container: BNode): ListData | null {
    const line = this.currentLine;
    const rest = line.slice(this.nextNonspace);
    if (this.indent >= 4) return null;
    let match: RegExpExecArray | null;
    let data: ListData;
    if ((match = reBulletListMarker.exec(rest))) {
      data = {
        type: "bullet",
        tight: true,
        bulletChar: match[0][0],
        start: 1,
        padding: 0,
        markerOffset: this.indent,
      };
    } else if (
      (match = reOrderedListMarker.exec(rest)) &&
      (container.type !== "paragraph" || match[1] === "1")
    ) {
      data = {
        type: "ordered",
        tight: true,
        start: parseInt(match[1] ?? "1", 10),
        delimiter: match[2],
        padding: 0,
        markerOffset: this.indent,
      };
    } else return null;
    const next = line.charAt(this.nextNonspace + match[0].length);
    if (!(next === "" || next === "\t" || next === " ")) return null;
    if (
      container.type === "paragraph" &&
      !reNonSpace.test(line.slice(this.nextNonspace + match[0].length))
    )
      return null;
    this.advanceNextNonspace();
    this.advanceOffset(match[0].length, true);
    const spacesStartColumn = this.column;
    const spacesStartOffset = this.offset;
    do {
      this.advanceOffset(1, true);
    } while (this.column - spacesStartColumn < 5 && /[ \t]/.test(line.charAt(this.offset)));
    const blankItem = line.charAt(this.offset) === "";
    const spacesAfterMarker = this.column - spacesStartColumn;
    if (spacesAfterMarker >= 5 || spacesAfterMarker < 1 || blankItem) {
      data.padding = match[0].length + 1;
      this.column = spacesStartColumn;
      this.offset = spacesStartOffset;
      if (/[ \t]/.test(line.charAt(this.offset))) this.advanceOffset(1, true);
    } else data.padding = match[0].length + spacesAfterMarker;
    return data;
  }

  incorporateLine(input: string) {
    let line = input;
    let container = this.doc;
    this.oldtip = this.tip;
    this.offset = 0;
    this.column = 0;
    this.blank = false;
    this.partiallyConsumedTab = false;
    this.lineNumber += 1;
    if (line.includes("\u0000")) line = line.replace(/\0/g, "\uFFFD");
    this.currentLine = line;

    let child: BNode | undefined;
    while ((child = lastChild(container)) && child.open) {
      container = child;
      this.findNextNonspace();
      const result = this.continueBlock(container);
      if (result === 2) return;
      if (result === 1) {
        container = container.parent!;
        break;
      }
    }
    this.allClosed = container === this.oldtip;
    this.lastMatchedContainer = container;

    let matchedLeaf =
      container.type !== "paragraph" && container.type !== "table" && acceptsLines(container.type);
    let started = false;
    while (!matchedLeaf) {
      this.findNextNonspace();
      if (!this.indented && !reMaybeSpecial.test(line.slice(this.nextNonspace))) {
        this.advanceNextNonspace();
        break;
      }
      const result = this.tryStart(container);
      if (result === 0) {
        this.advanceNextNonspace();
        break;
      }
      container = this.tip;
      if (result === 2) matchedLeaf = started = true;
    }

    if (!this.allClosed && !this.blank && this.tip.type === "paragraph") {
      this.addLine();
    } else {
      this.closeUnmatchedBlocks();
      const type = container.type;
      if (acceptsLines(type)) {
        // A table's delimiter row and a math block's opening `$$` are not content.
        if (!(started && (type === "table" || type === "math"))) this.addLine();
        if (
          type === "html" &&
          container.htmlType! >= 1 &&
          container.htmlType! <= 5 &&
          reHtmlBlockClose[container.htmlType!]?.test(line.slice(this.offset))
        ) {
          this.finalize(container, this.lineNumber);
        }
      } else if (this.offset < line.length && !this.blank) {
        this.addChild("paragraph");
        this.advanceNextNonspace();
        this.addLine();
      }
    }
  }

  finalize(block: BNode, lineNumber: number) {
    const above = block.parent;
    block.open = false;
    block.endLine = lineNumber;
    switch (block.type) {
      case "paragraph": {
        let consumed: number;
        while (
          block.content.charAt(0) === "[" &&
          (consumed = parseReference(block.content, this.refmap))
        ) {
          block.content = block.content.slice(consumed);
        }
        if (!reNonSpace.test(block.content)) {
          const siblings = block.parent!.children;
          siblings.splice(siblings.indexOf(block), 1);
        }
        break;
      }
      case "code":
        if (!block.fenced) {
          const lines = block.content.split("\n");
          while (lines.length && /^[ \t]*$/.test(lines[lines.length - 1] ?? "")) lines.pop();
          block.content = lines.join("\n") + "\n";
          block.endLine = block.startLine + lines.length - 1;
        } else {
          const newline = block.content.indexOf("\n");
          block.info = block.content.slice(0, newline).trim();
          block.content = block.content.slice(newline + 1);
        }
        break;
      case "item": {
        const last = block.children[block.children.length - 1];
        block.endLine = last ? last.endLine : block.startLine;
        break;
      }
      case "list": {
        const data = block.listData!;
        for (let index = 0; index < block.children.length && data.tight; index++) {
          const item = block.children[index];
          if (!item) continue;
          const next = block.children[index + 1];
          if (next && item.endLine !== next.startLine - 1) data.tight = false;
          for (let sub = 0; sub < item.children.length - 1; sub++) {
            const currSub = item.children[sub];
            const nextSub = item.children[sub + 1];
            if (currSub && nextSub && currSub.endLine !== nextSub.startLine - 1) {
              data.tight = false;
              break;
            }
          }
        }
        const lastItem = block.children[block.children.length - 1];
        if (lastItem) block.endLine = lastItem.endLine;
        break;
      }
      case "blockquote":
      case "document":
      case "heading":
      case "html":
      case "math":
      case "table":
      case "thematicBreak":
        break;
      case "footnote": {
        const label = normalizeLabel(block.label!);
        if (!this.footnotes.has(label)) this.footnotes.set(label, block);
        const siblings = block.parent!.children;
        siblings.splice(siblings.indexOf(block), 1);
        break;
      }
    }
    if (above) this.tip = above;
  }
}

function listsMatch(a: ListData, b: ListData) {
  return a.type === b.type && a.delimiter === b.delimiter && a.bulletChar === b.bulletChar;
}

// ---------------------------------------------------------------------------------------------
// Inline structure

interface INode {
  type:
    | "text"
    | "softbreak"
    | "hardbreak"
    | "code"
    | "emphasis"
    | "strong"
    | "delete"
    | "link"
    | "image"
    | "math"
    | "footnoteRef"
    | "root";
  value: string;
  href?: string;
  title?: string;
  display?: boolean;
  label?: string;
  /** A link the text itself made, which a link around it shows as plain text. */
  literal?: boolean;
  parent: INode | null;
  prev: INode | null;
  next: INode | null;
  first: INode | null;
  last: INode | null;
}
const inode = (type: INode["type"], value = ""): INode => ({
  type,
  value,
  parent: null,
  prev: null,
  next: null,
  first: null,
  last: null,
});
function appendChild(parent: INode, child: INode) {
  unlink(child);
  child.parent = parent;
  if (parent.last) {
    parent.last.next = child;
    child.prev = parent.last;
    parent.last = child;
  } else {
    parent.first = child;
    parent.last = child;
  }
}
function insertAfter(sibling: INode, child: INode) {
  unlink(child);
  child.next = sibling.next;
  if (child.next) child.next.prev = child;
  child.prev = sibling;
  sibling.next = child;
  child.parent = sibling.parent;
  if (!child.next && child.parent) child.parent.last = child;
}
function unlink(child: INode) {
  if (child.prev) child.prev.next = child.next;
  else if (child.parent) child.parent.first = child.next;
  if (child.next) child.next.prev = child.prev;
  else if (child.parent) child.parent.last = child.prev;
  child.parent = child.prev = child.next = null;
}

interface Delimiter {
  cc: string;
  numdelims: number;
  origdelims: number;
  node: INode;
  previous: Delimiter | null;
  next: Delimiter | null;
  canOpen: boolean;
  canClose: boolean;
}
interface Bracket {
  node: INode;
  previous: Bracket | null;
  previousDelimiter: Delimiter | null;
  index: number;
  image: boolean;
  active: boolean;
  bracketAfter: boolean;
}

/** Parses a link reference definition at the start of `text`; returns the characters it used. */
function parseReference(
  text: string,
  refmap: Map<string, { destination: string; title: string }>,
): number {
  const parser = new InlineParser(refmap, new Map(), false);
  return parser.parseReference(text);
}

/** Where each scan to the end of a paragraph or line already failed, so it never runs again. */
interface ScanMemo {
  /** No `$$` starts at or after this index. */
  displayMath: number;
  /** A `$` opener before this index found no closer on its line, and neither will one after it. */
  inlineMath: number;
  /** End of the current run of plain text characters. */
  textEnd: number;
  /** No closer for an HTML comment, `<?`, `<!X` or `<![CDATA[` at or after these indexes. */
  comment: number;
  instruction: number;
  declaration: number;
  cdata: number;
}
const freshMemo = (): ScanMemo => ({
  displayMath: Infinity,
  inlineMath: -1,
  textEnd: -1,
  comment: Infinity,
  instruction: Infinity,
  declaration: Infinity,
  cdata: Infinity,
});

class InlineParser {
  subject = "";
  pos = 0;
  delimiters: Delimiter | null = null;
  brackets: Bracket | null = null;
  memo = freshMemo();
  constructor(
    private refmap: Map<string, { destination: string; title: string }>,
    private footnotes: Map<string, unknown>,
    private math: boolean,
  ) {}

  match(re: RegExp): string | null {
    const found = re.exec(this.subject.slice(this.pos));
    if (!found) return null;
    this.pos += found.index + found[0].length;
    return found[0];
  }
  peek() {
    return this.subject.charAt(this.pos);
  }
  spnl() {
    this.match(reSpnl);
    return true;
  }

  parse(content: string): INode {
    const root = inode("root");
    this.subject = content.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
    this.pos = 0;
    this.delimiters = null;
    this.brackets = null;
    this.memo = freshMemo();
    while (this.pos < this.subject.length) this.parseInline(root);
    this.processEmphasis(null);
    return root;
  }

  text(parent: INode, value: string) {
    appendChild(parent, inode("text", value));
  }

  parseInline(block: INode) {
    const c = this.peek();
    if ((c === "h" || c === "w" || c === "H" || c === "W") && this.parseUrlLiteral(block)) return;
    let handled = false;
    switch (c) {
      case "\n":
        handled = this.parseNewline(block);
        break;
      case "\\":
        handled = this.parseBackslash(block);
        break;
      case "`":
        handled = this.parseBackticks(block);
        break;
      case "*":
      case "_":
      case "~":
        handled = this.handleDelim(c, block);
        break;
      case "[":
        this.pos += 1;
        this.addBracket(block, this.pos - 1, false);
        handled = true;
        break;
      case "!":
        handled = this.parseBang(block);
        break;
      case "]":
        handled = this.parseCloseBracket(block);
        break;
      case "<":
        handled = this.parseAutolink(block) || this.parseHtmlTag();
        break;
      case "&":
        handled = this.parseEntity(block);
        break;
      case "$":
        handled = this.math && this.parseMath(block);
        break;
      default:
        handled = this.parseString(block);
    }
    if (!handled) {
      this.pos += 1;
      this.text(block, c);
    }
  }

  parseString(block: INode) {
    // A run of plain text ends at the same place wherever in it a scan starts, so it is found once.
    if (this.memo.textEnd <= this.pos) {
      const run = this.math ? reTextRun : reTextRunNoMath;
      run.lastIndex = this.pos;
      this.memo.textEnd = run.test(this.subject) ? run.lastIndex : this.pos;
    }
    if (this.memo.textEnd === this.pos) return false;
    let found = this.subject.slice(this.pos, this.memo.textEnd);
    this.pos = this.memo.textEnd;
    // Stop before a URL literal, so its own `_`, `*` and `~` never pair with emphasis outside it.
    reUrlStart.lastIndex = 1;
    let start: RegExpExecArray | null;
    while ((start = reUrlStart.exec(found))) {
      const prev = found[start.index - 1];
      if (prev !== undefined && urlBoundary.test(prev)) {
        this.pos -= found.length - start.index;
        found = found.slice(0, start.index);
        break;
      }
    }
    this.text(block, found);
    return true;
  }

  /** A GFM literal autolink: `www.` or `http(s)://` after a space, `*`, `_`, `~` or `(`. */
  parseUrlLiteral(block: INode) {
    const before = this.pos ? this.subject[this.pos - 1] : "";
    if (before && !urlBoundary.test(before)) return false;
    // The domain is short; checking it first keeps an invalid one from scanning to the next space.
    reDomainHere.lastIndex = this.pos;
    const head = reDomainHere.exec(this.subject);
    if (!head || !/[A-Za-z0-9]/.test(head[0].replace(/^(?:https?:\/\/|www\.)/i, ""))) return false;
    const found = reUrlLiteral.exec(this.subject.slice(this.pos));
    if (!found) return false;
    const text = trimAutolink(found[0]);
    const domain = reDomain.exec(text);
    if (!domain || !/[A-Za-z0-9]/.test(domain[0].replace(/^(?:https?:\/\/|www\.)/i, "")))
      return false;
    const link = inode("link");
    link.href = normalizeUri(/^www\./i.test(text) ? "http://" + text : text);
    link.literal = true;
    appendChild(link, inode("text", text));
    appendChild(block, link);
    this.pos += text.length;
    return true;
  }

  parseNewline(block: INode) {
    this.pos += 1;
    const last = block.last;
    if (last && last.type === "text" && last.value.endsWith(" ")) {
      const hard = last.value[last.value.length - 2] === " ";
      last.value = last.value.replace(reFinalSpace, "");
      appendChild(block, inode(hard ? "hardbreak" : "softbreak"));
    } else appendChild(block, inode("softbreak"));
    this.match(reInitialSpace);
    return true;
  }

  parseBackslash(block: INode) {
    this.pos += 1;
    const next = this.peek();
    if (next === "\n") {
      this.pos += 1;
      appendChild(block, inode("hardbreak"));
    } else if (reEscapable.test(next)) {
      this.text(block, next);
      this.pos += 1;
    } else this.text(block, "\\");
    return true;
  }

  parseBackticks(block: INode) {
    const ticks = this.match(/^`+/);
    if (!ticks) return false;
    const afterOpen = this.pos;
    const closer = /`+/g;
    closer.lastIndex = afterOpen;
    let found: RegExpExecArray | null;
    while ((found = closer.exec(this.subject))) {
      if (found[0] === ticks) {
        let contents = this.subject.slice(afterOpen, found.index).replace(/\n/g, " ");
        if (
          contents.length > 0 &&
          /[^ ]/.test(contents) &&
          contents[0] === " " &&
          contents[contents.length - 1] === " "
        )
          contents = contents.slice(1, -1);
        this.pos = found.index + found[0].length;
        appendChild(block, inode("code", contents));
        return true;
      }
    }
    this.pos = afterOpen;
    this.text(block, ticks);
    return true;
  }

  /** `$…$` or `$$…$$`. A single `$` needs TeX against it on both sides and no digit after it. */
  parseMath(block: INode) {
    const subject = this.subject;
    const start = this.pos;
    if (subject.startsWith("$$", start)) {
      const end = start + 2 >= this.memo.displayMath ? -1 : subject.indexOf("$$", start + 2);
      if (end < 0) this.memo.displayMath = start + 2;
      if (end < 0 || !subject.slice(start + 2, end).trim()) return false;
      const math = inode("math", subject.slice(start + 2, end).trim());
      math.display = true;
      appendChild(block, math);
      this.pos = end + 2;
      return true;
    }
    const after = subject.charAt(start + 1);
    if (!after || /\s|\$/.test(after)) return false;
    // Whether a `$` closes does not depend on where its opener was, and the escapes a scan skips
    // agree once it passes this opener; so after one scan fails, every opener up to its end fails.
    if (start < this.memo.inlineMath) return false;
    for (let index = start + 1; index <= subject.length; index++) {
      const c = subject[index];
      if (c === "\n" || c === undefined) {
        this.memo.inlineMath = index;
        return false;
      }
      if (c === "\\") {
        index++;
        continue;
      }
      if (c !== "$") continue;
      const before = subject[index - 1] ?? "";
      const next = subject.charAt(index + 1);
      if (/\s/.test(before) || /[0-9]/.test(next) || next === "$") continue;
      const math = inode("math", subject.slice(start + 1, index));
      math.display = false;
      appendChild(block, math);
      this.pos = index + 1;
      return true;
    }
    return false;
  }

  scanDelims(cc: string) {
    let numdelims = 0;
    const startpos = this.pos;
    while (this.peek() === cc) {
      numdelims++;
      this.pos++;
    }
    if (numdelims === 0) return null;
    const before = startpos === 0 ? "\n" : previousChar(this.subject, startpos);
    const afterChar = this.peek() === "" ? "\n" : nextChar(this.subject, this.pos);
    const afterWhitespace = reUnicodeWhitespace.test(afterChar);
    const afterPunctuation = rePunctuation.test(afterChar);
    const beforeWhitespace = reUnicodeWhitespace.test(before);
    const beforePunctuation = rePunctuation.test(before);
    const leftFlanking =
      !afterWhitespace && (!afterPunctuation || beforeWhitespace || beforePunctuation);
    const rightFlanking =
      !beforeWhitespace && (!beforePunctuation || afterWhitespace || afterPunctuation);
    let canOpen: boolean, canClose: boolean;
    if (cc === "_") {
      canOpen = leftFlanking && (!rightFlanking || beforePunctuation);
      canClose = rightFlanking && (!leftFlanking || afterPunctuation);
    } else {
      canOpen = leftFlanking;
      canClose = rightFlanking;
    }
    this.pos = startpos;
    return { numdelims, canOpen, canClose };
  }

  handleDelim(cc: string, block: INode) {
    const result = this.scanDelims(cc);
    if (!result) return false;
    const { numdelims } = result;
    const startpos = this.pos;
    this.pos += numdelims;
    const node = inode("text", this.subject.slice(startpos, this.pos));
    appendChild(block, node);
    if ((result.canOpen || result.canClose) && (cc !== "~" || numdelims <= 2)) {
      this.delimiters = {
        cc,
        numdelims,
        origdelims: numdelims,
        node,
        previous: this.delimiters,
        next: null,
        canOpen: result.canOpen,
        canClose: result.canClose,
      };
      if (this.delimiters.previous) this.delimiters.previous.next = this.delimiters;
    }
    return true;
  }

  removeDelimiter(delim: Delimiter) {
    if (delim.previous) delim.previous.next = delim.next;
    if (delim.next) delim.next.previous = delim.previous;
    else this.delimiters = delim.previous;
  }

  processEmphasis(stackBottom: Delimiter | null) {
    const openersBottom = Array.from({ length: 16 }, (): Delimiter | null => stackBottom);
    let closer = this.delimiters;
    while (closer !== null && closer.previous !== stackBottom) closer = closer.previous;
    while (closer !== null) {
      if (!closer.canClose) {
        closer = closer.next;
        continue;
      }
      const cc = closer.cc;
      const bottomIndex =
        cc === "~"
          ? 14 + (closer.origdelims === 2 ? 1 : 0)
          : (cc === "_" ? 2 : 8) + (closer.canOpen ? 3 : 0) + (closer.origdelims % 3);
      let opener = closer.previous;
      let found = false;
      while (opener !== null && opener !== stackBottom && opener !== openersBottom[bottomIndex]) {
        if (cc === "~") {
          if (opener.cc === "~" && opener.canOpen && opener.origdelims === closer.origdelims) {
            found = true;
            break;
          }
        } else {
          const oddMatch =
            (closer.canOpen || opener.canClose) &&
            closer.origdelims % 3 !== 0 &&
            (opener.origdelims + closer.origdelims) % 3 === 0;
          if (opener.cc === cc && opener.canOpen && !oddMatch) {
            found = true;
            break;
          }
        }
        opener = opener.previous;
      }
      const oldCloser = closer;
      if (!found || !opener) {
        closer = closer.next;
        openersBottom[bottomIndex] = oldCloser.previous;
        if (!oldCloser.canOpen) this.removeDelimiter(oldCloser);
        continue;
      }
      const used =
        cc === "~" ? closer.numdelims : closer.numdelims >= 2 && opener.numdelims >= 2 ? 2 : 1;
      const openerNode = opener.node;
      const closerNode = closer.node;
      opener.numdelims -= used;
      closer.numdelims -= used;
      openerNode.value = openerNode.value.slice(0, openerNode.value.length - used);
      closerNode.value = closerNode.value.slice(0, closerNode.value.length - used);
      const wrapper = inode(cc === "~" ? "delete" : used === 1 ? "emphasis" : "strong");
      // Its markers, should it nest too deep to show and read as literal text.
      wrapper.value = cc.repeat(used);
      let tmp = openerNode.next;
      while (tmp && tmp !== closerNode) {
        const next = tmp.next;
        appendChild(wrapper, tmp);
        tmp = next;
      }
      insertAfter(openerNode, wrapper);
      // Remove the delimiters between opener and closer.
      if (closer.previous !== opener) {
        opener.next = closer;
        closer.previous = opener;
      }
      if (opener.numdelims === 0) {
        unlink(openerNode);
        this.removeDelimiter(opener);
      }
      if (closer.numdelims === 0) {
        unlink(closerNode);
        const next = closer.next;
        this.removeDelimiter(closer);
        closer = next;
      }
    }
    while (this.delimiters !== null && this.delimiters !== stackBottom)
      this.removeDelimiter(this.delimiters);
  }

  addBracket(block: INode, index: number, image: boolean) {
    const node = inode("text", image ? "![" : "[");
    appendChild(block, node);
    if (this.brackets) this.brackets.bracketAfter = true;
    this.brackets = {
      node,
      previous: this.brackets,
      previousDelimiter: this.delimiters,
      index,
      image,
      active: true,
      bracketAfter: false,
    };
  }
  removeBracket() {
    if (this.brackets) this.brackets = this.brackets.previous;
  }

  parseBang(block: INode) {
    const start = this.pos;
    this.pos += 1;
    if (this.peek() === "[") {
      this.pos += 1;
      this.addBracket(block, start + 1, true);
    } else this.text(block, "!");
    return true;
  }

  parseLinkLabel(): number {
    const found = this.match(reLinkLabel);
    return found === null || found.length > 1001 ? 0 : found.length;
  }

  parseLinkDestination(): string | null {
    const braces = this.match(reLinkDestinationBraces);
    if (braces !== null) return normalizeUri(unescapeString(braces.slice(1, -1)));
    if (this.peek() === "<") return null;
    const subject = this.subject;
    const start = this.pos;
    let pos = start;
    let open = 0;
    while (pos < subject.length) {
      const code = subject.charCodeAt(pos);
      if (code === 92 && reEscapable.test(subject.charAt(pos + 1))) pos += 2;
      else if (code === 40) {
        // CommonMark lets parsers bound this; without a bound, every unclosed `[a](b` rescans the rest.
        if (open >= MAX_LINK_PARENS) return null;
        pos += 1;
        open += 1;
      } else if (code === 41) {
        if (open < 1) break;
        pos += 1;
        open -= 1;
      } else if (code <= 0x20) break; // ASCII whitespace and control characters
      else pos += 1;
    }
    this.pos = pos;
    if (pos === start && subject.charAt(pos) !== ")") return null;
    if (open !== 0) return null;
    return normalizeUri(unescapeString(this.subject.slice(start, this.pos)));
  }

  parseLinkTitle(): string | null {
    const title = this.match(reLinkTitle);
    return title === null ? null : unescapeString(title.slice(1, -1));
  }

  parseCloseBracket(block: INode) {
    this.pos += 1;
    const startpos = this.pos;
    let opener = this.brackets;
    if (!opener) {
      this.text(block, "]");
      return true;
    }
    if (!opener.active) {
      this.text(block, "]");
      this.removeBracket();
      return true;
    }
    const image = opener.image;
    const savepos = this.pos;
    let dest: string | null = null;
    let title: string | null = null;
    let matched = false;
    if (this.peek() === "(") {
      this.pos++;
      if (
        this.spnl() &&
        (dest = this.parseLinkDestination()) !== null &&
        this.spnl() &&
        ((reWhitespaceChar.test(this.subject.charAt(this.pos - 1)) &&
          (title = this.parseLinkTitle())) ||
          true) &&
        this.spnl() &&
        this.peek() === ")"
      ) {
        this.pos += 1;
        matched = true;
      } else this.pos = savepos;
    }
    let footnote: string | undefined;
    if (!matched) {
      const beforeLabel = this.pos;
      const n = this.parseLinkLabel();
      let reflabel: string | undefined;
      if (n > 2) reflabel = this.subject.slice(beforeLabel, beforeLabel + n);
      else if (!opener.bracketAfter) reflabel = this.subject.slice(opener.index, startpos);
      if (n === 0) this.pos = savepos;
      if (reflabel) {
        const own = this.subject.slice(opener.index, startpos);
        if (
          !image &&
          n === 0 &&
          /^\[\^[^\]\s\\]+\]$/.test(own) &&
          this.footnotes.has(normalizeLabel(own))
        ) {
          footnote = normalizeLabel(own);
        } else if (!reflabel.startsWith("[^")) {
          const link = this.refmap.get(normalizeLabel(reflabel));
          if (link) {
            dest = link.destination;
            title = link.title;
            matched = true;
          }
        }
      }
    }
    if (footnote !== undefined) {
      const ref = inode("footnoteRef");
      ref.label = footnote;
      // The label's own text is not shown; it moves out of the way while its delimiters resolve.
      const label = inode("root");
      let tmp = opener.node.next;
      while (tmp) {
        const next = tmp.next;
        appendChild(label, tmp);
        tmp = next;
      }
      appendChild(block, ref);
      this.processEmphasis(opener.previousDelimiter);
      this.removeBracket();
      unlink(opener.node);
      return true;
    }
    if (matched) {
      const link = inode(image ? "image" : "link");
      link.href = dest ?? "";
      if (title) link.title = title;
      let tmp = opener.node.next;
      while (tmp) {
        const next = tmp.next;
        appendChild(link, tmp);
        tmp = next;
      }
      appendChild(block, link);
      this.processEmphasis(opener.previousDelimiter);
      this.removeBracket();
      unlink(opener.node);
      if (!image) {
        opener = this.brackets;
        while (opener) {
          if (!opener.image) {
            if (!opener.active) break;
            opener.active = false;
          }
          opener = opener.previous;
        }
      }
      return true;
    }
    this.removeBracket();
    this.pos = startpos;
    this.text(block, "]");
    return true;
  }

  parseAutolink(block: INode) {
    let found: string | null;
    if ((found = this.match(reEmailAutolink))) {
      const address = found.slice(1, -1);
      const link = inode("link");
      link.href = normalizeUri("mailto:" + address);
      appendChild(link, inode("text", address));
      appendChild(block, link);
      return true;
    }
    if ((found = this.match(reAutolink))) {
      const address = found.slice(1, -1);
      const link = inode("link");
      link.href = normalizeUri(address);
      appendChild(link, inode("text", address));
      appendChild(block, link);
      return true;
    }
    return false;
  }

  /** Raw inline HTML is recognized so it can be dropped: replies never render it. */
  parseHtmlTag() {
    const subject = this.subject;
    const pos = this.pos;
    if (subject.startsWith("<!--", pos)) {
      if (subject.startsWith("<!-->", pos)) return this.skip(5);
      if (subject.startsWith("<!--->", pos)) return this.skip(6);
      return this.skipPast("comment", "-->", pos + 4);
    }
    if (subject.startsWith("<?", pos)) return this.skipPast("instruction", "?>", pos + 2);
    if (subject.slice(pos, pos + 9).toUpperCase() === "<![CDATA[")
      return this.skipPast("cdata", "]]>", pos + 9);
    if (subject.startsWith("<!", pos) && /[A-Za-z]/.test(subject.charAt(pos + 2)))
      return this.skipPast("declaration", ">", pos + 3);
    return this.match(reHtmlTag) !== null;
  }
  skip(count: number) {
    this.pos += count;
    return true;
  }
  /** Moves past the first `closer` at or after `from`, remembering when there is none. */
  skipPast(
    kind: "comment" | "instruction" | "declaration" | "cdata",
    closer: string,
    from: number,
  ) {
    const end = from >= this.memo[kind] ? -1 : this.subject.indexOf(closer, from);
    if (end < 0) {
      this.memo[kind] = Math.min(this.memo[kind], from);
      return false;
    }
    this.pos = end + closer.length;
    return true;
  }

  parseEntity(block: INode) {
    const found = this.match(reEntityHere);
    if (!found) return false;
    this.text(block, decodeEntity(found));
    return true;
  }

  parseReference(text: string): number {
    this.subject = text;
    this.pos = 0;
    this.memo = freshMemo();
    const startpos = this.pos;
    const labelLength = this.parseLinkLabel();
    if (labelLength === 0) return 0;
    const rawlabel = this.subject.slice(0, labelLength);
    if (this.peek() !== ":") return 0;
    this.pos++;
    this.spnl();
    const dest = this.parseLinkDestination();
    if (dest === null) return 0;
    const beforeTitle = this.pos;
    this.spnl();
    let title: string | null = null;
    if (this.pos !== beforeTitle) title = this.parseLinkTitle();
    if (title === null) {
      title = "";
      this.pos = beforeTitle;
    }
    let atLineEnd = true;
    if (this.match(reSpaceAtEndOfLine) === null) {
      if (title === "") atLineEnd = false;
      else {
        title = "";
        this.pos = beforeTitle;
        atLineEnd = this.match(reSpaceAtEndOfLine) !== null;
      }
    }
    if (!atLineEnd) return 0;
    const label = normalizeLabel(rawlabel);
    if (label === "" || rawlabel.startsWith("[^")) {
      this.pos = startpos;
      return 0;
    }
    if (!this.refmap.has(label)) this.refmap.set(label, { destination: dest, title });
    return this.pos - startpos;
  }
}

function previousChar(subject: string, index: number) {
  const code = subject.charCodeAt(index - 1);
  if (code >= 0xdc00 && code <= 0xdfff && index >= 2) return subject.slice(index - 2, index);
  return subject.charAt(index - 1);
}
function nextChar(subject: string, index: number) {
  const point = subject.codePointAt(index);
  return point === undefined ? "\n" : String.fromCodePoint(point);
}

// ---------------------------------------------------------------------------------------------
// GFM autolink literals: www., http(s):// and email addresses in plain text.

const reEmailLiteral = /(^|[^\w.+@/-])([A-Za-z0-9._+-]+@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+)/g;
const reUrlLiteral = /^(?:https?:\/\/|www\.)[^\s<]*/i;
const reUrlStart = /https?:\/\/|www\./gi;
const urlBoundary = /[\s*_~(]/;
const reDomain = /^(?:https?:\/\/|www\.)[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/i;
const reDomainHere = /(?:https?:\/\/|www\.)[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/iy;
const reTextRun = /[^\n`[\]\\!<&*_~$]+/y;
const reTextRunNoMath = /[^\n`[\]\\!<&*_~]+/y;

function trimAutolink(url: string): string {
  // Counted once and kept current, so a long tail of `)` or entities trims in linear time.
  let open = 0,
    close = 0;
  for (let index = 0; index < url.length; index++) {
    const code = url.charCodeAt(index);
    if (code === 40) open++;
    else if (code === 41) close++;
  }
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    if (last && "?!.,:*_~'\"".includes(last)) {
      end--;
      continue;
    }
    if (last === ")" && close > open) {
      end--;
      close--;
      continue;
    }
    if (last === ";") {
      // A trailing entity reference, `&name;`, is not part of the link.
      let amp = end - 2;
      while (amp >= 0 && asciiAlphanumeric(url.charCodeAt(amp))) amp--;
      if (amp >= 0 && amp < end - 2 && url[amp] === "&") {
        end = amp;
        continue;
      }
    }
    return url.slice(0, end);
  }
}

/** GFM literal email autolinks in plain text; URL literals are links already. */
function autolinkEmails(value: string): Inline[] | null {
  if (!value.includes("@")) return null;
  const parts: Inline[] = [];
  let last = 0;
  reEmailLiteral.lastIndex = 0;
  let found: RegExpExecArray | null;
  while ((found = reEmailLiteral.exec(value))) {
    const text = found[2];
    const prefix = found[1];
    if (text === undefined || prefix === undefined || /[-_.]$/.test(text)) continue;
    const start = found.index + prefix.length;
    if (start > last) parts.push({ type: "text", value: value.slice(last, start) });
    parts.push({
      type: "link",
      href: normalizeUri("mailto:" + text),
      children: [{ type: "text", value: text }],
    });
    last = start + text.length;
  }
  if (!parts.length) return null;
  if (last < value.length) parts.push({ type: "text", value: value.slice(last) });
  return parts;
}

// ---------------------------------------------------------------------------------------------
// Conversion to the public tree

/**
 * Inline content as the Markdown it came from, closely enough to read: what a span nested past
 * `MAX_NESTING` shows. It walks with its own stack, as anything this deep must.
 */
function literalSource(parent: INode): string {
  let text = "";
  const stack: (INode | string)[] = [];
  const pushChildren = (node: INode) => {
    for (let child = node.last; child; child = child.prev) stack.push(child);
  };
  pushChildren(parent);
  while (stack.length) {
    const item = stack.pop()!;
    if (typeof item === "string") {
      text += item;
      continue;
    }
    switch (item.type) {
      case "text":
        text += item.value;
        break;
      case "softbreak":
      case "hardbreak":
        text += "\n";
        break;
      case "code":
        text += "`" + item.value + "`";
        break;
      case "math":
        text += item.display ? `$$${item.value}$$` : `$${item.value}$`;
        break;
      case "emphasis":
      case "strong":
      case "delete":
        text += item.value;
        stack.push(item.value);
        pushChildren(item);
        break;
      case "link":
      case "image":
        text += item.type === "image" ? "![" : "[";
        stack.push(`](${item.href ?? ""})`);
        pushChildren(item);
        break;
      case "footnoteRef":
      case "root":
        break;
    }
  }
  return text;
}

class Converter {
  inline: InlineParser;
  footnoteOrder: string[] = [];
  footnoteIndex = new Map<string, number>();
  constructor(private parser: BlockParser) {
    this.inline = new InlineParser(parser.refmap, parser.footnotes, parser.math);
  }

  inlines(content: string): Inline[] {
    return this.children(this.inline.parse(content), false);
  }

  children(parent: INode, inLink: boolean, depth = 0): Inline[] {
    if (depth >= MAX_NESTING) return [{ type: "text", value: literalSource(parent) }];
    const result: Inline[] = [];
    for (let child = parent.first; child; child = child.next) {
      switch (child.type) {
        case "text": {
          if (!child.value) break;
          const previous = result[result.length - 1];
          if (previous?.type === "text") previous.value += child.value;
          else result.push({ type: "text", value: child.value });
          break;
        }
        case "softbreak":
        case "hardbreak":
          result.push({ type: child.type });
          break;
        case "code":
          result.push({ type: "code", value: child.value });
          break;
        case "math":
          result.push({ type: "math", value: child.value, display: !!child.display });
          break;
        case "emphasis":
        case "strong":
        case "delete":
          result.push({ type: child.type, children: this.children(child, inLink, depth + 1) });
          break;
        case "root":
          break;
        case "link":
          if (inLink && child.literal) {
            result.push(...this.children(child, true, depth + 1));
            break;
          }
          result.push({
            type: "link",
            href: child.href ?? "",
            ...(child.title ? { title: child.title } : {}),
            children: this.children(child, true, depth + 1),
          });
          break;
        case "image":
          result.push({
            type: "image",
            src: child.href ?? "",
            ...(child.title ? { title: child.title } : {}),
            alt: plainText(this.children(child, true, depth + 1)),
          });
          break;
        case "footnoteRef": {
          let index = this.footnoteIndex.get(child.label!);
          if (index === undefined) {
            index = this.footnoteOrder.push(child.label!) - 1;
            this.footnoteIndex.set(child.label!, index);
          }
          result.push({ type: "footnoteRef", index: index + 1 });
          break;
        }
      }
    }
    if (inLink) return result;
    return result.flatMap((part) =>
      part.type === "text" ? (autolinkEmails(part.value) ?? [part]) : [part],
    );
  }

  blocks(parent: BNode): Block[] {
    const result: Block[] = [];
    for (const child of parent.children) {
      const block = this.block(child);
      if (block) result.push(block);
    }
    return result;
  }

  block(block: BNode): Block | null {
    switch (block.type) {
      case "paragraph":
        return { type: "paragraph", children: this.inlines(block.content) };
      case "heading":
        return { type: "heading", level: block.level!, children: this.inlines(block.content) };
      case "thematicBreak":
        return { type: "thematicBreak" };
      case "code": {
        const info = block.info ?? "";
        return {
          type: "code",
          info,
          lang: unescapeString(info.split(/[ \t]/)[0] ?? ""),
          value: block.content,
          fenced: !!block.fenced,
          closed: !!block.closed,
          indent: block.fenceOffset ?? 0,
        };
      }
      case "math":
        return { type: "math", value: block.content.replace(/\n$/, ""), closed: !!block.closed };
      case "html":
        return null;
      case "blockquote":
        return { type: "blockquote", children: this.blocks(block) };
      case "list": {
        const data = block.listData!;
        return {
          type: "list",
          ordered: data.type === "ordered",
          start: data.start,
          tight: data.tight,
          items: block.children.map((item) => this.item(item)),
        };
      }
      case "table": {
        const width = block.align!.length;
        const rows = block.content
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => {
            const cells = splitTableRow(line).slice(0, width);
            while (cells.length < width) cells.push("");
            return cells.map((cell) => this.inlines(cell));
          });
        return {
          type: "table",
          align: block.align!,
          head: block.head!.map((cell) => this.inlines(cell)),
          rows,
        };
      }
      case "document":
      case "footnote":
      case "item":
        return null;
    }
  }

  item(item: BNode): ListItem {
    let checked: boolean | null = null;
    const first = item.children[0];
    if (first?.type === "paragraph") {
      const marker = reTaskMarker.exec(first.content);
      if (marker) {
        checked = marker[1] !== " ";
        first.content = first.content.slice(marker[0].length);
      }
    }
    return { checked, children: this.blocks(item) };
  }

  footnotes(): Block | null {
    if (!this.footnoteOrder.length) return null;
    const items: Block[][] = [];
    for (let index = 0; index < this.footnoteOrder.length; index++) {
      const label = this.footnoteOrder[index];
      if (label === undefined) continue;
      const footnote = this.parser.footnotes.get(label);
      if (footnote) items.push(this.blocks(footnote));
    }
    return { type: "footnotes", items };
  }
}

/** The text a reader sees in inline content, as an image's alt text uses it. */
export function plainText(children: Inline[]): string {
  let text = "";
  for (const child of children) {
    switch (child.type) {
      case "text":
      case "code":
        text += child.value;
        break;
      case "math":
        text += child.value;
        break;
      case "softbreak":
      case "hardbreak":
        text += "\n";
        break;
      case "image":
        text += child.alt;
        break;
      case "footnoteRef":
        text += String(child.index);
        break;
      case "emphasis":
      case "strong":
      case "delete":
      case "link":
        text += plainText(child.children);
        break;
    }
  }
  return text;
}

/** Parses a reply into its top-level blocks; footnotes, if any are used, come last. */
export function parseMarkdown(text: string, options: ParseOptions = {}): Block[] {
  const parser = new BlockParser(options);
  const doc = parser.parse(text);
  const converter = new Converter(parser);
  const blocks = converter.blocks(doc);
  const footnotes = converter.footnotes();
  if (footnotes) blocks.push(footnotes);
  return blocks;
}
