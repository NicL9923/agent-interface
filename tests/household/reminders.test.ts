import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as webpush from "web-push";
import { apnsPayload } from "../../src/server/apns.js";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { createReminderMcpTools } from "../../src/server/mcp/reminder-tools.js";
import type { McpBotContext } from "../../src/server/mcp/wildbots-mcp.js";
import { BackgroundWorker } from "../../src/server/notifications.js";
import { fireDueReminders } from "../../src/server/reminders.js";
import { Store } from "../../src/server/store.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

// The real app, store and delivery worker. Only the push sender, the I/O edge, is a double.
const origin = "https://app.example.invalid";
const T = Date.parse("2026-11-07T18:00:00Z"); // Noon in Chicago.
const iso = (offset: number) => new Date(T + offset).toISOString();
const minute = 60_000;
const day = 86_400_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T);
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

const keys = webpush.generateVAPIDKeys();
const config = loadConfig({
  NODE_ENV: "production",
  APP_ORIGIN: origin,
  APP_DATABASE: ":memory:",
  GOOGLE_CLIENT_ID: "fixture-client",
  HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid,three@example.invalid",
  VAPID_PUBLIC_KEY: keys.publicKey,
  VAPID_PRIVATE_KEY: keys.privateKey,
  VAPID_SUBJECT: "mailto:one@example.invalid",
});
const runtime = () =>
  fakeRuntime({
    close: async () => {},
    listBots: async () => [],
    capabilities: async () =>
      ({ durableEvents: { supported: true }, idempotency: { supported: false } }) as never,
    discoverEvents: async () => ({ events: [], cursor: "" }),
  });

async function server() {
  const { app, store } = await createApp(config, runtime(), { background: false });
  cleanups.push(() => app.close());
  // Sessions outlive the days these tests move the clock through.
  const session = (id: string) => signIn(store, origin, id, { now: T + 30 * day });
  const headers = { one: session("one"), two: session("two"), three: session("three") };
  const call = (who: keyof typeof headers, method: "GET" | "POST", url: string, body?: object) =>
    app.inject({
      method,
      url: `/api${url}`,
      headers: headers[who],
      ...(body !== undefined ? { payload: body } : {}),
    });
  return { app, store, call, ...delivery(store) };
}

/** A delivery worker on this store, with one browser subscription per member. */
function delivery(store: Store, afterSend: () => void = () => {}) {
  const sent: { to: string; title: string; body: string; url: string; tag: string }[] = [];
  for (const id of ["one", "two", "three"])
    if (store.accounts.getUser(id))
      store.notifications.subscribe(id, {
        endpoint: `https://push.example.com/${id}`,
        keys: { p256dh: "p".repeat(20), auth: "a".repeat(20) },
      });
  const worker = new BackgroundWorker(store, runtime(), config, async (subscription, payload) => {
    sent.push({ to: subscription.endpoint.split("/").at(-1)!, ...JSON.parse(payload) });
    afterSend();
  });
  cleanups.push(() => worker.stop());
  return { sent, worker };
}
const at = async (worker: BackgroundWorker, offset: number) => {
  vi.setSystemTime(T + offset);
  await worker.tick();
};

it("alerts once at the exact time, without a model call, and opens Today at the reminder", async () => {
  const { call, sent, worker } = await server();
  const created = await call("one", "POST", "/reminders", {
    text: "Move the sprinkler",
    at: "2026-11-07T12:30:00-06:00",
  });
  expect(created.statusCode, created.body).toBe(200);
  const { id } = created.json().reminder;
  await at(worker, 30 * minute - 1);
  expect(sent).toEqual([]);
  // The fake runtime throws on submit, so reaching a model would fail this.
  await at(worker, 30 * minute);
  await at(worker, 31 * minute);
  expect(sent).toEqual([
    expect.objectContaining({
      to: "one",
      title: "Reminder",
      body: "Move the sprinkler",
      url: `/?view=today&reminder=${id}`,
      tag: `reminder:${id}`,
    }),
  ]);
  const list = (await call("one", "GET", "/reminders")).json();
  expect(list.reminders).toMatchObject([{ id, state: "due" }]);
});

