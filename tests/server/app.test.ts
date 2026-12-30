import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/app.js";
import { publicApiRoutes, selfAuthenticatedRoutes } from "../../src/server/auth.js";
import { loadConfig } from "../../src/server/config.js";
import { Store } from "../../src/server/store.js";
import { assistantNotFoundMessage, NotFound } from "../../src/shared/errors.js";
import type {
  Avatar,
  Bot,
  Capabilities,
  ConversationOptions,
  Message,
  Runtime,
  Submission,
} from "../../src/shared/types.js";
import { historyWindow } from "../../src/shared/history.js";
import { MAX_DOWNLOAD_BYTES } from "../../src/shared/uploads.js";
import { testFiles } from "../helpers/file-signer.js";
import { localLogin } from "../helpers/server.js";
const origin = "http://127.0.0.1:3000";
// This is an isolated app contract double, not evidence of the native runtime's behavior.
function runtimeDouble() {
  let calls = 0,
    steers = 0,
    unknown = false;
  const capabilities = Object.fromEntries(
    [
      "chat",
      "steering",
      "uploads",
      "generatedFiles",
      "botConfiguration",
      "skills",
      "routines",
      "durableEvents",
      "idempotency",
      "imageGeneration",
      "stop",
      "avatarMetadata",
    ].map((key) => [key, { supported: true }]),
  ) as Capabilities;
  let activity = "idle";
  const runtime: Runtime = {
    status: async () => ({ connected: true, version: "contract-double" }),
    capabilities: async () => capabilities,
    listBots: async () => [
      {
        id: "shared",
        name: "Shared",
        model: "test",
        shared: true,
        activity: "idle",
      },
    ],
    saveBot: async (input, id = "new") => ({ ...input, id, activity: "idle" }),
    deleteBot: async () => {},
    conversation: async () => ({
      botId: "shared",
      messages: [],
      activity: {
        state: activity as "idle",
        ...(activity === "working" ? { runId: "run" } : {}),
      },
      files: [],
    }),
    submit: async (input: Submission) => {
      calls++;
      if (unknown) throw new Error("Response lost after possible admission");
      return { requestId: input.requestId, status: "accepted", runId: "run" };
    },
    steer: async (input: Submission) => {
      steers++;
      return { requestId: input.requestId, status: "accepted", runId: "run" };
    },
    lookupSubmission: async () => null,
    answerRequest: async () => {},
    sendQueued: async () => {},
    upload: async () => ({ id: "file", name: "test", mime: "text/plain" }),
    download: async () => ({
      body: new Blob(["hello"]).stream(),
      name: "test",
      mime: "text/plain",
    }),
    skills: async () => [],
    setSkills: async () => {},
    routines: async () => [],
    saveRoutine: async (input) => ({ ...input, id: "routine" }),
    deleteRoutine: async () => {},
    discoverEvents: async (cursor) => ({ cursor, events: [] }),
    close: async () => {},
    stop: async () => {},
  };
  return {
    runtime,
    capabilities,
    get calls() {
      return calls;
    },
    get steers() {
      return steers;
    },
    set unknown(v: boolean) {
      unknown = v;
    },
    set activity(v: string) {
      activity = v;
    },
  };
}
const login = (app: Awaited<ReturnType<typeof createApp>>["app"], member = "one") =>
  localLogin(app, origin, member);
