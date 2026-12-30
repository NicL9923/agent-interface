import type { DatabaseSync } from "node:sqlite";
import type { SearchCursor, SearchOrder } from "../shared/discovery.js";
import type { Message } from "../shared/types.js";
import { safeError, type Log } from "./logging.js";
import type { StoreDatabase } from "./store-database.js";

/**
 * Transcript search, newest and most relevant first.
 *
 * Rank bounded windows of whole matches before considering partial matches. A cursor remembers
 * both the first page's high water mark and the current window, so new arrivals cannot move it.
 */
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
  order: SearchOrder & { upTo: number };
};
export type TranscriptSearchOptions = {
  limit: number;
  offset?: number;
  highlight?: boolean;
  /** Break ties by when it was said rather than when it was saved. */
  chronological?: boolean;
  before?: TranscriptSearchCursor;
  /** Yield between batches if private or weak matches leave a page short. */
  resume?: (cursor: TranscriptSearchCursor) => void;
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
type Ranked = Match & SearchOrder & { time: string };

const partial = (order: SearchOrder) => order.rank < fullRank(false, false);
export function compareSearchOrder(a: SearchOrder, b: SearchOrder) {
  return (
    Number(partial(a)) - Number(partial(b)) ||
    (b.window ?? Number.MAX_SAFE_INTEGER) - (a.window ?? Number.MAX_SAFE_INTEGER) ||
    b.rank - a.rank
  );
}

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
    resume,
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
  // Older routine deliveries may have only their message ID, without a saved origin.
  const shown = (match: Match & { guarded: number }) => {
    if (!readable || !match.guarded) return true;
    let answer = asked.get(match.row);
    if (answer === undefined) asked.set(match.row, (answer = readable(match.bot, match.seq)));
    return answer;
  };
  const window = (expression: string, high: number, from = 0) => {
    const rows = db
      .prepare(
        // CROSS JOIN keeps the index outermost, so it stops after the newest matches.
        // FTS5 silently ignores a rowid bound that is not an integer, as a JS number binds.
        `SELECT f.rowid AS row, m.bot_id AS bot, m.seq, m.role, m.created_at AS at,
           (m.origin_json IS NOT NULL OR m.message_id GLOB 'routine-run-*'
             OR m.role='tool' OR m.text LIKE 'Message from %') AS guarded
         FROM ${index} f CROSS JOIN transcript_messages m ON m.row_id=f.rowid
         WHERE ${index} MATCH ? AND f.rowid BETWEEN CAST(? AS INTEGER) AND CAST(? AS INTEGER) AND m.bot_id IN (SELECT value FROM json_each(?))
         ORDER BY f.rowid DESC LIMIT ${MATCH_WINDOW + 1}`,
      )
      .all(`${scope}${wordColumns} : (${expression})`, from, high, bots) as (Match & {
      guarded: number;
    })[];
    // Advance by raw rows, even when none may be shown. Never rank or build snippets for those.
    const next = rows.length > MATCH_WINDOW ? rows.pop()!.row : undefined;
    return { matches: rows.filter(shown), next };
  };

  const compare = chronological
    ? (a: Ranked, b: Ranked) =>
        compareSearchOrder(a, b) ||
        (a.time === b.time ? 0 : a.time < b.time ? 1 : -1) ||
        (a.bot === b.bot ? 0 : a.bot < b.bot ? 1 : -1) ||
        b.seq - a.seq
    : (a: Ranked, b: Ranked) => compareSearchOrder(a, b) || b.row - a.row;
  const cursor = before && { ...before, row: 0, role: "user" as const, at: null };
  const ranked: Ranked[] = [];
  const allWords = words.map(quoted).join(" ");
  const anyWord = words.map(quoted).join(" OR ");
  const target = Math.min(offset + limit, MATCH_WINDOW);
  let high = Math.min(before?.window ?? upTo, upTo);
  let some = before ? partial(before) : false;
  const add = (match: Match, rank: number) => {
    const row = {
      ...match,
      rank,
      time: chronological ? searchTime(match.at) : "",
      ...(high < upTo ? { window: high } : {}),
    };
    if (!cursor || compare(row, cursor) > 0) ranked.push(row);
  };

  // Estimate word frequency at the snapshot. Cap both the sample and the population count so
  // a common word does not make every page walk the entire transcript.
  const weights = () => {
    const { total } = db
      .prepare(
        `SELECT count(*) AS total FROM (SELECT 1 FROM transcript_messages
       WHERE bot_id IN (SELECT value FROM json_each(?)) AND row_id<=? LIMIT ${2 * MATCH_WINDOW})`,
      )
      .get(bots, upTo) as { total: number };
    const weight = (n: number) => Math.log(1 + (total - n + 0.5) / (n + 0.5));
    return words.map((word) => {
      const { matches, next } = window(quoted(word), upTo);
      return { word, matches, next, weight: weight(Math.max(1, matches.length)) };
    });
  };

  let samples: ReturnType<typeof weights> | undefined;
  for (let batch = 0; ranked.length < target; batch++) {
    if (some && words.length < 2) break;
    if (batch === 2) {
      // A continuation just above this window's best possible rank starts at its first hit.
      resume?.({
        upTo,
        ...(high < upTo ? { window: high } : {}),
        rank: some ? 2 : 8,
        time: "",
        bot: "",
        seq: 0,
      });
      break;
    }
    if (!some) {
      const { matches, next } = window(allWords, high);
      const together =
        written.length > 1 && matches.length
          ? new Set(
              window(
                quoted(written.slice(0, MAX_WORDS).join(" ")),
                high,
                matches.at(-1)!.row,
              ).matches.map((match) => match.row),
            )
          : new Set<number>();
      for (const match of matches)
        add(match, fullRank(match.role !== "tool", together.has(match.row)));
      if (next !== undefined) high = next;
      else {
        some = true;
        high = upTo;
      }
      continue;
    }

    // Exclude whole matches in FTS, including ones in windows we already passed.
    const { matches, next } = window(`(${anyWord}) NOT (${allWords})`, high);
    if (matches.length) {
      samples ??= weights();
      const coverage = new Map<number, number>();
      let possible = 0;
      const low = matches.at(-1)!.row;
      for (const sample of samples) {
        const rows =
          sample.next !== undefined && sample.next >= low
            ? window(`${quoted(sample.word)} NOT (${allWords})`, high, low).matches
            : sample.matches;
        // An unreadable sample tells us nothing about older hits. Give a word first seen
        // here the weight of one occurrence. Absent words never dilute another match.
        if (!sample.matches.length && !rows.length) continue;
        possible += sample.weight;
        for (const match of rows)
          coverage.set(match.row, (coverage.get(match.row) ?? 0) + sample.weight);
      }
      for (const match of matches) {
        const weight = coverage.get(match.row) ?? 0;
        if (weight && weight >= possible * MIN_COVERAGE)
          add(match, partialRank(match.role !== "tool", weight / possible));
      }
    }
    if (next === undefined) break;
    high = next;
  }

  const snippet = db.prepare(
    `SELECT m.message_id AS messageId, snippet(${index}, -1, ?, ?, '…', 24) AS snippet
     FROM ${index} CROSS JOIN transcript_messages m ON m.row_id=${index}.rowid
     WHERE ${index} MATCH ? AND ${index}.rowid=CAST(? AS INTEGER)`,
  );
  const any = `${wordColumns} : (${anyWord})`;
  return ranked
    .sort(compare)
    .slice(offset, target)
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
        order: {
          rank: match.rank,
          upTo,
          ...(match.window === undefined ? {} : { window: match.window }),
        },
      };
    });
}
