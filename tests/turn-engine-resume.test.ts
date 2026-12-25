import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupTurnFixtures, turnFixture } from "./turn-engine-fixture.js";

afterEach(cleanupTurnFixtures);

const lost = (session: { fail: (message: string, extra: { resumeFailed: boolean }) => void }) =>
  session.fail("session not found", { resumeFailed: true });
const eventually = (check: () => unknown) => vi.waitFor(check, { interval: 5 });

/** A room whose pooled session has already answered once. */
async function answeredRoom() {
  const fixture = await turnFixture();
  const room = await fixture.room();
  await room.send("Morning?");
  const pooled = await fixture.driver.session();
  pooled.complete("Morning.");
  await eventually(() => expect(room.texts()).toContain("Morning."));
  await eventually(async () =>
    expect(
      await fixture.runtime.groupRequest({ operation: "state", roomId: room.roomId }),
    ).toMatchObject({ driver_status: { running: false } }),
  );
  await room.send("What should we plant?");
  await fixture.driver.session(0, 2);
  return { fixture, room, pooled };
}

describe("a group turn whose session could not be resumed", () => {
  it("runs again on a fresh session", async () => {
    const { fixture, room, pooled } = await answeredRoom();

    lost(pooled);
    const fresh = await fixture.driver.session(1);
    fresh.complete("Beans.");

    await eventually(() => expect(room.texts().at(-1)).toBe("Beans."));
    expect(fresh.turns[0]!.text).toBe(pooled.turns[1]!.text);
    expect(pooled.closed).toBe(true);
  });

  it("gives up after one fresh session", async () => {
    const { fixture, room, pooled } = await answeredRoom();

    lost(pooled);
    lost(await fixture.driver.session(1));

    await eventually(() => expect(room.texts().at(-1)).toMatch(/could not reply/));
    expect(fixture.driver.opened).toHaveLength(2);
  });

  it("is not run again after a tool ran", async () => {
    const { fixture, room, pooled } = await answeredRoom();

    pooled.emit({ type: "tool.started", turnId: pooled.turnId, callId: "1", name: "send_mail" });
    lost(pooled);

    await eventually(() => expect(room.texts().at(-1)).toMatch(/could not reply/));
    expect(fixture.driver.opened).toHaveLength(1);
  });
});

describe("a routine run whose session could not be resumed", () => {
  it("runs again on a fresh session", async () => {
    const fixture = await turnFixture();
    const routine = await fixture.routine();
    await routine.run("run-1");

    lost(await fixture.driver.session());
    (await fixture.driver.session(1)).complete("The brief.");

    await eventually(() => expect(routine.latest()?.status).toBe("completed"));
  });
});

describe("a failed start that falls back to another model", () => {
  it("clears prior reasoning and records the failed attempt's usage before starting the fallback", async () => {
    const fixture = await turnFixture({
      fallback: {
        harness: "codex",
        model: "fb-model",
        provider: "",
        credentialId: "codex-sub",
      },
    });
    const origOpen = fixture.driver.openSession.bind(fixture.driver);
    let opens = 0;
    fixture.driver.openSession = async (spec) => {
      const session = await origOpen(spec);
      opens += 1;
      if (opens === 1) {
        session.startTurn = async (input) => {
          session.turns.push(input);
          session.emit({ type: "turn.started", turnId: input.turnId });
          session.emit({ type: "reasoning.delta", turnId: input.turnId, delta: "OLD THOUGHTS " });
          session.usage(1_000);
          throw new Error("429 rate limit exceeded");
        };
      }
      return session;
    };

    await fixture.submit("req-fb", "Try primary then fallback");
    const fallbackSession = await fixture.driver.session(1);
    expect(fallbackSession.spec.model).toBe("fb-model");
    expect(fixture.runtime.inflight(fixture.bot.id)?.message.reasoning).toBeUndefined();

    fallbackSession.usage(7);
    fallbackSession.complete("Fallback reply.");

    await eventually(() =>
      expect(
        fixture.store.transcripts
          .listPage(fixture.bot.id, { limit: 10 })
          .messages.map((m) => m.text),
      ).toContain("Fallback reply."),
    );

    const rows = fixture.store.db
      .prepare("SELECT model, input_tokens FROM turn_usage WHERE bot_id=? ORDER BY id")
      .all(fixture.bot.id) as { model: string; input_tokens: number }[];
    expect(rows).toEqual([
      { model: "model-1", input_tokens: 1_000 },
      { model: "fb-model", input_tokens: 7 },
    ]);
  });
});

describe("warm session reuse", () => {
  it.each([
    ["personal", false],
    ["shared", true],
  ])("reuses a warmed session on the first message for a %s assistant", async (_label, shared) => {
    const fixture = await turnFixture();
    const bot = await fixture.runtime.saveBot({
      name: shared ? "SharedWarm" : "PersonalWarm",
      instructions: "Help out.",
      model: "model-1",
      harness: "codex",
      shared,
      ownerId: "sam",
      credentialId: "codex-sub",
    });

    await fixture.runtime.warmSession(bot.id);
    expect(fixture.driver.opened).toHaveLength(1);

    await fixture.submit("warm-turn-1", "Hello after warm", bot.id);
    const session = await fixture.driver.session(0, 1);
    expect(fixture.driver.opened).toHaveLength(1);
    session.complete("Warm reply.");

    await eventually(() =>
      expect(
        fixture.store.transcripts.listPage(bot.id, { limit: 10 }).messages.map((m) => m.text),
      ).toContain("Warm reply."),
    );
    expect(fixture.driver.opened).toHaveLength(1);
  });
});
