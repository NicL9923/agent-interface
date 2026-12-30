export const readable = ".message-markdown, .message-text";

/** Omit the code block's Copy / Wrap buttons. Highlighting can split one word over several spans. */
function readableText(item: HTMLElement) {
  let text = "";
  const nodes: { node: Node; start: number; end: number }[] = [];
  for (const block of item.querySelectorAll(readable)) {
    if (text) text += "\n";
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest(".markdown-code-header, .markdown-code-footer")) continue;
      const value = node.textContent;
      if (!value) continue;
      const start = text.length;
      text += value;
      nodes.push({ node, start, end: text.length });
    }
  }
  return { text, nodes };
}

export function shownMessages(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>("article[data-message-id]")].map((item) => ({
    id: item.dataset.messageId!,
    text: readableText(item).text,
  }));
}

/** Match against the original text, so Unicode casing cannot move DOM offsets. */
export function occurrences(text: string, needle: string) {
  if (!needle) return [];
  const literal = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.matchAll(new RegExp(literal, "giu"));
}

function spans(item: HTMLElement, needle: string) {
  const { text, nodes } = readableText(item);
  const result: StaticRangeInit[] = [];
  let i = 0;
  for (const match of occurrences(text, needle)) {
    const start = match.index,
      end = start + match[0].length;
    while (i < nodes.length) {
      const current = nodes[i];
      if (!current || current.end > start) break;
      i++;
    }
    const first = nodes[i];
    if (!first) break;
    while (i < nodes.length) {
      const current = nodes[i];
      if (!current || current.end >= end) break;
      i++;
    }
    const last = nodes[i] ?? nodes.at(-1);
    if (!last) break;
    result.push({
      startContainer: first.node,
      startOffset: start - first.start,
      endContainer: last.node,
      endOffset: end - last.start,
    });
  }
  return result;
}

function liveRange(span: StaticRangeInit) {
  const range = document.createRange();
  range.setStart(span.startContainer, span.startOffset);
  range.setEnd(span.endContainer, span.endOffset);
  return range;
}

export function matchRanges(item: HTMLElement, needle: string) {
  return spans(item, needle).map(liveRange);
}

export function matchStaticRanges(item: HTMLElement, needle: string): AbstractRange[] {
  return spans(item, needle).map((span) =>
    typeof StaticRange !== "undefined" ? new StaticRange(span) : liveRange(span),
  );
}
