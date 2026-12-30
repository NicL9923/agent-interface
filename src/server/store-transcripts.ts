import { excerpt } from "../shared/event-copy.js";
import { isActivityMessage } from "../shared/message-origin.js";
import { markdownPlain } from "../shared/plain-text.js";
import type { FileRef, Message, ToolCall, MessageOrigin } from "../shared/types.js";
import { type PrivateOwner, privateOwners, readOrigin, recallable } from "./turn-privacy.js";
import type { StoreDatabase } from "./store-database.js";
import type { ReviewRepository } from "./store-reviews.js";
import {
  searchTranscriptRows,
  TranscriptSearchBackfill,
  type TranscriptSearchHit,
  type TranscriptSearchOptions,
} from "./transcript-search.js";

export type TranscriptMessageInput = Message & { sourceRowId?: string };
export type TranscriptMessage = TranscriptMessageInput & {
  seq: number;
  updatedAt: number;
  sourceRuntime: string;
};
declare const clearedForPrompt: unique symbol;
/** A saved message cleared for the readers of what a model is writing. Only `forPrompt` makes one. */
export type PromptMessage = TranscriptMessage & { readonly [clearedForPrompt]: true };
export type PromptHistory = ReturnType<TranscriptRepository["forPrompt"]>;
export type TranscriptPage = {
  messages: TranscriptMessage[];
  hasMore: boolean;
  oldestSeq: number | null;
  newestSeq: number | null;
};
export type TranscriptSyncState = {
  botId: string;
  sourceRuntime: string;
  canonicalSource: "local";
  lastSyncedAt: number | null;
  lastMessageId: string | null;
  messageCount: number;
};

