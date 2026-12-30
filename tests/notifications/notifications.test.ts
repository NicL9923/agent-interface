import { createApp } from "../../src/server/app.js";
import { botFixture, capabilitiesFixture } from "../helpers/runtime-fixtures.js";
import { expect, it, vi } from "vitest";
import { Store } from "../../src/server/store.js";
import { BackgroundWorker, WORKER_WAKE_MS } from "../../src/server/notifications.js";
import { loadConfig } from "../../src/server/config.js";
import * as apns from "../../src/server/apns.js";
import type { RuntimeEvent } from "../../src/shared/types.js";
import { fakeRuntime } from "../helpers/server.js";
import { byText, byTuple } from "../helpers/sort";
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const event: RuntimeEvent = {
  id: "evt-1",
  botId: "shared",
  runId: "run",
  kind: "completed",
  title: "Work complete",
  occurredAt: "2026-09-29T12:00:00Z",
};
function storeWithUsers() {
  const store = new Store(":memory:");
  for (const id of ["one", "two"])
    store.accounts.user({ id, name: id, email: `${id}@example.test` });
  return store;
}
it("persists durable event discovery with participant/routine recipient semantics and deduplicates replay", () => {
  const store = storeWithUsers();
  store.submissions.participate("run", "one");
  store.events.recordEvents([event], "cursor-1");
  store.events.recordEvents([event], "cursor-1");
  expect(store.events.cursor()).toBe("cursor-1");
  expect(store.notifications.outbox()).toHaveLength(1);
  store.routines.routineRecipients("shared", "routine", ["two"]);
  store.events.recordEvents([{ ...event, id: "routine-event", routineId: "routine" }], "cursor-2");
  expect(store.notifications.outbox().map((x) => x.user_id)).toEqual(["one", "two"]);
  expect(
    JSON.parse(store.notifications.outbox().find((x) => x.user_id === "two")!.payload).url,
  ).toBe("/?bot=shared&routine=routine");
  store.close();
});
it("names the assistant and quotes the reply in queued notifications", () => {
  const store = storeWithUsers();
  store.submissions.participate("run", "one");
  store.botNames = new Map([["shared", "Nic's Chief"]]);
  // A reply's Markdown reaches the notification as its words; inline code keeps its contents.
  store.events.recordEvents(
    [
      {
        ...event,
        title: "Nic's Chief replied",
        body: "**Tailscale is up** on the NAS.\n\nRun `tailscale __status__`.",
      },
    ],
    "cursor-1",
  );
  expect(JSON.parse(store.notifications.outbox()[0]!.payload)).toMatchObject({
    title: "Nic's Chief",
    body: "Tailscale is up on the NAS. Run tailscale __status__.",
  });
  store.close();
});
it("keeps completion pending without a subscription and retries failed delivery without resending successful endpoints", async () => {
  const store = storeWithUsers();
  store.submissions.participate("run", "one");
  store.events.recordEvents([event], "cursor-1");
  const seen: string[] = [];
  const runtime = fakeRuntime({
    capabilities: async () =>
      capabilitiesFixture({
        idempotency: { supported: false },
        durableEvents: { supported: false },
      }),
  });
  const worker = new BackgroundWorker(
    store,
    runtime,
    loadConfig({ HOUSEHOLD_EMAILS: "one@example.test,two@example.test" }),
    async (subscription) => {
      seen.push(subscription.endpoint);
      if (
        subscription.endpoint.includes("retry") &&
        seen.filter((x) => x.includes("retry")).length === 1
      )
        throw new Error("Temporary network failure");
    },
  );
  await worker.tick();
  expect(store.notifications.outbox()).toHaveLength(1);
  for (const endpoint of ["https://push.example.test/ok", "https://push.example.test/retry"])
    store.notifications.subscribe("one", { endpoint, keys: { p256dh: "key", auth: "auth" } });
  await worker.tick();
  expect(seen).toHaveLength(2);
  store.db.prepare("UPDATE outbox SET next_attempt=0").run();
  await worker.tick();
  expect(seen.filter((x) => x.endsWith("/ok"))).toHaveLength(1);
  expect(seen.filter((x) => x.endsWith("/retry"))).toHaveLength(2);
  expect(store.notifications.outbox()).toHaveLength(0);
  store.close();
});
it("recovers admission receipts before event discovery so recovered completions notify their sender", async () => {
  const store = storeWithUsers();
  store.submissions.intent({
    requestId: "request",
    botId: "shared",
    senderId: "one",
    text: "Hello",
    attachments: [],
  });
  const runtime = fakeRuntime({
    capabilities: async () =>
      capabilitiesFixture({
        idempotency: { supported: true },
        durableEvents: { supported: true },
      }),
    lookupSubmission: async () => ({
      requestId: "request",
      status: "accepted",
      runId: "run",
    }),
    discoverEvents: async () => ({ cursor: "recovered", events: [event] }),
  });
  const worker = new BackgroundWorker(
    store,
    runtime,
    loadConfig({ HOUSEHOLD_EMAILS: "one@example.test,two@example.test" }),
  );
  await worker.tick();
  expect(store.submissions.submission("request")!.receipt.status).toBe("accepted");
  expect(store.notifications.outbox()[0]!.user_id).toBe("one");
  expect(store.events.cursor()).toBe("recovered");
  store.close();
});
it("retains a discovered completion until admission attribution arrives, even after its cursor advances", () => {
  const store = storeWithUsers();
  store.events.recordEvents([event], "advanced");
  expect(store.notifications.outbox()).toHaveLength(0);
  store.submissions.participate("run", "one");
  store.events.enqueueKnownEvents();
  expect(store.notifications.outbox()[0]!.user_id).toBe("one");
  expect(store.events.cursor()).toBe("advanced");
  store.close();
});
it("delivers an existing outbox while the runtime is offline", async () => {
  const store = storeWithUsers();
  store.submissions.participate("run", "one");
  store.events.recordEvents([event], "cursor");
  store.notifications.subscribe("one", {
    endpoint: "https://push.example.test/device",
    keys: { p256dh: "key", auth: "auth" },
  });
  const runtime = fakeRuntime({
    capabilities: async () => {
      throw new Error("The runtime is offline");
    },
  });
  let deliveries = 0;
  const worker = new BackgroundWorker(
    store,
    runtime,
    loadConfig({ HOUSEHOLD_EMAILS: "one@example.test,two@example.test" }),
    async () => {
      deliveries++;
    },
  );
  await worker.tick();
  expect(deliveries).toBe(1);
  expect(store.notifications.outbox()).toHaveLength(0);
  store.close();
});
it("delivers durable alerts while receipt recovery waits, then delivers recovered completions to their sender", async () => {
  const store = storeWithUsers();
  store.submissions.participate("previous-run", "two");
  store.events.recordEvents(
    [{ ...event, id: "previous", runId: "previous-run" }],
    "previous-cursor",
  );
  store.submissions.intent({
    requestId: "request",
    botId: "shared",
    senderId: "one",
    text: "Hello",
    attachments: [],
  });
  for (const user of ["one", "two"])
    store.notifications.subscribe(user, {
      endpoint: `https://push.example.test/${user}`,
      keys: { p256dh: "key", auth: "auth" },
    });
  const entered = deferred(),
    release = deferred();
  const discoverEvents = vi.fn(async () => ({ cursor: "recovered", events: [event] }));
  const submit = vi.fn();
  const runtime = fakeRuntime({
    capabilities: async () =>
      capabilitiesFixture({ idempotency: { supported: true }, durableEvents: { supported: true } }),
    lookupSubmission: async () => {
      entered.resolve();
      await release.promise;
      return { requestId: "request", status: "accepted" as const, runId: "run" };
    },
    discoverEvents,
    submit,
  });
  const sent: string[] = [];
  const worker = new BackgroundWorker(store, runtime, household(), async (subscription) => {
    sent.push(subscription.endpoint);
  });
  const tick = worker.tick();
  try {
    await entered.promise;
    // Recovery is still waiting; delivery reads the roster for the badge first.
    await vi.waitFor(() => expect([...sent]).toEqual(["https://push.example.test/two"]));
    expect(discoverEvents).not.toHaveBeenCalled();
    expect(store.events.cursor()).toBe("previous-cursor");
  } finally {
    release.resolve();
    await tick;
    await worker.stop();
  }
  expect(sent).toEqual(["https://push.example.test/two", "https://push.example.test/one"]);
  expect(store.submissions.submission("request")!.receipt.status).toBe("accepted");
  expect(store.events.cursor()).toBe("recovered");
  expect(store.notifications.outbox()).toHaveLength(0);
  expect(submit).not.toHaveBeenCalled();
  store.close();
});
it("keeps each job nonoverlapping across repeated ticks while other jobs are stalled", async () => {
  const store = storeWithUsers();
  store.submissions.intent({
    requestId: "request",
    botId: "shared",
    senderId: "one",
    text: "Hello",
    attachments: [],
  });
  store.notifications.subscribe("one", {
    endpoint: "https://push.example.test/one",
    keys: { p256dh: "key", auth: "auth" },
  });
  queue(store, "first", Date.now());
  const receipt = deferred(),
    discovery = deferred();
  const delivery = deferred(),
    live = deferred();
  const capabilities = vi.fn(async () =>
    capabilitiesFixture({ idempotency: { supported: true }, durableEvents: { supported: true } }),
  );
  const lookupSubmission = vi.fn(async () => {
    await receipt.promise;
    return { requestId: "request", status: "accepted" as const, runId: "run" };
  });
  const discoverEvents = vi.fn(async () => {
    await discovery.promise;
    return { events: [], cursor: "advanced" };
  });
  const send = vi.fn(async () => {
    await delivery.promise;
  });
  const worker = new BackgroundWorker(
    store,
    fakeRuntime({ capabilities, lookupSubmission, discoverEvents }),
    household(),
    send,
  );
  const liveTick = vi.spyOn(worker.live, "tick").mockImplementation(async () => {
    await live.promise;
  });
  const ticks = [worker.tick(), worker.tick(), worker.tick()];
  try {
    await vi.waitFor(() => expect(lookupSubmission).toHaveBeenCalledTimes(1));
    expect(capabilities).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(liveTick).toHaveBeenCalledTimes(1);
    expect(discoverEvents).not.toHaveBeenCalled();
    expect(worker.discoveryEnabled).toBe(true);
    receipt.resolve();
    await vi.waitFor(() => expect(discoverEvents).toHaveBeenCalledTimes(1));
    // The pass also read the default runtime's capabilities for discovery; no later pass reads any.
    const reads = capabilities.mock.calls.length;
    delivery.resolve();
    await vi.waitFor(() => expect(store.notifications.outbox()).toHaveLength(0));
    queue(store, "second", Date.now());
    ticks.push(worker.tick());
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(capabilities).toHaveBeenCalledTimes(reads);
    expect(discoverEvents).toHaveBeenCalledTimes(1);
    expect(liveTick).toHaveBeenCalledTimes(1);
  } finally {
    receipt.resolve();
    discovery.resolve();
    delivery.resolve();
    live.resolve();
    await Promise.all(ticks);
    await worker.stop();
    liveTick.mockRestore();
  }
  expect(send).toHaveBeenCalledTimes(2);
  expect(store.notifications.outbox()).toHaveLength(0);
  expect(store.events.cursor()).toBe("advanced");
  store.close();
});
it("continues scheduled delivery during slow recovery without overlapping recovery passes", async () => {
  vi.useFakeTimers();
  const store = storeWithUsers();
  store.submissions.intent({
    requestId: "request",
    botId: "shared",
    senderId: "one",
    text: "Hello",
    attachments: [],
  });
  store.notifications.subscribe("one", {
    endpoint: "https://push.example.test/one",
    keys: { p256dh: "key", auth: "auth" },
  });
  queue(store, "first", Date.now());
  const release = deferred();
  const lookupSubmission = vi.fn(async () => {
    await release.promise;
    return null;
  });
  const send = vi.fn(async () => {});
  const worker = new BackgroundWorker(
    store,
    fakeRuntime({
      capabilities: async () =>
        capabilitiesFixture({
          idempotency: { supported: true },
          durableEvents: { supported: false },
        }),
      lookupSubmission,
    }),
    household(),
    send,
  );
  try {
    worker.start();
    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    queue(store, "second", Date.now());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(lookupSubmission).toHaveBeenCalledTimes(1);
    const stopping = worker.stop();
    release.resolve();
    await stopping;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lookupSubmission).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    release.resolve();
    await worker.stop();
    store.close();
    vi.useRealTimers();
  }
});
it.each(["runtime", "outbox", "live"] as const)(
  "drains every job before closing APNs when %s settles last",
  async (last) => {
    const store = storeWithUsers();
    store.submissions.intent({
      requestId: "request",
      botId: "shared",
      senderId: "one",
      text: "Hello",
      attachments: [],
    });
    queue(store, "existing", Date.now());
    store.accounts.nativeSession("session", "one", Date.now() + 60_000);
    store.devices.registerNativeDevice("one", "session", "phone", "ab".repeat(32), "sandbox");
    const gates = { runtime: deferred(), outbox: deferred(), live: deferred() };
    const finished = { runtime: deferred(), outbox: deferred(), live: deferred() };
    const close = vi.fn();
    const sender = Object.assign(
      vi.fn(async () => {
        await gates.outbox.promise;
        finished.outbox.resolve();
      }),
      {
        close,
        liveActivity: vi.fn(async () => {}),
        clear: vi.fn(async () => {}),
        refresh: vi.fn(async () => {}),
        badge: vi.fn(async () => {}),
      },
    );
    const factory = vi.spyOn(apns, "createApnsSender").mockReturnValue(sender);
    const config = household();
    config.apns = {
      teamId: "team",
      keyId: "key",
      topic: "test",
      privateKeyFile: "unused",
      environment: "sandbox",
    };
    const discoverEvents = vi.fn(async () => {
      await gates.runtime.promise;
      finished.runtime.resolve();
      return { events: [event], cursor: "recovered" };
    });
    const worker = new BackgroundWorker(
      store,
      fakeRuntime({
        capabilities: async () =>
          capabilitiesFixture({
            idempotency: { supported: true },
            durableEvents: { supported: true },
          }),
        lookupSubmission: async () => ({ requestId: "request", status: "accepted", runId: "run" }),
        discoverEvents,
      }),
      config,
    );
    const liveTick = vi.spyOn(worker.live, "tick").mockImplementation(async () => {
      await gates.live.promise;
      finished.live.resolve();
    });
    const tick = worker.tick();
    let stopped = false;
    try {
      await vi.waitFor(() => expect(discoverEvents).toHaveBeenCalledTimes(1));
      expect(sender).toHaveBeenCalledTimes(1);
      expect(liveTick).toHaveBeenCalledTimes(1);
      const stop = worker.stop();
      expect(worker.stop()).toBe(stop);
      const stopping = stop.then(() => {
        stopped = true;
      });
      for (const name of ["runtime", "outbox", "live"] as const)
        if (name !== last) {
          gates[name].resolve();
          await finished[name].promise;
        }
      await worker.tick();
      expect(stopped).toBe(false);
      expect(close).not.toHaveBeenCalled();
      gates[last].resolve();
      await stopping;
      await tick;
      expect(sender).toHaveBeenCalledTimes(2);
      expect(store.notifications.outbox()).toHaveLength(0);
      expect(store.events.cursor()).toBe("recovered");
      expect(close).toHaveBeenCalledTimes(1);
      await worker.stop();
      await worker.tick();
      expect(close).toHaveBeenCalledTimes(1);
      expect(discoverEvents).toHaveBeenCalledTimes(1);
      expect(liveTick).toHaveBeenCalledTimes(1);
    } finally {
      Object.values(gates).forEach((gate) => gate.resolve());
      await tick;
      await worker.stop();
      liveTick.mockRestore();
      factory.mockRestore();
      store.close();
    }
  },
);
it("lists explicit routine recipients without adding bot followers", () => {
  const store = storeWithUsers();
  store.routines.routineRecipients("shared", "routine", ["one"]);
  store.personalState.savePreferences("two", {
    presentation: "simple",
    theme: "system",
    favorites: [],
    sections: [],
    followBots: ["shared"],
  });
  expect(store.routines.getRoutineRecipients("shared", "routine")).toEqual(["one"]);
  expect(store.notifications.recipients({ ...event, routineId: "routine" })).toEqual([
    "one",
    "two",
  ]);
  store.close();
});
const day = 86400000;
const offline = fakeRuntime({
  capabilities: async () => {
    throw new Error("The runtime is offline");
  },
});
const household = () => loadConfig({ HOUSEHOLD_EMAILS: "one@example.test,two@example.test" });
const outboxRow = (store: Store, id: string) =>
  store.db.prepare("SELECT state,attempts,last_error FROM outbox WHERE id=?").get(id) as
    | { state: string; attempts: number; last_error: string | null }
    | undefined;
