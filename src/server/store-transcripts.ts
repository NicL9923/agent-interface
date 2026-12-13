import { excerpt } from "../shared/event-copy.js";
import { isActivityMessage } from "../shared/message-origin.js";
import { markdownPlain } from "../shared/plain-text.js";
import type { FileRef, Message } from "../shared/types.js";
import type { StoreDatabase } from "./store-database.js";
import type { ReviewRepository } from "./store-reviews.js";

export type TranscriptMessageInput = Message & { sourceRowId?: string };
export type TranscriptMessage = TranscriptMessageInput & {
  seq: number;
  updatedAt: number;
  sourceRuntime: string;
};
export type TranscriptPage = {
  messages: TranscriptMessage[];
  hasMore: boolean;
  oldestSeq: number | null;
  newestSeq: number | null;
};
export type TranscriptSearchHit = {
  botId: string;
  messageId: string;
  seq: number;
  role: Message["role"];
  createdAt: string | null;
  snippet: string;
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

function messageFromRow(row: MessageRow): TranscriptMessage {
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
    ...(row.tool_call_json === null ? {} : { toolCall: JSON.parse(row.tool_call_json) }),
    ...(row.files_json === null ? {} : { files: JSON.parse(row.files_json) }),
    ...(row.sender_id === null ? {} : { sender: { id: row.sender_id, name: row.sender_name! } }),
    ...(row.origin_json === null ? {} : { origin: JSON.parse(row.origin_json) }),
    ...(row.steered === null ? {} : { steered: Boolean(row.steered) }),
    ...(row.interim === null ? {} : { interim: Boolean(row.interim) }),
    ...(row.created_at === null ? {} : { createdAt: row.created_at }),
    ...(row.source_row_id === null ? {} : { sourceRowId: row.source_row_id }),
  };
}

/** One canonical ordering per bot. Append and snapshot inputs are oldest first. */
export class TranscriptRepository {
  private readonly previewCache = new Map<
    string,
    { messageId: string; text: string; at?: string } | undefined
  >();

  constructor(
    private readonly database: StoreDatabase,
    private readonly reviews: ReviewRepository,
  ) {}
  private get db() {
    return this.database.db;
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
  historyPage(botId: string, offset: number, limit: number, messageId?: string) {
    const seq = messageId ? this.messageSeq(botId, messageId) : undefined;
    if (seq !== undefined) offset = Math.floor(this.countBeforeSeq(botId, seq) / limit) * limit;
    const rows = this.db
      .prepare("SELECT * FROM transcript_messages WHERE bot_id=? ORDER BY seq LIMIT ? OFFSET ?")
      .all(botId, limit + 1, offset) as MessageRow[];
    return {
      offset,
      hasMore: rows.length > limit,
      messages: rows.slice(0, limit).map(messageFromRow),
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
    const messages = rows.reverse().map(messageFromRow);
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
    const message = row && messageFromRow(row);
    return message?.toolCall?.id === callId ? message : undefined;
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
    return rows.map(messageFromRow);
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
    return rows.map(messageFromRow).filter((message) => Boolean(message.files?.length));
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
    return rows.map(messageFromRow);
  }

  /** Search only the bot IDs the caller is authorized to read. Snippets are plain text. */
  search(
    botIds: readonly string[],
    query: string,
    {
      limit,
      offset = 0,
      highlight = true,
      chronological = false,
      before,
    }: {
      limit: number;
      offset?: number;
      highlight?: boolean;
      chronological?: boolean;
      before?: { time: string; bot: string; seq: number };
    },
  ): TranscriptSearchHit[] {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError("Invalid transcript limit.");
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Invalid search offset.");
    // Quote each word to make operators, column selectors and wildcard syntax literal.
    const words = query.match(/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu);
    if (!botIds.length || !words) return [];
    const match = words.map((word) => `"${word}"`).join(" ");
    // App search breaks UTC ties by assistant, then by its local sequence. The
    // recall tool keeps its original insertion order and offset contract.
    // SQLite rounds sub-millisecond fractions. Truncate them like Date.parse in
    // the route's cursor, preserving the offset for conversion to UTC.
    const time = `coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',
      CASE WHEN substr(m.created_at,20,5) GLOB '.[0-9][0-9][0-9][0-9]'
        THEN substr(m.created_at,1,23)||ltrim(substr(m.created_at,24),'0123456789')
        ELSE m.created_at END),'')`;
    return this.db
      .prepare(
        `SELECT m.bot_id AS botId, m.message_id AS messageId, m.seq, m.role, m.created_at AS createdAt,
          snippet(transcript_fts, -1, ?, ?, '…', 24) AS snippet
        FROM transcript_fts JOIN transcript_messages m ON m.row_id=transcript_fts.rowid
        WHERE transcript_fts MATCH ? AND m.bot_id IN (SELECT value FROM json_each(?))
        ${before ? `AND (${time},m.bot_id,m.seq)<(?,?,?)` : ""}
        ORDER BY ${chronological ? `${time} DESC, m.bot_id DESC, m.seq` : "m.row_id"} DESC LIMIT ? OFFSET ?`,
      )
      .all(
        highlight ? "[" : "",
        highlight ? "]" : "",
        match,
        JSON.stringify(botIds),
        ...(before ? [before.time, before.bot, before.seq] : []),
        limit,
        offset,
      ) as TranscriptSearchHit[];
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
      const message = messageFromRow(row);
      if (isActivityMessage(message) || !message.text.trim()) continue;
      const text = excerpt(markdownPlain(message.text), 160);
      if (text) {
        preview = { messageId: message.id, text, at: message.createdAt };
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
          bot_id,seq,message_id,run_id,role,text,reasoning,tool_name,tool_call_json,files_json,
          sender_id,sender_name,origin_json,steered,interim,created_at,updated_at,source_runtime,source_row_id
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(bot_id,message_id) DO UPDATE SET
          run_id=excluded.run_id, role=excluded.role, text=excluded.text,
          reasoning=excluded.reasoning, tool_name=excluded.tool_name, tool_call_json=excluded.tool_call_json,
          files_json=excluded.files_json, sender_id=excluded.sender_id, sender_name=excluded.sender_name,
          origin_json=excluded.origin_json, steered=excluded.steered, interim=excluded.interim,
          created_at=excluded.created_at, updated_at=excluded.updated_at,
          source_runtime=excluded.source_runtime, source_row_id=excluded.source_row_id
        WHERE (run_id,role,text,reasoning,tool_name,tool_call_json,files_json,sender_id,sender_name,
          origin_json,steered,interim,created_at,source_runtime,source_row_id)
        IS NOT (excluded.run_id,excluded.role,excluded.text,excluded.reasoning,excluded.tool_name,
          excluded.tool_call_json,excluded.files_json,excluded.sender_id,excluded.sender_name,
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
        JSON.stringify(message.toolCall) ?? null,
        JSON.stringify(message.files) ?? null,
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
