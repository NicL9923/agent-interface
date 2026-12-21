import { createECDH, randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as webpush from "web-push";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { createWebPushSender, MAX_PUSH_ENDPOINT_LENGTH } from "../src/server/notifications.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

const origin = "https://app.example.invalid";
const endpoint = "https://push.example.invalid/device";
const apps: Awaited<ReturnType<typeof createApp>>["app"][] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});
async function setup() {
  const keys = webpush.generateVAPIDKeys();
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
    VAPID_PUBLIC_KEY: keys.publicKey,
    VAPID_PRIVATE_KEY: keys.privateKey,
    VAPID_SUBJECT: "mailto:one@example.invalid",
  });
  const runtime = fakeRuntime({ close: async () => {} });
  const result = await createApp(config, runtime, { background: false });
  apps.push(result.app);
  return {
    ...result,
    one: signIn(result.store, origin, "one"),
    two: signIn(result.store, origin, "two"),
  };
}

it("checks a subscription only for its signed-in owner without exposing another member's registration", async () => {
  const s = await setup(),
    status = {
      method: "POST" as const,
      url: "/api/push/subscriptions/status",
      payload: { endpoint },
    };
  expect((await s.app.inject(status)).statusCode).toBe(401);
  expect((await s.app.inject({ ...status, headers: s.one })).json()).toEqual({ registered: false });
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/push/subscriptions",
        headers: s.one,
        payload: { endpoint, keys: { p256dh: "key", auth: "key" } },
      })
    ).statusCode,
  ).toBe(200);
  expect((await s.app.inject({ ...status, headers: s.one })).json()).toEqual({ registered: true });
  expect((await s.app.inject({ ...status, headers: s.two })).json()).toEqual({ registered: false });
  expect(
    (
      await s.app.inject({
        method: "DELETE",
        url: "/api/push/subscriptions",
        headers: s.two,
        payload: { endpoint },
      })
    ).statusCode,
  ).toBe(200);
  expect((await s.app.inject({ ...status, headers: s.one })).json()).toEqual({ registered: true });
  expect(
    (
      await s.app.inject({
        method: "DELETE",
        url: "/api/push/subscriptions",
        headers: s.one,
        payload: { endpoint },
      })
    ).statusCode,
  ).toBe(200);
  expect((await s.app.inject({ ...status, headers: s.one })).json()).toEqual({ registered: false });
});

it("requires Origin and CSRF for status reads and rejects identities supplied in the request body", async () => {
  const s = await setup(),
    request = {
      method: "POST" as const,
      url: "/api/push/subscriptions/status",
      payload: { endpoint },
    };
  for (const headers of [
    { cookie: s.one.cookie, origin },
    { ...s.one, origin: "https://other.invalid" },
  ])
    expect((await s.app.inject({ ...request, headers })).statusCode).toBe(403);
  expect(
    (await s.app.inject({ ...request, headers: s.one, payload: { endpoint, userId: "two" } }))
      .statusCode,
  ).toBe(400);
});

// A lapsed session cannot remove its subscription, and the browser keeps it. The next member to
// sign in there subscribes with the same endpoint and keys, which moves it to them.
const keys = { p256dh: "member-one-key", auth: "member-one-auth" };
const subscribe = (
  s: Awaited<ReturnType<typeof setup>>,
  headers: Record<string, string>,
  payload: object,
) => s.app.inject({ method: "POST", url: "/api/push/subscriptions", headers, payload });
const owned = (s: Awaited<ReturnType<typeof setup>>) => ({
  one: s.store.notifications.subscriptions("one").map((item) => item.endpoint),
  two: s.store.notifications.subscriptions("two").map((item) => item.endpoint),
});