function queue(store: Store, id: string, createdAt: number, state = "pending", userId = "one") {
  store.db
    .prepare("INSERT INTO outbox(id,event_id,user_id,payload,state,created_at) VALUES(?,?,?,?,?,?)")
    .run(
      id,
      `event-${id}`,
      userId,
      JSON.stringify({ title: id, body: "", url: "/", tag: id }),
      state,
      createdAt,
    );
}
it("gives up after 12 attempts and keeps the last delivery error", async () => {
  const store = storeWithUsers();
  store.notifications.subscribe("one", {
    endpoint: "https://push.example.test/down",
    keys: { p256dh: "key", auth: "auth" },
  });
  queue(store, "stuck", Date.now());
  const warnings: string[] = [];
  const log = {
    info() {},
    warn: (...args: unknown[]) => {
      warnings.push(String(args[1]));
    },
    error() {},
  };
  const worker = new BackgroundWorker(
    store,
    offline,
    household(),
    async () => {
      throw Object.assign(new Error("Push service unavailable"), { statusCode: 503 });
    },
    undefined,
    log,
  );
  for (let attempt = 1; attempt <= 12; attempt++) {
    store.db.prepare("UPDATE outbox SET next_attempt=0").run();
    await worker.tick();
    expect(outboxRow(store, "stuck")).toMatchObject({
      attempts: attempt,
      state: attempt < 12 ? "pending" : "failed",
    });
  }
  expect(outboxRow(store, "stuck")!.last_error).toBe("Web Push 503: Push service unavailable");
  expect(warnings.filter((message) => message.startsWith("Gave up"))).toHaveLength(1);
  expect(worker.webPush.lastError).toBe("Web Push 503: Push service unavailable");
  expect(worker.loop.consecutiveFailures).toBe(0);
  store.close();
});
it.each([
  { failure: "unavailable", freshAttempts: 1 },
  { failure: "timed out", freshAttempts: 0 },
])(
  "keeps a fresh digest's retry budget when an older send is $failure",
  async ({ failure, freshAttempts }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 9, 1) });
    const store = storeWithUsers();
    const down = "https://push.example.test/down";
    const healthy = "https://push.example.test/healthy";
    const keys = { p256dh: "key", auth: "auth" };
    store.notifications.subscribe("one", { endpoint: down, keys });
    const enqueue = (id: string) => {
      store.notifications.queueNotification(id, "one", {
        title: "Sage",
        body: id,
        url: "/?bot=shared",
        tag: id,
        kind: "completed",
        botId: "shared",
        queuedAt: Date.now(),
      });
      return store.notifications.outbox().find((row) => JSON.parse(row.payload).tag === id)!.id;
    };
    let recovered = false;
    const calls: { endpoint: string; body: string }[] = [];
    const worker = new BackgroundWorker(
      store,
      offline,
      household(),
      async ({ endpoint }, payload) => {
        calls.push({ endpoint, body: JSON.parse(payload).body });
        if (!recovered && endpoint === down) throw new Error(failure);
      },
    );
    try {
      const old = enqueue("old");
      for (let attempt = 1; attempt <= 11; attempt++) {
        await worker.tick();
        vi.setSystemTime(Date.now() + 1000 * 2 ** attempt);
      }
      expect(store.notifications.endpointRetry(old, down)?.attempts).toBe(11);
      store.personalState.savePreferences("one", {
        ...store.personalState.preferences("one"),
        notifications: { timezone: "UTC", batchMinutes: 5 },
      });
      const fresh = [enqueue("fresh"), enqueue("newer")];
      store.notifications.subscribe("one", { endpoint: healthy, keys });
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await worker.tick();
      expect(outboxRow(store, old)).toMatchObject({ state: "failed", attempts: 12 });
      for (const id of fresh) {
        expect(outboxRow(store, id)).toMatchObject({ state: "pending", attempts: freshAttempts });
        expect(store.notifications.endpointRetry(id, down)?.attempts ?? 0).toBe(freshAttempts);
        expect(store.notifications.delivered(id, healthy)).toBe(true);
      }
      expect(calls.filter(({ endpoint }) => endpoint === healthy)).toEqual([
        { endpoint: healthy, body: "old" },
        { endpoint: healthy, body: "fresh · newer" },
      ]);
      recovered = true;
      calls.length = 0;
      vi.setSystemTime(Date.now() + 1999);
      await worker.tick();
      expect(calls).toEqual([]);
      vi.setSystemTime(Date.now() + 1);
      await worker.tick();
      expect(calls).toEqual([{ endpoint: down, body: "fresh · newer" }]);
      for (const id of fresh) expect(outboxRow(store, id)?.state).toBe("delivered");
    } finally {
      await worker.stop();
      store.close();
      vi.useRealTimers();
    }
  },
);
it("expires day-old pending notifications even when partly delivered or never deliverable", async () => {
  const store = storeWithUsers();
  const old = Date.now() - day - 3600000;
  queue(store, "partly-delivered", old);
  store.notifications.markDelivered("partly-delivered", "https://push.example.test/first");
  queue(store, "no-subscription", old, "pending", "two");
  queue(store, "recent", Date.now() - day + 3600000);
  queue(store, "unknown-age", 0);
  queue(store, "already-delivered", old, "delivered");
  await new BackgroundWorker(store, offline, household(), async () => {
    throw new Error("not reached");
  }).tick();
  expect(
    Object.fromEntries(
      ["partly-delivered", "no-subscription", "recent", "unknown-age", "already-delivered"].map(
        (id) => [id, outboxRow(store, id)!.state],
      ),
    ),
  ).toEqual({
    "partly-delivered": "expired",
    "no-subscription": "expired",
    recent: "pending",
    "unknown-age": "pending",
    "already-delivered": "delivered",
  });
  store.close();
});
it("delivers notifications without an assistant, and one failing notification never blocks the rest", async () => {
  const store = storeWithUsers();
  store.notifications.subscribe("one", {
    endpoint: "https://push.example.test/one",
    keys: { p256dh: "key", auth: "auth" },
  });
  const push = (id: string, botId?: string) =>
    store.notifications.queueNotification(id, "one", {
      title: id,
      body: "",
      url: "/",
      tag: id,
      ...(botId ? { botId, kind: "approval" } : {}),
    });
  push("test-push");
  push("poisoned", "poison");
  push("after-poison", "shared");
  const presentation = store.presentations.presentation.bind(store.presentations);
  vi.spyOn(store.presentations, "presentation").mockImplementation((botId) => {
    if (botId === "poison") throw new Error("boom");
    return presentation(botId);
  });
  const sent: string[] = [];
  await new BackgroundWorker(store, offline, household(), async (_subscription, payload) => {
    sent.push(JSON.parse(payload).title);
  }).tick();
  expect(sent).toEqual(["test-push", "after-poison"]);
  const poisoned = store.db
    .prepare("SELECT state,attempts,last_error FROM outbox WHERE event_id='poisoned'")
    .get();
  expect(poisoned).toEqual({ state: "pending", attempts: 1, last_error: "Delivery error: boom" });
  store.close();
});
it("re-sweeps only events from the last day for new recipients", () => {
  const store = storeWithUsers();
  store.events.recordEvents(
    [
      { ...event, id: "old" },
      { ...event, id: "recent" },
    ],
    "cursor",
  );
  store.db
    .prepare("UPDATE notification_events SET created_at=? WHERE id='old'")
    .run(Date.now() - 2 * day);
  store.personalState.savePreferences("two", {
    presentation: "simple",
    theme: "system",
    favorites: [],
    sections: [],
    followBots: ["shared"],
  });
  store.events.enqueueKnownEvents();
  expect(store.db.prepare("SELECT event_id FROM outbox WHERE user_id='two'").all()).toEqual([
    { event_id: "recent" },
  ]);
  store.close();
});
it("prunes expired sessions and month-old settled notifications without breaking a pending batch", () => {
  const store = storeWithUsers();
  const old = Date.now() - 31 * day;
  store.accounts.session("expired", "one", "csrf", Date.now() - 1);
  store.db.prepare("INSERT INTO session_confirmations VALUES('expired',?)").run(Date.now() - day);
  store.accounts.session("current", "one", "csrf", Date.now() + day);
  queue(store, "old-in-shared-batch", old, "delivered");
  queue(store, "waiting-in-shared-batch", Date.now());
  queue(store, "old-alone", old, "expired");
  queue(store, "old-event-still-known", old, "delivered");
  queue(store, "old-pending", old);
  store.db
    .prepare("INSERT INTO notification_events VALUES('event-old-event-still-known','{}',?)")
    .run(Date.now());
  for (const id of ["old-in-shared-batch", "old-alone", "old-event-still-known"])
    store.notifications.markDelivered(id, "https://push.example.test/device");
  const batch = (id: string, ...items: string[]) => {
    store.db
      .prepare("INSERT INTO notification_batches VALUES(?,?,?)")
      .run(id, "one", JSON.stringify({ title: id, body: "", url: "/?view=today", tag: id }));
    for (const item of items)
      store.db.prepare("INSERT INTO notification_batch_items VALUES(?,?)").run(item, id);
  };
  batch("shared", "old-in-shared-batch", "waiting-in-shared-batch");
  batch("emptied", "old-alone");
  expect(store.retention.pruneRetention()).toEqual({ sessions: 1, notifications: 2 });
  const ids = (sql: string) =>
    (store.db.prepare(sql).all() as { id: string }[]).map((row) => row.id).sort();
  expect(ids("SELECT id FROM outbox")).toEqual([
    "old-event-still-known",
    "old-pending",
    "waiting-in-shared-batch",
  ]);
  expect(ids("SELECT outbox_id AS id FROM delivered")).toEqual(["old-event-still-known"]);
  expect(ids("SELECT id FROM notification_batches")).toEqual(["shared"]);
  expect(ids("SELECT hash AS id FROM sessions")).toEqual(["current"]);
  expect(store.db.prepare("SELECT count(*) AS count FROM session_confirmations").get()).toEqual({
    count: 0,
  });
  const groups = store.notifications.deliveryGroups();
  expect(groups.find((group) => group.id === "shared")!.items.map((row) => row.id)).toEqual([
    "waiting-in-shared-batch",
  ]);
  store.close();
});
it("delivers security alerts at once, through quiet hours and digest batching, and coalesces repeats", async () => {
  const store = storeWithUsers();
  const hour = new Date().getUTCHours(),
    at = (offset: number) => `${String((hour + offset + 24) % 24).padStart(2, "0")}:00`;
  store.personalState.savePreferences("one", {
    ...store.personalState.preferences("one"),
    notifications: { timezone: "UTC", quietStart: at(-1), quietEnd: at(1), batchMinutes: 10 },
  });
  store.notifications.subscribe("one", {
    endpoint: "https://push.example.test/one",
    keys: { p256dh: "key", auth: "auth" },
  });
  store.notifications.queueNotification("evt-quiet", "one", {
    title: "Work complete",
    body: "",
    url: "/?bot=shared",
    tag: "evt-quiet",
    kind: "completed",
    botId: "shared",
    queuedAt: Date.now(),
  });
  const alert = {
    title: "System terminal opened",
    body: "one opened the system terminal.",
    url: "/?computer=1",
    tag: "terminal-open:abc:1",
    kind: "security",
    queuedAt: Date.now(),
  };
  expect(store.notifications.queueNotification("terminal-open:abc:1", "one", alert)).toBe(true);
  expect(store.notifications.queueNotification("terminal-open:abc:1", "one", alert)).toBe(false);
  const sent: string[] = [];
  const runtime = fakeRuntime({
    capabilities: async () =>
      capabilitiesFixture({
        idempotency: { supported: false },
        durableEvents: { supported: false },
      }),
  });
  const worker = new BackgroundWorker(
    store,
    runtime,
    loadConfig({ HOUSEHOLD_EMAILS: "one@example.test,two@example.test" }),
    async (_subscription, payload) => {
      sent.push(JSON.parse(payload).title);
    },
  );
  await worker.tick();
  expect(sent).toEqual(["System terminal opened"]);
  expect(store.notifications.outbox().map((row) => JSON.parse(row.payload).kind)).toEqual([
    "completed",
  ]);
  store.close();
});

