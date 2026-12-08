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
import { parseReplyDocument, replyCardsFromText } from "../shared/reply-cards";
import { ReplyCards } from "./ReplyCards";
import { parseInlineDocument } from "../shared/inline-ui";
import { InlineUi } from "./InlineUi";
import { tableRows, tableToCsv, tableToMarkdown } from "./table-export";
import { Icon } from "./Icon";
import { Shimmer } from "./Shimmer";
import { ImageLightbox } from "./ImageLightbox";
import "./message-markdown.css";

type Highlighter = typeof import("./code-highlight");
let highlighter: Highlighter | undefined;
let highlighterLoad: Promise<Highlighter> | undefined;
export const loadCodeHighlighter = () =>
  (highlighterLoad ??= import("./code-highlight")
    .then((module) => (highlighter = module))
    .catch((error) => {
      // Allow subsequent code blocks to retry after a transient network or deploy error.
      highlighterLoad = undefined;
      throw error;
    }));
const loadHighlighter = loadCodeHighlighter;
/** Resets the cached highlighter module between test files in shared workers. */
export function resetHighlighterForTest() {
  highlighter = undefined;
  highlighterLoad = undefined;
}

export const CODE_COLLAPSE_THRESHOLD = 24;
export const CODE_COLLAPSED_LINES = 18;

/** Counts visible lines in a code block, ignoring the trailing newline React Markdown appends. */
export function codeLineCount(code: string): number {
  if (!code) return 0;
  return code.replace(/\n$/, "").split("\n").length;
}

interface ReplyContextValue {
  text: string;
  inlineUi?: boolean;
  live?: boolean;
  readOnlyCards?: boolean;
  actionableIds: Set<string>;
  botId?: string;
  messageId?: string;
  userId?: string;
  unavailable?: boolean;
}
const ReplyContext = createContext<ReplyContextValue | null>(null);
function PendingCardPlaceholder({ kind }: { kind: "agent-ui" | "wildbots-html" }) {
  const label = kind === "agent-ui" ? "Preparing card…" : "Building interactive view…";
  return (
    <div
      className="markdown-pending-card"
      data-pending-kind={kind}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="markdown-pending-label">
        <Shimmer text={label} />
      </div>
      <div className="markdown-pending-bars" aria-hidden="true">
        <span />
        <span />
      </div>
    </div>
  );
}