it("delivers a reminder missed during downtime late, says so, and only once across restarts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "reminders-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "app.db");
  const first = new Store(path);
  first.accounts.user({ id: "one", name: "One", email: "one@example.invalid" });
  first.reminders.setTimezone("one", "America/Chicago");
  first.reminders.create({
    recipientId: "one",
    creatorId: "one",
    text: "Feed hens",
    at: iso(minute),
  });
  first.close();

  const restarted = async (offset: number) => {
    vi.setSystemTime(T + offset);
    const store = new Store(path);
    const { sent, worker } = delivery(store);
    await worker.tick();
    await worker.stop();
    store.close();
    return sent;
  };
  expect(await restarted(3 * 3_600_000)).toEqual([
    expect.objectContaining({
      body: "Late, it was due Sat, Nov 7, 12:01 PM CST. Feed hens",
    }),
  ]);
  expect(await restarted(3 * 3_600_000 + minute)).toEqual([]);
});

it("holds only another member's reminder for quiet hours, and names who set it", async () => {
  const { store, call, sent, worker } = await server();
  store.personalState.savePreferences("two", {
    ...store.personalState.preferences("two"),
    // 11:00 to 13:00 in Chicago covers the reminder.
    notifications: {
      timezone: "America/Chicago",
      quietStart: "11:00",
      quietEnd: "13:00",
      batchMinutes: 30,
    },
  });
  const own = await call("two", "POST", "/reminders", { text: "Own alarm", at: iso(minute) });
  expect(own.statusCode).toBe(200);
  await call("one", "POST", "/reminders", {
    text: "Call Grandma",
    at: iso(minute),
    recipientId: "two",
  });
  await at(worker, minute);
  // Your own sounds when you asked, neither held nor batched into a digest.
  expect(sent.map((push) => push.body)).toEqual(["Own alarm"]);
  await at(worker, 61 * minute);
  expect(sent.slice(1)).toEqual([
    expect.objectContaining({
      to: "two",
      title: "Reminder from one",
      body: "Set for Sat, Nov 7, 12:01 PM CST. Call Grandma",
    }),
  ]);
});

it("snoozes, finishes and undoes, withholding an alert that has not reached any device", async () => {
  const { store, call, sent, worker } = await server();
  const { id } = (
    await call("one", "POST", "/reminders", { text: "Stretch", at: iso(minute) })
  ).json().reminder;
  await at(worker, minute);
  const snoozed = await call("one", "POST", `/reminders/${id}/snooze`, { at: iso(11 * minute) });
  expect(snoozed.json().reminder.state).toBe("scheduled");
  await at(worker, 11 * minute);
  expect(sent.map((push) => push.body)).toEqual(["Stretch", "Stretch"]);
  expect((await call("one", "POST", `/reminders/${id}/done`)).json().reminder.state).toBe("done");
  expect((await call("one", "GET", "/reminders")).json().reminders).toEqual([]);
  // Undo of something already delivered does not send it again.
  expect((await call("one", "POST", `/reminders/${id}/restore`)).json().reminder.state).toBe("due");
  await at(worker, 12 * minute);
  expect(sent).toHaveLength(2);

  // Queued but held: cancel withholds it, undo sends it.
  store.personalState.savePreferences("two", {
    ...store.personalState.preferences("two"),
    notifications: {
      timezone: "America/Chicago",
      quietStart: "11:00",
      quietEnd: "13:00",
      batchMinutes: 0,
    },
  });
  const held = (
    await call("one", "POST", "/reminders", {
      text: "Mail",
      at: iso(13 * minute),
      recipientId: "two",
    })
  ).json().reminder.id;
  await at(worker, 13 * minute);
  await call("one", "POST", `/reminders/${held}/cancel`);
  await at(worker, 61 * minute);
  expect(sent).toHaveLength(2);
  expect((await call("one", "POST", `/reminders/${held}/restore`)).json().reminder.state).toBe(
    "scheduled",
  );
  await at(worker, 62 * minute);
  expect(sent.at(-1)).toMatchObject({ to: "two", body: expect.stringContaining("Mail") });
});