it("drains the worker before closing its runtime and database", async () => {
  const store = storeWithUsers();
  store.submissions.intent({
    requestId: "shutdown",
    botId: "shared",
    senderId: "one",
    text: "Hello",
    attachments: [],
  });
  const entered = deferred(),
    release = deferred();
  const close = vi.fn(async () => {});
  const runtime = fakeRuntime({
    capabilities: async () =>
      capabilitiesFixture({
        idempotency: { supported: true },
        durableEvents: { supported: false },
      }),
    lookupSubmission: async () => {
      entered.resolve();
      await release.promise;
      return null;
    },
    listBots: async () => [],
    close,
  });
  const { app, worker } = await createApp(household(), runtime, { store, background: false });
  await app.ready();
  const tick = worker.tick();
  await entered.promise;
  const stop = vi.spyOn(worker, "stop");
  const closing = app.close();
  try {
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(close).not.toHaveBeenCalled();
    expect(store.accounts.users()).toHaveLength(2);
  } finally {
    release.resolve();
    await Promise.all([tick, closing]);
  }
  expect(close).toHaveBeenCalledTimes(1);
  expect(() => store.accounts.users()).toThrow(/database is not open/i);
});

it("never replaces settled admission with a delayed uncertain or conflicting receipt", () => {
  const store = storeWithUsers();
  try {
    for (const status of ["accepted", "rejected", "interrupted"] as const) {
      store.submissions.intent({
        requestId: status,
        botId: "shared",
        senderId: "one",
        text: "Hello",
        attachments: [],
      });
      const settled = {
        requestId: status,
        status,
        ...(status === "accepted" ? { messageId: "message" } : {}),
      };
      store.submissions.receipt(settled);
      store.submissions.receipt({ requestId: status, status: "uncertain" });
      store.submissions.receipt({
        requestId: status,
        status: status === "accepted" ? "rejected" : "accepted",
      });
      expect(store.submissions.submission(status)?.receipt).toEqual(settled);
    }
  } finally {
    store.close();
  }
});

