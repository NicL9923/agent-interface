import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Store } from "../../src/server/store.js";
import { defaultPreferences, type RuntimeEvent } from "../../src/shared/types.js";

// enqueueKnownEvents offers every event of the last day to the outbox again, every few seconds, so late
// participants and new followers still hear about recent news. These pin what that replay must keep doing.
const day = 86400000;
const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
function seeded() {
  const store = new Store(":memory:");
  stores.push(store);
  for (const id of ["one", "two", "three"])
    store.accounts.user({ id, name: id, email: `${id}@example.test` });
  return store;
}
const done = (id: string, extra: Partial<RuntimeEvent> = {}): RuntimeEvent => ({
  id,
  botId: "shared",
  runId: `run-${id}`,
  kind: "completed",
  title: "Work complete",
  body: "**All** done",
  occurredAt: new Date().toISOString(),
  ...extra,
});
const follow = (store: Store, userId: string, ...botIds: string[]) =>
  store.personalState.savePreferences(userId, { ...defaultPreferences, followBots: botIds });
const outbox = (store: Store) =>
  store.db
    .prepare(
      "SELECT event_id AS eventId,user_id AS userId,state FROM outbox ORDER BY event_id,user_id",
    )
    .all() as { eventId: string; userId: string; state: string }[];
const age = (store: Store, eventId: string, ms: number) =>
  store.db
    .prepare("UPDATE notification_events SET created_at=? WHERE id=?")
    .run(Date.now() - ms, eventId);

it("queues a recent event for a participant who joins its run after it was discovered", () => {
  const store = seeded();
  store.events.recordEvents([done("e1")], "c");
  expect(outbox(store)).toEqual([]);
  store.submissions.participate("run-e1", "one");
  store.events.enqueueKnownEvents();
  expect(outbox(store)).toEqual([{ eventId: "e1", userId: "one", state: "pending" }]);
  // The row a replay writes is the notification the event would have made on first sight.
  const payload = JSON.parse(
    (store.db.prepare("SELECT payload FROM outbox").get() as { payload: string }).payload,
  );
  expect(payload).toMatchObject({
    title: "Work complete",
    kind: "completed",
    botId: "shared",
    tag: "e1",
    url: "/?bot=shared",
  });
  expect(payload.body).toContain("All done");
  expect(payload.body).not.toContain("**");
});

it("queues the last day for a new follower, and nothing older", () => {
  const store = seeded();
  store.events.recordEvents([done("old"), done("recent"), done("edge")], "c");
  age(store, "old", day + 60_000);
  age(store, "edge", day - 60_000);
  follow(store, "two", "shared");
  store.events.enqueueKnownEvents();
  expect(outbox(store)).toEqual([
    { eventId: "edge", userId: "two", state: "pending" },
    { eventId: "recent", userId: "two", state: "pending" },
  ]);
});

it("never queues a private assistant's event for anyone but its owner, whoever follows or joined in", () => {
  const store = seeded();
  store.presentations.savePresentation("secret", { shared: false, ownerId: "one" });
  store.events.recordEvents([done("e1", { botId: "secret" })], "c");
  follow(store, "one", "secret");
  follow(store, "two", "secret");
  store.submissions.participate("run-e1", "three");
  store.events.enqueueKnownEvents();
  expect(outbox(store)).toEqual([{ eventId: "e1", userId: "one", state: "pending" }]);
  // Replaying again must not change that, with the other two now holding the same claims.
  store.events.enqueueKnownEvents();
  expect(outbox(store)).toHaveLength(1);
});