it("moves a browser's subscription to the next member who subscribes with its keys, and never leaves it with both", async () => {
  const s = await setup(),
    status = {
      method: "POST" as const,
      url: "/api/push/subscriptions/status",
      payload: { endpoint },
    };
  const laptop = "6c1f0e3a-2b4d-4c5e-8f60-7a8b9c0d1e2f",
    tablet = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  expect((await subscribe(s, s.one, { endpoint, keys, deviceId: laptop })).statusCode).toBe(200);
  expect(s.store.notifications.subscriptionDevices("one")).toEqual(new Map([[endpoint, laptop]]));
  // Member one's session lapses; member two signs in on the same browser and turns notifications on.
  const taken = await subscribe(s, s.two, { endpoint, keys, deviceId: tablet });
  expect([taken.statusCode, taken.json()]).toEqual([200, { ok: true }]);
  expect(owned(s)).toEqual({ one: [], two: [endpoint] });
  expect((await s.app.inject({ ...status, headers: s.two })).json()).toEqual({ registered: true });
  expect((await s.app.inject({ ...status, headers: s.one })).json()).toEqual({ registered: false });
  // The label of the previous holder's device goes with it.
  expect(s.store.notifications.subscriptionDevices("one")).toEqual(new Map());
  expect(s.store.notifications.subscriptionDevices("two")).toEqual(new Map([[endpoint, tablet]]));
  // Member one signing back in takes it back the same way, and a client with no device ID drops the label.
  expect((await subscribe(s, s.one, { endpoint, keys })).statusCode).toBe(200);
  expect(owned(s)).toEqual({ one: [endpoint], two: [] });
  expect(s.store.notifications.subscriptionDevices("two")).toEqual(new Map());
  expect(s.store.notifications.subscriptionDevices("one")).toEqual(new Map());
});

it.each([
  ["a different p256dh", { p256dh: "other-key", auth: keys.auth }],
  ["a different auth secret", { p256dh: keys.p256dh, auth: "other-auth" }],
  [
    "an auth secret of the same length",
    { p256dh: keys.p256dh, auth: keys.auth.slice(0, -1) + "X" },
  ],
  ["a prefix of the stored auth secret", { p256dh: keys.p256dh, auth: keys.auth.slice(0, -1) }],
  // Same character count, more bytes: comparing character counts alone let this reach timingSafeEqual, which throws.
  [
    "an auth secret of the same character count with a multibyte character",
    { p256dh: keys.p256dh, auth: keys.auth.slice(0, -1) + "é" },
  ],
  [
    "a p256dh of the same character count with a multibyte character",
    { p256dh: keys.p256dh.slice(0, -1) + "é", auth: keys.auth },
  ],
])(
  "refuses to move another member's subscription for %s, and leaves it with its holder",
  async (_name, offered) => {
    const s = await setup();
    const laptop = "6c1f0e3a-2b4d-4c5e-8f60-7a8b9c0d1e2f";
    await subscribe(s, s.one, { endpoint, keys, deviceId: laptop });
    const refused = await subscribe(s, s.two, {
      endpoint,
      keys: offered,
      deviceId: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
    });
    expect([refused.statusCode, refused.json().error]).toEqual([
      409,
      "This browser push subscription belongs to another household member.",
    ]);
    expect(owned(s)).toEqual({ one: [endpoint], two: [] });
    expect(s.store.notifications.subscriptions("one")[0].keys).toEqual(keys);
    expect(s.store.notifications.subscriptionDevices("one")).toEqual(new Map([[endpoint, laptop]]));
    expect(s.store.notifications.subscriptionDevices("two")).toEqual(new Map());
  },
);

it("accepts a subscription only as a signed-in member's complete https request, for that member and no one the body names", async () => {
  const s = await setup();
  await subscribe(s, s.one, { endpoint, keys });
  const cases: [string, Record<string, string>, object, number][] = [
    ["no session", {}, { endpoint, keys }, 401],
    ["no CSRF token", { cookie: s.two.cookie, origin }, { endpoint, keys }, 403],
    ["an http endpoint", s.two, { endpoint: endpoint.replace("https", "http"), keys }, 400],
    ["no keys", s.two, { endpoint }, 400],
    ["an empty auth secret", s.two, { endpoint, keys: { ...keys, auth: "" } }, 400],
    ["an identity in the body", s.two, { endpoint, keys, userId: "one" }, 200],
  ];
  for (const [reason, headers, payload, code] of cases)
    expect([reason, (await subscribe(s, headers, payload)).statusCode]).toEqual([reason, code]);
  // The only request that got through was member two's complete one, and the body's userId changed nothing.
  expect(owned(s)).toEqual({ one: [], two: [endpoint] });
});

