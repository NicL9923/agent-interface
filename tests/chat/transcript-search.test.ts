import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/server/store.js";
import type { TranscriptMessageInput } from "../../src/server/store-transcripts.js";

const stores: Store[] = [];
const directories: string[] = [];
afterEach(() => {
  vi.useRealTimers();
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
function close(store: Store) {
  store.close();
  stores.splice(stores.indexOf(store), 1);
}
function database() {
  const directory = mkdtempSync(join(tmpdir(), "wildbots-search-"));
  directories.push(directory);
  return join(directory, "app.sqlite");
}

const bot = "ranch";
const said = (
  id: string,
  text: string,
  changes: Partial<TranscriptMessageInput> = {},
): TranscriptMessageInput => ({ id, role: "user", text, ...changes });
const add = (store: Store, ...messages: TranscriptMessageInput[]) =>
  store.transcripts.appendMessages(bot, messages, "native");
const found = (store: Store, query: string, limit = 10) =>
  store.transcripts.search([bot], query, { limit }).map((hit) => hit.messageId);

/** A database as an older release left it: its unstemmed index only, which it still maintains. */
function previousRelease(path: string, messages: readonly TranscriptMessageInput[]) {
  const store = open(path);
  store.db.exec(`DROP TRIGGER transcript_search_insert; DROP TRIGGER transcript_search_update;
    DROP TRIGGER transcript_search_delete; DROP TABLE transcript_search;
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
    END;`);
  store.transcripts.appendMessages(bot, messages, "native");
  close(store);
}
const indexCheck = (store: Store) =>
  store.db.exec(
    "INSERT INTO transcript_search(transcript_search,rank) VALUES('integrity-check',1)",
  );

describe("finding what was said", () => {
  it("matches other forms of a word", () => {
    const store = open();
    add(store, said("tax", "Property tax is due January 31"), said("other", "Feed the horses"));
    expect(found(store, "property taxes")).toEqual(["tax"]);
    expect(found(store, "horse feeding")).toEqual(["other"]);
  });

  it("falls back to any of the words, after the messages holding all of them", () => {
    const store = open();
    add(
      store,
      said("visit", "The plumber is coming Thursday"),
      said("noise", "The weather is nice"),
      said("ask", "When is the plumber appointment?"),
    );
    // The question just asked holds every word; the answer holds only some and must still show.
    expect(found(store, "plumber appointment")).toEqual(["ask", "visit"]);
    expect(found(store, "plumber arrival")).toEqual(["ask", "visit"]);
  });

  it("leaves out messages that share only a common word with the search", () => {
    const store = open();
    add(
      store,
      said("answer", "Plumber booked"),
      ...Array.from({ length: 30 }, (_, i) => said("the" + i, "the usual chores " + i)),
    );
    expect(found(store, "the plumber")).toEqual(["answer"]);
    // A word found nowhere does not count against the others.
    expect(found(store, "zebra plumber")).toEqual(["answer"]);
  });

  it("ranks the words said together and in conversation above scattered or tool output", () => {
    const store = open();
    add(
      store,
      said("phrase", "the gate code is 4411"),
      said("apart", "the code for the back gate"),
      said("tool", "gate code gate code", { role: "tool", toolName: "terminal" }),
      said("newer", "code your own gate"),
    );
    expect(found(store, "gate code")).toEqual(["phrase", "newer", "apart", "tool"]);
  });

  it("ignores accents in both directions and keeps other scripts searchable", () => {
    const store = open();
    add(
      store,
      said("viet", "Phở ngon ở Đà Nẵng"),
      said("jp", "東京 へ 行く"),
      said("ru", "молоко"),
    );
    expect(found(store, "pho")).toEqual(["viet"]);
    expect(found(store, "東京")).toEqual(["jp"]);
    expect(found(store, "молоко")).toEqual(["ru"]);
  });

  it("pages without repeating or dropping a match while replies keep arriving", () => {
    const store = open();
    add(
      store,
      ...Array.from({ length: 6 }, (_, i) => said("all" + i, "fence post")),
      ...Array.from({ length: 6 }, (_, i) => said("some" + i, "a post")),
      ...Array.from({ length: 6 }, (_, i) => said("x" + i, "unrelated chatter")),
    );
    const options = { limit: 5, chronological: true } as const;
    const whole = store.transcripts.search([bot], "fence posts", { ...options, limit: 50 });
    const pages: string[] = [];
    let before: Parameters<typeof store.transcripts.search>[2]["before"];
    for (let page = 0; page < 6; page++) {
      const hits = store.transcripts.search([bot], "fence posts", {
        ...options,
        ...(before !== undefined ? { before } : {}),
      });
      if (!hits.length) break;
      pages.push(...hits.map((hit) => hit.messageId));
      const last = hits.at(-1)!;
      before = {
        ...last.order,
        time: "",
        bot: last.botId,
        seq: last.seq,
      };
      // Neither a full match nor new common words may move what is still to come.
      add(store, said("late" + page, "fence post"), said("more" + page, "post"));
    }
    expect(pages).toEqual(whole.map((hit) => hit.messageId));
    expect(new Set(pages).size).toBe(12);
  });

  it("builds snippets only for the messages it returns", () => {
    const store = open();
    add(store, ...Array.from({ length: 300 }, (_, i) => said("m" + i, "hay bale " + i)));
    const snippets: unknown[] = [];
    const prepare = store.db.prepare.bind(store.db);
    vi.spyOn(store.db, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!sql.includes("snippet(")) return statement;
      return new Proxy(statement, {
        get: (target, key) => {
          const value = Reflect.get(target, key) as unknown;
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            const result = value.apply(target, args) as unknown;
            snippets.push(...(Array.isArray(result) ? result : [result]));
            return result;
          };
        },
      });
    });
    expect(store.transcripts.search([bot], "hay", { limit: 5 })).toHaveLength(5);
    expect(snippets).toHaveLength(5);
  });

  it("bounds the first read of a common word even with an oversized limit", () => {
    const store = open();
    add(store, ...Array.from({ length: 1500 }, (_, i) => said("m" + i, "hay " + i)));
    const hits = store.transcripts.search([bot], "hay", { limit: 2000 });
    expect(hits).toHaveLength(1000);
    expect(hits[0]!.messageId).toBe("m1499");
  });

  it("pages partial matches past a window without reintroducing whole matches", () => {
    const store = open();
    add(
      store,
      said("whole", "fence post"),
      ...Array.from({ length: 1004 }, (_, i) => said("post" + i, "post")),
      ...Array.from({ length: 1004 }, (_, i) => said("fence" + i, "fence")),
    );
    const options = { limit: 500, chronological: true } as const;
    let before: Parameters<typeof store.transcripts.search>[2]["before"];
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const hits = store.transcripts.search([bot], "fence post", {
        ...options,
        ...(before !== undefined ? { before } : {}),
      });
      if (!hits.length) break;
      ids.push(...hits.map((hit) => hit.messageId));
      const last = hits.at(-1)!;
      before = { ...last.order, time: "", bot, seq: last.seq };
    }
    expect(ids[0]).toBe("whole");
    expect(ids).toHaveLength(2009);
    expect(new Set(ids).size).toBe(2009);
  });

  it("gets past a full window of unreadable tool messages without returning their text", () => {
    const store = open();
    add(
      store,
      said("readable", "hay"),
      ...Array.from({ length: 1001 }, (_, i) => said("private" + i, "hay", { role: "tool" })),
    );
    const hits = store.transcripts.search([bot], "hay", {
      limit: 5,
      chronological: true,
      readable: () => false,
    });
    expect(hits.map((hit) => hit.messageId)).toEqual(["readable"]);
  });

  it("still finds a quiet assistant's match behind another's many", () => {
    const store = open();
    add(store, said("old", "hay delivery"));
    store.transcripts.appendMessages(
      "barn",
      Array.from({ length: 1500 }, (_, i) => said("m" + i, "hay " + i)),
      "native",
    );
    expect(found(store, "hay")).toEqual(["old"]);
  });
});