it("keeps a quiet check-in run out of the outbox on every replay, and still notifies for a check-in that found something", () => {
  const store = seeded();
  store.checkIns.track({ botId: "main", jobId: "job", userId: "one" });
  follow(store, "one", "main");
  const checkIn = (id: string, body?: string) =>
    done(id, { botId: "main", routineId: "job", ...(body !== undefined ? { body } : {}) });
  store.events.recordEvents(
    [
      checkIn("silent", "[SILENT]"),
      checkIn("empty", "  "),
      checkIn("found", "The roof leaks"),
      { ...checkIn("failed"), kind: "failed" },
    ],
    "c",
  );
  store.events.enqueueKnownEvents();
  store.events.enqueueKnownEvents();
  expect(outbox(store)).toEqual([{ eventId: "found", userId: "one", state: "pending" }]);
});

it("does not queue a delivered or failed event again, or change its state", () => {
  const store = seeded();
  follow(store, "one", "shared");
  store.events.recordEvents([done("e1"), done("e2")], "c");
  const [first, second] = (
    store.db.prepare("SELECT id FROM outbox ORDER BY event_id").all() as { id: string }[]
  ).map((row) => row.id);
  store.notifications.markDelivered(first!, "apns:device");
  store.notifications.finishDelivery(first!);
  store.notifications.retryDelivery(second!, 12, "gone");
  const names = vi.spyOn(store.notifications.botNames, "get");
  store.events.enqueueKnownEvents();
  store.events.enqueueKnownEvents();
  // A row in any state is a row: the replay has nothing to build for it.
  expect(names).not.toHaveBeenCalled();
  expect(outbox(store)).toEqual([
    { eventId: "e1", userId: "one", state: "delivered" },
    { eventId: "e2", userId: "one", state: "failed" },
  ]);
});

it("builds a notification's copy only when a replay will queue it for someone new", () => {
  const store = seeded();
  follow(store, "one", "shared");
  store.events.recordEvents([done("e1"), done("e2")], "c");
  // The copy starts with the assistant's name, so a read of it is a build.
  const names = vi.spyOn(store.notifications.botNames, "get");
  store.events.enqueueKnownEvents();
  expect(names).not.toHaveBeenCalled();
  follow(store, "two", "shared");
  store.events.enqueueKnownEvents();
  expect(names.mock.calls).toEqual([["shared"], ["shared"]]);
  expect(outbox(store).map((row) => `${row.eventId}:${row.userId}`)).toEqual([
    "e1:one",
    "e1:two",
    "e2:one",
    "e2:two",
  ]);
});

it("keeps a recipient who already has a row out of the copy when a new one joins the same event", () => {
  const store = seeded();
  follow(store, "one", "shared");
  store.events.recordEvents([done("e1")], "c");
  const original = store.db.prepare("SELECT id,payload FROM outbox").get() as {
    id: string;
    payload: string;
  };
  follow(store, "two", "shared");
  store.events.enqueueKnownEvents();
  expect(outbox(store).map((row) => row.userId)).toEqual(["one", "two"]);
  expect(store.db.prepare("SELECT payload FROM outbox WHERE id=?").get(original.id)).toEqual({
    payload: original.payload,
  });
});

it("falls back to managed_bots.name when botNames has no entry yet", () => {
  const store = seeded();
  store.managedBots.upsertCredential({
    id: "cred-1",
    label: "Key",
    kind: "api_key",
    vendor: "openai",
    envVar: "OPENAI_KEY",
    allowedHarnesses: ["codex"],
  });
  store.managedBots.upsertManagedBot({
    id: "sage",
    name: "Sage Helper",
    description: "",
    instructions: "",
    harness: "codex",
    model: "gpt-5",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: "one",
    ownerOsUser: "",
    shared: true,
    credentialId: "cred-1",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    createdAt: 1,
    updatedAt: 1,
  });
  follow(store, "one", "sage");
  store.events.recordEvents([done("e-sage", { botId: "sage", title: "Morning brief" })], "c");
  const payload = JSON.parse(
    (store.db.prepare("SELECT payload FROM outbox").get() as { payload: string }).payload,
  );
  expect(payload.title).toBe("Sage Helper");
});

