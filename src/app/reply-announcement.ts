import { replyCardsFromText } from "../shared/reply-cards";
import type { Message } from "../shared/types";
import { isConversationReply } from "../shared/message-origin";
import type { SavedConversation } from "./storage";
/** The assistant can still add to its reply in these states. */
const replying = new Set(["thinking", "working"]);
const SNIPPET_LENGTH = 200;
export interface ReplyWatch {
  /** The newest saved message already accounted for. Pages of older history never move it. */
  lastId?: string | undefined;
  /**
   * A reply that arrived while the assistant was still working: its last row, which may be the unsaved tail, the
   * words of the saved rows before it, and the turn it belongs to.
   */
  waiting?: Message | undefined;
  waitingBefore?: string[] | undefined;
  waitingTurn?: string | undefined;
  /** An unsaved reply already read, or already there on load, until its saved rows arrive. */
  heard?: { text: string; turn?: string | undefined } | undefined;
}
// The server shows the unsaved tail of a reply as a message that is replaced by saved rows with new IDs.
const saved = (message: Message) => !message.id.endsWith("-inflight");
const speakable = isConversationReply;
function words(message: Message) {
  const count = message.files?.length ?? 0;
  return count && !message.text.trim()
    ? `${count} file${count === 1 ? "" : "s"} ready`
    : message.text;
}
function describeResult(text: string) {
  const cards = replyCardsFromText(text);
  if (cards.length)
    return cards
      .map((card) => {
        if (card.type === "checklist" || card.type === "itinerary") {
          return `${card.title} ${card.type}, ${card.items.length} item${card.items.length === 1 ? "" : "s"}`;
        }
        if (card.type === "form")
          return `${card.title}, ${card.fields.length} question${card.fields.length === 1 ? "" : "s"} to answer`;
        return `${card.title}, ${card.type === "email" ? "email draft" : "calendar proposal"}`;
      })
      .join(". ");
  return /^(?:```|~~~)wildbots-html/m.test(text) ? "Interactive view ready" : "Code block ready";
}
/** Markdown read aloud as written would spell out its symbols, so keep only the words. */
export function replySnippet(text: string) {
  let plain = text
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1\s*$/gm, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, " ")
    .replace(/[`*_~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain && /^(?:```|~~~)/m.test(text)) plain = describeResult(text);
  return plain.length > SNIPPET_LENGTH ? `${plain.slice(0, SNIPPET_LENGTH).trimEnd()}…` : plain;
}
/** Streamed and saved copies of the same words separate them differently, so compare without whitespace. */
const bare = (text: string) => text.replace(/\s+/g, "");
/**
 * What is left of a reply's parts after the last run of them that spells the words already read aloud.
 * The run can be the whole reply, its tail or its head. With no such run, nothing was read and all of it is left.
 */
function afterHeard(parts: string[], heard: string): string[] {
  const words = bare(heard);
  for (let end = parts.length; end > 0; end--) {
    for (let start = 0; start < end; start++)
      if (bare(parts.slice(start, end).join("")) === words) return parts.slice(end);
  }
  return parts;
}
/**
 * Decides whether a refreshed conversation holds a reply to read out. Only a message after
 * the last one seen counts, so history above it, the first load and a switch stay quiet,
 * and a reply waits until the assistant stops working, so it is read once rather than as it grows.
 * A turn can save its reply as several rows, such as text, a tool call and more text, and the reply is
 * all of them, joined, including the rows of an earlier read that were still waiting. An unsaved reply
 * that was already read is not read again when saved rows replace it, however many rows they are.
 */
export function watchReplies(
  watch: ReplyWatch,
  conversation: SavedConversation,
  baseline: boolean,
): { watch: ReplyWatch; reply?: Message } {
  const { messages } = conversation;
  // Steered guidance belongs to the running turn; only a new prompt changes its identity.
  const turnAt = (index: number) =>
    messages
      .slice(0, index + 1)
      .findLast((message) => message.role === "user" && message.steered !== true)?.id;
  const tail = messages.at(-1);
  const unsaved = tail && !saved(tail) && speakable(tail) ? tail : undefined;
  const unsavedHeard = unsaved && { text: words(unsaved), turn: turnAt(messages.length - 1) };
  const lastId = messages.findLast(saved)?.id;
  const known =
    watch.lastId === undefined ? -1 : messages.findIndex((message) => message.id === watch.lastId);
  // A conversation that no longer contains the last message seen was replaced, not extended.
  if (baseline || (watch.lastId !== undefined && known < 0))
    return { watch: { lastId, heard: unsavedHeard } };
  const arrivedAt = messages.findLastIndex(
    (message, index) => index > known && saved(message) && speakable(message),
  );
  const arrived = messages[arrivedAt];
  const heard = watch.heard;
  // The reply is every speakable saved row of the newest turn that arrived since the last read, and the rows
  // of that turn an earlier read held back while the assistant was still working, saved or not. A saved row
  // can grow in place while that lasts, so a held one is read again from the conversation. The newest turn is
  // the one the unsaved tail belongs to, or else the one of the newest saved row.
  const newest = unsaved ? messages.length - 1 : arrivedAt;
  const turnStart = messages.findLastIndex(
    (message, index) => index <= newest && message.role === "user" && message.steered !== true,
  );
  const heldRow =
    watch.waiting &&
    (messages.find((message) => message.id === watch.waiting?.id) ?? watch.waiting);
  const held =
    watch.waiting && watch.waitingTurn === turnAt(newest)
      ? [...(watch.waitingBefore ?? []), ...(heldRow && saved(heldRow) ? [words(heldRow)] : [])]
      : [];
  let parts =
    arrived || unsaved
      ? [
          ...held,
          ...messages
            .slice(Math.max(known, turnStart) + 1, newest + 1)
            .filter((message) => saved(message) && speakable(message))
            .map(words),
        ]
      : [];
  // The saved rows of a reply that was already read replace it silently, and only rows after what was read are new.
  if (!unsaved && arrived && heard && turnAt(arrivedAt) === heard.turn) {
    parts = afterHeard(parts, heard.text);
    if (!parts.length) return { watch: { lastId } };
  }
  const unread =
    unsaved && unsavedHeard && (words(unsaved) !== heard?.text || unsavedHeard.turn !== heard.turn)
      ? unsaved
      : undefined;
  // The row that ends the reply, the words of the rows before it, and the turn they belong to.
  let last: Message | undefined,
    before: string[] = [],
    turn = watch.waitingTurn;
  if (unsaved) {
    last = unread;
    before = parts;
    turn = unsavedHeard?.turn;
  } else if (arrived) {
    last = arrived;
    before = parts.slice(0, -1);
    turn = turnAt(arrivedAt);
  } else {
    last = heldRow;
    before = watch.waitingBefore ?? [];
  }
  if (last && !replying.has(conversation.activity.state)) {
    return {
      watch: { lastId, heard: last === unsaved ? unsavedHeard : heard },
      reply: {
        ...last,
        text: before.length
          ? [...before, words(last)].map((part) => part.trim()).join("\n\n")
          : words(last),
      },
    };
  }
  return {
    watch: {
      lastId,
      waiting: last,
      waitingBefore: before.length ? before : undefined,
      waitingTurn: last ? turn : undefined,
      heard,
    },
  };
}
