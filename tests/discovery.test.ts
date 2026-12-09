import { capabilitiesFixture } from "./helpers/runtime-fixtures.js";
import { cpuMs } from "./helpers/cpu-time.js";
import { afterEach, expect, it } from "vitest";
import { Store } from "../src/server/store.js";
import { defaultPreferences, type ToolCall } from "../src/shared/types.js";
import { receipt, routineResultLabel, snippetParts } from "../src/shared/discovery.js";
import { inQuietHours, BackgroundWorker } from "../src/server/notifications.js";
import { loadConfig } from "../src/server/config.js";
import { fakeRuntime } from "./helpers/server.js";
const stores: Store[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));
function setup() {
  const store = new Store(":memory:");
  stores.push(store);
  store.accounts.user({ id: "one", name: "One", email: "one@example.test" });
  store.accounts.user({ id: "two", name: "Two", email: "two@example.test" });
  return store;
}
it("stores account-specific pointers and deduplicates original references without copying answers", () => {
  const store = setup();
  const pointer = {
    kind: "session" as const,
    botId: "ranch",
    sessionId: "session-1",
    title: "Dinners",
  };
  const item = store.personalState.saveItem("one", pointer);
  expect(store.personalState.saveItem("one", pointer).id).toBe(item.id);
  expect(store.personalState.savedItems("two")).toEqual([]);
  store.personalState.deleteSavedItem("two", item.id);
  expect(store.personalState.savedItems("one")).toHaveLength(1);
  store.personalState.deleteSavedItem("one", item.id);
  expect(store.personalState.savedItems("one")).toEqual([]);
});
it("normalizes managed-bot session saved items to botId so legacy sessionIds deduplicate", () => {
  const store = setup();
  store.managedBots.upsertCredential({
    id: "cred-1",
    label: "Key",
    kind: "api_key",
    vendor: "openai",
    envVar: "KEY",
    allowedHarnesses: ["codex"],
  });
  store.managedBots.upsertManagedBot({
    id: "sage",
    name: "Sage",
    description: "",
    instructions: "",
    harness: "codex",
    model: "m",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: "one",
    ownerOsUser: "",
    shared: false,
    credentialId: "cred-1",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    createdAt: 1,
    updatedAt: 1,
  });
  const first = store.personalState.saveItem("one", {
    kind: "session",
    botId: "sage",
    sessionId: "old-uuid-123",
    messageId: "m1",
    title: "Saved answer",
  });
  expect(first.sessionId).toBe("sage");
  const second = store.personalState.saveItem("one", {
    kind: "session",
    botId: "sage",
    sessionId: "sage",
    messageId: "m1",
    title: "Saved answer",
  });
  expect(second.id).toBe(first.id);
  expect(store.personalState.savedItems("one")).toHaveLength(1);
});
it("handles overnight quiet windows in the person’s timezone, including DST transitions", () => {
  const settings = {
    timezone: "America/Chicago",
    quietStart: "22:00",
    quietEnd: "07:00",
    batchMinutes: 5,
  };
  expect(inQuietHours(settings, new Date("2026-11-01T06:30:00Z"))).toBe(true);
  expect(inQuietHours(settings, new Date("2026-11-01T07:30:00Z"))).toBe(true);
  expect(inQuietHours(settings, new Date("2026-11-01T13:00:00Z"))).toBe(false);
  expect(
    inQuietHours(
      { ...settings, quietStart: "09:00", quietEnd: "17:00" },
      new Date("2026-10-01T16:00:00Z"),
    ),
  ).toBe(true);
  expect(inQuietHours(undefined)).toBe(false);
});
it("keeps a fixed digest across retries and acknowledges each device independently", async () => {
  const store = setup();
  store.personalState.savePreferences("one", {
    ...defaultPreferences,
    notifications: { timezone: "UTC", batchMinutes: 5 },
  });
  store.submissions.participate("run", "one");
  for (const id of ["first", "second"])
    store.events.recordEvents(
      [
        {
          id,
          runId: "run",
          botId: "ranch",
          kind: "completed",
          title: id,
          occurredAt: new Date().toISOString(),
        },
      ],
      id,
    );
  for (const endpoint of ["https://push.test/ok", "https://push.test/retry"])
    store.notifications.subscribe("one", { endpoint, keys: { p256dh: "key", auth: "key" } });
  const payloads: { endpoint: string; payload: string }[] = [];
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
    loadConfig({ HOUSEHOLD_EMAILS: "one@example.test" }),
    async (subscription, payload) => {
      payloads.push({ endpoint: subscription.endpoint, payload });
      if (
        subscription.endpoint.endsWith("/retry") &&
        payloads.filter((item) => item.endpoint.endsWith("/retry")).length === 1
      )
        throw new Error("offline");
    },
  );
  await worker.tick();
  expect(payloads).toEqual([]);
  store.db
    .prepare("UPDATE outbox SET payload=json_set(payload,'$.queuedAt',?)")
    .run(Date.now() - 600000);
  await worker.tick();
  expect(payloads).toHaveLength(2);
  const tag = JSON.parse(payloads[0].payload).tag;
  store.events.recordEvents(
    [
      {
        id: "new",
        runId: "run",
        botId: "ranch",
        kind: "completed",
        title: "new",
        occurredAt: new Date().toISOString(),
      },
    ],
    "3",
  );
  store.db.prepare("UPDATE outbox SET next_attempt=0").run();
  await worker.tick();
  expect(payloads).toHaveLength(3);
  expect(JSON.parse(payloads[2].payload).tag).toBe(tag);
  expect(JSON.parse(payloads[2].payload).title).toBe("2 updates from 2 assistants");
  expect(store.notifications.outbox()).toHaveLength(1);
});
it("defers approval notifications through quiet hours without marking them delivered", async () => {
  const store = setup();
  const now = new Date();
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
  store.personalState.savePreferences("one", {
    ...defaultPreferences,
    notifications: {
      timezone: "UTC",
      quietStart: time,
      quietEnd: time === "23:59" ? "23:58" : "23:59",
      batchMinutes: 0,
    },
  });
  store.submissions.participate("run", "one");
  store.events.recordEvents(
    [
      {
        id: "decision",
        runId: "run",
        botId: "ranch",
        kind: "approval",
        title: "Decision",
        occurredAt: now.toISOString(),
      },
    ],
    "1",
  );
  store.notifications.subscribe("one", {
    endpoint: "https://push.test/one",
    keys: { p256dh: "key", auth: "key" },
  });
  let sends = 0;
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
    loadConfig({ HOUSEHOLD_EMAILS: "one@example.test" }),
    async () => {
      sends++;
    },
  );
  await worker.tick();
  expect(sends).toBe(0);
  expect(store.notifications.outbox()).toHaveLength(1);
  store.personalState.savePreferences("one", defaultPreferences);
  await worker.tick();
  expect(sends).toBe(1);
  expect(store.notifications.outbox()).toHaveLength(0);
});
it("does not mistake completed transport or shell exit zero for a confirmed external action", () => {
  const call: ToolCall = {
    id: "tool",
    name: "terminal",
    status: "completed",
    result: '{"exit_code":0}',
  };
  expect(receipt(call).label).toBe("Tool finished");
  expect(
    receipt({ ...call, result: '{"success":true,"html_url":"https://example.test/result"}' }).links,
  ).toEqual(["https://example.test/result"]);
  expect(receipt({ ...call, result: '{"success":false,"error":"No permission"}' }).label).toBe(
    "Tool failed",
  );
  expect(
    receipt({ ...call, result: '{"success":true,"url":"javascript:alert(1)"}' }).links,
  ).toEqual([]);
});
it("keeps the end of long tool output available inside a scrollable receipt", () => {
  const result = "Synthetic tool detail\n".repeat(300) + "Final outcome after 4,000 characters";
  expect(receipt({ id: "long-tool", name: "terminal", status: "completed", result }).text).toBe(
    result,
  );
});
it("does not lose an accessible update when another member’s bot is revoked from its digest", async () => {
  const store = setup();
  store.personalState.savePreferences("one", {
    ...defaultPreferences,
    notifications: { timezone: "UTC", batchMinutes: 5 },
  });
  store.submissions.participate("run", "one");
  store.events.recordEvents(
    [
      {
        id: "public",
        botId: "public",
        runId: "run",
        kind: "completed",
        title: "Public update",
        occurredAt: new Date().toISOString(),
      },
      {
        id: "private",
        botId: "private",
        runId: "run",
        kind: "completed",
        title: "Private secret title",
        occurredAt: new Date().toISOString(),
      },
    ],
    "1",
  );
  store.db
    .prepare("UPDATE outbox SET payload=json_set(payload,'$.queuedAt',?)")
    .run(Date.now() - 600000);
  store.notifications.deliveryGroups();
  store.presentations.savePresentation("private", { ownerId: "two", shared: false });
  store.notifications.subscribe("one", {
    endpoint: "https://push.test/one",
    keys: { p256dh: "key", auth: "key" },
  });
  const payloads: string[] = [];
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
    loadConfig({ HOUSEHOLD_EMAILS: "one@example.test" }),
    async (_, payload) => {
      payloads.push(payload);
    },
  );
  await worker.tick();
  expect(payloads).toHaveLength(1);
  expect(payloads[0]).toContain("Public update");
  expect(payloads[0]).not.toContain("Private secret title");
  expect(store.notifications.outbox()).toHaveLength(0);
});

