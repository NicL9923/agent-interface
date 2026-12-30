import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ApnsError, isDeadApnsToken, type NativeDevice } from "../../src/server/apns.js";
import { hash } from "../../src/server/auth.js";
import { loadConfig } from "../../src/server/config.js";
import { LiveActivities } from "../../src/server/live-activity.js";
import { BackgroundWorker } from "../../src/server/notifications.js";
import { Store } from "../../src/server/store.js";
import {
  WIDGET_CHECK_MS,
  WIDGET_REFRESH_MS,
  WidgetRefresh,
} from "../../src/server/widget-refresh.js";
import { defaultPreferences, type ActivityState, type Bot } from "../../src/shared/types.js";
import { botFixture, conversationFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime } from "../helpers/server.js";

let clock: number,
  store: Store,
  bots: Bot[],
  woken: string[],
  failure: Error | undefined,
  widgets: WidgetRefresh;
const bot = (id: string, activity: ActivityState = "idle", extra: Partial<Bot> = {}): Bot => ({
  id,
  name: id,
  shared: true,
  model: "test",
  activity,
  ...extra,
});
const set = (id: string, extra: Partial<Bot>) => {
  bots = bots.map((value) => (value.id === id ? { ...value, ...extra } : value));
};
const tick = async (ms = WIDGET_CHECK_MS) => {
  clock += ms;
  await widgets.tick();
};

beforeEach(() => {
  clock = Date.parse("2026-11-06T12:00:00Z");
  store = new Store(":memory:");
  for (const id of ["one", "two"]) {
    store.accounts.user({ id, name: id, email: `${id}@example.test` });
    store.accounts.nativeSession(id, id, Date.now() + 7 * 86400000);
    store.devices.registerNativeDevice(
      id,
      id,
      `${id}-phone`,
      id.repeat(32).slice(0, 64),
      "sandbox",
    );
  }
  bots = [bot("kitchen"), bot("garden")];
  woken = [];
  failure = undefined;
  const config = loadConfig({ HOUSEHOLD_EMAILS: "one@example.test,two@example.test" });
  config.apns = {
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    topic: "test.agentinterface",
    privateKeyFile: "unused",
    environment: "sandbox",
  };
  widgets = new WidgetRefresh(
    store,
    { listBots: async () => bots },
    config,
    async (device: NativeDevice) => {
      if (failure) throw failure;
      woken.push(device.deviceId);
    },
    undefined,
    () => clock,
  );
});

