import type { DatabaseSync } from "node:sqlite";
import type { SearchCursor } from "../shared/discovery.js";
import type { Message } from "../shared/types.js";
import { safeError, type Log } from "./logging.js";
import type { StoreDatabase } from "./store-database.js";

/**
 * Transcript search, newest and most relevant first.
 *
 * Every SQLite call blocks the server, so each query reads at most {@link MATCH_WINDOW} of the
 * newest matches, and snippets are built only for the rows returned.
 *
 * The order never uses corpus statistics that drift as messages arrive: all a page needs to
 * continue is its last hit's position and `upTo`, the newest row the first page could see.
 */

/** How many of the newest matches one query weighs. Older matches of a commoner word are not listed. */
export const MATCH_WINDOW = 1_000;
const MAX_WORDS = 16;
/** A partial match carries at least this share of the words' weight, so "the" alone is not one. */
const MIN_COVERAGE = 0.25;
const BACKFILL_ROWS = 50;
const BACKFILL_PAUSE_MS = 20;

/** Column list of `json_each` over a row's attachments, as the index stores it. */
export const fileNames = (
  column: string,
) => `(SELECT group_concat(json_extract(value,'$.name'), ' ')
  FROM json_each(CASE WHEN json_valid(${column}) THEN ${column} END) WHERE type='object')`;

const indexed = (row: string) =>
  `${row}.row_id,${row}.bot_id,${row}.text,${row}.reasoning,${row}.tool_name,${fileNames(`${row}.files_json`)}`;
const columns = "rowid,bot_id,text,reasoning,tool_name,file_names";
const covered = (row: string) => `${row}.row_id >= (SELECT low FROM transcript_search_state)`;

/**
 * Stemmed full-text index for saved transcripts. Its triggers live in the database so a rolled-back
 * release keeps it current too. Rows from `low` up are indexed; older rows fill in the background.
 */
export const transcriptSearchSchema = `
  CREATE TABLE IF NOT EXISTS transcript_search_state(id INTEGER PRIMARY KEY CHECK(id=1), low INTEGER NOT NULL);
  CREATE VIRTUAL TABLE IF NOT EXISTS transcript_search USING fts5(
    bot_id, text, reasoning, tool_name, file_names, content='transcript_messages',
    content_rowid='row_id', tokenize='porter unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER IF NOT EXISTS transcript_search_insert AFTER INSERT ON transcript_messages
  WHEN ${covered("new")} BEGIN
    INSERT INTO transcript_search(${columns}) VALUES(${indexed("new")});
  END;
  CREATE TRIGGER IF NOT EXISTS transcript_search_delete AFTER DELETE ON transcript_messages
  WHEN ${covered("old")} BEGIN
    INSERT INTO transcript_search(transcript_search,${columns}) VALUES('delete',${indexed("old")});
  END;
  CREATE TRIGGER IF NOT EXISTS transcript_search_update AFTER UPDATE ON transcript_messages
  WHEN ${covered("old")} AND (old.row_id IS NOT new.row_id OR old.bot_id IS NOT new.bot_id
    OR old.text IS NOT new.text OR old.reasoning IS NOT new.reasoning
    OR old.tool_name IS NOT new.tool_name OR old.files_json IS NOT new.files_json) BEGIN
    INSERT INTO transcript_search(transcript_search,${columns}) VALUES('delete',${indexed("old")});
    INSERT INTO transcript_search(${columns}) VALUES(${indexed("new")});
  END;
  INSERT OR IGNORE INTO transcript_search_state(id,low)
    VALUES(1, (SELECT coalesce(max(row_id)+1, 0) FROM transcript_messages));
`;

const lowest = (database: StoreDatabase) =>
  (database.db.prepare("SELECT low FROM transcript_search_state").get() as { low: number }).low;

/** Drops the retired unstemmed index and its triggers once the stemmed index covers all rows. */
export function dropLegacyTranscriptFts(db: DatabaseSync) {
  db.exec(`
    DROP TRIGGER IF EXISTS transcript_fts_insert;
    DROP TRIGGER IF EXISTS transcript_fts_update;
    DROP TRIGGER IF EXISTS transcript_fts_delete;
    DROP TABLE IF EXISTS transcript_fts;
  `);
}

export function dropLegacyTranscriptFtsIfReady(database: StoreDatabase) {
  if (lowest(database) <= 0) dropLegacyTranscriptFts(database.db);
}

/** Fills the stemmed index for rows that predate it, newest first, a small batch at a time. */
export class TranscriptSearchBackfill {
  private timer?: NodeJS.Timeout;
  /** The store opens before the server's logger exists, so the server attaches it. */
  private log?: Log;

  constructor(private readonly database: StoreDatabase) {}

  reportTo(log: Log) {
    this.log = log;
  }

