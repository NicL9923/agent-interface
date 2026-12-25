export const readable = ".message-markdown, .message-text";
/** The words each shown message reads, without names, times or tool output. */
export function shownMessages(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>("article[data-message-id]")].map((item) => ({
    id: item.dataset.messageId!,
    text: [...item.querySelectorAll(readable)].map((node) => node.textContent ?? "").join("\n"),
  }));
}
function visitMatchSpans(
  item: HTMLElement,
  needle: string,
  visit: (node: Node, start: number, end: number) => void,
) {
  // An empty needle matches at every index forever; callers guard it, and so does this.
  if (!needle) return;
  for (const block of item.querySelectorAll(readable)) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = (node.textContent ?? "").toLocaleLowerCase();
      for (
        let at = text.indexOf(needle);
        at >= 0 && at + needle.length <= (node.textContent ?? "").length;
        at = text.indexOf(needle, at + needle.length)
      ) {
        visit(node, at, at + needle.length);
      }
    }
  }
}
/** Live DOM ranges of each match inside a message, for layout queries such as getBoundingClientRect. */
export function matchRanges(item: HTMLElement, needle: string) {
  const ranges: Range[] = [];
  visitMatchSpans(item, needle, (node, start, end) => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    ranges.push(range);
  });
  return ranges;
}
/** Static text ranges of each match inside a message, for the CSS highlight registry. */
export function matchStaticRanges(item: HTMLElement, needle: string): AbstractRange[] {
  const ranges: AbstractRange[] = [];
  const hasStatic = typeof StaticRange !== "undefined";
  visitMatchSpans(item, needle, (node, start, end) => {
    if (hasStatic) {
      ranges.push(
        new StaticRange({
          startContainer: node,
          startOffset: start,
          endContainer: node,
          endOffset: end,
        }),
      );
    } else {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      ranges.push(range);
    }
  });
  return ranges;
}
