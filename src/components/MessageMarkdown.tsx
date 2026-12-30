import {
  Component,
  Fragment,
  createElement,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ErrorInfo, ReactNode } from "react";
import { parseReplyDocument, replyCardsFromText } from "../shared/reply-cards";
import { ReplyCards } from "./ReplyCards";
import { parseInlineDocument } from "../shared/inline-ui";
import { InlineUi } from "./InlineUi";
import {
  tableAlignments,
  tableRows,
  tableToCsv,
  tableToHtml,
  tableToMarkdown,
  tableToPng,
} from "./table-export";
import { closesMath, mathFenceOpening, parseMarkdown } from "./markdown-parser";
import type { Block, Inline, ListItem } from "./markdown-parser";
import {
  LOCAL_FILE_TITLE,
  blockAttributes,
  blockInnerHtml,
  blockTag,
  holdsMath,
  isInlineImage,
  itemClass,
  itemInnerHtml,
  mathInnerHtml,
  openableHref,
  safeUrl,
  someInBlock,
  tableInnerHtml,
} from "./markdown-render";
import type { RenderOptions } from "./markdown-render";
import { useCachedMap } from "../app/render-cache";
import { reportClientError } from "../app/error-reports";
import { Icon } from "./Icon";
import { Shimmer } from "./Shimmer";
import { ImageLightbox } from "./ImageLightbox";
import "./message-markdown.css";

export { openableHref } from "./markdown-render";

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

type MathModule = typeof import("./math-render");
let mathModule: MathModule | undefined;
let mathLoad: Promise<MathModule> | undefined;
/** KaTeX, loaded the first time a reply holds math; a failed load can be tried again. */
export const loadMath = () =>
  (mathLoad ??= import("./math-render")
    .then((module) => (mathModule = module))
    .catch((error) => {
      mathLoad = undefined;
      throw error;
    }));
/** The math module once loaded; asks for it the first time a component needs it. */
function useMath(wanted = true): MathModule | undefined {
  const [module, setModule] = useState(mathModule);
  useEffect(() => {
    if (!wanted || module) return;
    // The module is the same for every caller, so a late result is never stale.
    loadMath().then(setModule, () => {
      /* The TeX source still reads. */
    });
  }, [wanted, module]);
  return wanted ? module : undefined;
}

type MermaidModule = typeof import("./mermaid-render");
let mermaidLoad: Promise<MermaidModule> | undefined;
const loadMermaid = () =>
  (mermaidLoad ??= import("./mermaid-render").catch((error) => {
    mermaidLoad = undefined;
    throw error;
  }));
/** Diagrams already drawn, so a reply that remounts shows its diagram at once. */
const diagrams = new Map<string, string>();
/** Resets lazily loaded renderers between test files in shared workers. */
export function resetMarkdownModulesForTest() {
  mathModule = undefined;
  mathLoad = undefined;
  mermaidLoad = undefined;
  diagrams.clear();
}

export const CODE_COLLAPSE_THRESHOLD = 24;

/** Counts visible lines in a code block, ignoring its trailing newline. */
export function codeLineCount(code: string): number {
  if (!code) return 0;
  return code.replace(/\n$/, "").split("\n").length;
}

/** What a block's live islands need to know about the reply around them. */
interface BlockContext {
  inlineUi: boolean;
  live: boolean;
  breaks: boolean;
  readOnlyCards: boolean;
  hideInteractive: boolean;
  actionableIds: Set<string>;
  botId?: string | undefined;
  messageId?: string | undefined;
  userId?: string | undefined;
  unavailable?: boolean | undefined;
  /** A streaming reply draws each list an item at a time, so only the item that grew is drawn again. */
  itemwise: boolean;
}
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
const MATH_LANGUAGES = new Set(["math", "latex", "tex", "katex"]);
type CodeNode = Extract<Block, { type: "code" }>;
/**
 * A fenced or indented code block, or what its fence names: reply cards, an inline view, a Mermaid
 * diagram or a formula. A fence still streaming in shows as code, or behind a calm placeholder for
 * cards and views, so raw JSON or HTML never flashes before the closing fence lands.
 */
