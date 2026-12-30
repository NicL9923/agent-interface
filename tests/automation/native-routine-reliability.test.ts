import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createNativeRoutinesService,
  type NativeRoutinesServiceOptions,
} from "../../src/server/harness/native-routines.js";
import { GroupCoordinator } from "../../src/server/group-coordinator.js";
import { quietLog } from "../../src/server/logging.js";
import { Store } from "../../src/server/store.js";
import { InvalidInput } from "../../src/shared/errors.js";
import { eventHeadline } from "../../src/shared/event-copy.js";
import type { RuntimeEvent } from "../../src/shared/types.js";

// A routine never fails silently: through the real service and store, with only the model and the
// group chats faked.
const due = Date.parse("2026-12-22T13:00:00Z");
const minute = 60_000;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

function setup(options: Partial<NativeRoutinesServiceOptions> = {}) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(due - 60 * minute);
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  store.accounts.user({ id: "one", name: "Sam", email: "sam@example.invalid" });
  store.managedBots.upsertCredential({
    id: "cred",
    label: "Test",
    vendor: "openai",
    kind: "api_key",
    envVar: "OPENAI_API_KEY",
    allowedHarnesses: ["codex"],
  });
  const newBot = (
    id: string,
    name: string,
  ): Parameters<typeof store.managedBots.upsertManagedBot>[0] => ({
    id,
    name,
    description: "",
    instructions: "",
    harness: "codex",
    model: "test",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: "",
    ownerOsUser: "",
    shared: true,
    credentialId: "cred",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
  });
  const bot = store.managedBots.upsertManagedBot(newBot("scout", "Scout"));
  store.managedBots.upsertManagedBot(newBot("helper", "Helper"));
  const service = () => {
    const created = createNativeRoutinesService({
      log: quietLog,
      store,
      runtimeId: "harness",
      assertOpen: () => {},
      getBot: () => bot,
      requireBot: () => bot,
      cwdFor: async () => "/tmp",
      effectiveOsUserFor: () => undefined,
      mergedEnvFor: () => undefined,
      redactText: (_id, text) => text,
      runOneShotPrompt: async () => "The gate is shut.",
      deliverToGroup: () => {},
      onDelivered: () => {},
      ...options,
    });
    cleanups.push(() => created.stop());
    return created;
  };
  const events = () =>
    (
      store.db.prepare("SELECT value FROM notification_events ORDER BY rowid").all() as {
        value: string;
      }[]
    ).map((row) => JSON.parse(row.value) as RuntimeEvent);
  const room = (id: string, name: string) =>
    store.nativeGroups.createRoom(
      { id, name, leadBotId: "scout", memberBotIds: ["scout", "helper"], createdBy: "one" },
      Date.now(),
    );
  return { store, service, events, room };
}

const reminder = {
  botId: "scout",
  name: "Call the vet",
  prompt: "Say to call the vet.",
  schedule: new Date(due).toISOString(),
  enabled: true,
};

it("rejects a stale rename that would rearm a one-time reminder after Run now", async () => {
  const { service, store } = setup();
  const routines = service();
  const opened = await routines.saveRoutine(reminder);
  await expect(routines.runNow(opened.id)).resolves.toMatchObject({ status: "completed" });
  await expect(
    routines.saveRoutine({ ...opened, name: "Call the clinic" }, opened.id),
  ).rejects.toMatchObject({ statusCode: 409, code: "routine_conflict" });
  expect(store.nativeRoutines.get(opened.id)).toMatchObject({
    name: reminder.name,
    enabled: false,
    nextRunAt: null,
  });
  expect(store.nativeRoutines.claimDue(due)).toEqual({ claims: [], missed: [] });
});

