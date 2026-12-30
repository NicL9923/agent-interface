import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../../src/server/store.js";
import { defaultPreferences } from "../../src/shared/types.js";

const day = 86_400_000;
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function createStore() {
  const store = new Store(":memory:");
  stores.push(store);
  store.accounts.user({ id: "u1", name: "Alice", email: "alice@example.test" });
  return store;
}

describe("retention pruning and bounded routine runs", () => {
  it("removes only unreferenced participants, even with receipts and events that have no run", () => {
    const store = createStore();
    const db = store.db;
    const now = Date.now();
    const submission = db.prepare(
      "INSERT INTO submissions(request_id,bot_id,sender_id,payload,receipt,created_at) VALUES(?,'bot','u1','{}',?,?)",
    );
    submission.run("with-run", JSON.stringify({ status: "accepted", runId: "sent" }), now);
    submission.run("without-run", JSON.stringify({ status: "accepted" }), now);
    const event = db.prepare("INSERT INTO notification_events(id,value,created_at) VALUES(?,?,?)");
    event.run("with-run", JSON.stringify({ runId: "announced" }), now);
    event.run("without-run", JSON.stringify({ botId: "bot" }), now);
    for (const run of ["sent", "announced", "orphan", "other-orphan"])
      db.prepare("INSERT INTO participants(run_id,user_id) VALUES(?,'u1')").run(run);

    store.retention.pruneRetention(now);

    expect(db.prepare("SELECT run_id FROM participants ORDER BY run_id").all()).toEqual([
      { run_id: "announced" },
      { run_id: "sent" },
    ]);
  });

  it("prunes aged notification_events after 30 days while keeping newer events", () => {
    const store = createStore();
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const insert = (id: string, createdAt: number) =>
      store.db
        .prepare("INSERT INTO notification_events(id,value,created_at) VALUES(?,?,?)")
        .run(id, JSON.stringify({ id, botId: "b1", kind: "completed", title: "Done" }), createdAt);
    insert("old", now - 30 * day - 1);
    insert("boundary", now - 30 * day);
    insert("fresh", now - day);

    store.retention.pruneRetention(now);

    const remaining = (
      store.db.prepare("SELECT id FROM notification_events ORDER BY id").all() as { id: string }[]
    ).map((row) => row.id);
    expect(remaining).toEqual(["boundary", "fresh"]);
  });

  it("prunes settled native_routine_runs past 90 days while keeping the 3 newest runs per routine and active runs", () => {
    const store = createStore();
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const routineA = store.nativeRoutines.create(
      {
        botId: "b1",
        name: "A",
        kind: "interval",
        scheduleExpr: "3600000",
        prompt: "Check A",
      },
      now - 200 * day,
    );
    const routineB = store.nativeRoutines.create(
      {
        botId: "b1",
        name: "B",
        kind: "interval",
        scheduleExpr: "3600000",
        prompt: "Check B",
      },
      now - 200 * day,
    );
    const addRun = (
      id: string,
      routineId: string,
      status: string,
      startedAt: number,
      output: string | null = null,
    ) =>
      store.db
        .prepare(
          `INSERT INTO native_routine_runs(id,routine_id,bot_id,trigger,status,started_at,finished_at,output_text,delivered)
           VALUES(?,?,?,'scheduled',?,?,?,?,0)`,
        )
        .run(
          id,
          routineId,
          "b1",
          status,
          startedAt,
          status === "running" ? null : startedAt + 1000,
          output,
        );
    // Routine A: 5 old settled runs + 1 old running run. Newest 3 overall are kept (a-run, a-4, a-3).
    addRun("a-1", routineA.id, "completed", now - 150 * day, "out-1");
    addRun("a-2", routineA.id, "failed", now - 140 * day, "out-2");
    addRun("a-3", routineA.id, "completed", now - 130 * day, "out-3");
    addRun("a-4", routineA.id, "suppressed", now - 120 * day, null);
    addRun("a-run", routineA.id, "running", now - 110 * day, null);
    // Routine B: 4 old settled runs; newest 3 (b-2, b-3, b-4) stay for contextOutput lookback.
    addRun("b-1", routineB.id, "completed", now - 150 * day, "b-out-1");
    addRun("b-2", routineB.id, "completed", now - 140 * day, "b-out-2");
    addRun("b-3", routineB.id, "completed", now - 130 * day, "");
    addRun("b-4", routineB.id, "completed", now - 120 * day, "");

    // Save a-1 (older than 90 days and outside the 3 newest runs) so it must survive pruning.
    store.personalState.saveItem("u1", {
      kind: "routine",
      botId: "b1",
      routineId: routineA.id,
      resultId: "a-1",
      title: "Saved old output",
    });
    // Malformed saved_items JSON and a mismatched botId pointer must neither crash nor retain b-1.
    store.db
      .prepare("INSERT INTO saved_items(id,user_id,pointer_key,value) VALUES(?,?,?,?)")
      .run("corrupt-saved", "u1", "corrupt-key", "{bad-json");
    store.personalState.saveItem("u1", {
      kind: "routine",
      botId: "other-bot",
      routineId: routineB.id,
      resultId: "b-1",
      title: "Wrong bot",
    });

    store.retention.pruneRetention(now);

    const remaining = (
      store.db
        .prepare("SELECT id FROM native_routine_runs ORDER BY routine_id, started_at")
        .all() as { id: string }[]
    ).map((row) => row.id);
    expect(remaining.sort()).toEqual(["a-1", "a-3", "a-4", "a-run", "b-2", "b-3", "b-4"]);
    expect(store.nativeRoutines.contextOutput("b1", routineB.id)?.text).toBe("b-out-2");
  });

  it("excludes missed runs from the 3-run retention keep window and ignores unrelated saved messages", () => {
    const store = createStore();
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const routine = store.nativeRoutines.create(
      {
        botId: "b1",
        name: "Counter",
        kind: "interval",
        scheduleExpr: "3600000",
        prompt: "Count",
      },
      now - 200 * day,
    );
    const addRun = (id: string, status: string, startedAt: number, output: string | null) =>
      store.db
        .prepare(
          `INSERT INTO native_routine_runs(id,routine_id,bot_id,trigger,status,started_at,finished_at,output_text,delivered)
           VALUES(?,?,'b1','scheduled',?,?,?,?,0)`,
        )
        .run(id, routine.id, status, startedAt, startedAt + 1000, output);
    addRun("too-old", "completed", now - 180 * day, "drop");
    addRun("old-empty", "completed", now - 160 * day, "stale");
    addRun("last-good", "completed", now - 150 * day, "Counted 19");
    for (let i = 1; i <= 3; i++) {
      const missedId = `missed-${i}`;
      addRun(missedId, "suppressed", now - (140 - i) * day, null);
      store.db.prepare("INSERT INTO native_missed_runs(run_id) VALUES(?)").run(missedId);
    }
    // Add unrelated saved messages plus one saved old routine run.
    addRun("saved-old", "completed", now - 170 * day, "Kept by bookmark");
    store.personalState.saveItem("u1", {
      kind: "routine",
      botId: "b1",
      routineId: routine.id,
      resultId: "saved-old",
      title: "Bookmark",
    });
    for (let i = 0; i < 50; i++)
      store.personalState.saveItem("u1", {
        kind: "session",
        botId: "b1",
        messageId: `msg-${i}`,
        title: `Message ${i}`,
      });
    // Also insert a routine bookmark missing resultId (NULL in JSON extract) so NOT IN must not break.
    store.db
      .prepare("INSERT INTO saved_items(id,user_id,pointer_key,value) VALUES(?,?,?,?)")
      .run("null-ptr", "u1", "null-ptr-key", JSON.stringify({ kind: "routine", botId: "b1" }));

    store.retention.pruneRetention(now);

    expect(store.nativeRoutines.contextOutput("b1", routine.id)?.text).toBe("Counted 19");
    const ids = (
      store.db.prepare("SELECT id FROM native_routine_runs ORDER BY id").all() as { id: string }[]
    ).map((row) => row.id);
    expect(ids).toContain("last-good");
    expect(ids).toContain("saved-old");
    expect(ids).not.toContain("too-old");
  });

  it("prunes settled bot_queue rows past 90 days while keeping the newest completed/interrupted row per bot", () => {
    const store = createStore();
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const addQueue = (
      id: string,
      botId: string,
      status: string,
      settledAt: number | null,
      runId: string | null = id,
    ) =>
      store.db
        .prepare(
          `INSERT INTO bot_queue(id,bot_id,request_id,sender_id,sender_name,text,files,position,status,priority,conversation_version,created_at,updated_at,run_id,settled_at)
           VALUES(?,?,?,?,?,?, '[]', 1, ?, 0, 1, ?, ?, ?, ?)`,
        )
        .run(
          id,
          botId,
          `req-${id}`,
          "u1",
          "Alice",
          id,
          status,
          settledAt ?? now - 150 * day,
          settledAt ?? now - 150 * day,
          runId,
          settledAt,
        );
    addQueue("q-old-done", "b1", "completed", now - 120 * day);
    addQueue("q-latest-interrupted", "b1", "interrupted", now - 100 * day);
    addQueue("q-old-cancelled", "b1", "cancelled", now - 95 * day);
    addQueue("q-running", "b1", "running", null);
    addQueue("q-recent-cancelled", "b1", "cancelled", now - 89 * day);
    addQueue("q2-only-done", "b2", "completed", now - 150 * day);

    store.retention.pruneRetention(now);

    const remaining = (
      store.db.prepare("SELECT id FROM bot_queue ORDER BY id").all() as { id: string }[]
    ).map((row) => row.id);
    expect(remaining).toEqual([
      "q-latest-interrupted",
      "q-recent-cancelled",
      "q-running",
      "q2-only-done",
    ]);
    expect(store.queue.latestSettlement("b1")?.runId).toBe("q-latest-interrupted");
    expect(store.queue.latestSettlement("b2")?.runId).toBe("q2-only-done");
  });

  it("retains native_trial_receipts and routine_trials across pruning so replayed requestIds never re-run", () => {
    const store = createStore();
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const routine = store.nativeRoutines.create(
      {
        botId: "b1",
        name: "Daily report",
        kind: "interval",
        scheduleExpr: "86400000",
        prompt: "Send report",
      },
      now - 200 * day,
    );
    const addReceipt = (
      requestId: string,
      status: string,
      startedAt: number | null,
      finishedAt: number | null,
    ) =>
      store.db
        .prepare(
          `INSERT INTO native_trial_receipts(request_id,bot_id,routine_id,sender_id,run_id,started_at,finished_at,status)
           VALUES(?,?,?,?,?,?,?,?)`,
        )
        .run(requestId, "b1", routine.id, "u1", `run-${requestId}`, startedAt, finishedAt, status);
    const addTrial = (requestId: string, status: string) =>
      store.db
        .prepare(
          "INSERT INTO routine_trials(request_id,user_id,routine_id,bot_id,status) VALUES(?,?,?,?,?)",
        )
        .run(requestId, "u1", routine.id, "b1", status);

    addReceipt("old-completed", "completed", now - 120 * day, now - 119 * day);
    addTrial("old-completed", "completed");

    addReceipt("old-started-only", "failed", now - 100 * day, null);
    addTrial("old-started-only", "failed");

    addReceipt("recent-completed", "completed", now - 10 * day, now - 9 * day);
    addTrial("recent-completed", "completed");

    addReceipt("old-accepted", "accepted", now - 150 * day, null);
    addTrial("old-accepted", "accepted");

    addReceipt("legacy-null", "uncertain", null, null);
    addTrial("legacy-null", "uncertain");

    addTrial("orphan-uncertain", "uncertain");
    addTrial("orphan-accepted", "accepted");
    addTrial("orphan-settled", "settled");

    store.retention.pruneRetention(now);

    const receipts = (
      store.db
        .prepare("SELECT request_id FROM native_trial_receipts ORDER BY request_id")
        .all() as { request_id: string }[]
    ).map((row) => row.request_id);
    expect(receipts).toEqual([
      "legacy-null",
      "old-accepted",
      "old-completed",
      "old-started-only",
      "recent-completed",
    ]);

    const trials = (
      store.db.prepare("SELECT request_id FROM routine_trials ORDER BY request_id").all() as {
        request_id: string;
      }[]
    ).map((row) => row.request_id);
    expect(trials).toEqual([
      "legacy-null",
      "old-accepted",
      "old-completed",
      "old-started-only",
      "orphan-accepted",
      "orphan-settled",
      "orphan-uncertain",
      "recent-completed",
    ]);

    // Replaying an aged-out completed requestId still returns the original receipt and blocks a duplicate claim.
    expect(store.nativeRoutines.trialReceipt("old-completed", "u1", routine.id, "b1")).toEqual({
      requestId: "old-completed",
      routineId: routine.id,
      botId: "b1",
      status: "completed",
      startedAt: new Date(now - 120 * day).toISOString(),
      finishedAt: new Date(now - 119 * day).toISOString(),
      executionId: "run-old-completed",
    });
    expect(() =>
      store.nativeRoutines.claimManual(routine.id, now, {
        requestId: "old-completed",
        senderId: "u1",
        botId: "b1",
      }),
    ).toThrow(/already in use/i);
  });

  it("prunes decided action_confirmations past 90 days and turn_usage past 180 days", () => {
    const store = createStore();
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const addConf = (id: string, status: string, createdAt: number, decidedAt: number | null) =>
      store.db
        .prepare(
          `INSERT INTO action_confirmations(id,bot_id,kind,title,summary,status,created_at,decided_at)
           VALUES(?, 'b1', 'external_write', ?, 'Summary', ?, ?, ?)`,
        )
        .run(id, id, status, createdAt, decidedAt);
    addConf("c-old-approved", "approved", now - 120 * day, now - 91 * day);
    addConf("c-boundary", "declined", now - 120 * day, now - 90 * day);
    addConf("c-pending", "pending", now - 150 * day, null);

    store.usage.recordTurnUsage({
      source: "chat",
      botId: "b1",
      inputTokens: 10,
      outputTokens: 5,
      recordedAt: now - 180 * day - 1,
    });
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "b1",
      inputTokens: 20,
      outputTokens: 10,
      recordedAt: now - 180 * day,
    });

    store.retention.pruneRetention(now);

    const confs = (
      store.db.prepare("SELECT id FROM action_confirmations ORDER BY id").all() as { id: string }[]
    ).map((row) => row.id);
    expect(confs).toEqual(["c-boundary", "c-pending"]);

    expect(store.usage.summarize("b1", 0)).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      turns: 1,
    });
  });

  it("bounds NativeRoutineRepository.listRuns to 100 rows by default while preserving saved runs past the limit", () => {
    const store = createStore();
    const base = Date.UTC(2026, 11, 21, 0, 0, 0);
    const routine = store.nativeRoutines.create(
      {
        botId: "b1",
        name: "Frequent",
        kind: "interval",
        scheduleExpr: "3600000",
        prompt: "Ping",
      },
      base,
    );
    const insert = store.db.prepare(
      `INSERT INTO native_routine_runs(id,routine_id,bot_id,trigger,status,started_at,finished_at,delivered)
       VALUES(?,?, 'b1', 'scheduled', 'completed', ?, ?, 0)`,
    );
    for (let i = 0; i < 120; i++) {
      insert.run(`run-${String(i).padStart(3, "0")}`, routine.id, base + i * 1000, base + i * 1000);
    }
    store.personalState.saveItem("u1", {
      kind: "routine",
      botId: "b1",
      routineId: routine.id,
      resultId: "run-005",
      title: "Saved run",
    });

    const defaultRuns = store.nativeRoutines.listRuns(routine.id);
    expect(defaultRuns).toHaveLength(101);
    expect(defaultRuns[0]?.id).toBe("run-119");
    expect(defaultRuns[99]?.id).toBe("run-020");
    expect(defaultRuns[100]?.id).toBe("run-005");

    const capped = store.nativeRoutines.listRuns(routine.id, undefined, 5);
    expect(capped.map((run) => run.id)).toEqual([
      "run-119",
      "run-118",
      "run-117",
      "run-116",
      "run-115",
      "run-005",
    ]);

    // When the saved run is already inside the recent window, it is not duplicated.
    const withOverlap = store.nativeRoutines.listRuns(routine.id, undefined, 120);
    expect(withOverlap).toHaveLength(120);

    // listRuns bounds outputHead while getRun keeps the full outputText.
    const longOutput = "a".repeat(5000);
    store.db
      .prepare("UPDATE native_routine_runs SET output_text=? WHERE id=?")
      .run(longOutput, "run-119");
    expect(store.nativeRoutines.listRuns(routine.id, undefined, 1)[0]?.outputHead).toHaveLength(
      4096,
    );
    expect(store.nativeRoutines.getRun("b1", routine.id, "run-119")?.outputText).toBe(longOutput);
  });

  it("clears the summary-checked metadata marker on clearSummary and store.forgetBot", () => {
    const store = createStore();
    store.sessions.saveSummary("cleared", 5, "Checkpoint A");
    store.sessions.saveSummary("gone", 5, "Checkpoint B");
    store.sessions.saveSummary("kept", 5, "Checkpoint C");

    const marker = (botId: string) =>
      store.db.prepare("SELECT value FROM metadata WHERE key=?").get(`summary-checked:${botId}`);

    expect(marker("cleared")).toBeDefined();
    expect(marker("gone")).toBeDefined();
    expect(marker("kept")).toBeDefined();

    store.sessions.clearSummary("cleared");
    expect(marker("cleared")).toBeUndefined();
    expect(marker("kept")).toBeDefined();

    store.forgetBot("gone");
    expect(marker("gone")).toBeUndefined();
    expect(marker("kept")).toBeDefined();
  });

  it("prunes 90-day settled history while keeping recent rows, uncertain submissions, and live participants", () => {
    const store = createStore();
    store.accounts.user({ id: "one", name: "One", email: "one@example.invalid" });
    const now = Date.UTC(2026, 10, 19);
    const oldTs = now - 95 * day;
    const recentTs = now - 10 * day;

    store.db
      .prepare(
        "INSERT INTO submissions(request_id,bot_id,sender_id,payload,receipt,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        "old-settled",
        "ranch",
        "one",
        "{}",
        JSON.stringify({ requestId: "old-settled", status: "accepted", runId: "run-old" }),
        oldTs,
      );
    store.db
      .prepare(
        "INSERT INTO submissions(request_id,bot_id,sender_id,payload,receipt,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        "old-uncertain",
        "ranch",
        "one",
        "{}",
        JSON.stringify({ requestId: "old-uncertain", status: "uncertain", runId: "run-uncertain" }),
        oldTs,
      );
    store.db
      .prepare(
        "INSERT INTO submissions(request_id,bot_id,sender_id,payload,receipt,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        "recent-settled",
        "ranch",
        "one",
        "{}",
        JSON.stringify({ requestId: "recent-settled", status: "accepted", runId: "run-recent" }),
        recentTs,
      );
    store.db
      .prepare(
        "INSERT INTO approval_attribution(approval_id,bot_id,user_id,decision,created_at) VALUES(?,?,?,?,?)",
      )
      .run("a-old", "ranch", "one", "approve", oldTs);
    store.db
      .prepare(
        "INSERT INTO approval_attribution(approval_id,bot_id,user_id,decision,created_at) VALUES(?,?,?,?,?)",
      )
      .run("a-new", "ranch", "one", "approve", recentTs);
    store.db
      .prepare(
        "INSERT INTO retry_claims(bot_id,retry_of,run_id,request_id,created_at) VALUES(?,?,?,?,?)",
      )
      .run("ranch", "m-old", "run-old", "old-settled", oldTs);
    store.db
      .prepare(
        "INSERT INTO retry_claims(bot_id,retry_of,run_id,request_id,created_at) VALUES(?,?,?,?,?)",
      )
      .run("ranch", "m-new", "run-recent", "recent-settled", recentTs);
    store.db
      .prepare("INSERT INTO group_senders(room_id,event_id,user_id,created_at) VALUES(?,?,?,?)")
      .run("g1", "gm-old", "one", oldTs);
    store.db
      .prepare("INSERT INTO group_senders(room_id,event_id,user_id,created_at) VALUES(?,?,?,?)")
      .run("g1", "gm-new", "one", recentTs);
    store.db.prepare("INSERT INTO participants(run_id,user_id) VALUES(?,?)").run("run-old", "one");
    store.db
      .prepare("INSERT INTO participants(run_id,user_id) VALUES(?,?)")
      .run("run-uncertain", "one");
    store.db
      .prepare("INSERT INTO participants(run_id,user_id) VALUES(?,?)")
      .run("run-event", "one");
    store.db
      .prepare("INSERT INTO notification_events(id,value,created_at) VALUES(?,?,?)")
      .run("ev-1", JSON.stringify({ id: "ev-1", runId: "run-event", botId: "ranch" }), recentTs);

    store.retention.pruneRetention(now);

    expect(store.submissions.submission("old-settled")).toBeUndefined();
    expect(store.submissions.submission("old-uncertain")?.receipt.status).toBe("uncertain");
    expect(store.submissions.submission("recent-settled")?.receipt.status).toBe("accepted");
    expect(store.submissions.groupSenders("g1", ["gm-old", "gm-new"])).toEqual(
      new Map([["gm-new", "one"]]),
    );
    expect(store.submissions.groupSenders("g1", [])).toEqual(new Map());
    expect(store.submissions.participants("run-old")).toEqual([]);
    expect(store.submissions.participants("run-uncertain")).toEqual(["one"]);
    expect(store.submissions.participants("run-event")).toEqual(["one"]);
    const remainingApprovals = store.db
      .prepare("SELECT COUNT(*) AS n FROM approval_attribution")
      .get() as { n: number };
    const remainingRetries = store.db.prepare("SELECT COUNT(*) AS n FROM retry_claims").get() as {
      n: number;
    };
    expect(remainingApprovals.n).toBe(1);
    expect(remainingRetries.n).toBe(1);
  });

  it("prunes group send idempotency rows whose message aged out or is gone, and keeps recent ones", () => {
    const store = createStore();
    const now = Date.now();
    store.db
      .prepare(
        "INSERT INTO native_group_rooms(id,name,lead_bot_id,member_bot_ids_json,created_by,created_at,updated_at) VALUES('g1','G','a','[]','one',?,?)",
      )
      .run(now, now);
    const message = (id: string, createdAt: number) =>
      store.db
        .prepare(
          "INSERT INTO native_group_messages(id,room_id,sender_kind,sender_id,sender_name,text,created_at) VALUES(?,'g1','human','one','One','hi',?)",
        )
        .run(id, createdAt);
    message("m-old", now - 91 * day);
    message("m-new", now - day);
    const key = (name: string, value: string) =>
      store.db.prepare("INSERT INTO metadata(key,value) VALUES(?,?)").run(name, value);
    key("group_send:g1:req-old", "m-old");
    key("group_send:g1:req-new", "m-new");
    key("group_send:g1:req-gone", "m-missing");
    // `_` is a LIKE wildcard; a key that only resembles the prefix must survive.
    key("groupXsend:g1:req-other", "m-old");
    key("settlement_backfill", "m-old");

    store.retention.pruneRetention(now);

    expect(
      (
        store.db
          .prepare(
            "SELECT key FROM metadata WHERE key LIKE 'group%' OR key='settlement_backfill' ORDER BY key",
          )
          .all() as { key: string }[]
      ).map((row) => row.key),
    ).toEqual(["groupXsend:g1:req-other", "group_send:g1:req-new", "settlement_backfill"]);
  });

  it("filters expired native sessions on read without mutating native_sessions until pruneRetention", () => {
    const store = createStore();
    store.accounts.user({ id: "one", name: "One", email: "one@example.invalid" });
    const now = Date.now();
    store.accounts.nativeSession("live-hash", "one", now + 60_000);
    store.accounts.nativeSession("expired-hash", "one", now + 60_000);
    store.devices.registerNativeDevice(
      "one",
      "live-hash",
      "dev-live",
      "a".repeat(64),
      "production",
    );
    store.devices.registerNativeDevice(
      "one",
      "expired-hash",
      "dev-old",
      "b".repeat(64),
      "production",
    );

    store.db
      .prepare("UPDATE native_sessions SET expires=? WHERE hash=?")
      .run(now - 1_000, "expired-hash");

    // Read-path queries must exclude expired devices without deleting the session row.
    expect(store.devices.nativeDevices("one", "production").map((d) => d.deviceId)).toEqual([
      "dev-live",
    ]);
    expect(store.devices.allNativeDevices("production").map((d) => d.deviceId)).toEqual([
      "dev-live",
    ]);
    const beforePrune = store.db
      .prepare("SELECT COUNT(*) AS n FROM native_sessions WHERE hash=?")
      .get("expired-hash") as { n: number };
    expect(beforePrune.n).toBe(1);

    // Retention sweep actually removes the expired native session and device.
    store.retention.pruneRetention(now);
    const afterPrune = store.db
      .prepare("SELECT COUNT(*) AS n FROM native_sessions WHERE hash=?")
      .get("expired-hash") as { n: number };
    expect(afterPrune.n).toBe(0);
  });

  it("accounts for every SQLite table with a bot_id column during forgetBot", () => {
    const store = createStore();
    const tables = (
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    ).map((row) => row.name);

    const botIdTables = tables
      .filter((name) => {
        const cols = store.db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
        return cols.some((col) => col.name === "bot_id");
      })
      .sort();

    const hardDeleted = [
      "action_confirmations",
      "approval_attribution",
      "approval_resolutions",
      "bot_channel_requests",
      "bot_channels",
      "bot_harness_sessions",
      "bot_learning_settings",
      "bot_maintenance_cursors",
      "bot_memory_entries",
      "bot_memory_revisions",
      "bot_names",
      "bot_presentation",
      "bot_queue",
      "bot_session_summaries",
      "bot_shared_memory_prefs",
      "bot_skill_revisions",
      "bot_skills",
      "bot_visibility_periods",
      "bot_voices",
      "card_state",
      "chat_presence",
      "chat_reads",
      "draft_revisions",
      "drafts",
      "native_routine_runs",
      "native_routines",
      "native_tasks",
      "native_trial_receipts",
      "push_action_tokens",
      "read_positions",
      "retry_claims",
      "routine_create_receipts",
      "routine_profile_recipients",
      "routine_recipient_sets",
      "routine_trials",
      "submissions",
      "today_backfill",
      "today_reviewed",
      "transcript_messages",
      "transcript_sync",
      "turn_usage",
      "usage_cost_sessions",
    ];
    const softDeleted = ["check_in_jobs", "morning_brief_jobs"];
    const cascadeDeleted = [
      "run_settlements",
      "today_briefs",
      "today_cards",
      "today_pending",
      "transcript_search",
    ];
    const versionRetained = ["bot_conversation_versions"];
    const detached = ["reminders"];

    expect(botIdTables).toEqual(
      [...hardDeleted, ...softDeleted, ...cascadeDeleted, ...versionRetained, ...detached].sort(),
    );

    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
    store.memory.setSharedPersonalMemoryEnabled("doomed", false);
    store.memory.setSharedPersonalMemoryEnabled("kept", false);
    store.confirmations.createPending({
      botId: "doomed",
      kind: "send_email",
      title: "Send draft",
      summary: "Send email to Bob",
    });
    store.queue.enqueue({
      botId: "doomed",
      requestId: randomUUID(),
      senderId: "ada",
      senderName: "Ada",
      text: "queued item",
    });
    store.db
      .prepare("INSERT INTO morning_brief_jobs(bot_id,job_id,user_id,created_at) VALUES(?,?,?,?)")
      .run("doomed", "job-mb", "ada", Date.now());
    store.checkIns.track({ botId: "doomed", jobId: "job-ci", userId: "ada" });
    store.db
      .prepare("INSERT INTO today_backfill(bot_id,through_seq) VALUES(?,?)")
      .run("doomed", 100);

    store.transcripts.appendMessages(
      "doomed",
      [{ id: "m1", role: "user", text: "Fence posts" }],
      "local",
    );
    const indexed = () =>
      store.db
        .prepare(
          "SELECT count(*) AS c FROM transcript_search WHERE transcript_search MATCH 'fence'",
        )
        .get();
    expect(indexed()).toEqual({ c: 1 });

    store.routines.recordCreateReceipt({
      requestId: "req",
      creatorId: "ada",
      botId: "doomed",
      routineId: "r",
      payloadHash: "hash",
      createdAt: Date.now(),
    });
    store.db
      .prepare("INSERT INTO outbox(id,event_id,user_id,payload,created_at) VALUES(?,?,?,?,?)")
      .run("out", "event", "ada", JSON.stringify({ botId: "doomed" }), Date.now());
    store.notifications.markDelivered("out", "apns:phone", "digest");
    expect(
      store.db.prepare("SELECT tag FROM notification_delivery_tags WHERE outbox_id='out'").get(),
    ).toEqual({ tag: "digest" });
    const beforeVersion = store.queue.version("doomed");
    store.forgetBot("doomed");
    expect(indexed()).toEqual({ c: 0 });
    expect(store.routines.createReceipt("req")).toBeUndefined();
    expect(
      store.db.prepare("SELECT tag FROM notification_delivery_tags WHERE outbox_id='out'").get(),
    ).toBeUndefined();

    for (const table of [
      "action_confirmations",
      "bot_shared_memory_prefs",
      "bot_queue",
      "today_backfill",
    ] as const) {
      const count = (
        store.db.prepare(`SELECT count(*) AS c FROM ${table} WHERE bot_id=?`).get("doomed") as {
          c: number;
        }
      ).c;
      expect(count, table).toBe(0);
    }
    expect(store.memory.sharedPersonalMemoryEnabled("kept")).toBe(false);
    expect(
      (
        store.db
          .prepare("SELECT removed_at FROM morning_brief_jobs WHERE bot_id=?")
          .get("doomed") as { removed_at: number | null }
      ).removed_at,
    ).not.toBeNull();
    expect(store.checkIns.current().some((job) => job.botId === "doomed")).toBe(false);
    expect(store.queue.version("doomed")).toBeGreaterThan(beforeVersion);
  });

  it("expires pending confirmation waiters/listeners and clears hiddenRoutineRuns on forgetBot", async () => {
    const store = createStore();
    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });

    store.personalState.savePreferences("ada", {
      ...defaultPreferences,
      hiddenRoutineRuns: [
        { botId: "doomed", routineId: "r-1" },
        { botId: "other", routineId: "r-2" },
      ],
    });

    const pending = store.confirmations.createPending({
      botId: "doomed",
      kind: "delete_data",
      title: "Delete old notes",
      summary: "Remove archive",
    });
    const events: string[] = [];
    store.confirmations.onChange((item) => events.push(`${item.id}:${item.status}`));
    const waiting = store.confirmations.waitForDecision(pending.id);

    store.forgetBot("doomed");

    const settled = await waiting;
    expect(settled.id).toBe(pending.id);
    expect(settled.status).toBe("expired");
    expect(events).toContain(`${pending.id}:expired`);
    expect(store.confirmations.get(pending.id)).toBeUndefined();

    expect(store.personalState.preferences("ada").hiddenRoutineRuns).toEqual([
      { botId: "other", routineId: "r-2" },
    ]);

    store.memory.setSharedPersonalMemoryEnabled("direct-bot", false);
    expect(store.memory.sharedPersonalMemoryEnabled("direct-bot")).toBe(false);
    store.memory.forgetBot("direct-bot");
    expect(store.memory.sharedPersonalMemoryEnabled("direct-bot")).toBe(true);
  });
});
