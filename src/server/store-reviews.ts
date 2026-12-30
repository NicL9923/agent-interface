import { draftLineage } from "../shared/draft-diff.js";
import type { TodayMorningBrief, TodayReadyDraft } from "../shared/experience.js";
import { MORNING_BRIEF_ROUTINE_NAME } from "../shared/main-assistant.js";
import { isConversationReply } from "../shared/message-origin.js";
import {
  replyCardsFromText,
  type EmailCard,
  type EventCard,
  type ReplyCard,
} from "../shared/reply-cards.js";
import { parseCronDeliveryPrefix, stripCronDeliveryPrefix } from "../shared/routine-runs.js";
import type { Message } from "../shared/types.js";
import type { redactAgents } from "./bot-access.js";
import { toolCallFromRow } from "./store-transcripts.js";
import type { StoreDatabase } from "./store-database.js";

type Redactor = Awaited<ReturnType<typeof redactAgents>>;
type Pointer = {
  seq: number;
  position: number;
  card_id: string;
  draft: string | null;
  revises: string | null;
};
const reviewable = (card: ReplyCard): card is EmailCard | EventCard =>
  card.type === "email" || card.type === "event";
function legacyBrief(message: Message) {
  const matches = (label?: string) =>
    label
      ?.replace(/^\[bot:[^\]]+\]\s*/u, "")
      .trim()
      .toLowerCase() === MORNING_BRIEF_ROUTINE_NAME.toLowerCase();
  return (
    (message.origin?.kind === "scheduled" &&
      matches(message.origin.title ?? message.origin.name)) ||
    matches(parseCronDeliveryPrefix(message.text.trimStart()))
  );
}

// Load only the fields needed for visibility and card parsing. Old malformed metadata must never
// turn a private source into an unattributed public one or prevent another reply from being shown.
const sourceColumns =
  "seq,message_id,role,text,interim,created_at,origin_json,tool_name,tool_call_json";
type Source = {
  seq: number;
  message_id: string;
  role: Message["role"];
  text: string;
  interim: number | null;
  created_at: string | null;
  origin_json: string | null;
  tool_name: string | null;
  tool_call_json: string | null;
};
function reply(row: Source): Message | undefined {
  if (row.role !== "assistant" || row.interim || !row.text) return;
  try {
    const rawOrigin: unknown = row.origin_json === null ? undefined : JSON.parse(row.origin_json);
    const origin =
      rawOrigin && typeof rawOrigin === "object"
        ? (rawOrigin as Record<string, unknown>)
        : undefined;
    const toolCall =
      row.tool_call_json === null ? undefined : toolCallFromRow(row.tool_call_json, row.text);
    if (row.origin_json !== null && origin?.visibility !== "conversation") return;
    if (row.tool_call_json !== null && typeof toolCall?.name !== "string") return;
    if (
      [
        origin?.title,
        origin?.name,
        origin?.handle,
        origin?.routineId,
        toolCall?.arguments,
        toolCall?.result,
        toolCall?.error,
      ].some((field) => field !== undefined && typeof field !== "string")
    )
      return;
    return {
      id: row.message_id,
      role: row.role,
      text: row.text,
      ...(row.created_at !== null ? { createdAt: row.created_at } : {}),
      ...(origin !== undefined
        ? { origin: origin as unknown as NonNullable<Message["origin"]> }
        : {}),
      ...(toolCall !== undefined ? { toolCall } : {}),
      ...(row.tool_name !== null ? { toolName: row.tool_name } : {}),
    };
  } catch {
    return;
  }
}

/** A sparse index over canonical transcript rows. Never persist a second copy of a reply
 * or an account's view of it. The same source can be visible to one person and hidden for another. */
export class ReviewRepository {
  constructor(private readonly database: StoreDatabase) {}
  private get db() {
    return this.database.db;
  }

  /** Consume the trigger's recovery entry in the same transaction as the transcript write.
   * Only a server that predates this index leaves work for a later Today request. */
  record(botId: string, seq: number, message: Message) {
    this.index(botId, seq, message);
    this.db.prepare("DELETE FROM today_pending WHERE bot_id=? AND seq=?").run(botId, seq);
  }

  private index(botId: string, seq: number, message: Message) {
    if (message.role !== "assistant" || message.interim || !message.text) return;
    const routineId = message.origin?.routineId;
    const brief = message.createdAt && (routineId || legacyBrief(message));
    if ((!brief && !message.text.includes("agent-ui")) || !isConversationReply(message)) return;
    for (const [position, card] of replyCardsFromText(message.text).filter(reviewable).entries()) {
      const lineage = card.type === "email" ? draftLineage(card.id) : undefined;
      this.db
        .prepare(`INSERT OR IGNORE INTO today_cards(bot_id,seq,position,message_id,card_id,draft,revises)
        VALUES(?,?,?,?,?,?,?)`)
        .run(
          botId,
          seq,
          position,
          message.id,
          card.id,
          lineage?.draft ?? null,
          lineage?.revises ?? null,
        );
    }
    if (message.createdAt && brief) {
      const ms = Date.parse(message.createdAt);
      if (Number.isFinite(ms))
        this.db
          .prepare(
            "INSERT OR IGNORE INTO today_briefs(bot_id,seq,created_ms,routine_id) VALUES(?,?,?,?)",
          )
          .run(botId, seq, ms, routineId ?? null);
    }
  }

