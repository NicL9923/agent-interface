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
const UNSAFE_VALUE =
  /javascript:|vbscript:|data:|expression\s*\(|@import|image-set\s*\(|\\|url\(\s*(?!['"]?#)/i;

/**
 * Keeps only drawing elements and their presentation attributes: no script, style sheet, foreign
 * HTML, link, image or `use`, no event handler, and no URL except a same-document `url(#id)`.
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
  const clean = (element: Element) => {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (
        name.startsWith("on") ||
        name === "href" ||
        name.endsWith(":href") ||
        name === "src" ||
        name === "srcset" ||
        UNSAFE_VALUE.test(attribute.value)
      ) {
        element.removeAttribute(attribute.name);
      }
    }
    for (const child of [...element.children]) {
      if (child.namespaceURI !== SVG_NS || !ALLOWED_TAGS.has(child.localName.toLowerCase())) {
        child.remove();
      } else clean(child);
    }
  };
  clean(root);
  return new XMLSerializer().serializeToString(root);
}