function FencedBlock({ block, context }: { block: CodeNode; context: BlockContext }) {
  const code = block.value;
  const language = block.lang || undefined;
  const exactLanguage = block.fenced ? block.info : language;
  if (
    context.hideInteractive &&
    (exactLanguage === "agent-ui" || exactLanguage === "wildbots-html")
  )
    return null;
  const closed = block.fenced && block.closed;
  if (context.live && !closed) {
    if (exactLanguage === "wildbots-html" && context.inlineUi) {
      return <PendingCardPlaceholder kind="wildbots-html" />;
    }
    if (exactLanguage === "agent-ui" && block.indent === 0) {
      return <PendingCardPlaceholder kind="agent-ui" />;
    }
  }
  const inline =
    exactLanguage === "wildbots-html" && context.inlineUi && closed
      ? parseInlineDocument(code)
      : null;
  if (inline) return <InlineUi key={code} document={inline} />;
  const document =
    exactLanguage === "agent-ui" &&
    ((context.botId && context.messageId) || (context.readOnlyCards && closed))
      ? parseReplyDocument(code)
      : null;
  const cardsAllowed =
    document &&
    (!context.readOnlyCards || document.cards.every((card) => READ_ONLY_CARD_TYPES.has(card.type)));
  if (
    document &&
    cardsAllowed &&
    document.cards.every((card) => context.actionableIds.has(card.id))
  ) {
    // Stateful cards use the persisted message ID for storage and submission receipts.
    if (
      context.live &&
      document.cards.some(
        ({ type }) => type === "form" || type === "checklist" || type === "itinerary",
      )
    ) {
      return <PendingCardPlaceholder kind="agent-ui" />;
    }
    return (
      <ReplyCards
        document={document}
        botId={context.botId}
        messageId={context.messageId}
        userId={context.userId}
        unavailable={context.unavailable}
      />
    );
  }
  const lowered = language?.toLowerCase();
  if (closed && lowered === "mermaid" && code.trim())
    return <MermaidBlock key={code} code={code} />;
  if (closed && lowered && MATH_LANGUAGES.has(lowered) && code.trim())
    return <MathBlock key={code} source={code.replace(/\n$/, "")} finished />;
  // A finished block is keyed by its code; one still streaming keeps its node, and any selection in it.
  return (
    <CodeBlock key={closed ? code : "open"} code={code} language={language} finished={closed} />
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
  language?: string | undefined;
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
  const highlightLanguage = finished && language ? language : null;
  const [html, setHtml] = useState(() =>
    highlightLanguage && highlighter ? highlighter.highlight(code, highlightLanguage) : null,
  );
  useEffect(() => () => clearTimeout(badgeTimer.current), []);
  // A finished block is keyed by its code, so a result can only ever belong to this code.
  useEffect(() => {
    if (!highlightLanguage || html !== null) return;
    loadHighlighter().then(
      (module) => setHtml(module.highlight(code, highlightLanguage)),
      () => {
        /* Plain code still reads fine. */
      },
    );
  }, [highlightLanguage, html, code]);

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
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard-focusable (WCAG 2.1.1)
          tabIndex={0}
          role="region"
          aria-label={language ? `${language} code block` : "Code block"}
        >
          {html ? (
            <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
          ) : (
            // A text node a line while the block grows, so an update lays out its last line alone and a
            // selection in the lines above stays. The text and its HTML read the same as one node.
            <code>{finished ? code : code.split(/(?<=\n)/)}</code>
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

/** Copies a figure's source: "Copied" on its button for a moment, and a failure in its status line. */
function useSourceCopy(text: string) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setState("idle"), 2000);
    } catch {
      setState("failed");
    }
  }
  return { state, copy };
}
function CopySourceButton({
  copy,
  label,
}: {
  copy: ReturnType<typeof useSourceCopy>;
  label: string;
}) {
  return (
    <button type="button" className="markdown-code-copy" onClick={() => void copy.copy()}>
      <Icon name={copy.state === "copied" ? "check" : "copy"} size={14} />
      {copy.state === "copied" ? "Copied" : label}
    </button>
  );
}
function CopySourceStatus({ copy }: { copy: ReturnType<typeof useSourceCopy> }) {
  return (
    <span className="markdown-copy-status" role="status">
      {copy.state === "failed"
        ? "Couldn't copy. Select the source and copy it manually."
        : copy.state === "copied"
          ? "Source copied."
          : ""}
    </span>
  );
}

/**
 * A Mermaid fence drawn as a diagram once its renderer loads, with its source a click away. The
 * source shows while the renderer loads, and with the reason when the diagram cannot be drawn.
 */