it("loads followers once per replay and skips BEGIN IMMEDIATE when no new outbox rows are needed", () => {
  const store = seeded();
  follow(store, "one", "shared");
  store.events.recordEvents([done("e1"), done("e2"), done("e3")], "c");
  const usersSpy = vi.spyOn(store.accounts, "users");
  const execSpy = vi.spyOn(store.db, "exec");
  store.events.enqueueKnownEvents();
  expect(usersSpy).toHaveBeenCalledTimes(1);
  expect(execSpy).not.toHaveBeenCalledWith("BEGIN IMMEDIATE");
  // Wait for a new follower to trigger a write transaction, still reading users only once.
  usersSpy.mockClear();
  execSpy.mockClear();
  follow(store, "two", "shared");
  store.events.enqueueKnownEvents();
  expect(usersSpy).toHaveBeenCalledTimes(1);
  expect(execSpy).toHaveBeenCalledWith("BEGIN IMMEDIATE");
});

it("leaves aged notification_events deletion to pruneRetention instead of enqueueKnownEvents", () => {
  const store = seeded();
  store.events.recordEvents([done("stale-event")], "c");
  age(store, "stale-event", 31 * day);
  store.events.enqueueKnownEvents();
  expect(
    store.db.prepare("SELECT id FROM notification_events WHERE id='stale-event'").get(),
  ).toEqual({ id: "stale-event" });
  store.retention.pruneRetention();
  expect(
    store.db.prepare("SELECT id FROM notification_events WHERE id='stale-event'").get(),
  ).toBeUndefined();
});

it("batches pending notification_batch_items and delivered lookups inside deliveryGroups", () => {
  const store = seeded();
  const now = Date.now();
  store.personalState.savePreferences("one", {
    ...defaultPreferences,
    notifications: { timezone: "UTC", batchMinutes: 5 },
  });
  const insert = (id: string, kind: string, ageMs: number) =>
    store.db
      .prepare(
        "INSERT INTO outbox(id,event_id,user_id,payload,state,created_at) VALUES(?,?,?,?,'pending',?)",
      )
      .run(
        id,
        `ev-${id}`,
        "one",
        JSON.stringify({
          title: "Sage",
          body: `Done ${id}`,
          url: "/?bot=shared",
          tag: `ev-${id}`,
          kind,
          botId: "shared",
          queuedAt: now - ageMs,
        }),
        now - ageMs,
      );
  insert("item-a", "completed", 10 * 60_000);
  insert("item-b", "activity", 10 * 60_000);
  insert("item-delivered", "completed", 10 * 60_000);
  insert("item-already-batched", "completed", 10 * 60_000);
  store.notifications.markDelivered("item-delivered", "https://push.example.test/one");
  store.db
    .prepare("INSERT INTO notification_batches VALUES('old-batch','one',?)")
    .run(JSON.stringify({ title: "Old", body: "", url: "/?view=today", tag: "old-batch" }));
  store.db
    .prepare("INSERT INTO notification_batch_items VALUES('item-already-batched','old-batch')")
    .run();
  const groups = store.notifications.deliveryGroups(now);
  const digest = groups.find((group) => group.id !== "item-delivered" && group.id !== "old-batch");
  expect(digest?.items.map((row) => row.id)).toEqual(["item-a", "item-b"]);
  expect(groups.find((group) => group.id === "item-delivered")?.items.map((row) => row.id)).toEqual(
    ["item-delivered"],
  );
  expect(groups.find((group) => group.id === "old-batch")?.items.map((row) => row.id)).toEqual([
    "item-already-batched",
  ]);
});

