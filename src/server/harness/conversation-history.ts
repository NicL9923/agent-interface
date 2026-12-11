import type { ConversationOptions, Message } from "../../shared/types.js";
import { HISTORY_PAGE_TURNS, MAX_HISTORY_TURNS } from "../../shared/history.js";
import type { Store } from "../store.js";
import type { TranscriptMessage } from "../store-transcripts.js";

/** A saved message as the runtime answers it, without the store's bookkeeping. */
export const publicMessage = ({
  seq: _seq,
  updatedAt: _updatedAt,
  sourceRuntime: _source,
  sourceRowId: _row,
  ...message
}: TranscriptMessage): Message => message;

/**
 * Reads a conversation, whole or as a window of turns. A window also returns, as its `context`,
 * every earlier message that carries files, with the provenance (text, origin, sender, tool
 * call) that viewer redaction needs to hide another member's private assistant.
 */
export function readConversationHistory(
  store: Pick<Store, "transcripts">,
  botId: string,
  options: ConversationOptions,
) {
  if (options.history === false) return { messages: [] };
  const window = options.window;
  if (!window) {
    const count = store.transcripts.syncState(botId)?.messageCount ?? 0;
    return {
      messages: count
        ? store.transcripts.listPage(botId, { limit: count }).messages.map(publicMessage)
        : [],
    };
  }

  const boundary = window.before ?? window.start;
  const seq = boundary === undefined ? undefined : store.transcripts.messageSeq(botId, boundary);
  let remaining = Math.min(MAX_HISTORY_TURNS, Math.max(0, window.turns ?? HISTORY_PAGE_TURNS));
  if (window.start && seq === undefined) remaining = Math.max(HISTORY_PAGE_TURNS, remaining);
  if (window.start && seq !== undefined && window.turns === undefined) remaining = 0;
  let from = window.start ? seq : undefined;
  let before = seq;
  while (remaining > 0) {
    const page = store.transcripts.listPage(botId, { limit: 128, beforeSeq: before });
    for (const row of page.messages.reverse()) {
      from = row.seq;
      if (row.role === "user" && !row.steered && --remaining === 0) break;
    }
    if (!page.hasMore) break;
    before = page.oldestSeq ?? undefined;
  }
  const upper = window.before && seq !== undefined ? seq : Number.MAX_SAFE_INTEGER;
  const lower = from ?? upper;
  const count = store.transcripts.countInRange(botId, lower, upper);
  const messages = count
    ? store.transcripts
        .listPage(botId, { limit: count, beforeSeq: upper })
        .messages.map(publicMessage)
    : [];
  const earlier = store.transcripts.countBeforeSeq(botId, lower);
  const context = store.transcripts.listFilesBeforeSeq(botId, lower).map(publicMessage);
  return {
    messages,
    window: {
      earlier,
      context,
      ...(window.before && seq !== undefined && { before: window.before }),
    },
  };
}
