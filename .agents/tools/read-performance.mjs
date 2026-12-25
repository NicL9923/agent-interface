// node scripts/pinned-bun.mjs exec run --no-env-file --no-install .agents/tools/read-performance.mjs
// Run on the same host and runtime for both revisions. Timings are diagnostic, never CI thresholds.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createApp } from "../../src/server/app.ts";
import { hash } from "../../src/server/auth.ts";
import { loadConfig } from "../../src/server/config.ts";
import { fileKeys, fileSigner, generateFileKey } from "../../src/server/file-signer.ts";
import { createHarnessRuntime } from "../../src/server/harness/runtime.ts";
import { Store } from "../../src/server/store.ts";

const { values: cli } = parseArgs({
  args: process.argv.slice(2),
  strict: true,
  options: {
    chats: { type: "string", default: "12" },
    "primary-rows": { type: "string", default: "20000" },
    "other-rows": { type: "string", default: "2000" },
    events: { type: "string", default: "20000" },
    routines: { type: "string", default: "12" },
    "routine-runs": { type: "string", default: "200" },
    "redact-chunks": { type: "string", default: "200" },
    samples: { type: "string", default: "9" },
    filter: { type: "string" },
    sql: { type: "string" },
    plans: { type: "boolean", default: false },
  },
});

const intOpt = (name, min) => {
  const value = Number(cli[name]);
  assert.ok(Number.isInteger(value) && value >= min, `--${name} must be an integer >= ${min}`);
  return value;
};

const CHATS = intOpt("chats", 2);
const PRIMARY_TURNS = Math.max(20, Math.ceil(intOpt("primary-rows", 160) / 8));
const OTHER_TURNS = Math.max(1, Math.ceil(intOpt("other-rows", 8) / 8));
const PRIMARY_ROWS = PRIMARY_TURNS * 8;
const EVENTS = intOpt("events", 10);
const ROUTINES = intOpt("routines", 1);
const ROUTINE_RUNS = intOpt("routine-runs", 2);
const REDACT_CHUNKS = intOpt("redact-chunks", 1);
const SAMPLES = intOpt("samples", 1);
const FILTER = cli.filter?.toLowerCase();
const PLANS = Boolean(cli.plans);

const cpuMs = () => {
  const used = process.cpuUsage();
  return (used.user + used.system) / 1000;
};
const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];
const wanted = (label) => !FILTER || label.toLowerCase().includes(FILTER);

async function measure(label, run) {
  if (!wanted(label)) return;
  await run(0);
  const cpu = [];
  const wall = [];
  for (let i = 0; i < SAMPLES; i++) {
    const c0 = cpuMs();
    const t0 = performance.now();
    await run(i + 1);
    cpu.push(cpuMs() - c0);
    wall.push(performance.now() - t0);
  }
  console.log(
    `${label.padEnd(54)} ${median(cpu).toFixed(3).padStart(9)} ms cpu ${median(wall).toFixed(3).padStart(9)} ms wall`,
  );
}

async function once(label, run) {
  if (!wanted(label)) return;
  const c0 = cpuMs();
  const t0 = performance.now();
  await run();
  console.log(
    `${label.padEnd(54)} ${(cpuMs() - c0).toFixed(3).padStart(9)} ms cpu ${(performance.now() - t0).toFixed(3).padStart(9)} ms wall  (once)`,
  );
}

const origin = "https://benchmark.invalid";
const email = "reader@example.invalid";
const workDir = mkdtempSync(join(tmpdir(), "wildbots-perf-"));
const dbPath = join(workDir, "bench.sqlite");
const workspaceRoot = join(workDir, "workspaces");
let store = new Store(dbPath);
const runtime = createHarnessRuntime({
  store,
  workspaceRoot,
  autoStart: false,
  drivers: {},
  files: fileSigner(fileKeys(generateFileKey())),
});
const { app } = await createApp(
  loadConfig({
    NODE_ENV: "test",
    APP_ORIGIN: origin,
    APP_DATABASE: dbPath,
    GOOGLE_CLIENT_ID: "sample",
    HOUSEHOLD_EMAILS: email,
  }),
  runtime,
  { store, background: false },
);

