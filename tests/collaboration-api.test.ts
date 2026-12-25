import { randomUUID } from "node:crypto";
import { botFixture } from "./helpers/runtime-fixtures.js";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { installAuth } from "../src/server/auth.js";
import { GroupCoordinator } from "../src/server/group-coordinator.js";
import { Store } from "../src/server/store.js";
import { installCollaborationRoutes } from "../src/server/collaboration.js";
import {
  GROUP_LIMITS,
  isReservedGroupHandle,
  RESERVED_GROUP_HANDLES,
  type GroupRequest,
  type GroupResponse,
} from "../src/shared/collaboration.js";
import { InvalidInput } from "../src/shared/errors.js";
import { defaultPreferences, type Bot } from "../src/shared/types.js";
import { fakeRuntime, signIn } from "./helpers/server.js";
import { errorHandler } from "../src/server/http-error.js";
const apps: ReturnType<typeof Fastify>[] = [];
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture(privateOwner = "someone-else") {
  const app = Fastify();
  apps.push(app);
  const store = new Store(":memory:");
  const origin = "https://collaboration.invalid";
  await app.register(cookie);
  await installAuth(
    app,
    store,
    loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      GOOGLE_CLIENT_ID: "fixture",
      HOUSEHOLD_EMAILS: "one@example.invalid",
    }),
  );
  app.setErrorHandler(errorHandler({ production: true }));
  const member = (profile: string) => ({ member_id: profile, profile, handle: profile });
  const rooms = [
    { room_id: "shared", name: "Shared discussion", members: [member("ranch"), member("planner")] },
    {
      room_id: "private",
      name: "Private discussion",
      members: [member("ranch"), member("private-bot")],
    },
    {
      room_id: "peer",
      name: "Peer discussion",
      members: [
        member("ranch"),
        { ...member("planner"), target: { kind: "peer", profile: "planner" } },
      ],
    },
  ];
  const groupRequest = vi.fn(async (input: any): Promise<any> =>
    input.operation === "list"
      ? { supported: true, canSend: true, rooms }
      : input.operation === "state"
        ? { room: rooms.find((room) => room.room_id === input.roomId) }
        : input.operation === "log"
          ? { events: [], cursor: 0, has_more: false, latest_seq: 0 }
          : { accepted: true },
  );
  const routineResults = vi.fn(async () => []),
    routineOutput = vi.fn(async () => ({ messages: [], previewOnly: false }));
  const runtime = fakeRuntime({
    groupRequest,
    routineResults,
    routineOutput,
    listBots: async () => [
      botFixture({ id: "ranch" }),
      botFixture({ id: "planner" }),
      botFixture({ id: "private-bot", shared: false, ownerId: privateOwner }),
    ],
  });
  await installCollaborationRoutes(app, runtime, store);
  app.addHook("onClose", async () => store.close());
  return {
    app,
    store,
    groupRequest,
    routineResults,
    routineOutput,
    headers: signIn(store, origin, "one"),
  };
}
it("filters private and peer rooms and checks the full roster on every read and action", async () => {
  const s = await fixture();
  expect((await s.app.inject("/api/groups")).statusCode).toBe(401);
  expect(
    (await s.app.inject({ url: "/api/groups", headers: s.headers }))
      .json()
      .rooms.map((room: any) => room.room_id),
  ).toEqual(["shared"]);
  for (const roomId of ["private", "peer"]) {
    for (const tail of ["", "/log?since=0"])
      expect(
        (await s.app.inject({ url: `/api/groups/${roomId}${tail}`, headers: s.headers }))
          .statusCode,
      ).toBe(404);
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: `/api/groups/${roomId}/messages`,
          headers: s.headers,
          payload: {
            requestId: crypto.randomUUID(),
            threadId: crypto.randomUUID(),
            text: "Message",
          },
        })
      ).statusCode,
    ).toBe(404);
  }
  expect(
    s.groupRequest.mock.calls.every(([input]) => !["send", "log"].includes(input.operation)),
  ).toBe(true);
});
it("lets only the owner put a private assistant in a group, which nobody else can see or reach", async () => {
  const s = await fixture("one");
  expect(
    (await s.app.inject({ url: "/api/groups", headers: s.headers }))
      .json()
      .rooms.map((room: any) => room.room_id),
  ).toEqual(["shared", "private"]);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/groups",
        headers: s.headers,
        payload: {
          requestId: crypto.randomUUID(),
          name: "Books",
          botIds: ["ranch", "private-bot"],
        },
      })
    ).statusCode,
  ).toBe(200);
  for (const tail of ["", "/log?since=0"])
    expect(
      (await s.app.inject({ url: `/api/groups/private${tail}`, headers: s.headers })).statusCode,
    ).toBe(200);
  // The first test covers everyone else: the room, its log and its actions answer 404.
});
it("returns the room state with its log for one runtime state read per poll", async () => {
  const s = await fixture();
  const states = () =>
    s.groupRequest.mock.calls.filter(([input]) => input.operation === "state").length;
  const polled = await s.app.inject({
    url: "/api/groups/shared/log?since=0&state=1",
    headers: s.headers,
  });
  expect(polled.statusCode).toBe(200);
  expect(polled.json()).toMatchObject({
    events: [],
    cursor: 0,
    has_more: false,
    state: { room: { room_id: "shared" } },
  });
  expect(states()).toBe(1);
  // Older apps ask for the log alone and read the state separately, as before.
  expect(
    (await s.app.inject({ url: "/api/groups/shared/log?since=0", headers: s.headers })).json(),
  ).not.toHaveProperty("state");
  expect(
    (await s.app.inject({ url: "/api/groups/shared/log?since=0&state=yes", headers: s.headers }))
      .statusCode,
  ).toBe(400);
  expect(
    (await s.app.inject({ url: "/api/groups/private/log?since=0&state=1", headers: s.headers }))
      .statusCode,
  ).toBe(404);
});
it("requires bounded unique local membership and exact message payloads", async () => {
  const s = await fixture(),
    requestId = crypto.randomUUID(),
    threadId = "thread-1";
  const create = { requestId, name: "Ranch planning", botIds: ["ranch", "planner"] };
  for (const botIds of [["ranch"], ["ranch", "ranch"], ["ranch", "private-bot"]])
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: "/api/groups",
          headers: s.headers,
          payload: { ...create, botIds },
        })
      ).statusCode,
    ).toBe(400);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/groups",
        headers: s.headers,
        payload: create,
      })
    ).statusCode,
  ).toBe(200);
  const message = { requestId, threadId, text: "Discuss the gate repairs" };
  for (const invalid of ["../thread", "thread with spaces", "t".repeat(129)])
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: "/api/groups/shared/messages",
          headers: s.headers,
          payload: { ...message, threadId: invalid },
        })
      ).statusCode,
    ).toBe(400);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/groups/shared/messages",
        headers: s.headers,
        payload: { ...message, actor: { kind: "bot", id: "ranch" } },
      })
    ).statusCode,
  ).toBe(400);
  for (let n = 0; n < 2; n++)
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: "/api/groups/shared/messages",
          headers: s.headers,
          payload: message,
        })
      ).statusCode,
    ).toBe(200);
  const sends = s.groupRequest.mock.calls
    .map(([input]) => input)
    .filter((input) => input.operation === "send");
  expect(sends[0]).toEqual(sends[1]);
  expect(sends[0]).toMatchObject({ operation: "send", text: message.text, threadId });
});
it("keeps routine output profile scope and rejects an inaccessible assistant", async () => {
  const s = await fixture();
  expect(
    (await s.app.inject({ url: "/api/bots/private-bot/routines/r1/results", headers: s.headers }))
      .statusCode,
  ).toBe(404);
  expect(
    (await s.app.inject({ url: "/api/bots/ranch/routines/r1/results/run1", headers: s.headers }))
      .statusCode,
  ).toBe(200);
  expect(s.routineOutput).toHaveBeenCalledWith("ranch", "r1", "run1");
  expect(s.routineResults).not.toHaveBeenCalled();
});
it("names the household member who sent each group message, and nobody for messages sent elsewhere", async () => {
  const s = await fixture();
  const event = (event_id: string, kind = "message.user", actor = "user") => ({
    event_id,
    seq: 1,
    kind,
    created_at: 1,
    actor: { kind: actor, id: actor },
    payload: { text: event_id },
  });
  s.groupRequest.mockImplementation(async (input: any) =>
    input.operation === "state"
      ? {
          room: {
            room_id: "shared",
            name: "Shared discussion",
            members: [
              { member_id: "ranch", profile: "ranch", handle: "ranch" },
              { member_id: "planner", profile: "planner", handle: "planner" },
            ],
          },
        }
      : input.operation === "send"
        ? { event: event(`user:${input.requestId}`), accepted: true }
        : {
            events: [
              event(`user:${sent}`),
              event("user:from-dashboard"),
              event("reply", "message.member", "planner"),
            ],
            cursor: 3,
            latest_seq: 3,
            has_more: false,
          },
  );
  let sent = "";
  const response = await s.app.inject({
    method: "POST",
    url: "/api/groups/shared/messages",
    headers: s.headers,
    payload: { requestId: crypto.randomUUID(), threadId: "thread", text: "Bring water" },
  });
  expect(response.statusCode).toBe(200);
  sent = s.groupRequest.mock.calls
    .map(([input]) => input)
    .find((input) => input.operation === "send").requestId;
  s.store.accounts.user({ id: "one", name: "Nicolas", email: "one@example.invalid" });
  for (const tail of ["", "&state=1"]) {
    const events = (
      await s.app.inject({ url: `/api/groups/shared/log?since=0${tail}`, headers: s.headers })
    ).json().events;
    expect(events.map((event: any) => event.sender)).toEqual([
      { id: "one", name: "Nicolas" },
      undefined,
      undefined,
    ]);
  }
});
it("previews each room by its newest message, reading a room again only when it moves", async () => {
  const s = await fixture();
  s.store.accounts.user({ id: "one", name: "Nicolas", email: "one@example.invalid" });
  const event = (seq: number, kind: string, actorId: string, text: string, extra: object = {}) => ({
    event_id: `e${seq}`,
    seq,
    kind,
    created_at: 1_790_000_000 + seq,
    actor: { kind: kind === "message.user" ? "user" : "bot", id: actorId },
    payload: { text, ...extra },
    ...extra,
  });
  const events = [
    event(3, "message.member", "planner", "Brisket   is\nready"),
    event(4, "driver.status", "planner", ""),
    event(5, "message.user", "user", "Thanks!"),
  ];
  let latestSeq = 5;
  const member = (profile: string, name: string) => ({
    member_id: profile,
    profile,
    handle: profile,
    display_name: name,
  });
  const rooms = () => [
    {
      room_id: "shared",
      name: "Shared discussion",
      latest_seq: latestSeq,
      members: [member("ranch", "Ranch hand"), member("planner", "Planner")],
    },
    {
      room_id: "quiet",
      name: "Quiet",
      latest_seq: 0,
      members: [member("ranch", "Ranch hand"), member("planner", "Planner")],
    },
  ];
  const logs = () =>
    s.groupRequest.mock.calls
      .filter(([input]) => input.operation === "log")
      .map(([input]) => input);
  s.groupRequest.mockImplementation(async (input: any) =>
    input.operation === "list"
      ? { supported: true, canSend: true, rooms: rooms() }
      : input.operation === "log"
        ? {
            events: events.filter((item) => item.seq > input.since),
            cursor: latestSeq,
            latest_seq: latestSeq,
            has_more: false,
          }
        : {},
  );
  // The newest message wins over later notices, and a human message sent elsewhere is not mistaken for this person.
  const first = (await s.app.inject({ url: "/api/groups", headers: s.headers })).json().rooms;
  expect(first.map((room: any) => room.latest)).toEqual([
    { text: "Thanks!", at: new Date(1_790_000_005_000).toISOString(), author: "Household member" },
    undefined,
  ]);
  s.store.submissions.attributeGroupMessage("shared", "e5", "one");
  expect(
    (await s.app.inject({ url: "/api/groups", headers: s.headers })).json().rooms[0].latest.author,
  ).toBe("You");
  // Home polls again and again; a quiet room is not read again, and a room with no events never is.
  await s.app.inject({ url: "/api/groups", headers: s.headers });
  await s.app.inject({ url: "/api/groups", headers: s.headers });
  expect(logs()).toEqual([{ operation: "log", roomId: "shared", since: 0 }]);
  // A new message makes one more bounded read, and an assistant's reply is credited to its display name.
  latestSeq = 40;
  events.push(event(40, "message.member", "planner", "x".repeat(400)));
  const second = (await s.app.inject({ url: "/api/groups", headers: s.headers })).json().rooms[0]
    .latest;
  expect(second.author).toBe("Planner");
  expect(second.text).toHaveLength(160);
  expect(second.text.endsWith("…")).toBe(true);
  expect(logs().at(-1)).toEqual({ operation: "log", roomId: "shared", since: 10 });
  expect(logs()).toHaveLength(2);
});
it("keeps the catalog when a preview cannot be read", async () => {
  const s = await fixture();
  s.groupRequest.mockImplementation(async (input: any) => {
    if (input.operation === "list")
      return {
        supported: true,
        canSend: true,
        rooms: [
          {
            room_id: "shared",
            name: "Shared discussion",
            latest_seq: 2,
            members: [
              { member_id: "ranch", profile: "ranch", handle: "ranch" },
              { member_id: "planner", profile: "planner", handle: "planner" },
            ],
          },
        ],
      };
    throw new Error("The runtime is busy");
  });
  const response = await s.app.inject({ url: "/api/groups", headers: s.headers });
  expect(response.statusCode).toBe(200);
  expect(response.json().rooms).toMatchObject([{ room_id: "shared" }]);
  expect(response.json().rooms[0].latest).toBeUndefined();
});
it("hides rooms a person cannot open from routine run errors", async () => {
  const s = await fixture();
  // Two room delivery errors, joined with "; ".
  s.routineResults.mockResolvedValueOnce([
    {
      id: "run1",
      title: "Morning",
      previewOnly: false,
      status: "failed",
      error:
        "room:private@private-bot delivery failed: This Group Chat is managed by another gateway. @private-bot does not host it. If a profile's gateway hosts this room, deliver to room:private@<that profile> (Room settings shows the exact target).; room:shared: no live Group Chat with that id on this machine",
    },
    {
      id: "run2",
      title: "Morning",
      previewOnly: false,
      status: "failed",
      error: "room:shared: no live Group Chat with that id on this machine",
    },
  ] as never);
  const response = await s.app.inject({
    url: "/api/bots/ranch/routines/r1/results",
    headers: s.headers,
  });
  expect(response.json().map((run: { error: string }) => run.error)).toEqual([
    "Couldn't post in a group chat you can't open.",
    "room:shared: no live Group Chat with that id on this machine",
  ]);
});
it("saves a room's purpose, notes and lead for anyone who can open it, with checked limits", async () => {
  const s = await fixture();
  const save = (roomId: string, payload: object, headers: Record<string, string> = s.headers) =>
    s.app.inject({ method: "POST", url: `/api/groups/${roomId}/context`, headers, payload });
  const requestId = crypto.randomUUID();
  const body = {
    requestId,
    purpose: "Plan the weekend",
    notes: "  Gate code is 1234.  ",
    leadMemberId: "planner",
  };
  expect((await save("shared", body, { cookie: s.headers.cookie })).statusCode).toBe(403);
  expect((await save("private", body)).statusCode).toBe(404);
  expect((await save("shared", { ...body, leadMemberId: "private-bot" })).statusCode).toBe(400);
  expect((await save("shared", { ...body, purpose: "p".repeat(501) })).statusCode).toBe(400);
  // The runtime counts trimmed notes in bytes: 1,366 three-byte characters are over, trailing space is not.
  expect((await save("shared", { ...body, notes: "€".repeat(1366) })).statusCode).toBe(400);
  expect((await save("shared", { ...body, notes: `${"a".repeat(4096)}\n\n` })).statusCode).toBe(
    200,
  );
  expect((await save("shared", body)).statusCode).toBe(200);
  expect((await save("shared", { ...body, leadMemberId: null })).statusCode).toBe(200);
  const saves = s.groupRequest.mock.calls
    .map(([input]) => input)
    .filter((input) => input.operation === "context");
  expect(saves).toHaveLength(3);
  expect(saves[1]).toMatchObject({
    roomId: "shared",
    purpose: "Plan the weekend",
    notes: body.notes,
    routing: "lead",
    leadMemberId: "planner",
  });
  expect(saves[2]).toMatchObject({ routing: "everyone", leadMemberId: "" });
  // One person's retry is the same save; the key never carries the raw request ID.
  expect(saves[1].requestId).toBe(saves[2].requestId);
  expect(saves[1].requestId).toMatch(/^context:[0-9a-f]{64}$/);
  expect(saves[1].requestId).not.toContain(requestId);
});

