import {
  Children,
  Fragment,
  createContext,
  createElement,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { parseReplyDocument, replyCardsFromText } from "../shared/reply-cards";
import { ReplyCards } from "./ReplyCards";
import { parseInlineDocument } from "../shared/inline-ui";
import { InlineUi } from "./InlineUi";
import { tableRows, tableToCsv, tableToMarkdown } from "./table-export";
import { streamingHoldBack } from "./streaming-hold-back";
import { graphemeCut, useRevealed } from "./streaming-reveal";
import { observeResize } from "../lib/observers";
import "./message-markdown.css";

type Highlighter = typeof import("./code-highlight");
let highlighter: Highlighter | undefined;
let highlighterLoad: Promise<Highlighter> | undefined;
const loadHighlighter = () =>
  (highlighterLoad ??= import("./code-highlight")
    .then((module) => (highlighter = module))
    .catch((error) => {
      // Allow subsequent code blocks to retry after a transient network or deploy error.
      highlighterLoad = undefined;
      throw error;
    }));
/** Resets the cached highlighter module between test files in shared workers. */
export function resetHighlighterForTest() {
  highlighter = undefined;
  highlighterLoad = undefined;
}

interface ReplyContextValue {
  text: string;
  inlineUi?: boolean;
  actionableIds: Set<string>;
  botId?: string;
  messageId?: string;
  userId?: string;
  unavailable?: boolean;
}
const ReplyContext = createContext<ReplyContextValue | null>(null);
function MessagePre({
  children,
  node,
}: {
  children?: ReactNode;
  node?: { position?: { start: { offset?: number }; end: { offset?: number } } };
}) {
  const context = useContext(ReplyContext);
  const child = Children.toArray(children)[0];
  if (!isValidElement<{ children?: ReactNode; className?: string }>(child))
    return <pre>{children}</pre>;
  const code = Children.toArray(child.props.children)
    .map((part) => (typeof part === "string" || typeof part === "number" ? String(part) : ""))
    .join("");
  const language = child.props.className?.match(/(?:^|\s)language-(\S+)/)?.[1];
  // A streaming fence can contain valid JSON before its closing fence arrives.
  const raw = context?.text.slice(node?.position?.start.offset, node?.position?.end.offset) || "";
  const fences = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*\n {0,3}(`{3,}|~{3,})[ \t]*$/.exec(raw);
  const closed = fences && fences[1][0] === fences[2][0] && fences[2].length >= fences[1].length;
  const inline =
    language === "wildbots-html" && context?.inlineUi && closed ? parseInlineDocument(code) : null;
  if (inline) return <InlineUi key={code} document={inline} />;
  const document =
    language === "agent-ui" && context?.botId && context.messageId
      ? parseReplyDocument(code)
      : null;
  return document &&
    context &&
    document.cards.every((card) => context.actionableIds.has(card.id)) ? (
    <ReplyCards
      document={document}
      botId={context.botId}
      messageId={context.messageId}
      userId={context.userId}
      unavailable={context.unavailable}
    />
  ) : (
    // A finished block is keyed by its code; one still streaming keeps its node, and any selection in it.
    <CodeBlock key={closed ? code : "open"} code={code} language={language} finished={!!closed} />
  );
}

/**
 * A fenced block. It renders plain at once and gains colors when the highlighter chunk is ready; color
 * alone never changes the layout. A fence still streaming in stays plain until its closing line arrives.
 */
function CodeBlock({
  code,
  language,
  finished,
}: {
  code: string;
  language?: string;
  finished: boolean;
}) {
  // Feedback belongs to the code it copied; once a growing block changes, it no longer applies.
  const [copied, setCopied] = useState<{
    state: "idle" | "copying" | "copied" | "failed";
    code: string;
  }>({ state: "idle", code });
  const copyState = copied.code === code ? copied.state : "idle";
  const highlightable = finished && !!language;
  const [html, setHtml] = useState(() =>
    highlightable && highlighter ? highlighter.highlight(code, language!) : null,
  );
  // A finished block is keyed by its code, so a result can only ever belong to this code.
  useEffect(() => {
    if (!highlightable || html !== null) return;
    loadHighlighter().then(
      (module) => setHtml(module.highlight(code, language!)),
      () => {
        /* Plain code still reads fine. */
      },
    );
  }, [highlightable, html, code, language]);

  async function copy() {
    const text = code;
    // A copy still pending when the code changes reports nothing, since it copied the older text.
    const settle = (state: "copied" | "failed") =>
      setCopied((current) => (current.code === text ? { state, code: text } : current));
    setCopied({ state: "copying", code: text });
    try {
      await navigator.clipboard.writeText(text);
      settle("copied");
    } catch {
      settle("failed");
    }
  }

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-header">
        <span className="markdown-code-language">{language || "Code"}</span>
        <button type="button" onClick={() => void copy()} disabled={copyState === "copying"}>
          {copyState === "copying" ? "Copying…" : "Copy code"}
        </button>
      </div>
      <pre
        tabIndex={0}
        role="region"
        aria-label={language ? `${language} code block` : "Code block"}
      >
        {html ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <code>{code}</code>
        )}
      </pre>
      <span className="markdown-copy-status" role="status">
        {copyState === "copied"
          ? "Code copied."
          : copyState === "failed"
            ? "Couldn't copy. Select the code and copy it manually."
            : ""}
      </span>
    </div>
  );
}

/**
 * Whether a reply's link can open from this app. An assistant often links a file by its path on
 * the assistant's computer, such as /home/…/notes.md, which here would only open this app again.
 */
export function openableHref(href: string | undefined): href is string {
  if (!href) return false;
  // Web addresses, including protocol-relative ones, and in-page anchors.
  if (/^(?:https?:|mailto:|tel:|\/\/|#)/i.test(href)) return true;
  // This app's own destinations, such as /?view=today, and its signed files.
  return href === "/" || /^\/?[?#]/.test(href) || isSignedFilePath(href);
}

const FILE_BASE = "https://app.invalid";
/** Whether `href` resolves, after dot-segment and percent-decoding, to a path under /api/files/. */
function isSignedFilePath(href: string) {
  if (!href.startsWith("/api/files/")) return false;
  let url: URL;
  try {
    url = new URL(href, FILE_BASE);
  } catch {
    return false;
  }
  if (url.origin !== FILE_BASE || !url.pathname.startsWith("/api/files/")) return false;
  const rest = url.pathname.slice("/api/files/".length);
  if (!rest) return false;
  // A percent-escaped dot segment or separator could be reinterpreted downstream, so reject it.
  if (/%2e|%2f|%5c/i.test(rest)) return false;
  return !rest.split("/").some((segment) => segment === "." || segment === "..");
}
const localFile = "On the assistant's computer. Ask it to share the file to open it here.";

const components: Components = {
  a({ children, href, title }) {
    return openableHref(href) ? (
      href.startsWith("#") ? (
        <a href={href} title={title}>
          {children}
        </a>
      ) : (
        <a href={href} title={title} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      )
    ) : href ? (
      <span className="markdown-local-file" title={localFile}>
        {children}
      </span>
    ) : (
      <span>{children}</span>
    );
  },
  img({ src, alt, title }) {
    return typeof src === "string" && openableHref(src) ? (
      <a href={src} title={title} target="_blank" rel="noopener noreferrer">
        {alt ? `Open image: ${alt}` : "Open image"}
      </a>
    ) : (
      <span>{alt || "Image unavailable"}</span>
    );
  },
  pre: MessagePre,
  table({ children, ...props }) {
    const { node: _node, ...tableProps } = props;
    return <MarkdownTable {...tableProps}>{children}</MarkdownTable>;
  },
};

/**
 * The sides of a sideways scroller that have more to scroll to, as `data-fade` names them, or "" when
 * it all shows. Right to left, scrollLeft runs from 0 at the start to minus the overflow at the end.
 */
export function fadeSides(
  scrollLeft: number,
  overflow: number,
  direction: string,
): "" | "left" | "right" | "left right" {
  const fromLeft = direction === "rtl" ? overflow + scrollLeft : scrollLeft;
  const left = fromLeft > 1,
    right = fromLeft < overflow - 1;
  return left && right ? "left right" : left ? "left" : right ? "right" : "";
}

/** A reply's table, with copies a spreadsheet or another chat can take. */
function MarkdownTable({ children, ...props }: ComponentProps<"table">) {
  const table = useRef<HTMLTableElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState("");
  // Set on the element itself, so scrolling never re-renders the reply.
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const update = () => {
      const sides = fadeSides(
        element.scrollLeft,
        element.scrollWidth - element.clientWidth,
        getComputedStyle(element).direction,
      );
      if (sides) element.dataset.fade = sides;
      else delete element.dataset.fade;
    };
    update();
    element.addEventListener("scroll", update, { passive: true });
    // A narrower column, or a row arriving while the reply streams, changes the overflow.
    const stopScroller = observeResize(element, update);
    const stopTable = table.current ? observeResize(table.current, update) : undefined;
    return () => {
      element.removeEventListener("scroll", update);
      stopScroller();
      stopTable?.();
    };
  }, []);
  async function copy(format: "Markdown" | "CSV") {
    const rows = table.current ? tableRows(table.current) : [];
    try {
      await navigator.clipboard.writeText(
        format === "CSV" ? tableToCsv(rows) : tableToMarkdown(rows),
      );
      setStatus(`Table copied as ${format}.`);
    } catch {
      setStatus("Couldn't copy. Select the table and copy it manually.");
    }
  }
  return (
    <div className="markdown-table">
      <div className="markdown-table-frame">
        <div
          className="markdown-table-scroll"
          ref={scroller}
          tabIndex={0}
          role="region"
          aria-label="Table"
        >
          <table ref={table} {...props}>
            {children}
          </table>
        </div>
      </div>
      <div className="markdown-table-actions">
        <button type="button" onClick={() => void copy("Markdown")}>
          Copy as Markdown
        </button>
        <button type="button" onClick={() => void copy("CSV")}>
          Copy as CSV
        </button>
        <span className="markdown-copy-status" role="status">
          {status}
        </span>
      </div>
    </div>
  );
}

type MessageMarkdownProps = {
  text: string;
  botId?: string;
  messageId?: string;
  userId?: string;
  unavailable?: boolean;
  inlineUi?: boolean;
};
/** Whether a reply's prose sits in bubbles; see bubbleRuns. Classic replies render flat. */
type ReplyStyle = { bubbles?: boolean };

// Memoized because the composer re-renders the app on every keystroke, and
// re-parsing every reply in a long transcript made typing lag.
export const MessageMarkdown = memo(function MessageMarkdown({
  bubbles = false,
  ...props
}: MessageMarkdownProps & ReplyStyle) {
  const parsed = useParsedBlocks([props.text], props);
  return (
    <div className={bubbles ? "message-markdown reply-bubbles" : "message-markdown"}>
      <ReplyPieces parsed={parsed} keyed={false} bubbles={bubbles} />
    </div>
  );
});

/**
 * Whether a block can keep its parsed output: true unless something it shows changed. The message
 * ID reaches only reply cards, so a live row saved under Hermes's own ID keeps its parsed blocks
 * unless one holds a card. Every other prop changes the output.
 */
export const sameBlock = (a: MessageMarkdownProps, b: MessageMarkdownProps) =>
  a.text === b.text &&
  a.inlineUi === b.inlineUi &&
  a.botId === b.botId &&
  a.userId === b.userId &&
  a.unavailable === b.unavailable &&
  (a.messageId === b.messageId || !/agent-ui/.test(b.text));

/** What a top-level piece of a reply is: prose that reads in a bubble, any other block, or the space between. */
export type PieceKind = "prose" | "block" | "space";
/** One top-level piece of a parsed block, such as a paragraph, table or fence, in its block's context. */
export interface ReplyPiece {
  /** Unique within its block and stable while the block grows, as React Markdown keys it. */
  key: string;
  /** The element's tag, such as "p" or "table"; none for the space between elements. */
  tag?: string;
  kind: PieceKind;
  node: ReactNode;
}
const proseTags = new Set(["p", "ul", "ol", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6"]);
const remarkPlugins = [remarkGfm];
/** The hast element React Markdown passes to a component it renders, such as a table or an image. */
const tagOf = (element: ReactElement) =>
  typeof element.type === "string"
    ? element.type
    : (element.props as { node?: { tagName?: string } }).node?.tagName;
/** A paragraph that holds only images is media, not prose. */
const onlyImages = (element: ReactElement) => {
  const parts = Children.toArray((element.props as { children?: ReactNode }).children).filter(
    (part) => typeof part !== "string" || /\S/.test(part),
  );
  return parts.length > 0 && parts.every((part) => isValidElement(part) && tagOf(part) === "img");
};
/** Blocks that keep the column's full width wherever they sit. Images render as links, but keep their tag. */
const fullWidthTags = new Set(["pre", "table", "img", "hr", "video", "audio", "iframe"]);
/** Prose containers whose content can hold a full-width block, such as a fence under a list item. */
const holderTags = new Set(["ul", "ol", "blockquote"]);
const holdsFullWidth = (children: ReactNode): boolean =>
  Children.toArray(children).some(
    (part) =>
      isValidElement(part) &&
      (fullWidthTags.has(tagOf(part) ?? "") ||
        holdsFullWidth((part.props as { children?: ReactNode }).children)),
  );
/**
 * A piece is prose, and reads in a bubble, when it is a paragraph, list, quote or heading. A paragraph of
 * images alone is media, and a list or quote that holds code, a table, media or a rule anywhere inside is
 * one full-width block, as Classic shows it, so code is never squeezed into a bubble.
 * docs/native-api.md#chat-bubbles states the rule for the app.
 */
function pieceKind(node: ReactNode, tag: string | undefined): PieceKind {
  if (typeof node === "string") return /\S/.test(node) ? "prose" : "space";
  if (!isValidElement(node) || !tag || !proseTags.has(tag)) return "block";
  if (tag === "p") return onlyImages(node) ? "block" : "prose";
  return holderTags.has(tag) && holdsFullWidth((node.props as { children?: ReactNode }).children)
    ? "block"
    : "prose";
}
/**
 * One block of a reply parsed into its top-level pieces, each carrying the block's context, so a
 * piece can share a bubble with pieces of other blocks. React Markdown's `Markdown` is a plain
 * function of its options with no hooks, so calling it here yields the elements it would render.
 */
export function parseBlock({
  text,
  botId,
  messageId,
  userId,
  unavailable,
  inlineUi = false,
}: MessageMarkdownProps): ReplyPiece[] {
  const context: ReplyContextValue = {
    text,
    inlineUi,
    actionableIds: new Set(replyCardsFromText(text).map((card) => card.id)),
    botId,
    messageId,
    userId,
    unavailable,
  };
  const root = Markdown({ children: text, skipHtml: true, remarkPlugins, components });
  const children = (root.props as { children?: ReactNode }).children;
  return ([] as ReactNode[])
    .concat(children)
    .filter((node) => node !== null && node !== undefined && typeof node !== "boolean")
    .map((node, index) => {
      const element = isValidElement(node) ? node : undefined;
      const tag = element && tagOf(element);
      return {
        key: element?.key ?? `text-${index}`,
        tag,
        kind: pieceKind(node, tag),
        node: element ? createElement(ReplyContext.Provider, { value: context }, element) : node,
      };
    });
}

/**
 * Groups a reply's top-level pieces, across all its blocks, into runs: each run of consecutive prose
 * shares one bubble, and every other piece stands alone at the column's width. The space between two
 * pieces goes in a bubble only when prose follows it there, so the reply's text stays in order.
 */
export function bubbleRuns<T extends { kind: PieceKind }>(
  pieces: T[],
): { bubble: boolean; pieces: T[] }[] {
  const runs: { bubble: boolean; pieces: T[] }[] = [];
  let open: T[] | undefined,
    spaces: T[] = [];
  for (const piece of pieces) {
    if (piece.kind === "space") {
      spaces.push(piece);
      continue;
    }
    if (piece.kind === "prose" && open) open.push(...spaces, piece);
    else {
      for (const space of spaces) runs.push({ bubble: false, pieces: [space] });
      open = piece.kind === "prose" ? [piece] : undefined;
      runs.push({ bubble: !!open, pieces: open ?? [piece] });
    }
    spaces = [];
  }
  for (const space of spaces) runs.push({ bubble: false, pieces: [space] });
  return runs;
}

type Parsed = { props: MessageMarkdownProps; pieces: ReplyPiece[] };
/**
 * Each block's pieces, parsed again only when the block changed (`sameBlock`). A finished block
 * keeps its very elements while the last one grows, so React skips it, and keeps its nodes and any
 * selection in them, as it did when each block was its own memoized component.
 */
function useParsedBlocks(texts: string[], props: MessageMarkdownProps): Parsed[] {
  const kept = useRef<Parsed[]>([]);
  const { botId, messageId, userId, unavailable, inlineUi } = props;
  const parsed = texts.map((text, index) => {
    const block = { text, botId, messageId, userId, unavailable, inlineUi };
    const old = kept.current[index];
    return old && sameBlock(old.props, block) ? old : { props: block, pieces: parseBlock(block) };
  });
  useLayoutEffect(() => {
    kept.current = parsed;
  });
  return parsed;
}

/**
 * A reply's pieces in order, flat or with its prose in bubbles. Each piece is keyed by its block and
 * its own key, and a bubble by its first piece, so neither changes while the reply grows below it.
 */
function ReplyPieces({
  parsed,
  keyed,
  bubbles,
}: {
  parsed: Parsed[];
  /** Keys pieces by their block's place; false for a reply parsed whole. */
  keyed: boolean;
  bubbles: boolean;
}) {
  const pieces = parsed.flatMap(({ pieces }, block) =>
    pieces.map((piece) => ({
      ...piece,
      key: `${keyed ? block : "whole"}/${piece.key}`,
    })),
  );
  const shown = (piece: (typeof pieces)[number]) => (
    <Fragment key={piece.key}>{piece.node}</Fragment>
  );
  if (!bubbles) return pieces.map(shown);
  return bubbleRuns(pieces).map((run) =>
    run.bubble ? (
      <div className="reply-bubble" key={`bubble:${run.pieces[0].key}`}>
        {run.pieces.map(shown)}
      </div>
    ) : (
      shown(run.pieces[0])
    ),
  );
}

// A backtick fence's info string cannot hold a backtick, so a line such as ```code``` is inline code.
const fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const listItem = /^ {0,3}([-*+]|\d{1,9}[.)])([ \t]|$)/;
// CommonMark's line endings, and its blank line: one of only spaces and tabs. A no-break space is text.
const lineEnding = /\r\n|\r|\n/g;
const blank = (line: string) => /^[ \t]*$/.test(line);
// A list marker at any depth, and a fence indented past where the tracker below can see one.
const anyListItem = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const anyFence = /^[ \t]*(?:`{3,}|~{3,})/;
// A quote or list marker ahead of a line's content.
const containerMarker = String.raw`[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))`;
/**
 * Lines anywhere in a reply that the splitter cannot follow. Reply cards and inline pages are judged
 * together. A fence behind a quote or list marker is invisible to the fence tracker below, which
 * would then pair its indented closing line with the next fence and skip what lies between.
 */
const wholeReply = new RegExp(
  String.raw`^ {0,3}(?:\`{3,}|~{3,})\s*(?:agent-ui|wildbots-html)\b|^(?:${containerMarker})+[ \t]*(?:\`{3,}|~{3,})`,
  "m",
);
/**
 * Lines outside code fences that make one block depend on another. A reference-link or footnote
 * definition resolves uses anywhere in the reply; a use without one is literal text in both parses,
 * so only the definition matters. Its label may hold escaped brackets or run onto the next line,
 * so a line that opens a bracket and never closes it counts too. A line that opens an HTML block
 * may hold blank lines or fence-shaped lines that are not code. Each may sit in a quote or list
 * item; matching an indented code line or an autolink too only costs a full parse.
 */
const spansReply = new RegExp(
  String.raw`^(?:${containerMarker})*[ \t]*(?:\[(?:[^\\\]]|\\.)*(?:\]:|\\?$)|<[A-Za-z/?!])`,
);
const indent = (line: string) => {
  const space = /^[ \t]*/.exec(line)![0];
  return space.includes("\t") ? 4 : space.length;
};
/**
 * Splits a reply that is still arriving into blocks that are finished and the one still growing,
 * so each update parses only the last. Splits fall on blank lines outside code fences that are
 * followed by a line at the margin, which starts a new block, unless that line is a list item,
 * which may continue a loose list above it. Returns null when a rule spans the whole reply
 * (`wholeReply` anywhere, `spansReply` outside fences) or when a fence may close where the
 * tracker cannot see: a fence indented by up to three spaces may sit in a list item, which ends,
 * closing the fence, at a line indented less than the item's content. A fence indented four or
 * more after a list has started may open inside an item, where the tracker cannot follow it, so
 * that parses whole too. Inside a fence the other lines are code, so a code-heavy reply keeps
 * its blocks.
 */
export function streamingBlocks(text: string): string[] | null {
  if (wholeReply.test(text)) return null;
  // Each block is cut from the text itself, so its line endings stay as they arrived.
  const lines: string[] = [],
    starts: number[] = [],
    ends: number[] = [],
    blocks: string[] = [];
  let at = 0;
  for (const ending of text.matchAll(lineEnding)) {
    lines.push(text.slice(at, ending.index));
    starts.push(at);
    ends.push(ending.index);
    at = ending.index + ending[0].length;
  }
  lines.push(text.slice(at));
  starts.push(at);
  let start = 0,
    open: string | undefined,
    openIndent = 0,
    listed = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (open && !blank(line) && indent(line) < openIndent) return null;
    listed ||= anyListItem.test(line);
    if (!open && listed && indent(line) > 3 && anyFence.test(line)) return null;
    const marker = fence.exec(line)?.[1];
    if (marker) {
      if (!open) [open, openIndent] = [marker, indent(line)];
      else if (
        marker[0] === open[0] &&
        marker.length >= open.length &&
        blank(line.slice(line.indexOf(marker) + marker.length))
      )
        open = undefined;
      continue;
    }
    if (!open && spansReply.test(line)) return null;
    const next = lines[index + 1];
    if (
      open ||
      !blank(line) ||
      index === start ||
      next === undefined ||
      blank(next) ||
      /^[ \t]/.test(next) ||
      listItem.test(next)
    )
      continue;
    blocks.push(text.slice(starts[start], ends[index - 1]));
    start = index + 1;
  }
  blocks.push(text.slice(starts[start]));
  return blocks;
}

const parsed = (text: string) =>
  fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children;
const shape = (nodes: unknown[]) =>
  JSON.stringify(nodes, (key, value: unknown) => (key === "position" ? undefined : value));
/**
 * The longest saved reply whose blocks are checked against the whole parse (`blocksAgree`). The check
 * runs on the main thread the moment a reply is saved and grows with the reply. In a production
 * build in Chromium on NicolasLaptop, a reply of prose paragraphs took 22 to 24 ms at 19,949
 * characters, 28 to 29 at 24,829, 48 at 49,819 and 91 to 121 at 99,799; a reply of short
 * paragraphs, 30 to 31 ms at 19,054, 38 to 40 at 24,990, 41 to 66 at 29,918, 61 to 96 at 48,734 and
 * 125 to 130 at 98,014. Parsing the saved reply whole and rendering it took 13 to 22 ms near 20,000
 * characters, 33 to 44 near 50,000 and 46 to 66 near 100,000. At this length the check stays under
 * about 40 ms in both shapes. A longer reply parses whole, and a selection in it is lost at the save.
 */
export const MAX_CHECKED_REPLY = 25_000;
/**
 * Whether `blocks`, each parsed alone, make the same document as `text` parsed whole, as React
 * Markdown parses them. It parses the reply twice without rendering it, so it stays cheap enough to
 * run once when a streamed reply is saved: see ReplyMarkdown.
 */
export function blocksAgree(text: string, blocks: string[]): boolean {
  return shape(parsed(text)) === shape(blocks.flatMap(parsed));
}

/**
 * A reply that is still arriving. Finished blocks keep their parsed output while the last one
 * grows, so a long reply no longer re-parses from the top several times a second. A short
 * unfinished marker, link or table header at the growing end is held back until it is whole, so it
 * does not flash as raw Markdown. Without `holdBack` it renders a saved reply in the same blocks
 * from its raw text, so a row that streamed keeps its nodes when saved. `whole` parses it whole,
 * in the same container.
 */
export const StreamingMarkdown = memo(function StreamingMarkdown({
  holdBack = true,
  whole: parseWhole = false,
  bubbles = false,
  ...props
}: MessageMarkdownProps & ReplyStyle & { holdBack?: boolean; whole?: boolean }) {
  const blocks = useMemo(() => {
    const split = parseWhole ? null : streamingBlocks(props.text);
    return split && holdBack ? [...split.slice(0, -1), streamingHoldBack(split.at(-1)!)] : split;
  }, [props.text, holdBack, parseWhole]);
  const whole = useMemo(
    () => (blocks ? "" : holdBack ? streamingHoldBack(props.text) : props.text),
    [blocks, holdBack, props.text],
  );
  const parsed = useParsedBlocks(blocks ?? [whole], props);
  // One container however the reply splits, so the reply's node never changes while it streams.
  return (
    <div className={bubbles ? "message-markdown reply-bubbles" : "message-markdown"}>
      <ReplyPieces parsed={parsed} keyed={!!blocks} bubbles={bubbles} />
    </div>
  );
});

/**
 * A reply in the transcript. A live one is revealed at a steady pace (see streaming-reveal.ts),
 * then split and held back as StreamingMarkdown does. Revealing comes first so the hold-back judges
 * the end a person actually sees: a cut the reveal makes inside `**bold**` is held back like one
 * the stream made. Both keep a prefix, so the result is a prefix of what arrived. A caret follows
 * the last character while it is live.
 *
 * Once saved, the reply shows its raw text at once, with no pacing or hold-back. A row that
 * streamed keeps rendering in the same blocks, so React keeps its nodes, and any selection or
 * copy state in them, when those blocks parse to the same document as the whole reply
 * (`blocksAgree`) and the reply is short enough to check (`MAX_CHECKED_REPLY`). Otherwise it parses
 * whole, in the same container: a saved reply never shows a gap in the splitter. A reply that was never live renders as MessageMarkdown.
 */
export const ReplyMarkdown = memo(function ReplyMarkdown({
  live,
  ...props
}: MessageMarkdownProps & ReplyStyle & { live: boolean }) {
  const [streamed, setStreamed] = useState(live);
  if (live && !streamed) setStreamed(true);
  const text = useRevealed(props.text, live);
  // Checked once per saved text. A reply the splitter parses whole or in a single block needs no
  // check, and one longer than MAX_CHECKED_REPLY parses whole without it.
  const whole = useMemo(() => {
    if (live || !streamed) return false;
    if (text.length > MAX_CHECKED_REPLY) return true;
    const blocks = streamingBlocks(text);
    if (!blocks || blocks.length <= 1) return false;
    return !blocksAgree(text, blocks);
  }, [live, streamed, text]);
  if (!live && !streamed) return <MessageMarkdown {...props} />;
  return (
    <>
      <StreamingMarkdown {...props} text={text} holdBack={live} whole={whole} />
      {live && <StreamingCaret text={text} />}
    </>
  );
});

// Text a person reads in the reply, not a control's label or a status line.
const notReplyText = "button, [role=status], [aria-hidden=true], .markdown-code-header";

type Box = { left: number; right: number; top: number; bottom: number };
/** Digits run left to right even inside right-to-left text. */
const digit = /^\p{Nd}/u;
/** Letters of the scripts written right to left. */
const rightToLeft =
  /^[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}]/u;
