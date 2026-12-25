import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, schemaVersion } from "../src/server/store.js";
import { defaultEventSource } from "../src/server/store-events.js";
import { explainPrepared, growingTableScans } from "./helpers/query-plan.js";

const legacySchema = readFileSync(new URL("./fixtures/schema-v0.sql", import.meta.url), "utf8");
// Tables the previous release writes only with named columns, so new defaulted columns are safe.
const namedWritesOnly = new Set(["outbox"]);
const directories: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function legacyDatabase() {
  const directory = mkdtempSync(join(tmpdir(), "agent-store-"));
  directories.push(directory);
  const path = join(directory, "app.sqlite");
  const db = new DatabaseSync(path);
  db.exec(legacySchema);
  // Rows written the way the unversioned release wrote them.
  db.prepare("INSERT INTO users VALUES(?,?,?,?)").run("one", "one@example.test", "One", null);
  db.prepare("INSERT INTO sessions VALUES(?,?,?,?)").run(
    "session-hash",
    "one",
    "csrf",
    Date.now() + 60_000,
  );
  const submission = (id: string, receipt: object) =>
    db
      .prepare("INSERT INTO submissions VALUES(?,?,?,?,?,?)")
      .run(
        id,
        "ranch",
        "one",
        JSON.stringify({ requestId: id, botId: "ranch", senderId: "one", text: id }),
        JSON.stringify({ requestId: id, ...receipt }),
        1,
      );
  submission("accepted-request", { status: "accepted", messageId: "message-1" });
  submission("uncertain-request", { status: "uncertain" });
  db.prepare("INSERT INTO drafts VALUES(?,?,?)").run(
    "one",
    "ranch",
    JSON.stringify({ text: "Unsent before the upgrade", attachments: [] }),
  );
  db.prepare("INSERT OR IGNORE INTO outbox(id,event_id,user_id,payload) VALUES(?,?,?,?)").run(
    "outbox-1",
    "event-1",
    "one",
    JSON.stringify({ queuedAt: 1234 }),
  );
  db.prepare("INSERT OR IGNORE INTO outbox(id,event_id,user_id,payload) VALUES(?,?,?,?)").run(
    "outbox-untimed",
    "event-untimed",
    "one",
    "{}",
  );
  db.close();
  return path;
}
const open = (path: string) => {
  const store = new Store(path);
  stores.push(store);
  return store;
};
const version = (db: DatabaseSync) =>
  (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const columns = (db: DatabaseSync, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (column) => column.name,
  );

describe("store migrations", () => {
  it("upgrades an unversioned installation in place without losing rows", () => {
    const store = open(legacyDatabase());
    expect(version(store.db)).toBe(schemaVersion);
    expect(store.accounts.getSession("session-hash")).toMatchObject({
      userId: "one",
      csrf: "csrf",
    });
    expect(store.submissions.submissionForMessage("ranch", "message-1")?.input.requestId).toBe(
      "accepted-request",
    );
    expect(store.submissions.pending().map((row) => row.input.requestId)).toEqual([
      "uncertain-request",
    ]);
    expect(columns(store.db, "outbox")).toEqual(
      expect.arrayContaining(["created_at", "last_error"]),
    );
    expect(columns(store.db, "session_confirmations")).toEqual(["session_hash", "confirmed_at"]);
    // Existing rows keep their queue time; untimed rows count from the upgrade, never from 1970.
    const created = Object.fromEntries(
      (
        store.db.prepare("SELECT id,created_at FROM outbox").all() as {
          id: string;
          created_at: number;
        }[]
      ).map((row) => [row.id, row.created_at]),
    );
    expect(created["outbox-1"]).toBe(1234);
    expect(created["outbox-untimed"]).toBeGreaterThan(Date.now() - 60_000);
    // Drafts saved before revisions start at revision 0, so a client's first base matches.
    expect(store.drafts.draft("one", "ranch")).toEqual({
      text: "Unsent before the upgrade",
      attachments: [],
      revision: 0,
      reason: "edit",
      sentRevision: 0,
    });
    expect(
      store.drafts.saveDraft("one", "ranch", { text: "Edited after", attachments: [] }, 0),
    ).toMatchObject({ saved: true, draft: { revision: 1 } });
  });

  it("keeps the event cursor from before per-runtime cursors as the default source", () => {
    const path = legacyDatabase();
    const legacy = new DatabaseSync(path);
    legacy.prepare("INSERT INTO metadata VALUES('event_cursor',?)").run("cursor-41");
    legacy.close();
    const store = open(path);
    expect([store.events.cursor(defaultEventSource), store.events.cursor("codex")]).toEqual([
      "cursor-41",
      "",
    ]);
    store.events.recordEvents([], "codex-3", "codex");
    store.events.recordEvents([], "cursor-42", defaultEventSource);
    expect([store.events.cursor(defaultEventSource), store.events.cursor("codex")]).toEqual([
      "cursor-42",
      "codex-3",
    ]);
    expect(store.db.prepare("SELECT value FROM metadata WHERE key='event_cursor'").get()).toEqual({
      value: "cursor-42",
    });
  });

  it("serves polling, retention, and conversation lookups from indexes", () => {
    const store = open(legacyDatabase());
    const routine = store.nativeRoutines.create({
      botId: "ranch",
      name: "Daily",
      kind: "cron",
      scheduleExpr: "0 9 * * *",
      prompt: "Check in",
    });
    const combinedDetail = (plans: ReturnType<typeof explainPrepared>) =>
      plans.map((entry) => entry.detail).join("\n");

    const submissionByMsg = explainPrepared(store, () =>
      store.submissions.submissionForMessage("ranch", "message-1"),
    );
    expect(growingTableScans(submissionByMsg)).toEqual([]);
    expect(combinedDetail(submissionByMsg)).toContain("submissions_message");

    const pendingSubmissions = explainPrepared(store, () => store.submissions.pending());
    expect(growingTableScans(pendingSubmissions)).toEqual([]);
    expect(combinedDetail(pendingSubmissions)).toContain("submissions_status");

    const deliveryGroups = explainPrepared(store, () => store.notifications.deliveryGroups());
    expect(growingTableScans(deliveryGroups)).toEqual([]);
    expect(combinedDetail(deliveryGroups)).toContain("outbox_ready");

    const readOnDevices = explainPrepared(store, () => store.notifications.readOnDevices());
    expect(growingTableScans(readOnDevices)).toEqual([]);
    expect(combinedDetail(readOnDevices)).toContain("outbox_created");

    const assistantTurns = explainPrepared(store, () =>
      store.transcripts.countAssistantTurns(["ranch"], Date.now() - 86_400_000),
    );
    expect(growingTableScans(assistantTurns)).toEqual([]);
    expect(combinedDetail(assistantTurns)).toContain("transcript_assistant_updated");

    const unmeteredRuns = explainPrepared(store, () =>
      store.usage.countUnmeteredRuns("ranch", Date.now() - 86_400_000),
    );
    expect(growingTableScans(unmeteredRuns)).toEqual([]);
    expect(combinedDetail(unmeteredRuns)).toContain("transcript_assistant_updated");
    expect(combinedDetail(unmeteredRuns)).toContain("turn_usage_bot_run");

    const routineRuns = explainPrepared(store, () => store.nativeRoutines.listRuns(routine.id));
    expect(growingTableScans(routineRuns)).toEqual([]);
    expect(combinedDetail(routineRuns)).toContain("native_routine_run_history");
    expect(combinedDetail(routineRuns)).not.toMatch(/CORRELATED[\s\S]*SCAN saved_items/);

    const events = explainPrepared(store, () =>
      store.events.eventPage("one", 0, store.events.latestEventFrontier(), ["ranch"]),
    );
    expect(growingTableScans(events)).toEqual([]);

    // The hourly participants cleanup intentionally scans submissions and notification_events once
    // to build its run-ID set; every other retention delete must stay indexed.
    const retention = explainPrepared(store, () => store.retention.pruneRetention());
    expect(
      growingTableScans(
        retention.filter((entry) => !entry.sql.startsWith("DELETE FROM participants")),
      ),
    ).toEqual([]);

    const conversationReads = explainPrepared(store, () => {
      store.transcripts.listPage("ranch", { limit: 50 });
      store.transcripts.historyPage("ranch", 0, 50);
      store.transcripts.listRange("ranch", 1, 50);
      store.transcripts.turnStartSeq("ranch", 50, 10);
      store.transcripts.countBeforeSeq("ranch", 50);
      store.transcripts.listConversationSince("ranch", 0, 50);
      store.transcripts.listFilesBeforeSeq("ranch", 50);
      store.transcripts.latestPreview("ranch");
    });
    expect(growingTableScans(conversationReads)).toEqual([]);
    expect(combinedDetail(conversationReads)).toContain("transcript_files");
  });

  it("indexes every foreign key child column that can grow with traffic", () => {
    const store = open(legacyDatabase());
    // One row per signed-in device, so session cascades touch a tiny table.
    const smallDeviceTables = new Set([
      "native_devices.session_hash",
      "live_activities.session_hash",
      "live_activity_starts.session_hash",
    ]);
    const tables = (
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    const unindexed: string[] = [];
    for (const table of tables) {
      const fkRows = store.db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as {
        id: number;
        seq: number;
        table: string;
        from: string;
      }[];
      if (!fkRows.length) continue;
      const fks = new Map<number, { seq: number; table: string; from: string }[]>();
      for (const row of fkRows) {
        // Users are never deleted, so references to users(id) never trigger parent-delete scans.
        if (row.table === "users") continue;
        const list = fks.get(row.id) ?? [];
        list.push(row);
        fks.set(row.id, list);
      }
      const pkCols = (
        store.db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; pk: number }[]
      )
        .filter((col) => col.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((col) => col.name);
      const indexes = (
        store.db.prepare(`PRAGMA index_list("${table}")`).all() as {
          name: string;
          partial: number;
        }[]
      )
        .filter((idx) => idx.partial === 0)
        .map((idx) =>
          (
            store.db.prepare(`PRAGMA index_info("${idx.name}")`).all() as {
              seqno: number;
              name: string | null;
            }[]
          )
            .sort((a, b) => a.seqno - b.seqno)
            .map((col) => col.name),
        );
      const candidates = [...(pkCols.length ? [pkCols] : []), ...indexes];
      for (const cols of fks.values()) {
        const childCols = cols.sort((a, b) => a.seq - b.seq).map((col) => col.from);
        const key = `${table}.${childCols.join(",")}`;
        if (smallDeviceTables.has(key)) continue;
        const covered = candidates.some(
          (candidate) =>
            candidate.length >= childCols.length &&
            childCols.every((col, index) => candidate[index] === col),
        );
        if (!covered) unindexed.push(key);
      }
    }
    expect(unindexed).toEqual([]);
  });

  it("reopens a migrated database without changes", () => {
    const path = legacyDatabase();
    open(path).close();
    stores.pop();
    const store = open(path);
    expect(version(store.db)).toBe(schemaVersion);
    expect(store.accounts.getSession("session-hash")).toBeDefined();
  });

  it("refuses a database written by a newer release", () => {
    const path = legacyDatabase();
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version=${schemaVersion + 1}`);
    db.close();
    expect(() => new Store(path)).toThrow(/supports up to/);
  });

  it("keeps the previous release's positional writes working after migration", () => {
    const legacy = new DatabaseSync(":memory:");
    legacy.exec(legacySchema);
    const tables = (
      legacy
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    const store = open(legacyDatabase());
    for (const table of tables.filter((table) => !namedWritesOnly.has(table)))
      expect({ table, columns: columns(store.db, table) }).toEqual({
        table,
        columns: columns(legacy, table),
      });
    legacy.close();
    expect(() =>
      store.db
        .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
        .run("rollback-session", "one", "csrf", Date.now()),
    ).not.toThrow();
    expect(() =>
      store.db
        .prepare(
          "INSERT INTO drafts VALUES(?,?,?) ON CONFLICT(user_id,bot_id) DO UPDATE SET value=excluded.value",
        )
        .run("one", "ranch", "{}"),
    ).not.toThrow();
    expect(() =>
      store.db
        .prepare("INSERT OR IGNORE INTO outbox(id,event_id,user_id,payload) VALUES(?,?,?,?)")
        .run("outbox-2", "event-2", "one", "{}"),
    ).not.toThrow();
    // Saved messages: every trigger on the table fires for the previous release's writes.
    expect(() =>
      store.db.exec(`
        INSERT INTO transcript_messages(bot_id,seq,message_id,role,text,files_json,updated_at,source_runtime)
        VALUES('ranch',1,'m1','user','Fence posts','[]',1,'local');
        UPDATE transcript_messages SET text='Gate posts' WHERE message_id='m1';
        DELETE FROM transcript_messages WHERE message_id='m1';
      `),
    ).not.toThrow();
  });
});

// The schema the previous release creates and accepts. Regenerate it only with a deliberate
// schema bump, which also ends rollback to that release.
const previousRelease = JSON.parse(
  readFileSync(new URL("./fixtures/previous-release-schema.json", import.meta.url), "utf8"),
) as {
  schemaVersion: number;
  objects: { type: string; name: string; tableName: string; sql: string }[];
};
const objects = (db: DatabaseSync) =>
  db
    .prepare(
      "SELECT type,name,tbl_name AS tableName,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    )
    .all() as typeof previousRelease.objects;

describe("rollback to the previous release", () => {
  it("never raises the schema version past what the previous release accepts", () => {
    expect(schemaVersion).toBeLessThanOrEqual(previousRelease.schemaVersion);
    expect(version(open(legacyDatabase()).db)).toBeLessThanOrEqual(previousRelease.schemaVersion);
  });

  it("keeps every object of the previous schema and confines new constraints to new tables", () => {
    const current = objects(open(legacyDatabase()).db);
    for (const object of previousRelease.objects) expect(current).toContainEqual(object);
    const known = new Set(previousRelease.objects.map((object) => object.name));
    const oldTables = new Set(
      previousRelease.objects
        .filter((object) => object.type === "table")
        .map((object) => object.name),
    );
    const nativeRoutineIndexes = new Map([
      ["native_routines_due", "native_routines"],
      ["native_routine_single_flight", "native_routine_runs"],
    ]);
    const partialNewTableIndexes = new Map([
      ["bot_queue_settled_at", "bot_queue"],
      ["action_confirmations_decided", "action_confirmations"],
      ["transcript_assistant_updated", "transcript_messages"],
    ]);
    for (const added of current.filter((object) => !known.has(object.name))) {
      if (added.type === "trigger" && /^today_(insert|update)$/.test(added.name)) {
        expect(added.tableName).toBe("transcript_messages");
        expect(added.sql).toContain("INSERT INTO today_pending");
        continue;
      }
      if (added.type === "trigger" && /^transcript_fts_(insert|update|delete)$/.test(added.name)) {
        expect(added.tableName).toBe("transcript_messages");
        continue;
      }
      if (added.type === "table" && added.name === "transcript_fts") {
        expect(added.sql).toMatch(/^CREATE VIRTUAL TABLE transcript_fts USING fts5\(/);
        continue;
      }
      // The ranked search index sits beside the old one, which the previous release keeps using.
      // Its triggers run under that release's writes too, which the positional writes above cover.
      if (
        added.type === "trigger" &&
        /^transcript_search_(insert|update|delete)$/.test(added.name)
      ) {
        expect(added.tableName).toBe("transcript_messages");
        continue;
      }
      if (added.type === "table" && added.name === "transcript_search") {
        expect(added.sql).toMatch(/^CREATE VIRTUAL TABLE transcript_search USING fts5\(/);
        continue;
      }
      if (added.type === "index") {
        const nativeTable = nativeRoutineIndexes.get(added.name);
        const partialNewTable = partialNewTableIndexes.get(added.name);
        if (nativeTable) {
          // The previous release never writes either native routine table.
          expect(added.tableName, added.name).toBe(nativeTable);
          expect(oldTables.has(nativeTable), added.name).toBe(false);
        } else if (partialNewTable) {
          // Non-unique partial indexes on tables the previous release never writes.
          expect(added.tableName, added.name).toBe(partialNewTable);
          expect(oldTables.has(partialNewTable), added.name).toBe(false);
          expect(added.sql, added.name).toMatch(/^CREATE INDEX /);
          expect(added.sql, added.name).toContain(" WHERE ");
        } else if (added.name === "transcript_files") {
          // Older writers maintain this non-unique index through the existing files column.
          expect(added.sql.replace(/\s+/g, " ")).toBe(
            "CREATE INDEX transcript_files ON transcript_messages(bot_id,seq) WHERE files_json IS NOT NULL",
          );
        } else {
          // SQLite maintains plain, non-unique indexes transparently after rollback.
          expect(added.sql, added.name).toMatch(/^CREATE INDEX [a-z_]+ ON [a-z_]+\([a-z_, ]+\)$/);
        }
        continue;
      }
      expect(added.type, added.name).toBe("table");
      expect(added.sql, added.name).toMatch(/^CREATE TABLE/);
      expect(oldTables.has(added.tableName), added.name).toBe(false);
    }
  });

  it("returns a database that briefly versioned the assistant visibility tables to version 2, keeping their rows", () => {
    const path = legacyDatabase();
    open(path).close();
    stores.pop();
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO bot_visibility_periods VALUES(?,?,?)").run("ranch", 0, "one");
    db.exec("PRAGMA user_version=3");
    db.close();
    const store = open(path);
    expect(version(store.db)).toBe(previousRelease.schemaVersion);
    expect(store.presentations.visibilityPeriods("ranch")).toEqual([
      { startedAt: 0, ownerId: "one" },
    ]);
  });

  it("opens a database the previous release wrote", () => {
    const directory = mkdtempSync(join(tmpdir(), "agent-store-"));
    directories.push(directory);
    const path = join(directory, "app.sqlite");
    const db = new DatabaseSync(path);
    for (const object of [...previousRelease.objects].sort(
      (a, b) => +(a.type === "index") - +(b.type === "index"),
    ))
      db.exec(object.sql);
    db.exec(`PRAGMA user_version=${previousRelease.schemaVersion}`);
    db.prepare("INSERT INTO users VALUES(?,?,?,?)").run("one", "one@example.test", "One", null);
    db.prepare("INSERT INTO drafts VALUES(?,?,?)").run(
      "one",
      "ranch",
      JSON.stringify({ text: "Written before the upgrade", attachments: [] }),
    );
    db.close();
    const store = open(path);
    expect(store.drafts.draft("one", "ranch")).toEqual({
      text: "Written before the upgrade",
      attachments: [],
      revision: 0,
      reason: "edit",
      sentRevision: 0,
    });
    expect(
      store.drafts.saveDraft("one", "ranch", { text: "Edited", attachments: [] }, 0),
    ).toMatchObject({
      saved: true,
      draft: { revision: 1 },
    });
  });
});

describe("canonical saved_items migration", () => {
  it("normalizes managed-bot session rows to botId, deduplicates colliding rows deterministically, preserves non-conflicting ids, and stays idempotent", () => {
    const directory = mkdtempSync(join(tmpdir(), "agent-saved-migration-"));
    directories.push(directory);
    const path = join(directory, "app.sqlite");
    const first = open(path);
    first.accounts.user({ id: "one", name: "One", email: "one@example.test" });
    first.accounts.user({ id: "two", name: "Two", email: "two@example.test" });
    first.managedBots.upsertCredential({
      id: "cred-1",
      label: "Key",
      kind: "api_key",
      vendor: "openai",
      envVar: "KEY",
      allowedHarnesses: ["codex"],
    });
    first.managedBots.upsertManagedBot({
      id: "sage",
      name: "Sage",
      description: "",
      instructions: "",
      harness: "codex",
      model: "m",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "one",
      ownerOsUser: "",
      shared: false,
      credentialId: "cred-1",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
      createdAt: 1,
      updatedAt: 1,
    });

    const insertRaw = (
      id: string,
      userId: string,
      item: {
        kind: "session" | "routine";
        botId: string;
        sessionId?: string;
        messageId?: string;
        routineId?: string;
        resultId?: string;
        title: string;
        createdAt: string;
      },
    ) => {
      const key = JSON.stringify([
        item.kind,
        item.botId,
        item.sessionId,
        item.messageId,
        item.routineId,
        item.resultId,
      ]);
      first.db
        .prepare("INSERT INTO saved_items(id,user_id,pointer_key,value) VALUES(?,?,?,?)")
        .run(id, userId, key, JSON.stringify({ id, ...item }));
    };

    // Single non-conflicting legacy row for managed bot: keeps its id and normalizes sessionId.
    insertRaw("keep-single", "one", {
      kind: "session",
      botId: "sage",
      sessionId: "legacy-uuid-single",
      messageId: "m-single",
      title: "Single reply",
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    // Duplicate colliding rows for the same (user, bot, messageId) including an already-canonical later row.
    insertRaw("dup-earliest", "one", {
      kind: "session",
      botId: "sage",
      sessionId: "legacy-uuid-a",
      messageId: "m-dup",
      title: "Earliest save",
      createdAt: "2026-10-01T01:00:00.000Z",
    });
    insertRaw("dup-canonical-later", "one", {
      kind: "session",
      botId: "sage",
      sessionId: "sage",
      messageId: "m-dup",
      title: "Canonical save",
      createdAt: "2026-10-01T02:00:00.000Z",
    });
    insertRaw("dup-legacy-latest", "one", {
      kind: "session",
      botId: "sage",
      sessionId: "legacy-uuid-b",
      messageId: "m-dup",
      title: "Third save",
      createdAt: "2026-10-01T03:00:00.000Z",
    });
    // Whole-conversation duplicates (messageId omitted).
    insertRaw("conv-earliest", "one", {
      kind: "session",
      botId: "sage",
      sessionId: "legacy-conv-1",
      title: "Conv 1",
      createdAt: "2026-10-01T04:00:00.000Z",
    });
    insertRaw("conv-later", "one", {
      kind: "session",
      botId: "sage",
      sessionId: "legacy-conv-2",
      title: "Conv 2",
      createdAt: "2026-10-01T05:00:00.000Z",
    });
    // Different user saving the same bot+message stays separate and is normalized.
    insertRaw("user-two-save", "two", {
      kind: "session",
      botId: "sage",
      sessionId: "legacy-uuid-two",
      messageId: "m-dup",
      title: "User two save",
      createdAt: "2026-10-01T06:00:00.000Z",
    });
    // Routine saved item for managed bot stays untouched.
    insertRaw("routine-save", "one", {
      kind: "routine",
      botId: "sage",
      routineId: "r-1",
      resultId: "res-1",
      title: "Routine output",
      createdAt: "2026-10-01T07:00:00.000Z",
    });
    // Non-managed bot session saved item stays untouched.
    insertRaw("hermes-save", "one", {
      kind: "session",
      botId: "legacy-hermes",
      sessionId: "hermes-session-9",
      messageId: "m-hermes",
      title: "Hermes reply",
      createdAt: "2026-10-01T08:00:00.000Z",
    });
    // Malformed JSON row must not crash startup normalization.
    first.accounts.user({ id: "corrupt-user", name: "Corrupt", email: "corrupt@example.test" });
    first.db
      .prepare("INSERT INTO saved_items(id,user_id,pointer_key,value) VALUES(?,?,?,?)")
      .run("corrupt-row", "corrupt-user", "corrupt-key", "{not-valid-json");
    first.close();
    stores.pop();

    const migrated = open(path);
    const oneItems = migrated.personalState.savedItems("one");
    expect(oneItems.map((i) => [i.id, i.botId, i.sessionId, i.messageId])).toEqual([
      ["hermes-save", "legacy-hermes", "hermes-session-9", "m-hermes"],
      ["routine-save", "sage", undefined, undefined],
      ["conv-earliest", "sage", "sage", undefined],
      ["dup-earliest", "sage", "sage", "m-dup"],
      ["keep-single", "sage", "sage", "m-single"],
    ]);
    const twoItems = migrated.personalState.savedItems("two");
    expect(twoItems).toEqual([
      expect.objectContaining({
        id: "user-two-save",
        botId: "sage",
        sessionId: "sage",
        messageId: "m-dup",
      }),
    ]);

    // Verify canonical pointer_key in SQLite so future saveItem calls deduplicate cleanly.
    const dupRow = migrated.db
      .prepare("SELECT pointer_key FROM saved_items WHERE id=?")
      .get("dup-earliest") as { pointer_key: string };
    expect(dupRow.pointer_key).toBe(
      JSON.stringify(["session", "sage", "sage", "m-dup", null, null]),
    );
    expect(
      migrated.personalState.saveItem("one", {
        kind: "session",
        botId: "sage",
        sessionId: "sage",
        messageId: "m-dup",
        title: "Re-save",
      }).id,
    ).toBe("dup-earliest");
    migrated.close();
    stores.pop();

    // Second reopen is a no-op and preserves exact rows and IDs.
    const reopened = open(path);
    expect(reopened.personalState.savedItems("one")).toEqual(oneItems);
    expect(reopened.personalState.savedItems("two")).toEqual(twoItems);
  });
});

describe("legacy Hermes managed_bots and transcript_sync migration", () => {
  it("opens and migrates an existing DB with legacy 'hermes' rows and shadow-sync columns cleanly", () => {
    const directory = mkdtempSync(join(tmpdir(), "agent-hermes-migration-"));
    directories.push(directory);
    const path = join(directory, "app.sqlite");
    // Seed a database with the previous schema's managed_bots and transcript_sync definitions.
    const base = new DatabaseSync(path);
    base.exec(legacySchema);
    base.exec("PRAGMA user_version=2;");
    base.exec(`
      CREATE TABLE session_confirmations(session_hash TEXT PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE,confirmed_at INTEGER NOT NULL);
      ALTER TABLE outbox ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE outbox ADD COLUMN last_error TEXT;
      CREATE TABLE bot_credentials(
        id TEXT PRIMARY KEY NOT NULL,
        label TEXT NOT NULL,
        vendor TEXT NOT NULL,
        kind TEXT NOT NULL,
        owner_id TEXT,
        allowed_harnesses TEXT NOT NULL,
        env_var TEXT,
        os_user TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE managed_bots(
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        instructions TEXT NOT NULL,
        harness TEXT NOT NULL,
        model TEXT NOT NULL,
        provider TEXT NOT NULL,
        reasoning TEXT NOT NULL,
        speed TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_os_user TEXT NOT NULL,
        shared INTEGER NOT NULL CHECK(shared IN (0,1)),
        credential_id TEXT REFERENCES bot_credentials(id) ON DELETE SET NULL,
        enabled_tools TEXT NOT NULL,
        enabled_skills TEXT NOT NULL,
        enabled_mcp_servers TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER,
        CHECK(archived_at IS NOT NULL OR harness = 'hermes' OR credential_id IS NOT NULL)
      );
      CREATE TABLE transcript_sync(
        bot_id TEXT PRIMARY KEY,
        source_runtime TEXT NOT NULL,
        canonical_source TEXT NOT NULL DEFAULT 'hermes' CHECK(canonical_source IN ('hermes','local')),
        last_synced_at INTEGER,
        last_message_id TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_allocated_seq INTEGER NOT NULL DEFAULT 0,
        shadow_mismatch_count INTEGER NOT NULL DEFAULT 0,
        last_mismatch_at INTEGER
      );
    `);
    base
      .prepare(
        `INSERT INTO bot_credentials(id,label,vendor,kind,owner_id,allowed_harnesses,env_var,os_user,created_at,updated_at)
         VALUES('cred-1','OpenAI','openai','api_key',NULL,'["codex"]','OPENAI_API_KEY',NULL,100,100)`,
      )
      .run();
    // 1. Legacy unarchived Hermes bot with NULL credential.
    base
      .prepare(
        `INSERT INTO managed_bots VALUES(
          'legacy-hermes','Legacy Hermes','','','hermes','gpt-4o','openai','none','normal',
          '','',1,NULL,'[]','[]','[]',100,200,NULL
        )`,
      )
      .run();
    // 2. Active native bot with valid credential.
    base
      .prepare(
        `INSERT INTO managed_bots VALUES(
          'scout','Scout','','','codex','gpt-5','openai','none','normal',
          '','',1,'cred-1','[]','[]','[]',100,200,NULL
        )`,
      )
      .run();
    // 3. Legacy transcript_sync rows: one hermes-sourced, one harness-sourced.
    base
      .prepare(
        `INSERT INTO transcript_sync(bot_id,source_runtime,canonical_source,last_synced_at,last_message_id,message_count,last_allocated_seq,shadow_mismatch_count,last_mismatch_at)
         VALUES('legacy-hermes','hermes','hermes',150,'m-1',3,3,4,140)`,
      )
      .run();
    base
      .prepare(
        `INSERT INTO transcript_sync(bot_id,source_runtime,canonical_source,last_synced_at,last_message_id,message_count,last_allocated_seq,shadow_mismatch_count,last_mismatch_at)
         VALUES('scout','harness','local',250,'m-2',5,5,0,NULL)`,
      )
      .run();
    base.close();

    const migrated = open(path);
    // Legacy unarchived null-credential Hermes bot is preserved and archived so the new CHECK holds.
    const legacyBot = migrated.managedBots.getManagedBot("legacy-hermes");
    expect(legacyBot).toMatchObject({
      id: "legacy-hermes",
      credentialId: null,
      archivedAt: 200,
    });
    // Active native bot stays active and untouched.
    const activeBot = migrated.managedBots.getManagedBot("scout");
    expect(activeBot).toMatchObject({
      id: "scout",
      credentialId: "cred-1",
    });
    expect(activeBot?.archivedAt).toBeUndefined();

    // New CHECK rejects unarchived rows with NULL credential even if harness='hermes'.
    expect(() =>
      migrated.db
        .prepare(
          `INSERT INTO managed_bots VALUES(
            'illegal','Illegal','','','hermes','gpt-4o','openai','none','normal',
            '','',1,NULL,'[]','[]','[]',100,200,NULL
          )`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);

    // transcript_sync rows migrated to canonical_source='local' while retaining unused legacy
    // shadow-diff columns so rolling back to the previous release keeps working.
    expect(columns(migrated.db, "transcript_sync")).toEqual([
      "bot_id",
      "source_runtime",
      "canonical_source",
      "last_synced_at",
      "last_message_id",
      "message_count",
      "last_allocated_seq",
      "shadow_mismatch_count",
      "last_mismatch_at",
    ]);
    // Previous release's syncState SELECT continues to succeed after migration (rollback safety).
    expect(
      migrated.db
        .prepare(
          "SELECT bot_id,source_runtime,canonical_source,last_synced_at,last_message_id,message_count,shadow_mismatch_count,last_mismatch_at FROM transcript_sync WHERE bot_id=?",
        )
        .get("scout"),
    ).toEqual({
      bot_id: "scout",
      source_runtime: "harness",
      canonical_source: "local",
      last_synced_at: 250,
      last_message_id: "m-2",
      message_count: 5,
      shadow_mismatch_count: 0,
      last_mismatch_at: null,
    });
    expect(migrated.transcripts.syncState("legacy-hermes")).toEqual({
      botId: "legacy-hermes",
      sourceRuntime: "local",
      canonicalSource: "local",
      lastSyncedAt: 150,
      lastMessageId: "m-1",
      messageCount: 3,
    });
    expect(migrated.transcripts.syncState("scout")).toEqual({
      botId: "scout",
      sourceRuntime: "harness",
      canonicalSource: "local",
      lastSyncedAt: 250,
      lastMessageId: "m-2",
      messageCount: 5,
    });
    // New CHECK rejects canonical_source='hermes'.
    expect(() =>
      migrated.db
        .prepare(
          "INSERT INTO transcript_sync(bot_id,source_runtime,canonical_source) VALUES('bad','local','hermes')",
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);

    migrated.close();
    stores.pop();

    // Reopening is idempotent.
    const reopened = open(path);
    expect(reopened.managedBots.getManagedBot("legacy-hermes")?.archivedAt).toBe(200);
    expect(reopened.transcripts.syncState("legacy-hermes")?.canonicalSource).toBe("local");
  });

  it("backfills recipients for active pre-upgrade morning_brief_jobs without touching removed or cleared sets", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-interface-brief-backfill-"));
    directories.push(dir);
    const path = join(dir, "store.db");
    const first = open(path);
    first.accounts.user({ id: "u1", name: "Alice", email: "alice@example.test" });
    first.accounts.user({ id: "u2", name: "Bob", email: "bob@example.test" });
    const insertBrief = first.db.prepare(
      "INSERT INTO morning_brief_jobs(bot_id,job_id,user_id,created_at,removed_at) VALUES(?,?,?,?,?)",
    );
    // Active brief without a recipient set -> should be backfilled.
    insertBrief.run("alice-main", "brief-active", "u1", 100, null);
    // Removed brief -> must not be backfilled.
    insertBrief.run("alice-main", "brief-removed", "u1", 100, 200);
    // Active brief with an explicit empty recipient set -> must remain empty.
    insertBrief.run("bob-main", "brief-cleared", "u2", 100, null);
    first.routines.routineRecipients("bob-main", "brief-cleared", []);
    const versionBefore = (
      first.db.prepare("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    first.close();
    stores.pop();

    const migrated = open(path);
    const versionAfter = (
      migrated.db.prepare("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    expect(versionAfter).toBe(versionBefore);
    expect(migrated.routines.getRoutineRecipients("alice-main", "brief-active")).toEqual(["u1"]);
    expect(migrated.routines.getRoutineRecipients("alice-main", "brief-removed")).toEqual([]);
    expect(migrated.routines.getRoutineRecipients("bob-main", "brief-cleared")).toEqual([]);

    // Completing the backfilled Morning Brief queues a notification for its owner without re-saving settings.
    migrated.presentations.savePresentation("alice-main", { shared: false, ownerId: "u1" });
    migrated.presentations.savePresentation("bob-main", { shared: false, ownerId: "u2" });
    const event = {
      id: "evt-brief-done",
      botId: "alice-main",
      routineId: "brief-active",
      kind: "completed" as const,
      title: "Morning brief",
      body: "Sunny today.",
      occurredAt: new Date().toISOString(),
    };
    migrated.events.recordEvents([event], "cursor-1");
    migrated.notifications.enqueue(event);
    expect(
      migrated.db.prepare("SELECT user_id FROM outbox WHERE event_id=?").all("evt-brief-done"),
    ).toEqual([{ user_id: "u1" }]);
    migrated.close();
    stores.pop();

    // Idempotent on subsequent restart.
    const reopened = open(path);
    expect(reopened.routines.getRoutineRecipients("alice-main", "brief-active")).toEqual(["u1"]);
  });
});