  start(delay = BACKFILL_PAUSE_MS) {
    if (lowest(this.database) <= 0) return;
    this.timer = setTimeout(() => {
      const started = Date.now();
      try {
        this.step();
        // Leave the server at least twice as long as the batch took.
        this.start(Math.max(BACKFILL_PAUSE_MS, (Date.now() - started) * 2));
      } catch (error) {
        // Search keeps using the previous index; the next start resumes here.
        this.log?.warn({ error: safeError(error) }, "Could not finish the search index");
      }
    }, delay);
    this.timer.unref?.();
  }

  stop() {
    clearTimeout(this.timer);
  }

  private step() {
    const { db } = this.database;
    this.database.transaction(() => {
      const low = lowest(this.database);
      const next = db
        .prepare(
          `SELECT row_id FROM transcript_messages WHERE row_id<? ORDER BY row_id DESC
           LIMIT 1 OFFSET ${BACKFILL_ROWS - 1}`,
        )
        .get(low) as { row_id: number } | undefined;
      const from = next?.row_id ?? 0;
      db.prepare(
        `INSERT INTO transcript_search(${columns})
         SELECT ${indexed("m")} FROM transcript_messages m WHERE m.row_id>=? AND m.row_id<?`,
      ).run(from, low);
      db.prepare("UPDATE transcript_search_state SET low=?").run(from);
      if (from <= 0) dropLegacyTranscriptFts(db);
    });
  }
}

/** The next page starts after this, among the rows the first page saw. */
export type TranscriptSearchCursor = SearchCursor & { bot: string };
export type TranscriptSearchHit = {
  botId: string;
  messageId: string;
  seq: number;
  role: Message["role"];
  createdAt: string | null;
  snippet: string;
  order: { rank: number; upTo: number };
};
export type TranscriptSearchOptions = {
  limit: number;
  offset?: number;
  highlight?: boolean;
  /** Break ties by when it was said rather than when it was saved. */
  chronological?: boolean;
  before?: TranscriptSearchCursor;
  /**
   * Which messages the reader may see. It is asked only about ones another assistant could have
   * made private, and one it refuses neither matches nor weighs on the order.
   */
  readable?: (botId: string, seq: number) => boolean;
};

/** Quoting makes operators, column selectors and wildcard syntax literal. */
const queryWords = (query: string) =>
  query.match(/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu) ?? [];
const distinct = (words: readonly string[]) =>
  [...new Map(words.map((word) => [word.toLowerCase(), word])).values()].slice(0, MAX_WORDS);
const quoted = (value: string) => `"${value.replaceAll('"', '""')}"`;
const WORD_COLUMNS = "{text reasoning tool_name file_names}";
/** The previous index's own columns: one from before attachments were indexed has no `file_names`. */
const previousWordColumns = (db: DatabaseSync) => {
  const names = db.prepare("SELECT name FROM pragma_table_info('transcript_fts')").all();
  return `{${names.map((column) => String(column.name)).join(" ")}}`;
};

/**
 * Where a match sorts. Messages holding every word come first: what people and assistants said
 * before tool output, and the words side by side before apart. The rest follow by the share of
 * the words they hold, rarer words counting for more.
 */
const fullRank = (said: boolean, phrase: boolean) => 4 + (said ? 2 : 0) + (phrase ? 1 : 0);
const partialRank = (said: boolean, coverage: number) =>
  Math.round(Math.min(coverage, 1) * 1000) / 1000 + (said ? 0.0001 : 0);
/** The rank of something said that holds the whole query as written. */
export const wholeQueryRank = (query: string) => fullRank(true, queryWords(query).length > 1);
/** The sortable time of a hit, matching how a cursor records it. */
export function searchTime(createdAt: string | null | undefined) {
  const time = Date.parse(createdAt ?? "");
  return Number.isFinite(time) ? new Date(time).toISOString() : "";
}

type Match = { row: number; bot: string; seq: number; role: Message["role"]; at: string | null };
type Ranked = Match & { rank: number; time: string };