describe("the ranked index on an existing database", () => {
  const history = Array.from({ length: 900 }, (_, i) => said("m" + i, "feeding schedule " + i));

  it("opens at once, keeps search working, and finishes in the background", () => {
    const path = database();
    previousRelease(path, history);
    vi.useFakeTimers();
    const store = open(path);
    const indexed = () =>
      (
        store.db.prepare("SELECT count(*) AS n FROM transcript_search_docsize").get() as {
          n: number;
        }
      ).n;
    expect(indexed()).toBe(0);
    // Exact words are found before the new index exists.
    expect(found(store, "feeding schedule", 1)).toEqual(["m899"]);
    vi.runAllTimers();
    expect(indexed()).toBe(900);
    expect(found(store, "feed schedules", 1)).toEqual(["m899"]);
    expect(
      store.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'transcript_fts%'").all(),
    ).toEqual([]);
    indexCheck(store);
  });

  it("resumes where it stopped and keeps up with changes made meanwhile", () => {
    const path = database();
    previousRelease(path, history);
    vi.useFakeTimers();
    let store = open(path);
    vi.advanceTimersToNextTimer();
    close(store);
    vi.clearAllTimers();
    store = open(path);
    // Both an indexed row and one still waiting change, leave and arrive.
    add(
      store,
      said("m899", "revised newest"),
      said("m0", "revised oldest"),
      said("new", "arrived"),
    );
    store.transcripts.deleteMessage(bot, "m898");
    store.transcripts.deleteMessage(bot, "m1");
    vi.runAllTimers();
    indexCheck(store);
    expect(found(store, "revise").sort()).toEqual(["m0", "m899"]);
    expect(found(store, "arrive")).toEqual(["new"]);
    expect(found(store, "898")).toEqual([]);
  });

  it("stays right after the previous release writes to it", () => {
    const path = database();
    add(open(path), said("a", "first"));
    close(stores[0]!);
    // The previous release knows nothing of the new index; the database's triggers keep it.
    using previous = new DatabaseSync(path);
    previous
      .prepare(
        `INSERT INTO transcript_messages(bot_id,seq,message_id,role,text,updated_at,source_runtime)
         VALUES(?,?,?,?,?,?,?)`,
      )
      .run(bot, 2, "b", "user", "posted after rollback", 1, "native");
    previous
      .prepare("UPDATE transcript_messages SET text='changed words' WHERE message_id='a'")
      .run();
    const store = open(path);
    expect(found(store, "posting")).toEqual(["b"]);
    expect(found(store, "change")).toEqual(["a"]);
    indexCheck(store);
  });
});