it("keeps a reminder private to its recipient and creator, and limits what each may do", async () => {
  const { call } = await server();
  const { id } = (
    await call("one", "POST", "/reminders", {
      text: "Pick up the gift",
      at: iso(day),
      recipientId: "two",
    })
  ).json().reminder;
  expect((await call("three", "GET", "/reminders")).json().reminders).toEqual([]);
  for (const [action, body] of [
    ["done"],
    ["cancel"],
    ["restore"],
    ["snooze", { at: iso(2 * day) }],
  ] as const) {
    const refused = await call("three", "POST", `/reminders/${id}/${action}`, body);
    expect(refused.statusCode, action).toBe(404);
  }
  expect((await call("one", "POST", `/reminders/${id}/done`)).statusCode).toBe(409);
  expect(
    (await call("one", "POST", `/reminders/${id}/snooze`, { at: iso(2 * day) })).statusCode,
  ).toBe(409);
  expect((await call("two", "GET", "/reminders")).json().reminders).toMatchObject([
    { id, creator: { id: "one" }, recipient: { id: "two" } },
  ]);
  expect((await call("one", "POST", `/reminders/${id}/cancel`)).statusCode).toBe(200);
});

it("refuses bad input and states the broken limit", async () => {
  const { store, call } = await server();
  const cases: [object, number, string][] = [
    [{ text: "x", at: "2026-11-08T09:00:00" }, 400, "UTC offset"],
    [{ text: "x", at: iso(0) }, 400, "must be in the future. It is now 2026-11-07T18:00:00.000Z"],
    [{ text: "x", at: iso(367 * day) }, 400, "at most 366 days"],
    [{ text: "  ", at: iso(day) }, 400, "what to remind"],
    [{ text: "x".repeat(501), at: iso(day) }, 400, "at most 500 characters. This one is 501"],
    [{ text: "x", at: iso(day), recipientId: "stranger" }, 404, "member not found"],
  ];
  for (const [body, status, message] of cases) {
    const response = await call("one", "POST", "/reminders", body);
    expect([response.statusCode, response.body], JSON.stringify(body)).toEqual([
      status,
      expect.stringContaining(message),
    ]);
  }
  for (let index = 0; index < 200; index++)
    store.reminders.create({
      recipientId: "one",
      creatorId: "one",
      text: `r${index}`,
      at: iso(day),
    });
  const full = await call("one", "POST", "/reminders", { text: "one more", at: iso(day) });
  expect([full.statusCode, full.body]).toEqual([409, expect.stringContaining("already 200")]);
  // A retried request is the same reminder, even at the limit.
  expect((await call("one", "POST", "/reminders", { text: "r0", at: iso(day) })).statusCode).toBe(
    200,
  );
});

it("marks the iPhone alert time sensitive", () => {
  const payload = { title: "Reminder", body: "x", url: "/?view=today", tag: "t" };
  expect(
    JSON.parse(apnsPayload(JSON.stringify(payload))).aps["interruption-level"],
  ).toBeUndefined();
  expect(
    JSON.parse(apnsPayload(JSON.stringify({ ...payload, timeSensitive: true }))).aps[
      "interruption-level"
    ],
  ).toBe("time-sensitive");
});

/** The assistant tools, with who is asking supplied as the runtime would. */
function tools(store: Store) {
  let asking: string | undefined;
  const provider = createReminderMcpTools({ store, config, requester: () => asking });
  const call = (ctx: Partial<McpBotContext>, name: string, args: Record<string, unknown> = {}) =>
    provider.callTool(
      { botId: "scout", ownerId: "one", shared: false, sessionKey: "s", ...ctx },
      name,
      args,
      new AbortController().signal,
    ) as unknown as {
      structuredContent: {
        reminder: { id: string; state: string; for: string; setBy: string; at: string };
        reminders: { text: string }[];
      };
    };
  return { call, ask: (who: string | undefined) => (asking = who) };
}
const shared = { botId: "household", ownerId: undefined, shared: true };