function MermaidBlock({ code }: { code: string }) {
  const copy = useSourceCopy(code);
  const [showSource, setShowSource] = useState(false);
  const [result, setResult] = useState<
    | { status: "drawn"; svg: string }
    | { status: "failed"; message: string; retry: boolean }
    | { status: "drawing" }
  >(() => {
    const svg = diagrams.get(code);
    return svg ? { status: "drawn", svg } : { status: "drawing" };
  });
  // The block is keyed by its source, so a result can only ever belong to this diagram.
  useEffect(() => {
    if (result.status !== "drawing") return;
    loadMermaid().then(
      (module) =>
        module.renderMermaid(code).then(
          (svg) => {
            if (diagrams.size >= 100) diagrams.delete(diagrams.keys().next().value!);
            diagrams.set(code, svg);
            setResult({ status: "drawn", svg });
          },
          (error: unknown) =>
            setResult({
              status: "failed",
              message: error instanceof Error ? error.message : "The diagram could not be drawn.",
              retry: false,
            }),
        ),
      () =>
        setResult({
          status: "failed",
          message: "The diagram renderer didn't load.",
          retry: true,
        }),
    );
  }, [code, result.status]);
  const drawn = result.status === "drawn";
  return (
    <div className="markdown-code-block markdown-figure" data-figure="mermaid">
      <div className="markdown-code-header">
        <span className="markdown-code-language">Mermaid diagram</span>
        <div className="markdown-code-actions">
          {drawn && (
            <button
              type="button"
              className="markdown-figure-toggle"
              aria-pressed={showSource}
              onClick={() => setShowSource((value) => !value)}
            >
              {showSource ? "Show diagram" : "Show source"}
            </button>
          )}
          <CopySourceButton copy={copy} label="Copy source" />
        </div>
      </div>
      {result.status === "failed" && (
        <p className="markdown-figure-error" role="alert">
          {`Couldn't draw this diagram. ${result.message}`}
          {result.retry && (
            <button type="button" onClick={() => setResult({ status: "drawing" })}>
              Try again
            </button>
          )}
        </p>
      )}
      {drawn && !showSource ? (
        <div
          className="markdown-figure-body markdown-mermaid"
          role="group"
          aria-label="Mermaid diagram"
          dangerouslySetInnerHTML={{ __html: result.svg }}
        />
      ) : (
        <pre
          className={result.status === "drawing" ? "markdown-figure-pending" : undefined}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard-focusable (WCAG 2.1.1)
          tabIndex={0}
          role="region"
          aria-label="Mermaid source"
          aria-busy={result.status === "drawing" || undefined}
        >
          <code>{code}</code>
        </pre>
      )}
      <CopySourceStatus copy={copy} />
    </div>
  );
}

/**
 * A display formula: typeset once KaTeX loads, its TeX a click away, and its TeX alone while it is
 * still streaming in or when it is not valid TeX.
 */
function MathBlock({ source, finished }: { source: string; finished: boolean }) {
  const math = useMath(finished);
  const copy = useSourceCopy(source);
  const [showSource, setShowSource] = useState(false);
  const result = math && finished ? math.typesetResult(source, true) : null;
  const html = result && "html" in result ? result.html : null;
  return (
    <div className="markdown-code-block markdown-figure" data-figure="math">
      <div className="markdown-code-header">
        <span className="markdown-code-language">Math</span>
        <div className="markdown-code-actions">
          {html && (
            <button
              type="button"
              className="markdown-figure-toggle"
              aria-pressed={showSource}
              onClick={() => setShowSource((value) => !value)}
            >
              {showSource ? "Show formula" : "Show TeX"}
            </button>
          )}
          <CopySourceButton copy={copy} label="Copy TeX" />
        </div>
      </div>
      {result && "error" in result && (
        <p className="markdown-figure-error">{`Couldn't typeset this formula. ${result.error}`}</p>
      )}
      {html && !showSource ? (
        <div
          className="markdown-figure-body markdown-math-display"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard-focusable (WCAG 2.1.1)
          tabIndex={0}
          role="region"
          aria-label="TeX source"
        >
          <code>{source}</code>
        </pre>
      )}
      <CopySourceStatus copy={copy} />
    </div>
  );
}

/** Inline math in a live island: the formula once KaTeX loads, its TeX until then. */
function MathInline({
  source,
  display,
  options,
}: {
  source: string;
  display: boolean;
  options: RenderOptions;
}) {
  const math = useMath();
  return (
    <span
      className="markdown-math"
      data-math={display ? "display" : "inline"}
      dangerouslySetInnerHTML={{
        __html: mathInnerHtml(source, display, { ...options, tex: math?.typeset }),
      }}
    />
  );
}