it("returns pending confirmations in GET /api/bots/:id/conversation and channels in GET /api/bootstrap", async () => {
  const origin = "https://app.example.invalid";
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "admin@example.invalid",
  });
  const runtime = fakeRuntime({
    close: async () => {},
    status: async () => ({ connected: true }),
    capabilities: async () =>
      ({
        avatarMetadata: { supported: false },
        chat: { supported: true },
      }) as never,
    listBots: async () => [
      {
        id: "main-bot",
        name: "Main",
        shared: false,
        ownerId: "admin",
        model: "test",
        activity: "idle",
      },
      {
        id: "main-bot-taxes",
        name: "Taxes",
        shared: false,
        ownerId: "admin",
        model: "test",
        activity: "idle",
      },
    ],
    conversation: async () => ({
      botId: "main-bot",
      sessionId: "s1",
      messages: [],
      approvals: [],
      files: [],
      activity: { state: "idle" },
    }),
  });
  const { app, store } = await createApp(config, runtime, { background: false });
  cleanups.push(() => app.close());
  const admin = signIn(store, origin, "admin");
  store.presentations.savePresentation("main-bot", { shared: false, ownerId: "admin" });
  store.presentations.savePresentation("main-bot-taxes", { shared: false, ownerId: "admin" });
  store.personalState.savePreferences("admin", { ...defaultPreferences, mainBotId: "main-bot" });
  store.confirmations.createPending({
    botId: "main-bot",
    kind: "send_email",
    title: "Send invoice",
    summary: "Email the monthly invoice to vendor",
  });
  store.channels.register({
    botId: "main-bot-taxes",
    parentBotId: "main-bot",
    ownerId: "admin",
    topic: "Taxes",
  });

  const conv = await app.inject({
    method: "GET",
    url: "/api/bots/main-bot/conversation",
    headers: admin,
  });
  expect(conv.statusCode).toBe(200);
  expect(conv.json().confirmations).toHaveLength(1);
  expect(conv.json().confirmations[0].title).toBe("Send invoice");

  const boot = await app.inject({
    method: "GET",
    url: "/api/bootstrap",
    headers: admin,
  });
  expect(boot.statusCode).toBe(200);
  expect(boot.json().channels).toHaveLength(1);
  expect(boot.json().channels[0].topic).toBe("Taxes");
});

