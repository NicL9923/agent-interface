import {
  botFixture,
  experienceRequester,
  memoryFixture,
  routineFixture,
  runReceiptFixture,
} from "../helpers/runtime-fixtures.js";
import type { Conversation } from "../../src/shared/types.js";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installAuth } from "../../src/server/auth.js";
import { Store } from "../../src/server/store.js";
import { loadConfig } from "../../src/server/config.js";
import { installExperienceRoutes } from "../../src/server/experience.js";
import { installTodayRoutes, TODAY_LATE_MS, TODAY_WAIT_MS } from "../../src/server/today.js";
import { assertRoutineEditable, installRoutineRoutes } from "../../src/server/routine-routes.js";
import { Roster } from "../../src/server/bot-access.js";
import { installEtags } from "../../src/server/etag.js";
import { fakeRuntime, signIn } from "../helpers/server.js";
import { errorHandler } from "../../src/server/http-error.js";
const origin = "https://experience.example.invalid";
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});
async function setup(etags = false) {
  const app = Fastify({ logger: false });
  apps.push(app);
  if (etags) installEtags(app);
  const store = new Store(":memory:");
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture",
    HOUSEHOLD_EMAILS: "first@example.invalid,second@example.invalid",
  });
  await app.register(cookie);
  await installAuth(app, store, config);
  app.setErrorHandler(errorHandler({ production: true }));
  const conversation = vi.fn(async (id: string): Promise<Conversation> => {
    if (id === "offline") throw new Error("private transport failure");
    return {
      botId: id,
      messages: [
        {
          id: "reply",
          role: "assistant",
          text: '```agent-ui\n{"version":1,"cards":[{"id":"list","type":"checklist","title":"Groceries","items":[{"id":"milk","text":"Milk"}]}]}\n```',
          createdAt: new Date().toISOString(),
          files: [{ id: "file", name: "plan.pdf", mime: "application/pdf" }],
        },
      ],
      activity: { state: "blocked" },
      attention: [
        { id: "clarify", kind: "clarify", title: "Which day?", detail: "Confirm Saturday" },
      ],
      files: [],
    };
  });
  const receipt = vi.fn((input: { profile: string; routineId: string; requestId: string }) =>
    runReceiptFixture({
      botId: input.profile,
      routineId: input.routineId,
      requestId: input.requestId,
    }),
  );
  const experience = experienceRequester({
    memory: (input) => memoryFixture({ botId: input.profile, profile: input.profile }),
    save_memory: (input) => memoryFixture({ botId: input.profile, profile: input.profile }),
    delete_memory: (input) => memoryFixture({ botId: input.profile, profile: input.profile }),
    preview: (input) => ({
      botId: input.profile,
      schedule: input.schedule,
      timezone: "UTC",
      nextRuns: ["2026-10-24T07:00:00Z"],
      kind: "cron",
    }),
    run: receipt,
    run_receipt: receipt,
  });
  const routines = vi.fn(async () => [routineFixture({ botId: "ranch" })]);
  const runtime = fakeRuntime({
    conversation,
    experienceRequest: experience,
    routines,
    listBots: vi.fn(async () => [
      botFixture({ id: "ranch", name: "Ranch" }),
      botFixture({ id: "offline", name: "Offline" }),
    ]),
  });
  const experienceRequest = vi.spyOn(runtime, "experienceRequest");
  await installExperienceRoutes(app, runtime, store);
  installTodayRoutes(app, runtime, store);
  installRoutineRoutes(app, {
    config,
    runtime,
    store,
    roster: new Roster(runtime),
    requireCapability: async () => {},
    canManageHousehold: () => false,
  });
  app.addHook("onClose", async () => store.close());
  return {
    app,
    store,
    runtime,
    experienceRequest,
    receipt,
    conversation,
    routines,
    first: signIn(store, origin, "first"),
    second: signIn(store, origin, "second"),
  };
}
it("authenticates profile memory reads, protects edits and validates native profile identity", async () => {
  const s = await setup();
  expect((await s.app.inject("/api/bots/ranch/memory")).statusCode).toBe(401);
  expect((await s.app.inject({ url: "/api/bots/ranch/memory", headers: s.first })).json()).toEqual(
    memoryFixture(),
  );
  const payload = { revision: "a".repeat(64), entries: [{ text: "Quick dinners" }] };
  expect(
    (
      await s.app.inject({
        method: "PUT",
        url: "/api/bots/ranch/memory/memory",
        headers: { origin, cookie: s.first.cookie },
        payload,
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await s.app.inject({
        method: "PUT",
        url: "/api/bots/missing/memory/memory",
        headers: s.first,
        payload,
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await s.app.inject({
        method: "PUT",
        url: "/api/bots/ranch/memory/memory",
        headers: s.first,
        payload: { ...payload, arbitraryPath: "/private/.env" },
      })
    ).statusCode,
  ).toBe(400);
  const response = await s.app.inject({
    method: "PUT",
    url: "/api/bots/ranch/memory/memory",
    headers: s.first,
    payload,
  });
  expect(response.statusCode).toBe(200);
  expect(s.experienceRequest).toHaveBeenLastCalledWith({
    operation: "save_memory",
    profile: "ranch",
    target: "memory",
    ...payload,
  });
  delete s.runtime.experienceRequest;
  expect((await s.app.inject({ url: "/api/bots/ranch/memory", headers: s.first })).statusCode).toBe(
    409,
  );
});
it("builds Today from canonical activity and attention without hiding unavailable assistants", async () => {
  const s = await setup();
  const since = new Date(Date.now() - 3600000).toISOString();
  s.store.events.recordEvents(
    [
      {
        id: "event",
        botId: "ranch",
        kind: "completed",
        title: "Finished",
        body: "## Fence\n\n| Post | State |\n|---|---|\n| North | Set |",
        occurredAt: new Date().toISOString(),
      },
      {
        id: "gone",
        botId: "deleted",
        kind: "completed",
        title: "Deleted profile",
        occurredAt: new Date().toISOString(),
      },
    ],
    "1",
  );
  const response = await s.app.inject({
    url: `/api/today?since=${encodeURIComponent(since)}`,
    headers: s.first,
  });
  expect(response.statusCode).toBe(200);
  const today = response.json();
  expect(today.since).toBe(since);
  expect(today.events.map((x: { id: string }) => x.id)).toEqual(["event"]);
  // Web and iOS show a result as one plain line.
  expect(today.events[0].body).toBe("Fence Post · State · North · Set");
  expect(today.items[0].attention[0].id).toBe("clarify");
  expect(today.items[0].files[0].name).toBe("plan.pdf");
  expect(today.unavailableBots).toEqual(["offline"]);
  expect(today.items[1].activity.state).toBe("disconnected");
  expect(JSON.stringify(today)).not.toContain("private transport");
  await s.app.inject({
    method: "PUT",
    url: "/api/today/seen",
    headers: s.first,
    payload: { seenAt: since, frontier: today.frontier },
  });
  expect((await s.app.inject({ url: "/api/today", headers: s.first })).json().since).toBe(since);
  expect((await s.app.inject({ url: "/api/today", headers: s.second })).json().since).not.toBe(
    since,
  );
  expect(
    (
      await s.app.inject({
        method: "PUT",
        url: "/api/today/seen",
        headers: s.first,
        payload: {
          seenAt: new Date(Date.now() + 86400000).toISOString(),
          frontier: today.frontier,
        },
      })
    ).statusCode,
  ).toBe(400);
});
it("builds a recap from a recent window and its earlier file context, reading everything only when the window has no reply", async () => {
  const s = await setup();
  const at = new Date().toISOString();
  const file = { id: "early", name: "early.pdf", mime: "application/pdf" };
  let windowed: Conversation = {
    botId: "ranch",
    messages: [{ id: "reply", role: "assistant", text: "Fence is up.", createdAt: at }],
    activity: { state: "idle" },
    files: [],
    window: {
      earlier: 40,
      context: [
        { id: "old", role: "assistant", text: "Here it is.", createdAt: at, files: [file] },
      ],
    },
  };
  const { window: _omit, ...withoutWindow } = windowed;
  const full: Conversation = {
    ...withoutWindow,
    messages: [
      { id: "first", role: "assistant", text: "Hello.", createdAt: at },
      { id: "later", role: "user", text: "Thanks", createdAt: at },
    ],
  };
  s.conversation.mockImplementation(
    async (id: string, options?: { history?: false; window?: { turns?: number } }) =>
      id === "offline" ? Promise.reject(new Error("offline")) : options?.window ? windowed : full,
  );
  const ranch = async (headers: typeof s.first) =>
    (await s.app.inject({ url: "/api/today", headers }))
      .json()
      .items.find((item: { botId: string }) => item.botId === "ranch");
  const asked = () =>
    s.conversation.mock.calls
      .filter(([id]) => id === "ranch")
      .map((call) => (call as unknown[])[1]);
  expect(await ranch(s.first)).toMatchObject({
    files: [{ name: "early.pdf" }],
    latestMessage: { id: "reply" },
  });
  // The page a chat opens with, which an open chat's read shares: earlier files come from the window's context.
  expect(asked()).toEqual([{ window: { turns: 20 } }]);
  // A window with no reply reads the whole history for the latest one.
  windowed = {
    ...windowed,
    messages: [{ id: "mine", role: "user", text: "Status?", createdAt: at }],
  };
  expect((await ranch(s.second)).latestMessage.id).toBe("first");
  expect(asked().slice(1)).toEqual([{ window: { turns: 20 } }, undefined]);
});
describe("an assistant whose read outlasts TODAY_WAIT_MS", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  /** Holds every history read of `ranch` until the test answers it, and counts them. */
  function holdRanch(s: Awaited<ReturnType<typeof setup>>) {
    const answer = s.conversation.getMockImplementation()!;
    const held: (() => void)[] = [];
    s.conversation.mockImplementation((id: string, options?: { history?: false }) =>
      id !== "ranch"
        ? answer(id)
        : new Promise((resolve) => {
            held.push(
              () =>
                void answer(id).then((value) =>
                  resolve({ ...value, ...(options?.history === false ? { messages: [] } : {}) }),
                ),
            );
          }),
    );
    return { held, reads: () => s.conversation.mock.calls.filter(([id]) => id === "ranch").length };
  }
  /**
   * Starts a Today read and moves the clock `by` once the route has asked for `ranch`, which it does only after it set
   * its wait, or once it has answered without asking. Sign-in, the roster and the event page take real I/O first, so
   * on a loaded machine a clock moved at once can pass before the wait exists, and the read then waits forever.
   */
  async function read(s: Awaited<ReturnType<typeof setup>>, url: string, by = TODAY_WAIT_MS) {
    const asked = s.conversation.mock.calls.length;
    let answered = false;
    const response = s.app.inject({ url, headers: s.first }).finally(() => {
      answered = true;
    });
    while (!answered && !s.conversation.mock.calls.slice(asked).some(([id]) => id === "ranch"))
      await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(by);
    return { response, answered: () => answered };
  }
  const today = async (s: Awaited<ReturnType<typeof setup>>) =>
    (await (await read(s, "/api/today?pending=1")).response).json();
  const ranch = (overview: { items: { botId: string }[] }) =>
    overview.items.find((item) => item.botId === "ranch") as Record<string, unknown>;

  it("is answered without, as unchecked, and the next Today takes its read instead of reading again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const s = await setup();
    const hold = holdRanch(s);
    const first = await today(s);
    expect(ranch(first)).toEqual({
      botId: "ranch",
      botName: "Ranch",
      activity: { state: "idle" },
      attention: [],
      files: [],
      pending: true,
    });
    // Another assistant's failure is still its own error, and both are unchecked.
    expect(first.unavailableBots).toEqual(["ranch", "offline"]);
    hold.held.shift()!();
    const next = await s.app.inject({ url: "/api/today", headers: s.first });
    expect(ranch(next.json())).toMatchObject({
      activity: { state: "blocked" },
      files: [{ name: "plan.pdf" }],
    });
    expect(ranch(next.json())).not.toHaveProperty("pending");
    expect(next.json().unavailableBots).toEqual(["offline"]);
    expect(hold.reads()).toBe(1);
  });

  it("keeps the files and reply of the same recap it saved, with the roster's activity", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const s = await setup();
    const lastMessage = { text: "Done", at: new Date(Date.now() - 60_000).toISOString() };
    s.runtime.listBots = vi.fn(async () => [
      botFixture({ id: "ranch", name: "Ranch", activity: "working", lastMessage }),
    ]);
    const answer = s.conversation.getMockImplementation()!;
    s.conversation.mockImplementation(async (id: string) => ({
      ...(await answer(id)),
      activity: { state: "done" },
    }));
    expect(ranch(await today(s))).toMatchObject({
      files: [{ name: "plan.pdf" }],
      latestMessage: { id: "reply" },
    });
    holdRanch(s);
    // The settled recap is reused, but even its light read of the current state is slow.
    expect(ranch(await today(s))).toMatchObject({
      activity: { state: "working" },
      pending: true,
      files: [{ name: "plan.pdf" }],
      latestMessage: { id: "reply" },
    });
    // Another recap, here for another start, shows none of it.
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const { response } = await read(s, `/api/today?since=${encodeURIComponent(since)}&pending=1`);
    expect(ranch((await response).json())).toMatchObject({ pending: true, files: [] });
    expect(ranch((await response).json())).not.toHaveProperty("latestMessage");
  });

  it("waits for every assistant when the client does not ask for pending answers, as an installed iOS build", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const s = await setup();
    const hold = holdRanch(s);
    const { response, answered } = await read(s, "/api/today", TODAY_WAIT_MS * 5);
    expect(answered()).toBe(false);
    hold.held.shift()!();
    const overview = (await response).json();
    expect(ranch(overview)).toMatchObject({
      activity: { state: "blocked" },
      files: [{ name: "plan.pdf" }],
    });
    expect(ranch(overview)).not.toHaveProperty("pending");
    expect(overview.unavailableBots).toEqual(["offline"]);
  });

  it("refuses a pending value other than 1", async () => {
    const s = await setup();
    const response = await s.app.inject({ url: "/api/today?pending=yes", headers: s.first });
    expect(response.statusCode).toBe(400);
    expect(response.json().details.map((detail: { path: string[] }) => detail.path)).toEqual([
      ["pending"],
    ]);
  });

  it("is read again for another recap, or once its answer is TODAY_LATE_MS old", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const s = await setup();
    const hold = holdRanch(s);
    await today(s);
    hold.held.shift()!();
    await vi.advanceTimersByTimeAsync(TODAY_LATE_MS);
    await today(s);
    expect(hold.reads()).toBe(2);
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const response = s.app.inject({
      url: `/api/today?since=${encodeURIComponent(since)}&pending=1`,
      headers: s.first,
    });
    await vi.advanceTimersByTimeAsync(TODAY_WAIT_MS);
    await response;
    expect(hold.reads()).toBe(3);
  });
});
it("shows the latest reply on Today, never a progress line that came after it", async () => {
  const s = await setup();
  const at = new Date().toISOString();
  s.conversation.mockImplementation(
    async () =>
      ({
        botId: "ranch",
        activity: { state: "working" },
        files: [],
        messages: [
          { id: "reply", role: "assistant", text: "Fence is up.", createdAt: at },
          {
            id: "note",
            role: "assistant",
            text: "I'll check the gate next.",
            createdAt: at,
            interim: true,
          },
        ],
      }) as never,
  );
  const ranch = (await s.app.inject({ url: "/api/today", headers: s.first }))
    .json()
    .items.find((item: { botId: string }) => item.botId === "ranch");
  expect(ranch.latestMessage).toMatchObject({ id: "reply", text: "Fence is up." });
});
it("reads a settled assistant's history again only after its roster preview changes", async () => {
  const s = await setup();
  let preview = { text: "Fence is up.", at: new Date(Date.now() - 60000).toISOString() };
  let state = "done";
  s.runtime.listBots = vi.fn(async () => [
    {
      id: "ranch",
      name: "Ranch",
      model: "test",
      shared: true,
      activity: "idle" as const,
      lastMessage: preview,
    },
  ]);
  const read = s.conversation.getMockImplementation()!;
  s.conversation.mockImplementation(
    async (id: string) => ({ ...(await read(id)), activity: { state } }) as never,
  );
  const histories = () =>
    s.conversation.mock.calls.filter(
      (call) => ((call as unknown[])[1] as { history?: false } | undefined)?.history !== false,
    ).length;
  const today = async () => (await s.app.inject({ url: "/api/today", headers: s.first })).json();
  expect((await today()).items[0].files[0].name).toBe("plan.pdf");
  expect(histories()).toBe(1);
  const again = await today();
  expect(histories()).toBe(1);
  expect(again.items[0]).toMatchObject({
    activity: { state: "done" },
    files: [{ name: "plan.pdf" }],
    latestMessage: { id: "reply" },
  });
  // Another person's recap is their own, since redaction depends on who is asking.
  await s.app.inject({ url: "/api/today", headers: s.second });
  expect(histories()).toBe(2);
  preview = { text: "Gate is fixed.", at: new Date().toISOString() };
  await today();
  expect(histories()).toBe(3);
  // A running assistant's history keeps changing, so it is read every time.
  state = "working";
  await today();
  await today();
  expect(histories()).toBe(5);
});
it("never reuses a recap redacted under privacy that changed while it was read", async () => {
  const s = await setup();
  const lastMessage = { text: "Done", at: new Date(Date.now() - 60000).toISOString() };
  // One assistant is already private, so the redactor waits for roster names after deciding
  // what to hide. Another becomes private during that wait.
  s.store.presentations.savePresentation("secret", { shared: false, ownerId: "someone-else" });
  let lists = 0;
  s.runtime.listBots = vi.fn(async () => {
    if (++lists === 2)
      s.store.presentations.savePresentation("ledger", { shared: false, ownerId: "someone-else" });
    return [
      {
        id: "ranch",
        name: "Ranch",
        model: "test",
        shared: true,
        activity: "idle" as const,
        lastMessage,
      },
    ];
  });
  const read = s.conversation.getMockImplementation()!;
  s.conversation.mockImplementation(
    async (id: string) => ({ ...(await read(id)), activity: { state: "done" } }) as never,
  );
  const histories = () =>
    s.conversation.mock.calls.filter(
      (call) => ((call as unknown[])[1] as { history?: false } | undefined)?.history !== false,
    ).length;
  await s.app.inject({ url: "/api/today", headers: s.first });
  expect(lists).toBeGreaterThanOrEqual(2);
  await s.app.inject({ url: "/api/today", headers: s.first });
  expect(histories()).toBe(2);
  await s.app.inject({ url: "/api/today", headers: s.first });
  expect(histories()).toBe(2);
});
it("revalidates an unchanged Today as 304 although each read has a new check time", async () => {
  const s = await setup(true);
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  s.conversation.mockImplementation(async (id: string) => ({
    botId: id,
    messages: [{ id: "reply", role: "assistant", text: "Gate fixed", createdAt }],
    activity: { state: "idle" },
    attention: [],
    files: [],
  }));
  const fresh = (await s.app.inject({ url: "/api/today", headers: s.first })).json();
  // Before a first catch-up the rolling day starts on a whole minute, so it holds still between polls.
  expect(Date.parse(fresh.since) % 60_000).toBe(0);
  await s.app.inject({
    method: "PUT",
    url: "/api/today/seen",
    headers: s.first,
    payload: { seenAt: new Date(Date.now() - 3_600_000).toISOString(), frontier: fresh.frontier },
  });
  const first = await s.app.inject({ url: "/api/today", headers: s.first });
  const etag = first.headers.etag as string;
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await s.app.inject({ url: "/api/today", headers: s.first });
  expect(second.json().generatedAt).not.toBe(first.json().generatedAt);
  expect(second.headers.etag).toBe(etag);
  const unchanged = await s.app.inject({
    url: "/api/today",
    headers: { ...s.first, "if-none-match": etag },
  });
  expect(unchanged.statusCode).toBe(304);
  expect(unchanged.body).toBe("");
  s.store.events.recordEvents(
    [
      {
        id: "late",
        botId: "ranch",
        kind: "completed",
        title: "Finished",
        occurredAt: new Date().toISOString(),
      },
    ],
    "1",
  );
  const changed = await s.app.inject({
    url: "/api/today",
    headers: { ...s.first, "if-none-match": etag },
  });
  expect(changed.statusCode).toBe(200);
  expect(changed.headers.etag).not.toBe(etag);
  expect(changed.json().events.map((event: { id: string }) => event.id)).toEqual(["late"]);
});
it("keeps reply choices private and rejects nonexistent or forged card items", async () => {
  const s = await setup(),
    url = "/api/bots/ranch/messages/reply/cards/list/state";
  const payload = { checkedIds: ["milk"], notes: {} };
  expect((await s.app.inject({ method: "PUT", url, headers: s.first, payload })).json()).toEqual(
    payload,
  );
  expect((await s.app.inject({ url, headers: s.first })).json()).toEqual(payload);
  expect((await s.app.inject({ url, headers: s.second })).json()).toEqual({
    checkedIds: [],
    notes: {},
  });
  for (const payload of [
    { checkedIds: ["poison"], notes: {} },
    { checkedIds: ["milk", "milk"], notes: {} },
    { checkedIds: [], notes: { milk: "forged itinerary" } },
  ])
    expect((await s.app.inject({ method: "PUT", url, headers: s.first, payload })).statusCode).toBe(
      400,
    );
  expect(
    (
      await s.app.inject({
        url: "/api/bots/ranch/messages/forged/cards/list/state",
        headers: s.first,
      })
    ).statusCode,
  ).toBe(404);
});
it("merges reply card state against base and keeps replace semantics when base is omitted", async () => {
  const s = await setup();
  s.conversation.mockResolvedValue({
    botId: "ranch",
    messages: [
      {
        id: "reply",
        role: "assistant",
        text: '```agent-ui\n{"version":1,"cards":[{"id":"list","type":"checklist","title":"Groceries","items":[{"id":"milk","text":"Milk"},{"id":"eggs","text":"Eggs"}]},{"id":"trip","type":"itinerary","title":"Trip","items":[{"id":"stop1","title":"Park"},{"id":"stop2","title":"Lunch"}]}]}\n```',
        createdAt: new Date().toISOString(),
        files: [],
      },
    ],
    activity: { state: "idle" },
    attention: [],
    files: [],
  });
  const checklist = "/api/bots/ranch/messages/reply/cards/list/state";
  const itinerary = "/api/bots/ranch/messages/reply/cards/trip/state";
  const put = (url: string, payload: Record<string, unknown>) =>
    s.app.inject({ method: "PUT", url, headers: s.first, payload });

  // Two devices start from the same empty base and check different items: both stay checked.
  const deviceA = await put(checklist, {
    checkedIds: ["milk"],
    notes: {},
    base: { checkedIds: [], notes: {} },
  });
  expect(deviceA.statusCode).toBe(200);
  expect(deviceA.json()).toEqual({ checkedIds: ["milk"], notes: {} });

  const deviceB = await put(checklist, {
    checkedIds: ["eggs"],
    notes: {},
    base: { checkedIds: [], notes: {} },
  });
  expect(deviceB.statusCode).toBe(200);
  expect(deviceB.json()).toEqual({ checkedIds: ["milk", "eggs"], notes: {} });

  // An uncheck relative to base wins over the older check while keeping unrelated checks.
  const unchecked = await put(checklist, {
    checkedIds: [],
    notes: {},
    base: { checkedIds: ["milk"], notes: {} },
  });
  expect(unchecked.statusCode).toBe(200);
  expect(unchecked.json()).toEqual({ checkedIds: ["eggs"], notes: {} });

  // Itinerary notes merge per stop without clobbering another device's note.
  expect(
    (
      await put(itinerary, {
        checkedIds: [],
        notes: { stop1: "Bring water" },
        base: { checkedIds: [], notes: {} },
      })
    ).json(),
  ).toEqual({ checkedIds: [], notes: { stop1: "Bring water" } });
  expect(
    (
      await put(itinerary, {
        checkedIds: [],
        notes: { stop2: "Book patio" },
        base: { checkedIds: [], notes: {} },
      })
    ).json(),
  ).toEqual({ checkedIds: [], notes: { stop1: "Bring water", stop2: "Book patio" } });

  // Invalid base item IDs are rejected.
  expect(
    (
      await put(checklist, {
        checkedIds: ["eggs"],
        notes: {},
        base: { checkedIds: ["forged"], notes: {} },
      })
    ).statusCode,
  ).toBe(400);

  // Without base, the full snapshot replaces as before.
  const replaced = await put(checklist, { checkedIds: ["milk"], notes: {} });
  expect(replaced.statusCode).toBe(200);
  expect(replaced.json()).toEqual({ checkedIds: ["milk"], notes: {} });
});
it("keeps trial receipt scope after a one-shot routine disappears and refuses cross-person reuse", async () => {
  const s = await setup(),
    requestId = randomUUID();
  const response = await s.app.inject({
    method: "POST",
    url: "/api/routines/routine/run",
    headers: s.first,
    payload: { requestId },
  });
  expect(response.statusCode).toBe(200);
  expect(s.experienceRequest).toHaveBeenCalledWith({
    operation: "run",
    profile: "ranch",
    routineId: "routine",
    requestId,
    senderId: "first",
  });
  s.routines.mockResolvedValue([]);
  expect(
    (await s.app.inject({ url: `/api/routines/routine/runs/${requestId}`, headers: s.first }))
      .statusCode,
  ).toBe(200);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/routines/routine/run",
        headers: s.first,
        payload: { requestId },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/routines/routine/run",
        headers: s.second,
        payload: { requestId },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (await s.app.inject({ url: `/api/routines/routine/runs/${requestId}`, headers: s.second }))
      .statusCode,
  ).toBe(404);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/routines/preview",
        headers: s.first,
        payload: { botId: "ranch", schedule: "0 7 * * *" },
      })
    ).json(),
  ).toMatchObject({ botId: "ranch", schedule: "0 7 * * *", timezone: "UTC", kind: "cron" });
});
it("fences routine edits during a trial and stops rereading terminal trial history", async () => {
  const s = await setup(),
    requestId = randomUUID();
  s.store.routines.rememberRoutineTrial(requestId, "first", "routine", "ranch");
  s.receipt.mockReturnValueOnce(runReceiptFixture({ status: "accepted", requestId }));
  await expect(assertRoutineEditable(s.runtime, s.store, "routine", "ranch")).rejects.toMatchObject(
    { statusCode: 409 },
  );
  s.receipt.mockReturnValueOnce(runReceiptFixture({ status: "completed", requestId }));
  await assertRoutineEditable(s.runtime, s.store, "routine", "ranch");
  expect(s.store.routines.routineTrials("routine")).toEqual([]);
  const count = s.experienceRequest.mock.calls.length;
  await assertRoutineEditable(s.runtime, s.store, "routine", "ranch");
  expect(s.experienceRequest.mock.calls.length).toBe(count);
});
it("fences only the assistant whose routine runs a trial, when another assistant has a job with the same ID", async () => {
  const s = await setup(),
    requestId = randomUUID();
  s.store.routines.rememberRoutineTrial(requestId, "first", "routine", "private");
  s.receipt.mockReturnValue(runReceiptFixture({ status: "accepted", requestId }));
  await assertRoutineEditable(s.runtime, s.store, "routine", "ranch");
  await expect(
    assertRoutineEditable(s.runtime, s.store, "routine", "private"),
  ).rejects.toMatchObject({ statusCode: 409 });
});
it("shows late native completions and their attributed artifacts after a catch-up marker", async () => {
  const s = await setup();
  const original = (await s.app.inject({ url: "/api/today", headers: s.first })).json();
  expect(
    (
      await s.app.inject({
        method: "PUT",
        url: "/api/today/seen",
        headers: s.first,
        payload: { seenAt: original.generatedAt, frontier: original.frontier },
      })
    ).statusCode,
  ).toBe(200);
  const oldTime = new Date(Date.now() - 2 * 86400000).toISOString();
  s.store.events.recordEvents(
    [
      {
        id: "delayed",
        botId: "ranch",
        runId: "late-run",
        kind: "completed",
        title: "Delayed completion",
        occurredAt: oldTime,
      },
    ],
    "delayed",
  );
  s.runtime.conversation = async (botId) => ({
    botId,
    activity: { state: "done" },
    files: [],
    messages: [
      {
        id: "old-tool",
        role: "tool",
        runId: "late-run",
        createdAt: oldTime,
        text: "Created file",
        files: [{ id: "late-artifact", name: "late-plan.pdf", mime: "application/pdf" }],
      },
      {
        id: "unrelated-tool",
        role: "tool",
        runId: "other-run",
        createdAt: oldTime,
        text: "Earlier file",
        files: [{ id: "unrelated-artifact", name: "unrelated.pdf", mime: "application/pdf" }],
      },
    ],
  });
  const refreshed = (await s.app.inject({ url: "/api/today", headers: s.first })).json();
  expect(refreshed.events.map((event: { id: string }) => event.id)).toEqual(["delayed"]);
  expect(refreshed.events[0].files.map((file: { id: string }) => file.id)).toEqual([
    "late-artifact",
  ]);
  expect(refreshed.items[0].files.map((file: { id: string }) => file.id)).toEqual([
    "late-artifact",
  ]);
  expect(refreshed.frontier).not.toBe(original.frontier);
});
it("does not acknowledge completion events arriving during native snapshot reads", async () => {
  const s = await setup(),
    originalList = s.runtime.listBots;
  let inserted = false;
  s.runtime.listBots = async () => {
    if (!inserted) {
      inserted = true;
      s.store.events.recordEvents(
        [
          {
            id: "during-read",
            botId: "ranch",
            kind: "completed",
            title: "Arrived during read",
            occurredAt: new Date(Date.now() - 86400000).toISOString(),
          },
        ],
        "during-read",
      );
    }
    return originalList();
  };
  const overview = (await s.app.inject({ url: "/api/today", headers: s.first })).json();
  expect(overview.frontier).toBe("0");
  expect(overview.events).toEqual([]);
  await s.app.inject({
    method: "PUT",
    url: "/api/today/seen",
    headers: s.first,
    payload: { seenAt: overview.generatedAt, frontier: overview.frontier },
  });
  expect(
    (await s.app.inject({ url: "/api/today", headers: s.first }))
      .json()
      .events.map((event: { id: string }) => event.id),
  ).toEqual(["during-read"]);
});
it("acknowledges only presented pages and keeps the durable frontier through retention", async () => {
  const s = await setup(),
    occurredAt = new Date().toISOString();
  s.store.events.recordEvents(
    Array.from({ length: 102 }, (_, index) => ({
      id: `event-${index}`,
      botId: "ranch",
      kind: "completed" as const,
      title: String(index),
      occurredAt,
    })),
    "102",
  );
  const first = (await s.app.inject({ url: "/api/today", headers: s.first })).json();
  expect(first.events).toHaveLength(100);
  expect(first.hasMore).toBe(true);
  expect(first.frontier).toBe("100");
  await s.app.inject({
    method: "PUT",
    url: "/api/today/seen",
    headers: s.first,
    payload: { seenAt: first.generatedAt, frontier: first.frontier },
  });
  const next = (await s.app.inject({ url: "/api/today", headers: s.first })).json();
  expect(next.events).toHaveLength(2);
  expect(next.hasMore).toBe(false);
  expect(next.frontier).toBe("102");
  await s.app.inject({
    method: "PUT",
    url: "/api/today/seen",
    headers: s.first,
    payload: { seenAt: next.generatedAt, frontier: next.frontier },
  });
  s.store.db.exec("DELETE FROM notification_events");
  s.store.events.recordEvents(
    [
      {
        id: "after-retention",
        botId: "ranch",
        kind: "completed",
        title: "New after pruning",
        occurredAt,
      },
    ],
    "103",
  );
  const after = (await s.app.inject({ url: "/api/today", headers: s.first })).json();
  expect(after.frontier).toBe("103");
  expect(after.events[0].id).toBe("after-retention");
  expect(
    (
      await s.app.inject({
        method: "PUT",
        url: "/api/today/seen",
        headers: s.first,
        payload: { seenAt: after.generatedAt, frontier: "104" },
      })
    ).statusCode,
  ).toBe(400);
});
it("filters departed profiles before pagination so their backlog cannot hide household results", async () => {
  const s = await setup(),
    occurredAt = new Date().toISOString();
  s.store.events.recordEvents(
    [
      ...Array.from({ length: 105 }, (_, index) => ({
        id: `departed-${index}`,
        botId: "deleted",
        kind: "completed" as const,
        title: "Departed profile",
        occurredAt,
      })),
      {
        id: "visible-result",
        botId: "ranch",
        kind: "completed",
        title: "Household result",
        occurredAt,
      },
    ],
    "106",
  );
  const overview = (await s.app.inject({ url: "/api/today", headers: s.first })).json();
  expect(overview.events.map((event: { id: string }) => event.id)).toEqual(["visible-result"]);
  expect(overview.hasMore).toBe(false);
  expect(overview.frontier).toBe("106");
});