type MessageRow = {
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

// A tool row's `text` is its call's result, so `tool_call_json` omits a matching result and sets
// `resultInText: true`. `toolCallFromRow` keeps reading both shapes for older rows.

/** `tool_call_json` for a message, leaving a result that repeats `text` in `text`. */
export function toolCallColumn({
  toolCall,
  text,
}: Pick<Message, "toolCall" | "text">): string | null {
  if (!toolCall) return null;
  if (!text || toolCall.result !== text) return JSON.stringify(toolCall);
  const { result: _result, ...call } = toolCall;
  return JSON.stringify({ ...call, resultInText: true });
}

/** The call a row holds, in either shape. */
export function toolCallFromRow(json: string, text: string): ToolCall {
  const { resultInText, ...call } = JSON.parse(json) as ToolCall & { resultInText?: true };
  return resultInText ? { ...call, result: text } : call;
}

/** Space-separated visible attachment names, stored in `file_names` so FTS5 snippets read them. */
function fileNamesText(files: readonly FileRef[] | undefined): string | null {
  if (!files?.length) return null;
  const names = files
    .filter(
      (file): file is FileRef =>
        Boolean(file) && typeof file === "object" && typeof file.name === "string",
    )
    .map((file) => file.name);
  return names.length ? names.join(" ") : null;
}

function messageFromRow(row: MessageRow, owner: string | undefined): TranscriptMessage {
  return {
    id: row.message_id,
    role: row.role,
    text: row.text,
    seq: row.seq,
    updatedAt: row.updated_at,
    sourceRuntime: row.source_runtime,
    ...(row.run_id === null ? {} : { runId: row.run_id }),
    ...(row.reasoning === null ? {} : { reasoning: row.reasoning }),
    ...(row.tool_name === null ? {} : { toolName: row.tool_name }),
    ...(row.tool_call_json === null
      ? {}
      : { toolCall: toolCallFromRow(row.tool_call_json, row.text) }),
    ...(row.files_json === null ? {} : { files: JSON.parse(row.files_json) as FileRef[] }),
    ...(row.sender_id === null ? {} : { sender: { id: row.sender_id, name: row.sender_name! } }),
    ...(row.origin_json === null ? {} : { origin: readOrigin(row.origin_json, owner) }),
    ...(row.steered === null ? {} : { steered: Boolean(row.steered) }),
    ...(row.interim === null ? {} : { interim: Boolean(row.interim) }),
    ...(row.created_at === null ? {} : { createdAt: row.created_at }),
    ...(row.source_row_id === null ? {} : { sourceRowId: row.source_row_id }),
  };
}

/**
 * Counts, per assistant, the changes to saved messages that carry files. Temporary, so it lives with this
 * connection and leaves the database as it was, and triggers, so no write can forget to count itself.
 */
const fileRevisionSchema = `
  CREATE TEMP TABLE IF NOT EXISTS transcript_file_revisions(bot_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
  ${[
    ["insert", "new", "new.files_json IS NOT NULL"],
    ["update", "new", "new.files_json IS NOT NULL OR old.files_json IS NOT NULL"],
    ["delete", "old", "old.files_json IS NOT NULL"],
  ]
    .map(
      ([event, row, when]) => `
  CREATE TEMP TRIGGER IF NOT EXISTS transcript_file_revision_${event}
  AFTER ${(event ?? "").toUpperCase()} ON main.transcript_messages WHEN ${when} BEGIN
    INSERT INTO transcript_file_revisions VALUES(${row}.bot_id,1)
    ON CONFLICT(bot_id) DO UPDATE SET revision=revision+1;
  END;`,
    )
    .join("")}
`;

/** A finished message with something in it: not a passing note between tool calls. */
const SETTLED_TEXT = "interim IS NOT 1 AND trim(text, char(32,9,10,13))<>''";

/** One canonical ordering per bot. Append and snapshot inputs are oldest first. */
export class TranscriptRepository {
  private readonly previewCache = new Map<
    string,
    { messageId: string; text: string; at?: string } | undefined
  >();

  readonly searchIndex: TranscriptSearchBackfill;

  constructor(
    private readonly database: StoreDatabase,
    private readonly reviews: ReviewRepository,
    private readonly privateOwner: PrivateOwner,
  ) {
    this.searchIndex = new TranscriptSearchBackfill(database);
    database.db.exec(fileRevisionSchema);
  }
  private messages(botId: string, rows: MessageRow[]) {
    const owner = this.privateOwner(botId);
    return rows.map((row) => messageFromRow(row, owner));
  }
  private get db() {
    return this.database.db;
  }

  /**
   * Earlier messages as the readers of one turn may see them. Whatever puts history into a prompt
   * takes this, so a raw row cannot reach a model by omission. With no turn, only what everyone who
   * sees the assistant may read.
   */
  forPrompt(botId: string, turn?: MessageOrigin) {
    const readable = (messages: readonly TranscriptMessage[]) =>
      messages.filter((message) =>
        recallable(message, botId, turn, this.privateOwner),
      ) as PromptMessage[];
    return {
      readable,
      recent: (options: { limit: number; beforeSeq?: number }) =>
        readable(this.listPage(botId, options).messages),
      since: (sinceMs: number, limit: number) =>
        readable(this.listConversationSince(botId, sinceMs, limit)),
    };
  }

  /**
   * Whose private words a session opened for this turn may hold. A turn with another answer needs
   * another session, since the provider remembers what a session was told.
   */
  promptAudience(botId: string, turn?: MessageOrigin) {
    const owner = this.privateOwner(botId);
    const others = privateOwners(turn, this.privateOwner)
      .filter((id) => id !== owner)
      .sort();
    return { owner: owner ?? null, others };
  }

  getMessageFiles(botId: string, messageId: string): FileRef[] | undefined {
    const row = this.db
      .prepare("SELECT files_json FROM transcript_messages WHERE bot_id=? AND message_id=?")
      .get(botId, messageId) as { files_json: string | null } | undefined;
    if (!row?.files_json) return undefined;
    try {
      const parsed = JSON.parse(row.files_json) as unknown;
      return Array.isArray(parsed) && parsed.length ? (parsed as FileRef[]) : undefined;
    } catch {
      return undefined;
    }
  }

  appendMessages(
    botId: string,
    messages: readonly TranscriptMessageInput[],
    sourceRuntime: string,
  ) {
    const state = this.database.transaction(() => {
      const now = Date.now();
      const previous = this.syncState(botId);
      let lastAllocatedSeq = this.lastAllocatedSeq(botId);
      let messageCount = previous?.messageCount ?? 0;
      let lastMessageId = previous?.lastMessageId ?? null;
      for (const message of messages) {
        const seq = this.upsert(botId, lastAllocatedSeq + 1, message, sourceRuntime, now);
        if (seq !== undefined && seq > lastAllocatedSeq) {
          messageCount++;
          lastAllocatedSeq = seq;
          lastMessageId = message.id;
        }
      }
      return this.saveSyncState(
        botId,
        sourceRuntime,
        now,
        messageCount,
        lastMessageId,
        lastAllocatedSeq,
      );
    });
    this.previewCache.delete(botId);
    return state;
  }

  /** Rewrite the history in snapshot order, preserving seqs for the longest prefix still in order. */
  replaceFromSnapshot(
    botId: string,
    messages: readonly TranscriptMessageInput[],
    sourceRuntime: string,
  ) {
    const state = this.database.transaction(() => {
      const now = Date.now();
      let lastAllocatedSeq = this.lastAllocatedSeq(botId);
      // Map keeps the first occurrence's position and the last occurrence's payload, like append.
      const snapshot = new Map(messages.map((message) => [message.id, message]));
      const existing = this.db
        .prepare("SELECT message_id, seq FROM transcript_messages WHERE bot_id=?")
        .all(botId) as { message_id: string; seq: number }[];
      const existingSeqs = new Map(existing.map((row) => [row.message_id, row.seq]));
      const kept = new Set<number>();
      let lastSeq = 0;
      for (const id of snapshot.keys()) {
        const seq = existingSeqs.get(id);
        if (seq === undefined || seq <= lastSeq) break;
        kept.add(seq);
        lastSeq = seq;
      }
      const remove = this.db.prepare("DELETE FROM transcript_messages WHERE bot_id=? AND seq=?");
      for (const { seq } of existing) if (!kept.has(seq)) remove.run(botId, seq);

      let lastMessageId: string | null = null;
      for (const message of snapshot.values()) {
        const seq = this.upsert(botId, lastAllocatedSeq + 1, message, sourceRuntime, now);
        if (seq !== undefined && seq > lastAllocatedSeq) lastAllocatedSeq = seq;
        lastMessageId = message.id;
      }
      this.reviews.prune(botId);
      return this.saveSyncState(
        botId,
        sourceRuntime,
        now,
        snapshot.size,
        lastMessageId,
        lastAllocatedSeq,
      );
    });
    this.previewCache.delete(botId);
    return state;
  }

  /** Oldest-first public history. Use row positions, not seq arithmetic, since
   * snapshot replacements can leave gaps in the sequence. */
  historyPage(botId: string, offset: number, limit: number, messageId?: string, afterSeq?: number) {
    const seq = messageId ? this.messageSeq(botId, messageId) : undefined;
    if (seq !== undefined) offset = Math.floor(this.countBeforeSeq(botId, seq) / limit) * limit;
    if (afterSeq !== undefined) offset = this.countBeforeSeq(botId, afterSeq + 1);
    const rows = (
      afterSeq === undefined
        ? this.db
            .prepare(
              "SELECT * FROM transcript_messages WHERE bot_id=? ORDER BY seq LIMIT ? OFFSET ?",
            )
            .all(botId, limit + 1, offset)
        : this.db
            .prepare(
              "SELECT * FROM transcript_messages WHERE bot_id=? AND seq>? ORDER BY seq LIMIT ?",
            )
            .all(botId, afterSeq, limit + 1)
    ) as MessageRow[];
    const cursor = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      ...(cursor ? { nextAfterSeq: cursor.seq } : {}),
      offset,
      hasMore: rows.length > limit,
      messages: this.messages(botId, rows.slice(0, limit)),
      ...(seq !== undefined ? { targetMessageId: messageId } : {}),
    };
  }

  /** Pages contain the newest eligible rows in conversation order, oldest first. */
  listPage(
    botId: string,
    { limit, beforeSeq }: { limit: number; beforeSeq?: number },
  ): TranscriptPage {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit === Number.MAX_SAFE_INTEGER)
      throw new RangeError("Invalid transcript limit.");
    if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0))
      throw new RangeError("Invalid transcript cursor.");
    const rows = this.db
      .prepare(
        `SELECT * FROM transcript_messages WHERE bot_id=?${beforeSeq === undefined ? "" : " AND seq<?"}
        ORDER BY seq DESC LIMIT ?`,
      )
      .all(
        ...(beforeSeq === undefined ? [botId, limit + 1] : [botId, beforeSeq, limit + 1]),
      ) as MessageRow[];
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const messages = this.messages(botId, rows.reverse());
    return {
      messages,
      hasMore,
      oldestSeq: messages[0]?.seq ?? null,
      newestSeq: messages.at(-1)?.seq ?? null,
    };
  }

  /**
   * The saved message holding tool call `callId`: the one `messageId` names, or else the latest that holds it, since a
   * provider may reuse a call ID across turns.
   */
  toolCallMessage(
    botId: string,
    callId: string,
    messageId?: string,
  ): TranscriptMessage | undefined {
    const row = (
      messageId === undefined
        ? this.db
            .prepare(
              `SELECT * FROM transcript_messages WHERE bot_id=? AND tool_call_json IS NOT NULL
               AND json_extract(tool_call_json,'$.id')=? ORDER BY seq DESC LIMIT 1`,
            )
            .get(botId, callId)
        : this.db
            .prepare("SELECT * FROM transcript_messages WHERE bot_id=? AND message_id=?")
            .get(botId, messageId)
    ) as MessageRow | undefined;
    const message = row && this.messages(botId, [row])[0];
    return message?.toolCall?.id === callId ? message : undefined;
  }

  /** The hand-off a run answered, if it answered one. */
  runOrigin(botId: string, runId: string): MessageOrigin | undefined {
    const rows = this.db
      .prepare(
        "SELECT origin_json FROM transcript_messages WHERE bot_id=? AND run_id=? AND origin_json IS NOT NULL",
      )
      .all(botId, runId) as { origin_json: string }[];
    const owner = this.privateOwner(botId);
    return rows
      .map((row) => readOrigin(row.origin_json, owner))
      .find((origin) => origin.kind === "agent");
  }

  /**
   * Records, on what a private assistant sent to other chats before it is deleted, whose it was,
   * so it stays theirs once nothing else says so.
   */
  keepPrivate(botId: string, ownerId: string) {
    this.db
      .prepare(
        `UPDATE transcript_messages SET origin_json=json_set(origin_json,'$.privateTo',json_array(?))
         WHERE CASE WHEN json_valid(origin_json) THEN json_extract(origin_json,'$.handle')=?
         AND json_extract(origin_json,'$.privateTo') IS NULL END`,
      )
      .run(ownerId, botId);
  }

  messageSeq(botId: string, messageId: string): number | undefined {
    const row = this.db
      .prepare("SELECT seq FROM transcript_messages WHERE bot_id=? AND message_id=?")
      .get(botId, messageId) as { seq: number } | undefined;
    return row?.seq;
  }

  /** Count back by prompts, skipping mid-turn steering. Include any leading rows if we run out. */
  turnStartSeq(botId: string, beforeSeq: number, turns: number): number {
    const row = this.db
      .prepare(
        `SELECT seq FROM transcript_messages
         WHERE bot_id=? AND seq<? AND role='user' AND steered IS NOT 1
         ORDER BY seq DESC LIMIT 1 OFFSET ?`,
      )
      .get(botId, beforeSeq, turns - 1) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  listRange(botId: string, minSeq: number, beforeSeq: number): TranscriptMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM transcript_messages WHERE bot_id=? AND seq>=? AND seq<? ORDER BY seq")
      .all(botId, minSeq, beforeSeq) as MessageRow[];
    return this.messages(botId, rows);
  }

  /** The messages a background review reads after `afterSeq`, oldest first. */
  listAfter(
    botId: string,
    afterSeq: number,
    { limit, upToSeq = Number.MAX_SAFE_INTEGER }: { limit: number; upToSeq?: number },
  ): TranscriptMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM transcript_messages WHERE bot_id=? AND seq>? AND seq<=?
          AND role IN ('user','assistant','tool') AND ${SETTLED_TEXT}
        ORDER BY seq LIMIT ?`,
      )
      .all(botId, afterSeq, upToSeq, limit) as MessageRow[];
    return this.messages(botId, rows);
  }

  /** Counts what people and the assistant said after `afterSeq`; tool rows are not counted. */
  countConversationAfter(botId: string, afterSeq: number): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS count FROM transcript_messages WHERE bot_id=? AND seq>?
          AND role IN ('user','assistant') AND ${SETTLED_TEXT}`,
      )
      .get(botId, afterSeq) as { count: number };
    return row.count;
  }

  /** The sequence after which exactly the newest `count` conversational messages remain, or 0. */
  seqBeforeNewest(botId: string, count: number): number {
    const row = this.db
      .prepare(
        `SELECT seq FROM transcript_messages WHERE bot_id=?
          AND role IN ('user','assistant') AND ${SETTLED_TEXT}
        ORDER BY seq DESC LIMIT 1 OFFSET ?`,
      )
      .get(botId, count) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** What people and the assistant said, as written after `sinceMs`: the newest `limit`, oldest first. */
  listConversationSince(botId: string, sinceMs: number, limit: number): TranscriptMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM transcript_messages WHERE bot_id=? AND updated_at>?
          AND role IN ('user','assistant') AND ${SETTLED_TEXT}
        ORDER BY seq DESC LIMIT ?`,
      )
      .all(botId, sinceMs, limit) as MessageRow[];
    return this.messages(botId, rows.reverse());
  }

  /** Counts messages for `botId` strictly before `beforeSeq`. */
  countBeforeSeq(botId: string, beforeSeq: number): number {
    const row = this.db
      .prepare("SELECT count(*) AS count FROM transcript_messages WHERE bot_id=? AND seq<?")
      .get(botId, beforeSeq) as { count: number };
    return row.count;
  }

  /** Reads every earlier message carrying attached files strictly before `beforeSeq`, oldest first. */
  listFilesBeforeSeq(botId: string, beforeSeq: number): TranscriptMessage[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM transcript_messages WHERE bot_id=? AND seq<? AND files_json IS NOT NULL ORDER BY seq",
      )
      .all(botId, beforeSeq) as MessageRow[];
    return this.messages(botId, rows).filter((message) => Boolean(message.files?.length));
  }

  /**
   * Reads the messages across `botIds` that can produce deliverables (files, interactive views,
   * or reply cards), grouped per assistant in ascending `seq` order. File provenance reads every
   * file-bearing row via `transcript_files` so an old user upload echoed later by a tool stays
   * excluded; views and cards are read newest first via `transcript_assistant_updated`.
   */
  listDeliverableMessages(
    botIds: readonly string[],
    options: { kind?: "all" | "view" | "card" | "file"; limit?: number } = {},
  ): Map<string, TranscriptMessage[]> {
    const byBot = new Map<string, Map<number, MessageRow>>();
    if (!botIds.length) return new Map();
    const botsJson = JSON.stringify(botIds);
    const kind = options.kind ?? "all";
    const addRow = (row: MessageRow & { bot_id: string }) => {
      let map = byBot.get(row.bot_id);
      if (!map) {
        map = new Map();
        byBot.set(row.bot_id, map);
      }
      map.set(row.seq, row);
    };

    if (kind === "all" || kind === "file") {
      const fileRows = this.db
        .prepare(
          `SELECT * FROM transcript_messages
           WHERE bot_id IN (SELECT value FROM json_each(?)) AND files_json IS NOT NULL
           ORDER BY bot_id, seq`,
        )
        .all(botsJson) as (MessageRow & { bot_id: string })[];
      const toolRunIds = new Set<string>();
      for (const row of fileRows) {
        addRow(row);
        if (row.role === "tool" && row.run_id) toolRunIds.add(row.run_id);
      }
      if (toolRunIds.size) {
        const replyRows = this.db
          .prepare(
            `SELECT * FROM transcript_messages
             WHERE bot_id IN (SELECT value FROM json_each(?))
               AND run_id IN (SELECT value FROM json_each(?))
               AND role='assistant' AND interim IS NOT 1`,
          )
          .all(botsJson, JSON.stringify([...toolRunIds])) as (MessageRow & { bot_id: string })[];
        for (const row of replyRows) addRow(row);
      }
    }

    if (kind === "all" || kind === "view" || kind === "card") {
      const fenceCondition =
        kind === "view"
          ? "instr(m.text, 'wildbots-html') > 0"
          : kind === "card"
            ? "instr(m.text, 'agent-ui') > 0"
            : "(instr(m.text, 'wildbots-html') > 0 OR instr(m.text, 'agent-ui') > 0)";
      const matchExpr =
        kind === "view"
          ? 'text : "wildbots html"'
          : kind === "card"
            ? 'text : "agent ui"'
            : 'text : ("wildbots html" OR "agent ui")';
      const limitClause = options.limit !== undefined ? "LIMIT ?" : "";
      const stemmedReady =
        (
          this.db.prepare("SELECT low FROM transcript_search_state").get() as {
            low: number;
          }
        ).low <= 0;
      const blockRows = stemmedReady
        ? (() => {
            const stmt = this.db.prepare(
              `SELECT m.* FROM transcript_search f
               CROSS JOIN transcript_messages m ON m.row_id = f.rowid
               WHERE transcript_search MATCH ?
                 AND m.bot_id IN (SELECT value FROM json_each(?))
                 AND m.role='assistant' AND m.interim IS NOT 1
                 AND ${fenceCondition}
               ORDER BY m.updated_at DESC, m.seq DESC
               ${limitClause}`,
            );
            return (
              options.limit !== undefined
                ? stmt.all(matchExpr, botsJson, options.limit)
                : stmt.all(matchExpr, botsJson)
            ) as (MessageRow & { bot_id: string })[];
          })()
        : (() => {
            const stmt = this.db.prepare(
              `SELECT m.* FROM transcript_messages m
               WHERE m.bot_id IN (SELECT value FROM json_each(?))
                 AND m.role='assistant' AND m.interim IS NOT 1
                 AND ${fenceCondition}
               ORDER BY m.updated_at DESC, m.seq DESC
               ${limitClause}`,
            );
            return (
              options.limit !== undefined ? stmt.all(botsJson, options.limit) : stmt.all(botsJson)
            ) as (MessageRow & { bot_id: string })[];
          })();
      for (const row of blockRows) addRow(row);
    }

    const result = new Map<string, TranscriptMessage[]>();
    for (const [botId, rows] of byBot) {
      const sorted = [...rows.values()].sort((a, b) => a.seq - b.seq);
      result.set(botId, this.messages(botId, sorted));
    }
    return result;
  }

  /** Rises whenever what `listFilesBeforeSeq` reads for `botId` may have changed. */
  filesRevision(botId: string): number {
    const row = this.db
      .prepare("SELECT revision FROM transcript_file_revisions WHERE bot_id=?")
      .get(botId) as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  /** Finds the earliest sequence strictly between `afterSeq` and `beforeSeq` written outside `runId`. */
  firstOutOfBandSeq(
    botId: string,
    afterSeq: number,
    beforeSeq: number,
    runId: string,
  ): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(seq) AS seq FROM transcript_messages
         WHERE bot_id=? AND seq>? AND seq<? AND (run_id IS NULL OR run_id!=?)`,
      )
      .get(botId, afterSeq, beforeSeq, runId) as { seq: number | null };
    return row.seq;
  }

  /** Returns which `candidateRunIds` still own rows strictly after `afterSeq` for `botId`. */
  runIdsAfterSeq(botId: string, afterSeq: number, candidateRunIds: readonly string[]): string[] {
    if (!candidateRunIds.length) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT run_id FROM transcript_messages
         WHERE bot_id=? AND seq>? AND run_id IN (SELECT value FROM json_each(?))`,
      )
      .all(botId, afterSeq, JSON.stringify(candidateRunIds)) as { run_id: string }[];
    return rows.map((row) => row.run_id);
  }

  /** Reads a bounded chronological window around `aroundSeq` for one assistant's transcript. */
  listWindow(
    botId: string,
    aroundSeq: number,
    { before = 4, after = 6 }: { before?: number; after?: number } = {},
  ): TranscriptMessage[] {
    if (!Number.isSafeInteger(aroundSeq) || aroundSeq < 1)
      throw new RangeError("Invalid transcript sequence.");
    if (!Number.isSafeInteger(before) || before < 0 || before > 30)
      throw new RangeError("Invalid transcript window before count.");
    if (!Number.isSafeInteger(after) || after < 0 || after > 30)
      throw new RangeError("Invalid transcript window after count.");
    const minSeq = Math.max(1, aroundSeq - before);
    const maxSeq = aroundSeq + after;
    const rows = this.db
      .prepare(
        `SELECT * FROM transcript_messages
        WHERE bot_id=? AND seq>=? AND seq<=?
        ORDER BY seq ASC LIMIT ?`,
      )
      .all(botId, minSeq, maxSeq, before + after + 1) as MessageRow[];
    return this.messages(botId, rows);
  }

  /** Search only the bot IDs the caller is authorized to read. Snippets are plain text. */
  search(
    botIds: readonly string[],
    query: string,
    options: TranscriptSearchOptions,
  ): TranscriptSearchHit[] {
    const { limit, offset = 0 } = options;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError("Invalid transcript limit.");
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Invalid search offset.");
    return searchTranscriptRows(this.database, botIds, query, options);
  }

  /** Counts distinct non-interim assistant turns for `botIds` updated at or after `sinceMs`. */
  countAssistantTurns(botIds: readonly string[], sinceMs: number): number {
    if (!botIds.length || Number.isNaN(sinceMs)) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT COALESCE(run_id, message_id)) AS turns
         FROM transcript_messages
         WHERE bot_id IN (SELECT value FROM json_each(?))
           AND role='assistant'
           AND interim IS NOT 1
           AND updated_at>=?`,
      )
      .get(JSON.stringify(botIds), sinceMs) as { turns: number };
    return row.turns;
  }

  latestPreview(botId: string): { messageId: string; text: string; at?: string } | undefined {
    if (this.previewCache.has(botId)) {
      const cached = this.previewCache.get(botId);
      return cached ? { ...cached } : undefined;
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM transcript_messages
        WHERE bot_id=? AND role IN ('user','assistant') AND interim IS NOT 1 AND text<>''
        ORDER BY seq DESC`,
      )
      .iterate(botId) as IterableIterator<MessageRow>;
    let preview: { messageId: string; text: string; at?: string } | undefined;
    for (const row of rows) {
      const message = messageFromRow(row, this.privateOwner(botId));
      if (isActivityMessage(message) || !message.text.trim()) continue;
      const text = excerpt(markdownPlain(message.text), 160);
      if (text) {
        preview = {
          messageId: message.id,
          text,
          ...(message.createdAt !== undefined ? { at: message.createdAt } : {}),
        };
        break;
      }
    }
    this.previewCache.set(botId, preview);
    return preview ? { ...preview } : undefined;
  }

  syncState(botId: string): TranscriptSyncState | undefined {
    return this.db
      .prepare(
        `SELECT bot_id AS botId, source_runtime AS sourceRuntime, canonical_source AS canonicalSource,
          last_synced_at AS lastSyncedAt, last_message_id AS lastMessageId, message_count AS messageCount
        FROM transcript_sync WHERE bot_id=?`,
      )
      .get(botId) as TranscriptSyncState | undefined;
  }

  markCanonicalLocal(botId: string) {
    this.db
      .prepare(
        `INSERT INTO transcript_sync(bot_id,source_runtime,canonical_source) VALUES(?,'local','local')
        ON CONFLICT(bot_id) DO UPDATE SET canonical_source='local'`,
      )
      .run(botId);
  }

  /** Called by the bot-retention transaction. The delete trigger removes the indexed text. */
  forgetBot(botId: string) {
    this.db.prepare("DELETE FROM transcript_messages WHERE bot_id=?").run(botId);
    this.reviews.forgetBot(botId);
    this.db.prepare("DELETE FROM transcript_sync WHERE bot_id=?").run(botId);
    this.previewCache.delete(botId);
  }

  /** Removes a single persisted message (e.g. when promoting a trailing interim progress line into the final reply). */
  deleteMessage(botId: string, messageId: string): boolean {
    const deleted = this.database.transaction(() => {
      const result = this.db
        .prepare("DELETE FROM transcript_messages WHERE bot_id=? AND message_id=?")
        .run(botId, messageId);
      if (!result.changes) return false;
      this.reviews.forgetMessage(botId, messageId);
      const latest = this.db
        .prepare(
          "SELECT message_id FROM transcript_messages WHERE bot_id=? ORDER BY seq DESC LIMIT 1",
        )
        .get(botId) as { message_id: string } | undefined;
      this.db
        .prepare(
          `UPDATE transcript_sync
           SET message_count=MAX(0, message_count - 1), last_message_id=?
           WHERE bot_id=?`,
        )
        .run(latest?.message_id ?? null, botId);
      return true;
    });
    if (deleted) {
      this.previewCache.delete(botId);
    }
    return deleted;
  }

  private lastAllocatedSeq(botId: string) {
    const row = this.db
      .prepare("SELECT last_allocated_seq FROM transcript_sync WHERE bot_id=?")
      .get(botId) as { last_allocated_seq: number } | undefined;
    return row?.last_allocated_seq ?? 0;
  }

  private upsert(
    botId: string,
    nextSeq: number,
    message: TranscriptMessageInput,
    sourceRuntime: string,
    now: number,
  ) {
    const row = this.db
      .prepare(
        `INSERT INTO transcript_messages(
          bot_id,seq,message_id,run_id,role,text,reasoning,tool_name,tool_call_json,files_json,file_names,
          sender_id,sender_name,origin_json,steered,interim,created_at,updated_at,source_runtime,source_row_id
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(bot_id,message_id) DO UPDATE SET
          run_id=excluded.run_id, role=excluded.role, text=excluded.text,
          reasoning=excluded.reasoning, tool_name=excluded.tool_name, tool_call_json=excluded.tool_call_json,
          files_json=excluded.files_json, file_names=excluded.file_names, sender_id=excluded.sender_id,
          sender_name=excluded.sender_name, origin_json=excluded.origin_json, steered=excluded.steered,
          interim=excluded.interim, created_at=excluded.created_at, updated_at=excluded.updated_at,
          source_runtime=excluded.source_runtime, source_row_id=excluded.source_row_id
        WHERE (run_id,role,text,reasoning,tool_name,tool_call_json,files_json,file_names,sender_id,sender_name,
          origin_json,steered,interim,created_at,source_runtime,source_row_id)
        IS NOT (excluded.run_id,excluded.role,excluded.text,excluded.reasoning,excluded.tool_name,
          excluded.tool_call_json,excluded.files_json,excluded.file_names,excluded.sender_id,excluded.sender_name,
          excluded.origin_json,excluded.steered,excluded.interim,excluded.created_at,
          excluded.source_runtime,excluded.source_row_id)
        RETURNING seq`,
      )
      .get(
        botId,
        nextSeq,
        message.id,
        message.runId ?? null,
        message.role,
        message.text,
        message.reasoning ?? null,
        message.toolName ?? null,
        toolCallColumn(message),
        JSON.stringify(message.files) ?? null,
        fileNamesText(message.files),
        message.sender?.id ?? null,
        message.sender?.name ?? null,
        JSON.stringify(message.origin) ?? null,
        message.steered === undefined ? null : Number(message.steered),
        message.interim === undefined ? null : Number(message.interim),
        message.createdAt ?? null,
        now,
        sourceRuntime,
        message.sourceRowId ?? null,
      ) as { seq: number } | undefined;
    if (row && (message.role === "assistant" || row.seq < nextSeq))
      this.reviews.record(botId, row.seq, message);
    return row?.seq;
  }

  private saveSyncState(
    botId: string,
    sourceRuntime: string,
    now: number,
    messageCount: number,
    lastMessageId: string | null,
    lastAllocatedSeq: number,
  ) {
    this.db
      .prepare(
        `INSERT INTO transcript_sync(bot_id,source_runtime,last_synced_at,message_count,last_message_id,last_allocated_seq)
        VALUES(?,?,?,?,?,?) ON CONFLICT(bot_id) DO UPDATE SET
          source_runtime=excluded.source_runtime, last_synced_at=excluded.last_synced_at,
          message_count=excluded.message_count, last_message_id=excluded.last_message_id,
          last_allocated_seq=excluded.last_allocated_seq`,
      )
      .run(botId, sourceRuntime, now, messageCount, lastMessageId, lastAllocatedSeq);
    return this.syncState(botId)!;
  }
}
