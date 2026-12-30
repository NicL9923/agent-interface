import {
  botFixture,
  capabilitiesFixture,
  experienceRequester,
} from "../helpers/runtime-fixtures.js";
import type { HistoryPage } from "../../src/shared/discovery.js";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { afterEach, expect, it, vi } from "vitest";
import { installAuth } from "../../src/server/auth.js";
import { Store } from "../../src/server/store.js";
import { loadConfig } from "../../src/server/config.js";
import { installDiscoveryRoutes } from "../../src/server/discovery.js";
import { installRoutineRoutes } from "../../src/server/routine-routes.js";
import { Roster } from "../../src/server/bot-access.js";
import { excerpt } from "../../src/shared/event-copy.js";
import { fakeRuntime, signIn } from "../helpers/server.js";
import { errorHandler } from "../../src/server/http-error.js";
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});
async function setup({ admin = false } = {}) {
  const app = Fastify();
  apps.push(app);
  const store = new Store(":memory:");
  await app.register(cookie);
  const origin = "https://discovery.example.test";
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture",
    HOUSEHOLD_EMAILS: "one@example.test,two@example.test",
  });
  await installAuth(app, store, config);
  app.setErrorHandler(errorHandler({ production: true }));
  const history = vi.fn(
    (input: { profile: string; sessionId: string; offset: number }): HistoryPage => ({
      botId: input.profile,
      sessionId: input.sessionId,
      messages: [{ id: "reply", role: "assistant", text: "Plan" }],
      offset: input.offset,
      hasMore: false,
    }),
  );
  const experience = experienceRequester({
    search: (input) => [
      {
        botId: input.profile,
        botName: "Shared",
        sessionId: "history",
        title: "Dinners",
        snippet: "## **Dinner** plan\\n- tacos",
      },
    ],
    history,
    usage: (input) => ({
      botId: input.profile,
      days: input.days,
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      actualCost: null,
      estimatedCost: null,
      partial: false,
      notice: "Recorded usage",
    }),
  });
  const setRoutineEnabled = vi.fn(async () => {});
  const stopRoutineRun = vi.fn(async () => true);
  const saveRoutine = vi.fn();
  const routineResults = vi.fn(async () => [
    { id: "output", title: "Dinners", preview: "Plan dinners", previewOnly: false },
  ]);
  const runtime = fakeRuntime({
    listBots: async () => [
      botFixture(),
      botFixture({ id: "private", name: "Private", shared: false, ownerId: "two" }),
    ],
    experienceRequest: experience,
    routines: async () => [
      {
        id: "routine",
        botId: "shared",
        name: "Dinners",
        schedule: "0 7 * * *",
        prompt: "Report",
        enabled: true,
      },
    ],
    routineResults,
    capabilities: async () => capabilitiesFixture({ uploads: { supported: true } }),
    setRoutineEnabled,
    stopRoutineRun,
    saveRoutine,
  });
  const experienceRequest = vi.spyOn(runtime, "experienceRequest");
  await installDiscoveryRoutes(app, runtime, store, undefined, {
    canManageHousehold: () => admin,
  });
  installRoutineRoutes(app, {
    config,
    runtime,
    store,
    roster: new Roster(runtime),
    requireCapability: async () => {},
    canManageHousehold: () => admin,
  });
  const headers = signIn(store, origin, "one", { email: "one@example.test", csrf: "csrf" });
  app.addHook("onClose", async () => store.close());
  return {
    app,
    store,
    headers,
    experienceRequest,
    runtime,
    history,
    setRoutineEnabled,
    stopRoutineRun,
    saveRoutine,
    routineResults,
  };
}
it("searches only visible profiles and includes routine results without copying their output", async () => {
  const s = await setup();
  expect((await s.app.inject("/api/search?q=dinners")).statusCode).toBe(401);
  const response = await s.app.inject({ url: "/api/search?q=dinners", headers: s.headers });
  expect(response.statusCode).toBe(200);
  expect(response.json().hits).toHaveLength(2);
  // Snippets arrive as plain words, for web and iOS alike.
  expect(response.json().hits[0].snippet).toBe("Dinner plan tacos");
  expect(s.experienceRequest).toHaveBeenCalledWith({
    operation: "search",
    profile: "shared",
    query: "dinners",
    readable: expect.any(Function),
  });
  expect(s.experienceRequest).not.toHaveBeenCalledWith(
    expect.objectContaining({ profile: "private" }),
  );
  expect(
    (await s.app.inject({ url: "/api/bots/private/history/history", headers: s.headers }))
      .statusCode,
  ).toBe(404);
});
it("reads routine results while the native search is still running, and lists native hits first", async () => {
  const s = await setup();
  let finishSearch!: () => void;
  const searching = new Promise<void>((resolve) => {
    finishSearch = resolve;
  });
  s.experienceRequest.mockImplementation(async (input: { profile: string }) => {
    await searching;
    return [
      {
        botId: input.profile,
        botName: "Shared",
        sessionId: "history",
        title: "Dinners",
        snippet: "Dinner plan",
      },
    ];
  });
  const response = s.app.inject({ url: "/api/search?q=dinners", headers: s.headers });
  await vi.waitFor(() => expect(s.routineResults).toHaveBeenCalledWith("shared", "routine"));
  finishSearch();
  expect((await response).json().hits.map((hit: { sessionId: string }) => hit.sessionId)).toEqual([
    "history",
    "routine:routine:output",
  ]);
});
it("validates original reply identity and scoped saved references", async () => {
  const s = await setup();
  const body = {
    kind: "session",
    botId: "shared",
    sessionId: "history",
    messageId: "reply",
    offset: 100,
    title: "Dinner plan",
  };
  const response = await s.app.inject({
    url: "/api/saved",
    method: "POST",
    headers: s.headers,
    payload: body,
  });
  expect(response.statusCode).toBe(200);
  expect(s.experienceRequest).toHaveBeenLastCalledWith({
    operation: "history",
    profile: "shared",
    sessionId: "history",
    offset: 100,
  });
  expect(
    (
      await s.app.inject({
        url: "/api/saved",
        method: "POST",
        headers: s.headers,
        payload: { ...body, messageId: "missing" },
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await s.app.inject({
        url: "/api/saved",
        method: "POST",
        headers: { cookie: s.headers.cookie, origin: s.headers.origin },
        payload: body,
      })
    ).statusCode,
  ).toBe(403);
});
it("refuses to save a progress line, whose ID only this app made up, and names why", async () => {
  const s = await setup();
  s.history.mockImplementation((input) => ({
    botId: input.profile,
    sessionId: input.sessionId,
    offset: input.offset,
    hasMore: false,
    messages: [
      { id: "2-progress-0", role: "assistant", text: "I'll check.", interim: true },
      { id: "2", role: "assistant", text: "Sunny." },
    ],
  }));
  const body = {
    kind: "session",
    botId: "shared",
    sessionId: "history",
    offset: 0,
    title: "Weather",
  };
  const refused = await s.app.inject({
    url: "/api/saved",
    method: "POST",
    headers: s.headers,
    payload: { ...body, messageId: "2-progress-0" },
  });
  expect(refused.statusCode).toBe(400);
  expect(refused.json().error).toContain("progress line cannot be saved");
  expect(
    (
      await s.app.inject({
        url: "/api/saved",
        method: "POST",
        headers: s.headers,
        payload: { ...body, messageId: "2" },
      })
    ).statusCode,
  ).toBe(200);
});
it("pauses without resaving a stale prompt, schedule or recipients", async () => {
  const s = await setup();
  const response = await s.app.inject({
    url: "/api/routines/routine/state",
    method: "PATCH",
    headers: s.headers,
    payload: { enabled: false },
  });
  expect(response.statusCode).toBe(200);
  expect(s.setRoutineEnabled).toHaveBeenCalledWith("shared", "routine", false);
  expect(s.saveRoutine).not.toHaveBeenCalled();
});
it("stops a running routine for someone who can see it, and leaves its schedule alone", async () => {
  const s = await setup();
  const stop = (id: string, headers: Record<string, string> = s.headers) =>
    s.app.inject({ url: `/api/routines/${id}/stop`, method: "POST", headers });
  const response = await stop("routine");
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ stopped: true });
  expect(s.stopRoutineRun).toHaveBeenCalledWith("shared", "routine");
  expect(s.setRoutineEnabled).not.toHaveBeenCalled();
  expect(s.saveRoutine).not.toHaveBeenCalled();
  expect((await stop("missing")).statusCode).toBe(404);
  expect(
    (await stop("routine", { cookie: s.headers.cookie, origin: s.headers.origin })).statusCode,
  ).toBe(403);
  // A trial run is exactly a run someone may want to stop, so its edit lock does not apply.
  s.store.routines.rememberRoutineTrial("trial-request", "one", "routine", "shared");
  s.experienceRequest.mockImplementation((async () => ({
    requestId: "trial-request",
    routineId: "routine",
    botId: "shared",
    status: "accepted",
  })) as never);
  expect(
    (
      await s.app.inject({
        url: "/api/routines/routine/state",
        method: "PATCH",
        headers: s.headers,
        payload: { enabled: false },
      })
    ).statusCode,
  ).toBe(409);
  expect((await stop("routine")).statusCode).toBe(200);
});

