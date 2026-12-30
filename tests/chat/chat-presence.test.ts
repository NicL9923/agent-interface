import { capabilitiesFixture } from "../helpers/runtime-fixtures.js";
import { expect, it } from "vitest";
import { loadConfig, type Config } from "../../src/server/config.js";
import { BackgroundWorker } from "../../src/server/notifications.js";
import { presenceTtl, Store } from "../../src/server/store.js";
import type { RuntimeEvent } from "../../src/shared/types.js";
import { fakeRuntime } from "../helpers/server.js";

const runtime = fakeRuntime({
  capabilities: async () =>
    capabilitiesFixture({ idempotency: { supported: false }, durableEvents: { supported: false } }),
});
const apns = (): NonNullable<Config["apns"]> => ({
  teamId: "TEAM123456",
  keyId: "KEY1234567",
  topic: "test.agentinterface",
  privateKeyFile: "unused",
  environment: "sandbox",
});
const reply = (id: string, extra: Partial<RuntimeEvent> = {}): RuntimeEvent => ({
  id,
  botId: "shared",
  runId: "run",
  kind: "completed",
  title: "Done",
  occurredAt: new Date().toISOString(),
  ...extra,
});

/** Person "one" follows a run with a browser subscription and an iPhone; "two" is in the household too. */
function household() {
  const store = new Store(":memory:");
  const config = loadConfig({ HOUSEHOLD_EMAILS: "one@example.test,two@example.test" });
  config.apns = apns();
  for (const id of ["one", "two"])
    store.accounts.user({ id, name: id, email: `${id}@example.test` });
  store.submissions.participate("run", "one");
  store.notifications.subscribe("one", {
    endpoint: "https://push.test/one",
    keys: { p256dh: "key", auth: "auth" },
  });
  store.accounts.nativeSession("phone-session", "one", Date.now() + 100000);
  store.devices.registerNativeDevice("one", "phone-session", "phone", "ab".repeat(32), "sandbox");
  const web: string[] = [],
    native: string[] = [],
    clears: { device: string; tags: string[] }[] = [];
  const failing = new Set<string>();
  const worker = new BackgroundWorker(
    store,
    runtime,
    config,
    async (subscription) => {
      web.push(subscription.endpoint);
      if (failing.has(subscription.endpoint)) throw new Error("Temporary outage");
    },
    async (device) => {
      native.push(device.deviceId);
    },
    undefined,
    undefined,
    async (device, tags) => {
      clears.push({ device: device.deviceId, tags });
    },
  );
  return { store, worker, web, native, clears, failing };
}

it("sends nothing anywhere while the person is reading that chat on any device", async () => {
  const { store, worker, web, native } = household();
  try {
    store.notifications.chatPresence("one", "shared", "desk-tab", "active");
    store.events.recordEvents([reply("seen")], "cursor");
    await worker.tick();
    expect([web, native]).toEqual([[], []]);
    expect(store.notifications.outbox()).toHaveLength(0);
    // Another chat and a routine result still notify while this one is open.
    store.routines.routineRecipients("shared", "routine", ["one"]);
    store.events.recordEvents(
      [reply("other-chat", { botId: "elsewhere" }), reply("routine", { routineId: "routine" })],
      "cursor",
    );
    await worker.tick();
    expect(web).toHaveLength(2);
    // So does a reply after the heartbeats stop.
    store.db.exec(
      `UPDATE chat_presence SET updated_at=${Date.now() - presenceTtl - 1}; UPDATE chat_reads SET read_at=0`,
    );
    store.events.recordEvents([reply("after-leaving")], "cursor");
    await worker.tick();
    expect(web).toHaveLength(3);
    expect(native).toHaveLength(3);
  } finally {
    await worker.stop();
    store.close();
  }
});

