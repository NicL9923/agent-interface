import { quietLog } from "../../src/server/logging.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Conflict, InvalidInput } from "../../src/shared/errors.js";
import {
  formatCronDeliveryPrefix,
  parseCronDeliveryPrefix,
  stripCronDeliveryPrefix,
} from "../../src/shared/routine-runs.js";
import {
  formatIntervalSchedule,
  parseIntervalScheduleMs,
  scheduleMinutes,
} from "../../src/shared/routine-schedule.js";
import { assertRoutineGroupDeliveryAllowed } from "../../src/server/credential-policy.js";
import { createNativeRoutinesService } from "../../src/server/harness/native-routines.js";
import {
  formatRoutineSchedule,
  parseNativeSchedule,
} from "../../src/server/native-routine-schedule.js";
import {
  isHeartbeatQuiet,
  isInQuietHours,
  NativeScheduler,
  nextCronTime,
} from "../../src/server/scheduler.js";
import { Store } from "../../src/server/store.js";
import { ManagedBotRepository } from "../../src/server/store-bots.js";
import { schemaVersion, StoreDatabase } from "../../src/server/store-database.js";
import {
  assertValidRoutineBody,
  NativeRoutineRepository,
  type CreateNativeRoutine,
} from "../../src/server/store-native-routines.js";

const epoch = Date.parse;
const start = epoch("2026-11-23T12:00:00Z");