it("keeps the stored keys when a member refreshes their own subscription and when another is refused", async () => {
  const s = await setup();
  await subscribe(s, s.one, { endpoint, keys });
  expect(
    (await subscribe(s, s.one, { endpoint, keys: { p256dh: "rotated", auth: "rotated-auth" } }))
      .statusCode,
  ).toBe(200);
  expect(s.store.notifications.subscriptions("one")[0].keys).toEqual({
    p256dh: "rotated",
    auth: "rotated-auth",
  });
  // The rotated keys are now the proof: the old ones no longer move the subscription.
  expect((await subscribe(s, s.two, { endpoint, keys })).statusCode).toBe(409);
  expect(owned(s)).toEqual({ one: [endpoint], two: [] });
});

const exactMaxEndpoint =
  "https://push.example.invalid/" +
  "a".repeat(MAX_PUSH_ENDPOINT_LENGTH - "https://push.example.invalid/".length);
const overMaxEndpoint = `${exactMaxEndpoint}a`;

it.each([
  ["loopback IPv4", "https://127.0.0.1/device", /private or loopback/i],
  ["RFC1918 10/8", "https://10.0.0.1/device", /private or loopback/i],
  ["RFC1918 172.16/12", "https://172.16.0.1/device", /private or loopback/i],
  ["RFC1918 192.168/16", "https://192.168.1.1/device", /private or loopback/i],
  ["CGNAT 100.64/10", "https://100.64.0.1/device", /private or loopback/i],
  ["link-local metadata IPv4", "https://169.254.169.254/latest/meta-data", /cannot be used/i],
  ["metadata hostname", "https://metadata.google.internal/computeMetadata/v1/", /cannot be used/i],
  ["localhost", "https://localhost/device", /private or loopback/i],
  ["localhost subdomain", "https://sub.localhost/device", /private or loopback/i],
  ["IPv6 loopback", "https://[::1]/device", /private or loopback/i],
  ["IPv4-mapped IPv6 loopback", "https://[::ffff:127.0.0.1]/device", /private or loopback/i],
  ["IPv6 ULA", "https://[fd00::1]/device", /private or loopback/i],
  ["embedded credentials", "https://user:pass@push.example.invalid/device", /credentials/i],
  ["plaintext http", "http://push.example.invalid/device", /https:\/\//i],
  ["over 8192 bytes", overMaxEndpoint, /8192/],
])(
  "rejects unsafe push endpoint (%s) on status, subscribe, and unsubscribe",
  async (_name, badEndpoint, reason) => {
    const s = await setup();
    const requests = [
      {
        label: "POST /push/subscriptions/status",
        method: "POST" as const,
        url: "/api/push/subscriptions/status",
        payload: { endpoint: badEndpoint },
      },
      {
        label: "POST /push/subscriptions",
        method: "POST" as const,
        url: "/api/push/subscriptions",
        payload: { endpoint: badEndpoint, keys },
      },
      {
        label: "DELETE /push/subscriptions",
        method: "DELETE" as const,
        url: "/api/push/subscriptions",
        payload: { endpoint: badEndpoint },
      },
    ];
    for (const { label, ...request } of requests) {
      const response = await s.app.inject({ ...request, headers: s.one });
      expect(response.statusCode, label).toBe(400);
      const details = response.json().details as { path: string[]; message: string }[];
      expect(
        details.some((detail) => detail.path[0] === "endpoint" && reason.test(detail.message)),
        `${label}: ${JSON.stringify(details)}`,
      ).toBe(true);
    }
    expect(owned(s)).toEqual({ one: [], two: [] });
  },
);

it("accepts a push endpoint at the exact 8192-byte limit across status, subscribe, and unsubscribe", async () => {
  const s = await setup();
  expect(Buffer.byteLength(exactMaxEndpoint, "utf8")).toBe(MAX_PUSH_ENDPOINT_LENGTH);
  expect((await subscribe(s, s.one, { endpoint: exactMaxEndpoint, keys })).statusCode).toBe(200);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/push/subscriptions/status",
        headers: s.one,
        payload: { endpoint: exactMaxEndpoint },
      })
    ).json(),
  ).toEqual({ registered: true });
  expect(
    (
      await s.app.inject({
        method: "DELETE",
        url: "/api/push/subscriptions",
        headers: s.one,
        payload: { endpoint: exactMaxEndpoint },
      })
    ).statusCode,
  ).toBe(200);
});

