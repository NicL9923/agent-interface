import { renderAsync } from "pele/lazy";

function diagramIdPrefix(source: string): string {
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `m${(hash >>> 0).toString(36)}`;
}

/**
 * Mermaid diagrams, drawn by Pele (a small Mermaid-to-SVG renderer) and loaded on demand the first
 * time a reply holds one. Each diagram type is its own chunk. Pele escapes labels, and links and
 * images are off, so `sanitizeSvg` is defense in depth: replies can repeat web content.
 */
export async function renderMermaid(source: string): Promise<string> {
  const trimmed = source.trim();
  const result = await renderAsync(trimmed, {
    idPrefix: diagramIdPrefix(trimmed),
    links: false,
    images: false,
    // Keep the author's direction; a wide diagram scales down to fit instead of turning.
    autoDirection: false,
  });
  return sanitizeSvg(result.svg);
}

const SVG_NS = "http://www.w3.org/2000/svg";
const ALLOWED_TAGS = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "title",
  "desc",
  "defs",
  "marker",
  "clippath",
  "lineargradient",
  "radialgradient",
  "stop",
  "pattern",
  "mask",
  "symbol",
]);
/** Attributes a diagram draws with, by name as written; anything else, such as a handler, goes. */
const ALLOWED_ATTRIBUTES = new Set([
  "alignment-baseline",
  "aria-describedby",
  "aria-hidden",
  "aria-label",
  "aria-labelledby",
  "aria-roledescription",
  "class",
  "clip-path",
  "clipPathUnits",
  "cx",
  "cy",
  "d",
  "data-icon",
  "data-id",
  "display",
  "dominant-baseline",
  "dx",
  "dy",
  "fill",
  "fill-opacity",
  "fill-rule",
  "font-family",
  "font-size",
  "font-style",
  "font-weight",
  "fx",
  "fy",
  "gradientTransform",
  "gradientUnits",
  "height",
  "id",
  "lengthAdjust",
  "marker-end",
  "marker-mid",
  "marker-start",
  "markerHeight",
  "markerUnits",
  "markerWidth",
  "mask",
  "maskContentUnits",
  "maskUnits",
  "offset",
  "opacity",
  "orient",
  "patternContentUnits",
  "patternTransform",
  "patternUnits",
  "points",
  "preserveAspectRatio",
  "r",
  "refX",
  "refY",
  "role",
  "rx",
  "ry",
  "stop-color",
  "stop-opacity",
  "stroke",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-opacity",
  "stroke-width",
  "style",
  "text-anchor",
  "text-decoration",
  "textLength",
  "transform",
  "viewBox",
  "visibility",
  "width",
  "x",
  "x1",
  "x2",
  "xml:space",
  "y",
  "y1",
  "y2",
]);
/** Style properties a diagram draws with, and its own `--name` variables; position and the like go. */
const ALLOWED_STYLE =
  /^(?:--[\w-]+|color|direction|dominant-baseline|fill|fill-opacity|font|font-family|font-size|font-style|font-weight|height|letter-spacing|max-width|opacity|rx|ry|stroke|stroke-dasharray|stroke-dashoffset|stroke-linecap|stroke-linejoin|stroke-opacity|stroke-width|text-anchor|text-decoration|text-transform|width|word-spacing)$/;
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const UNSAFE_VALUE =
  /javascript:|vbscript:|data:|expression\s*\(|@import|image-set\s*\(|\\|url\(\s*(?!['"]?#)/i;

/** The declarations of a style attribute that only draw, unchanged when it has no others. */
function drawingStyle(style: string): string {
  const declarations = style
    .split(";")
    .map((declaration) => declaration.trim())
    .filter(Boolean);
  const kept = declarations.filter((declaration) => {
    const colon = declaration.indexOf(":");
    return colon > 0 && ALLOWED_STYLE.test(declaration.slice(0, colon).trim().toLowerCase());
  });
  return kept.length === declarations.length ? style : kept.join(";");
}

/**
 * Keeps only drawing elements, their text, and the attributes and style properties they draw with:
 * no script, style sheet, foreign HTML, link, image or `use`, no comment, processing instruction or
 * CDATA (which an HTML parser reads differently than XML), no event handler, and no URL except a
 * same-document `url(#id)`.
 */
export function sanitizeSvg(markup: string): string {
  const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
  const root = doc.documentElement;
  if (
    root.localName !== "svg" ||
    root.namespaceURI !== SVG_NS ||
    doc.getElementsByTagName("parsererror").length
  ) {
    throw new Error("The diagram could not be read.");
  }
  // Its own stack, so a deeply nested diagram cannot overflow this one.
  const pending: Element[] = [root];
  while (pending.length) {
    const element = pending.pop()!;
    for (const attribute of [...element.attributes]) {
      if (
        !ALLOWED_ATTRIBUTES.has(attribute.name) ||
        (attribute.namespaceURI !== null && attribute.name !== "xml:space") ||
        UNSAFE_VALUE.test(attribute.value)
      ) {
        element.removeAttributeNode(attribute);
      } else if (attribute.name === "style") {
        const style = drawingStyle(attribute.value);
        if (style) attribute.value = style;
        else element.removeAttributeNode(attribute);
      }
    }
    for (const child of [...element.childNodes]) {
      if (child.nodeType === TEXT_NODE) continue;
      if (child.nodeType !== ELEMENT_NODE) {
        child.remove();
        continue;
      }
      const tag = child as Element;
      if (tag.namespaceURI !== SVG_NS || !ALLOWED_TAGS.has(tag.localName.toLowerCase())) {
        tag.remove();
      } else pending.push(tag);
    }
  }
  return new XMLSerializer().serializeToString(root);
}