function pendingOutput() {
  let resolve!: (output: string) => void;
  const promise = new Promise<string>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("cron time", () => {
  it("uses five fields, lists, inclusive ranges, steps, and named months", () => {
    expect(nextCronTime("5,10-20/5 8-9 * NOV MON-FRI", "UTC", start)).toBe(
      epoch("2026-11-24T08:05:00Z"),
    );
    expect(
      nextCronTime("5,10-20/5 8-9 * NOV MON-FRI", "UTC", epoch("2026-11-24T08:10:00.001Z")),
    ).toBe(epoch("2026-11-24T08:15:00Z"));
    expect(nextCronTime("*/15 * * * *", "UTC", start)).toBe(start + 900_000);
  });

  it("uses either restricted day field and recognizes 7 as Sunday", () => {
    const expression = "0 12 15 * 7";
    expect(nextCronTime(expression, "UTC", epoch("2026-11-10T00:00:00Z"))).toBe(
      epoch("2026-11-15T12:00:00Z"),
    );
    expect(nextCronTime(expression, "UTC", epoch("2026-11-15T12:00:00Z"))).toBe(
      epoch("2026-11-22T12:00:00Z"),
    );
    expect(nextCronTime(expression, "UTC", epoch("2026-12-13T12:00:00Z"))).toBe(
      epoch("2026-12-15T12:00:00Z"),
    );
    expect(nextCronTime("0 12 */5 * MON", "UTC", start)).toBe(epoch("2026-12-21T12:00:00Z"));
  });

  it.each([
    ["0 1 * *", "five fields"],
    ["60 * * * *", "minute field"],
    ["* 20-10 * * *", "hour field"],
    ["* * 0 * *", "day of month field"],
    ["* * * JAM *", "month field"],
    ["* * * * 8", "day of week field"],
    ["*/0 * * * *", "minute field"],
    ["1/2 * * * *", "minute field"],
    ["1,,2 * * * *", "minute field"],
    ["0 0 31 2 *", "no matching date"],
  ])("rejects %s and names the invalid field or date", (expression, reason) => {
    const next = () => nextCronTime(expression, "UTC", start);
    expect(next).toThrow(InvalidInput);
    expect(next).toThrow(reason);
  });

  it.each(["America/Nowhere", "+01:00"])("requires a named IANA zone (%s)", (timezone) => {
    expect(() => nextCronTime("0 9 * * *", timezone, start)).toThrow(
      new InvalidInput("Choose a valid IANA time zone."),
    );
  });

  it("skips nonexistent Chicago wall times and returns both instants when clocks fall back", () => {
    expect(nextCronTime("30 2 * * *", "America/Chicago", epoch("2026-03-08T06:00:00Z"))).toBe(
      epoch("2026-03-09T07:30:00Z"),
    );
    const first = nextCronTime("30 1 * * *", "America/Chicago", epoch("2026-11-01T05:00:00Z"));
    expect(first).toBe(epoch("2026-11-01T06:30:00Z"));
    const second = nextCronTime("30 1 * * *", "America/Chicago", first);
    expect(second).toBe(epoch("2026-11-01T07:30:00Z"));
    expect(nextCronTime("30 1 * * *", "America/Chicago", second)).toBe(
      epoch("2026-11-02T07:30:00Z"),
    );
  });

  it("handles a half-hour fall-back and retains UTC's continuous minutes", () => {
    const first = nextCronTime("45 1 * * *", "Australia/Lord_Howe", epoch("2026-04-04T12:00:00Z"));
    expect(first).toBe(epoch("2026-04-04T14:45:00Z"));
    expect(nextCronTime("45 1 * * *", "Australia/Lord_Howe", first)).toBe(
      epoch("2026-04-04T15:15:00Z"),
    );
    expect(nextCronTime("30 2 * * *", "UTC", epoch("2026-03-08T01:00:00Z"))).toBe(
      epoch("2026-03-08T02:30:00Z"),
    );
  });

  it("finds leap day across a non-leap century", () => {
    expect(nextCronTime("0 0 29 FEB *", "UTC", epoch("2096-02-29T00:00:00Z"))).toBe(
      epoch("2104-02-29T00:00:00Z"),
    );
  });

  it("rejects an invalid starting instant", () => {
    expect(() => nextCronTime("* * * * *", "UTC", NaN)).toThrow("valid cron search time");
  });

  it("rejects missing cron input instead of falling back to the server time zone", () => {
    const missing = undefined as unknown as string;
    expect(() => nextCronTime("* * * * *", missing, start)).toThrow("valid IANA time zone");
    expect(() => nextCronTime(missing, "UTC", start)).toThrow("five fields");
  });
});

describe("heartbeat quiet checks", () => {
  it("accepts punctuation around the exact marker and preserves text or symbols that carry an alert", () => {
    expect(isHeartbeatQuiet("HEARTBEAT_OK")).toBe(true);
    expect(isHeartbeatQuiet(" \n**HEARTBEAT_OK.** \n")).toBe(true);
    expect(isHeartbeatQuiet("`HEARTBEAT_OK`")).toBe(true);
    expect(isHeartbeatQuiet("HEARTBEAT_OK. The gate is open.")).toBe(false);
    expect(isHeartbeatQuiet("HEARTBEAT_OK ⚠️")).toBe(false);
    expect(isHeartbeatQuiet("heartbeat_ok")).toBe(false);
    expect(isHeartbeatQuiet("")).toBe(false);
  });

  it("checks local quiet hours across midnight with an inclusive start and exclusive end", () => {
    const quietHours = { start: "22:00", end: "07:00" };
    const quiet = (time: string) => isInQuietHours(quietHours, "America/Chicago", epoch(time));
    expect(quiet("2026-11-23T03:59:59Z")).toBe(false);
    expect(quiet("2026-11-23T04:00:00Z")).toBe(true);
    expect(quiet("2026-11-23T06:00:00Z")).toBe(true);
    expect(quiet("2026-11-23T12:59:59Z")).toBe(true);
    expect(quiet("2026-11-23T13:00:00Z")).toBe(false);
    expect(isInQuietHours({ start: "12:00", end: "13:00" }, "UTC", start)).toBe(true);
    expect(isInQuietHours({ start: "12:00", end: "12:00" }, "UTC", start)).toBe(false);
    expect(() => isInQuietHours(quietHours, "Not/AZone", start)).toThrow(InvalidInput);
  });
});

describe("durable native scheduler", () => {
  let database: StoreDatabase;
  let repository: NativeRoutineRepository;
  let now: number;
  const create = (id: string, options: Partial<CreateNativeRoutine> = {}) =>
    repository.create(
      {
        id,
        botId: "bot",
        name: id,
        kind: "interval",
        scheduleExpr: "1000",
        prompt: "Check the gate.",
        ...options,
      },
      now,
    );

  beforeEach(() => {
    database = new StoreDatabase(":memory:");
    repository = new NativeRoutineRepository(database);
    now = start;
  });

  afterEach(() => {
    vi.useRealTimers();
    database.close();
  });

  it("admits a fair scheduled batch, keeps overdue work eligible and lets people run now", async () => {
    create("a");
    create("b", { kind: "once", scheduleExpr: new Date(start + 1000).toISOString() });
    create("z", { botId: "other" });
    create("manual", { enabled: false });
    const gate = pendingOutput();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      maxScheduledRuns: 2,
      executeRun: (_, run) => (run.trigger === "manual" ? "manual" : gate.promise),
      onDeliver: () => true,
    });
    now += 1000;
    const first = scheduler.tick();
    try {
      expect(repository.listRuns("b")).toEqual([]);
      expect(repository.listRuns("z")[0]?.status).toBe("running");
      now += 2500;
      await scheduler.tick();
      expect(scheduler.lastSuccessfulPollAt).toBe(now);
      expect(repository.get("b")?.nextRunAt).toBe(start + 1000);
      await expect(scheduler.runNow("manual")).resolves.toMatchObject({ status: "completed" });
    } finally {
      gate.resolve("done");
      await first;
    }
    await scheduler.tick();
    expect(repository.listRuns("b")).toMatchObject([{ status: "completed", trigger: "scheduled" }]);
    expect(repository.get("b")?.enabled).toBe(false);
    expect(repository.get("a")?.nextRunAt).toBe(start + 4000);
  });

  it("rotates assistants across single-slot polls and keeps deferred jobs eligible past grace", () => {
    const dueAt = start + 1000;
    for (const id of ["a1", "a2", "a3", "z1"]) {
      create(id, {
        botId: id.startsWith("a") ? "alpha" : "zulu",
        kind: "once",
        scheduleExpr: new Date(dueAt).toISOString(),
      });
    }
    const order: string[] = [];
    for (const at of [dueAt, dueAt + 1000, dueAt + 2000, dueAt + 3000]) {
      const restarted = new NativeRoutineRepository(database);
      const { claims, missed } = restarted.claimDue(at, 0, undefined, undefined, 1);
      expect(missed).toEqual([]);
      expect(claims).toMatchObject([{ dueAt, run: { trigger: "scheduled" } }]);
      if (at > dueAt) expect(claims[0]!.deferred).toBe(true);
      const { run } = claims[0]!;
      order.push(run.routineId);
      restarted.recordCompletion(run.id, at, "done", false);
    }
    expect(order).toEqual(["a1", "z1", "a2", "a3"]);
  });

  it("distinguishes genuine misses, catch-up and quiet occurrences while at capacity", async () => {
    const once = (offset: number) => ({
      kind: "once" as const,
      scheduleExpr: new Date(start + offset).toISOString(),
    });
    create("first", once(1000));
    create("missed", once(2000));
    create("catchup", { ...once(2000), missedPolicy: "run_once" });
    create("quiet", {
      ...once(5000),
      quietHours: { start: "12:00", end: "12:01" },
      timezone: "UTC",
    });
    const pending = pendingOutput();
    const launched: string[] = [];
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      maxScheduledRuns: 1,
      executeRun: (routine) => {
        launched.push(routine.id);
        return pending.promise;
      },
      onDeliver: () => true,
    });
    now += 1000;
    const first = scheduler.tick();
    now = start + 5000;
    await scheduler.tick();
    pending.resolve("done");
    await first;
    expect(repository.listRuns("missed")).toMatchObject([{ status: "missed" }]);
    expect(launched).toEqual(["first"]);
    now = start + 61_000;
    await scheduler.tick();
    await scheduler.tick();
    expect(repository.listRuns("catchup")).toMatchObject([
      { status: "completed", trigger: "catchup" },
    ]);
    expect(repository.listRuns("quiet")).toMatchObject([{ status: "suppressed" }]);
    expect(launched).toEqual(["first", "catchup"]);
  });

  it("only advances the poll timestamp after a successful scan", async () => {
    create("a");
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun: () => "done",
      onDeliver: () => true,
    });
    await scheduler.tick();
    now += 1000;
    database.db.exec(
      "CREATE TRIGGER fail_claim BEFORE INSERT ON native_routine_runs BEGIN SELECT RAISE(ABORT,'fault'); END",
    );
    await expect(scheduler.tick()).rejects.toThrow("fault");
    expect(scheduler.lastSuccessfulPollAt).toBe(start);
  });

  it("a manual run consumes a one-time schedule and preserves active and paused weekly schedules", () => {
    const weekly = {
      kind: "cron",
      scheduleExpr: "0 16 * * 0",
      timezone: "America/Chicago",
    } as const;
    const active = create("active", weekly);
    const paused = create("paused", { ...weekly, enabled: false });
    const once = create("once", { kind: "once", scheduleExpr: "2026-12-01T12:00:00Z" });
    for (const routine of [active, paused, once]) {
      repository.claimManual(routine.id, now, {
        requestId: routine.id,
        senderId: "owner",
        botId: "bot",
      });
    }
    expect(repository.get(active.id)).toMatchObject({
      enabled: true,
      nextRunAt: epoch("2026-11-29T22:00:00Z"),
    });
    expect(repository.get(paused.id)).toMatchObject({ enabled: false, nextRunAt: null });
    expect(repository.get(once.id)).toMatchObject({ enabled: false, nextRunAt: null });
  });

  it("settles a trial interrupted by restart without accepting a second execution", () => {
    const routine = create("restart");
    const trial = { requestId: "trial", senderId: "owner", botId: "bot" };
    const claim = repository.claimManual(routine.id, now, trial);
    const receipt = (senderId = trial.senderId) =>
      repository.trialReceipt(trial.requestId, senderId, routine.id, trial.botId);
    expect(receipt()).toMatchObject({ status: "accepted", executionId: claim.run.id });
    expect(() => receipt("someone-else")).toThrow("different routine or person");
    repository.recoverInterruptedRuns(now + 1);
    expect(receipt()).toMatchObject({
      status: "failed",
      message: "Scheduler restarted during execution.",
      executionId: claim.run.id,
    });
    expect(() => repository.claimManual(routine.id, now + 2, trial)).toThrow("already in use");
    expect(repository.listRuns(routine.id)).toMatchObject([
      { status: "interrupted", id: claim.run.id },
    ]);
    expect(repository.get(routine.id)?.lastStatus).toBe("interrupted");
  });

  it("leaves due work unclaimed while an assistant deletion can still roll back", async () => {
    const held = create("deleting");
    const other = create("available");
    let deleting = true;
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      canRun: (routine) => !deleting || routine.id !== held.id,
      onDeliver: vi.fn(),
      executeRun: () => "done",
    });
    now += 1000;
    await scheduler.tick();
    expect(repository.listRuns(held.id)).toEqual([]);
    expect(repository.get(held.id)?.nextRunAt).toBe(now);
    expect(repository.listRuns(other.id)).toMatchObject([{ status: "completed" }]);
    deleting = false;
    await scheduler.tick();
    expect(repository.listRuns(held.id)).toMatchObject([{ status: "completed" }]);
  });

  it("prevents overlapping scheduled and manual runs and lets another routine proceed", async () => {
    const slow = create("slow");
    const fast = create("fast", { scheduleExpr: "2000" });
    const response = pendingOutput();
    const executeRun = vi.fn((routine: { id: string }) =>
      routine.id === slow.id ? response.promise : "fast output",
    );
    const onDeliver = vi.fn();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun,
      onDeliver,
    });

    now += 1000;
    const firstTick = scheduler.tick();
    await expect(scheduler.runNow(slow.id)).rejects.toThrow(
      new Conflict("This routine already has a running execution."),
    );
    now += 1000;
    await scheduler.tick();
    expect(repository.listRuns(slow.id)).toMatchObject([
      { status: "running", startedAt: start + 1000 },
    ]);
    expect(repository.listRuns(fast.id)).toMatchObject([
      { status: "completed", startedAt: start + 2000 },
    ]);

    response.resolve("slow output");
    await firstTick;
    const second = await scheduler.runNow(slow.id);
    expect(second).toMatchObject({ trigger: "manual", status: "completed" });
    expect(onDeliver).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: slow.id }),
      expect.objectContaining({ id: second?.id }),
      "slow output",
      expect.any(AbortSignal),
    );
    expect(repository.get(slow.id)?.nextRunAt).toBe(start + 2000);
  });

  it("skips stale work or catches up once and keeps the original interval cadence", async () => {
    const skip = create("skip");
    const catchup = create("catchup", { missedPolicy: "run_once" });
    const executeRun = vi.fn(() => "done");
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun,
      onDeliver: vi.fn(),
    });

    now += 3500;
    await scheduler.tick(0);
    await scheduler.tick(0);
    // "Skip" never runs late work, but says it was missed.
    expect(repository.listRuns(skip.id)).toMatchObject([
      { status: "missed", startedAt: start + 1000 },
    ]);
    expect(executeRun).toHaveBeenCalledTimes(1);
    expect(repository.listRuns(catchup.id)).toMatchObject([{ trigger: "catchup", startedAt: now }]);
    for (const routine of [skip, catchup]) {
      expect(repository.get(routine.id)).toMatchObject({
        revision: routine.revision,
        nextRunAt: start + 4000,
      });
    }

    now = start + 4050;
    await scheduler.tick(100);
    expect(repository.listRuns(skip.id)).toMatchObject([
      { status: "completed", startedAt: now },
      { status: "missed" },
    ]);
    expect(repository.listRuns(catchup.id).map((run) => run.trigger)).toEqual([
      "scheduled",
      "catchup",
    ]);
  });

  it("runs an on-time occurrence even when an older occurrence expired", () => {
    const interval = create("interval");
    const cron = create("cron", { kind: "cron", scheduleExpr: "* * * * *" });
    expect(repository.claimDue(start + 120_000).claims).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          run: expect.objectContaining({ routineId: interval.id, trigger: "scheduled" }),
        }),
        expect.objectContaining({
          run: expect.objectContaining({ routineId: cron.id, trigger: "scheduled" }),
        }),
      ]),
    );
  });

  it("does not call an occurrence missed when the previous run overlapped it", async () => {
    const slow = create("slow");
    const response = pendingOutput();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun: () => response.promise,
      onDeliver: vi.fn(),
    });
    now += 1000;
    const first = scheduler.tick(0);
    await Promise.resolve();
    now += 3500;
    response.resolve("done");
    await first;
    now += 100;
    await scheduler.tick(0);
    expect(repository.listRuns(slow.id)).toMatchObject([{ status: "completed" }]);
  });

  it("frees a routine whose finished run could not be saved at first", async () => {
    const routine = create("flaky-disk");
    const onSettled = vi.fn();
    const record = vi.spyOn(repository, "recordCompletion").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun: () => "done",
      onDeliver: vi.fn(),
      onSettled,
      onError: vi.fn(),
    });
    now += 1000;
    await scheduler.tick(0);
    expect(repository.listRuns(routine.id)).toMatchObject([{ status: "running" }]);
    now += 1000;
    await scheduler.tick(0);
    expect(record.mock.calls.length).toBeGreaterThan(1);
    expect(repository.listRuns(routine.id).map(({ status }) => status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(onSettled).toHaveBeenCalledTimes(2);
  });

  const overnight = { start: "22:00", end: "07:00" };
  const missedBy = async (dueFrom: string, restartAt: string, scheduleExpr: string) => {
    now = epoch(dueFrom);
    const routine = create("nightly", {
      kind: "cron",
      scheduleExpr,
      timezone: "UTC",
      quietHours: overnight,
    });
    now = epoch(restartAt);
    const onSettled = vi.fn();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun: () => "done",
      onDeliver: vi.fn(),
      onSettled,
    });
    await scheduler.tick(15 * 60_000);
    await scheduler.stop();
    return { routine, runs: repository.listRuns(routine.id), alerts: onSettled.mock.calls.length };
  };

  it("says nothing of runs that quiet hours would have held anyway", async () => {
    const { runs, alerts, routine } = await missedBy(
      "2026-11-23T12:00:00Z",
      "2026-11-24T08:00:00Z",
      "0 23 * * *",
    );
    expect(runs).toMatchObject([
      { status: "suppressed", skipReason: "Quiet hours prevented this run." },
    ]);
    expect(alerts).toBe(0);
    expect(repository.get(routine.id)?.nextRunAt).toBe(epoch("2026-11-24T23:00:00Z"));
  });

  it("catches nothing up for runs that quiet hours would have held anyway", async () => {
    now = epoch("2026-11-23T12:00:00Z");
    const routine = create("nightly", {
      kind: "cron",
      scheduleExpr: "0 23 * * *",
      timezone: "UTC",
      quietHours: overnight,
      missedPolicy: "run_once",
    });
    expect(repository.claimDue(epoch("2026-11-24T08:00:00Z"), 15_000)).toEqual({
      claims: [],
      missed: [],
    });
    expect(repository.listRuns(routine.id)).toMatchObject([
      { status: "suppressed", skipReason: "Quiet hours prevented this run." },
    ]);
    expect(repository.get(routine.id)?.nextRunAt).toBe(epoch("2026-11-24T23:00:00Z"));
  });

  it("reports the occurrences within a minute that the previous run had finished before", () => {
    const routine = create("quick", { scheduleExpr: "10000" });
    now = start + 10_000;
    const { run } = repository.claimDue(now).claims[0]!;
    // Still going at the next occurrence, finished before the ones after it.
    repository.recordCompletion(run.id, start + 22_000, "done", false);
    expect(repository.claimDue(start + 55_000, 4_000).missed).toMatchObject([
      { dueAt: start + 30_000 },
    ]);
    expect(repository.listRuns(routine.id).map(({ status }) => status)).toContain("missed");
  });

  it("still reports a run missed outside quiet hours after one inside them", async () => {
    const { runs, alerts } = await missedBy(
      "2026-11-23T22:30:00Z",
      "2026-11-24T10:30:00Z",
      "0 * * * *",
    );
    expect(runs).toMatchObject([{ status: "missed", startedAt: epoch("2026-11-24T07:00:00Z") }]);
    expect(alerts).toBe(1);
  });

  it("does not call a run missed when one someone stopped was still going", async () => {
    const routine = create("long", { kind: "cron", scheduleExpr: "*/5 * * * *", timezone: "UTC" });
    now = start + 5 * 60_000;
    const { run } = repository.claimDue(now).claims[0]!;
    now = start + 11 * 60_000;
    repository.recordInterrupted(run.id, now, "Routine stopped.");
    now += 15_000;
    expect(repository.claimDue(now, 15_000).missed).toEqual([]);
    expect(repository.listRuns(routine.id)).toMatchObject([{ status: "interrupted" }]);
  });

  it("reports what was missed while the server was down after a crash cut a run off", async () => {
    const routine = create("cut", { kind: "cron", scheduleExpr: "0 * * * *", timezone: "UTC" });
    now = start + 3_600_000;
    repository.claimDue(now);
    // Back two days later: the run could not have been going for that long.
    now = start + 48 * 3_600_000 + 30 * 60_000;
    repository.recoverInterruptedRuns(now);
    expect(repository.claimDue(now, 15_000).missed).toHaveLength(1);
    expect(repository.listRuns(routine.id).map(({ status }) => status)).toContain("missed");
  });

  it("starts work due up to the startup grace and records anything older as missed", async () => {
    const at = (offset: number) => new Date(start + offset).toISOString();
    const grace = 15 * 60_000;
    create("inside", { kind: "once", scheduleExpr: at(1000) });
    create("outside", { kind: "once", scheduleExpr: at(999) });
    now = start + 1000 + grace;
    const onSettled = vi.fn();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun: () => "done",
      onDeliver: vi.fn(),
      onSettled,
    });
    scheduler.start();
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledTimes(2));
    await scheduler.stop();
    expect(repository.listRuns("inside")).toMatchObject([{ status: "completed" }]);
    expect(repository.listRuns("outside")).toMatchObject([{ status: "missed" }]);
    // The next run's context never reads a run that did not happen.
    expect(repository.contextOutput("bot", "outside")).toBeUndefined();
  });

  it("disables scheduled once and try-once jobs as part of the claim", () => {
    const once = create("once", { kind: "once", scheduleExpr: "2026-11-23T06:00:01-06:00" });
    const tryOnce = create("try", { tryOnce: true });
    expect(repository.claimDue(start + 1000).claims.map(({ routine }) => routine)).toMatchObject(
      [once, tryOnce].map(({ id, revision }) => ({
        id,
        revision: revision + 1,
        enabled: false,
        nextRunAt: null,
        lastStatus: "running",
      })),
    );
    for (const routine of [once, tryOnce]) {
      const [run] = repository.listRuns(routine.id);
      repository.recordCompletion(run!.id, start + 1100, "done", false);
      expect(repository.get(routine.id)).toMatchObject({
        revision: routine.revision + 1,
        enabled: false,
        nextRunAt: null,
        lastStatus: "completed",
      });
    }
    expect(repository.claimDue(start + 2000)).toEqual({ claims: [], missed: [] });
  });

  it("records a once job it cannot start, preserves an unattempted try-once job, and consumes it on a manual attempt", async () => {
    const once = create("expired", { kind: "once", scheduleExpr: "2026-11-23T12:00:01Z" });
    const tryOnce = create("try", { tryOnce: true });
    now += 1500;
    const due = repository.claimDue(now);
    expect(due.claims).toEqual([]);
    expect(due.missed.map(({ routine }) => routine.id)).toEqual([once.id, tryOnce.id]);
    expect(repository.get(once.id)).toMatchObject({ enabled: false, nextRunAt: null });
    expect(repository.listRuns(once.id)).toMatchObject([
      { status: "missed", skipReason: expect.stringContaining("Set a new time") },
    ]);
    expect(repository.get(tryOnce.id)).toMatchObject({ enabled: true, nextRunAt: start + 2000 });

    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun: () => {
        throw new Error("Turn failed");
      },
      onDeliver: vi.fn(),
    });
    await expect(scheduler.runNow(tryOnce.id)).resolves.toMatchObject({
      trigger: "manual",
      status: "failed",
      error: "Turn failed",
    });
    expect(repository.get(tryOnce.id)).toMatchObject({
      enabled: false,
      nextRunAt: null,
      lastStatus: "failed",
    });
  });

  it("passes script-only jobs through the executor and records delivery failures with their output", async () => {
    const routine = create("script", {
      prompt: "",
      scriptCommand: "./check-gate",
      modelOverride: "configured-model",
    });
    const executeRun = vi.fn(() => "The gate is open.");
    const onDeliver = vi.fn(() => {
      throw new Error("Delivery unavailable");
    });
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun,
      onDeliver,
    });

    await expect(scheduler.runNow(routine.id)).resolves.toMatchObject({
      status: "failed",
      outputText: "The gate is open.",
      error: "Delivery unavailable",
      delivered: false,
    });
    expect(executeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        id: routine.id,
        scriptCommand: "./check-gate",
        modelOverride: "configured-model",
      }),
      expect.objectContaining({ routineId: routine.id, trigger: "manual" }),
      expect.any(AbortSignal),
    );
  });

  it("suppresses quiet hours before execution and suppresses a quiet reply before delivery", async () => {
    now = epoch("2026-11-23T12:59:58Z");
    const routine = create("heartbeat", {
      kind: "heartbeat",
      timezone: "America/Chicago",
      quietHours: { start: "22:00", end: "07:00" },
    });
    const executeRun = vi
      .fn()
      .mockReturnValueOnce(" **HEARTBEAT_OK!** ")
      .mockReturnValueOnce("HEARTBEAT_OK. The gate is open.");
    const onDeliver = vi.fn();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun,
      onDeliver,
    });
    now += 1000;
    await scheduler.tick();
    expect(executeRun).not.toHaveBeenCalled();
    expect(repository.listRuns(routine.id)).toMatchObject([
      { status: "suppressed", outputHead: null, delivered: false },
    ]);
    now += 1000;
    await scheduler.tick();
    const suppressedRun = repository.listRuns(routine.id)[0]!;
    expect(suppressedRun).toMatchObject({
      status: "suppressed",
      outputHead: " **HEARTBEAT_OK!** ",
      skipReason: "The heartbeat found nothing to report.",
      delivered: false,
    });
    expect(repository.getRun(routine.botId, routine.id, suppressedRun.id)?.outputText).toBe(
      " **HEARTBEAT_OK!** ",
    );
    expect(onDeliver).not.toHaveBeenCalled();

    now += 1000;
    await scheduler.tick();
    const [alert] = repository.listRuns(routine.id);
    expect(alert).toMatchObject({ status: "completed", delivered: true });
    expect(onDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ id: routine.id }),
      expect.objectContaining({ id: alert!.id }),
      "HEARTBEAT_OK. The gate is open.",
      expect.any(AbortSignal),
    );
  });

  it("delivers the marker unchanged for a non-heartbeat routine", async () => {
    const routine = create("regular");
    const onDeliver = vi.fn();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun: () => "HEARTBEAT_OK",
      onDeliver,
    });
    await expect(scheduler.runNow(routine.id)).resolves.toMatchObject({
      status: "completed",
      delivered: true,
    });
    expect(onDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ id: routine.id }),
      expect.anything(),
      "HEARTBEAT_OK",
      expect.any(AbortSignal),
    );
  });

  it("honors quiet hours on a regular check-in that configures them", async () => {
    const routine = create("check-in", { quietHours: { start: "12:00", end: "13:00" } });
    const executeRun = vi.fn(() => "unexpected");
    const onDeliver = vi.fn();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun,
      onDeliver,
    });
    await expect(scheduler.runNow(routine.id)).resolves.toMatchObject({ status: "suppressed" });
    expect(executeRun).not.toHaveBeenCalled();
    expect(onDeliver).not.toHaveBeenCalled();
  });

  it("suppresses delivery when a run finishes inside quiet hours", async () => {
    now = epoch("2026-11-23T03:59:59Z");
    const routine = create("heartbeat", {
      kind: "heartbeat",
      timezone: "America/Chicago",
      quietHours: { start: "22:00", end: "07:00" },
    });
    const response = pendingOutput();
    const executeRun = vi.fn(() => response.promise);
    const onDeliver = vi.fn();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun,
      onDeliver,
    });
    const running = scheduler.runNow(routine.id);
    await Promise.resolve();
    now += 1000;
    response.resolve("The gate is open.");
    await expect(running).resolves.toMatchObject({
      status: "suppressed",
      outputText: "The gate is open.",
      skipReason: "Quiet hours started before delivery.",
      delivered: false,
    });
    expect(onDeliver).not.toHaveBeenCalled();
  });

  it("validates routine inputs before writing a schedule", () => {
    expect(() => create("empty", { prompt: " " })).toThrow(
      "Enter a routine prompt or script command.",
    );
    expect(() => create("interval", { scheduleExpr: "0" })).toThrow("positive, whole interval");
    expect(() => create("once", { kind: "once", scheduleExpr: "2026-02-30T00:00Z" })).toThrow(
      "ISO timestamp",
    );
    expect(() => create("local", { kind: "once", scheduleExpr: "2026-02-28T00:00" })).toThrow(
      "ISO timestamp",
    );
    expect(() => create("quiet", { quietHours: { start: "24:00", end: "07:00" } })).toThrow(
      "HH:MM",
    );
    expect(repository.list("bot")).toEqual([]);
  });

  it("aborts a run without releasing its lock until the executor stops", async () => {
    const routine = create("slow");
    const response = pendingOutput();
    const executeRun = vi.fn(() => response.promise);
    const onDeliver = vi.fn();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun,
      onDeliver,
    });

    const running = scheduler.runNow(routine.id);
    await Promise.resolve();
    expect(scheduler.stopRun(routine.id)).toBe(true);
    expect(executeRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ aborted: true }),
    );
    expect(scheduler.stopRun(routine.id)).toBe(false);
    await expect(scheduler.runNow(routine.id)).rejects.toThrow("already has a running execution");
    response.resolve("late reply");
    await expect(running).resolves.toMatchObject({ status: "interrupted", delivered: false });
    expect(onDeliver).not.toHaveBeenCalled();
  });

  it("stops polling and waits for the abort-aware executor to settle", async () => {
    vi.useFakeTimers();
    const routine = create("timer");
    const executeRun = vi.fn(
      (_routine, _run, signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
        }),
    );
    const onDeliver = vi.fn();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun,
      onDeliver,
      tickIntervalMs: 100,
    });
    scheduler.start();
    now += 1000;
    await vi.advanceTimersByTimeAsync(100);
    await scheduler.stop();
    expect(repository.listRuns(routine.id)).toMatchObject([
      { status: "interrupted", error: "Routine stopped." },
    ]);
    now += 1000;
    await vi.advanceTimersByTimeAsync(100);
    expect(executeRun).toHaveBeenCalledTimes(1);
    expect(onDeliver).not.toHaveBeenCalled();
    await expect(scheduler.runNow(routine.id)).rejects.toThrow("scheduler is stopped");
  });

  it("refuses an invalid poll interval and refuses to recover over its own manual run", async () => {
    const routine = create("active");
    const response = pendingOutput();
    const options = {
      log: quietLog,
      now: () => now,
      executeRun: () => response.promise,
      onDeliver: vi.fn(),
    };
    expect(() => new NativeScheduler(repository, { ...options, tickIntervalMs: 0 })).toThrow(
      "valid scheduler polling interval",
    );
    for (const maxScheduledRuns of [0, -1, 1.5, Infinity])
      expect(() => new NativeScheduler(repository, { ...options, maxScheduledRuns })).toThrow(
        "positive scheduled run limit",
      );
    const scheduler = new NativeScheduler(repository, options);
    await expect(scheduler.runNow("missing")).rejects.toThrow("Routine not found.");
    const running = scheduler.runNow(routine.id);
    expect(() => scheduler.start()).toThrow("Wait for active routine runs");
    response.resolve("finished");
    await expect(running).resolves.toMatchObject({ status: "completed" });
  });

  it("recovers abandoned runs on reopening SQLite while preserving the schedule and schema version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-native-routines-"));
    try {
      const file = join(dir, "routines.db");
      const before = new StoreDatabase(file);
      const first = new NativeRoutineRepository(before);
      const routine = first.create(
        {
          botId: "bot",
          name: "once",
          prompt: "Check the gate.",
          kind: "once",
          scheduleExpr: "2026-11-23T12:00:00Z",
          missedPolicy: "run_once",
        },
        start,
      );
      const [claimed] = first.claimDue(start).claims;
      const concurrent = new StoreDatabase(file);
      try {
        const second = new NativeRoutineRepository(concurrent);
        expect(() => second.claimManual(routine.id, start)).toThrow(
          "already has a running execution",
        );
        expect(() =>
          concurrent.db
            .prepare(`INSERT INTO native_routine_runs(id,routine_id,bot_id,trigger,status,started_at)
              VALUES(?,?,?,'manual','running',?)`)
            .run("overlap", routine.id, routine.botId, start),
        ).toThrow("UNIQUE constraint failed: native_routine_runs.routine_id");
      } finally {
        concurrent.close();
      }
      before.close();

      const after = new StoreDatabase(file);
      try {
        const restarted = new NativeRoutineRepository(after);
        const executeRun = vi.fn(() => "replayed");
        const scheduler = new NativeScheduler(restarted, {
          log: quietLog,
          now: () => start + 1000,
          executeRun,
          onDeliver: vi.fn(),
        });
        scheduler.start();
        await scheduler.stop();

        expect(after.db.prepare("PRAGMA user_version").get()).toMatchObject({
          user_version: schemaVersion,
        });
        expect(restarted.listRuns(routine.id)).toMatchObject([
          {
            id: claimed!.run.id,
            status: "interrupted",
            finishedAt: start + 1000,
            error: "Scheduler restarted during execution.",
          },
        ]);
        expect(restarted.get(routine.id)).toMatchObject({
          nextRunAt: null,
          enabled: false,
          lastRunAt: start,
          lastStatus: "interrupted",
        });
        expect(restarted.recoverInterruptedRuns(start + 2000)).toEqual([]);
        expect(
          restarted.recordCompletion(claimed!.run.id, start + 2000, "late", true),
        ).toBeUndefined();
        expect(executeRun).not.toHaveBeenCalled();
      } finally {
        after.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forgets a bot's routines and history and drops output from its in-flight run", async () => {
    const routine = create("delete");
    const other = create("keep", { botId: "other" });
    const response = pendingOutput();
    const executeRun = vi.fn(() => response.promise);
    const onDeliver = vi.fn();
    const scheduler = new NativeScheduler(repository, {
      log: quietLog,
      now: () => now,
      executeRun,
      onDeliver,
    });
    const running = scheduler.runNow(routine.id);
    await Promise.resolve();
    repository.forgetBot(routine.botId);
    response.resolve("late reply");
    await running;

    expect(repository.get(routine.id)).toBeUndefined();
    expect(repository.listRuns(routine.id)).toEqual([]);
    expect(repository.list(other.botId).map(({ id }) => id)).toEqual([other.id]);
    expect(onDeliver).not.toHaveBeenCalled();
  });

  describe("credential policy", () => {
    const group = { deliverToGroupId: "group" };
    function bot() {
      const bots = new ManagedBotRepository(database);
      const subscription = bots.upsertCredential({
        id: "subscription",
        label: "Subscription",
        vendor: "openai",
        kind: "subscription",
        ownerId: "owner",
        allowedHarnesses: ["codex"],
      });
      const apiKey = bots.upsertCredential({
        id: "api-key",
        label: "API key",
        vendor: "openai",
        kind: "api_key",
        allowedHarnesses: ["codex"],
        envVar: "OPENAI_API_KEY",
      });
      const record = bots.upsertManagedBot({
        id: "bot",
        name: "Bot",
        description: "",
        instructions: "",
        harness: "codex",
        model: "model",
        provider: "openai",
        reasoning: "",
        speed: "",
        ownerId: "owner",
        ownerOsUser: "unix-owner",
        shared: false,
        credentialId: apiKey.id,
        enabledTools: [],
        enabledSkills: [],
        enabledMcpServers: [],
      });
      return { bots, record, subscription };
    }

    it("rejects group routines for absent, archived, or credentialless bots", () => {
      expect(() => create("absent", group)).toThrow("Routine assistant not found.");
      const { bots, record } = bot();
      bots.upsertManagedBot({ ...record, archivedAt: start });
      expect(() => create("archived", group)).toThrow("Routine assistant not found.");
      const { archivedAt: _archived, ...restored } = record;
      bots.upsertManagedBot(restored);
      expect(() =>
        database.db
          .prepare("UPDATE managed_bots SET credential_id = NULL WHERE id = ?")
          .run(record.id),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        database.db
          .prepare("UPDATE managed_bots SET credential_id = 'deleted-credential' WHERE id = ?")
          .run(record.id),
      ).toThrow(/FOREIGN KEY constraint failed/);
      expect(() => assertRoutineGroupDeliveryAllowed(record, undefined)).toThrow(
        "Choose a credential for this routine assistant.",
      );
    });

    it("allows group jobs for household subscriptions and refuses mismatched credentials", async () => {
      const { bots, record, subscription } = bot();
      const routine = create("group", group);
      bots.upsertManagedBot({ ...record, credentialId: subscription.id });
      const executeRun = vi.fn(() => "finished");
      const onDeliver = vi.fn();
      const scheduler = new NativeScheduler(repository, {
        log: quietLog,
        now: () => now,
        executeRun,
        onDeliver,
      });
      await expect(scheduler.runNow(routine.id)).resolves.toMatchObject({
        status: "completed",
        delivered: true,
      });

      // Removing the bot's credential after creation still refuses delivery.
      bots.upsertManagedBot({ ...record, archivedAt: now, credentialId: null });
      const missingReason = "Routine assistant not found.";
      await expect(scheduler.runNow(routine.id)).rejects.toThrow(missingReason);
      expect(onDeliver).toHaveBeenCalledWith(
        expect.objectContaining({ id: routine.id }),
        expect.anything(),
        "finished",
        expect.any(AbortSignal),
      );
    });

    it("checks the credential again before delivering an already running group result", async () => {
      const { bots, record } = bot();
      const routine = create("group", group);
      const response = pendingOutput();
      const executeRun = vi.fn(() => response.promise);
      const onDeliver = vi.fn(() => undefined);
      const scheduler = new NativeScheduler(repository, {
        log: quietLog,
        now: () => now,
        executeRun,
        onDeliver,
      });
      const running = scheduler.runNow(routine.id);
      await Promise.resolve();
      expect(executeRun).toHaveBeenCalledWith(
        expect.objectContaining({ deliverToGroupId: "group" }),
        expect.anything(),
        expect.any(AbortSignal),
      );
      bots.upsertManagedBot({ ...record, archivedAt: now, credentialId: null });
      response.resolve("finished");
      await expect(running).resolves.toMatchObject({
        status: "failed",
        error: "Routine assistant not found.",
        delivered: false,
      });
      expect(onDeliver).not.toHaveBeenCalled();
      const { archivedAt: _archived, ...restored } = record;
      bots.upsertManagedBot(restored);
      await expect(scheduler.runNow(routine.id)).resolves.toMatchObject({
        status: "completed",
        delivered: true,
      });
      expect(onDeliver).toHaveBeenCalledWith(
        expect.objectContaining({ deliverToGroupId: "group" }),
        expect.anything(),
        "finished",
        expect.any(AbortSignal),
      );
    });
  });

  describe("routine repository mutations and metadata cleanup", () => {
    const metadataRow = (key: string) =>
      database.db.prepare("SELECT value FROM metadata WHERE key=?").get(key) as
        | { value: string }
        | undefined;

    it("validates quiet hours, prompt/script, and updates fields and metadata atomically", () => {
      const routine = repository.create(
        {
          botId: "bot-a",
          name: "Morning check",
          prompt: "Check weather.",
          kind: "interval",
          scheduleExpr: "60000",
          timezone: "UTC",
        },
        start,
        {
          rooms: ["room-1"],
          meta: { provider: "openai", skills: ["weather"] },
        },
      );

      expect(() =>
        repository.update(
          routine.id,
          "bot-a",
          {
            name: "Bad quiet hours",
            kind: "interval",
            scheduleExpr: "60000",
            timezone: "UTC",
            prompt: "Still valid",
            scriptCommand: null,
            modelOverride: null,
            enabled: true,
            missedPolicy: "skip",
            quietHours: { start: "25:00", end: "07:00" },
            deliverToGroupId: null,
          },
          start + 1000,
        ),
      ).toThrow("HH:MM");
      expect(repository.get(routine.id)?.name).toBe("Morning check");

      expect(() =>
        repository.update(
          routine.id,
          "bot-a",
          {
            name: "Empty",
            kind: "interval",
            scheduleExpr: "60000",
            timezone: "UTC",
            prompt: "   ",
            scriptCommand: null,
            modelOverride: null,
            enabled: true,
            missedPolicy: "skip",
            quietHours: null,
            deliverToGroupId: null,
          },
          start + 1000,
        ),
      ).toThrow("Enter a routine prompt or script command.");

      const updated = repository.update(
        routine.id,
        "bot-a",
        {
          name: "Evening check",
          kind: "interval",
          scheduleExpr: "120000",
          timezone: "America/Chicago",
          prompt: "Check calendar.",
          scriptCommand: null,
          modelOverride: "gpt-5",
          enabled: true,
          missedPolicy: "run_once",
          quietHours: { start: "22:00", end: "06:30" },
          deliverToGroupId: null,
        },
        start + 5_000,
        {
          rooms: ["room-2", "room-3"],
          meta: { provider: "anthropic", skills: ["cal"], contextFrom: ["self"] },
        },
      );

      expect(updated).toMatchObject({
        id: routine.id,
        name: "Evening check",
        scheduleExpr: "120000",
        timezone: "America/Chicago",
        prompt: "Check calendar.",
        modelOverride: "gpt-5",
        missedPolicy: "run_once",
        quietHours: { start: "22:00", end: "06:30" },
        nextRunAt: start + 5_000 + 120_000,
      });
      expect(repository.getRooms(updated)).toEqual(["room-2", "room-3"]);
      expect(repository.getMeta(routine.id)).toEqual({
        provider: "anthropic",
        skills: ["cal"],
        contextFrom: ["self"],
      });
    });

    it("toggles enabled state and recomputes nextRunAt while guarding bot ownership", () => {
      const routine = create("toggle", { botId: "bot-a", scheduleExpr: "60000" });

      const disabled = repository.setEnabled(routine.id, "bot-a", false, start + 1000);
      expect(disabled).toMatchObject({ enabled: false, nextRunAt: null });

      const reenabled = repository.setEnabled(routine.id, "bot-a", true, start + 2000);
      expect(reenabled).toMatchObject({ enabled: true, nextRunAt: start + 62_000 });

      expect(() => repository.setEnabled(routine.id, "bot-b", false, start + 3000)).toThrow(
        "Routine not found.",
      );
      expect(() => repository.setEnabled("missing", "bot-a", false, start + 3000)).toThrow(
        "Routine not found.",
      );
    });

    it("cleans up routine_rooms and native_routine_meta rows on delete and forgetBot (including inside an outer transaction)", () => {
      const a1 = repository.create(
        {
          botId: "bot-a",
          name: "A1",
          prompt: "Check A1.",
          kind: "interval",
          scheduleExpr: "60000",
        },
        start,
        { rooms: ["room-a1"], meta: { provider: "openai", skills: ["s1"] } },
      );
      const a2 = repository.create(
        {
          botId: "bot-a",
          name: "A2",
          prompt: "Check A2.",
          kind: "interval",
          scheduleExpr: "60000",
        },
        start,
        { rooms: ["room-a2"], meta: { provider: "grok", contextFrom: ["self"] } },
      );
      const b1 = repository.create(
        {
          botId: "bot-b",
          name: "B1",
          prompt: "Check B1.",
          kind: "interval",
          scheduleExpr: "60000",
        },
        start,
        { rooms: ["room-b1"], meta: { provider: "anthropic", skills: ["s2"] } },
      );

      // Wrong bot cannot delete another bot's routine or metadata.
      expect(repository.delete(a2.id, "bot-b")).toBe(false);
      expect(metadataRow(`routine_rooms:${a2.id}`)).toBeDefined();

      // Deleting a1 removes both its row and metadata, leaving a2 and b1 intact.
      expect(repository.delete(a1.id, "bot-a")).toBe(true);
      expect(repository.get(a1.id)).toBeUndefined();
      expect(metadataRow(`routine_rooms:${a1.id}`)).toBeUndefined();
      expect(metadataRow(`native_routine_meta:${a1.id}`)).toBeUndefined();
      expect(metadataRow(`routine_rooms:${a2.id}`)).toBeDefined();
      expect(metadataRow(`native_routine_meta:${a2.id}`)).toBeDefined();

      // Forgetting bot-a inside a parent transaction (matching RetentionRepository.forgetBot)
      // removes a2's row and metadata without touching bot-b.
      database.transaction(() => {
        repository.forgetBot("bot-a");
      });
      expect(repository.get(a2.id)).toBeUndefined();
      expect(metadataRow(`routine_rooms:${a2.id}`)).toBeUndefined();
      expect(metadataRow(`native_routine_meta:${a2.id}`)).toBeUndefined();
      expect(repository.get(b1.id)).toBeDefined();
      expect(metadataRow(`routine_rooms:${b1.id}`)).toBeDefined();
      expect(metadataRow(`native_routine_meta:${b1.id}`)).toBeDefined();
    });
  });

  describe("routine intervals and noAgent rules", () => {
    it("round-trips sub-minute and multi-unit intervals across routine-schedule and native-routine-schedule", () => {
      expect(parseIntervalScheduleMs("every 5s")).toBe(5_000);
      expect(parseIntervalScheduleMs("45sec")).toBe(45_000);
      expect(parseIntervalScheduleMs("30m")).toBe(1_800_000);
      expect(parseIntervalScheduleMs("every 2h")).toBe(7_200_000);
      expect(parseIntervalScheduleMs("every 1d")).toBe(86_400_000);
      expect(parseIntervalScheduleMs("0 8 * * *")).toBeUndefined();

      expect(formatIntervalSchedule(5_000)).toBe("every 5s");
      expect(formatIntervalSchedule(90_000)).toBe("every 90s");
      expect(formatIntervalSchedule(120_000)).toBe("every 2m");
      expect(formatIntervalSchedule(7_200_000)).toBe("every 2h");
      expect(formatIntervalSchedule(86_400_000)).toBe("every 1d");

      const formatted = formatRoutineSchedule({ kind: "interval", scheduleExpr: "5000" });
      expect(formatted).toBe("every 5s");
      expect(parseNativeSchedule(formatted)).toEqual({ kind: "interval", expression: "5000" });

      expect(scheduleMinutes("every 30s")).toBe(0.5);
      expect(scheduleMinutes("every 2h")).toBe(120);
      expect(scheduleMinutes("every 1d")).toBe(1440);
      expect(scheduleMinutes("0 8 * * *")).toBeNaN();
    });

    it("enforces noAgent => scriptCommand via assertValidRoutineBody and formats deliveries with formatCronDeliveryPrefix", async () => {
      expect(() =>
        assertValidRoutineBody({
          prompt: "",
          scriptCommand: null,
          skills: ["plan"],
          noAgent: true,
        }),
      ).toThrow(/Script-only routines require a script/);
      expect(() =>
        assertValidRoutineBody({ prompt: "  ", scriptCommand: "  ", skills: [], noAgent: false }),
      ).toThrow(/Enter a routine prompt or script command/);
      expect(() =>
        assertValidRoutineBody({ prompt: "", scriptCommand: "run.sh", noAgent: true }),
      ).not.toThrow();

      const store = new Store(":memory:");
      try {
        store.managedBots.upsertCredential({
          id: "cred-1",
          label: "Key",
          vendor: "openai",
          kind: "api_key",
          envVar: "OPENAI_API_KEY",
          allowedHarnesses: ["codex"],
        });
        const bot = store.managedBots.upsertManagedBot({
          id: "alpha",
          name: "Alpha",
          description: "",
          instructions: "",
          harness: "codex",
          model: "gpt-5",
          provider: "openai",
          reasoning: "",
          speed: "",
          ownerId: "",
          ownerOsUser: "",
          shared: true,
          credentialId: "cred-1",
          enabledTools: [],
          enabledSkills: [],
          enabledMcpServers: [],
        });

        const service = createNativeRoutinesService({
          log: quietLog,
          store,
          runtimeId: "harness",
          assertOpen: () => {},
          getBot: (id) => (id === bot.id ? bot : undefined),
          requireBot: () => bot,
          cwdFor: async () => tmpdir(),
          effectiveOsUserFor: () => undefined,
          mergedEnvFor: () => undefined,
          redactText: (_id, text) => text,
          runOneShotPrompt: async () => "Morning status report",
          deliverToGroup: () => {},
          onDelivered: () => {},
        });
        try {
          await expect(
            service.saveRoutine({
              botId: bot.id,
              name: "Broken script-only",
              prompt: "",
              schedule: "every 5s",
              enabled: true,
              recipientIds: [],
              skills: ["daily-plan"],
              noAgent: true,
            }),
          ).rejects.toThrow(/Script-only routines require a script/);

          const saved = await service.saveRoutine({
            botId: bot.id,
            name: "Quick Poll",
            prompt: "Check sensors",
            schedule: "every 5s",
            enabled: true,
            recipientIds: [],
          });
          expect(saved.schedule).toBe("every 5s");

          await service.runNow(saved.id);
          const messages = store.transcripts.listPage(bot.id, { limit: 10 }).messages;
          expect(messages).toHaveLength(1);
          const expectedPrefix = formatCronDeliveryPrefix("Quick Poll");
          expect(messages[0]!.text).toBe(`${expectedPrefix}\n\nMorning status report`);
          expect(parseCronDeliveryPrefix(messages[0]!.text)).toBe("Quick Poll");
          expect(stripCronDeliveryPrefix(messages[0]!.text)).toBe("Morning status report");
        } finally {
          await service.stop();
        }
      } finally {
        store.close();
      }
    });
  });
});