it("blocks private DNS answers, mixed answers, and DNS rebinding during Web Push delivery", async () => {
  const vapid = webpush.generateVAPIDKeys();
  webpush.setVapidDetails("mailto:one@example.invalid", vapid.publicKey, vapid.privateKey);
  const receiver = createECDH("prime256v1");
  receiver.generateKeys();
  const subKeys = {
    p256dh: receiver.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
  const blockedSets: { address: string; family: number }[][] = [
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "10.0.0.1", family: 4 }],
    [{ address: "169.254.169.254", family: 4 }],
    [{ address: "fd00::1", family: 6 }],
    [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ],
  ];
  for (const answers of blockedSets) {
    const lookupFn = vi.fn(async () => answers);
    const sender = createWebPushSender({ lookupFn });
    await expect(
      sender({ endpoint: "https://rebind.example.invalid/device", keys: subKeys }, "hello"),
    ).rejects.toThrow(/private or loopback/i);
    expect(lookupFn).toHaveBeenCalledWith("rebind.example.invalid", { all: true });
  }

  // DNS rebinding: first resolution returns a public IP, second resolution rebinds to loopback.
  // Because keepAlive is disabled, the second delivery re-runs DNS vetting and fails before connecting.
  let call = 0;
  const rebindLookup = vi.fn(async () => {
    call += 1;
    if (call === 1) return [{ address: "93.184.216.34", family: 4 }];
    return [{ address: "127.0.0.1", family: 4 }];
  });
  // Verify pre-flight endpoint validation refuses stored bad endpoints without calling web-push.
  const sendSpy = vi.fn(async () => {
    throw new Error("should not be called");
  });
  const guarded = createWebPushSender({ sendNotification: sendSpy });
  for (const [bad, reason] of [
    ["http://push.example.invalid/device", /https:\/\//i],
    ["https://127.0.0.1/device", /private or loopback/i],
    ["https://169.254.169.254/latest/meta-data", /cannot be used/i],
    ["https://user:pass@push.example.invalid/device", /credentials/i],
    [overMaxEndpoint, /8192/],
  ] as const) {
    await expect(guarded({ endpoint: bad, keys: subKeys }, "hello")).rejects.toThrow(reason);
  }
  expect(sendSpy).not.toHaveBeenCalled();

  // Prove the second call re-resolves DNS and blocks the rebound loopback IP via the real https.Agent.
  const { createSafePushAgent } = await import("../src/server/notifications.js");
  const agent = createSafePushAgent(rebindLookup);
  const resolved: string[] = [];
  await new Promise<void>((resolve) => {
    agent.options.lookup?.("rebind.example.invalid", { all: true }, (err, addresses) => {
      expect(err).toBeNull();
      resolved.push((addresses as unknown as { address: string }[])[0]!.address);
      resolve();
    });
  });
  expect(resolved).toEqual(["93.184.216.34"]);
  const rebindSender = createWebPushSender({ agent });
  await expect(
    rebindSender({ endpoint: "https://rebind.example.invalid/device", keys: subKeys }, "hello"),
  ).rejects.toThrow(/private or loopback/i);
  expect(rebindLookup).toHaveBeenCalledTimes(2);
});