const config = () => loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" });
describe("default roster detail fallback", () => {
  const configuration = {
    instructions: "Keep these saved instructions",
    enabledTools: ["terminal"],
    enabledSkills: ["research"],
    enabledMcpServers: ["calendar"],
  };
  const row = (id: string): Bot =>
    ({
      id,
      name: id,
      model: "test",
      shared: true,
      activity: "idle",
      // The runtime's lean rows include undefined configuration keys before serialization.
      instructions: undefined,
      enabledTools: undefined,
      enabledSkills: undefined,
      enabledMcpServers: undefined,
    }) as unknown as Bot;
  it("batches lean roster presentation and keeps each viewer's sharing fresh across a cached snapshot", async () => {
    const { runtime } = runtimeDouble();
    const avatar: Avatar = {
      mode: "geometric",
      shape: "fox",
      color: "#FF9800",
      eyes: "round",
      accessory: "none",
    };
    const bots: Bot[] = [
      { ...row("voice-only"), voice: "echo" },
      { ...row("mine"), avatar, voice: "ash" },
      { ...row("theirs"), shared: false, ownerId: "another" },
      row("private"),
    ];
    const list = vi.fn(async () => bots);
    runtime.listBots = list;
    runtime.botDetail = vi.fn(async (id) => ({ ...row(id), ...configuration }));
    const { app, store } = await createApp(config(), runtime, { background: false });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const headers = await login(app);
      const ownerId = store.accounts.users()[0]!.id;
      store.presentations.saveVoice("voice-only", "coral");
      store.presentations.savePresentation("mine", { shared: false, ownerId });
      store.presentations.savePresentation("private", { shared: false, ownerId: "another" });
      store.personalState.savePreferences(ownerId, {
        ...store.personalState.preferences(ownerId),
        favorites: ["mine", "private", "voice-only"],
        followBots: ["private", "mine"],
      });
      const prepare = vi.spyOn(store.db, "prepare");
      const read = async (url: string) => (await app.inject({ url, headers })).json();
      const lean = await read("/api/bootstrap?roster=lean");
      expect(lean.bots).toMatchObject([
        { id: "voice-only", voice: "coral" },
        { id: "mine", shared: false, ownerId, avatar, voice: "ash" },
      ]);
      expect(lean.preferences).toMatchObject({
        favorites: ["mine", "voice-only"],
        followBots: ["mine"],
      });
      expect(
        prepare.mock.calls.filter(([sql]) => /bot_presentation|bot_voices/.test(sql)).length,
      ).toBeLessThanOrEqual(2);
      prepare.mockRestore();
      expect(runtime.botDetail).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledWith({ lean: true });
      store.presentations.savePresentation("mine", { shared: false, ownerId: "another" });
      store.presentations.saveVoice("voice-only", "sage");
      const full = await read("/api/bootstrap");
      expect(full.bots).toMatchObject([{ id: "voice-only", voice: "sage", ...configuration }]);
      expect(list).toHaveBeenCalledOnce();
      expect(runtime.botDetail).toHaveBeenCalledExactlyOnceWith("voice-only");
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });
  for (const url of ["/api/bootstrap", "/api/bots"]) {
    const botsFrom = (response: { json<T>(): T }): Bot[] =>
      url === "/api/bootstrap" ? response.json<{ bots: Bot[] }>().bots : response.json<Bot[]>();

    it(`${url} preserves last-good configuration during outages and leaves lean reads alone`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const fake = runtimeDouble();
      let bots = [row("shared"), row("second")];
      fake.runtime.listBots = async () => bots;
      const detail = vi.fn(async (id: string) => ({ ...row(id), ...configuration }));
      fake.runtime.botDetail = detail;
      const { app } = await createApp(config(), fake.runtime, { background: false });
      try {
        const headers = await login(app);
        const initial = await app.inject({ url, headers });
        expect(initial.statusCode).toBe(200);
        for (const bot of botsFrom(initial)) expect(bot).toMatchObject(configuration);

        // The runtime going down after the shared runtime read expires, which the bootstrap snapshot only holds briefly.
        vi.setSystemTime(Date.now() + 2000);
        bots = [...bots, row("never-detailed")].map((bot) => ({
          ...bot,
          activity: "disconnected",
          lastMessage: { text: "Current preview" },
        }));
        detail.mockImplementation(async () => {
          throw new Error("The runtime is disconnected");
        });
        // Repeat to prove a failed read never replaces the cached configuration.
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await app.inject({ url, headers });
          expect(response.statusCode).toBe(200);
          const result = botsFrom(response);
          expect(result).toHaveLength(3);
          for (const bot of result)
            expect(bot).toMatchObject({
              activity: "disconnected",
              lastMessage: { text: "Current preview" },
            });
          for (const bot of result.slice(0, 2)) expect(bot).toMatchObject(configuration);
          expect(result[2]).toEqual(JSON.parse(JSON.stringify(bots[2])));
        }
        detail.mockClear();
        const lean = await app.inject({ url: `${url}?roster=lean`, headers });
        expect(lean.statusCode).toBe(200);
        expect(botsFrom(lean)).toEqual(JSON.parse(JSON.stringify(bots)));
        expect(detail).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        await app.close();
      }
    });

    it(`${url} isolates profile failures and drops a bot deleted between reads`, async () => {
      const fake = runtimeDouble();
      const bots = [row("shared"), row("broken"), row("deleted")];
      fake.runtime.listBots = async () => bots;
      fake.runtime.botDetail = async (id) => ({ ...row(id), ...configuration });
      const { app } = await createApp(config(), fake.runtime, { background: false });
      try {
        const headers = await login(app);
        expect((await app.inject({ url, headers })).statusCode).toBe(200);
        fake.runtime.botDetail = async (id) => {
          if (id === "broken") throw new Error("profiles.describe failed");
          if (id === "deleted") throw new NotFound(assistantNotFoundMessage, "assistant_not_found");
          return { ...row(id), ...configuration, instructions: "Fresh instructions" };
        };
        const response = await app.inject({ url, headers });
        expect(response.statusCode).toBe(200);
        expect(botsFrom(response)).toEqual([
          { ...row("shared"), ...configuration, instructions: "Fresh instructions" },
          { ...row("broken"), ...configuration },
        ]);
      } finally {
        await app.close();
      }
    });

    it(`${url} retains configuration previously loaded through bot detail`, async () => {
      const fake = runtimeDouble();
      let bot = row("shared");
      fake.runtime.listBots = async () => [bot];
      fake.runtime.botDetail = async () => ({ ...bot, ...configuration });
      const { app } = await createApp(config(), fake.runtime, { background: false });
      try {
        const headers = await login(app);
        expect((await app.inject({ url: "/api/bots/shared", headers })).statusCode).toBe(200);
        bot = { ...bot, activity: "disconnected" };
        fake.runtime.botDetail = async () => {
          throw new Error("The runtime is disconnected");
        };
        const response = await app.inject({ url, headers });
        expect(response.statusCode).toBe(200);
        expect(botsFrom(response)).toEqual([{ ...bot, ...configuration }]);
      } finally {
        await app.close();
      }
    });
  }
});
describe("authentication and household state", () => {
  it("saves an avatar in household presentation and upgrades legacy mascot payloads", async () => {
    const fake = runtimeDouble();
    const { app } = await createApp(config(), fake.runtime, { background: false });
    try {
      const headers = await login(app);
      const put = (payload: Record<string, unknown>) =>
        app.inject({ method: "PUT", url: "/api/bots/shared/avatar", headers, payload });
      const shown = async () =>
        (await app.inject({ url: "/api/bootstrap", headers })).json().bots[0].avatar;
      const value: Avatar = {
        mode: "geometric",
        shape: "watering-can",
        color: "#FF9800",
        eyes: "round",
        accessory: "none",
        eyeWidth: 1.1,
      };
      const saved = await put(value);
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toEqual(value);
      expect(await shown()).toEqual(value);

      // An iOS build from before mascots were retired still saves one. It is kept as its shape,
      // and a Santa's retired skin color becomes the hat's red.
      const mascot = { mode: "mascot", color: "#F2B08B", eyes: "round", accessory: "glasses" };
      const hat = { ...mascot, mode: "geometric", shape: "santa-hat", color: "#FF263C" };
      const upgraded = await put({ ...mascot, family: "santa" });
      expect(upgraded.statusCode).toBe(200);
      expect(upgraded.json()).toEqual(hat);
      expect(await shown()).toEqual(hat);

      // Reading a mascot as its shape must not let a bad one past the avatar's own checks.
      const refused = async (payload: Record<string, unknown>, field: string) => {
        const response = await put(payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().details.map((detail: { path: string[] }) => detail.path)).toEqual([
          [field],
        ]);
      };
      await refused({ ...value, shape: "tesseract" }, "shape");
      await refused({ ...mascot, family: "santa", color: "red" }, "color");
      await refused({ ...mascot, family: "santa", eyes: "laser" }, "eyes");
      // Only a mascot an older client could have sent is read as a shape. Any other would save
      // the blob over the avatar that was there.
      await refused(mascot, "family");
      await refused({ ...mascot, family: "dragon" }, "family");
      await refused({ ...mascot, family: 7 }, "family");
      await refused({ ...mascot, family: "constructor" }, "family");
      await refused({ mode: "hologram" }, "mode");
      expect(await shown()).toEqual(hat);

      // Wisp avatars save cleanly through the route, strip stray geometric keys, and reject invalid fields.
      const wisp: Avatar = {
        mode: "wisp",
        variant: "orbit",
        color: "#5B6CFF",
        inkColor: "#FAF8F2",
        strokeStyle: "tapered",
        coreStyle: "soft",
        seed: 42,
        eyes: "spark",
        vibe: "calm",
      };
      const savedWisp = await put({ ...wisp, shape: "blob", headwear: "crown" });
      expect(savedWisp.statusCode).toBe(200);
      expect(savedWisp.json()).toEqual(wisp);
      expect(await shown()).toEqual(wisp);

      await refused({ ...wisp, eyes: "visor" }, "eyes");
      await refused({ ...wisp, seed: -1 }, "seed");
      await refused({ ...wisp, seed: 1000 }, "seed");
      await refused({ ...wisp, seed: 12.5 }, "seed");
      await refused({ ...wisp, inkColor: "charcoal" }, "inkColor");
      await refused({ ...wisp, variant: "spiral" }, "variant");
      expect(await shown()).toEqual(wisp);
    } finally {
      await app.close();
    }
  });

  it("fails closed for production bypass and absent production identity settings", () => {
    expect(() => loadConfig({ NODE_ENV: "production", LOCAL_DEV_AUTH: "true" })).toThrow(
      "Local development auth",
    );
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow("Production requires");
    expect(() => loadConfig({ HOST: "0.0.0.0", LOCAL_DEV_AUTH: "true" })).toThrow("loopback");
  });
  it("requires a session, matching Origin, and CSRF token on every non-public API route, including percent-encoded paths", async () => {
    const { app, routes } = await createApp(config(), runtimeDouble().runtime, {
      background: false,
    });
    try {
      const gated = routes.filter(
        ({ method, url }) =>
          url.startsWith("/api/") && method !== "HEAD" && !publicApiRoutes.includes(url),
      );
      expect(gated.length).toBeGreaterThan(50);
      for (const { method, url } of gated) {
        const concrete = url.replace(/:[^/]+/g, "x").replace("*", "x");
        // Fastify decodes "%61" before routing, so the encoded form must reach the same gate.
        for (const path of [
          concrete,
          concrete.replace("/api/", "/%61pi/"),
          concrete.replace("/api/", "/%61%70%69/"),
        ]) {
          const response = await app.inject({
            method: method as "GET",
            url: path,
            headers: { origin: "https://attacker.invalid" },
          });
          expect({ method, path, status: response.statusCode }).toEqual({
            method,
            path,
            status: 401,
          });
        }
      }
      // The built client's static wildcard also matches unknown API paths.
      for (const path of ["/api/no-such-route", "/%61pi/no-such-route"])
        expect((await app.inject(path)).statusCode).toBe(401);
      // A signed-in browser needs its CSRF token and matching Origin on every write route.
      const { "x-csrf-token": csrf, ...cookieOnly } = await login(app);
      expect(csrf).toBeTruthy();
      const writeRoutes = gated.filter(
        ({ method, url }) =>
          method !== "GET" && method !== "OPTIONS" && !selfAuthenticatedRoutes.includes(url),
      );
      expect(writeRoutes.length).toBeGreaterThan(50);
      for (const { method, url } of writeRoutes) {
        const concrete = url.replace(/:[^/]+/g, "x").replace("*", "x");
        for (const [label, headers] of [
          ["missing CSRF", cookieOnly],
          ["wrong CSRF", { ...cookieOnly, "x-csrf-token": `${csrf}-wrong` }],
          ["missing Origin", { cookie: cookieOnly.cookie, "x-csrf-token": csrf }],
          [
            "foreign Origin",
            { ...cookieOnly, "x-csrf-token": csrf, origin: "https://attacker.invalid" },
          ],
        ] as const) {
          const response = await app.inject({
            method: method as "POST",
            url: concrete,
            headers,
          });
          expect({ method, concrete, label, status: response.statusCode }).toEqual({
            method,
            concrete,
            label,
            status: 403,
          });
        }
      }
      for (const headers of [
        cookieOnly,
        { ...cookieOnly, "x-csrf-token": csrf, origin: "https://attacker.invalid" },
      ])
        expect(
          (await app.inject({ method: "POST", url: "/%61pi/bots/shared/stop", headers }))
            .statusCode,
        ).toBe(403);
      expect(
        (
          await app.inject({
            url: "/api/bootstrap",
            headers: { ...cookieOnly, "x-csrf-token": csrf },
          })
        ).headers["cache-control"],
      ).toBe("no-store");
    } finally {
      await app.close();
    }
  });
  it("verifies exact allowed email and verified Google identity", async () => {
    let email = "family@example.test",
      verified = false;
    const c = loadConfig({
      GOOGLE_CLIENT_ID: "test",
      HOUSEHOLD_EMAILS: "family@example.test",
      APP_DATABASE: ":memory:",
    });
    const { app } = await createApp(c, runtimeDouble().runtime, {
      background: false,
      verifyGoogle: async () => ({
        sub: "subject",
        email,
        email_verified: verified,
        name: "Family",
      }),
    });
    const signIn = () =>
      app.inject({
        method: "POST",
        url: "/api/auth/google",
        headers: { origin },
        payload: { credential: "test" },
      });
    expect((await signIn()).statusCode).toBe(403);
    verified = true;
    email = "family@example.test.attacker.example";
    expect((await signIn()).statusCode).toBe(403);
    email = "FAMILY@example.test";
    expect((await signIn()).statusCode).toBe(200);
    await app.close();
  });
  it("lists a private assistant, with its latest reply, only for its owner", async () => {
    const fake = runtimeDouble();
    const lastMessage = { text: "Your private reply", at: "2026-10-08T12:00:00.000Z" };
    fake.runtime.listBots = async () => [
      { id: "shared", name: "Shared", model: "test", shared: true, activity: "idle", lastMessage },
      { id: "mine", name: "Mine", model: "test", shared: false, activity: "idle", lastMessage },
    ];
    const { app, store } = await createApp(config(), fake.runtime, { background: false });
    const one = await login(app),
      two = await login(app, "two");
    const ownerId = (await app.inject({ url: "/api/bootstrap", headers: one })).json().user.id;
    store.presentations.savePresentation("mine", { shared: false, ownerId });
    for (const url of ["/api/bootstrap", "/api/bots"]) {
      const bots = (response: { json(): { bots?: unknown[] } | unknown[] }) => {
        const value = response.json();
        return (Array.isArray(value) ? value : value.bots) as {
          id: string;
          lastMessage?: unknown;
        }[];
      };
      const theirs = bots(await app.inject({ url, headers: two }));
      expect(theirs.map((bot) => bot.id)).toEqual(["shared"]);
      expect(theirs[0]!.lastMessage).toEqual(lastMessage);
      expect(
        bots(await app.inject({ url, headers: one })).find((bot) => bot.id === "mine")?.lastMessage,
      ).toEqual(lastMessage);
    }
    await app.close();
  });
  it("marks a chat unread when its latest message is newer than this person's last read", async () => {
    const fake = runtimeDouble();
    const at = "2026-10-08T12:00:00.000Z";
    fake.runtime.listBots = async () => [
      {
        id: "shared",
        name: "Shared",
        model: "test",
        shared: true,
        activity: "idle",
        lastMessage: { text: "Reply", at },
      },
      {
        id: "quiet",
        name: "Quiet",
        model: "test",
        shared: true,
        activity: "idle",
        lastMessage: { text: "Reply", at },
      },
    ];
    const { app, store } = await createApp(config(), fake.runtime, { background: false });
    const one = await login(app),
      two = await login(app, "two");
    const id = async (headers: Record<string, string>) =>
      (await app.inject({ url: "/api/bootstrap", headers })).json().user.id as string;
    const [first, second] = [await id(one), await id(two)];
    store.notifications.chatPresence(first, "shared", "phone", "left", Date.parse(at) - 1);
    store.notifications.chatPresence(second, "shared", "phone", "left", Date.parse(at) + 1);
    for (const url of ["/api/bootstrap?roster=lean", "/api/bots"]) {
      const unread = async (headers: Record<string, string>) => {
        const value = (await app.inject({ url, headers })).json();
        return Object.fromEntries(
          (Array.isArray(value) ? value : value.bots).map(
            (bot: { id: string; unread?: boolean }) => [bot.id, !!bot.unread],
          ),
        );
      };
      // A chat never opened stays unmarked, so a new member's home starts quiet.
      expect(await unread(one)).toEqual({ shared: true, quiet: false });
      expect(await unread(two)).toEqual({ shared: false, quiet: false });
    }
    await app.close();
  });
  it("windows conversation history only when the web client asks", async () => {
    const fake = runtimeDouble();
    const conversation = await fake.runtime.conversation("shared");
    const messages = Array.from({ length: 30 }, (_, turn) => [
      { id: `p${turn}`, role: "user" as const, text: `Prompt ${turn}` },
      { id: `a${turn}`, role: "assistant" as const, text: `Reply ${turn}` },
    ]).flat();
    fake.runtime.conversation = async () => ({ ...conversation, messages });
    const { app } = await createApp(config(), fake.runtime, { background: false });
    const one = await login(app);
    const read = async (query = "") =>
      (await app.inject({ url: `/api/bots/shared/conversation${query}`, headers: one })).json();
    const native = await read();
    expect(native.messages).toHaveLength(60);
    expect(native).not.toHaveProperty("earlier");
    const page = await read("?turns=20");
    expect(page.messages[0].id).toBe("p10");
    expect(page.earlier).toBe(20);
    const extended = await read("?start=p10&turns=20");
    expect(extended.messages[0].id).toBe("p0");
    expect(extended.earlier).toBe(0);
    // An earlier page: only the turns before a message the client holds.
    const before = await read("?before=p10&turns=2");
    expect(before.messages.map((message: Message) => message.id)).toEqual(["p8", "a8", "p9", "a9"]);
    expect(before).toMatchObject({ before: "p10", earlier: 16 });
    // Without a size, an earlier page is a whole page, never an empty one.
    const page10 = await read("?before=p10");
    expect(page10.messages.map((message: Message) => message.id)).toEqual(
      Array.from({ length: 10 }, (_, n) => [`p${n}`, `a${n}`]).flat(),
    );
    expect(page10).toMatchObject({ before: "p10", earlier: 0 });
    expect(
      (await app.inject({ url: "/api/bots/shared/conversation?turns=-1", headers: one }))
        .statusCode,
    ).toBe(400);
    const both = await app.inject({
      url: "/api/bots/shared/conversation?start=p1&before=p10",
      headers: one,
    });
    expect(both.statusCode).toBe(400);
    expect(both.json().details).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("from a start or before a message, not both"),
      }),
    ]);
    await app.close();
  });
  it("sends signed file references only for the window and lists earlier ones on demand", async () => {
    const fake = runtimeDouble();
    const conversation = await fake.runtime.conversation("shared");
    const file = (n: number) => ({
      id: `f${n}`,
      name: `file-${n}.txt`,
      mime: "text/plain",
      url: `/api/files/f${n}`,
    });
    const messages = Array.from({ length: 30 }, (_, turn) => [
      {
        id: `p${turn}`,
        role: "user" as const,
        text: `Prompt ${turn}`,
        ...(turn === 2 ? { files: [file(2)] } : {}),
      },
      // The newest reply passes along a file first shared in an early turn.
      {
        id: `a${turn}`,
        role: "assistant" as const,
        text: `Reply ${turn}`,
        files: turn === 29 ? [file(turn), file(0)] : [file(turn)],
      },
    ]).flat();
    const files = messages.flatMap((message) => message.files ?? []);
    fake.runtime.conversation = async () => ({ ...conversation, messages, files });
    const { app } = await createApp(config(), fake.runtime, { background: false });
    const one = await login(app);
    const read = async (url: string) => (await app.inject({ url, headers: one })).json();
    // The native app reads the whole history and keeps every reference.
    expect((await read("/api/bots/shared/conversation")).files).toEqual(files);
    const page = await read("/api/bots/shared/conversation?turns=20");
    const ids = (list: { id: string }[]) => [...new Set(list.map((item) => item.id))];
    expect(ids(page.files)).toEqual(["f0", ...Array.from({ length: 20 }, (_, n) => `f${n + 10}`)]);
    // Earlier turns hold f1 to f9 and the user's f2; f0 is also in the window.
    expect(page.earlierFiles).toBe(9);
    const earlier = await read("/api/bots/shared/files?before=p10");
    expect(earlier.messages.map((message: { id: string }) => message.id)).toEqual([
      "a0",
      "a1",
      "p2",
      "a2",
      ...Array.from({ length: 7 }, (_, n) => `a${n + 3}`),
    ]);
    expect(earlier.messages[2]).toEqual({ id: "p2", role: "user", files: [file(2)] });
    // A window start that left the history lists every file-bearing message.
    expect((await read("/api/bots/shared/files?before=gone")).messages).toHaveLength(31);
    expect((await read("/api/bots/shared/conversation?start=p0")).earlierFiles).toBe(0);
    await app.close();
  });
  it("answers a window the runtime already cut exactly as it answers its own cut", async () => {
    const fake = runtimeDouble();
    const conversation = await fake.runtime.conversation("shared");
    const file = (n: number) => ({
      id: `f${n}`,
      name: `file-${n}.txt`,
      mime: "text/plain",
      url: `/api/files/f${n}`,
    });
    const messages: Message[] = Array.from({ length: 30 }, (_, turn) => [
      {
        id: `p${turn}`,
        role: "user" as const,
        text: `Prompt ${turn}`,
        ...(turn === 2 ? { files: [file(2)] } : {}),
      },
      {
        id: `a${turn}`,
        role: "assistant" as const,
        text: `Reply ${turn}`,
        ...(turn % 3 === 0 ? { files: turn === 27 ? [file(turn), file(0)] : [file(turn)] } : {}),
      },
    ]).flat();
    // The runtime's cut, as historyWindow makes it.
    const cut = (window: NonNullable<ConversationOptions["window"]>) => {
      const { earlier } = historyWindow(messages, {
        ...((window.before ?? window.start) ? { start: window.before ?? window.start } : {}),
        ...(window.turns !== undefined ? { turns: window.turns } : {}),
      });
      // A page before a message ends there, and says so, even when it reaches the first turn.
      const end = window.before
        ? messages.findIndex((message) => message.id === window.before)
        : -1;
      if (!earlier && end < 0) return undefined;
      const kept = new Set<number>();
      let prompt: number | undefined;
      messages.slice(0, earlier).forEach((message, index) => {
        if (message.role === "user") prompt = index;
        if (message.files?.length) {
          kept.add(index);
          if (message.role === "assistant" && prompt !== undefined) kept.add(prompt);
        }
      });
      // A start inside a turn keeps the prompt its replies answer.
      if (messages[earlier]!.role !== "user" && prompt !== undefined) kept.add(prompt);
      return {
        earlier,
        context: [...kept].sort((a, b) => a - b).map((index) => messages[index]!),
        end: end < 0 ? messages.length : end,
        ...(end >= 0 ? { before: window.before } : {}),
      };
    };
    const full = {
      ...conversation,
      messages,
      files: messages.flatMap((message) => message.files ?? []),
    };
    const answers = async (runtime: Runtime) => {
      const { app } = await createApp(config(), runtime, { background: false });
      const one = await login(app);
      const bodies = [];
      for (const query of [
        "?turns=20",
        "?start=p10&turns=20",
        "?start=p15",
        "?start=a12",
        "?turns=40",
        "?start=gone",
        "?before=p15&turns=5",
        "?before=a12&turns=3",
        "?before=p2&turns=20",
        "?before=gone&turns=5",
      ])
        bodies.push(
          (await app.inject({ url: `/api/bots/shared/conversation${query}`, headers: one })).json(),
        );
      // Earlier files read a window too, and list the same files.
      for (const query of ["?before=p10", "?before=a12", "?before=gone", ""])
        bodies.push(
          (await app.inject({ url: `/api/bots/shared/files${query}`, headers: one })).json(),
        );
      await app.close();
      return bodies;
    };
    fake.runtime.conversation = async () => full;
    const ownCut = await answers(fake.runtime);
    let windows = 0;
    fake.runtime.conversation = async (_botId, options) => {
      const window = options?.window && cut(options.window);
      if (!window) return full;
      windows++;
      const { end, ...cutWindow } = window;
      const shown = messages.slice(window.earlier, end);
      return {
        ...conversation,
        messages: shown,
        window: cutWindow,
        files: [...window.context, ...shown].flatMap((message) => message.files ?? []),
      };
    };
    expect(await answers(fake.runtime)).toEqual(ownCut);
    expect(windows).toBe(12);
    expect(ownCut[0].earlierFiles).toBeGreaterThan(0);
    const ids = (body: { messages: Message[] }) => body.messages.map((message) => message.id);
    // Only the turns before the message: the client holds it and everything after.
    expect(ownCut[6]).toMatchObject({ before: "p15", earlier: 20 });
    expect(ids(ownCut[6])).toEqual([
      "p10",
      "a10",
      "p11",
      "a11",
      "p12",
      "a12",
      "p13",
      "a13",
      "p14",
      "a14",
    ]);
    // Its own files, and those only earlier messages carry: a0's f0, which a27 passes on, the client may not hold yet.
    expect(ownCut[6].files.map((file: { id: string }) => file.id)).toEqual(["f12"]);
    expect(ownCut[6].earlierFiles).toBe(5);
    expect(ids(ownCut[7])).toEqual(["p10", "a10", "p11", "a11", "p12"]);
    expect(ownCut[7]).toMatchObject({ before: "a12", earlier: 20 });
    expect(ownCut[8]).toMatchObject({ before: "p2", earlier: 0, earlierFiles: 0 });
    // f0 once, though the whole history carries it twice.
    expect(ownCut[8].files.map((file: { id: string }) => file.id)).toEqual(["f0"]);
    expect(ids(ownCut[8])).toEqual(["p0", "a0", "p1", "a1"]);
    // A message the history lost: the latest page, which says it is not a page before anything.
    expect(ownCut[9]).not.toHaveProperty("before");
    expect(ids(ownCut[9])).toEqual(ids(ownCut[0]));
    expect(ownCut[10].messages.length).toBeGreaterThan(0);
  });
  it("keeps personal drafts and read positions separate while bots stay shared", async () => {
    const { app } = await createApp(config(), runtimeDouble().runtime, {
      background: false,
    });
    const one = await login(app),
      two = await login(app, "two");
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/bots/shared/draft",
          headers: one,
          payload: { text: "Unsent", attachments: [] },
        })
      ).statusCode,
    ).toBe(200);
    expect((await app.inject({ url: "/api/bots/shared/draft", headers: two })).json()).toBe(null);
    expect((await app.inject({ url: "/api/bots/shared/draft", headers: one })).json().text).toBe(
      "Unsent",
    );
    const position = await app.inject({
      method: "PUT",
      url: "/api/bots/shared/read-position",
      headers: one,
      payload: { messageId: "earlier-answer" },
    });
    expect(position.statusCode).toBe(200);
    expect(position.json()).toEqual({ messageId: "earlier-answer" });
    expect(
      (await app.inject({ url: "/api/bots/shared/conversation", headers: one })).json()
        .readPosition,
    ).toEqual({ messageId: "earlier-answer" });
    expect((await app.inject({ url: "/api/bots/shared/read-position", headers: two })).json()).toBe(
      null,
    );
    expect((await app.inject({ url: "/api/bootstrap", headers: two })).json().bots[0].shared).toBe(
      true,
    );
    await app.close();
  });
});
describe("safe admission, steering, and approvals", () => {
  it.each(["a runtime restart", "a stopped task terminal event"])(
    "keeps interruption review retryable after %s with canonical admission",
    async () => {
      const fake = runtimeDouble();
      fake.runtime.canonicalSubmit = async () => true;
      fake.runtime.conversation = vi.fn().mockRejectedValue(new Error("Unexpected read"));
      fake.runtime.submit = vi.fn(async (input) => {
        if (!input.reviewedInterruption)
          throw Object.assign(new Error("Review"), {
            code: "interruption_pending",
            statusCode: 409,
          });
        return { requestId: input.requestId, status: "accepted" as const, runId: "run" };
      });
      const { app, store } = await createApp(config(), fake.runtime, { background: false });
      const headers = await login(app),
        payload = { requestId: randomUUID(), text: "Continue" };
      const first = await app.inject({
        method: "POST",
        url: "/api/bots/shared/messages",
        headers,
        payload,
      });
      expect(first.statusCode).toBe(409);
      expect(first.json().error).toBe(
        "Review the interrupted task before starting another message.",
      );
      const sent = await app.inject({
        method: "POST",
        url: "/api/bots/shared/messages",
        headers,
        payload: { ...payload, reviewedInterruption: true },
      });
      expect(sent.json().status).toBe("accepted");
      expect(fake.runtime.conversation).not.toHaveBeenCalled();
      expect(
        store.notifications.recipients({
          id: "event",
          botId: "shared",
          runId: "run",
          kind: "completed",
          title: "Done",
          occurredAt: "",
        }),
      ).toEqual(["local-one"]);
      await app.close();
    },
  );
  it("recognizes an interruption rejection by its recorded reason, and legacy rows by their sentence", async () => {
    const fake = runtimeDouble();
    fake.runtime.canonicalSubmit = async () => true;
    fake.runtime.submit = vi.fn(async (input) => {
      if (!input.reviewedInterruption)
        throw Object.assign(new Error("Review"), { code: "interruption_pending", statusCode: 409 });
      return { requestId: input.requestId, status: "accepted" as const, runId: "run" };
    });
    const { app, store } = await createApp(config(), fake.runtime, { background: false });
    const headers = await login(app);
    const send = (payload: { requestId: string; text: string; reviewedInterruption?: boolean }) =>
      app.inject({ method: "POST", url: "/api/bots/shared/messages", headers, payload });
    const current = { requestId: randomUUID(), text: "Continue" };
    expect((await send(current)).statusCode).toBe(409);
    expect(store.submissions.submission(current.requestId)).toMatchObject({
      reason: "interruption_pending",
      receipt: { status: "rejected" },
    });
    expect(store.submissions.submission(current.requestId)!.receipt).not.toHaveProperty("reason");
    expect((await send(current)).statusCode).toBe(409);
    expect(fake.runtime.submit).toHaveBeenCalledTimes(1);
    // A row stored before reasons were recorded carries only the sentence.
    const legacy = { requestId: randomUUID(), text: "Older" };
    store.submissions.intent({
      ...legacy,
      attachments: [],
      botId: "shared",
      senderId: "local-one",
    });
    store.submissions.receipt({
      requestId: legacy.requestId,
      status: "rejected",
      message: "Review the interrupted task before starting another message.",
    });
    expect((await send(legacy)).json().error).toBe(
      "Review the interrupted task before starting another message.",
    );
    expect(fake.runtime.submit).toHaveBeenCalledTimes(1);
    expect((await send({ ...legacy, reviewedInterruption: true })).json().status).toBe("accepted");
    // Another rejection is returned as recorded, never mistaken for an interruption.
    const other = { requestId: randomUUID(), text: "Image" };
    store.submissions.intent({ ...other, attachments: [], botId: "shared", senderId: "local-one" });
    store.submissions.receipt({
      requestId: other.requestId,
      status: "rejected",
      message: "Images cannot be added while the runtime is working.",
    });
    expect((await send(other)).json()).toEqual({
      requestId: other.requestId,
      status: "rejected",
      message: "Images cannot be added while the runtime is working.",
    });
    await app.close();
  });
  it("forwards a request once, rejects reused IDs with changed content, and persists uncertain intent across app restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-interface-"));
    const path = join(dir, "app.sqlite");
    const c = { ...config(), database: path };
    const fake = runtimeDouble();
    fake.unknown = true;
    let result = await createApp(c, fake.runtime, { background: false });
    const headers = await login(result.app);
    const requestId = randomUUID(),
      payload = { requestId, text: "Do the thing", attachments: [] };
    const submit = () =>
      result.app.inject({
        method: "POST",
        url: "/api/bots/shared/messages",
        headers,
        payload,
      });
    expect((await submit()).json().status).toBe("uncertain");
    expect((await submit()).json().status).toBe("uncertain");
    expect(fake.calls).toBe(1);
    // The code tells a client that another tab or device already sent under this ID.
    const changed = await result.app.inject({
      method: "POST",
      url: "/api/bots/shared/messages",
      headers,
      payload: { ...payload, text: "Changed" },
    });
    expect([changed.statusCode, changed.json().code]).toEqual([409, "submission_conflict"]);
    await result.app.close();
    result = await createApp(c, fake.runtime, { background: false });
    expect((await submit()).json().status).toBe("uncertain");
    expect(fake.calls).toBe(1);
    await result.app.close();
    rmSync(dir, { recursive: true });
  });
  it("defaults active work to steering and records both task participants", async () => {
    const fake = runtimeDouble();
    const { app, store } = await createApp(config(), fake.runtime, {
      background: false,
    });
    const one = await login(app),
      two = await login(app, "two");
    await app.inject({
      method: "POST",
      url: "/api/bots/shared/messages",
      headers: one,
      payload: { requestId: randomUUID(), text: "Start" },
    });
    fake.activity = "working";
    await app.inject({
      method: "POST",
      url: "/api/bots/shared/messages",
      headers: two,
      payload: { requestId: randomUUID(), text: "Use blue" },
    });
    expect(fake.calls).toBe(1);
    expect(fake.steers).toBe(1);
    expect(
      store.notifications.recipients({
        id: "event",
        botId: "shared",
        runId: "run",
        kind: "completed",
        title: "Done",
        occurredAt: "",
      }),
    ).toEqual(["local-one", "local-two"]);
    await app.close();
  });
  it("explains unavailable runtime capabilities instead of accepting a fake operation", async () => {
    const fake = runtimeDouble();
    fake.capabilities.skills = {
      supported: false,
      reason: "This revision has no skill configuration API",
    };
    const { app } = await createApp(config(), fake.runtime, {
      background: false,
    });
    const headers = await login(app);
    const result = await app.inject({
      method: "PUT",
      url: "/api/bots/shared/skills",
      headers,
      payload: { ids: [] },
    });
    expect(result.statusCode).toBe(409);
    expect(result.json().error).toContain("no skill configuration");
    await app.close();
  });
});
it("invalidates an active session when its identity is removed from the allowlist", async () => {
  const c = loadConfig({
    GOOGLE_CLIENT_ID: "test",
    HOUSEHOLD_EMAILS: "family@example.test",
    APP_DATABASE: ":memory:",
  });
  const { app } = await createApp(c, runtimeDouble().runtime, {
    background: false,
    verifyGoogle: async () => ({
      sub: "subject",
      email: "family@example.test",
      email_verified: true,
      name: "Family",
    }),
  });
  const result = await app.inject({
    method: "POST",
    url: "/api/auth/google",
    headers: { origin },
    payload: { credential: "test" },
  });
  const headers = {
    cookie: result.cookies[0]!.name + "=" + result.cookies[0]!.value,
  };
  expect((await app.inject({ url: "/api/bootstrap", headers })).statusCode).toBe(200);
  c.householdEmails = [];
  expect((await app.inject({ url: "/api/bootstrap", headers })).statusCode).toBe(401);
  await app.close();
});
it("requires review acknowledgement before starting new work after interruption", async () => {
  const fake = runtimeDouble();
  fake.activity = "interrupted";
  const { app } = await createApp(config(), fake.runtime, {
    background: false,
  });
  const headers = await login(app),
    payload = { requestId: randomUUID(), text: "Restart after review" };
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/bots/shared/messages",
        headers,
        payload,
      })
    ).statusCode,
  ).toBe(409);
  expect(fake.calls).toBe(0);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/bots/shared/messages",
        headers,
        payload: { ...payload, reviewedInterruption: true },
      })
    ).json().status,
  ).toBe("accepted");
  await app.close();
});
it("reconciles a client-only pending ID and preserves uncertainty when the runtime is unavailable", async () => {
  const fake = runtimeDouble();
  const { app } = await createApp(config(), fake.runtime, {
    background: false,
  });
  const headers = await login(app),
    requestId = randomUUID();
  const query = () => app.inject({ url: `/api/submissions/${requestId}`, headers });
  expect((await query()).json().status).toBe("uncertain");
  fake.runtime.lookupSubmission = async () => ({
    requestId,
    status: "accepted",
    runId: "run",
  });
  expect((await query()).json().status).toBe("accepted");
  fake.runtime.lookupSubmission = async () => {
    throw new Error("Offline");
  };
  expect((await query()).json().status).toBe("uncertain");
  await app.close();
});
it("scopes canonical row attribution by bot because each assistant's history can reuse row IDs", () => {
  const store = new Store(":memory:");
  store.accounts.user({ id: "one", name: "One", email: "one@example.test" });
  store.accounts.user({ id: "two", name: "Two", email: "two@example.test" });
  for (const [botId, senderId] of [
    ["first", "one"],
    ["second", "two"],
  ] as const) {
    const requestId = randomUUID();
    store.submissions.intent({
      botId,
      senderId,
      requestId,
      text: "Synthetic",
      attachments: [],
    });
    store.submissions.receipt({ requestId, status: "accepted", messageId: "1" });
  }
  expect(store.submissions.submissionForMessage("first", "1")?.input.senderId).toBe("one");
  expect(store.submissions.submissionForMessage("second", "1")?.input.senderId).toBe("two");
  store.close();
});
it("requires an explicit review and durable idempotency before retrying the same uncertain message", async () => {
  const fake = runtimeDouble();
  fake.unknown = true;
  const { app } = await createApp(config(), fake.runtime, {
    background: false,
  });
  const headers = await login(app),
    payload = { requestId: randomUUID(), text: "Uncertain original" };
  const submit = (reviewedUncertain = false) =>
    app.inject({
      method: "POST",
      url: "/api/bots/shared/messages",
      headers,
      payload: { ...payload, reviewedUncertain },
    });
  await submit();
  await submit();
  expect(fake.calls).toBe(1);
  fake.capabilities.idempotency.supported = false;
  expect((await submit(true)).statusCode).toBe(409);
  expect(fake.calls).toBe(1);
  fake.capabilities.idempotency.supported = true;
  await submit(true);
  expect(fake.calls).toBe(2);
  await app.close();
});
it("accepts long signed file identifiers in uploads, drafts, and authenticated downloads", async () => {
  const { app } = await createApp(config(), runtimeDouble().runtime, {
    background: false,
  });
  const headers = await login(app),
    fileId = "a".repeat(500) + "." + "b".repeat(43),
    attachment = { id: fileId, name: "proof.txt", mime: "text/plain" };
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/bots/shared/draft",
        headers,
        payload: { text: "Draft", attachments: [attachment] },
      })
    ).statusCode,
  ).toBe(200);
  expect((await app.inject({ url: `/api/files/${fileId}`, headers })).statusCode).toBe(200);
  await app.close();
});
it("keeps a draft's attachment signed with the app's own key, and refuses an identifier of no known shape by field", async () => {
  const { app } = await createApp(config(), runtimeDouble().runtime, { background: false });
  const headers = await login(app);
  const save = (id: string) =>
    app.inject({
      method: "PUT",
      url: "/api/bots/shared/draft",
      headers,
      payload: { text: "Draft", attachments: [{ id, name: "photo.webp", mime: "image/webp" }] },
    });
  const signed = testFiles().signFile({
    path: "/staged/photo.webp",
    name: "photo.webp",
    mime: "image/webp",
    botId: "shared",
    kind: "upload",
    version: 1,
  }).id;
  expect(signed.split(".")).toHaveLength(4);
  const kept = await save(signed);
  expect(kept.statusCode).toBe(200);
  expect(kept.json().attachments[0].id).toBe(signed);
  // The wrong number of parts, a v2 identifier missing its signature, an unknown version prefix, and a character outside base64url.
  for (const id of [
    "onlyonepart",
    "v2.key.body",
    "v3.key.body.signature",
    "a.b.c",
    "v2.key.body.sig.extra",
    "v2.key.bo dy.sig",
    "",
  ]) {
    const refused = await save(id);
    expect([id, refused.statusCode, refused.json().details[0].path]).toEqual([
      id,
      400,
      ["attachments", 0, "id"],
    ]);
  }
  await app.close();
});
it("streams downloads under the shared cap and explains a file that is too large", async () => {
  const fake = runtimeDouble();
  const limits: number[] = [];
  fake.runtime.download = async (_id, maxBytes) => {
    limits.push(maxBytes);
    if (limits.length > 1)
      throw Object.assign(new Error("huge.zip is larger than 100 MB, the most this app opens."), {
        statusCode: 502,
        code: "file_too_large",
        expose: true,
      });
    return {
      name: "notes.txt",
      mime: "text/plain",
      size: 11,
      body: new Blob(["hello ", "world"]).stream(),
    };
  };
  const { app } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    fake.runtime,
    { background: false },
  );
  const headers = await login(app);
  const file = await app.inject({ url: "/api/files/a.b", headers });
  expect([file.statusCode, file.body, file.headers["content-length"]]).toEqual([
    200,
    "hello world",
    "11",
  ]);
  // A file id is signed over a path, so one overwritten later must never come from a browser cache.
  expect(file.headers["cache-control"]).toBe("no-store");
  const tooLarge = await app.inject({ url: "/api/files/a.b", headers });
  expect(tooLarge.statusCode).toBe(502);
  expect(tooLarge.json()).toMatchObject({
    code: "file_too_large",
    error: "huge.zip is larger than 100 MB, the most this app opens.",
  });
  expect(limits).toEqual([MAX_DOWNLOAD_BYTES, MAX_DOWNLOAD_BYTES]);
  await app.close();
});
it("answers HEAD without reading the file and reports a stream that fails before its first byte", async () => {
  const fake = runtimeDouble();
  const cancel = vi.fn();
  let fail = false;
  fake.runtime.download = async () => ({
    name: "notes.txt",
    mime: "text/plain",
    size: 5,
    body: new ReadableStream({
      pull: (controller) =>
        fail
          ? controller.error(
              Object.assign(
                new Error("notes.txt is larger than 100 MB, the most this app opens."),
                { statusCode: 502, code: "file_too_large", expose: true },
              ),
            )
          : new Promise(() => {}),
      cancel,
    }),
  });
  const { app } = await createApp(config(), fake.runtime, { background: false });
  const headers = await login(app);
  // The response returns either way; the stalled runtime read must also be cancelled.
  const head = await app.inject({ method: "HEAD", url: "/api/files/a.b", headers });
  expect([head.statusCode, head.headers["content-length"], head.body]).toEqual([200, "5", ""]);
  expect(cancel.mock.calls).toEqual([[undefined]]);
  fail = true;
  const failed = await app.inject({ url: "/api/files/a.b", headers });
  expect([
    failed.statusCode,
    failed.headers["content-type"],
    failed.headers["content-disposition"],
  ]).toEqual([502, "application/json; charset=utf-8", undefined]);
  expect(failed.json()).toMatchObject({
    code: "file_too_large",
    error: "notes.txt is larger than 100 MB, the most this app opens.",
  });
  await app.close();
});
it("preserves a native model confirmation request until the user explicitly confirms", async () => {
  const fake = runtimeDouble();
  fake.runtime.saveBot = async (input, id = "new") => {
    if (!input.confirmModel)
      throw Object.assign(new Error("Confirm this model selection."), {
        statusCode: 409,
        code: "MODEL_CONFIRMATION_REQUIRED",
        confirmRequired: true,
      });
    return { ...input, id, activity: "idle" };
  };
  const { app } = await createApp(config(), fake.runtime, {
    background: false,
  });
  const headers = await login(app),
    payload = {
      name: "Shared",
      instructions: "Safe synthetic instructions",
      provider: "existing",
      model: "selected",
      shared: true,
    };
  const first = await app.inject({
    method: "PATCH",
    url: "/api/bots/shared",
    headers,
    payload,
  });
  expect(first.statusCode).toBe(409);
  expect(first.json()).toMatchObject({
    confirmRequired: true,
    code: "MODEL_CONFIRMATION_REQUIRED",
  });
  expect(
    (
      await app.inject({
        method: "PATCH",
        url: "/api/bots/shared",
        headers,
        payload: { ...payload, confirmModel: true },
      })
    ).statusCode,
  ).toBe(200);
  await app.close();
});
it("answers live clarification requests and directs credential requests to the official interface", async () => {
  const fake = runtimeDouble();
  const original = fake.runtime.conversation;
  fake.runtime.conversation = async (botId) => ({
    ...(await original(botId)),
    attention: [
      {
        id: "clarify",
        kind: "clarify",
        title: "Question",
        detail: "Choose a color",
        questions: [{ id: "color", prompt: "Color?" }],
      },
      {
        id: "credential",
        kind: "official",
        title: "Provider sign-in",
        detail: "Use the provider's official sign-in",
      },
    ],
  });
  let answered = false;
  fake.runtime.answerRequest = async () => {
    answered = true;
  };
  const { app } = await createApp(config(), fake.runtime, {
    background: false,
  });
  const headers = await login(app);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/bots/shared/requests/credential",
        headers,
        payload: { answers: { secret: "do not forward" } },
      })
    ).statusCode,
  ).toBe(409);
  expect(answered).toBe(false);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/bots/shared/requests/clarify",
        headers,
        payload: { answers: { color: "Blue" } },
      })
    ).statusCode,
  ).toBe(200);
  expect(answered).toBe(true);
  await app.close();
});
it("logs out and invalidates the server session immediately", async () => {
  const { app } = await createApp(config(), runtimeDouble().runtime, {
    background: false,
  });
  const headers = await login(app);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/auth/logout",
        headers,
        payload: {},
      })
    ).statusCode,
  ).toBe(200);
  expect((await app.inject({ url: "/api/bootstrap", headers })).statusCode).toBe(401);
  await app.close();
});
it("requires production identity and HTTPS on any public listener or origin, even when NODE_ENV is development", () => {
  expect(() => loadConfig({ NODE_ENV: "development", HOST: "0.0.0.0" })).toThrow(
    "Production requires",
  );
  expect(() =>
    loadConfig({
      NODE_ENV: "development",
      APP_ORIGIN: "http://public.example.test",
    }),
  ).toThrow("Production requires");
  const configured = loadConfig({
    NODE_ENV: "development",
    HOST: "0.0.0.0",
    APP_ORIGIN: "https://public.example.test",
    GOOGLE_CLIENT_ID: "configured",
    HOUSEHOLD_EMAILS: "family@example.test",
  });
  expect(configured.production).toBe(true);
});