it("lets an assistant remind another member only when a person asked in that turn", async () => {
  const { store } = await server();
  const { call, ask } = tools(store);
  const forTwo = { text: "Water plants", at: iso(day), for: "two" };

  // Unattended: a routine, or a bot handoff with no person's message.
  for (const unattended of [{ scheduled: true }, {}]) {
    expect(() => call(unattended, "reminder_create", forTwo)).toThrow("needs a person");
    expect(() => call({ ...shared, ...unattended }, "reminder_create", forTwo)).toThrow(
      "while a person is asking",
    );
  }
  expect(store.reminders.open("two")).toEqual([]);
  expect(
    call({ scheduled: true }, "reminder_create", { text: "Own", at: iso(day) }).structuredContent
      .reminder,
  ).toMatchObject({ for: "one", setBy: "one" });

  ask("one");
  expect(call({}, "reminder_create", forTwo).structuredContent.reminder).toMatchObject({
    for: "two",
    setBy: "one",
    at: iso(day),
  });
  expect(() => call({}, "reminder_create", { ...forTwo, for: "Nobody" })).toThrow(
    "Members: one, three, two",
  );
});

it("lists and cancels only what the person it is working for may see", async () => {
  const { store } = await server();
  const { call, ask } = tools(store);
  const private_ = store.reminders.create({
    recipientId: "one",
    creatorId: "one",
    text: "Private",
    at: iso(day),
  });
  ask("two");
  expect(call(shared, "reminder_list").structuredContent.reminders).toEqual([]);
  call(shared, "reminder_create", { text: "Said in the shared chat", at: iso(day) });
  expect(call(shared, "reminder_list").structuredContent.reminders).toMatchObject([
    { text: "Said in the shared chat" },
  ]);
  expect(() => call(shared, "reminder_cancel", { reminderId: private_.id })).toThrow("not found");
  ask("one");
  // The shared chat is read by others, so even its owner's other reminders stay out of it.
  expect(call(shared, "reminder_list").structuredContent.reminders).toEqual([]);
  expect(() => call(shared, "reminder_cancel", { reminderId: private_.id })).toThrow("not found");
  ask(undefined);
  expect(() => call({}, "reminder_cancel", { reminderId: private_.id })).toThrow("person asks");
  ask("one");
  expect(
    call({}, "reminder_cancel", { reminderId: private_.id }).structuredContent.reminder.state,
  ).toBe("cancelled");
});

it("keeps a reminder when its assistant is deleted, and prunes only finished ones", async () => {
  const { store } = await server();
  const keep = store.reminders.create({
    recipientId: "one",
    creatorId: "one",
    botId: "doomed",
    text: "Keep",
    at: iso(200 * day),
  });
  const finished = store.reminders.create({
    recipientId: "one",
    creatorId: "one",
    text: "Old",
    at: iso(day),
  });
  store.reminders.done("one", finished.id);
  store.forgetBot("doomed");
  expect(store.reminders.get(keep.id)).toMatchObject({ state: "scheduled" });
  expect(store.reminders.get(keep.id)?.botId).toBeUndefined();
  store.retention.pruneRetention(T + 100 * day);
  expect(store.reminders.get(finished.id)).toBeUndefined();
  expect(store.reminders.get(keep.id)).toBeDefined();
});

it("does not send a reminder withdrawn while the one before it was being sent", async () => {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  store.accounts.user({ id: "one", name: "One", email: "one@example.invalid" });
  const add = (text: string) =>
    store.reminders.create({ creatorId: "one", recipientId: "one", at: iso(minute), text });
  add("first");
  const second = add("second");
  const third = add("third");
  let withdrawn = false;
  const { sent, worker } = delivery(store, () => {
    if (withdrawn) return;
    withdrawn = true;
    store.reminders.cancel("one", second.id);
    store.reminders.done("one", third.id);
  });
  await at(worker, minute);
  await at(worker, 2 * minute);
  expect(sent.map(({ body }) => body)).toEqual(["first"]);
});