it("preserves a reviewed interruption retry as the only explicit reopening of rejection", () => {
  const store = storeWithUsers();
  try {
    store.submissions.intent({
      requestId: "reviewed",
      botId: "shared",
      senderId: "one",
      text: "Hello",
      attachments: [],
    });
    store.submissions.receipt(
      { requestId: "reviewed", status: "rejected" },
      "interruption_pending",
    );
    store.submissions.receipt(
      { requestId: "reviewed", status: "accepted", runId: "run" },
      undefined,
      true,
    );
    expect(store.submissions.submission("reviewed")?.receipt.status).toBe("accepted");
    expect(store.submissions.participants("run")).toEqual(["one"]);
  } finally {
    store.close();
  }
});

it.each([404, 410, 500])("handles web push status %i for queued notifications", async (status) => {
  const store = storeWithUsers();
  const endpoint = "https://push.example.test/device",
    healthy = "https://push.example.test/healthy";
  store.notifications.subscribe("one", { endpoint, keys: { p256dh: "key", auth: "auth" } });
  store.notifications.subscribe("one", {
    endpoint: healthy,
    keys: { p256dh: "key", auth: "auth" },
  });
  queue(store, "first-push", Date.now());
  queue(store, "second-push", Date.now());
  store.db
    .prepare("INSERT INTO notification_batches VALUES(?,?,?)")
    .run("push-batch", "one", JSON.stringify({ title: "Batch", body: "", url: "/", tag: "batch" }));
  for (const id of ["first-push", "second-push"])
    store.db.prepare("INSERT INTO notification_batch_items VALUES(?,?)").run(id, "push-batch");
  const sender = vi.fn(async (subscription: { endpoint: string }) => {
    if (subscription.endpoint === endpoint)
      throw Object.assign(new Error("push failure"), { statusCode: status });
  });
  try {
    await new BackgroundWorker(store, offline, household(), sender).tick();
    // One batched send per endpoint; only the dead endpoint is pruned, and only on 404/410.
    expect(sender).toHaveBeenCalledTimes(2);
    expect(sender.mock.calls.map((call) => call[0].endpoint).sort()).toEqual(
      [endpoint, healthy].sort(),
    );
    expect(
      store.notifications
        .subscriptions("one")
        .map((item) => item.endpoint)
        .sort(byText),
    ).toEqual((status === 500 ? [endpoint, healthy] : [healthy]).sort());
    for (const id of ["first-push", "second-push"]) {
      expect(store.notifications.delivered(id, healthy)).toBe(true);
      // A dead endpoint is recorded apart, so it never reads as having shown the notification.
      expect(store.notifications.delivered(id, endpoint)).toBe(false);
      expect(store.notifications.delivered(id, `dead:${endpoint}`)).toBe(status !== 500);
      expect(outboxRow(store, id)?.state).toBe(status === 500 ? "pending" : "delivered");
    }
  } finally {
    store.close();
  }
});