  /** Receipts follow message IDs across a snapshot reorder, even when SQLite assigns a new seq. */
  prune(botId: string) {
    this.db
      .prepare(`DELETE FROM today_reviewed WHERE bot_id=? AND NOT EXISTS (
      SELECT 1 FROM transcript_messages WHERE bot_id=today_reviewed.bot_id AND message_id=today_reviewed.message_id)`)
      .run(botId);
  }

  forgetBot(botId: string) {
    this.db.prepare("DELETE FROM today_reviewed WHERE bot_id=?").run(botId);
    this.db.prepare("DELETE FROM today_backfill WHERE bot_id=?").run(botId);
  }

  forgetMessage(botId: string, messageId: string) {
    this.db
      .prepare("DELETE FROM today_reviewed WHERE bot_id=? AND message_id=?")
      .run(botId, messageId);
  }

  /** Resume from the newest unexamined row. Never walk a whole pre-upgrade chat at startup
   * or on a single Today poll. Only the page cursor and derived pointers change together. */
  private backfill(botId: string) {
    const cursor = this.db
      .prepare("SELECT through_seq FROM today_backfill WHERE bot_id=?")
      .get(botId) as { through_seq: number } | undefined;
    const pending = this.db
      .prepare("SELECT seq FROM today_pending WHERE bot_id=? ORDER BY seq DESC LIMIT 128")
      .all(botId) as { seq: number }[];
    if (!cursor && !pending.length) return;
    this.database.transaction(() => {
      if (pending.length) {
        const source = this.db.prepare(
          `SELECT ${sourceColumns} FROM transcript_messages WHERE bot_id=? AND seq=?`,
        );
        const clear = this.db.prepare("DELETE FROM today_pending WHERE bot_id=? AND seq=?");
        for (const { seq } of pending) {
          const row = source.get(botId, seq) as Source | undefined;
          const message = row && reply(row);
          if (message) this.index(botId, seq, message);
          clear.run(botId, seq);
        }
      }
      if (!cursor) return;
      // Bound by row count even across large sequence gaps. Skip tool rows and ordinary
      // untagged replies before fetching their text into JS.
      const first = this.db
        .prepare(`SELECT seq FROM transcript_messages WHERE bot_id=? AND seq<=?
        ORDER BY seq DESC LIMIT 1 OFFSET 127`)
        .get(botId, cursor.through_seq) as { seq: number } | undefined;
      const rows = this.db
        .prepare(`SELECT ${sourceColumns} FROM transcript_messages
        WHERE bot_id=? AND seq BETWEEN ? AND ? AND role='assistant' AND interim IS NOT 1
        AND (origin_json IS NOT NULL OR instr(text,'agent-ui') OR instr(text,'[Cron delivery:'))`)
        .iterate(botId, first?.seq ?? 0, cursor.through_seq) as IterableIterator<Source>;
      for (const row of rows) {
        const message = reply(row);
        if (message) this.index(botId, row.seq, message);
      }
      if (first && first.seq > 1)
        this.db
          .prepare("UPDATE today_backfill SET through_seq=? WHERE bot_id=?")
          .run(first.seq - 1, botId);
      else this.db.prepare("DELETE FROM today_backfill WHERE bot_id=?").run(botId);
    });
  }

  private visibleSource(botId: string, seq: number, redact: Redactor) {
    const row = this.db
      .prepare(`SELECT ${sourceColumns} FROM transcript_messages WHERE bot_id=? AND seq=?`)
      .get(botId, seq) as Source | undefined;
    const raw = row && reply(row);
    if (!raw) return;
    const message = redact.message(raw);
    if (!isConversationReply(message) || redact.text(message.text) !== message.text) return;
    const cards = replyCardsFromText(message.text);
    // The JSON source can spell a private name with Unicode escapes. Check the decoded values too.
    if (cards.length && message.text.includes("\\")) {
      const decoded = JSON.stringify(cards);
      if (redact.text(decoded) !== decoded) return;
    }
    return { message, cards };
  }

  review(userId: string, botId: string, messageId: string, cardId: string, redact: Redactor) {
    return this.database.transaction(() => {
      const row = this.db
        .prepare("SELECT seq FROM transcript_messages WHERE bot_id=? AND message_id=?")
        .get(botId, messageId) as { seq: number } | undefined;
      const source = row && this.visibleSource(botId, row.seq, redact);
      if (!source || !source.cards.some((card) => reviewable(card) && card.id === cardId))
        return false;
      this.db
        .prepare(
          "INSERT OR IGNORE INTO today_reviewed(bot_id,message_id,card_id,user_id) VALUES(?,?,?,?)",
        )
        .run(botId, messageId, cardId, userId);
      return true;
    });
  }