describe("routines due while the server was down", () => {
  it("runs a one-time routine that came due within 15 minutes of startup", async () => {
    const { service } = setup();
    const routine = await service().saveRoutine(reminder);
    vi.setSystemTime(due + 15 * minute);
    const restarted = service();
    restarted.start();
    await vi.waitFor(async () =>
      expect(await restarted.routineResults("scout", routine.id)).toMatchObject([
        { status: "succeeded" },
      ]),
    );
  });

  it("records a missed run past that and alerts the routine's recipients", async () => {
    const { store, service, events } = setup();
    const routine = await service().saveRoutine(reminder);
    store.routines.routineRecipients("scout", routine.id, ["one"]);
    vi.setSystemTime(due + 15 * minute + 1);
    const restarted = service();
    restarted.start();
    const [result, ...rest] = await restarted.routineResults("scout", routine.id);
    expect(rest).toEqual([]);
    expect(result).toMatchObject({
      status: "missed",
      startedAt: new Date(due).toISOString(),
      skipReason: expect.stringContaining("not running when it was due"),
    });
    expect((await restarted.routines("scout"))[0]).toMatchObject({
      enabled: false,
      lastStatus: "missed",
    });
    const [event] = events();
    expect(event).toMatchObject({ kind: "interrupted", missed: true, routineId: routine.id });
    expect(eventHeadline(event!)).toMatch(/^Call the vet didn't run: /);
    expect(store.notifications.outbox().map((row) => row.user_id)).toEqual(["one"]);
  });

  it("records one missed run for a repeating routine and keeps its schedule", async () => {
    const { service, events } = setup();
    const routine = await service().saveRoutine({
      ...reminder,
      schedule: "0 13 * * *",
      timezone: "UTC",
    });
    vi.setSystemTime(due + 3 * 24 * 60 * minute + 30 * minute);
    const restarted = service();
    restarted.start();
    expect(await restarted.routineResults("scout", routine.id)).toMatchObject([
      { status: "missed" },
    ]);
    expect((await restarted.routines("scout"))[0]).toMatchObject({
      enabled: true,
      nextRunAt: "2026-12-26T13:00:00.000Z",
    });
    expect(events()).toHaveLength(1);
  });

  it("records a missed run when quiet hours began while the server was down", async () => {
    const { service, events } = setup();
    const routine = await service().saveRoutine({
      ...reminder,
      timezone: "UTC",
      quietHours: { start: "13:05", end: "18:00" },
    });
    vi.setSystemTime(due + 10 * minute);
    const restarted = service();
    restarted.start();
    await vi.waitFor(async () =>
      expect(await restarted.routineResults("scout", routine.id)).toMatchObject([
        { status: "missed", skipReason: expect.stringContaining("quiet hours") },
      ]),
    );
    expect(events()).toMatchObject([{ missed: true }]);
  });
});

it("alerts once for a run cut off by a crash, without running it again", async () => {
  const prompt = vi.fn(async () => "unused");
  const { store, service, events } = setup({ runOneShotPrompt: prompt });
  const routine = await service().saveRoutine(reminder);
  store.routines.routineRecipients("scout", routine.id, ["one"]);
  vi.setSystemTime(due);
  const [claim] = store.nativeRoutines.claimDue(due).claims;
  vi.setSystemTime(due + minute);
  const restarted = service();
  restarted.start();
  expect(events()).toMatchObject([
    {
      id: `harness:routine:${claim!.run.id}`,
      kind: "interrupted",
      body: "Scheduler restarted during execution.",
    },
  ]);
  expect(store.notifications.outbox()).toHaveLength(1);
  await restarted.stop();
  service().start();
  expect(events()).toHaveLength(1);
  expect(prompt).not.toHaveBeenCalled();
});

it("keeps delivering to later rooms when one fails, and names the failed room on the run", async () => {
  const delivered: string[] = [];
  const { store, service, events, room } = setup({
    deliverToGroup: (roomId) => {
      if (roomId === "broken") throw new Error("Choose assistants that still exist.");
      delivered.push(roomId);
    },
  });
  room("broken", "Barn crew");
  room("family", "Family");
  const routines = service();
  const routine = await routines.saveRoutine({ ...reminder, roomIds: ["broken", "family"] });
  store.routines.routineRecipients("scout", routine.id, ["one"]);
  await expect(routines.runNow(routine.id)).resolves.toMatchObject({
    status: "completed",
    delivered: true,
  });
  expect(delivered).toEqual(["family"]);
  expect(await routines.routineResults("scout", routine.id)).toMatchObject([
    { status: "succeeded", failedRooms: [{ id: "broken", name: "Barn crew" }] },
  ]);
  expect(events()[0]!.body).toBe("Couldn't post to a group chat. The gate is shut.");
});

it("saves a missed run's alert after a failed write, even across a restart", async () => {
  const { store, service, events } = setup();
  const routine = await service().saveRoutine(reminder);
  store.routines.routineRecipients("scout", routine.id, ["one"]);
  vi.setSystemTime(due + 20 * minute);
  store.db.exec(
    "CREATE TRIGGER fail_alert BEFORE INSERT ON notification_events BEGIN SELECT RAISE(ABORT,'fault'); END",
  );
  const restarted = service();
  restarted.start();
  await restarted.stop();
  expect(events()).toEqual([]);
  store.db.exec("DROP TRIGGER fail_alert");
  const again = service();
  again.start();
  await vi.waitFor(() => expect(events()).toHaveLength(1));
  await again.stop();
  expect(store.nativeRoutines.listRuns(routine.id)).toMatchObject([{ status: "missed" }]);
});

it("runs with the prompt and permission it was claimed with, whatever is saved meanwhile", async () => {
  const cwd = Promise.withResolvers<string>();
  const cwdFor = vi.fn(() => cwd.promise);
  const runOneShotPrompt = vi.fn<NativeRoutinesServiceOptions["runOneShotPrompt"]>(
    async () => "done",
  );
  const { service } = setup({ cwdFor, runOneShotPrompt });
  const running = service();
  const before = {
    ...reminder,
    schedule: "0 13 * * *",
    timezone: "UTC",
    skills: ["ledger"],
    allowUnattendedActions: false,
  };
  const routine = await running.saveRoutine(before);
  vi.setSystemTime(due);
  running.start();
  await vi.waitFor(() => expect(cwdFor).toHaveBeenCalled());
  await running.saveRoutine(
    { ...before, prompt: "Read calendar", skills: ["calendar"], allowUnattendedActions: true },
    routine.id,
  );
  cwd.resolve("/tmp");
  await vi.waitFor(() => expect(runOneShotPrompt).toHaveBeenCalledOnce());
  await running.stop();
  const [, , , prompt, , , , , access] = runOneShotPrompt.mock.calls[0]!;
  expect(prompt).toContain("Say to call the vet.");
  expect(prompt).toContain("ledger");
  expect(prompt).not.toContain("calendar");
  expect(access).toMatchObject({ mayAct: false });
});

it("does not post to a group chat added after a run that may read the owner's accounts began", async () => {
  const cwd = Promise.withResolvers<string>();
  const cwdFor = vi.fn(() => cwd.promise);
  const deliverToGroup = vi.fn();
  const runOneShotPrompt = vi.fn<NativeRoutinesServiceOptions["runOneShotPrompt"]>(
    async () => "Private calendar notes",
  );
  const personal = () => ({
    ...store.managedBots.getManagedBot("scout")!,
    shared: false,
    ownerId: "one",
  });
  const { store, service } = setup({
    cwdFor,
    runOneShotPrompt,
    deliverToGroup,
    requireBot: personal,
  });
  const running = service();
  const before = { ...reminder, schedule: "0 13 * * *", timezone: "UTC" };
  const routine = await running.saveRoutine(before);
  vi.setSystemTime(due);
  running.start();
  await vi.waitFor(() => expect(cwdFor).toHaveBeenCalled());
  const getRooms = vi.spyOn(store.nativeRoutines, "getRooms").mockReturnValue(["porch"]);
  cwd.resolve("/tmp");
  await vi.waitFor(() =>
    expect(store.nativeRoutines.listRuns(routine.id)).toMatchObject([{ status: "completed" }]),
  );
  await running.stop();
  getRooms.mockRestore();
  expect(runOneShotPrompt.mock.calls[0]![8]).toMatchObject({ ownerOnly: true });
  expect(deliverToGroup).not.toHaveBeenCalled();
});

it("does not run a routine's script when the monthly limit stops the reply that would use it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "routine-limit-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const { store, service } = setup({ cwdFor: async () => directory });
  store.usage.setBackgroundLimit(100);
  store.usage.recordTurnUsage({
    botId: "scout",
    source: "routine",
    inputTokens: 120,
    outputTokens: 0,
  });
  const running = service();
  const routine = await running.saveRoutine({
    ...reminder,
    schedule: "0 13 * * *",
    timezone: "UTC",
    script: "touch ran",
    prompt: "Summarize the script output.",
  });
  vi.setSystemTime(due);
  running.start();
  await vi.waitFor(() =>
    expect(store.nativeRoutines.listRuns(routine.id)).toMatchObject([{ status: "suppressed" }]),
  );
  await running.stop();
  expect(existsSync(join(directory, "ran"))).toBe(false);
});