it("supports PATCH and DELETE /api/groups/:roomId and wakes assigned bots on POST /api/tasks with notify", async () => {
  const origin = "https://app.example.invalid";
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "admin@example.invalid",
  });
  const groupRequest = vi.fn(async (req: GroupRequest): Promise<GroupResponse> => {
    if (req.operation === "state") {
      return {
        room: {
          room_id: req.roomId,
          name: "Old",
          members: [
            { member_id: "ranch", profile: "ranch", display_name: "Ranch" },
            { member_id: "kitchen", profile: "kitchen", display_name: "Kitchen" },
          ],
          status: "active",
          max_rounds: 4,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        canSend: true,
      } as unknown as GroupResponse;
    }
    if (req.operation === "update") {
      return {
        room: {
          room_id: req.roomId,
          name: req.name ?? "Renamed",
          members: [],
          status: "active",
          max_rounds: req.maxRounds ?? 4,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      } as unknown as GroupResponse;
    }
    if (req.operation === "archive") {
      return { archived: true as const };
    }
    return { supported: true, rooms: [], canSend: true } as unknown as GroupResponse;
  });
  const submit = vi.fn(async () => ({
    accepted: true,
    sessionId: "s1",
    requestId: "req-1",
    status: "accepted" as const,
  }));
  const runtime = fakeRuntime({
    close: async () => {},
    groupRequest,
    submit,
    listBots: async () => [
      { id: "ranch", name: "Ranch", shared: true, model: "test", activity: "idle" },
      { id: "kitchen", name: "Kitchen", shared: true, model: "test", activity: "idle" },
    ],
  });
  const { app, store } = await createApp(config, runtime, { background: false });
  cleanups.push(() => app.close());
  const admin = signIn(store, origin, "admin");

  const patchRes = await app.inject({
    method: "PATCH",
    url: "/api/groups/room-1",
    headers: admin,
    payload: { requestId: randomUUID(), name: "Renamed", maxRounds: 6 },
  });
  expect(patchRes.statusCode).toBe(200);
  expect(groupRequest).toHaveBeenCalledWith(
    expect.objectContaining({
      operation: "update",
      roomId: "room-1",
      name: "Renamed",
      maxRounds: 6,
    }),
  );

  const delRes = await app.inject({
    method: "DELETE",
    url: "/api/groups/room-1",
    headers: admin,
  });
  expect(delRes.statusCode).toBe(200);
  expect(delRes.json()).toEqual({ archived: true });

  const taskRes = await app.inject({
    method: "POST",
    url: "/api/tasks",
    headers: admin,
    payload: { botId: "ranch", title: "Check fence", notify: true },
  });
  expect(taskRes.statusCode).toBe(200);
  expect(submit).toHaveBeenCalledTimes(1);
});