// A browser whose member's session lapsed still holds that member's subscription. When the next
// member signs in there and subscribes, the endpoint moves, and no push for the first reaches it.
const sharedKeys = { p256dh: "shared-key", auth: "shared-auth" };
it("sends nothing of one member to an endpoint another member has taken over, and everything of the other", async () => {
  const store = storeWithUsers();
  const shared = "https://push.example.test/shared",
    elsewhere = "https://push.example.test/elsewhere";
  store.notifications.subscribe("one", { endpoint: shared, keys: sharedKeys });
  store.notifications.subscribe("one", {
    endpoint: elsewhere,
    keys: { p256dh: "other-key", auth: "other-auth" },
  });
  store.notifications.subscribe("two", { endpoint: shared, keys: sharedKeys });
  queue(store, "for-one", Date.now(), "pending", "one");
  queue(store, "for-two", Date.now(), "pending", "two");
  const sent: [string, string][] = [];
  const sender = vi.fn(async (subscription: { endpoint: string }, payload: string) => {
    sent.push([subscription.endpoint, JSON.parse(payload).tag]);
  });
  try {
    await new BackgroundWorker(store, offline, household(), sender).tick();
    expect(sent.sort(byTuple)).toEqual([
      [elsewhere, "for-one"],
      [shared, "for-two"],
    ]);
    expect(outboxRow(store, "for-one")?.state).toBe("delivered");
    expect(outboxRow(store, "for-two")?.state).toBe("delivered");
  } finally {
    store.close();
  }
});

