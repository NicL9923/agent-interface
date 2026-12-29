import type { DatabaseSync } from "node:sqlite";
import { SEARCH_PAGE_SIZE, type RoutineSearchOptions } from "../shared/discovery.js";
import { excerpt } from "../shared/event-copy.js";
import type { StoreDatabase } from "./store-database.js";

const plain = (text: string) => text.replace(/\s+/g, " ").trim();

/** Trigrams preserve substring matching. The run owns the only copy of its output. */
export function installRoutineSearch(db: DatabaseSync) {
  db.function("routine_contains", { deterministic: true }, (text, query) =>
    Number(typeof text === "string" && plain(text).toLowerCase().includes(String(query))),
  );
  // Short queries cannot use trigrams. Restrict those reads to the requested assistants.
  db.exec("CREATE INDEX IF NOT EXISTS native_runs_bot ON native_routine_runs(bot_id)");
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='routine_search'").get()) return;
  db.exec(`
    CREATE VIRTUAL TABLE routine_search USING fts5(
      output_text, error, content='native_routine_runs', tokenize='trigram'
    );
    CREATE TRIGGER routine_search_insert AFTER INSERT ON native_routine_runs BEGIN
      INSERT INTO routine_search(rowid,output_text,error) VALUES(new.rowid,new.output_text,new.error);
    END;
    CREATE TRIGGER routine_search_delete AFTER DELETE ON native_routine_runs BEGIN
      INSERT INTO routine_search(routine_search,rowid,output_text,error)
        VALUES('delete',old.rowid,old.output_text,old.error);
    END;
    CREATE TRIGGER routine_search_update AFTER UPDATE OF output_text,error ON native_routine_runs BEGIN
      INSERT INTO routine_search(routine_search,rowid,output_text,error)
        VALUES('delete',old.rowid,old.output_text,old.error);
      INSERT INTO routine_search(rowid,output_text,error) VALUES(new.rowid,new.output_text,new.error);
    END;
    INSERT INTO routine_search(routine_search) VALUES('rebuild');
  `);
}

// Changing an assistant's owner must not hand over the previous owner's mail or calendar.
const readable = `(NOT EXISTS(SELECT 1 FROM native_owner_only_runs o WHERE o.run_id=r.id)
  OR (r.bot_id IN (SELECT value FROM json_each(?))
    AND coalesce((SELECT owner_id FROM bot_visibility_periods p WHERE p.bot_id=r.bot_id
      AND p.started_at<=r.started_at ORDER BY p.started_at DESC LIMIT 1),?)=?))`;

type Run = {
  id: string;
  routineId: string;
  botId: string;
  routineName: string;
  startedAt: number;
  finishedAt: number | null;
  outputText: string | null;
  error: string | null;
};

function preview(output: string, needle: string) {
  const text = plain(output);
  const pos = text.toLowerCase().indexOf(needle);
  if (pos < 0) return excerpt(text);
  // Keep the entire match even for queries longer than a normal preview.
  const start = Math.max(0, pos - 60);
  const end = Math.min(text.length, Math.max(start + 180, pos + needle.length + 60));
  return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}

/** Snapshot both sources for one merged cursor, even when only a routine matches the first page. */
export class SearchRepository {
  constructor(
    private readonly database: StoreDatabase,
    private readonly redact: (botId: string, text: string) => string,
  ) {}

  snapshot() {
    return this.database.db
      .prepare(`SELECT
    (SELECT coalesce(max(row_id),0) FROM transcript_messages) AS upTo,
    (SELECT coalesce(max(rowid),0) FROM native_routine_runs) AS routineUpTo`)
      .get() as {
      upTo: number;
      routineUpTo: number;
    };
  }

  /** A delivery can outlive the run and its owner-only marker. Require a readable source. */
  readableRoutineDelivery(
    botId: string,
    id: string,
    { ownedBotIds, userId, upTo }: RoutineSearchOptions,
  ) {
    return !!this.database.db
      .prepare(`SELECT 1 FROM native_routine_runs r WHERE r.bot_id=? AND r.id=?
        AND r.rowid<=? AND ${readable}`)
      .get(botId, id, upTo, JSON.stringify(ownedBotIds), userId, userId);
  }