it("counts leaving after reading as read, but not walking away from an open chat or reading before the reply", async () => {
  const { store, worker, web } = household();
  try {
    store.notifications.chatPresence("one", "shared", "desk-tab", "left", Date.now() - 1000);
    store.events.recordEvents([reply("after-reading")], "cursor");
    await worker.tick();
    expect(web).toHaveLength(1);
    store.notifications.chatPresence("one", "shared", "desk-tab", "active", Date.now() - 60000);
    store.notifications.chatPresence("one", "shared", "desk-tab", "idle");
    // Idle at this moment would have marked the chat read had it counted.
    store.events.recordEvents(
      [reply("while-idle", { occurredAt: new Date(Date.now() - 500).toISOString() })],
      "cursor",
    );
    await worker.tick();
    expect(web).toHaveLength(2);
    // The runtime stamped this reply before the person left, though discovery found it only after an outage.
    store.notifications.chatPresence("one", "shared", "phone", "left", Date.now() - 60000);
    store.events.recordEvents(
      [reply("before-leaving", { occurredAt: new Date(Date.now() - 120000).toISOString() })],
      "cursor",
    );
    await worker.tick();
    expect(web).toHaveLength(2);
    // A runtime clock running ahead cannot make a later reply look read.
    store.events.recordEvents(
      [reply("from-the-future", { occurredAt: new Date(Date.now() + 120000).toISOString() })],
      "cursor",
    );
    await worker.tick();
    expect(web).toHaveLength(3);
  } finally {
    await worker.stop();
    store.close();
  }
});

it("stops retrying other devices once the chat is read on one", async () => {
  const { store, worker, web, native, failing } = household();
  try {
    failing.add("https://push.test/one");
    store.events.recordEvents([reply("retry")], "cursor");
    await worker.tick();
    expect([web.length, native.length]).toEqual([1, 1]);
    store.notifications.chatPresence("one", "shared", "phone", "left");
    store.db.prepare("UPDATE outbox SET next_attempt=0").run();
    await worker.tick();
    expect(web).toHaveLength(1);
    expect(store.notifications.outbox()).toHaveLength(0);
  } finally {
    await worker.stop();
    store.close();
  }
});

it("clears iPhone notifications once read elsewhere, once, and never back to the device that read them", async () => {
  const { store, worker, clears } = household();
  try {
    store.accounts.nativeSession("pad-session", "one", Date.now() + 100000);
    store.devices.registerNativeDevice("one", "pad-session", "pad", "cd".repeat(32), "sandbox");
    store.events.recordEvents([reply("first")], "cursor");
    await worker.tick();
    expect(clears).toEqual([]);
    store.notifications.chatPresence("one", "shared", "desk-tab", "left");
    await worker.tick();
    expect(clears).toEqual([
      { device: "phone", tags: ["first"] },
      { device: "pad", tags: ["first"] },
    ]);
    store.notifications.chatPresence("one", "shared", "desk-tab", "active");
    await worker.tick();
    expect(clears).toHaveLength(2);
    // Read on the phone itself: only the iPad needs telling.
    store.db.exec("DELETE FROM chat_presence; UPDATE chat_reads SET read_at=0");
    store.events.recordEvents([reply("second")], "cursor");
    await worker.tick();
    store.notifications.chatPresence("one", "shared", "phone", "left");
    await worker.tick();
    // A clear names notifications, so one arriving late never removes a newer unread one.
    expect(clears.slice(2)).toEqual([{ device: "pad", tags: ["second"] }]);
  } finally {
    await worker.stop();
    store.close();
  }
});

it("forgets presence and reads with a deleted assistant", () => {
  const store = new Store(":memory:");
  store.accounts.user({ id: "one", name: "one", email: "one@example.test" });
  store.notifications.chatPresence("one", "shared", "tab", "active");
  store.forgetBot("shared");
  expect(
    store.db
      .prepare("SELECT count(*) AS n FROM chat_presence UNION ALL SELECT count(*) FROM chat_reads")
      .all(),
  ).toEqual([{ n: 0 }, { n: 0 }]);
  store.close();
});