it("stops a push already being delivered to a member's endpoints when another member takes one of them meanwhile", async () => {
  const store = storeWithUsers();
  const first = "https://push.example.test/first",
    shared = "https://push.example.test/shared";
  store.notifications.subscribe("one", {
    endpoint: first,
    keys: { p256dh: "first-key", auth: "first-auth" },
  });
  store.notifications.subscribe("one", { endpoint: shared, keys: sharedKeys });
  queue(store, "for-one", Date.now(), "pending", "one");
  const sent: string[] = [];
  // Member two signs in on the shared browser while member one's push is on its way to the first.
  const sender = vi.fn(async (subscription: { endpoint: string }) => {
    sent.push(subscription.endpoint);
    if (subscription.endpoint === first)
      store.notifications.subscribe("two", { endpoint: shared, keys: sharedKeys });
  });
  try {
    await new BackgroundWorker(store, offline, household(), sender).tick();
    expect(sent).toEqual([first]);
    expect(store.notifications.subscriptions("two").map((item) => item.endpoint)).toEqual([shared]);
    // Nothing is left to retry: the push reached member one's other browser, and the taken one is recorded apart.
    expect(outboxRow(store, "for-one")?.state).toBe("delivered");
    expect(store.notifications.delivered("for-one", shared)).toBe(false);
    expect(store.notifications.delivered("for-one", `dead:${shared}`)).toBe(true);
    expect(store.notifications.delivered("for-one", first)).toBe(true);
  } finally {
    store.close();
  }
});