const READ_ONLY_CARD_TYPES = new Set(["event", "email"]);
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
  const opener = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(raw);
  const exactLanguage = opener ? opener[2].trim() : language;
  const fences = /^ {0,3}(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*\n)? {0,3}(`{3,}|~{3,})[ \t]*$/.exec(raw);
  const closed = fences && fences[1][0] === fences[2][0] && fences[2].length >= fences[1].length;
  // While streaming, keep unclosed agent-ui / wildbots-html fences behind a calm placeholder card
  // so raw JSON/HTML never flashes before the closing fence lands.
  if (context?.live && !closed) {
    if (exactLanguage === "wildbots-html" && context.inlineUi) {
      return <PendingCardPlaceholder kind="wildbots-html" />;
    }
    if (exactLanguage === "agent-ui" && !raw.startsWith(" ")) {
      return <PendingCardPlaceholder kind="agent-ui" />;
    }
  }
  const inline =
    exactLanguage === "wildbots-html" && context?.inlineUi && closed
      ? parseInlineDocument(code)
      : null;
  if (inline) return <InlineUi key={code} document={inline} />;
  const document =
    exactLanguage === "agent-ui" &&
    ((context?.botId && context.messageId) || (context?.readOnlyCards && closed))
      ? parseReplyDocument(code)
      : null;
  const cardsAllowed =
    document &&
    (!context?.readOnlyCards ||
      document.cards.every((card) => READ_ONLY_CARD_TYPES.has(card.type)));
  return document &&
    cardsAllowed &&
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
  const [copiedBadge, setCopiedBadge] = useState(false);
  const badgeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [wrapped, setWrapped] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const copyState = copied.code === code ? copied.state : "idle";
  const showCopiedBadge = copiedBadge && copyState === "copied";
  const lineCount = codeLineCount(code);
  const collapsible = finished && lineCount > CODE_COLLAPSE_THRESHOLD;
  const collapsed = collapsible && !expanded;
  const highlightable = finished && !!language;
  const [html, setHtml] = useState(() =>
    highlightable && highlighter ? highlighter.highlight(code, language!) : null,
  );
  useEffect(() => () => clearTimeout(badgeTimer.current), []);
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
    const settle = (state: "copied" | "failed") => {
      setCopied((current) => (current.code === text ? { state, code: text } : current));
      if (state === "copied") {
        setCopiedBadge(true);
        clearTimeout(badgeTimer.current);
        badgeTimer.current = setTimeout(() => setCopiedBadge(false), 2000);
      }
    };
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
        <div className="markdown-code-actions">
          <button
            type="button"
            className="markdown-code-copy"
            onClick={() => void copy()}
            disabled={copyState === "copying"}
          >
            {copyState === "copying" ? (
              "Copying…"
            ) : showCopiedBadge ? (
              <>
                <Icon name="check" size={14} />
                Copied
              </>
            ) : (
              <>
                <Icon name="copy" size={14} />
                Copy code
              </>
            )}
          </button>
          <button
            type="button"
            className="markdown-code-wrap"
            aria-pressed={wrapped}
            onClick={() => setWrapped((value) => !value)}
          >
            {wrapped ? "Unwrap" : "Wrap"}
          </button>
        </div>
      </div>
      <div className={collapsed ? "markdown-code-body is-collapsed" : "markdown-code-body"}>
        <pre
          className={wrapped ? "is-wrapped" : undefined}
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
      </div>
      {collapsible && (
        <div className="markdown-code-footer">
          <button
            type="button"
            className="markdown-code-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "Collapse" : `Expand (${lineCount} lines)`}
          </button>
        </div>
      )}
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
export function isSignedFilePath(href: string) {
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

/** Inline thumbnail for a first-party `/api/files/...` Markdown image, opening an in-app lightbox. */
function InlineMarkdownImage({ src, alt, title }: { src: string; alt: string; title?: string }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <a href={src} title={title} target="_blank" rel="noopener noreferrer">
        {alt ? `Open image: ${alt}` : "Open image"}
      </a>
    );
  }
  return (
    <>
      <button
        type="button"
        className="markdown-inline-image"
        title={title || alt || "View image"}
        aria-label={alt ? `View image: ${alt}` : "View image"}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <img src={src} alt={alt} loading="lazy" decoding="async" onError={() => setFailed(true)} />
      </button>
      <ImageLightbox src={src} alt={alt} open={open} onClose={() => setOpen(false)} />
    </>
  );
}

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
    if (typeof src === "string" && isSignedFilePath(src)) {
      return <InlineMarkdownImage src={src} alt={alt || ""} title={title} />;
    }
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
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update);
      observer.observe(element);
      if (table.current) observer.observe(table.current);
    }
    return () => {
      element.removeEventListener("scroll", update);
      observer?.disconnect();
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
  /** True while the message is actively streaming; enables pending placeholders for open card/UI fences. */
  live?: boolean;
  /** Preserve single line breaks inside prose paragraphs (used for 1:1 user chat messages). */
  breaks?: boolean;
  readOnlyCards?: boolean;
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
 * unless one holds a card. `live` only affects unclosed card/UI fences, so settled prose blocks
 * keep their parsed output when streaming ends.
 */
export const sameBlock = (a: MessageMarkdownProps, b: MessageMarkdownProps) =>
  a.text === b.text &&
  a.inlineUi === b.inlineUi &&
  a.breaks === b.breaks &&
  a.readOnlyCards === b.readOnlyCards &&
  a.botId === b.botId &&
  a.userId === b.userId &&
  a.unavailable === b.unavailable &&
  (a.live === b.live || !/(?:agent-ui|wildbots-html)/.test(b.text)) &&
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

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
};
const skipBreakNodes = new Set(["code", "inlineCode", "html"]);
/** Converts single line breaks inside prose text nodes into hard breaks for user chat bubbles. */
function remarkSoftBreaks() {
  const visit = (node: MdastNode) => {
    if (!node.children || skipBreakNodes.has(node.type)) return;
    const next: MdastNode[] = [];
    let changed = false;
    for (const child of node.children) {
      if (child.type === "text" && typeof child.value === "string" && child.value.includes("\n")) {
        changed = true;
        const parts = child.value.split(/\r\n|\r|\n/);
        parts.forEach((part, index) => {
          if (part) next.push({ type: "text", value: part });
          if (index < parts.length - 1) next.push({ type: "break" });
        });
      } else {
        visit(child);
        next.push(child);
      }
    }
    if (changed) node.children = next;
  };
  return visit;
}

const remarkPlugins = [remarkGfm];
const remarkPluginsWithBreaks = [remarkGfm, remarkSoftBreaks];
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
 * docs/native-api.md#chat-style states the rule for the app.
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
  live = false,
  breaks = false,
  readOnlyCards = false,
}: MessageMarkdownProps): ReplyPiece[] {
  const context: ReplyContextValue = {
    text,
    inlineUi,
    live,
    readOnlyCards,
    actionableIds: new Set(replyCardsFromText(text).map((card) => card.id)),
    botId,
    messageId,
    userId,
    unavailable,
  };
  const root = Markdown({
    children: text,
    skipHtml: true,
    remarkPlugins: breaks ? remarkPluginsWithBreaks : remarkPlugins,
    components,
  });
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
  const { botId, messageId, userId, unavailable, inlineUi, live, breaks, readOnlyCards } = props;
  const parsed = texts.map((text, index) => {
    const block = {
      text,
      botId,
      messageId,
      userId,
      unavailable,
      inlineUi,
      live,
      breaks,
      readOnlyCards,
    };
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
 * Lines anywhere in a reply that the splitter cannot follow. A fence behind a quote or list marker
 * is invisible to the fence tracker below, which would then pair its indented closing line with
 * the next fence and skip what lies between.
 */
const wholeReply = new RegExp(String.raw`^(?:${containerMarker})+[ \t]*(?:\`{3,}|~{3,})`, "m");
/**
 * An `agent-ui` fence opener at the margin. All `agent-ui` fences in a reply are validated
 * together (unique IDs, max 8 cards), so once one opens we keep everything from its block to the
 * end in one tail block, while earlier settled paragraphs keep their incremental blocks.
 */
const cardFenceOpener = /^ {0,3}(?:`{3,}|~{3,})[ \t]*agent-ui\b/;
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
 * which may continue a loose list above it. Settled paragraphs before an `agent-ui` or
 * `wildbots-html` fence still split incrementally; once an `agent-ui` fence opens, it and anything
 * after it stay in the final block so multi-block card validation stays intact. Returns null when
 * a rule spans the whole reply (`wholeReply` anywhere, `spansReply` outside fences) or when a
 * fence may close where the tracker cannot see.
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
    listed = false,
    lockTail = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (open && !blank(line) && indent(line) < openIndent) return null;
    listed ||= anyListItem.test(line);
    if (!open && listed && indent(line) > 3 && anyFence.test(line)) return null;
    const marker = fence.exec(line)?.[1];
    if (marker) {
      if (!open) {
        [open, openIndent] = [marker, indent(line)];
        if (cardFenceOpener.test(line)) lockTail = true;
      } else if (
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
      lockTail ||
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

/**
 * A reply that is still arriving. Finished blocks keep their parsed output while the last one
 * grows, so a long reply avoids re-parsing finished paragraphs on every update.
 */
export const StreamingMarkdown = memo(function StreamingMarkdown({
  bubbles = false,
  ...props
}: MessageMarkdownProps & ReplyStyle) {
  const blocks = useMemo(() => streamingBlocks(props.text), [props.text]);
  const parsed = useParsedBlocks(blocks ?? [props.text], props);
  return (
    <div className={bubbles ? "message-markdown reply-bubbles" : "message-markdown"}>
      <ReplyPieces parsed={parsed} keyed={!!blocks} bubbles={bubbles} />
    </div>
  );
});

/**
 * A reply in the transcript. While live, renders incrementally with a simple CSS streaming caret.
 * Once a live reply finishes, keeps the same StreamingMarkdown tree mounted (without the caret) so
 * existing DOM nodes and text selections survive the live-to-saved handoff. Replies opened already
 * saved render directly via MessageMarkdown.
 */
export const ReplyMarkdown = memo(function ReplyMarkdown({
  live,
  ...props
}: MessageMarkdownProps & ReplyStyle & { live: boolean }) {
  const wasLive = useRef(live);
  if (live) wasLive.current = true;
  if (!wasLive.current) return <MessageMarkdown {...props} />;
  return (
    <>
      <StreamingMarkdown {...props} live={live} />
      {live && <span className="streaming-caret" aria-hidden="true" />}
    </>
  );
});