it("records a queued notification suppressed by reading separately from delivery", async () => {
  const { store, worker, web, native } = household();
  try {
    store.events.recordEvents([reply("queued-before-reading")], "cursor");
    store.notifications.chatPresence("one", "shared", "desk-tab", "active");
    await worker.tick();
    expect([web, native]).toEqual([[], []]);
    expect(
      store.db.prepare("SELECT state FROM outbox WHERE event_id=?").get("queued-before-reading"),
    ).toEqual({ state: "suppressed" });
  } finally {
    await worker.stop();
    store.close();
  }
});

it("clears a multi-chat digest by its shown batch tag only after its last applicable chat is read, and handles badge-only updates", async () => {
  const store = new Store(":memory:");
  const config = loadConfig({ HOUSEHOLD_EMAILS: "one@example.test,two@example.test" });
  config.apns = apns();
  store.accounts.user({ id: "one", name: "one", email: "one@example.test" });
  store.personalState.savePreferences("one", {
    ...store.personalState.preferences("one"),
    followBots: ["alpha", "beta"],
    notifications: { timezone: "UTC", batchMinutes: 5 },
  });
  store.accounts.nativeSession("phone-session", "one", Date.now() + 100000);
  store.accounts.nativeSession("pad-session", "one", Date.now() + 100000);
  store.devices.registerNativeDevice("one", "phone-session", "phone", "ab".repeat(32), "sandbox");
  store.devices.registerNativeDevice("one", "pad-session", "pad", "cd".repeat(32), "sandbox");

  const sentTags: string[] = [];
  const clears: { device: string; tags: string[]; badge?: number }[] = [];
  const badges: { device: string; badge: number }[] = [];
  const worker = new BackgroundWorker(
    store,
    fakeRuntime({
      listBots: async () => [],
      capabilities: async () =>
        capabilitiesFixture({
          idempotency: { supported: false },
          durableEvents: { supported: false },
        }),
    }),
    config,
    undefined,
    async (_device, payload) => {
      sentTags.push(JSON.parse(payload).tag);
    },
    undefined,
    undefined,
    async (device, tags, badge) => {
      clears.push({ device: device.deviceId, tags, ...(badge !== undefined ? { badge } : {}) });
    },
    undefined,
    async (device, badge) => {
      badges.push({ device: device.deviceId, badge });
    },
  );
  try {
    const oldTime = Date.now() - 10 * 60_000;
    store.events.recordEvents(
      [
        reply("ev-alpha", { botId: "alpha", runId: "run-alpha" }),
        reply("ev-beta", { botId: "beta", runId: "run-beta" }),
      ],
      "cursor-1",
    );
    store.db.prepare("UPDATE outbox SET payload=json_set(payload,'$.queuedAt',?)").run(oldTime);
    // Active phone gets the digest; closed pad gets a skipped badge-only update.
    store.devices.deviceActivity("one", "phone-session", "phone", "ios", "active");
    await worker.tick();
    expect(sentTags).toHaveLength(1);
    const batchTag = sentTags[0]!;
    expect(batchTag).not.toBe("ev-alpha");
    expect(batchTag).not.toBe("ev-beta");

    // Reading only Alpha must NOT clear the digest tag on the phone yet, while pad can update its badge.
    store.notifications.chatPresence("one", "alpha", "desktop", "left");
    await worker.tick();
    expect(clears).toEqual([]);
    expect(badges.some((entry) => entry.device === "pad")).toBe(true);

    // Once Beta is also read, the phone receives one clear carrying the exact batch UUID.
    store.notifications.chatPresence("one", "beta", "desktop", "left");
    await worker.tick();
    expect(clears).toEqual([expect.objectContaining({ device: "phone", tags: [batchTag] })]);
  } finally {
    await worker.stop();
    store.close();
  }
});