const letter = /^\p{L}/u;
/**
 * Which edge of the reply's last grapheme is the text's logical end: its trailing edge in the
 * direction it runs. A letter's direction is its script's, wherever it sits, and a digit runs left
 * to right. Punctuation, spaces and symbols take their direction from the text around them, so
 * the browser's own layout decides: if the grapheme before it on the same line lies to its right,
 * the text runs right to left there. With nothing before it on the line, the paragraph's direction
 * decides, as it does for the browser.
 */
export function logicalEndSide(
  grapheme: string,
  last: Box,
  previous: Box | undefined,
  direction: string,
): "left" | "right" {
  if (digit.test(grapheme)) return "right";
  if (rightToLeft.test(grapheme)) return "left";
  if (letter.test(grapheme)) return "right";
  if (previous && previous.top < last.bottom && previous.bottom > last.top)
    return previous.left + previous.right > last.left + last.right ? "left" : "right";
  return direction === "rtl" ? "left" : "right";
}

/**
 * Where the caret goes once its gap and width, `reach`, are known: past the text's logical end, the
 * `side` of its `last` grapheme, unless another glyph on the line takes that room, as where Latin
 * meets Arabic with no space between, or Arabic meets a number. Then it goes past the end of the line
 * in the paragraph's direction, beyond every glyph on it, which is also where the next word goes when
 * it runs in that direction. `line` holds the boxes of the line's other glyphs; a space is not one, so
 * the caret may sit in it.
 */
