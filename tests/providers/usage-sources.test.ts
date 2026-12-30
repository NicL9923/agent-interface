// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageCost } from "../../src/server/harness/driver.js";
import { Store } from "../../src/server/store.js";
import { cleanupTurnFixtures, turnFixture } from "../turn-engine-fixture.js";

const NOW = Date.UTC(2026, 11, 10, 12);
const stores: Store[] = [];
afterEach(async () => {
  await cleanupTurnFixtures();
  for (const store of stores.splice(0)) store.close();
  vi.useRealTimers();
});

function openStore() {
  const store = new Store(":memory:");
  stores.push(store);
  return store;
}

describe("cost from a provider's running total", () => {
  function costs(reports: UsageCost[]) {
    const store = openStore();
    for (const cost of reports)
      store.usage.recordTurnUsage({
        botId: "alpha",
        source: "chat",
        inputTokens: 1,
        outputTokens: 1,
        cost,
        recordedAt: NOW,
      });
    return store.db
      .prepare("SELECT cost_usd FROM turn_usage ORDER BY id")
      .all()
      .map((row) => (row.cost_usd === null ? null : Number(Number(row.cost_usd).toFixed(4))));
  }
  const running = (usd: number, id = "s1", resumed = false) => ({
    usd,
    runningSession: { id, resumed },
  });

  it("records what each turn added", () => {
    expect(costs([running(0.1), running(0.25), running(0.25), running(0.02, "s2")])).toEqual([
      0.1, 0.15, 0, 0.02,
    ]);
  });

  it("does not charge a resumed session's history to one turn", () => {
    expect(costs([running(4, "old", true), running(4.5, "old", true)])).toEqual([null, 0.5]);
  });

  it("counts a total that started over as the new turn's cost", () => {
    expect(costs([running(3), running(0.2, "s1", true)])).toEqual([3, 0.2]);
  });

  it("keeps a per-turn cost as it is", () => {
    expect(costs([{ usd: 0.3 }, { usd: 0.3 }])).toEqual([0.3, 0.3]);
  });
});

/** Sam's personal assistant, with a routine and a monthly limit under test. */
async function fixtureWithRoutine() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const fixture = await turnFixture({ startScheduler: true, autoStart: false });
  const { runtime, store, driver } = fixture;
  const bot = await runtime.saveBot({
    name: "Sidekick",
    instructions: "Help Sam.",
    model: "model-1",
    harness: "codex",
    shared: false,
    ownerId: "sam",
    credentialId: "codex-sub",
  });
  const routine = await runtime.saveRoutine({
    botId: bot.id,
    name: "Feed check",
    prompt: "Check the feed.",
    schedule: "every 2h",
    timezone: "UTC",
    enabled: true,
  });
  const latest = () => store.nativeRoutines.listRuns(routine.id)[0];
  const settled = () =>
    vi.waitFor(() => {
      expect(latest()?.status).not.toBe("running");
      return latest()!;
    });
  const answer = async (opened: number, tokens: number) => {
    const session = await driver.session(opened);
    session.usage(tokens);
    session.complete("Done.");
    return session;
  };
  const runOnSchedule = async () => {
    // The first start polls at once, so each test can let the schedule fire once.
    vi.setSystemTime(store.nativeRoutines.get(routine.id)!.nextRunAt!);
    runtime.start();
    await vi.waitFor(() => expect(latest()).toBeDefined());
  };
  const sources = () =>
    store.db
      .prepare("SELECT source FROM turn_usage ORDER BY id")
      .all()
      .map((row) => row.source);
  return { ...fixture, bot, routine, settled, answer, runOnSchedule, sources };
}

describe("usage by source and the monthly background limit", () => {
  it("records what started each turn", async () => {
    const f = await fixtureWithRoutine();
    await f.runtime.submit({
      botId: f.bot.id,
      requestId: "chat-1",
      text: "Hello",
      attachments: [],
      senderId: "sam",
    });
    await f.answer(0, 10);
    await vi.waitFor(() => expect(f.sources()).toEqual(["chat"]));
    await f.runOnSchedule();
    await f.answer(1, 10);
    await f.settled();
    expect(f.sources()).toEqual(["chat", "routine"]);
  });

  it("is off until someone sets it", async () => {
    const f = await fixtureWithRoutine();
    expect(f.store.usage.backgroundLimit()).toBeNull();
    f.store.usage.recordTurnUsage({
      botId: f.bot.id,
      source: "routine",
      inputTokens: 9_000_000,
      outputTokens: 0,
    });
    await f.runOnSchedule();
    await f.answer(0, 10);
    expect(await f.settled()).toMatchObject({ status: "completed" });
  });

  it("pauses scheduled work and says why, without stopping chat or Run now", async () => {
    const f = await fixtureWithRoutine();
    f.store.usage.setBackgroundLimit(1_000);
    // Chat does not count toward it.
    f.store.usage.recordTurnUsage({
      botId: f.bot.id,
      source: "chat",
      inputTokens: 50_000,
      outputTokens: 0,
    });
    expect(f.store.usage.backgroundPaused(NOW)).toBeUndefined();
    f.store.usage.recordTurnUsage({
      botId: f.bot.id,
      source: "check-in",
      inputTokens: 600,
      outputTokens: 400,
    });
    await f.runOnSchedule();
    expect(await f.settled()).toMatchObject({
      status: "suppressed",
      skipReason: expect.stringMatching(/monthly limit.*January 1/i),
    });
    expect(f.driver.opened).toHaveLength(0);

    await f.runtime.submit({
      botId: f.bot.id,
      requestId: "chat-2",
      text: "Still there?",
      attachments: [],
      senderId: "sam",
    });
    await f.answer(0, 10);
    await f.runtime.experienceRequest({
      operation: "run",
      profile: f.bot.id,
      routineId: f.routine.id,
      requestId: "by-hand",
      senderId: "sam",
    });
    await f.answer(1, 10);
    expect(await f.settled()).toMatchObject({ status: "completed" });
  });

  it("starts again with the next month", async () => {
    const f = await fixtureWithRoutine();
    f.store.usage.setBackgroundLimit(1_000);
    f.store.usage.recordTurnUsage({
      botId: f.bot.id,
      source: "learning",
      inputTokens: 2_000,
      outputTokens: 0,
      recordedAt: Date.UTC(2026, 10, 30, 23),
    });
    expect(f.store.usage.backgroundPaused(NOW)).toBeUndefined();
    expect(f.store.usage.backgroundPaused(Date.UTC(2026, 10, 30, 23, 30))).toBeDefined();
  });
});

it("charges Run now to the allowance and pauses the next scheduled run", async () => {
  const f = await fixtureWithRoutine();
  f.store.usage.setBackgroundLimit(5);
  await f.runtime.experienceRequest({
    operation: "run",
    profile: f.bot.id,
    routineId: f.routine.id,
    requestId: "by-hand",
    senderId: "sam",
  });
  await f.answer(0, 10);
  expect(await f.settled()).toMatchObject({ status: "completed" });
  expect(f.store.usage.backgroundTokens(NOW)).toBe(10);
  await f.runOnSchedule();
  await vi.waitFor(() => expect(f.store.nativeRoutines.listRuns(f.routine.id)).toHaveLength(2));
  expect(await f.settled()).toMatchObject({
    trigger: "scheduled",
    status: "suppressed",
    skipReason: expect.stringContaining("monthly limit"),
  });
});