it("retries only failed rooms after restart and never repeats a committed mention or discussion", async () => {
  const attempts: string[] = [];
  const turns: string[] = [];
  const { store, room, service, events } = setup({
    runOneShotPrompt: async () => "@helper any updates?",
    deliverToGroup: (id, input) => {
      attempts.push(id);
      if (id === "offline" && attempts.length === 1) throw new Error("busy");
      coordinator.deliverRoutineMessage(id, input);
      if (id === "uncertain" && attempts.length === 2) throw new Error("lost receipt");
    },
  });
  const coordinator = new GroupCoordinator({
    repository: store.nativeGroups,
    executeTurn: async (turn) => {
      turns.push(turn.room.id);
      return { text: "All good." };
    },
  });
  const ids = ["offline", "uncertain", "healthy"];
  for (const id of ids) room(id, id);
  const original = service();
  const routine = await original.saveRoutine({ ...reminder, roomIds: ids });
  const run = await original.runNow(routine.id);
  await original.stop();
  expect(attempts).toEqual(ids);
  vi.setSystemTime(Date.now() + 2 * minute);
  const restarted = service();
  restarted.start();
  await vi.waitFor(() => expect(turns.sort()).toEqual([...ids].sort()));
  expect(store.nativeRoutines.roomFailures(run!.id)).toEqual([]);
  expect(attempts.filter((id) => id === "healthy")).toHaveLength(1);
  for (const id of ids)
    expect(
      store.nativeGroups.listMessages(id).filter((row) => row.senderKind === "system"),
    ).toHaveLength(1);
  expect(events()).toHaveLength(1);
  expect(store.nativeRoutines.listRuns(routine.id)).toHaveLength(1);
});