it("locates a live reply before saving and re-resolves an old saved pointer on opening", async () => {
  const s = await setup();
  s.history.mockImplementation((input) => ({
    botId: input.profile,
    sessionId: input.sessionId,
    messages: [{ id: "stable-uid", role: "assistant", text: "Late answer" }],
    offset: 200,
    hasMore: false,
    targetMessageId: "stable-uid",
  }));
  const reply = await s.app.inject({
    url: "/api/saved",
    method: "POST",
    headers: s.headers,
    payload: {
      kind: "session",
      botId: "shared",
      sessionId: "history",
      messageId: "old-row",
      title: "Saved answer",
    },
  });
  expect(reply.statusCode).toBe(200);
  expect(reply.json()).toMatchObject({ messageId: "stable-uid", offset: 200 });
  expect(s.experienceRequest).toHaveBeenLastCalledWith({
    operation: "history",
    profile: "shared",
    sessionId: "history",
    messageId: "old-row",
    offset: 0,
  });
  const opened = await s.app.inject({
    url: "/api/bots/shared/history/history?offset=0&messageId=stable-uid",
    headers: s.headers,
  });
  expect(opened.statusCode).toBe(200);
  expect(opened.json()).toMatchObject({ offset: 200, targetMessageId: "stable-uid" });
  const count = s.experienceRequest.mock.calls.length;
  expect(
    (
      await s.app.inject({
        url: "/api/bots/private/history/history?messageId=stable-uid",
        headers: s.headers,
      })
    ).statusCode,
  ).toBe(404);
  expect(s.experienceRequest.mock.calls.length).toBe(count);
});
it("redacts a hidden assistant named only where flattening would drop it, such as a link address", async () => {
  const s = await setup();
  s.store.presentations.savePresentation("private", { shared: false, ownerId: "two" });
  const original = s.experienceRequest.getMockImplementation()!;
  s.experienceRequest.mockImplementation(async (input: { operation: string; profile: string }) =>
    input.operation === "search"
      ? [
          {
            botId: input.profile,
            botName: "Shared",
            sessionId: "history",
            title: "Ledger",
            snippet: "[Ledger](https://private.example.test) balance: 42",
          },
        ]
      : original(input as never),
  );
  const hits = (
    await s.app.inject({ url: "/api/search?q=42&botId=shared", headers: s.headers })
  ).json().hits;
  expect(hits.find((hit: { title: string }) => hit.title === "Ledger").snippet).toBe(
    "Message from another member's assistant: This message is private.",
  );
});
it("narrows a search to one visible assistant and refuses a hidden or unknown one", async () => {
  const s = await setup();
  const response = await s.app.inject({
    url: "/api/search?q=dinners&botId=shared",
    headers: s.headers,
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().hits.map((hit: { botId: string }) => hit.botId)).toEqual([
    "shared",
    "shared",
  ]);
  expect(s.experienceRequest).toHaveBeenCalledTimes(1);
  expect(s.experienceRequest).toHaveBeenCalledWith({
    operation: "search",
    profile: "shared",
    query: "dinners",
    readable: expect.any(Function),
  });
  for (const botId of ["private", "missing"]) {
    const refused = await s.app.inject({
      url: `/api/search?q=dinners&botId=${botId}`,
      headers: s.headers,
    });
    expect([refused.statusCode, refused.json().code]).toEqual([404, "assistant_not_found"]);
  }
  expect(s.experienceRequest).toHaveBeenCalledTimes(1);
});

it("isolates failing assistants when a scoped search fails and keeps routine matches", async () => {
  const s = await setup();
  const bots = await s.runtime.listBots();
  s.runtime.listBots = async () => [...bots, botFixture({ id: "second", name: "Second" })];
  const search = vi.fn(async () => {
    throw Error("batch unavailable");
  });
  s.runtime.searchTranscripts = search;
  s.experienceRequest.mockImplementation(
    experienceRequester({
      search: ({ profile }) => {
        if (profile !== "shared") throw Error("offline");
        return [
          {
            botId: profile,
            botName: "Shared",
            sessionId: profile,
            title: "Dinners",
            snippet: "menu",
          },
        ];
      },
    }),
  );
  const response = await s.app.inject({ url: "/api/search?q=dinners", headers: s.headers });
  expect(search).toHaveBeenCalledExactlyOnceWith(
    ["shared", "second"],
    "dinners",
    undefined,
    expect.any(Function),
  );
  expect(response.json()).toMatchObject({
    unavailableBots: ["second"],
    hits: [{ sessionId: "shared" }, { sessionId: "routine:routine:output" }],
  });
});

it("orders replies and routine outputs together across assistants and reports a scheduler outage", async () => {
  const s = await setup();
  s.runtime.listBots = async () => [botFixture(), botFixture({ id: "second", name: "Second" })];
  s.experienceRequest.mockImplementation(
    experienceRequester({
      search: (input) => [
        {
          botId: input.profile,
          botName: "Bot",
          sessionId: input.profile,
          title: "Dinners",
          snippet: "menu",
          updatedAt:
            input.profile === "second" ? "2026-10-01T09:00:00-05:00" : "2026-10-01T12:00:00Z",
        },
      ],
    }),
  );
  s.runtime.routineResults = async () => [
    { id: "brief", title: "Dinners", previewOnly: false, finishedAt: "2026-10-01T13:00:00Z" },
  ];
  const read = async () =>
    (await s.app.inject({ url: "/api/search?q=dinners", headers: s.headers })).json();
  expect((await read()).hits.map((hit: { sessionId: string }) => hit.sessionId)).toEqual([
    "second",
    "routine:routine:brief",
    "shared",
  ]);
  s.runtime.routines = async () => {
    throw Error("offline");
  };
  expect(await read()).toMatchObject({
    routinesUnavailable: true,
    hits: [{ botId: "second" }, { botId: "shared" }],
  });
});

it("lets only a household admin set the monthly background limit", async () => {
  const limit = (s: Awaited<ReturnType<typeof setup>>, monthlyTokens: unknown) =>
    s.app.inject({
      method: "PUT",
      url: "/api/usage/background-limit",
      headers: s.headers,
      payload: { monthlyTokens },
    });
  const member = await setup();
  expect((await limit(member, 1_000)).statusCode).toBe(403);
  expect(member.store.usage.backgroundLimit()).toBeNull();

  const admin = await setup({ admin: true });
  for (const invalid of [0, -5, 1.5, "1000"])
    expect((await limit(admin, invalid)).statusCode).toBe(400);
  expect((await limit(admin, 1_000)).statusCode).toBe(200);
  admin.store.usage.recordTurnUsage({
    botId: "shared",
    source: "learning",
    inputTokens: 1_200,
    outputTokens: 0,
  });
  const overview = await admin.app.inject({ url: "/api/automations", headers: admin.headers });
  expect(overview.json().backgroundLimit).toEqual({
    monthlyTokens: 1_000,
    usedTokens: 1_200,
    paused: expect.stringContaining("monthly limit"),
    canChange: true,
  });
  expect((await limit(admin, null)).statusCode).toBe(200);
  expect(admin.store.usage.backgroundLimit()).toBeNull();
});

it("searches full routine output with bounded statements and preserves names, saved runs, and non-ASCII matches", async () => {
  const s = await setup();
  const bots = Array.from({ length: 6 }, (_, i) =>
    botFixture({ id: `bot-${i}`, name: `Bot ${i}` }),
  );
  const hiddenBot = botFixture({ id: "hidden-bot", name: "Hidden", shared: false, ownerId: "two" });
  s.store.presentations.savePresentation("hidden-bot", { shared: false, ownerId: "two" });
  s.runtime.listBots = async () => [...bots, hiddenBot];
  s.runtime.searchTranscripts = async () => [];

  const createdRoutines: { id: string; botId: string; name: string }[] = [];
  const base = Date.UTC(2026, 11, 1, 9, 0, 0);
  s.store.transaction(() => {
    for (let i = 0; i < 18; i++) {
      const botId = bots[i % bots.length]!.id;
      const name = i === 0 ? "Morning Café" : i === 1 ? "Naïve Check" : `Routine ${i}`;
      const routine = s.store.nativeRoutines.create(
        { botId, name, kind: "cron", scheduleExpr: "0 9 * * *", prompt: "Check" },
        base,
      );
      createdRoutines.push({ id: routine.id, botId, name });
      const insert = s.store.db.prepare(
        `INSERT INTO native_routine_runs(id,routine_id,bot_id,trigger,status,started_at,finished_at,output_text,delivered)
         VALUES(?,?,?,'scheduled','completed',?,?,?,1)`,
      );
      for (let r = 0; r < 110; r++) {
        const at = base + r * 60_000 + i * 100;
        let text = `Regular report ${i}-${r}`;
        if (i === 2 && r === 109) text = "Fresh Über summary with details";
        if (i === 3 && r === 109) text = `${"filler ".repeat(40)}tailonlymarker`;
        if (i === 4 && r === 2) text = "Archived savedrunmarker preview";
        insert.run(`r-${i}-${r}`, routine.id, botId, at, at + 500, text);
      }
      if (i === 4) {
        s.store.personalState.saveItem("one", {
          kind: "routine",
          botId,
          routineId: routine.id,
          resultId: "r-4-2",
          title: "Saved run",
        });
      }
    }
    const hiddenRoutine = s.store.nativeRoutines.create(
      {
        botId: "hidden-bot",
        name: "Secret Café",
        kind: "cron",
        scheduleExpr: "0 9 * * *",
        prompt: "p",
      },
      base,
    );
    s.store.db
      .prepare(
        `INSERT INTO native_routine_runs(id,routine_id,bot_id,trigger,status,started_at,finished_at,output_text,delivered)
         VALUES('hidden-run',?,'hidden-bot','scheduled','completed',?,?,'Secret Café output',1)`,
      )
      .run(hiddenRoutine.id, base + 999_999, base + 999_999);
  });

  // Wire the fallback routineResults to the same store so we can compare both paths directly.
  s.runtime.routines = async () =>
    createdRoutines.map((rt) => ({
      id: rt.id,
      botId: rt.botId,
      name: rt.name,
      schedule: "0 9 * * *",
      prompt: "Check",
      enabled: true,
    }));
  s.runtime.routineResults = async (_botId, routineId) => {
    const rt = s.store.nativeRoutines.get(routineId)!;
    return s.store.nativeRoutines.listRuns(routineId).map((run) => ({
      id: run.id,
      title: rt.name,
      startedAt: new Date(run.startedAt).toISOString(),
      ...(run.finishedAt ? { finishedAt: new Date(run.finishedAt).toISOString() } : {}),
      ...(run.outputHead ? { preview: excerpt(run.outputHead) } : {}),
      previewOnly: false,
    }));
  };

  const search = async (q: string) =>
    (
      await s.app.inject({ url: `/api/search?q=${encodeURIComponent(q)}`, headers: s.headers })
    ).json();

  const queries = ["zzz", "café", "NAÏVE", "über", "savedrunmarker", "Routine 5"];
  const fallbackResults = new Map<string, unknown>();
  for (const q of queries) fallbackResults.set(q, (await search(q)).hits);

  // Enable the single-query batch path and verify statement count and exact hit parity.
  s.runtime.searchRoutineRuns = async (botIds, query, options) =>
    s.store.search.routineRuns(botIds, query, options).map(({ preview, finishedAt, ...rest }) => ({
      ...rest,
      ...(preview !== undefined ? { preview } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
    }));

  let statements = 0;
  const origPrepare = s.store.db.prepare.bind(s.store.db);
  s.store.db.prepare = (sql: string) => {
    statements++;
    return origPrepare(sql);
  };
  try {
    const miss = await search("zzz");
    expect(miss.hits).toEqual([]);
    expect(statements).toBeLessThan(100);
  } finally {
    s.store.db.prepare = origPrepare;
  }

  for (const q of queries) {
    const batched = (await search(q)).hits;
    expect(batched, `query "${q}"`).toEqual(fallbackResults.get(q));
  }
  expect((await search("café")).hits.length).toBeGreaterThan(0);
  expect((await search("café")).hits.some((h: { botId: string }) => h.botId === "hidden-bot")).toBe(
    false,
  );
  expect((await search("NAÏVE")).hits.length).toBeGreaterThan(0);
  expect((await search("über")).hits.length).toBe(1);
  expect((await search("tailonlymarker")).hits).toMatchObject([
    { resultId: "r-3-109", snippet: expect.stringContaining("tailonlymarker") },
  ]);
  expect(
    (await search("savedrunmarker")).hits.map((h: { resultId: string }) => h.resultId),
  ).toEqual(["r-4-2"]);

  // If the batch path fails, search falls back to per-routine reads and preserves outage reporting.
  s.runtime.searchRoutineRuns = async () => {
    throw Error("batch unavailable");
  };
  s.runtime.routineResults = async (botId) => {
    if (botId === "bot-1") throw Error("bot-1 offline");
    return [];
  };
  const degraded = await search("zzz");
  expect(degraded).toMatchObject({
    routinesUnavailable: true,
    unavailableBots: ["bot-1"],
  });
});

it("paginates across gaps and the legacy history ceiling and saves the last reply by ID", async () => {
  const s = await setup();
  s.store.db.exec(
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<100101) INSERT INTO transcript_messages(bot_id,seq,message_id,role,text,updated_at,source_runtime) SELECT 'shared',2*x,'m'||x,'assistant','hello',1,'local' FROM c",
  );
  s.history.mockImplementation((input) => {
    const { targetMessageId, ...rest } = s.store.transcripts.historyPage(
      "shared",
      input.offset,
      100,
      (input as { messageId?: string }).messageId,
      (input as { afterSeq?: number }).afterSeq,
    );
    return {
      botId: "shared",
      sessionId: "history",
      ...rest,
      ...(targetMessageId !== undefined ? { targetMessageId } : {}),
    };
  });
  const get = (query: string) =>
    s.app.inject({ url: "/api/bots/shared/history/history?" + query, headers: s.headers });
  const first = (await get("offset=100000")).json();
  expect(first).toMatchObject({ hasMore: true, nextAfterSeq: 200200 });
  for (const offset of [99999, 100000, 100001, 100100])
    expect((await get("offset=" + offset)).statusCode).toBe(200);
  const last = (await get("afterSeq=" + first.nextAfterSeq)).json();
  expect(last).toMatchObject({ offset: 100100, hasMore: false, messages: [{ id: "m100101" }] });
  const saved = await s.app.inject({
    url: "/api/saved",
    method: "POST",
    headers: s.headers,
    payload: {
      kind: "session",
      botId: "shared",
      sessionId: "history",
      messageId: "m100101",
      title: "Last",
    },
  });
  expect(saved.json()).toMatchObject({ offset: 100100, messageId: "m100101" });
  expect((await get("afterSeq=")).statusCode).toBe(400);
  expect((await get("afterSeq=-1")).statusCode).toBe(400);
  expect((await get("afterSeq=2&messageId=m1")).statusCode).toBe(400);
});

it("returns only this reader's visible bookmark IDs for one conversation", async () => {
  const s = await setup();
  const item = {
    kind: "session" as const,
    botId: "shared",
    sessionId: "s",
    messageId: "reply",
    title: "Title",
  };
  const { id } = s.store.personalState.saveItem("one", item);
  signIn(s.store, "https://discovery.example.test", "two", {
    email: "two@example.test",
    csrf: "csrf2",
  });
  s.store.personalState.saveItem("two", item);
  s.store.personalState.saveItem("one", { ...item, sessionId: "another" });
  const { messageId: _omit, ...withoutMessage } = item;
  s.store.personalState.saveItem("one", withoutMessage);
  const read = (bot: string, session: string) =>
    s.app.inject({ url: `/api/bots/${bot}/history/${session}/saved`, headers: s.headers });
  expect((await read("shared", "s")).json()).toEqual([{ id, messageId: "reply" }]);
  expect((await read("shared", "empty")).json()).toEqual([]);
  expect((await read("private", "s")).statusCode).toBe(404);
});

it("finds managed chat bookmarks across provider session changes and excludes malformed or unrelated rows", async () => {
  const s = await setup();
  s.store.managedBots.upsertCredential({
    id: "cred-1",
    label: "Key",
    kind: "api_key",
    vendor: "openai",
    envVar: "KEY",
    allowedHarnesses: ["codex"],
  });
  s.store.managedBots.upsertManagedBot({
    id: "shared",
    name: "Sage",
    description: "",
    instructions: "",
    harness: "codex",
    model: "m",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: "",
    ownerOsUser: "",
    shared: true,
    credentialId: "cred-1",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    createdAt: 1,
    updatedAt: 1,
  });
  const entry = s.store.personalState.saveItem("one", {
    kind: "session",
    botId: "shared",
    sessionId: "old-session",
    messageId: "actual",
    title: "Plan",
  });
  const seed = s.store.db.prepare("INSERT INTO saved_items VALUES(?,?,?,?)");
  seed.run("bad", "one", "bad", "{");
  seed.run("output", "one", "output", JSON.stringify({ ...entry, kind: "routine" }));
  seed.run("number", "one", "number", JSON.stringify({ ...entry, messageId: 1 }));
  const result = await s.app.inject({
    url: "/api/bots/shared/history/new-session/saved",
    headers: s.headers,
  });
  expect(result.json()).toEqual([{ id: entry.id, messageId: "actual" }]);
});

it("redacts hidden group chat room references in routine error search hits", async () => {
  const s = await setup();
  let groupCatalogUnavailable = false;
  s.runtime.listBots = async () => [
    botFixture({ id: "shared", name: "Shared" }),
    botFixture({ id: "helper", name: "Helper" }),
    botFixture({ id: "private", name: "Private", shared: false, ownerId: "two" }),
  ];
  s.runtime.groupRequest = async () => {
    if (groupCatalogUnavailable) throw new Error("groups offline");
    return {
      supported: true,
      routineDelivery: true,
      rooms: [
        {
          room_id: "open-room",
          name: "Open room",
          members: [
            { member_id: "shared", profile: "shared", handle: "shared", display_name: "Shared" },
            { member_id: "helper", profile: "helper", handle: "helper", display_name: "Helper" },
          ],
        },
        {
          room_id: "hidden-room",
          name: "Hidden room",
          members: [
            { member_id: "shared", profile: "shared", handle: "shared", display_name: "Shared" },
            {
              member_id: "private",
              profile: "private",
              handle: "private",
              display_name: "Private",
            },
          ],
        },
      ],
    } as never;
  };
  s.runtime.searchRoutineRuns = async (botIds, query, options) =>
    s.store.search.routineRuns(botIds, query, options).map(({ preview, finishedAt, ...rest }) => ({
      ...rest,
      ...(preview !== undefined ? { preview } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
    }));

  const base = Date.parse("2026-12-29T12:00:00Z");
  const rt = s.store.nativeRoutines.create(
    {
      botId: "shared",
      name: "Morning check",
      kind: "cron",
      scheduleExpr: "0 9 * * *",
      prompt: "p",
    },
    base,
  );
  const insert = s.store.db.prepare(
    `INSERT INTO native_routine_runs(id,routine_id,bot_id,trigger,status,started_at,finished_at,output_text,error,delivered)
     VALUES(?,?,?,'scheduled','failed',?,?,NULL,?,0)`,
  );
  insert.run(
    "hidden-long",
    rt.id,
    "shared",
    base + 1000,
    base + 2000,
    `room:hidden-room: ${"x".repeat(200)} timeout`,
  );
  insert.run("open-err", rt.id, "shared", base + 3000, base + 4000, "room:open-room: timeout");

  const search = async (q: string) =>
    (
      await s.app.inject({ url: `/api/search?q=${encodeURIComponent(q)}`, headers: s.headers })
    ).json<{ hits: { resultId?: string; snippet: string }[] }>();

  // Searching the hidden room token never returns its run.
  expect((await search("hidden-room")).hits.filter((h) => h.resultId)).toEqual([]);

  // Searching a term past the preview clip still hides the hidden-room run and keeps the open-room run.
  expect((await search("timeout")).hits.filter((h) => h.resultId)).toEqual([
    expect.objectContaining({ resultId: "open-err", snippet: "room:open-room: timeout" }),
  ]);

  // Searching by routine name redacts the hidden room error to the shared message.
  expect((await search("Morning check")).hits.filter((h) => h.resultId)).toEqual([
    expect.objectContaining({ resultId: "open-err", snippet: "room:open-room: timeout" }),
    expect.objectContaining({
      resultId: "hidden-long",
      snippet: "Couldn't post in a group chat you can't open.",
    }),
  ]);

  // If the room catalog fails, room errors fail closed and redact even open-room errors.
  groupCatalogUnavailable = true;
  expect((await search("Morning check")).hits.filter((h) => h.resultId)).toEqual([
    expect.objectContaining({
      resultId: "open-err",
      snippet: "Couldn't post in a group chat you can't open.",
    }),
    expect.objectContaining({
      resultId: "hidden-long",
      snippet: "Couldn't post in a group chat you can't open.",
    }),
  ]);
});