it("detects reserved group handles case-insensitively", () => {
  for (const handle of [...RESERVED_GROUP_HANDLES, "ALL", "Everyone", " all "]) {
    expect(isReservedGroupHandle(handle), handle).toBe(true);
  }
  expect(isReservedGroupHandle("scout")).toBe(false);
  expect(isReservedGroupHandle("allen")).toBe(false);
});

it("enforces GROUP_LIMITS and reserved handles in NativeGroupRepository and GroupCoordinator", async () => {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
  store.managedBots.upsertCredential({
    id: "hh-key",
    label: "Key",
    vendor: "openai",
    kind: "api_key",
    allowedHarnesses: ["codex"],
    envVar: "OPENAI_API_KEY",
  });
  const addBot = (id: string) =>
    store.managedBots.upsertManagedBot({
      id,
      name: id,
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
      credentialId: "hh-key",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });
  const botIds = Array.from({ length: GROUP_LIMITS.maxMembers + 1 }, (_, i) => `bot-${i + 1}`);
  for (const id of [...botIds, "all"]) addBot(id);

  const repo = store.nativeGroups;

  // 7 members exceeds GROUP_LIMITS.maxMembers (6).
  expect(() =>
    repo.createRoom({
      name: "Too many",
      leadBotId: botIds[0]!,
      memberBotIds: botIds,
      createdBy: "ada",
    }),
  ).toThrow(new RegExp(`Choose ${GROUP_LIMITS.minMembers} to ${GROUP_LIMITS.maxMembers}`));

  // Reserved handle "all" is rejected.
  expect(() =>
    repo.createRoom({
      name: "Reserved",
      leadBotId: "bot-1",
      memberBotIds: ["bot-1", "all"],
      createdBy: "ada",
    }),
  ).toThrow(InvalidInput);

  // 6 members succeeds.
  const room = repo.createRoom({
    name: "Six Pack",
    leadBotId: botIds[0]!,
    memberBotIds: botIds.slice(0, GROUP_LIMITS.maxMembers),
    createdBy: "ada",
  });
  expect(room.memberBotIds).toHaveLength(GROUP_LIMITS.maxMembers);

  // GroupCoordinator enforces GROUP_LIMITS.maxMessage (16_000) for human sends,
  // while keeping bot replies and routine deliveries up to GROUP_LIMITS.maxStoredMessage (20_000).
  let botReplyText = "b".repeat(GROUP_LIMITS.maxMessage + 1_500);
  const coordinator = new GroupCoordinator({
    repository: repo,
    executeTurn: async () => ({ text: botReplyText }),
  });
  expect(() =>
    coordinator.sendHumanMessage(room.id, {
      userId: "ada",
      userName: "Ada",
      text: "x".repeat(GROUP_LIMITS.maxMessage + 1),
    }),
  ).toThrow(new RegExp(`1 to ${GROUP_LIMITS.maxMessage}`));

  const firstTurn = coordinator.sendHumanMessage(room.id, {
    userId: "ada",
    userName: "Ada",
    text: "Long report please",
  });
  await firstTurn.round;
  const afterFirst = repo.listMessages(room.id);
  expect(afterFirst.at(-1)?.text).toHaveLength(GROUP_LIMITS.maxMessage + 1_500);

  botReplyText = "c".repeat(GROUP_LIMITS.maxStoredMessage + 500);
  const secondTurn = coordinator.sendHumanMessage(room.id, {
    userId: "ada",
    userName: "Ada",
    text: "Even longer report",
  });
  await secondTurn.round;
  expect(repo.listMessages(room.id).at(-1)?.text).toHaveLength(GROUP_LIMITS.maxStoredMessage);

  const routineKept = coordinator.deliverRoutineMessage(room.id, {
    routineId: "r-1",
    routineName: "Digest",
    text: "r".repeat(GROUP_LIMITS.maxMessage + 1_500),
  });
  expect(routineKept.message.text).toHaveLength(GROUP_LIMITS.maxMessage + 1_500);

  const routineCapped = coordinator.deliverRoutineMessage(room.id, {
    routineId: "r-2",
    routineName: "Digest",
    text: "r".repeat(GROUP_LIMITS.maxStoredMessage + 500),
  });
  expect(routineCapped.message.text).toHaveLength(GROUP_LIMITS.maxStoredMessage);
});

