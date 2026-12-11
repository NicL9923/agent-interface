import type { Block, Inline, ListItem } from "./markdown-parser";

/**
 * Escaped HTML for the parsed tree. Every character of reply text passes through `escapeHtml`, and
 * every URL through `safeUrl` and `openableHref`, so a static island can hold only the elements and
 * attributes written here. Raw HTML never reaches this point: the parser drops it.
 */

export interface RenderOptions {
  /** Single line breaks inside prose render as `<br>`, as in a person's chat message. */
  breaks?: boolean;
  /** Typesets TeX once the math module has loaded; null or a failure leaves the TeX source. */
  tex?: ((source: string, display: boolean) => string | null) | null;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const escapeHtml = (value: string) => value.replace(/[&<>"]/g, (c) => ESCAPES[c]);

/**
 * A URL with a protocol other than the web's, mail's or chat's is not followed at all, as
 * React Markdown's default transform treated it: `javascript:` and `data:` become plain text.
 */
export function safeUrl(url: string): string {
  const colon = url.indexOf(":");
  const slash = url.search(/[/?#]/);
  if (colon < 0 || (slash >= 0 && colon > slash)) return url;
  return /^(?:https?|ircs?|mailto|xmpp|tel)$/i.test(url.slice(0, colon)) ? url : "";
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
export const LOCAL_FILE_TITLE =
  "On the assistant's computer. Ask it to share the file to open it here.";

const attr = (name: string, value: string | undefined) =>
  value === undefined ? "" : ` ${name}="${escapeHtml(value)}"`;

/** A first-party image the reader opens in the app's lightbox; it needs a live React island. */
export const isInlineImage = (node: Inline) =>
  node.type === "image" && isSignedFilePath(safeUrl(node.src));

/** The source of a formula as it was written, shown until (or instead of) the typeset formula. */
export const texSource = (source: string, display: boolean) =>
  display ? `$$${source}$$` : `$${source}$`;

/** A formula typeset, or its escaped TeX source until the math module loads or when TeX is invalid. */
export const mathInnerHtml = (source: string, display: boolean, options: RenderOptions) =>
  options.tex?.(source, display) ?? escapeHtml(texSource(source, display));

export function mathHtml(source: string, display: boolean, options: RenderOptions): string {
  return `<span class="markdown-math" data-math="${display ? "display" : "inline"}">${mathInnerHtml(source, display, options)}</span>`;
}

export function inlineHtml(nodes: Inline[], options: RenderOptions): string {
  let html = "";
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        html += escapeHtml(node.value);
        break;
      case "softbreak":
        html += options.breaks ? "<br>\n" : "\n";
        break;
      case "hardbreak":
        html += "<br>\n";
        break;
      case "code":
        html += `<code>${escapeHtml(node.value)}</code>`;
        break;
      case "emphasis":
        html += `<em>${inlineHtml(node.children, options)}</em>`;
        break;
      case "strong":
        html += `<strong>${inlineHtml(node.children, options)}</strong>`;
        break;
      case "delete":
        html += `<del>${inlineHtml(node.children, options)}</del>`;
        break;
      case "math":
        html += mathHtml(node.value, node.display, options);
        break;
      case "footnoteRef":
        html += `<sup class="markdown-footnote-ref">${node.index}</sup>`;
        break;
      case "link": {
        const href = safeUrl(node.href);
        const inner = inlineHtml(node.children, options);
        if (openableHref(href)) {
          html += href.startsWith("#")
            ? `<a${attr("href", href)}${attr("title", node.title)}>${inner}</a>`
            : `<a${attr("href", href)}${attr("title", node.title)} target="_blank" rel="noopener noreferrer">${inner}</a>`;
        } else if (href) {
          html += `<span class="markdown-local-file"${attr("title", LOCAL_FILE_TITLE)}>${inner}</span>`;
        } else html += `<span>${inner}</span>`;
        break;
      }
      case "image": {
        const src = safeUrl(node.src);
        html += openableHref(src)
          ? `<a${attr("href", src)}${attr("title", node.title)} target="_blank" rel="noopener noreferrer">${escapeHtml(
              node.alt ? `Open image: ${node.alt}` : "Open image",
            )}</a>`
          : `<span>${escapeHtml(node.alt || "Image unavailable")}</span>`;
        break;
      }
    }
  }
  return html;
}

/** The attributes a block's own element carries, shared by static and live renders. */
export function blockAttributes(block: Block): Record<string, string | number> {
  if (block.type === "list") {
    const attributes: Record<string, string | number> = {};
    if (block.ordered && block.start !== 1) attributes.start = block.start;
    if (block.items.some((item) => item.checked !== null))
      attributes.className = "contains-task-list";
    return attributes;
  }
  if (block.type === "footnotes") return { className: "markdown-footnotes" };
  return {};
}

/** The element a top-level block renders as, which bubbles group by. */
export function blockTag(block: Block): string {
  switch (block.type) {
    case "paragraph":
      return "p";
    case "heading":
      return `h${block.level}`;
    case "thematicBreak":
      return "hr";
    case "code":
      return "pre";
    case "math":
      return "div";
    case "blockquote":
      return "blockquote";
    case "list":
      return block.ordered ? "ol" : "ul";
    case "table":
      return "table";
    case "footnotes":
      return "section";
  }
}

const checkbox = (checked: boolean) =>
  `<input type="checkbox" disabled${checked ? " checked" : ""}> `;

/** A list item's content; a tight list's paragraphs sit in the item with no `<p>`. */
export function itemInnerHtml(item: ListItem, tight: boolean, options: RenderOptions): string {
  return item.children
    .map((child, index) => {
      const box = index === 0 && item.checked !== null ? checkbox(item.checked) : "";
      if (child.type === "paragraph") {
        const inner = box + inlineHtml(child.children, options);
        return tight ? inner : `<p>${inner}</p>`;
      }
      return box + blockHtml(child, options);
    })
    .join("\n");
}
export const itemClass = (item: ListItem) => (item.checked === null ? "" : "task-list-item");

/** The HTML inside a block's own element. */
export function blockInnerHtml(block: Block, options: RenderOptions): string {
  switch (block.type) {
    case "paragraph":
    case "heading":
      return inlineHtml(block.children, options);
    case "thematicBreak":
      return "";
    case "blockquote":
      return block.children.map((child) => blockHtml(child, options)).join("\n");
    case "list":
      return block.items
        .map(
          (item) =>
            `<li${item.checked === null ? "" : ` class="${itemClass(item)}"`}>${itemInnerHtml(item, block.tight, options)}</li>`,
        )
        .join("\n");
    case "table":
      return tableInnerHtml(block, options);
    case "footnotes":
      return `<ol>${block.items
        .map((item) => `<li>${item.map((child) => blockHtml(child, options)).join("\n")}</li>`)
        .join("\n")}</ol>`;
    case "code":
      return `<code>${escapeHtml(block.value)}</code>`;
    case "math":
      return mathHtml(block.value, true, options);
  }
}

export function tableInnerHtml(
  block: Extract<Block, { type: "table" }>,
  options: RenderOptions,
): string {
  const cell = (tag: "th" | "td", content: Inline[], column: number) => {
    const align = block.align[column];
    return `<${tag}${align ? ` style="text-align:${align}"` : ""}>${inlineHtml(content, options)}</${tag}>`;
  };
  const head = `<thead><tr>${block.head.map((content, column) => cell("th", content, column)).join("")}</tr></thead>`;
  const body = block.rows.length
    ? `<tbody>${block.rows
        .map(
          (row) => `<tr>${row.map((content, column) => cell("td", content, column)).join("")}</tr>`,
        )
        .join("")}</tbody>`
    : "";
  return head + body;
}

/** A whole block as HTML, as it shows nested inside a static island. */
export function blockHtml(block: Block, options: RenderOptions): string {
  if (block.type === "thematicBreak") return "<hr>";
  if (block.type === "code") return `<pre>${blockInnerHtml(block, options)}</pre>`;
  if (block.type === "math")
    return `<div class="markdown-math-block">${blockInnerHtml(block, options)}</div>`;
  const tag = blockTag(block);
  const attributes = blockAttributes(block);
  const open = Object.entries(attributes)
    .map(([name, value]) => attr(name === "className" ? "class" : name, String(value)))
    .join("");
  return `<${tag}${open}>${blockInnerHtml(block, options)}</${tag}>`;
}

function someInline(nodes: Inline[], test: (node: Inline) => boolean): boolean {
  return nodes.some(
    (node) =>
      test(node) ||
      ((node.type === "emphasis" ||
        node.type === "strong" ||
        node.type === "delete" ||
        node.type === "link") &&
        someInline(node.children, test)),
  );
}
/** Whether a block, or anything in it, passes `blockTest` or holds inline content passing `inlineTest`. */
export function someInBlock(
  block: Block,
  blockTest: (block: Block) => boolean,
  inlineTest: (node: Inline) => boolean,
): boolean {
  if (blockTest(block)) return true;
  switch (block.type) {
    case "paragraph":
    case "heading":
      return someInline(block.children, inlineTest);
    case "blockquote":
      return block.children.some((child) => someInBlock(child, blockTest, inlineTest));
    case "list":
      return block.items.some((item) =>
        item.children.some((child) => someInBlock(child, blockTest, inlineTest)),
      );
    case "table":
      return [block.head, ...block.rows].some((row) =>
        row.some((cell) => someInline(cell, inlineTest)),
      );
    case "footnotes":
      return block.items.some((item) =>
        item.some((child) => someInBlock(child, blockTest, inlineTest)),
      );
    default:
      return false;
  }
}
const never = () => false;
/** Whether a block holds inline math, which typesets once the math module loads. */
export const holdsMath = (block: Block) =>
  someInBlock(block, never, (node) => node.type === "math");