export function clearEnd(
  last: Box,
  side: "left" | "right",
  line: Box[],
  direction: string,
  reach: number,
): { x: number; side: "left" | "right" } {
  const x = side === "left" ? last.left : last.right;
  const from = side === "left" ? x - reach : x,
    to = side === "left" ? x : x + reach;
  if (!line.some((glyph) => glyph.right > from + 0.5 && glyph.left < to - 0.5)) return { x, side };
  // The final grapheme counts whole: in "helloم" it is the line's end itself.
  if (direction === "rtl")
    return { x: Math.min(last.left, ...line.map((glyph) => glyph.left)), side: "left" };
  return { x: Math.max(last.right, ...line.map((glyph) => glyph.right)), side: "right" };
}

/** Any letter of a script written right to left, or a bidirectional control, anywhere in a string. */
const hasRightToLeft =
  /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const space = /\s/;
/**
 * The boxes of the words on the last grapheme's line, other than that grapheme, read back from `before`
 * in `node` through the reply's earlier text until a word lies on a line above. Words are measured
 * whole, without the spaces between them.
 */
function lineGlyphs(walker: TreeWalker, node: Text, before: number, last: Box): Box[] {
  const glyphs: Box[] = [];
  for (
    let text: Text | null = node, end = before;
    text;
    text = walker.previousNode() as Text | null, end = text?.data.length ?? 0
  ) {
    for (let start = end; end > 0; end = start) {
      while (end > 0 && space.test(text.data[end - 1])) end--;
      for (start = end; start > 0 && !space.test(text.data[start - 1]);) start--;
      if (start === end) break;
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, end);
      let above = false;
      for (const rect of range.getClientRects?.() ?? []) {
        const middle = (rect.top + rect.bottom) / 2;
        if (middle < last.top) above = true;
        else if (middle <= last.bottom) glyphs.push(rect);
      }
      if (above) return glyphs;
    }
  }
  return glyphs;
}