it.each(["removed", "archived", "private", "expired"])(
  "does not replay an unsafe delivery when a destination is %s",
  async (change) => {
    const attempts: string[] = [];
    const { store, room, service } = setup({
      deliverToGroup: (id) => {
        attempts.push(id);
        throw new Error("busy");
      },
    });
    room("crew", "Crew");
    const original = service();
    const routine = await original.saveRoutine({
      ...reminder,
      schedule: "0 7 * * *",
      roomIds: ["crew"],
    });
    const run = await original.runNow(routine.id);
    await original.stop();
    if (change === "removed") await service().saveRoutine({ ...routine, roomIds: [] }, routine.id);
    if (change === "archived") store.nativeGroups.archiveRoom("crew", Date.now());
    if (change === "private") {
      store.managedBots.upsertManagedBot({
        ...store.managedBots.getManagedBot("helper")!,
        id: "sage",
        name: "Sage",
      });
      store.nativeGroups.updateRoom("crew", {
        leadBotId: "helper",
        memberBotIds: ["helper", "sage"],
      });
      store.presentations.savePresentation("scout", { shared: false, ownerId: "one" });
    }
    vi.setSystemTime(Date.now() + (change === "expired" ? 24 * 60 * minute + 1 : 2 * minute));
    service().start();
    expect(attempts).toEqual(["crew"]);
    expect(store.nativeRoutines.dueRoomPosts(Date.now() + 60 * minute)).toEqual([]);
    expect(store.nativeRoutines.roomFailures(run!.id)).toHaveLength(1);
  },
);

it("backs off retries, drops permanent failures and retains diagnostics after exhaustion", async () => {
  const attempts: string[] = [];
  const { store, room, service } = setup({
    deliverToGroup: (id) => {
      attempts.push(id);
      if (id === "invalid") throw new InvalidInput("Room members changed.");
      throw new Error("busy");
    },
  });
  room("invalid", "Invalid");
  room("offline", "Offline");
  const original = service();
  const routine = await original.saveRoutine({ ...reminder, roomIds: ["invalid", "offline"] });
  const run = await original.runNow(routine.id);
  await original.stop();
  const poll = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    const scheduler = service();
    scheduler.start();
    await scheduler.stop();
  };
  await poll(29_999);
  expect(attempts).toEqual(["invalid", "offline"]);
  await poll(1);
  expect(attempts).toEqual(["invalid", "offline", "offline"]);
  await poll(59_999);
  expect(attempts).toHaveLength(3);
  await poll(1);
  for (const delay of [2, 4, 8, 16, 32]) await poll(delay * minute);
  expect(attempts.filter((id) => id === "offline")).toHaveLength(7);
  expect(store.nativeRoutines.roomFailures(run!.id).map((room) => room.id)).toEqual([
    "invalid",
    "offline",
  ]);
  expect(store.nativeRoutines.dueRoomPosts(Date.now())).toEqual([]);
});