describe("submission records", () => {
  // Two requests with one ID can both pass the route's check before either is recorded; the store decides.
  it("refuses a request ID reused for other content with the code clients follow", () => {
    const store = new Store(":memory:");
    try {
      store.accounts.user({ id: "local-one", name: "One", email: "one@example.test" });
      const input: Submission = {
        requestId: randomUUID(),
        botId: "shared",
        senderId: "local-one",
        text: "A",
        attachments: [],
      };
      expect(store.submissions.intent(input).created).toBe(true);
      expect(store.submissions.intent(input).created).toBe(false);
      expect(() => store.submissions.intent({ ...input, text: "B" })).toThrow(
        expect.objectContaining({ statusCode: 409, code: "submission_conflict" }),
      );
    } finally {
      store.close();
    }
  });
});

describe("form keys", () => {
  // A form's request ID is derived from this key, so it must be private to its person, the same on
  // every device, and stable across restarts, or a second device would send the answers again.
  it("gives each person a private key that stays the same across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "form-key-"));
    const path = join(dir, "app.db");
    try {
      let store = new Store(path);
      for (const id of ["one", "two"])
        store.accounts.user({ id, name: id, email: `${id}@example.test` });
      const one = store.accounts.formKey("one"),
        two = store.accounts.formKey("two");
      expect(one).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(two).not.toBe(one);
      expect(store.accounts.formKey("one")).toBe(one);
      store.close();
      store = new Store(path);
      // Reading an existing key never writes, so it works while another connection holds the write lock.
      const locker = new DatabaseSync(path);
      locker.exec("BEGIN IMMEDIATE");
      try {
        expect(store.accounts.formKey("one")).toBe(one);
      } finally {
        locker.exec("ROLLBACK");
        locker.close();
      }
      store.close();
      // A store opened before another connection took the write lock never needs it for a key,
      // even for the first one it hands out.
      const fresh = join(dir, "fresh.db");
      new Store(fresh).close();
      const opened = new Store(fresh),
        holder = new DatabaseSync(fresh);
      holder.exec("BEGIN IMMEDIATE");
      try {
        expect(opened.accounts.formKey("one")).toMatch(/^[A-Za-z0-9_-]{43}$/);
      } finally {
        holder.exec("ROLLBACK");
        holder.close();
        opened.close();
      }
      // Another installation's secret gives the same person a different key.
      const elsewhere = new Store(join(dir, "other.db"));
      expect(elsewhere.accounts.formKey("one")).not.toBe(one);
      elsewhere.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hands each signed-in person only their own key in bootstrap", async () => {
    const { app, store } = await createApp(config(), runtimeDouble().runtime, {
      background: false,
    });
    try {
      const keys = await Promise.all(
        ["one", "two"].map(async (member) =>
          (await app.inject({ url: "/api/bootstrap", headers: await login(app, member) })).json(),
        ),
      );
      expect(keys.map((boot) => boot.formKey)).toEqual(
        keys.map((boot) => store.accounts.formKey(boot.user.id)),
      );
      expect(keys[0].formKey).not.toBe(keys[1].formKey);
    } finally {
      await app.close();
    }
  });
});