const measure = (node: Text, start: number, end: number) => {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const rects = range.getClientRects?.();
  return rects?.length ? rects[rects.length - 1] : undefined;
};
/**
 * Where the reply's last visible character ends, skipping trailing space and the labels of copy
 * controls: the x of its logical end, or of its line's end when another glyph takes the caret's
 * room there (see clearEnd), its line's top and height, and the text node it is in. It
 * measures the last grapheme and the one before it, not a collapsed range, since browsers differ
 * on a collapsed range's rectangle and on which side of a bidirectional boundary it lies.
 */
function textEnd(
  box: Element,
  reach: number,
): { x: number; side: "left" | "right"; top: number; height: number; node: Text } | undefined {
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      /\S/.test(node.nodeValue ?? "") && !node.parentElement?.closest(notReplyText)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP,
  });
  const node = walker.lastChild() as Text | null;
  if (!node) return undefined;
  const end = node.data.search(/\S\s*$/) + 1;
  const start = graphemeCut(node.data, end - 1);
  const last = measure(node, start, end);
  if (!last) return undefined;
  const previous = start > 0 ? measure(node, graphemeCut(node.data, start - 1), start) : undefined;
  const direction = node.parentElement ? getComputedStyle(node.parentElement).direction : "ltr";
  const logical = logicalEndSide(node.data.slice(start, end), last, previous, direction);
  // Text that runs only left to right has no glyph that can take the caret's room past its end, so the
  // per-word ranges that look for one are skipped, which a reply streaming at 30 frames a second feels.
  const leftToRight = direction === "ltr" && !hasRightToLeft.test(box.textContent ?? "");
  const { x, side } = clearEnd(
    last,
    logical,
    leftToRight ? [] : lineGlyphs(walker, node, start, last),
    direction,
    reach,
  );
  return { x, side, top: last.top, height: last.height, node };
}
/** The part of the reply where the text shows: inside the code block or table that scrolls it sideways, if any. */
function visibleArea(from: Node, box: Element): Box {
  const area = box.getBoundingClientRect();
  for (
    let element = from.parentElement;
    element && element !== box;
    element = element.parentElement
  ) {
    if (!/auto|scroll|hidden/.test(getComputedStyle(element).overflowX)) continue;
    const clip = element.getBoundingClientRect();
    return {
      left: Math.max(area.left, clip.left),
      right: Math.min(area.right, clip.right),
      top: clip.top,
      bottom: clip.bottom,
    };
  }
  return area;
}
/** The space between the last character and the caret. */
const CARET_GAP = 2;
/**
 * Puts the caret at the logical end of the reply's text: after its last character in the direction
 * that text runs, so right of Latin text and left of Arabic or Hebrew, or past the line's end when a
 * glyph of the other direction touches that edge. It is absolutely positioned
 * against its containing block, so it never moves the text, and it has no text of its own to
 * select or read. It stays inside the visible part of a code block or table that scrolls sideways.
 */