/** Inline thumbnail for a first-party `/api/files/...` Markdown image, opening an in-app lightbox. */
function InlineMarkdownImage({
  src,
  alt,
  title,
}: {
  src: string;
  alt: string;
  title?: string | undefined;
}) {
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

/**
 * Inline content as React elements, for the rare prose that holds a live island such as a
 * first-party image. It mirrors `inlineHtml` element for element, so either render reads the same.
 */
function inlineNodes(nodes: Inline[], options: RenderOptions, prefix = ""): ReactNode[] {
  return nodes.map((node, index): ReactNode => {
    const key = prefix + index;
    switch (node.type) {
      case "text":
        return node.value;
      case "softbreak":
      case "hardbreak":
        return node.type === "softbreak" && !options.breaks ? (
          "\n"
        ) : (
          <Fragment key={key}>
            <br />
            {"\n"}
          </Fragment>
        );
      case "code":
        return <code key={key}>{node.value}</code>;
      case "emphasis":
        return <em key={key}>{inlineNodes(node.children, options, key + ".")}</em>;
      case "strong":
        return <strong key={key}>{inlineNodes(node.children, options, key + ".")}</strong>;
      case "delete":
        return <del key={key}>{inlineNodes(node.children, options, key + ".")}</del>;
      case "math":
        return (
          <MathInline key={key} source={node.value} display={node.display} options={options} />
        );
      case "footnoteRef":
        return (
          <sup key={key} className="markdown-footnote-ref">
            {node.index}
          </sup>
        );
      case "link": {
        const href = safeUrl(node.href);
        const children = inlineNodes(node.children, options, key + ".");
        if (openableHref(href))
          return href.startsWith("#") ? (
            <a key={key} href={href} title={node.title}>
              {children}
            </a>
          ) : (
            <a key={key} href={href} title={node.title} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          );
        return href ? (
          <span key={key} className="markdown-local-file" title={LOCAL_FILE_TITLE}>
            {children}
          </span>
        ) : (
          <span key={key}>{children}</span>
        );
      }
      case "image": {
        const src = safeUrl(node.src);
        if (isInlineImage(node))
          return <InlineMarkdownImage key={key} src={src} alt={node.alt} title={node.title} />;
        return openableHref(src) ? (
          <a key={key} href={src} title={node.title} target="_blank" rel="noopener noreferrer">
            {node.alt ? `Open image: ${node.alt}` : "Open image"}
          </a>
        ) : (
          <span key={key}>{node.alt || "Image unavailable"}</span>
        );
      }
    }
  });
}

const neverBlock = () => false;
/** Blocks that are live React islands wherever they sit: code, display math and tables. */
const liveBlock = (block: Block) =>
  block.type === "code" || block.type === "math" || block.type === "table";
/** Whether a block needs React below its own element; otherwise it is one static island. */
const needsLive = (block: Block) => someInBlock(block, liveBlock, isInlineImage);

/**
 * A prose block that holds inline math: a static island whose HTML typesets once KaTeX loads. It
 * renders once with the TeX source and once more with the formulas, never again.
 */
const MathIsland = memo(function MathIsland({
  block,
  options,
}: {
  block: Block;
  options: RenderOptions;
}) {
  const math = useMath();
  const tex = math?.typeset;
  const html = useMemo(() => blockInnerHtml(block, { ...options, tex }), [block, options, tex]);
  return createElement(blockTag(block), {
    ...blockAttributes(block),
    dangerouslySetInnerHTML: { __html: html },
  });
});

/**
 * A block as React: one static island (an element whose content is escaped HTML set once) when
 * nothing in it is live, or its element around islands for what is.
 */
function blockNode(block: Block, key: string, context: BlockContext): ReactNode {
  const options: RenderOptions = { breaks: context.breaks };
  if (block.type === "thematicBreak") return <hr key={key} />;
  const islands = needsLive(block);
  // Text between the items, as in the static HTML, so copied text keeps one item per line.
  const between = !islands && context.itemwise && block.type === "list" ? "\n" : null;
  if (!islands && !between) {
    if (holdsMath(block)) return <MathIsland key={key} block={block} options={options} />;
    return createElement(blockTag(block), {
      key,
      ...blockAttributes(block),
      dangerouslySetInnerHTML: { __html: blockInnerHtml(block, options) },
    });
  }
  switch (block.type) {
    case "paragraph":
    case "heading":
      return createElement(blockTag(block), { key }, inlineNodes(block.children, options));
    case "blockquote":
      return (
        <blockquote key={key}>
          {block.children.map((child, index) => blockNode(child, String(index), context))}
        </blockquote>
      );
    case "list":
      return createElement(
        blockTag(block),
        { key, ...blockAttributes(block) },
        block.items.map((item, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- a parsed tree is immutable and replaced whole, so position is identity
          <Fragment key={index}>
            {index ? between : null}
            {itemNode(item, block.tight, "item", context)}
          </Fragment>
        )),
      );
    case "code":
      return <FencedBlock key={key} block={block} context={context} />;
    case "math":
      return <MathBlock key={key} source={block.value} finished={block.closed} />;
    case "table":
      return <MarkdownTable key={key} block={block} options={options} />;
    case "footnotes":
      return (
        <section key={key} {...blockAttributes(block)}>
          <ol>
            {block.items.map((item, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- a parsed tree is immutable and replaced whole, so position is identity
              <li key={index}>
                {item.map((child, part) => blockNode(child, String(part), context))}
              </li>
            ))}
          </ol>
        </section>
      );
  }
}

/** A list item: a static island unless something in it is live. */
function itemNode(item: ListItem, tight: boolean, key: string, context: BlockContext): ReactNode {
  const options: RenderOptions = { breaks: context.breaks };
  const className = itemClass(item) || undefined;
  if (!item.children.some(needsLive)) {
    return item.children.some(holdsMath) ? (
      <MathItem key={key} item={item} tight={tight} options={options} />
    ) : (
      <li
        key={key}
        className={className}
        dangerouslySetInnerHTML={{ __html: itemInnerHtml(item, tight, options) }}
      />
    );
  }
  const parts: ReactNode[] = [];
  item.children.forEach((child, index) => {
    if (index) parts.push("\n");
    const box =
      index === 0 && item.checked !== null ? (
        <Fragment key="box">
          <input type="checkbox" disabled defaultChecked={item.checked} />{" "}
        </Fragment>
      ) : null;
    if (child.type === "paragraph" && !tight && !box && !needsLive(child) && !holdsMath(child)) {
      parts.push(
        // oxlint-disable-next-line react/no-array-index-key -- a parsed tree is immutable and replaced whole, so position is identity
        <p key={index} dangerouslySetInnerHTML={{ __html: blockInnerHtml(child, options) }} />,
      );
    } else if (child.type === "paragraph") {
      const inner = [box, ...inlineNodes(child.children, options, `${index}.`)];
      // oxlint-disable-next-line react/no-array-index-key -- a parsed tree is immutable and replaced whole, so position is identity
      parts.push(tight ? <Fragment key={index}>{inner}</Fragment> : <p key={index}>{inner}</p>);
    } else {
      if (box) parts.push(box);
      parts.push(blockNode(child, String(index), context));
    }
  });
  return (
    <li key={key} className={className}>
      {parts}
    </li>
  );
}

const MathItem = memo(function MathItem({
  item,
  tight,
  options,
}: {
  item: ListItem;
  tight: boolean;
  options: RenderOptions;
}) {
  const math = useMath();
  const tex = math?.typeset;
  const html = useMemo(
    () => itemInnerHtml(item, tight, { ...options, tex }),
    [item, tight, options, tex],
  );
  return <li className={itemClass(item) || undefined} dangerouslySetInnerHTML={{ __html: html }} />;
});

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

type TableNode = Extract<Block, { type: "table" }>;
const tableFormats = ["Markdown", "CSV", "HTML", "image"] as const;
type TableFormat = (typeof tableFormats)[number];

/**
 * One "Copy table" button that opens the formats below it. A native disclosure, which needs no
 * generated ids, so a streaming reply and its saved copy keep the same markup.
 */
function CopyTableMenu({ onChoose }: { onChoose: (format: TableFormat) => void }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => {
    if (menu.current) menu.current.open = false;
    setOpen(false);
  };
  useEffect(() => {
    if (!open) return;
    // Below the last message the formats can start out of sight.
    menu.current?.querySelector("div")?.scrollIntoView?.({ block: "nearest" });
    const outside = (event: Event) => {
      if (menu.current?.contains(event.target as Node)) return;
      menu.current!.open = false;
      setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  const summary = () => menu.current?.querySelector("summary");
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape closes the copy-table menu from any control inside it
    <details
      className="markdown-table-copy"
      ref={menu}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !menu.current?.open) return;
        event.preventDefault();
        event.stopPropagation();
        close();
        summary()?.focus();
      }}
    >
      <summary>Copy table</summary>
      <div>
        {tableFormats.map((format) => (
          <button
            type="button"
            key={format}
            onClick={() => {
              summary()?.focus();
              close();
              onChoose(format);
            }}
          >
            Copy as {format}
          </button>
        ))}
      </div>
    </details>
  );
}
/** Whether this browser can put a PNG on the clipboard. */
const canCopyImages = () =>
  typeof ClipboardItem !== "undefined" &&
  typeof navigator.clipboard?.write === "function" &&
  (typeof ClipboardItem.supports !== "function" || ClipboardItem.supports("image/png"));

