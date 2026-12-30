import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { hash } from "../../src/server/auth.js";
import { loadConfig } from "../../src/server/config.js";
import { capabilitiesFixture, conversationFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "../helpers/server.js";
import type { SignedInDevice } from "../../src/shared/sessions.js";

const origin = "https://household.example.test";
const chrome =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
  });
  const { app, store } = await createApp(
    config,
    fakeRuntime({
      listBots: async () => [],
      capabilities: async () => capabilitiesFixture(),
      status: async () => ({ connected: true }),
      conversation: async () => conversationFixture(),
      close: async () => {},
    }),
    { background: false },
  );
  cleanups.push(() => app.close());
  const web = (user: "one" | "two", options: { confirmed?: boolean } = {}) => {
    const headers = signIn(store, origin, user, {
      ...(options.confirmed !== undefined ? { confirmed: options.confirmed } : {}),
    });
    return { ...headers, "user-agent": chrome };
  };
  const phone = (user: "one" | "two", device = "iPhone") => {
    store.accounts.user({ id: user, name: user, email: `${user}@example.invalid` });
    const token = randomBytes(32).toString("base64url");
    store.accounts.nativeSession(hash(token), user, Date.now() + 600_000);
    return {
      headers: { authorization: `Bearer ${token}`, "x-wildbots-device": device },
      hash: hash(token),
    };
  };
  const list = async (headers: Record<string, string>) => {
    const response = await app.inject({ url: "/api/sessions", headers });
    expect(response.statusCode).toBe(200);
    return response.json().sessions as SignedInDevice[];
  };
  const webHash = (headers: { cookie: string }) => hash(headers.cookie.slice("session=".length));
  const subscribe = (headers: Record<string, string>, name: string) =>
    app.inject({
      method: "POST",
      url: "/api/push/subscriptions/status",
      headers,
      payload: { endpoint: `https://fcm.googleapis.com/fcm/send/${name}` },
    });
  const addSubscription = (user: string, name: string) =>
    store.notifications.subscribe(user, {
      endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
      keys: { p256dh: "key", auth: "auth" },
    });
  const endpoints = (user: string) =>
    store.notifications
      .subscriptions(user)
      .map((item: { endpoint: string }) => item.endpoint.split("/").at(-1)!)
      .sort((a, b) => a.localeCompare(b));
  return { app, store, web, phone, list, webHash, subscribe, addSubscription, endpoints };
}