function placeCaret(caret: HTMLElement) {
  const box = caret.previousElementSibling,
    parent = caret.offsetParent;
  if (!box || !(parent instanceof HTMLElement)) return;
  const width = caret.offsetWidth,
    base = parent.getBoundingClientRect(),
    end = textEnd(box, CARET_GAP + width);
  const area = visibleArea(end?.node ?? box, box);
  const side = end?.side ?? "right",
    at = !end ? area.left : side === "left" ? end.x - CARET_GAP - width : end.x + CARET_GAP;
  // Text flush with an edge, such as Arabic in a left-to-right paragraph, puts the caret just outside it.
  const least = area.left - (side === "left" ? CARET_GAP + width : 0),
    most = area.right + (side === "right" ? CARET_GAP : -width);
  const x = Math.max(least, Math.min(at, most)) - base.left - parent.clientLeft + parent.scrollLeft;
  const y = (end ? end.top : area.top) - base.top - parent.clientTop + parent.scrollTop;
  caret.style.transform = `translate(${x}px, ${y}px)`;
  caret.style.height = end ? `${end.height}px` : "";
  // The reply's size this placement saw, so a resize report for the same size is not placed again.
  const size = box.getBoundingClientRect();
  placedSize.set(caret, { inline: size.width, block: size.height });
}
const placedSize = new WeakMap<HTMLElement, { inline: number; block: number }>();
function StreamingCaret({ text }: { text: string }) {
  const caret = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (caret.current) placeCaret(caret.current);
  }, [text]);
  useEffect(() => {
    const element = caret.current,
      box = element?.previousElementSibling;
    if (!element || !box) return;
    // Scrolling a code block or table sideways moves the text under the caret. Scroll events do not
    // bubble, so the reply hears its own blocks' in the capture phase, and places the caret once a frame.
    let frame = 0;
    const scrolled = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        placeCaret(element);
      });
    };
    box.addEventListener("scroll", scrolled, { capture: true, passive: true });
    // A narrower window or a late image moves the text without changing it.
    // The text's own growth resizes the box too, and the layout effect above already placed the caret for it.
    const stopResize = observeResize(box, (entry) => {
      const size = entry?.borderBoxSize?.[0];
      const placed = placedSize.get(element);
      if (size && placed && size.inlineSize === placed.inline && size.blockSize === placed.block)
        return;
      placeCaret(element);
    });
    return () => {
      box.removeEventListener("scroll", scrolled, { capture: true });
      cancelAnimationFrame(frame);
      stopResize();
    };
  }, []);
  return <span ref={caret} className="streaming-caret" aria-hidden="true" />;
}