it("skips idle notification scans until a write occurs, then picks up new followers, participants, reads, deliveries, and external commits", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-replay-idle-"));
  dirs.push(dir);
  const path = join(dir, "app.sqlite");
  const store = new Store(path);
  stores.push(store);
  const peer = new Store(path);
  stores.push(peer);
  for (const id of ["one", "two", "three"])
    store.accounts.user({ id, name: id, email: `${id}@example.test` });
  follow(store, "one", "shared");
  store.events.recordEvents([done("e1")], "c");

  // First replay finds nothing and caches the change mark; second idle pass skips the scan.
  store.events.enqueueKnownEvents();
  const prepareSpy = vi.spyOn(store.db, "prepare");
  store.events.enqueueKnownEvents();
  expect(prepareSpy.mock.calls.every(([sql]) => sql.includes("pragma_data_version"))).toBe(true);

  // New follower invalidates the idle mark.
  follow(store, "two", "shared");
  store.events.enqueueKnownEvents();
  expect(outbox(store).map((r) => r.userId)).toEqual(["one", "two"]);

  // Idle again, then a new participant on a second connection invalidates via data_version.
  store.events.enqueueKnownEvents();
  peer.submissions.participate("run-e1", "three");
  store.events.enqueueKnownEvents();
  expect(outbox(store).map((r) => r.userId)).toEqual(["one", "three", "two"]);

  // readOnDevices skips when idle and wakes on chat read, delivery, and second-connection writes.
  expect(store.notifications.readOnDevices()).toEqual([]);
  prepareSpy.mockClear();
  expect(store.notifications.readOnDevices()).toEqual([]);
  expect(prepareSpy.mock.calls.every(([sql]) => sql.includes("pragma_data_version"))).toBe(true);

  const rows = store.db.prepare("SELECT id,user_id FROM outbox").all() as {
    id: string;
    user_id: string;
  }[];
  const oneRow = rows.find((row) => row.user_id === "one")!;
  const twoRow = rows.find((row) => row.user_id === "two")!;
  store.notifications.markDelivered(oneRow.id, "apns:sandbox:tok-1");
  expect(store.notifications.readOnDevices()).toEqual([]);
  store.notifications.chatPresence("one", "shared", "client-a", "active");
  expect(store.notifications.readOnDevices().map((row) => row.outbox_id)).toEqual([oneRow.id]);
  store.notifications.markCleared(oneRow.id, "apns:sandbox:tok-1");
  expect(store.notifications.readOnDevices()).toEqual([]);

  // Second connection records a delivery and read after an idle pass.
  peer.notifications.markDelivered(twoRow.id, "apns:sandbox:tok-2");
  peer.notifications.chatPresence("two", "shared", "client-b", "active");
  expect(store.notifications.readOnDevices().map((row) => row.outbox_id)).toEqual([twoRow.id]);
});

it("skips metadata writes on empty discovery with unchanged cursor so BackgroundWorker stays on the idle replay cache", async () => {
  const { BackgroundWorker } = await import("../../src/server/notifications.js");
  const { loadConfig } = await import("../../src/server/config.js");
  const { fakeRuntime } = await import("../helpers/server.js");
  const store = seeded();
  follow(store, "one", "shared");
  store.events.recordEvents([done("e1")], "c1");
  const worker = new BackgroundWorker(
    store,
    fakeRuntime({
      capabilities: async () =>
        ({ durableEvents: { supported: true }, idempotency: { supported: false } }) as never,
      discoverEvents: async (cursor) => ({ events: [], cursor }),
      listBots: async () => [],
    }),
    loadConfig({ HOUSEHOLD_EMAILS: "one@example.test,two@example.test" }),
  );
  // Warm up once.
  await worker.tick();
  const prepareSpy = vi.spyOn(store.db, "prepare");
  for (let i = 0; i < 3; i++) await worker.tick();
  expect(prepareSpy.mock.calls.some(([sql]) => sql.includes("INSERT INTO metadata"))).toBe(false);
  expect(
    prepareSpy.mock.calls.some(([sql]) =>
      sql.includes("FROM notification_events WHERE created_at>="),
    ),
  ).toBe(false);
  // A new follower must still invalidate the idle cache and receive the recent event.
  follow(store, "two", "shared");
  await worker.tick();
  expect(outbox(store).map((row) => row.userId)).toEqual(["one", "two"]);
  await worker.stop();
});