it("retries with the original files and text, and respects a revoked allowance", async () => {
  const file = { id: "chart", name: "chart.png", mime: "image/png" };
  const posts: Parameters<NativeRoutinesServiceOptions["deliverToGroup"]>[1][] = [];
  const { service, room } = setup({
    runOneShotPrompt: async (...args) => {
      args[7]?.([file]);
      return "original";
    },
    deliverToGroup: (_, post) => {
      posts.push(post);
      if (posts.length === 1) throw new Error("busy");
    },
  });
  room("crew", "Crew");
  const original = service();
  const routine = await original.saveRoutine({
    ...reminder,
    schedule: "0 7 * * *",
    roomIds: ["crew"],
    allowUnattendedActions: true,
  });
  await original.runNow(routine.id);
  await original.stop();
  const restarted = service();
  await restarted.saveRoutine(
    { ...routine, name: "Changed", allowUnattendedActions: false },
    routine.id,
  );
  vi.setSystemTime(Date.now() + minute);
  restarted.start();
  expect(posts).toHaveLength(2);
  expect(posts[0]).toMatchObject({
    files: [file],
    mayAct: true,
    text: "original",
    routineName: reminder.name,
  });
  expect(posts[1]).toEqual({ ...posts[0], mayAct: false });
});

it("defers group posts during quiet hours without consuming retry attempts, and still expires after 24 hours", async () => {
  const attempts: number[] = [];
  const { store, room, service } = setup({
    deliverToGroup: (_roomId, post) => {
      attempts.push(Date.now());
      if (post.routineName === "Always quiet" || attempts.length === 1) throw new Error("busy");
    },
  });
  room("crew", "Crew");
  const start = Date.parse("2026-12-22T12:59:30Z");
  vi.setSystemTime(start);
  const original = service();
  const routine = await original.saveRoutine({
    ...reminder,
    schedule: "0 12 * * *",
    timezone: "UTC",
    quietHours: { start: "13:00", end: "15:00" },
    roomIds: ["crew"],
  });
  const run = await original.runNow(routine.id);
  await original.stop();
  expect(attempts).toHaveLength(1);

  const poll = async (at: number) => {
    vi.setSystemTime(at);
    const scheduler = service();
    scheduler.start();
    await scheduler.stop();
  };
  // Poll repeatedly during quiet hours — more than the 6 delivery retries and past 32 minutes.
  for (let i = 0; i < 10; i++) await poll(Date.parse("2026-12-22T13:00:00Z") + i * 10 * minute);
  expect(attempts).toHaveLength(1);
  const deferred = store.nativeRoutines.dueRoomPosts(Date.parse("2026-12-22T15:00:00Z"));
  expect(deferred).toHaveLength(1);
  expect(deferred[0]!.attempts).toBe(1);

  // Once quiet hours end, the post delivers cleanly.
  await poll(Date.parse("2026-12-22T15:00:00Z"));
  expect(attempts).toHaveLength(2);
  expect(store.nativeRoutines.dueRoomPosts(Date.parse("2026-12-23T00:00:00Z"))).toEqual([]);
  expect(store.nativeRoutines.roomFailures(run!.id)).toEqual([]);

  // A post still in quiet hours past the 24-hour ceiling expires and records the failure.
  const quietAlways = await service().saveRoutine({
    ...reminder,
    name: "Always quiet",
    schedule: "0 12 * * *",
    timezone: "UTC",
    quietHours: { start: "16:00", end: "15:59" },
    roomIds: ["crew"],
  });
  vi.setSystemTime(Date.parse("2026-12-22T15:59:30Z"));
  const expiredRun = await service().runNow(quietAlways.id);
  // Still quiet and not yet expired: deferring keeps the row and does not spend attempts.
  await poll(Date.parse("2026-12-22T16:00:00Z"));
  await poll(Date.parse("2026-12-23T15:58:00Z"));
  const stillWaiting = store.nativeRoutines.dueRoomPosts(Date.parse("2026-12-23T16:00:00Z"));
  expect(stillWaiting).toHaveLength(1);
  expect(stillWaiting[0]!.attempts).toBe(1);
  // Past 24 hours while still in quiet hours: expires and drops the outbox row.
  await poll(Date.parse("2026-12-23T16:00:00Z"));
  expect(store.nativeRoutines.dueRoomPosts(Date.parse("2026-12-24T00:00:00Z"))).toEqual([]);
  expect(store.nativeRoutines.roomFailures(expiredRun!.id).map((entry) => entry.id)).toEqual([
    "crew",
  ]);
});