async function get(url) {
  const response = await app.inject({ url, headers: { origin, cookie: "session=benchmark" } });
  assert.equal(response.statusCode, 200, response.body.slice(0, 200));
  return response.json();
}

let state = 7;
const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
const wordPool = Array.from(
  { length: 12_000 },
  () => "w" + Math.floor(Math.pow(random(), 3) * 20_000).toString(36),
);
const words = (n) => {
  const at = Math.floor(random() * (wordPool.length - n));
  return wordPool.slice(at, at + n).join(" ");
};

const day = 86_400_000;
const now = Date.now();
const people = ["reader", "two", "three", "four"];
const bots = Array.from({ length: CHATS }, (_, i) => `chat${i}`);

try {
  for (const id of people) {
    store.accounts.user({ id, name: id, email: id === "reader" ? email : `${id}@example.invalid` });
  }
  store.accounts.session(hash("benchmark"), "reader", "csrf", now + 600_000);
  store.managedBots.upsertCredential({
    id: "sample",
    label: "Sample",
    kind: "api_key",
    vendor: "openai",
    envVar: "BENCHMARK_PLACEHOLDER",
    allowedHarnesses: ["codex"],
  });
  for (const id of bots) {
    store.managedBots.upsertManagedBot({
      id,
      name: id,
      description: "",
      instructions: "",
      harness: "codex",
      model: "sample",
      provider: "openai",
      reasoning: "none",
      speed: "normal",
      ownerId: "reader",
      ownerOsUser: "",
      shared: true,
      credentialId: "sample",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });
    store.presentations.savePresentation(id, { shared: true });
  }
  for (const id of people) {
    store.personalState.savePreferences(id, {
      ...store.personalState.preferences(id),
      followBots: bots.slice(0, Math.min(6, bots.length)),
    });
  }

  // Seed turns oldest-first across all chats so rowid order follows createdAt as in production.
  // Keep chat0's final turn last so the newest needle belongs to chat0 deterministically.
  const order = bots.flatMap((id, i) =>
    Array.from({ length: i === 0 ? PRIMARY_TURNS - 1 : OTHER_TURNS }, () => id),
  );
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  order.push("chat0");

  const span = 120 * day;
  const turnCounts = new Map(bots.map((id) => [id, 0]));
  const realDateNow = Date.now;
  try {
    store.transaction(() => {
      for (const [i, bot] of order.entries()) {
        const turn = turnCounts.get(bot);
        const at = now - span + Math.floor((i / order.length) * span);
        const createdAt = new Date(at).toISOString();
        turnCounts.set(bot, turn + 1);
        Date.now = () => at;
        store.transcripts.appendMessages(
          bot,
          Array.from({ length: 8 }, (_, step) => {
            const n = turn * 8 + step;
            const text = (step === 7 ? "needle " : "") + words(step === 0 ? 20 : 50);
            return {
              id: `${bot}-${n}`,
              runId: `${bot}-run-${turn}`,
              role: step === 0 ? "user" : step === 7 ? "assistant" : "tool",
              text,
              createdAt,
              ...(step > 0 && step < 7
                ? {
                    toolName: "shell",
                    toolCall: {
                      id: `${bot}-call-${n}`,
                      name: "shell",
                      status: "completed",
                      arguments: JSON.stringify({ command: "echo ok" }),
                      result: text,
                    },
                  }
                : {}),
              ...(n % 500 === 0
                ? { files: [{ id: `file${n}`, name: "report.txt", mime: "text/plain", size: 10 }] }
                : {}),
            };
          }),
          "local",
        );
      }
    });
  } finally {
    Date.now = realDateNow;
  }

  // Seed notification events, outbox, deliveries, and chat_reads across 30 days.
  const db = store.db;
  db.exec("BEGIN");
  const insEvent = db.prepare("INSERT INTO notification_events VALUES(?,?,?)");
  const insIngest = db.prepare("INSERT INTO notification_ingestion(event_id) VALUES(?)");
  const insSettle = db.prepare("INSERT INTO run_settlements VALUES(?,?,?)");
  const insJoin = db.prepare("INSERT OR IGNORE INTO participants VALUES(?,?)");
  const insOut = db.prepare(
    "INSERT OR IGNORE INTO outbox(id,event_id,user_id,payload,state,created_at) VALUES(?,?,?,?,'delivered',?)",
  );
  const insSent = db.prepare("INSERT OR IGNORE INTO delivered VALUES(?,?)");
  const kinds = ["completed", "completed", "failed", "approval"];
  for (let i = 0; i < EVENTS; i++) {
    const bot = bots[i % bots.length];
    const at = now - 30 * day + Math.floor((i / EVENTS) * 30 * day) + 60_000;
    const id = `native:${bot}:${i}`;
    const run = `event-run-${i}`;
    const kind = kinds[i % kinds.length];
    insEvent.run(
      id,
      JSON.stringify({
        id,
        botId: bot,
        runId: run,
        kind,
        title: `${bot} replied`,
        body: words(25),
        occurredAt: new Date(at).toISOString(),
      }),
      at,
    );
    const seq = Number(insIngest.run(id).lastInsertRowid);
    if (kind !== "approval") insSettle.run(bot, run, seq);
    insJoin.run(run, people[i % people.length]);
    const person = people[i % people.length];
    insOut.run(
      `o${i}-${person}`,
      id,
      person,
      JSON.stringify({
        title: bot,
        body: "summary",
        url: `/?bot=${bot}`,
        tag: id,
        kind,
        botId: bot,
        queuedAt: at,
      }),
      at,
    );
    insSent.run(`o${i}-${person}`, `apns:device-${person}`);
    if (i < EVENTS - 40) insSent.run(`o${i}-${person}`, `cleared:apns:device-${person}`);
  }
  const insRead = db.prepare("INSERT INTO chat_reads VALUES(?,?,?,?)");
  for (const [i, bot] of bots.entries()) {
    for (const person of people) insRead.run(person, bot, now - i * 60_000, `client-${person}`);
  }
  db.exec("COMMIT");

  // Seed routines with history.
  const routines = [];
  let targetRunId;
  for (let r = 0; r < ROUTINES; r++) {
    const botId = bots[r % bots.length];
    const routine = store.nativeRoutines.create({
      botId,
      name: `Routine ${r}`,
      kind: "cron",
      scheduleExpr: "0 9 * * *",
      prompt: "Summarize",
    });
    routines.push(routine);
    store.transaction(() => {
      for (let i = 0; i < ROUTINE_RUNS; i++) {
        const at = now - (ROUTINE_RUNS - i) * 3_600_000;
        const { run } = store.nativeRoutines.claimManual(routine.id, at);
        store.nativeRoutines.recordCompletion(run.id, at + 1000, "a".repeat(1024), false);
        if (r === 0 && i === Math.floor(ROUTINE_RUNS / 2)) targetRunId = run.id;
      }
    });
  }
  for (let i = 0; i < 8; i++) {
    store.secrets.setSecret(
      { kind: "bot", id: "chat0" },
      `key${i}`,
      `synthetic-value-${i}`,
      "reader",
    );
  }

  if (cli.sql) await once("--sql setup", () => db.exec(cli.sql));

  const seenSql = new Set();
  const origPrepare = db.prepare.bind(db);
  if (PLANS) {
    db.prepare = (sql) => {
      seenSql.add(sql);
      return origPrepare(sql);
    };
  }

  const expectedTopHit = `chat0-${PRIMARY_ROWS - 1}`;
  const expectedEarlierFiles = Math.ceil((PRIMARY_ROWS - 160) / 500);

  await measure(`Search across ${CHATS} assistants`, async () => {
    const page = await get("/api/search?q=needle");
    assert.ok(page.hits.length > 0);
    assert.equal(page.hits[0].messageId, expectedTopHit);
  });
  await measure(`Latest 20 turns of a ${PRIMARY_ROWS}-row chat`, async () => {
    const page = await get("/api/bots/chat0/conversation?turns=20&compactTools=1");
    assert.equal(page.messages.length, 160);
    assert.equal(page.earlierFiles, expectedEarlierFiles);
  });
  await measure("Lean roster", async () => {
    assert.equal((await get("/api/bots?roster=lean")).length, CHATS);
  });
  await measure(`One result among ${ROUTINE_RUNS} routine runs`, async () => {
    const output = await runtime.routineOutput("chat0", routines[0].id, targetRunId);
    assert.equal(output.messages[0].text.length, 1024);
  });
  await measure(`nativeRoutines.listRuns (${ROUTINE_RUNS} runs)`, () => {
    assert.equal(store.nativeRoutines.listRuns(routines[0].id).length, Math.min(ROUTINE_RUNS, 100));
  });
  await measure(`nativeRoutines.listRuns across ${ROUTINES} routines`, () => {
    for (const routine of routines) store.nativeRoutines.listRuns(routine.id);
  });

  const chunks = Array.from({ length: REDACT_CHUNKS }, (_, i) => "message ".repeat(i + 1));
  await measure(`Redact ${REDACT_CHUNKS} growing chunks`, () => {
    const redact = store.secrets.streamRedactor("chat0");
    for (const chunk of chunks) assert.equal(redact(chunk), chunk);
  });

  await measure("events.enqueueKnownEvents, nothing to queue", () => {
    store.events.enqueueKnownEvents();
  });
  await measure("notifications.readOnDevices", () => {
    store.notifications.readOnDevices();
  });

  const replyBody = "w1 w2 w3 ".repeat(66);
  await measure("appendMessages, 600-char reply", (i) => {
    store.transcripts.appendMessages(
      "chat1",
      [
        {
          id: `bench-a-${i}`,
          role: "assistant",
          text: `${replyBody}${i}`,
          createdAt: new Date().toISOString(),
        },
      ],
      "local",
    );
  });
  const bigText = replyBody.repeat(34);
  await measure("appendMessages, 20 KB tool row", (i) => {
    store.transcripts.appendMessages(
      "chat1",
      [
        {
          id: `bench-b-${i}`,
          role: "tool",
          text: `${bigText}${i}`,
          toolCall: {
            id: `c-${i}`,
            name: "shell",
            status: "completed",
            arguments: "{}",
            result: `${bigText}${i}`,
          },
          createdAt: new Date().toISOString(),
        },
      ],
      "local",
    );
  });
  await measure("events.recordEvents, one event", (i) => {
    store.events.recordEvents(
      [
        {
          id: `bench-e-${i}`,
          botId: "chat0",
          kind: "completed",
          title: "chat0 replied",
          body: replyBody,
          runId: `bench-r-${i}`,
          occurredAt: new Date().toISOString(),
        },
      ],
      String(i),
    );
  });

  await once("retention.pruneRetention, first pass", () => store.retention.pruneRetention(now));
  await once("retention.pruneRetention, one hour later", () =>
    store.retention.pruneRetention(now + 3_600_000),
  );
  await once("retention.pruneRetention, nothing due", () =>
    store.retention.pruneRetention(now + 3_600_000),
  );
  await once("retention.pruneRetention, one day later", () =>
    store.retention.pruneRetention(now + day),
  );
  await once(`forgetBot (${OTHER_TURNS * 8} rows)`, () => store.forgetBot("chat1"));

  if (PLANS) {
    db.prepare = origPrepare;
    for (const sql of seenSql) {
      let steps;
      try {
        steps = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all();
      } catch {
        continue;
      }
      const scans = steps
        .map((step) => String(step.detail ?? ""))
        .filter(
          (detail) => /^SCAN (?!json_each|CONSTANT)/.test(detail) || /TEMP B-TREE/.test(detail),
        );
      if (scans.length) {
        console.log(`\nSCAN ${scans.join(" | ")}\n    ${sql.replace(/\s+/g, " ").slice(0, 220)}`);
      }
    }
  }

  await app.close();
  for (let i = 1; i <= 3; i++) {
    await once(`startup: new Store(), pass ${i}`, () => {
      const reopened = new Store(dbPath);
      reopened.close();
    });
  }
  console.log("file MB", (statSync(dbPath).size / 1e6).toFixed(1));
} finally {
  await app.close().catch(() => {});
  rmSync(workDir, { recursive: true, force: true });
}
