import type { ConversationOptions, Message } from "../../shared/types.js";
import { HISTORY_PAGE_TURNS, MAX_HISTORY_TURNS } from "../../shared/history.js";
import type { Store } from "../store.js";
import type { TranscriptMessage } from "../store-transcripts.js";

const publicMessage = ({
  seq: _seq,
  updatedAt: _updatedAt,
  sourceRuntime: _source,
  sourceRowId: _row,
  ...message
}: TranscriptMessage): Message => message;

/** A `transcript_messages` row, as `TranscriptRepository` reads it for its own pages. */
type TranscriptMessageRow = {
  seq: number;
  message_id: string;
  run_id: string | null;
  role: Message["role"];
  text: string;
  reasoning: string | null;
  tool_name: string | null;
  tool_call_json: string | null;
  files_json: string | null;
  sender_id: string | null;
  sender_name: string | null;
  origin_json: string | null;
  steered: number | null;
  interim: number | null;
  created_at: string | null;
  updated_at: number;
  source_runtime: string;
  source_row_id: string | null;
};

function messageFromTranscriptRow(row: TranscriptMessageRow): Message {
  return {
    id: row.message_id,
    role: row.role,
    text: row.text,
    ...(row.run_id === null ? {} : { runId: row.run_id }),
    ...(row.reasoning === null ? {} : { reasoning: row.reasoning }),
    ...(row.tool_name === null ? {} : { toolName: row.tool_name }),
    ...(row.tool_call_json === null ? {} : { toolCall: JSON.parse(row.tool_call_json) }),
    ...(row.files_json === null ? {} : { files: JSON.parse(row.files_json) }),
    ...(row.sender_id === null ? {} : { sender: { id: row.sender_id, name: row.sender_name! } }),
    ...(row.origin_json === null ? {} : { origin: JSON.parse(row.origin_json) }),
    ...(row.steered === null ? {} : { steered: Boolean(row.steered) }),
    ...(row.interim === null ? {} : { interim: Boolean(row.interim) }),
    ...(row.created_at === null ? {} : { createdAt: row.created_at }),
  };
}

/**
 * Reads a conversation, whole or as a window of turns. A window also returns, as its `context`,
 * every earlier message that carries files, with the provenance (text, origin, sender, tool
 * call) that viewer redaction needs to hide another member's private assistant.
 */
export function readConversationHistory(
  store: Pick<Store, "db" | "transcripts">,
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
  const { count } = store.db
    .prepare(
      "SELECT count(*) AS count FROM transcript_messages WHERE bot_id=? AND seq>=? AND seq<?",
    )
    .get(botId, lower, upper) as { count: number };
  const messages = count
    ? store.transcripts
        .listPage(botId, { limit: count, beforeSeq: upper })
        .messages.map(publicMessage)
    : [];
  const earlier = (
    store.db
      .prepare("SELECT count(*) AS count FROM transcript_messages WHERE bot_id=? AND seq<?")
      .get(botId, lower) as { count: number }
  ).count;
  const context = (
    store.db
      .prepare(
        "SELECT * FROM transcript_messages WHERE bot_id=? AND seq<? AND files_json IS NOT NULL ORDER BY seq",
      )
      .all(botId, lower) as TranscriptMessageRow[]
  ).flatMap((row) => {
    const message = messageFromTranscriptRow(row);
    return message.files?.length ? [message] : [];
  });
  return {
    messages,
    window: {
      earlier,
      context,
      ...(window.before && seq !== undefined && { before: window.before }),
    },
  };
}