/** A reply's table, with copies a spreadsheet, a document, another chat or an image editor can take. */
function MarkdownTable({ block, options }: { block: TableNode; options: RenderOptions }) {
  const table = useRef<HTMLTableElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState("");
  const math = useMath(holdsMath(block));
  const tex = math?.typeset;
  const live = someInBlock(block, neverBlock, isInlineImage);
  const html = useMemo(
    () => (live ? "" : tableInnerHtml(block, { ...options, tex })),
    [live, block, options, tex],
  );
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
  async function copy(format: TableFormat) {
    const rows = table.current ? tableRows(table.current) : [];
    const align = table.current ? tableAlignments(table.current) : [];
    try {
      if (format === "image") {
        if (!canCopyImages()) {
          setStatus("This browser can't copy images. Copy as HTML or Markdown instead.");
          return;
        }
        // The item takes the image as a promise, so Safari keeps the click's permission to copy.
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": tableToPng(rows, align) }),
        ]);
        setStatus("Table copied as an image.");
        return;
      }
      if (format === "HTML") {
        const markdown = tableToMarkdown(rows);
        if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
          await navigator.clipboard.writeText(markdown);
          setStatus("Table copied as Markdown. This browser can't copy HTML.");
          return;
        }
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": new Blob([tableToHtml(rows, align)], { type: "text/html" }),
            "text/plain": new Blob([markdown], { type: "text/plain" }),
          }),
        ]);
        setStatus("Table copied as HTML.");
        return;
      }
      await navigator.clipboard.writeText(
        format === "CSV" ? tableToCsv(rows) : tableToMarkdown(rows),
      );
      setStatus(`Table copied as ${format}.`);
    } catch (error) {
      setStatus(
        format === "image" && error instanceof Error && /table/i.test(error.message)
          ? `${error.message} Copy as HTML or Markdown instead.`
          : "Couldn't copy. Select the table and copy it manually.",
      );
    }
  }
  const cells = (row: Inline[][], tag: "th" | "td") =>
    row.map((content, column) => {
      const align = block.align[column];
      return createElement(
        tag,
        // oxlint-disable-next-line react/no-array-index-key -- a parsed tree is immutable and replaced whole, so position is identity
        { key: column, style: align ? { textAlign: align } : undefined },
        inlineNodes(content, { ...options, tex }),
      );
    });
  return (
    <div className="markdown-table">
      <div className="markdown-table-frame">
        <div
          className="markdown-table-scroll"
          ref={scroller}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard-focusable (WCAG 2.1.1)
          tabIndex={0}
          role="region"
          aria-label="Table"
        >
          {live ? (
            <table ref={table}>
              <thead>
                <tr>{cells(block.head, "th")}</tr>
              </thead>
              {block.rows.length > 0 && (
                <tbody>
                  {block.rows.map((row, index) => (
                    // oxlint-disable-next-line react/no-array-index-key -- a parsed tree is immutable and replaced whole, so position is identity
                    <tr key={index}>{cells(row, "td")}</tr>
                  ))}
                </tbody>
              )}
            </table>
          ) : (
            <table ref={table} dangerouslySetInnerHTML={{ __html: html }} />
          )}
        </div>
      </div>
      <div className="markdown-table-actions">
        <CopyTableMenu onChoose={(format) => void copy(format)} />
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
  /** Summaries keep the prose around cards and inline views, even for unfinished fences. */
  hideInteractive?: boolean;
};
/** Whether a reply's prose sits in bubbles; see bubbleRuns. Classic replies render flat. */
type ReplyStyle = { bubbles?: boolean };

