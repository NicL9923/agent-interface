import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, schemaVersion } from "../../src/server/store.js";
import { readConversationHistory } from "../../src/server/harness/conversation-history.js";
import { toolCallColumn, type TranscriptMessageInput } from "../../src/server/store-transcripts.js";
import type { Message } from "../../src/shared/types.js";

const stores: Store[] = [];
const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function open(path = ":memory:") {
  const store = new Store(path);
  stores.push(store);
  return store;
}

const bot = "ranch";
const otherBot = "other";
const runtime = "harness";
const message = (
  id: string,
  changes: Partial<TranscriptMessageInput> = {},
): TranscriptMessageInput => ({
  id,
  role: "assistant",
  text: id,
  ...changes,
});
const ids = (messages: readonly Message[]) => messages.map(({ id }) => id);

function checkIndex(store: Store) {
  store.db.exec(
    "INSERT INTO transcript_search(transcript_search,rank) VALUES('integrity-check',1)",
  );
}

describe("transcript repository", () => {
  it("returns exclusive pages of the newest rows in conversation order, scoped to the bot", () => {
    const store = open();
    const { transcripts } = store;
    expect(transcripts.listPage(bot, { limit: 2 })).toEqual({
      messages: [],
      hasMore: false,
      oldestSeq: null,
      newestSeq: null,
    });
    transcripts.appendMessages(bot, [message("one"), message("two")], runtime);
    transcripts.appendMessages(otherBot, [message("other")], runtime);
    transcripts.appendMessages(bot, [message("three"), message("four")], runtime);
    const latest = transcripts.listPage(bot, { limit: 2 });
    expect(ids(latest.messages)).toEqual(["three", "four"]);
    expect(latest.messages.map(({ seq }) => seq)).toEqual([3, 4]);
    expect(transcripts.messageSeq(otherBot, "other")).toBe(1);
    expect(latest).toMatchObject({
      hasMore: true,
      oldestSeq: latest.messages[0]!.seq,
      newestSeq: latest.messages[1]!.seq,
    });
    expect(latest.oldestSeq).toBeLessThan(latest.newestSeq!);
    const previous = transcripts.listPage(bot, { limit: 2, beforeSeq: latest.oldestSeq! });
    expect(ids(previous.messages)).toEqual(["one", "two"]);
    expect(previous.hasMore).toBe(false);
    expect(previous.newestSeq).toBeLessThan(latest.oldestSeq!);
    expect(
      transcripts.listPage(bot, { limit: 2, beforeSeq: previous.oldestSeq! }).messages,
    ).toEqual([]);
    expect(transcripts.messageSeq(bot, "three")).toBe(latest.oldestSeq);
    expect(transcripts.messageSeq(otherBot, "three")).toBeUndefined();

    // SQLite must seek into the bot's range and read it in order without a sort.
    const plan = store.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM transcript_messages WHERE bot_id=? AND seq<? ORDER BY seq DESC LIMIT ?",
      )
      .all(bot, latest.oldestSeq, 3)
      .map(({ detail }) => detail)
      .join("\n");
    expect(plan).toMatch(
      /USING INDEX sqlite_autoindex_transcript_messages_\d+ \(bot_id=\? AND seq<\?\)/,
    );
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("seeks earlier attachments in a sparse index, excluding the boundary and other bots", () => {
    const store = open();
    const files = [{ id: "f", name: "gate.pdf", mime: "application/pdf" }];
    store.transcripts.appendMessages(
      bot,
      [
        message("first", { files }),
        message("empty", { files: [] }),
        message("plain"),
        message("second", { files }),
        message("boundary", { files }),
      ],
      runtime,
    );
    store.transcripts.appendMessages(otherBot, [message("private", { files })], runtime);
    const prepare = vi.spyOn(store.db, "prepare");
    expect(ids(store.transcripts.listFilesBeforeSeq(bot, 5))).toEqual(["first", "second"]);
    const sql = prepare.mock.calls[0]![0];
    const plan = store.db
      .prepare("EXPLAIN QUERY PLAN " + sql)
      .all(bot, 5)
      .map(({ detail }) => detail)
      .join("\n");
    expect(plan).toContain("USING INDEX transcript_files");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("reads only the requested turn across gaps, ignoring steering and unrelated payloads", () => {
    const store = open();
    const rows = [
      message("welcome"),
      message("old", { role: "user" }),
      message("old-reply"),
      message("prompt", { role: "user", steered: false }),
      message("removed"),
      message("steer", { role: "user", steered: true }),
      message("reply"),
      message("next", { role: "user" }),
      message("last"),
    ];
    store.transcripts.appendMessages(bot, rows, runtime);
    store.transcripts.deleteMessage(bot, "removed");
    const read = (window: { start?: string; before?: string; turns?: number }) =>
      readConversationHistory(store, bot, { window });
    expect(ids(read({ start: "next" }).messages)).toEqual(["next", "last"]);
    expect(ids(read({ start: "next", turns: 1 }).messages)).toEqual([
      "prompt",
      "steer",
      "reply",
      "next",
      "last",
    ]);
    expect(read({ before: "welcome" })).toMatchObject({ messages: [], window: { earlier: 0 } });
    for (const window of [{ start: "missing", turns: 0 }, { before: "missing" }]) {
      const page = read(window);
      expect(ids(page.messages)).toEqual(ids(rows).filter((id) => id !== "removed"));
      expect(page.window).toEqual({ earlier: 0, beforeSeq: 0, context: [] });
    }
    store.db.exec(
      "UPDATE transcript_messages SET origin_json='broken' WHERE message_id='old-reply'",
    );
    const page = read({ before: "next", turns: 1 });
    expect(ids(page.messages)).toEqual(["prompt", "steer", "reply"]);
    expect(page.window).toEqual({ earlier: 3, beforeSeq: 4, context: [], before: "next" });
  });

  it("keeps sequence and update time on retry, changes payload in place and counts each new ID once", () => {
    const { transcripts } = open();
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    const initial = message("same", { text: "original" });
    transcripts.appendMessages(bot, [initial, message("later")], runtime);
    const first = transcripts.listPage(bot, { limit: 3 }).messages[0];
    clock.mockReturnValue(110);
    transcripts.appendMessages(bot, [initial], runtime);
    expect(transcripts.listPage(bot, { limit: 3 }).messages[0]).toEqual(first);
    clock.mockReturnValue(120);
    expect(
      transcripts.appendMessages(
        bot,
        [
          message("new"),
          message("same", { text: "edited" }),
          message("new", { text: "last version" }),
        ],
        runtime,
      ),
    ).toMatchObject({ messageCount: 3, lastMessageId: "new", lastSyncedAt: 120 });
    const page = transcripts.listPage(bot, { limit: 3 });
    expect(ids(page.messages)).toEqual(["same", "later", "new"]);
    expect(page.messages[0]).toMatchObject({ seq: first!.seq, text: "edited", updatedAt: 120 });
    expect(page.messages[2]).toMatchObject({ text: "last version" });
    expect(page.messages[2]!.seq).toBeGreaterThan(page.messages[1]!.seq);
  });

  it("round-trips message metadata and clears optional fields when an upsert omits them", () => {
    const { transcripts } = open();
    const detailed = message("tool", {
      sourceRowId: "provider-row",
      role: "tool",
      runId: "run",
      createdAt: "2026-11-23T12:00:00.000Z",
      text: "",
      reasoning: "compare the forecast",
      toolName: "weather",
      toolCall: { id: "call", name: "weather", status: "completed", result: "sunny" },
      files: [{ id: "file", name: "forecast.txt", mime: "text/plain", size: 0 }],
      sender: { id: "member", name: "Member" },
      origin: { kind: "process", visibility: "activity" },
      interim: false,
      steered: true,
    });
    transcripts.appendMessages(bot, [detailed], "codex");
    expect(transcripts.listPage(bot, { limit: 1 }).messages).toEqual([
      {
        ...detailed,
        sourceRuntime: "codex",
        seq: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ]);
    transcripts.appendMessages(bot, [message("tool")], "pi");
    expect(transcripts.listPage(bot, { limit: 1 }).messages).toEqual([
      {
        ...message("tool"),
        sourceRuntime: "pi",
        seq: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ]);
  });

  it("rewrites reordered histories, preserves the prefix cursor and keeps FTS in sync through compaction", () => {
    const store = open();
    const { transcripts } = store;
    transcripts.appendMessages(
      bot,
      [message("keep"), message("discard", { text: "obsolete" }), message("move"), message("last")],
      runtime,
    );
    transcripts.appendMessages(otherBot, [message("discard", { text: "obsolete" })], runtime);
    const before = transcripts.listPage(bot, { limit: 10 });
    const replacement = [
      message("keep", { text: "revised" }),
      message("last"),
      message("move"),
      message("captured"),
      message("captured", { text: "latest snapshot value" }),
    ];
    expect(transcripts.replaceFromSnapshot(bot, replacement, runtime)).toMatchObject({
      messageCount: 4,
      lastMessageId: "captured",
    });
    const after = transcripts.listPage(bot, { limit: 10 });
    expect(ids(after.messages)).toEqual(["keep", "last", "move", "captured"]);
    expect(after.oldestSeq).toBe(before.oldestSeq);
    expect(after.messages[1]!.seq).toBe(before.newestSeq);
    expect(after.messages[2]!.seq).toBeGreaterThan(before.newestSeq!);
    expect(after.messages[3]!.text).toBe("latest snapshot value");
    transcripts.replaceFromSnapshot(bot, replacement, runtime);
    expect(transcripts.listPage(bot, { limit: 10 })).toEqual(after);
    expect(transcripts.search([bot], "keep obsolete", { limit: 10 })).toEqual([]);
    expect(
      transcripts.search([bot, otherBot], "obsolete", { limit: 10 }).map((hit) => hit.botId),
    ).toEqual([otherBot]);
    expect(transcripts.search([bot], "revised", { limit: 10 })[0]?.messageId).toBe("keep");
    checkIndex(store);

    expect(transcripts.replaceFromSnapshot(bot, [], runtime)).toMatchObject({
      messageCount: 0,
      lastMessageId: null,
    });
    const restarted = transcripts.appendMessages(bot, [message("new")], runtime);
    expect(restarted).toMatchObject({ messageCount: 1, lastMessageId: "new" });
    expect(transcripts.messageSeq(bot, "new")).toBeGreaterThan(after.newestSeq!);
    expect(transcripts.search([bot], "revised", { limit: 10 })).toEqual([]);
    expect(ids(transcripts.listPage(otherBot, { limit: 10 }).messages)).toEqual(["discard"]);
    checkIndex(store);
  });

  it("rolls back messages, index and sync state when an append or replacement fails partway", () => {
    const store = open();
    const { transcripts } = store;
    const invalid = message("invalid", { role: "unrecognized" as Message["role"] });
    const original = transcripts.appendMessages(bot, [message("original")], runtime);
    expect(() => transcripts.appendMessages(bot, [message("partial"), invalid], runtime)).toThrow(
      /CHECK constraint failed/,
    );
    expect(() =>
      transcripts.replaceFromSnapshot(bot, [message("partial"), invalid], runtime),
    ).toThrow(/CHECK constraint failed/);
    expect(transcripts.syncState(bot)).toEqual(original);
    expect(ids(transcripts.listPage(bot, { limit: 10 }).messages)).toEqual(["original"]);
    expect(transcripts.search([bot], "original", { limit: 10 })[0]?.messageId).toBe("original");
    expect(transcripts.search([bot], "partial", { limit: 10 })).toEqual([]);
    checkIndex(store);
  });

  it("searches text, reasoning and tool names across allowed bots and scopes results before offset", () => {
    const store = open();
    const { transcripts } = store;
    const hiddenBot = "private";
    transcripts.appendMessages(bot, [message("same", { text: "Find the pasture." })], runtime);
    transcripts.appendMessages(
      otherBot,
      [
        message("reason", { text: "", reasoning: "Inspect the pasture first." }),
        message("tool", { text: "", toolName: "pasture_lookup", role: "tool" }),
      ],
      runtime,
    );
    transcripts.appendMessages(
      hiddenBot,
      [message("same", { text: "Private pasture coordinates" })],
      runtime,
    );

    const hits = transcripts.search([bot, otherBot, bot], "pasture", { limit: 10 });
    // What was said sorts before tool output, newest first within each.
    expect(hits.map(({ botId, messageId, snippet }) => ({ botId, messageId, snippet }))).toEqual([
      { botId: otherBot, messageId: "reason", snippet: "Inspect the [pasture] first." },
      { botId: bot, messageId: "same", snippet: "Find the [pasture]." },
      { botId: otherBot, messageId: "tool", snippet: "[pasture]_lookup" },
    ]);
    expect(transcripts.search([bot, otherBot], "pasture", { limit: 1, offset: 1 })).toEqual([
      hits[1],
    ]);
    expect(transcripts.search([bot], "pasture", { limit: 1 })).toEqual([hits[1]]);
    expect(transcripts.search([bot], "coordinates", { limit: 1 })).toEqual([]);
    expect(transcripts.search([], "pasture", { limit: 10 })).toEqual([]);
    expect(transcripts.search(["private') OR 1=1 --"], "pasture", { limit: 10 })).toEqual([]);

    transcripts.appendMessages(bot, [message("same", { text: "New hay delivery" })], runtime);
    expect(transcripts.search([bot], "pasture", { limit: 10 })).toEqual([]);
    expect(transcripts.search([bot], "delivery", { limit: 10 })[0]?.messageId).toBe("same");
    checkIndex(store);
  });

  it("treats FTS operators, punctuation, malformed quotes, and Unicode as search text", () => {
    const { transcripts } = open();
    transcripts.appendMessages(
      bot,
      [
        message("both", { text: "foo bar AND OR NOT NEAR baz Café 東京" }),
        message("left", { text: "foo alone" }),
      ],
      runtime,
    );
    for (const query of [
      '"foo:bar"',
      '"foo bar',
      "foo OR bar",
      "foo NOT bar",
      "NEAR(foo bar, *)",
      "foo + bar*",
      "AND",
      "cafe 東京",
      "cafe\u0301",
      "foo\0bar",
    ]) {
      expect(
        transcripts.search([bot], query, { limit: 10 }).map((hit) => hit.messageId),
        query,
      ).toEqual(["both"]);
    }
    expect(transcripts.search([bot], '* : "" { } 🚜', { limit: 10 })).toEqual([]);
    expect(transcripts.search([bot], "fo*", { limit: 10 })).toEqual([]);
  });

  it("rejects invalid limits and offsets that would make SQLite skip the caller's bounds", () => {
    const { transcripts } = open();
    expect(() => transcripts.listPage(bot, { limit: -1 })).toThrow("Invalid transcript limit");
    expect(() => transcripts.listPage(bot, { limit: 1, beforeSeq: 0.5 })).toThrow(
      "Invalid transcript cursor",
    );
    expect(() => transcripts.search([bot], "hay", { limit: -1 })).toThrow(
      "Invalid transcript limit",
    );
    expect(() => transcripts.search([bot], "hay", { limit: 1, offset: -1 })).toThrow(
      "Invalid search offset",
    );
  });

  it("previews the last visible finished message as plain text, skipping progress, tools and activity", () => {
    const { transcripts } = open();
    expect(transcripts.latestPreview(bot)).toBeUndefined();
    const at = "2026-11-23T12:00:00.000Z";
    transcripts.appendMessages(
      bot,
      [
        message("reply", { text: "**Fences** look good.", createdAt: at }),
        message("running", { interim: true }),
        message("tool", { role: "tool" }),
        message("process", { origin: { kind: "process", visibility: "activity" } }),
        message("empty", { text: " \n\t " }),
      ],
      runtime,
    );
    transcripts.appendMessages(otherBot, [message("private")], runtime);
    expect(transcripts.latestPreview(bot)).toEqual({
      messageId: "reply",
      text: "Fences look good.",
      at,
    });
  });

  it("caches latestPreview in memory per bot and invalidates on append, replace, and forgetBot", () => {
    const store = open();
    const { transcripts } = store;
    const prepareSpy = vi.spyOn(store.db, "prepare");

    // Empty bot caches undefined so repeated calls do not hit SQLite.
    expect(transcripts.latestPreview(bot)).toBeUndefined();
    const afterMiss = prepareSpy.mock.calls.length;
    expect(transcripts.latestPreview(bot)).toBeUndefined();
    expect(prepareSpy.mock.calls.length).toBe(afterMiss);

    // Appending invalidates only that bot's cached preview.
    transcripts.appendMessages(bot, [message("m1", { text: "First preview" })], runtime);
    const first = transcripts.latestPreview(bot);
    expect(first).toEqual({ messageId: "m1", text: "First preview", at: undefined });
    // Mutating the returned object must not corrupt the cache.
    first!.text = "Mutated";
    const afterHit = prepareSpy.mock.calls.length;
    expect(transcripts.latestPreview(bot)).toEqual({
      messageId: "m1",
      text: "First preview",
      at: undefined,
    });
    expect(prepareSpy.mock.calls.length).toBe(afterHit);

    // replaceFromSnapshot invalidates the cache.
    transcripts.replaceFromSnapshot(bot, [message("m2", { text: "Replaced preview" })], runtime);
    expect(transcripts.latestPreview(bot)).toEqual({
      messageId: "m2",
      text: "Replaced preview",
      at: undefined,
    });

    // forgetBot invalidates the cache.
    transcripts.forgetBot(bot);
    expect(transcripts.latestPreview(bot)).toBeUndefined();
  });

  it("tracks local canonical sync state across appends and markCanonicalLocal", () => {
    const { transcripts } = open();
    const clock = vi.spyOn(Date, "now").mockReturnValue(200);
    expect(transcripts.syncState(bot)).toBeUndefined();
    transcripts.appendMessages(bot, [message("first")], "harness");
    transcripts.markCanonicalLocal(bot);
    clock.mockReturnValue(300);
    expect(transcripts.appendMessages(bot, [message("next")], "codex")).toEqual({
      botId: bot,
      sourceRuntime: "codex",
      canonicalSource: "local",
      lastSyncedAt: 300,
      lastMessageId: "next",
      messageCount: 2,
    });
    transcripts.markCanonicalLocal(otherBot);
    expect(transcripts.syncState(otherBot)).toMatchObject({
      canonicalSource: "local",
      messageCount: 0,
      lastSyncedAt: null,
    });
  });

  it("forgets a bot's rows, index and sync state before reusing its ID", () => {
    const store = open();
    const { transcripts } = store;
    transcripts.appendMessages(bot, [message("same", { text: "forgotten" })], "harness");
    transcripts.appendMessages(otherBot, [message("same", { text: "retained" })], "harness");
    transcripts.markCanonicalLocal(bot);
    store.forgetBot(bot);
    expect(transcripts.syncState(bot)).toBeUndefined();
    expect(transcripts.listPage(bot, { limit: 10 }).messages).toEqual([]);
    expect(transcripts.search([bot, otherBot], "forgotten", { limit: 10 })).toEqual([]);
    expect(transcripts.search([bot, otherBot], "retained", { limit: 10 })[0]?.botId).toBe(otherBot);
    expect(transcripts.appendMessages(bot, [message("same")], "harness")).toMatchObject({
      canonicalSource: "local",
      messageCount: 1,
    });
    checkIndex(store);
  });

  it("keeps the previous schema version and reads both new and rollback writes after reopening", () => {
    const directory = mkdtempSync(join(tmpdir(), "wildbots-transcripts-"));
    directories.push(directory);
    const path = join(directory, "app.sqlite");
    const previous = JSON.parse(
      readFileSync(new URL("../fixtures/previous-release-schema.json", import.meta.url), "utf8"),
    ) as { schemaVersion: number; objects: { sql: string }[] };
    using legacy = new DatabaseSync(path);
    for (const { sql } of previous.objects.filter(({ sql }) => !sql.startsWith("CREATE INDEX")))
      legacy.exec(sql);
    for (const { sql } of previous.objects.filter(({ sql }) => sql.startsWith("CREATE INDEX")))
      legacy.exec(sql);
    legacy.exec(`PRAGMA user_version=${previous.schemaVersion}`);
    legacy
      .prepare("INSERT INTO users VALUES(?,?,?,?)")
      .run("member", "member@example.test", "Member", null);
    const upgraded = open(path);
    upgraded.transcripts.appendMessages(bot, [message("stored")], runtime);
    upgraded.close();
    stores.pop();
    expect(schemaVersion).toBe(previous.schemaVersion);
    expect(legacy.prepare("PRAGMA user_version").get()?.user_version).toBe(previous.schemaVersion);
    legacy
      .prepare("INSERT INTO drafts VALUES(?,?,?)")
      .run("member", bot, '{"text":"Rollback draft","attachments":[]}');
    const reopened = open(path);
    expect(reopened.drafts.draft("member", bot)?.text).toBe("Rollback draft");
    expect(reopened.transcripts.search([bot], "stored", { limit: 10 })[0]?.messageId).toBe(
      "stored",
    );
  });
});

it("indexes visible attachment names with message text, never signed links or file identifiers", () => {
  const { transcripts } = open();
  const attachment = {
    name: "Paddock-Ångström.pdf",
    mime: "application/pdf",
    id: "unlisted",
    url: "https://hidden.invalid",
  };
  transcripts.appendMessages(
    bot,
    [message("first", { text: "budget", files: [attachment] })],
    runtime,
  );
  transcripts.appendMessages(otherBot, [message("other", { files: [attachment] })], runtime);
  const search = (q: string) => transcripts.search([bot], q, { limit: 5 });
  expect(search("budget paddock angstrom")).toMatchObject([{ messageId: "first" }]);
  expect(search("paddock")[0]!.snippet).toContain("[Paddock]");
  expect(search("unlisted")).toEqual([]);
  expect(search("hidden")).toEqual([]);
  transcripts.appendMessages(
    bot,
    [message("first", { files: [{ ...attachment, name: "Garden.pdf" }] })],
    runtime,
  );
  expect(search("paddock")).toEqual([]);
  expect(search("garden")).toHaveLength(1);
  transcripts.replaceFromSnapshot(bot, [], runtime);
  expect(search("garden")).toEqual([]);
});

it("drops the legacy transcript_fts index and triggers on startup once transcript_search is complete", () => {
  const directory = mkdtempSync(join(tmpdir(), "wildbots-file-search-"));
  directories.push(directory);
  const path = join(directory, "app.sqlite");
  const initial = open(path);
  initial.transcripts.appendMessages(
    bot,
    [message("old", { files: [{ name: "delivery.pdf", id: "id", mime: "application/pdf" }] })],
    runtime,
  );
  // Seed the retired index and triggers as an upgraded database would carry them.
  initial.db.exec(`
    CREATE VIRTUAL TABLE transcript_fts USING fts5(
      text, reasoning, tool_name, file_names, content='transcript_messages', content_rowid='row_id'
    );
    CREATE TRIGGER transcript_fts_insert AFTER INSERT ON transcript_messages BEGIN
      INSERT INTO transcript_fts(rowid,text,reasoning,tool_name,file_names)
      SELECT row_id,text,reasoning,tool_name,file_names FROM transcript_messages WHERE row_id=new.row_id;
    END;
    CREATE TRIGGER transcript_fts_delete AFTER DELETE ON transcript_messages BEGIN
      INSERT INTO transcript_fts(transcript_fts,rowid,text,reasoning,tool_name,file_names)
      VALUES('delete',old.row_id,old.text,old.reasoning,old.tool_name,old.file_names);
    END;
    CREATE TRIGGER transcript_fts_update AFTER UPDATE ON transcript_messages BEGIN
      INSERT INTO transcript_fts(transcript_fts,rowid,text,reasoning,tool_name,file_names)
      VALUES('delete',old.row_id,old.text,old.reasoning,old.tool_name,old.file_names);
      INSERT INTO transcript_fts(rowid,text,reasoning,tool_name,file_names)
      SELECT row_id,text,reasoning,tool_name,file_names FROM transcript_messages WHERE row_id=new.row_id;
    END;
    INSERT INTO transcript_fts(transcript_fts) VALUES('rebuild');
  `);
  initial.close();
  stores.pop();

  const upgraded = open(path);
  const legacy = upgraded.db
    .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'transcript_fts%'")
    .all();
  expect(legacy).toEqual([]);
  const hits = upgraded.transcripts.search([bot], "delivery", { limit: 1 });
  expect(hits[0]?.messageId).toBe("old");
  expect(hits[0]?.snippet).toContain("[delivery]");
  checkIndex(upgraded);
});

it("keeps transcript_fts while search backfill is unfinished and drops it when backfill finishes", () => {
  const directory = mkdtempSync(join(tmpdir(), "wildbots-unfinished-backfill-"));
  directories.push(directory);
  const path = join(directory, "app.sqlite");
  const initial = open(path);
  initial.transcripts.appendMessages(
    bot,
    [
      message("old", {
        text: "feeding schedule",
        files: [{ name: "hay.pdf", id: "id", mime: "application/pdf" }],
      }),
    ],
    runtime,
  );
  // Simulate a database mid-backfill: legacy transcript_fts holds all rows, transcript_search has not indexed them yet.
  initial.db.exec(`
    DROP TRIGGER transcript_search_insert;
    DROP TRIGGER transcript_search_update;
    DROP TRIGGER transcript_search_delete;
    DROP TABLE transcript_search;
    DROP TABLE transcript_search_state;
    CREATE VIRTUAL TABLE transcript_fts USING fts5(
      text, reasoning, tool_name, file_names, content='transcript_messages', content_rowid='row_id'
    );
    CREATE TRIGGER transcript_fts_insert AFTER INSERT ON transcript_messages BEGIN
      INSERT INTO transcript_fts(rowid,text,reasoning,tool_name,file_names)
      SELECT row_id,text,reasoning,tool_name,file_names FROM transcript_messages WHERE row_id=new.row_id;
    END;
    CREATE TRIGGER transcript_fts_delete AFTER DELETE ON transcript_messages BEGIN
      INSERT INTO transcript_fts(transcript_fts,rowid,text,reasoning,tool_name,file_names)
      VALUES('delete',old.row_id,old.text,old.reasoning,old.tool_name,old.file_names);
    END;
    CREATE TRIGGER transcript_fts_update AFTER UPDATE ON transcript_messages BEGIN
      INSERT INTO transcript_fts(transcript_fts,rowid,text,reasoning,tool_name,file_names)
      VALUES('delete',old.row_id,old.text,old.reasoning,old.tool_name,old.file_names);
      INSERT INTO transcript_fts(rowid,text,reasoning,tool_name,file_names)
      SELECT row_id,text,reasoning,tool_name,file_names FROM transcript_messages WHERE row_id=new.row_id;
    END;
    INSERT INTO transcript_fts(transcript_fts) VALUES('rebuild');
  `);
  initial.close();
  stores.pop();

  vi.useFakeTimers();
  try {
    const upgraded = open(path);
    // Still mid-backfill: legacy index remains and serves exact-word queries.
    const beforeDrop = upgraded.db
      .prepare("SELECT name FROM sqlite_master WHERE name='transcript_fts'")
      .all();
    expect(beforeDrop).toHaveLength(1);
    expect(upgraded.transcripts.search([bot], "feeding", { limit: 1 })[0]?.messageId).toBe("old");

    vi.runAllTimers();
    // Backfill completed: legacy index and triggers are dropped and stemmed search answers.
    const afterDrop = upgraded.db
      .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'transcript_fts%'")
      .all();
    expect(afterDrop).toEqual([]);
    expect(upgraded.transcripts.search([bot], "feed", { limit: 1 })[0]?.messageId).toBe("old");
    expect(upgraded.transcripts.search([bot], "hay", { limit: 1 })[0]?.snippet).toContain("[hay]");
    checkIndex(upgraded);
  } finally {
    vi.useRealTimers();
  }
});

it("searches an index from before attachments were indexed while the new one is filling", () => {
  const directory = mkdtempSync(join(tmpdir(), "wildbots-older-index-"));
  directories.push(directory);
  const path = join(directory, "app.sqlite");
  const initial = open(path);
  initial.transcripts.appendMessages(
    bot,
    [message("old", { text: "feeding schedule for the barn" })],
    runtime,
  );
  initial.db.exec(`
    DROP TRIGGER transcript_search_insert;
    DROP TRIGGER transcript_search_update;
    DROP TRIGGER transcript_search_delete;
    DROP TABLE transcript_search;
    DROP TABLE transcript_search_state;
    CREATE VIRTUAL TABLE transcript_fts USING fts5(
      text, reasoning, tool_name, content='transcript_messages', content_rowid='row_id'
    );
    INSERT INTO transcript_fts(transcript_fts) VALUES('rebuild');
  `);
  initial.close();
  stores.pop();

  vi.useFakeTimers();
  try {
    const upgraded = open(path);
    // The second word is nowhere, so this also covers the query for partial matches.
    const [hit] = upgraded.transcripts.search([bot], "feeding saddle", { limit: 1 });
    expect(hit?.messageId).toBe("old");
    expect(hit?.snippet).toContain("[feeding]");
    vi.runAllTimers();
    expect(upgraded.transcripts.search([bot], "feed", { limit: 1 })[0]?.messageId).toBe("old");
  } finally {
    vi.useRealTimers();
  }
});

it("stores matching tool results once in text and reads both stored shapes", () => {
  const store = open();
  const call = { id: "c", name: "terminal", status: "completed" as const, result: "the output" };
  const row = message("tool", { role: "tool", text: "the output", toolCall: call });
  store.transcripts.appendMessages(bot, [row], runtime);
  const stored = () =>
    store.db.prepare("SELECT tool_call_json AS json FROM transcript_messages").get() as {
      json: string;
    };
  expect(stored().json).not.toContain("the output");
  expect(JSON.parse(stored().json)).toEqual({
    id: "c",
    name: "terminal",
    status: "completed",
    resultInText: true,
  });
  expect(store.transcripts.listPage(bot, { limit: 1 }).messages[0]!.toolCall).toEqual(call);
  expect(store.transcripts.toolCallMessage(bot, "c")?.toolCall).toEqual(call);

  // Older rows that stored the result in both columns still read cleanly.
  store.db.prepare("UPDATE transcript_messages SET tool_call_json=?").run(JSON.stringify(call));
  expect(store.transcripts.listPage(bot, { limit: 1 }).messages[0]!.toolCall).toEqual(call);

  // A result that differs from the row's text, such as a failure's, keeps its own copy.
  const failed = { ...call, result: "partial" };
  expect(JSON.parse(toolCallColumn({ ...row, toolCall: failed })!)).toEqual(failed);
  expect(toolCallColumn(message("plain"))).toBeNull();
});