it("rejects reserved handles on PATCH /api/groups/:roomId and uses assistantNotFoundError for missing bots", async () => {
  const origin = "https://household.example.test";
  const botsList: Bot[] = [
    botFixture({ id: "scout", name: "Scout" }),
    botFixture({ id: "sage", name: "Sage" }),
    botFixture({ id: "all", name: "All" }),
    botFixture({ id: "everyone", name: "Everyone" }),
  ];
  const room = {
    room_id: "room-1",
    name: "Porch",
    members: [
      { member_id: "scout", profile: "scout", handle: "scout", display_name: "Scout" },
      { member_id: "sage", profile: "sage", handle: "sage", display_name: "Sage" },
    ],
  };
  const updateCalls: GroupRequest[] = [];
  const runtime = fakeRuntime({
    close: async () => {},
    listBots: async () => botsList,
    routines: async () => [],
    groupRequest: async (req: GroupRequest): Promise<GroupResponse> => {
      if (req.operation === "state") return { room } as unknown as GroupResponse;
      if (req.operation === "update") {
        updateCalls.push(req);
        return { room };
      }
      return { supported: true, canSend: true, rooms: [room] };
    },
  });
  const built = await createApp(
    loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "ada@example.invalid,sam@example.invalid",
    }),
    runtime,
  );
  cleanups.push(() => built.app.close());
  const headers = signIn(built.store, origin, "ada");

  for (const reserved of ["all", "everyone"]) {
    const res = await built.app.inject({
      method: "PATCH",
      url: "/api/groups/room-1",
      headers,
      payload: { requestId: randomUUID(), botIds: ["scout", reserved] },
    });
    expect(res.statusCode, reserved).toBe(400);
    expect(res.json().error).toContain("non-reserved");
  }

  const missing = await built.app.inject({
    method: "PATCH",
    url: "/api/groups/room-1",
    headers,
    payload: { requestId: randomUUID(), botIds: ["scout", "ghost"] },
  });
  expect(missing.statusCode).toBe(404);
  expect(missing.json()).toMatchObject({ code: "assistant_not_found" });
  expect(updateCalls).toHaveLength(0);
});