it.each([
  { name: "an alert", reached: false },
  { name: "a badge", reached: true },
])(
  "sends $name only to iPhones still signed in to the recipient when their turn comes",
  async ({ reached }) => {
    const store = storeWithUsers();
    const config = household();
    config.apns = {
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      topic: "test.agentinterface",
      privateKeyFile: "unused",
      environment: "sandbox",
    };
    const token = "cd".repeat(32);
    for (const session of ["desk", "phone"])
      store.accounts.nativeSession(session, "one", Date.now() + 100_000);
    store.devices.registerNativeDevice("one", "desk", "desk", "ab".repeat(32), "sandbox");
    store.devices.registerNativeDevice("one", "phone", "phone", token, "sandbox");
    store.devices.deviceActivity("one", "desk", "desk", "ios", "active");
    const alerts: string[] = [],
      badges: string[] = [];
    let handover = true;
    const worker = new BackgroundWorker(
      store,
      fakeRuntime({
        listBots: async () => [botFixture({ activity: "waiting" })],
        capabilities: async () => capabilitiesFixture(),
      }),
      config,
      undefined,
      async (device) => {
        alerts.push(device.deviceId);
        // While the device in use is being reached, member two signs in on the phone.
        if (handover) {
          store.accounts.deleteNativeSession("phone");
          store.accounts.nativeSession("phone-two", "two", Date.now() + 100_000);
          store.devices.registerNativeDevice("two", "phone-two", "phone", token, "sandbox");
        }
        if (!reached) throw new Error("Temporary outage");
      },
      undefined,
      undefined,
      undefined,
      undefined,
      async (device) => {
        badges.push(device.deviceId);
      },
    );
    try {
      queue(store, "for-one", Date.now());
      await worker.tick();
      expect({ alerts, badges }).toEqual({ alerts: ["desk"], badges: [] });
      // With the phone still member one's, the same delivery does reach it.
      handover = false;
      store.accounts.deleteNativeSession("phone-two");
      store.accounts.nativeSession("phone-again", "one", Date.now() + 100_000);
      store.devices.registerNativeDevice("one", "phone-again", "phone", token, "sandbox");
      alerts.length = 0;
      queue(store, "for-one-again", Date.now());
      await worker.tick();
      expect(reached ? badges : alerts).toContain("phone");
    } finally {
      await worker.stop();
      store.close();
    }
  },
);

it("coalesces BackgroundWorker.wake() bursts to WORKER_WAKE_MS and ignores wakes after stop", async () => {
  vi.useFakeTimers();
  const store = storeWithUsers();
  store.notifications.subscribe("one", {
    endpoint: "https://push.example.test/one",
    keys: { p256dh: "key", auth: "auth" },
  });
  const discoverEvents = vi.fn(async (cursor: string) => ({ cursor, events: [] }));
  const send = vi.fn(async () => {});
  const worker = new BackgroundWorker(
    store,
    fakeRuntime({
      capabilities: async () =>
        capabilitiesFixture({
          idempotency: { supported: false },
          durableEvents: { supported: true },
        }),
      discoverEvents,
      listBots: async () => [],
    }),
    household(),
    send,
  );
  try {
    queue(store, "woken", Date.now());
    // Ten rapid wakes collapse into a single pass after WORKER_WAKE_MS.
    for (let i = 0; i < 10; i++) worker.wake();
    await vi.advanceTimersByTimeAsync(WORKER_WAKE_MS - 1);
    expect(discoverEvents).toHaveBeenCalledTimes(0);
    expect(send).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(discoverEvents).toHaveBeenCalledTimes(1);

    // A pending wake is cancelled by stop(), and wakes after stop() are no-ops.
    queue(store, "after-stop", Date.now());
    worker.wake();
    await worker.stop();
    worker.wake();
    await vi.advanceTimersByTimeAsync(WORKER_WAKE_MS * 10);
    expect(discoverEvents).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    await worker.stop();
    store.close();
    vi.useRealTimers();
  }
});

it("wires runtime.watchRoster to wake the background worker on roster changes and unsubscribes on close", async () => {
  vi.useFakeTimers();
  const store = storeWithUsers();
  const rosterListeners = new Set<() => void>();
  const unwatch = vi.fn();
  const discoverEvents = vi.fn(async (cursor: string) => ({ cursor, events: [] }));
  const runtime = fakeRuntime({
    capabilities: async () =>
      capabilitiesFixture({
        idempotency: { supported: false },
        durableEvents: { supported: true },
      }),
    discoverEvents,
    listBots: async () => [],
    status: async () => ({ connected: true }),
    routines: async () => [],
    close: async () => {},
    watchRoster: (listener) => {
      rosterListeners.add(listener);
      return () => {
        rosterListeners.delete(listener);
        unwatch();
      };
    },
  });
  const { app } = await createApp(household(), runtime, { store, background: true });
  let subscribed = 0;
  try {
    await app.ready();
    // Initial start() pass runs once.
    await vi.waitFor(() => expect(discoverEvents).toHaveBeenCalledTimes(1));
    subscribed = rosterListeners.size;
    expect(subscribed).toBeGreaterThanOrEqual(1);
    // Firing watchRoster wakes the worker within WORKER_WAKE_MS (not 5000ms).
    for (const listener of rosterListeners) listener();
    await vi.advanceTimersByTimeAsync(WORKER_WAKE_MS);
    await vi.waitFor(() => expect(discoverEvents).toHaveBeenCalledTimes(2));
  } finally {
    await app.close();
    vi.useRealTimers();
  }
  expect(unwatch).toHaveBeenCalledTimes(subscribed);
  expect(rosterListeners.size).toBe(0);
});