it("does not let its creator reopen a reminder the recipient finished", async () => {
  const { call, store } = await server();
  const made = await call("one", "POST", "/reminders", {
    text: "Feed the cat",
    at: iso(60 * minute),
    recipientId: "two",
  });
  const { id } = made.json().reminder;
  await call("two", "POST", `/reminders/${id}/done`);

  const cancelled = await call("one", "POST", `/reminders/${id}/cancel`);
  expect(cancelled.statusCode).toBe(409);
  expect(cancelled.json().error).toBe(
    "This reminder is already done, so there is nothing to cancel.",
  );
  store.db
    .prepare("UPDATE outbox SET created_at=created_at-?,attempts=10 WHERE state='suppressed'")
    .run(2 * 86400000);
  const restored = await call("one", "POST", `/reminders/${id}/restore`);
  expect(restored.statusCode).toBe(409);
  expect(restored.json().error).toBe(
    "Only the person being reminded can reopen a reminder they finished.",
  );
  expect(store.reminders.get(id)?.state).toBe("done");

  // Rows an earlier release cancelled after they were done stay finished for the creator too.
  store.db.prepare("UPDATE reminders SET cancelled_at=1 WHERE id=?").run(id);
  expect((await call("one", "POST", `/reminders/${id}/restore`)).statusCode).toBe(409);
  expect((await call("two", "POST", `/reminders/${id}/restore`)).statusCode).toBe(200);
});

it("sounds a snooze the recipient chose even inside their quiet hours", async () => {
  const { call, store, sent, worker } = await server();
  store.personalState.savePreferences("two", {
    ...store.personalState.preferences("two"),
    notifications: {
      ...store.personalState.preferences("two").notifications!,
      quietStart: "00:00",
      quietEnd: "23:59",
      timezone: "UTC",
    },
  });
  const made = await call("one", "POST", "/reminders", {
    text: "Check the oven",
    at: iso(30 * minute),
    recipientId: "two",
  });
  const { id } = made.json().reminder;
  await call("two", "POST", `/reminders/${id}/snooze`, { at: iso(45 * minute) });
  await at(worker, 45 * minute);
  expect(sent).toEqual([expect.objectContaining({ to: "two", body: "Check the oven" })]);
});

it("keeps Cancel, Done, and Snooze suppressed when an in-flight push fails or succeeds late", async () => {
  for (const action of ["cancel", "done", "snooze"] as const) {
    for (const outcome of ["fail", "succeed"] as const) {
      vi.setSystemTime(T);
      const { store, call } = await server();
      const { id } = (
        await call("one", "POST", "/reminders", { text: `Check ${action}`, at: iso(minute) })
      ).json().reminder;
      let releaseSend!: () => void;
      const sendStarted = new Promise<void>((resolve) => {
        store.personalState.savePreferences("one", store.personalState.preferences("one"));
        vi.setSystemTime(T + minute);
        fireDueReminders(store, T + minute);
        resolve();
      });
      const sent: string[] = [];
      const gate = new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      const worker = new BackgroundWorker(
        store,
        fakeRuntime({
          listBots: async () => [],
          capabilities: async () =>
            ({ durableEvents: { supported: false }, idempotency: { supported: false } }) as never,
        }),
        config,
        async (_sub, payload) => {
          sent.push(JSON.parse(payload).body);
          await gate;
          if (outcome === "fail")
            throw Object.assign(new Error("Temporary 503"), { statusCode: 503 });
        },
      );
      await sendStarted;
      const tick = worker.tick();
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      const res = await call(
        "one",
        "POST",
        `/reminders/${id}/${action}`,
        action === "snooze" ? { at: iso(11 * minute) } : undefined,
      );
      expect(res.statusCode).toBe(200);
      releaseSend();
      await tick;
      const row = store.db
        .prepare("SELECT state,attempts FROM outbox WHERE event_id=?")
        .get(`reminder:${id}:${T + minute}`) as { state: string; attempts: number };
      expect(row.state, `${action}/${outcome}`).toBe("suppressed");
      expect(row.attempts, `${action}/${outcome}`).toBe(0);
      // Advancing past retry backoff must not resend the withdrawn alert.
      vi.setSystemTime(T + 3 * minute);
      await worker.tick();
      expect(sent, `${action}/${outcome}`).toHaveLength(1);
      await worker.stop();
    }
  }
});