describe("signed-in devices", () => {
  it("lists only the caller's own sign-ins, named in fixed words, without any credential", async () => {
    const s = await setup();
    const laptop = s.web("one"),
      iphone = s.phone("one"),
      other = s.web("two");
    await s.list(other);
    await s.app.inject({ url: "/api/sessions", headers: iphone.headers });
    const sessions = await s.list(laptop);
    expect(sessions).toEqual([
      expect.objectContaining({ name: "Chrome on Windows", kind: "web", current: true }),
      expect.objectContaining({ name: "WildBots on iPhone", kind: "ios", current: false }),
    ]);
    expect(sessions[0]!.lastUsedAt).toBeDefined();
    const text = JSON.stringify(sessions);
    expect(text).not.toContain(iphone.hash);
    expect(text).not.toContain(s.webHash(laptop));
    expect(await s.list(other)).toHaveLength(1);
  });

  it("never lets a device header or an unnamed background request write its own words", async () => {
    const s = await setup();
    const iphone = s.phone("one", "<b>Grandma's phone</b>");
    expect((await s.list(iphone.headers))[0]).toMatchObject({ name: "WildBots app" });
    await s.list({ ...iphone.headers, "x-wildbots-device": "iPad" });
    const { "x-wildbots-device": _, ...unnamed } = iphone.headers;
    expect((await s.list(unnamed))[0]).toMatchObject({ name: "WildBots on iPad" });
  });

  it("lists a sign-in from before this list as not yet used", async () => {
    const s = await setup();
    const laptop = s.web("one", { confirmed: true });
    s.web("one");
    expect(await s.list(laptop)).toEqual([
      expect.objectContaining({ current: true }),
      {
        id: expect.any(String),
        name: "Web browser",
        kind: "web",
        signedInAt: expect.any(String),
        current: false,
      },
    ]);
  });

  it("needs a recent confirmation before signing anything out", async () => {
    const s = await setup();
    const laptop = s.web("one"),
      iphone = s.phone("one");
    const id = (await s.list(laptop)).find((item) => !item.current)!.id;
    for (const request of [
      { method: "DELETE" as const, url: `/api/sessions/${id}` },
      { method: "POST" as const, url: "/api/sessions/sign-out-others" },
    ]) {
      const refused = await s.app.inject({ ...request, headers: laptop });
      expect(refused.statusCode).toBe(401);
      expect(refused.json().code).toBe("reauthentication_required");
    }
    expect((await s.list(iphone.headers)).length).toBe(2);
  });

  it("refuses another member's sign-in, this device and an unknown one", async () => {
    const s = await setup();
    const mine = s.web("one", { confirmed: true }),
      theirs = s.web("two", { confirmed: true });
    const [own] = await s.list(mine);
    const end = (headers: typeof mine, id: string) =>
      s.app.inject({ method: "DELETE", url: `/api/sessions/${id}`, headers });
    expect((await end(theirs, own!.id)).statusCode).toBe(404);
    expect((await end(mine, own!.id)).statusCode).toBe(409);
    expect((await end(mine, "0".repeat(32))).statusCode).toBe(404);
    expect((await end(mine, "not-an-id")).statusCode).toBe(400);
    expect(await s.list(mine)).toHaveLength(1);
  });

  it("signs out a lost browser with its notifications, keeping this one's", async () => {
    const s = await setup();
    const laptop = s.web("one", { confirmed: true }),
      lost = s.web("one");
    s.web("two");
    s.addSubscription("one", "laptop");
    s.addSubscription("one", "lost");
    s.addSubscription("one", "unclaimed");
    s.addSubscription("two", "theirs");
    await s.subscribe(laptop, "laptop");
    await s.subscribe(lost, "lost");
    s.store.devices.deviceActivity(
      "one",
      s.webHash(lost),
      "4a1c0000-0000-4000-8000-000000000001",
      "web",
      "active",
      0,
    );
    const id = (await s.list(laptop)).find((item) => !item.current)!.id;
    expect(
      (await s.app.inject({ method: "DELETE", url: `/api/sessions/${id}`, headers: laptop }))
        .statusCode,
    ).toBe(200);
    const after = await s.app.inject({ url: "/api/sessions", headers: lost });
    expect(after.statusCode).toBe(401);
    expect(after.json().code).toBe("session_expired");
    expect(s.endpoints("one")).toEqual(["laptop"]);
    expect(s.endpoints("two")).toEqual(["theirs"]);
    expect(s.store.db.prepare("SELECT count(*) AS n FROM device_activity").get()).toEqual({ n: 0 });
  });

  it("signs out a lost phone with its push and Live Activity registrations", async () => {
    const s = await setup();
    const laptop = s.web("one", { confirmed: true }),
      iphone = s.phone("one");
    const device = "4a1c0000-0000-4000-8000-000000000002";
    s.store.devices.registerNativeDevice("one", iphone.hash, device, "a".repeat(64), "sandbox");
    s.store.devices.registerLiveActivity(
      "one",
      iphone.hash,
      device,
      "b".repeat(64),
      "sandbox",
      [],
      Date.now(),
    );
    s.store.devices.registerLiveActivityStart(
      "one",
      iphone.hash,
      device,
      "c".repeat(64),
      "sandbox",
      "scope",
    );
    const id = (await s.list(laptop)).find((item) => !item.current)!.id;
    await s.app.inject({ method: "DELETE", url: `/api/sessions/${id}`, headers: laptop });
    for (const table of ["native_devices", "live_activities", "live_activity_starts"])
      expect(s.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    expect((await s.app.inject({ url: "/api/sessions", headers: iphone.headers })).statusCode).toBe(
      401,
    );
  });

  it("removes a browser registration made through a revoked phone sign-in", async () => {
    const s = await setup();
    const laptop = s.web("one", { confirmed: true }),
      iphone = s.phone("one");
    s.web("two");
    s.addSubscription("one", "through-phone");
    s.addSubscription("one", "older-unclaimed");
    s.addSubscription("two", "theirs");
    await s.subscribe(iphone.headers, "through-phone");
    const id = (await s.list(laptop)).find((item) => !item.current)!.id;
    await s.app.inject({ method: "DELETE", url: `/api/sessions/${id}`, headers: laptop });
    expect(s.endpoints("one")).toEqual([]);
    expect(s.endpoints("two")).toEqual(["theirs"]);
  });

  it("keeps notifying a browser whose sign-in expired, until its owner signs out everywhere else", async () => {
    const s = await setup();
    const tablet = s.web("one");
    s.addSubscription("one", "tablet");
    await s.subscribe(tablet, "tablet");
    s.store.db.prepare("UPDATE sessions SET expires=?").run(Date.now() - 1);
    s.store.retention.pruneRetention();
    expect(s.endpoints("one")).toEqual(["tablet"]);

    const laptop = s.web("one", { confirmed: true });
    const ended = await s.app.inject({
      method: "POST",
      url: "/api/sessions/sign-out-others",
      headers: laptop,
    });
    expect(ended.statusCode).toBe(200);
    expect(s.endpoints("one")).toEqual([]);
  });

  it("signs out everywhere else from the phone, leaving other members alone", async () => {
    const s = await setup();
    const iphone = s.phone("one"),
      laptop = s.web("one"),
      tablet = s.phone("one", "iPad"),
      theirs = s.web("two");
    s.store.accounts.confirmNativeSession(iphone.hash, Date.now());
    s.addSubscription("one", "laptop");
    s.addSubscription("one", "unclaimed");
    s.addSubscription("two", "theirs");
    await s.subscribe(laptop, "laptop");
    const response = await s.app.inject({
      method: "POST",
      url: "/api/sessions/sign-out-others",
      headers: iphone.headers,
    });
    expect(response.json()).toEqual({ signedOut: 2 });
    expect(await s.list(iphone.headers)).toEqual([expect.objectContaining({ current: true })]);
    expect((await s.app.inject({ url: "/api/sessions", headers: laptop })).statusCode).toBe(401);
    expect((await s.app.inject({ url: "/api/sessions", headers: tablet.headers })).statusCode).toBe(
      401,
    );
    expect(await s.list(theirs)).toHaveLength(1);
    expect(s.endpoints("one")).toEqual([]);
    expect(s.endpoints("two")).toEqual(["theirs"]);
  });

  it("closes a signed-out device's live update stream at once", async () => {
    const s = await setup();
    const laptop = s.web("one", { confirmed: true }),
      lost = s.web("one");
    const base = await s.app.listen({ port: 0, host: "127.0.0.1" });
    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    const stream = await fetch(`${base}/api/events`, {
      headers: { cookie: lost.cookie, connection: "close" },
      signal: controller.signal,
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    await reader.read();
    const id = (await s.list(laptop)).find((item) => !item.current)!.id;
    await s.app.inject({ method: "DELETE", url: `/api/sessions/${id}`, headers: laptop });
    // The first ping is 25 seconds away, so only an immediate end finishes inside this test.
    while (!(await reader.read()).done);
  });

  it("forgets the names of sign-ins that expired", async () => {
    const s = await setup();
    await s.list(s.web("one"));
    s.store.retention.pruneRetention(Date.now() + 86_400_000);
    expect(s.store.db.prepare("SELECT count(*) AS n FROM session_details").get()).toEqual({ n: 0 });
  });
});