it("delivers to other household members without waiting on a stalled endpoint", async () => {
  const store = storeWithUsers();
  const stuck = deferred();
  const oneStarted = deferred();
  const twoSent = deferred();
  for (const id of ["one", "two"]) {
    store.notifications.subscribe(id, {
      endpoint: `https://push.example.test/${id}`,
      keys: { p256dh: "key", auth: "auth" },
    });
    store.submissions.participate(`run-${id}`, id);
  }
  store.events.recordEvents(
    [
      { ...event, id: "e-one", runId: "run-one" },
      { ...event, id: "e-two", runId: "run-two" },
    ],
    "cursor-1",
  );
  const runtime = fakeRuntime({
    capabilities: async () =>
      capabilitiesFixture({
        idempotency: { supported: false },
        durableEvents: { supported: false },
      }),
    listBots: async () => [],
  });
  const worker = new BackgroundWorker(store, runtime, household(), async (subscription) => {
    if (subscription.endpoint.endsWith("/one")) {
      oneStarted.resolve();
      await stuck.promise;
      return;
    }
    twoSent.resolve();
  });
  const tick = worker.tick();
  try {
    await oneStarted.promise;
    await twoSent.promise;
    await vi.waitFor(() =>
      expect(store.notifications.outbox().map((row) => row.user_id)).toEqual(["one"]),
    );
  } finally {
    stuck.resolve();
    await tick;
    await worker.stop();
    store.close();
  }
});

it("skips a timed-out endpoint for remaining groups in the same pass while still delivering healthy endpoints", async () => {
  const store = storeWithUsers();
  store.notifications.subscribe("one", {
    endpoint: "https://push.example.test/timeout",
    keys: { p256dh: "key", auth: "auth" },
  });
  store.notifications.subscribe("one", {
    endpoint: "https://push.example.test/healthy",
    keys: { p256dh: "key", auth: "auth" },
  });
  for (const n of [1, 2, 3]) store.submissions.participate(`run-${n}`, "one");
  store.events.recordEvents(
    [1, 2, 3].map((n) => ({ ...event, id: `e-${n}`, runId: `run-${n}` })),
    "cursor-1",
  );
  const calls: string[] = [];
  const runtime = fakeRuntime({
    capabilities: async () =>
      capabilitiesFixture({
        idempotency: { supported: false },
        durableEvents: { supported: false },
      }),
    listBots: async () => [],
  });
  const worker = new BackgroundWorker(store, runtime, household(), async (subscription) => {
    calls.push(subscription.endpoint);
    if (subscription.endpoint.endsWith("/timeout")) {
      throw Object.assign(new Error("Request timed out"), { code: "ETIMEDOUT" });
    }
  });
  await worker.tick();
  expect(calls.filter((endpoint) => endpoint.endsWith("/timeout"))).toHaveLength(1);
  expect(calls.filter((endpoint) => endpoint.endsWith("/healthy"))).toHaveLength(3);
  const rows = store.db
    .prepare("SELECT event_id, attempts, last_error FROM outbox ORDER BY event_id")
    .all() as { event_id: string; attempts: number; last_error: string }[];
  expect(rows).toEqual([
    { event_id: "e-1", attempts: 1, last_error: expect.stringMatching(/timed out/i) },
    { event_id: "e-2", attempts: 0, last_error: expect.stringMatching(/timed out/i) },
    { event_id: "e-3", attempts: 0, last_error: expect.stringMatching(/timed out/i) },
  ]);
  await worker.stop();
  store.close();
});

it("isolates a failed capability check and backs off without holding later receipts or discovery", async () => {
  const store = storeWithUsers();
  for (const botId of ["broken", "healthy"])
    store.submissions.intent({
      requestId: botId,
      botId,
      senderId: "one",
      text: "Hi",
      attachments: [],
    });
  const checked: string[] = [];
  const worker = new BackgroundWorker(
    store,
    fakeRuntime({
      capabilities: async (botId) => {
        if (botId) checked.push(botId);
        if (botId === "broken") throw new Error("Unavailable");
        return capabilitiesFixture({
          idempotency: { supported: true },
          durableEvents: { supported: true },
        });
      },
      lookupSubmission: async (requestId) => ({ requestId, status: "accepted", runId: "run" }),
      discoverEvents: async () => ({ cursor: "moved", events: [] }),
    }),
    household(),
  );
  try {
    await worker.tick();
    await worker.tick();
    expect(store.events.cursor()).toBe("moved");
    expect(store.submissions.pending().map((x) => x.input.botId)).toEqual(["broken"]);
    expect(checked).toEqual(["broken", "healthy"]);
  } finally {
    await worker.stop();
    store.close();
  }
});

it("lets newly due reminders overtake a backlog while giving ordinary work a turn after four", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 9, 1) });
  const store = storeWithUsers();
  store.notifications.subscribe("one", {
    endpoint: "https://push.example.test/healthy",
    keys: { p256dh: "key", auth: "auth" },
  });
  for (const id of ["first", "second", "third"])
    store.notifications.queueNotification(id, "one", { title: id, body: "", url: "/", tag: id });
  const dueAt = Date.now() + 1000;
  const reminders = Array.from({ length: 5 }, (_, index) =>
    store.reminders.create({
      recipientId: "one",
      creatorId: "one",
      text: `Reminder ${index}`,
      at: new Date(dueAt).toISOString(),
    }),
  );
  const calls: string[] = [];
  const worker = new BackgroundWorker(store, offline, household(), async (_sub, payload) => {
    calls.push(JSON.parse(payload).tag);
    if (calls.length === 1) vi.setSystemTime(dueAt);
  });
  try {
    await worker.tick();
    const tags = reminders.map(({ id }) => `reminder:${id}`);
    expect(calls).toEqual(["first", ...tags.slice(0, 4), "second", tags[4], "third"]);
  } finally {
    await worker.stop();
    store.close();
    vi.useRealTimers();
  }
});