export function searchTranscriptRows(
  database: StoreDatabase,
  botIds: readonly string[],
  query: string,
  {
    limit,
    offset = 0,
    highlight = true,
    chronological = false,
    before,
    readable,
  }: TranscriptSearchOptions,
): TranscriptSearchHit[] {
  const written = queryWords(query);
  const words = distinct(written);
  if (!botIds.length || !words.length) return [];
  const { db } = database;
  // Until the stemmed index is filled, the complete previous one answers with exact words.
  const stemmed = lowest(database) <= 0;
  const index = stemmed ? "transcript_search" : "transcript_fts";
  const wordColumns = stemmed ? WORD_COLUMNS : previousWordColumns(db);
  // Filtering inside the index keeps a quiet assistant from costing a walk of everyone's matches.
  const scope =
    stemmed && botIds.every((id) => /[\p{L}\p{N}]/u.test(id))
      ? `bot_id : (${botIds.map(quoted).join(" OR ")}) AND `
      : "";
  const upTo =
    before?.upTo ??
    (
      db.prepare("SELECT coalesce(max(row_id),0) AS id FROM transcript_messages").get() as {
        id: number;
      }
    ).id;
  const bots = JSON.stringify(botIds);
  const asked = new Map<number, boolean>();
  // Only a hand-off's rows, tool output and old hand-off envelopes can be private.
  const shown = (match: Match & { guarded: number }) => {
    if (!readable || !match.guarded) return true;
    let answer = asked.get(match.row);
    if (answer === undefined) asked.set(match.row, (answer = readable(match.bot, match.seq)));
    return answer;
  };
  const window = (expression: string, from = 0): Match[] => {
    const rows = db
      .prepare(
        // CROSS JOIN keeps the index outermost, so it stops after the newest matches.
        // FTS5 silently ignores a rowid bound that is not an integer, as a JS number binds.
        `SELECT f.rowid AS row, m.bot_id AS bot, m.seq, m.role, m.created_at AS at,
           (m.origin_json IS NOT NULL OR m.role='tool' OR m.text LIKE 'Message from %') AS guarded
         FROM ${index} f CROSS JOIN transcript_messages m ON m.row_id=f.rowid
         WHERE ${index} MATCH ? AND f.rowid BETWEEN CAST(? AS INTEGER) AND CAST(? AS INTEGER) AND m.bot_id IN (SELECT value FROM json_each(?))
         ORDER BY f.rowid DESC LIMIT ${MATCH_WINDOW}`,
      )
      .all(`${scope}${wordColumns} : (${expression})`, from, upTo, bots) as (Match & {
      guarded: number;
    })[];
    return rows.filter(shown);
  };

  const compare = chronological
    ? (a: Ranked, b: Ranked) =>
        b.rank - a.rank ||
        (a.time === b.time ? 0 : a.time < b.time ? 1 : -1) ||
        (a.bot === b.bot ? 0 : a.bot < b.bot ? 1 : -1) ||
        b.seq - a.seq
    : (a: Ranked, b: Ranked) => b.rank - a.rank || b.row - a.row;
  const cursor = before && { ...before, row: 0, role: "user" as const, at: null };
  const ranked: Ranked[] = [];
  const add = (match: Match, rank: number) => {
    const row = { ...match, rank, time: chronological ? searchTime(match.at) : "" };
    if (!cursor || compare(row, cursor) > 0) ranked.push(row);
  };

  const full = window(words.map(quoted).join(" "));
  const together =
    written.length > 1 && full.length
      ? new Set(
          // Only rows already holding every word can hold them side by side.
          window(quoted(written.slice(0, MAX_WORDS).join(" ")), full.at(-1)!.row).map(
            (match) => match.row,
          ),
        )
      : new Set<number>();
  for (const match of full) add(match, fullRank(match.role !== "tool", together.has(match.row)));

  if (words.length > 1 && ranked.length < offset + limit) {
    const whole = new Set(full.map((match) => match.row));
    const { total } = db
      .prepare(
        `SELECT count(*) AS total FROM transcript_messages
         WHERE bot_id IN (SELECT value FROM json_each(?)) AND row_id<=?`,
      )
      .get(bots, upTo) as { total: number };
    const some = new Map<number, { match: Match; weight: number }>();
    let possible = 0;
    for (const word of words) {
      const matches = window(quoted(word));
      // A word found nowhere should not make every other match look incomplete.
      if (!matches.length) continue;
      // A full window covers only the newest rows; scale its density up to all of them.
      const holding =
        matches.length < MATCH_WINDOW
          ? matches.length
          : Math.min(total, (MATCH_WINDOW * upTo) / (upTo - matches.at(-1)!.row + 1));
      const weight = Math.log(1 + (total - holding + 0.5) / (holding + 0.5));
      possible += weight;
      for (const match of matches) {
        if (whole.has(match.row)) continue;
        const found = some.get(match.row);
        if (found) found.weight += weight;
        else some.set(match.row, { match, weight });
      }
    }
    for (const { match, weight } of some.values())
      if (weight >= possible * MIN_COVERAGE)
        add(match, partialRank(match.role !== "tool", weight / possible));
  }

  const snippet = db.prepare(
    `SELECT m.message_id AS messageId, snippet(${index}, -1, ?, ?, '…', 24) AS snippet
     FROM ${index} CROSS JOIN transcript_messages m ON m.row_id=${index}.rowid
     WHERE ${index} MATCH ? AND ${index}.rowid=CAST(? AS INTEGER)`,
  );
  const any = `${wordColumns} : (${words.map(quoted).join(" OR ")})`;
  return ranked
    .sort(compare)
    .slice(offset, offset + limit)
    .map((match) => {
      const found = snippet.get(highlight ? "[" : "", highlight ? "]" : "", any, match.row) as {
        messageId: string;
        snippet: string;
      };
      return {
        botId: match.bot,
        messageId: found.messageId,
        seq: match.seq,
        role: match.role,
        createdAt: match.at,
        snippet: found.snippet,
        order: { rank: match.rank, upTo },
      };
    });
}