/**
 * One message whose Markdown fails to render shows its own text instead, and the conversation
 * around it stays up. Group chats render every member's messages here, so without this one
 * message could blank the app for everyone reading it. New text renders as Markdown again.
 */
class MessageBoundary extends Component<
  { text: string; children: ReactNode },
  { failed: boolean; text: string }
> {
  override state = { failed: false, text: this.props.text };
  static getDerivedStateFromProps(
    props: { text: string },
    state: { failed: boolean; text: string },
  ) {
    return props.text === state.text ? null : { failed: false, text: props.text };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown, info: ErrorInfo) {
    reportClientError("render", error, info.componentStack ?? undefined);
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return <p className="markdown-fallback">{this.props.text}</p>;
  }
}

/** A reply parsed whole, or block by block while it is still arriving (`streaming`). */
function ParsedReply({
  props,
  bubbles,
  streaming,
}: {
  props: MessageMarkdownProps;
  bubbles: boolean;
  streaming: boolean;
}) {
  const blocks = useMemo(
    () => (streaming ? streamingBlocks(props.text) : null),
    [streaming, props.text],
  );
  const parsed = useParsedBlocks(blocks ?? [props.text], props, streaming);
  return <ReplyPieces parsed={parsed} bubbles={bubbles} />;
}

// Memoized because the composer re-renders the app on every keystroke, and
// re-parsing every reply in a long transcript made typing lag.
export const MessageMarkdown = memo(function MessageMarkdown({
  bubbles = false,
  ...props
}: MessageMarkdownProps & ReplyStyle) {
  return (
    <div className={bubbles ? "message-markdown reply-bubbles" : "message-markdown"}>
      <MessageBoundary text={props.text}>
        <ParsedReply props={props} bubbles={bubbles} streaming={false} />
      </MessageBoundary>
    </div>
  );
});

