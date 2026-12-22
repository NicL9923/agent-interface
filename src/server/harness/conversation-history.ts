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
  let turns = Math.min(MAX_HISTORY_TURNS, Math.max(0, window.turns ?? HISTORY_PAGE_TURNS));
  if (window.start && seq === undefined) turns = Math.max(HISTORY_PAGE_TURNS, turns);
  if (window.start && seq !== undefined && window.turns === undefined) turns = 0;
  const upper = window.before && seq !== undefined ? seq : Number.MAX_SAFE_INTEGER;
  const anchor = seq ?? upper;
  const lower = turns > 0 ? store.transcripts.turnStartSeq(botId, anchor, turns) : anchor;
  const messages = store.transcripts.listRange(botId, lower, upper).map(publicMessage);
  const earlier = store.transcripts.countBeforeSeq(botId, lower);
  let context: Message[] | undefined;
  return {
    messages,
    window: {
      earlier,
      beforeSeq: lower,
      // Read only when asked for: a page counts its earlier files from `beforeSeq` without them.
      get context() {
        return (context ??= store.transcripts.listFilesBeforeSeq(botId, lower).map(publicMessage));
      },
      ...(window.before && seq !== undefined && { before: window.before }),
    },
  };
}