it("labels familiar routine results and keeps unfamiliar Hermes outcomes visible", () => {
  expect(routineResultLabel("delivery_failed")).toBe("Delivery failed");
  expect(routineResultLabel("ok")).toBe("Succeeded");
  expect(routineResultLabel("error")).toBe("Failed");
  expect(routineResultLabel("waiting_for_device")).toBe("waiting_for_device");
  expect(routineResultLabel("__proto__")).toBe("__proto__");
});
it("marks search matches in the plain snippet the server sends", () => {
  expect(snippetParts("the >>>grocery<<< store")).toEqual([
    { text: "the ", match: false },
    { text: "grocery", match: true },
    { text: " store", match: false },
  ]);
  expect(
    snippetParts(">>>Grocery<<< Demo, then x > y")
      .map((part) => part.text)
      .join(""),
  ).toBe("Grocery Demo, then x > y");
  // Markers count only as an opening then a closing pair; a stray one stays as written.
  expect(snippetParts("Use <<< before >>>query<<< and >>>tail")).toEqual([
    { text: "Use <<< before ", match: false },
    { text: "query", match: true },
    { text: " and >>>tail", match: false },
  ]);
  expect(
    snippetParts("a".repeat(300) + ">>>hidden tail<<<")
      .at(-1)!
      .text.endsWith("…"),
  ).toBe(true);
  const long = snippetParts("word ".repeat(100), 40);
  expect(long.map((part) => part.text).join("").length).toBeLessThanOrEqual(41);
  // The parts come from the first 1,200 characters only, so 100,000 cost what 1,200 do. A ratio, not a number of milliseconds, so a slow machine leaves it alone.
  // One call is too short to measure, so each run makes 500, and half a millisecond of slack covers the clock's grain.
  const hostile = ">>>".repeat(50_000) + "\\".repeat(50_000);
  const parts = (text: string) => () => {
    for (let n = 0; n < 500; n++) snippetParts(text);
  };
  expect(cpuMs(parts(hostile))).toBeLessThan(cpuMs(parts(hostile.slice(0, 1200))) * 4 + 0.5);
});