it("does not count suppressed outbox rows as abandoned failures", () => {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  store.accounts.user({ id: "one", name: "One", email: "one@example.invalid" });
  store.notifications.queueNotification("ev-sup", "one", { title: "t", body: "b", url: "/" });
  const { id } = store.db.prepare("SELECT id FROM outbox").get() as { id: string };
  expect(store.notifications.finishDelivery(id, "suppressed")).toBe(true);
  expect(store.notifications.finishDelivery(id, "delivered")).toBe(false);
  expect(store.notifications.retryDelivery(id, 12, "late error")).toBe(false);
  expect(store.db.prepare("SELECT state FROM outbox WHERE id=?").get(id)).toEqual({
    state: "suppressed",
  });
});

it("resumes a suppressed reminder on restore when only dead endpoints were recorded, and skips when delivered", async () => {
  const { store, call } = await server();
  store.db.prepare("DELETE FROM subscriptions WHERE user_id='one'").run();
  store.notifications.subscribe("one", {
    endpoint: "https://push.example/dead",
    keys: { p256dh: "p", auth: "a" },
  });
  store.notifications.subscribe("one", {
    endpoint: "https://push.example/live",
    keys: { p256dh: "p", auth: "a" },
  });
  const { id } = (
    await call("one", "POST", "/reminders", { text: "Take meds", at: iso(minute) })
  ).json().reminder;
  let liveShouldFail = true;
  const delivered: string[] = [];
  let deadCalls = 0;
  const worker = new BackgroundWorker(
    store,
    fakeRuntime({
      listBots: async () => [],
      capabilities: async () =>
        ({ durableEvents: { supported: false }, idempotency: { supported: false } }) as never,
    }),
    config,
    async (sub, payload) => {
      if (sub.endpoint.endsWith("/dead")) {
        deadCalls++;
        throw Object.assign(new Error("Gone"), { statusCode: 410 });
      }
      if (liveShouldFail) throw Object.assign(new Error("Temporary"), { statusCode: 503 });
      delivered.push(JSON.parse(payload).body);
    },
  );
  // First pass: /dead returns 410, /live fails transiently.
  await at(worker, minute);
  expect(deadCalls).toBe(1);
  expect(delivered).toEqual([]);
  // Re-register /dead? No, keep /live only via dead marker preserved on outbox.
  // Done withdraws the pending retry; restore must resume it and preserve dead:/dead marker.
  expect((await call("one", "POST", `/reminders/${id}/done`)).statusCode).toBe(200);
  const restored = await call("one", "POST", `/reminders/${id}/restore`);
  expect(restored.statusCode).toBe(200);
  expect(restored.json().reminder.state).toBe("scheduled");
  expect(
    store.db.prepare("SELECT attempts,created_at FROM outbox WHERE state='pending'").get(),
  ).toEqual({ attempts: 0, created_at: Date.now() });
  liveShouldFail = false;
  await at(worker, minute + 1000);
  expect(delivered).toEqual(["Take meds"]);
  expect(deadCalls).toBe(1);
  const deadMark = store.db
    .prepare("SELECT endpoint FROM delivered WHERE endpoint='dead:https://push.example/dead'")
    .get();
  expect(deadMark).toEqual({ endpoint: "dead:https://push.example/dead" });

  // Once /live truly received it, done + restore keeps state "due" and never sends again.
  expect((await call("one", "POST", `/reminders/${id}/done`)).statusCode).toBe(200);
  const secondRestore = await call("one", "POST", `/reminders/${id}/restore`);
  expect(secondRestore.json().reminder.state).toBe("due");
  await at(worker, minute + 2000);
  expect(delivered).toHaveLength(1);
  await worker.stop();
});