  ready(userId: string, bots: ReadonlyMap<string, string>, redact: Redactor) {
    const result: TodayReadyDraft[] = [];
    // A full queue from one assistant must not stall another assistant's brief.
    for (const botId of bots.keys()) this.backfill(botId);
    for (const [botId, botName] of bots) {
      // A reviewed revision still retires its predecessor. Exclude reviewed cards from
      // the queue, but include them in both directions of the lineage lookup.
      // An unprocessed rollback write could supersede an older email. Events can still surface.
      const rows = this.db
        .prepare(`SELECT c.seq,c.position,c.card_id,c.draft,c.revises
        FROM today_cards c WHERE c.bot_id=?
        AND (c.draft IS NULL OR c.seq > COALESCE((SELECT MAX(seq) FROM today_pending WHERE bot_id=?),-1))
        AND NOT EXISTS (
          SELECT 1 FROM today_reviewed r WHERE r.bot_id=c.bot_id AND r.message_id=c.message_id
            AND r.card_id=c.card_id AND r.user_id=?)
        ORDER BY c.seq DESC,c.position`)
        .iterate(botId, botId, userId) as IterableIterator<Pointer>;
      const sources = new Map<
        number,
        { message: Message; proposals: (EmailCard | EventCard)[] } | undefined
      >();
      const read = (p: Pointer) => {
        if (!sources.has(p.seq)) {
          const visible = this.visibleSource(botId, p.seq, redact);
          sources.set(
            p.seq,
            visible && { message: visible.message, proposals: visible.cards.filter(reviewable) },
          );
        }
        const source = sources.get(p.seq);
        const card = source?.proposals[p.position];
        if (source && card?.id === p.card_id) return { message: source.message, card };
        return undefined;
      };
      // Link to the nearest visible match, including cards within the same reply.
      // Reusing a draft ID in a later message does not revise an earlier one.
      const linked = (p: Pointer, direction: "previous" | "next") => {
        const before = direction === "previous";
        const name = before ? p.revises : p.draft;
        if (!name) return undefined;
        const query = before
          ? "draft=? AND (seq,position)<(?,?) ORDER BY seq DESC,position DESC"
          : "revises=? AND (seq,position)>(?,?) ORDER BY seq,position";
        const candidates = this.db
          .prepare(
            `SELECT seq,position,card_id,draft,revises FROM today_cards WHERE bot_id=? AND ${query}`,
          )
          .iterate(botId, name, p.seq, p.position) as IterableIterator<Pointer>;
        for (const pointer of candidates) {
          const card = read(pointer)?.card;
          if (card?.type === "email") return { pointer, card };
        }
        return undefined;
      };
      for (const row of rows) {
        const current = read(row);
        if (!current) continue;
        const next = linked(row, "next");
        if (next) {
          const target = linked(next.pointer, "previous")?.pointer;
          if (target?.seq === row.seq && target.position === row.position) continue;
        }
        const previous = linked(row, "previous")?.card;
        const { message, card } = current;
        result.push({
          botId,
          botName,
          messageId: message.id,
          card,
          ...(message.createdAt ? { createdAt: message.createdAt } : {}),
          ...(previous ? { previous } : {}),
        });
        if (result.length === 50) return result;
      }
    }
    return result;
  }

  brief(
    botId: string,
    botName: string,
    jobs: Set<string>,
    timeZone: string,
    now: Date,
    redact: Redactor,
  ): TodayMorningBrief | undefined {
    // Compare calendar dates in the schedule's timezone, including days with a clock change.
    const rows = this.db
      .prepare(`SELECT seq,routine_id FROM today_briefs
      WHERE bot_id=? AND created_ms BETWEEN ? AND ? ORDER BY created_ms DESC,seq DESC`)
      .iterate(botId, now.getTime() - 48 * 3600000, now.getTime()) as IterableIterator<{
      seq: number;
      routine_id: string | null;
    }>;
    let local: Intl.DateTimeFormat | undefined;
    let legacy: TodayMorningBrief | undefined;
    for (const row of rows) {
      if (row.routine_id && !jobs.has(row.routine_id)) continue;
      const source = this.visibleSource(botId, row.seq, redact);
      if (!source) continue;
      const { message, cards } = source;
      if (!message.createdAt || (message.origin?.routineId ?? null) !== row.routine_id) continue;
      if (!row.routine_id && !legacyBrief(message)) continue;
      local ??= new Intl.DateTimeFormat("en-US", { timeZone });
      const at = Date.parse(message.createdAt);
      if (!Number.isFinite(at) || local.format(at) !== local.format(now)) continue;
      const text = stripCronDeliveryPrefix(message.text);
      const brief = {
        botId,
        botName,
        messageId: message.id,
        text,
        createdAt: message.createdAt,
        cards,
      };
      if (row.routine_id) return brief;
      legacy ??= brief;
    }
    return legacy;
  }
}