/**
 * Whether a block can keep its parsed output: true unless something it shows changed. The message
 * ID reaches only reply cards, so a live row saved under the server's own ID keeps its parsed blocks
 * unless one holds a card. `live` only affects card/UI fences, so settled prose blocks
 * keep their parsed output when streaming ends.
 */
export const sameBlock = (a: MessageMarkdownProps, b: MessageMarkdownProps) =>
  a.text === b.text &&
  a.inlineUi === b.inlineUi &&
  a.breaks === b.breaks &&
  a.readOnlyCards === b.readOnlyCards &&
  a.hideInteractive === b.hideInteractive &&
  a.botId === b.botId &&
  a.userId === b.userId &&
  a.unavailable === b.unavailable &&
  (a.live === b.live || !/(?:agent-ui|wildbots-html)/.test(b.text)) &&
  (a.messageId === b.messageId || !/agent-ui/.test(b.text));

/** What a top-level piece of a reply is: prose that reads in a bubble, any other block, or the space between. */
export type PieceKind = "prose" | "block" | "space";
/** One top-level piece of a parsed block, such as a paragraph, table or fence, in its block's context. */
export interface ReplyPiece {
  /** Unique within its block and stable while the block grows: its element's tag and place. */
  key: string;
  /** The element's tag, such as "p" or "table"; none for the space between elements. */
  tag?: string | undefined;
  kind: PieceKind;
  node: ReactNode;
}
const proseTags = new Set(["p", "ul", "ol", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6"]);

/** A paragraph that holds only images is media, not prose. */
const onlyImages = (children: Inline[]) => {
  const parts = children.filter(
    (part) =>
      part.type !== "softbreak" &&
      part.type !== "hardbreak" &&
      !(part.type === "text" && !/\S/.test(part.value)),
  );
  return parts.length > 0 && parts.every((part) => part.type === "image");
};
/** Blocks that keep the column's full width wherever they sit. Images render as links, but count too. */
const fullWidthBlock = (block: Block) =>
  block.type === "code" ||
  block.type === "table" ||
  block.type === "thematicBreak" ||
  block.type === "math";
/**
 * A piece is prose, and reads in a bubble, when it is a paragraph, list, quote or heading. A paragraph of
 * images alone is media, and a list or quote that holds code, a table, media or a rule anywhere inside is
 * one full-width block, as Classic shows it, so code is never squeezed into a bubble.
 * docs/native-api.md#preferences-chat-style-and-main-assistant states the rule for the app.
 */
function pieceKind(block: Block, tag: string): PieceKind {
  if (!proseTags.has(tag)) return "block";
  if (block.type === "paragraph") return onlyImages(block.children) ? "block" : "prose";
  if (block.type === "list" || block.type === "blockquote")
    return someInBlock(block, fullWidthBlock, (node) => node.type === "image") ? "block" : "prose";
  return "prose";
}
/**
 * One block of a reply parsed into its top-level pieces, each carrying the block's context, so a
 * piece can share a bubble with pieces of other blocks. Prose renders as static HTML islands;
 * code, tables, math, diagrams, cards and first-party images are live React islands.
 */
export function parseBlock(
  {
    text,
    botId,
    messageId,
    userId,
    unavailable,
    inlineUi = false,
    live = false,
    breaks = false,
    readOnlyCards = false,
    hideInteractive = false,
  }: MessageMarkdownProps,
  itemwise = false,
): ReplyPiece[] {
  const context: BlockContext = {
    inlineUi,
    live,
    breaks,
    readOnlyCards,
    hideInteractive,
    actionableIds: new Set(hideInteractive ? [] : replyCardsFromText(text).map((card) => card.id)),
    botId,
    messageId,
    userId,
    unavailable,
    itemwise,
  };
  const pieces: ReplyPiece[] = [];
  parseMarkdown(text).forEach((block, index) => {
    // A line break between blocks, as in the HTML a Markdown converter writes, so the reply's text
    // keeps one block per line where it is read as text.
    if (index) pieces.push({ key: `space-${index}`, tag: undefined, kind: "space", node: "\n" });
    const tag = blockTag(block);
    const key = `${tag}-${index}`;
    // ReplyPieces wraps each top-level piece in a Fragment keyed by reply-wide position, so the
    // inner node uses a block-local key independent of how the reply was split.
    pieces.push({ key, tag, kind: pieceKind(block, tag), node: blockNode(block, tag, context) });
  });
  return pieces;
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
function useParsedBlocks(
  texts: string[],
  props: MessageMarkdownProps,
  itemwise: boolean,
): Parsed[] {
  const blocks = texts.map((text) => ({ ...props, text }));
  return useCachedMap(
    blocks,
    (old, block) => sameBlock(old.props, block),
    (block) => ({ props: block, pieces: parseBlock(block, itemwise) }),
  );
}

/**
 * A reply's pieces in order, flat or with its prose in bubbles. Each piece is keyed by its tag and
 * reply-wide index, and a bubble by its first piece, so neither remounts when streaming switches
 * between split blocks and a whole-reply parse.
 */
function ReplyPieces({ parsed, bubbles }: { parsed: Parsed[]; bubbles: boolean }) {
  let elementIndex = 0;
  const pieces = parsed.flatMap(({ pieces }) =>
    pieces.map((piece) => ({
      ...piece,
      key:
        piece.kind === "space"
          ? `space-${elementIndex}`
          : `${piece.tag ?? "piece"}-${elementIndex++}`,
    })),
  );
  const shown = (piece: (typeof pieces)[number]) => (
    <Fragment key={piece.key}>{piece.node}</Fragment>
  );
  if (!bubbles) return pieces.map(shown);
  return bubbleRuns(pieces).map((run) => {
    const first = run.pieces[0];
    if (!first) return null;
    return run.bubble ? (
      <div className="reply-bubble" key={`bubble:${first.key}`}>
        {run.pieces.map(shown)}
      </div>
    ) : (
      shown(first)
    );
  });
}

// A backtick fence's info string cannot hold a backtick, so a line such as ```code``` is inline code.
const fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const listItem = /^ {0,3}([-*+]|\d{1,9}[.)])([ \t]|$)/;
// CommonMark's line endings, and its blank line: one of only spaces and tabs. A no-break space is text.
const lineEnding = /\r\n|\r|\n/g;
const blank = (line: string) => /^[ \t]*$/.test(line);
// A list marker at any depth, and a fence indented past where the tracker below can see one.
const anyListItem = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const anyFence = /^[ \t]*(?:`{3,}|~{3,}|\$\$)/;
// A display-math opener at the margin: `$$` alone, or `$$…$$` on one line.
const mathFence = /^ {0,3}(\$\$.*)$/;
// A quote or list marker ahead of a line's content.
const containerMarker = String.raw`[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))`;
/**
 * Lines anywhere in a reply that the splitter cannot follow. A fence behind a quote or list marker
 * is invisible to the fence tracker below, which would then pair its indented closing line with
 * the next fence and skip what lies between.
 */
const wholeReply = new RegExp(String.raw`^(?:${containerMarker})+[ \t]*(?:\`{3,}|~{3,}|\$\$)`, "m");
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
 * which may continue a loose list above it. A `$$` display-math block holds its blank lines as a
 * fence does. Settled paragraphs before an `agent-ui` or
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
    if (line === undefined) continue;
    if (open && !blank(line) && indent(line) < openIndent) return null;
    listed ||= anyListItem.test(line);
    if (!open && listed && indent(line) > 3 && anyFence.test(line)) return null;
    // A `$$` display-math block holds blank lines like a fence, and closes on a line ending in `$$`.
    if (open === "$$") {
      if (closesMath(line)) open = undefined;
      continue;
    }
    const math = open ? null : mathFence.exec(line);
    const mathKind = math?.[1] !== undefined ? mathFenceOpening(math[1]) : null;
    if (mathKind) {
      if (mathKind === "open") [open, openIndent] = ["$$", indent(line)];
      continue;
    }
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
    const blockStart = starts[start];
    const blockEnd = ends[index - 1];
    if (blockStart !== undefined && blockEnd !== undefined)
      blocks.push(text.slice(blockStart, blockEnd));
    start = index + 1;
  }
  const tailStart = starts[start];
  if (tailStart !== undefined) blocks.push(text.slice(tailStart));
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
  return (
    <div className={bubbles ? "message-markdown reply-bubbles" : "message-markdown"}>
      <MessageBoundary text={props.text}>
        <ParsedReply props={props} bubbles={bubbles} streaming />
      </MessageBoundary>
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
  const [wasLive, setWasLive] = useState(live);
  if (live && !wasLive) setWasLive(true);
  if (!wasLive && !live) return <MessageMarkdown {...props} />;
  return (
    <>
      <StreamingMarkdown {...props} live={live} />
      {live && <span className="streaming-caret" aria-hidden="true" />}
    </>
  );
});