it("resolves distinct reminder people once per GET /reminders request while keeping former member names", async () => {
  const { store, call } = await server();
  store.accounts.user({ id: "former", name: "Former Member", email: "former@example.invalid" });
  for (let i = 0; i < 200; i++)
    store.reminders.create({
      recipientId: "one",
      creatorId: i % 2 === 0 ? "one" : "former",
      text: `Task ${i}`,
      at: iso(day + i * 1000),
    });
  const getUserSpy = vi.spyOn(store.accounts, "getUser");
  const res = await call("one", "GET", "/reminders");
  expect(res.statusCode).toBe(200);
  const rows = res.json().reminders as { creator: { id: string; name: string } }[];
  expect(rows).toHaveLength(200);
  expect(rows[0]!.creator).toEqual({ id: "one", name: "one" });
  expect(rows[1]!.creator).toEqual({ id: "former", name: "Former Member" });
  // Current household members are pre-seeded from householdMembers(); only the distinct former member is looked up.
  const lookupsForOne = getUserSpy.mock.calls.filter(([id]) => id === "one").length;
  const lookupsForFormer = getUserSpy.mock.calls.filter(([id]) => id === "former").length;
  expect(lookupsForOne).toBeLessThanOrEqual(1);
  expect(lookupsForFormer).toBe(1);
});

it("clears endpoint retry counts when restoring a reminder after repeated failures", async () => {
  const { store, call } = await server();
  const { id } = (
    await call("one", "POST", "/reminders", { text: "Check pump", at: iso(minute) })
  ).json().reminder;
  let shouldFail = true;
  let sendCalls = 0;
  const delivered: string[] = [];
  const worker = new BackgroundWorker(
    store,
    fakeRuntime({
      listBots: async () => [],
      capabilities: async () =>
        ({ durableEvents: { supported: false }, idempotency: { supported: false } }) as never,
    }),
    config,
    async (_sub, payload) => {
      sendCalls++;
      if (shouldFail) throw Object.assign(new Error("Temporary 503"), { statusCode: 503 });
      delivered.push(JSON.parse(payload).body);
    },
  );
  cleanups.push(() => worker.stop());

  // Fail 11 times so notification_retries records attempts=11 on the endpoint.
  let now = T + minute;
  for (let i = 0; i < 11; i++) {
    vi.setSystemTime(now);
    await worker.tick();
    const row = store.db.prepare("SELECT attempts,retry_at FROM notification_retries").get() as {
      attempts: number;
      retry_at: number;
    };
    expect(row.attempts).toBe(i + 1);
    now = row.retry_at;
  }
  expect(sendCalls).toBe(11);

  expect((await call("one", "POST", `/reminders/${id}/done`)).statusCode).toBe(200);
  vi.setSystemTime(now);
  const restored = await call("one", "POST", `/reminders/${id}/restore`);
  expect(restored.statusCode).toBe(200);
  expect(store.db.prepare("SELECT * FROM notification_retries").all()).toEqual([]);

  // Restored reminder gets a fresh retry budget: 2 more failures do not exhaust it, and attempt 3 delivers.
  for (let i = 0; i < 2; i++) {
    vi.setSystemTime(now);
    await worker.tick();
    const row = store.db.prepare("SELECT attempts,retry_at FROM notification_retries").get() as {
      attempts: number;
      retry_at: number;
    };
    expect(row.attempts).toBe(i + 1);
    now = row.retry_at;
  }
  shouldFail = false;
  vi.setSystemTime(now);
  await worker.tick();
  expect(delivered).toEqual(["Check pump"]);
  expect(sendCalls).toBe(14);
});
