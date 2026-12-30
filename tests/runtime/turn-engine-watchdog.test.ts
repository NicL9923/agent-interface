import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupTurnFixtures, turnFixture, type ScriptedSession } from "../turn-engine-fixture.js";

afterEach(async () => {
  vi.useRealTimers();
  await cleanupTurnFixtures();
});

const MINUTE = 60_000;
const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
const wait = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MINUTE);

async function groupTurn() {
  const fixture = await turnFixture();
  const ranch = await fixture.room();
  fakeClock();
  await ranch.send("Plan the fence");
  const session = await fixture.driver.session();
  return { ...fixture, ranch, session };
}

const tool = (session: ScriptedSession, type: "tool.started" | "tool.completed", callId = "1") =>
  session.emit({ type, turnId: session.turnId, callId, name: "build" });

describe("group turn watchdog", () => {
  it("keeps a reply that is still arriving past the idle limit", async () => {
    const { session, ranch } = await groupTurn();
    for (let part = 0; part < 4; part += 1) {
      await wait(5);
      session.text("more ");
    }
    session.complete("The whole plan.");
    await vi.waitFor(() => expect(ranch.texts()).toContain("The whole plan."));
  });

  it("stops a silent turn at the idle limit", async () => {
    const { session, ranch } = await groupTurn();
    await wait(11);
    expect(ranch.texts()).toHaveLength(1);
    await wait(2);
    await vi.waitFor(() => expect(ranch.texts().at(-1)).toMatch(/took too long/));
    expect(session.interrupts).toHaveLength(1);
  });

  it("waits out a long tool call that says nothing", async () => {
    const { session, ranch } = await groupTurn();
    tool(session, "tool.started");
    await wait(30);
    tool(session, "tool.completed");
    session.complete("Built.");
    await vi.waitFor(() => expect(ranch.texts()).toContain("Built."));
  });

  it("goes back to the idle limit once the tool finishes", async () => {
    const { session, ranch } = await groupTurn();
    tool(session, "tool.started");
    await wait(20);
    tool(session, "tool.completed");
    await wait(13);
    await vi.waitFor(() => expect(ranch.texts().at(-1)).toMatch(/took too long/));
  });

  it("stops a turn that never finishes at the total limit", async () => {
    const { session, ranch } = await groupTurn();
    for (let part = 0; part < 11; part += 1) {
      await wait(5);
      session.text("more ");
    }
    expect(ranch.texts()).toHaveLength(1);
    await wait(6);
    await vi.waitFor(() => expect(ranch.texts().at(-1)).toMatch(/took too long/));
  });
});

async function chatTurn() {
  const fixture = await turnFixture();
  fakeClock();
  await fixture.submit("go");
  const session = await fixture.driver.session();
  const state = async () => (await fixture.runtime.conversation(fixture.bot.id)).activity.state;
  return { ...fixture, session, state };
}

const usageReport = (session: ScriptedSession) =>
  session.emit({ type: "usage.reported", turnId: session.turnId, inputTokens: 10 });

describe("direct chat watchdog", () => {
  it("leaves a turn alone while a tool is running", async () => {
    const { session, state } = await chatTurn();
    tool(session, "tool.started");
    await wait(11);
    usageReport(session);
    await wait(2);
    expect(await state()).toBe("working");
    await wait(30);
    tool(session, "tool.completed");
    session.complete("Built.");
    expect(await state()).toBe("idle");
  });

  it.each(["usage.reported", "activity"] as const)(
    "counts %s as the driver still reporting",
    async (type) => {
      const { session, state } = await chatTurn();
      for (let report = 0; report < 20; report += 1) {
        await wait(10);
        session.emit({ type, turnId: session.turnId });
      }
      expect(await state()).not.toBe("interrupted");
      expect(session.interrupts).toHaveLength(0);
    },
  );

  it.each([
    ["the whole time", 0, 44.9],
    ["for ten seconds just before the limit", 44.75, 0.17],
  ])(
    "gives a tool a fresh window after it waited on a person %s",
    async (_when, before, asking) => {
      const { session, state, store, bot } = await chatTurn();
      tool(session, "tool.started");
      await wait(before);
      const asked = store.confirmations.createPending({
        botId: bot.id,
        kind: "send_email",
        title: "Send email",
        summary: "Confirm send",
      });
      await wait(asking);
      store.confirmations.decide(bot.id, asked.id, "approved", "sam");
      await wait(44);
      expect(await state()).toBe("working");
      await wait(2);
      expect(await state()).toBe("interrupted");
    },
  );

  it("stops a tool that has been silent for 45 minutes", async () => {
    const { session, state } = await chatTurn();
    tool(session, "tool.started");
    await wait(44);
    expect(await state()).toBe("working");
    await wait(2);
    expect(await state()).toBe("interrupted");
    expect(session.interrupts).toHaveLength(1);
  });

  it("caps one tool call at an hour even while it keeps reporting", async () => {
    const { session, state } = await chatTurn();
    tool(session, "tool.started");
    for (let report = 0; report < 5; report += 1) {
      await wait(11);
      session.emit({ type: "activity", turnId: session.turnId });
    }
    expect(await state()).toBe("working");
    await wait(6);
    expect(await state()).toBe("interrupted");
  });
});