describe("widget refresh pushes", () => {
  it("wakes a phone when what its widgets show changes, at most once per window", async () => {
    // Devices first seen since the server started are not all woken at once.
    await tick();
    expect(woken).toEqual([]);
    set("kitchen", { activity: "waiting" });
    await tick();
    expect(woken.sort()).toEqual(["one-phone", "two-phone"]);
    // A change inside the window waits for it to end, then goes out once.
    set("kitchen", { activity: "working" });
    await tick();
    set("kitchen", {
      activity: "idle",
      lastMessage: { text: "Dinner is planned.", at: new Date(clock).toISOString() },
    });
    await tick(WIDGET_REFRESH_MS - 2 * WIDGET_CHECK_MS);
    expect(woken).toHaveLength(2);
    await tick();
    expect(woken).toHaveLength(4);
    // Nothing changed, nothing sent.
    await tick(WIDGET_REFRESH_MS);
    expect(woken).toHaveLength(4);
  });

  it("compares the roster no more often than every check interval", async () => {
    await tick();
    set("kitchen", { activity: "working" });
    await tick(WIDGET_CHECK_MS - 1);
    expect(woken).toEqual([]);
    await tick(1);
    expect(woken).toHaveLength(2);
  });

  it("wakes only the person whose view changed: a pin, or a private assistant only its owner sees", async () => {
    await tick();
    store.personalState.savePreferences("one", { ...defaultPreferences, favorites: ["garden"] });
    await tick();
    expect(woken).toEqual(["one-phone"]);
    store.presentations.savePresentation("garden", { shared: false, ownerId: "two" });
    set("garden", { activity: "working" });
    await tick(WIDGET_REFRESH_MS);
    // One loses the assistant; two sees it start working. Both views changed.
    expect(woken.slice(1).sort()).toEqual(["one-phone", "two-phone"]);
    set("garden", { activity: "idle" });
    await tick(WIDGET_REFRESH_MS);
    expect(woken.slice(3)).toEqual(["two-phone"]);
  });

  it("wakes when mainBotId changes even if not in favorites, or when main-first pinned order changes", async () => {
    await tick();
    // Making garden main counts it as pinned even with empty favorites.
    store.personalState.savePreferences("one", {
      ...defaultPreferences,
      mainBotId: "garden",
      favorites: [],
    });
    await tick();
    expect(woken).toEqual(["one-phone"]);
    // Promoting kitchen to main while both are pinned changes main-first pinned rank.
    store.personalState.savePreferences("one", {
      ...defaultPreferences,
      mainBotId: "kitchen",
      favorites: ["garden", "kitchen"],
    });
    await tick(WIDGET_REFRESH_MS);
    expect(woken).toEqual(["one-phone", "one-phone"]);
    // Clearing mainBotId restores favorite order and wakes the device again.
    store.personalState.savePreferences("one", {
      ...defaultPreferences,
      favorites: ["garden", "kitchen"],
    });
    await tick(WIDGET_REFRESH_MS);
    expect(woken).toEqual(["one-phone", "one-phone", "one-phone"]);
  });

  it("forgets a device Apple says is gone and backs off any other failure", async () => {
    await tick();
    failure = new ApnsError("Unregistered", 410);
    set("kitchen", { activity: "working" });
    await tick();
    expect(store.devices.nativeDevices("one", "sandbox")).toHaveLength(0);
    failure = new Error("Temporary outage");
    store.devices.registerNativeDevice("one", "one", "one-phone", "aa".repeat(32), "sandbox");
    store.devices.registerNativeDevice("two", "two", "two-phone", "bb".repeat(32), "sandbox");
    await tick();
    set("kitchen", { activity: "idle" });
    await tick();
    failure = undefined;
    // The failed attempt counts against the window, so the outage is not hammered every pass.
    await tick();
    expect(woken).toEqual([]);
    await tick(WIDGET_REFRESH_MS);
    expect(woken.sort()).toEqual(["one-phone", "two-phone"]);
  });

  it("stays quiet without APNs or devices, and for people no longer in the household", async () => {
    store.devices.removeNativeDevice("one", "one-phone");
    store.devices.removeNativeDevice("two", "two-phone");
    await tick();
    set("kitchen", { activity: "working" });
    await tick();
    expect(woken).toEqual([]);
  });

  it("classifies dead APNs tokens consistently and prunes them in notifications, widget refresh, and live activities", async () => {
    expect(isDeadApnsToken(new ApnsError("gone", 410, "Unregistered"))).toBe(true);
    expect(isDeadApnsToken(new ApnsError("gone", 410))).toBe(true);
    expect(isDeadApnsToken(new ApnsError("bad", 400, "BadDeviceToken"))).toBe(true);
    expect(isDeadApnsToken(new ApnsError("bad", 400, "DeviceTokenNotForTopic"))).toBe(true);
    expect(isDeadApnsToken(new ApnsError("bad", 400, "Unregistered"))).toBe(true);
    expect(isDeadApnsToken(new ApnsError("bad", 400, "BadTopic"))).toBe(false);
    expect(isDeadApnsToken(new ApnsError("large", 413, "PayloadTooLarge"))).toBe(false);
    expect(isDeadApnsToken(new ApnsError("busy", 429, "TooManyRequests"))).toBe(false);
    expect(isDeadApnsToken(new Error("network"))).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "widget-apns-"));
    const localStore = new Store(":memory:");
    try {
      const keyFile = join(dir, "apns.p8");
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
      const config = loadConfig({
        NODE_ENV: "production",
        APP_ORIGIN: "https://household.example.test",
        APP_DATABASE: ":memory:",
        GOOGLE_CLIENT_ID: "fixture-client",
        HOUSEHOLD_EMAILS: "ada@example.invalid",
      });
      config.apns = {
        keyId: "KEY1234567",
        teamId: "TEAM123456",
        topic: "tech.wildflowers.wildbots",
        privateKeyFile: keyFile,
        environment: "sandbox",
      };
      localStore.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
      const sessionHash = hash("native-session-token");
      localStore.accounts.nativeSession(sessionHash, "ada", Date.now() + 600_000);

      let botText = "First";
      let now = 1_000_000;
      const widgetRefresher = new WidgetRefresh(
        localStore,
        {
          listBots: async () => [
            botFixture({
              id: "ranch",
              name: "Ranch",
              lastMessage: { text: botText, at: "2026-10-01T00:00:00Z" },
            }),
          ],
        },
        config,
        async () => {
          throw new ApnsError("bad", 400, "Unregistered");
        },
        undefined,
        () => now,
      );
      localStore.devices.registerNativeDevice(
        "ada",
        sessionHash,
        randomUUID(),
        "aa".repeat(32),
        "sandbox",
      );
      await widgetRefresher.tick();
      now += 60_000;
      botText = "Second";
      await widgetRefresher.tick();
      expect(localStore.devices.nativeDevices("ada", "sandbox")).toHaveLength(0);

      localStore.devices.registerNativeDevice(
        "ada",
        sessionHash,
        randomUUID(),
        "bb".repeat(32),
        "sandbox",
      );
      localStore.notifications.queueNotification("ev-unreg", "ada", {
        title: "Update",
        body: "Done",
        url: "/?bot=ranch",
        tag: "ev-unreg",
      });
      const worker = new BackgroundWorker(
        localStore,
        fakeRuntime({
          listBots: async () => [botFixture({ id: "ranch" })],
          capabilities: async () =>
            ({ durableEvents: { supported: false }, idempotency: { supported: false } }) as never,
        }),
        config,
        undefined,
        async () => {
          throw new ApnsError("unregistered", 400, "Unregistered");
        },
      );
      await worker.tick();
      await worker.stop();
      expect(localStore.devices.nativeDevices("ada", "sandbox")).toHaveLength(0);

      localStore.devices.registerLiveActivity(
        "ada",
        sessionHash,
        randomUUID(),
        "cc".repeat(32),
        "sandbox",
        ["ranch"],
        now,
      );
      const live = new LiveActivities(
        localStore,
        {
          listBots: async () => [botFixture({ id: "ranch", activity: "working" })],
          conversation: async () =>
            conversationFixture({
              botId: "ranch",
              activity: { state: "working", runId: "run-1" },
            }),
        },
        config,
        async () => {
          throw new ApnsError("too large", 413, "PayloadTooLarge");
        },
        undefined,
        () => now,
      );
      await live.tick();
      expect(localStore.devices.liveActivities("sandbox", now)).toHaveLength(0);
      expect(localStore.devices.liveActivityDevices().size).toBe(0);
    } finally {
      localStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a rotated device token when APNs returns 410 for the superseded token", async () => {
    const oldToken = "11".repeat(32);
    const newToken = "22".repeat(32);
    const config = loadConfig({ HOUSEHOLD_EMAILS: "one@example.test,two@example.test" });
    config.apns = {
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      topic: "test.agentinterface",
      privateKeyFile: "unused",
      environment: "sandbox",
    };
    // Case 1: WidgetRefresh
    store.devices.registerNativeDevice("one", "one", "one-phone", oldToken, "sandbox");
    let releaseRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      widgets = new WidgetRefresh(
        store,
        { listBots: async () => bots },
        config,
        async (device) => {
          if (device.token === oldToken) {
            resolve();
            await new Promise<void>((done) => {
              releaseRefresh = done;
            });
            throw new ApnsError("Unregistered", 410);
          }
        },
        undefined,
        () => clock,
      );
    });
    await tick();
    set("kitchen", { activity: "working" });
    const inFlightRefresh = tick();
    await refreshStarted;
    store.devices.registerNativeDevice("one", "one", "one-phone", newToken, "sandbox");
    releaseRefresh();
    await inFlightRefresh;
    expect(store.devices.nativeDevices("one", "sandbox")).toEqual([
      { deviceId: "one-phone", token: newToken, environment: "sandbox" },
    ]);

    // Case 2: BackgroundWorker alert delivery
    store.devices.registerNativeDevice("one", "one", "one-phone", oldToken, "sandbox");
    store.notifications.queueNotification("ev-rotate", "one", {
      title: "Update",
      body: "Done",
      url: "/?bot=kitchen",
      tag: "ev-rotate",
    });
    let releaseAlert!: () => void;
    let alertStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      alertStarted = resolve;
    });
    const worker = new BackgroundWorker(
      store,
      fakeRuntime({
        listBots: async () => bots,
        capabilities: async () =>
          ({ durableEvents: { supported: false }, idempotency: { supported: false } }) as never,
      }),
      config,
      undefined,
      async (device) => {
        if (device.token === oldToken) {
          alertStarted();
          await new Promise<void>((done) => {
            releaseAlert = done;
          });
          throw new ApnsError("Unregistered", 410);
        }
      },
    );
    const alertTick = worker.tick();
    await startedPromise;
    store.devices.registerNativeDevice("one", "one", "one-phone", newToken, "sandbox");
    releaseAlert();
    await alertTick;
    await worker.stop();
    expect(store.devices.nativeDevices("one", "sandbox")).toEqual([
      { deviceId: "one-phone", token: newToken, environment: "sandbox" },
    ]);
  });
});