  /** The preview fallback must enforce the same rule even if the index is unavailable. */
  readableRoutinePreview(id: string, { ownedBotIds, userId, upTo }: RoutineSearchOptions) {
    return !this.database.db
      .prepare(`SELECT 1 FROM native_routine_runs r WHERE r.id=?
    AND (r.rowid>? OR NOT ${readable})`)
      .get(id, upTo, JSON.stringify(ownedBotIds), userId, userId);
  }

  /** Seek in the same time, assistant, sequence and document-key order as the merged page. */
  routineRuns(
    botIds: readonly string[],
    query: string,
    { upTo, before, ownedBotIds, userId }: RoutineSearchOptions,
  ) {
    if (!botIds.length) return [];
    const needle = plain(query).toLowerCase();
    const bots = JSON.stringify(botIds);
    // An exact phrase in the index cannot cross a line break. Intersect its literal terms,
    // then check collapsed whitespace. One- and two-character searches have no trigrams.
    const terms = needle.split(" ").filter((word) => Array.from(word).length >= 3);
    const expression = terms.map((word) => `"${word.replaceAll('"', '""')}"`).join(" AND ");
    const key = "json_array('routine:'||r.routine_id||':'||r.id,NULL,r.id)";
    const at = "coalesce(r.finished_at,r.started_at)";
    // Limit each source before merging. A name may match the entire history and may also be
    // present in the output. Only fetch full bodies for the final page, to redact before clipping.
    const select = `SELECT r.rowid AS rid, ${at} AS at, r.bot_id AS bot, ${key} AS key`;
    const seek = `r.rowid<=CAST(? AS INTEGER) AND r.bot_id IN (SELECT value FROM json_each(?))
    AND ${readable} ${before ? `AND (${at},r.bot_id,0,${key}) < (?,?,?,?)` : ""}`;
    const bounds = [
      upTo,
      bots,
      JSON.stringify(ownedBotIds),
      userId,
      userId,
      ...(before ? [Date.parse(before.time), before.bot, before.seq, before.key] : []),
    ];
    const order = `ORDER BY at DESC,bot DESC,key DESC LIMIT ${SEARCH_PAGE_SIZE + 1}`;
    const output = expression
      ? "routine_search f CROSS JOIN native_routine_runs r ON r.rowid=f.rowid WHERE routine_search MATCH ? AND"
      : "native_routine_runs r WHERE";
    // The index alone proves a single literal match unless error and output compete for display.
    const exact =
      expression && !needle.includes(" ")
        ? "(r.error IS NULL OR r.output_text IS NULL OR routine_contains(r.output_text,?))"
        : "routine_contains(coalesce(r.output_text,r.error),?)";
    const rows = this.database.db
      .prepare(`
    WITH names AS (
      ${select} FROM native_routines rt JOIN native_routine_runs r ON r.routine_id=rt.id AND r.bot_id=rt.bot_id
      WHERE rt.bot_id IN (SELECT value FROM json_each(?)) AND routine_contains(rt.name,?) AND ${seek}
      ${order}
    ), bodies AS (
      ${select} FROM ${output} ${seek} AND ${exact}
      ${order}
    ), page AS MATERIALIZED (
      SELECT * FROM names UNION SELECT * FROM bodies ${order}
    )
    SELECT r.id,r.routine_id AS routineId,r.bot_id AS botId,rt.name AS routineName,
      r.started_at AS startedAt,r.finished_at AS finishedAt,r.output_text AS outputText,r.error AS error
    FROM page p JOIN native_routine_runs r ON r.rowid=p.rid
    JOIN native_routines rt ON rt.id=r.routine_id AND rt.bot_id=r.bot_id
    ORDER BY p.at DESC,p.bot DESC,p.key DESC
  `)
      .all(
        bots,
        needle,
        ...bounds,
        ...(expression ? [expression] : []),
        ...bounds,
        needle,
      ) as Run[];
    return rows.map((run) => {
      const text = run.outputText ?? run.error;
      const redacted = text ? this.redact(run.botId, text) : undefined;
      const isError = run.outputText === null && run.error !== null;
      return {
        id: run.id,
        routineId: run.routineId,
        botId: run.botId,
        routineName: run.routineName,
        title: run.routineName,
        preview: redacted ? preview(redacted, needle) : undefined,
        ...(isError && redacted ? { error: redacted } : {}),
        startedAt: new Date(run.startedAt).toISOString(),
        finishedAt: run.finishedAt === null ? undefined : new Date(run.finishedAt).toISOString(),
      };
    });
  }
}
