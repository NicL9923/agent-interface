import { afterEach, describe, expect, it, vi } from "vitest";
import { runTurn } from "../../src/server/harness/launch-policy.js";
import type { HarnessSessionSpec } from "../../src/server/harness/driver.js";
import { cleanupTurnFixtures, ScriptedSession, turnFixture } from "../turn-engine-fixture.js";

afterEach(async () => {
  vi.useRealTimers();
  await cleanupTurnFixtures();
});

const replies = async (fixture: Awaited<ReturnType<typeof turnFixture>>) =>
  (await fixture.runtime.conversation(fixture.bot.id)).messages
    .filter(({ role }) => role === "assistant")
    .map(({ text }) => text);

describe("a chat reply that waits for background work", () => {
  it("stays open with nobody writing, and saves what the work adds", async () => {
    const fixture = await turnFixture();
    await fixture.submit("build it");
    const session = await fixture.driver.session();
    session.text("Building.");
    session.wait();
    expect(await replies(fixture)).toEqual([]);
    expect(fixture.runtime.turn(fixture.bot.id)?.message.text).toBe("Building.");
    session.text("\n\nBuilt.");
    session.complete();
    expect(await replies(fixture)).toEqual(["Building.\n\nBuilt."]);
  });

  it("ends for a message sent while it waits", async () => {
    const fixture = await turnFixture();
    await fixture.submit("build it");
    const session = await fixture.driver.session();
    session.text("Building.");
    session.wait();
    await fixture.submit("how long?");
    await fixture.driver.session(0, 2);
    expect(session.turns.map(({ text }) => text)).toEqual(["Sam: build it", "Sam: how long?"]);
    expect(await replies(fixture)).toEqual(["Building."]);
    session.complete("A minute.");
    expect(await replies(fixture)).toEqual(["Building.", "A minute."]);
  });

  it("ends as soon as it waits when a message is already queued", async () => {
    const fixture = await turnFixture();
    await fixture.submit("build it");
    const session = await fixture.driver.session();
    await fixture.submit("how long?");
    session.text("Building.");
    expect(session.turns).toHaveLength(1);
    session.wait();
    await fixture.driver.session(0, 2);
    expect(session.interrupts).toEqual([]);
  });

  it("does not end for another assistant, so its report stays with the person who asked", async () => {
    const fixture = await turnFixture();
    const other = await fixture.saveBot("Beta");
    await fixture.submit("build it");
    const session = await fixture.driver.session();
    session.text("Building.");
    session.wait();
    fixture.store.queue.enqueue({
      botId: fixture.bot.id,
      requestId: "handoff:d1:test",
      senderId: `bot:${other.id}`,
      senderName: "Beta",
      text: "Status?",
      files: [],
    });
    session.wait();
    expect(fixture.runtime.turn(fixture.bot.id)?.message.text).toBe("Building.");
    session.text("\n\nBuilt.");
    session.complete();
    // A message from another assistant runs with less access, in a session of its own.
    await fixture.driver.session(1);
    expect(await replies(fixture)).toEqual(["Building.\n\nBuilt."]);
  });

  it("outlasts the limit on a running tool, but not on a driver that went silent", async () => {
    const fixture = await turnFixture();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await fixture.submit("build it");
    const session = await fixture.driver.session();
    session.emit({ type: "tool.started", turnId: session.turnId, callId: "1", name: "make" });
    session.text("Building.");
    for (let report = 0; report < 20; report += 1) {
      session.wait();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    }
    expect(session.interrupts).toEqual([]);
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    expect(session.interrupts).toHaveLength(1);
  });
});

describe("a reply nobody is watching", () => {
  const run = (yieldToBackground: boolean) => {
    const session = new ScriptedSession("s1", { sessionKey: "s1" } as HarnessSessionSpec);
    const done = runTurn(
      session,
      { turnId: "t1", text: "Go", signal: new AbortController().signal },
      { botId: "bot", registry: new Map(), onUsage: () => {}, yieldToBackground },
    );
    session.text("Looking.");
    session.emit({ type: "tool.started", turnId: "t1", callId: "1", name: "make" });
    session.emit({ type: "tool.completed", turnId: "t1", callId: "1", name: "make" });
    session.text("Building.");
    session.wait();
    return { session, done };
  };

  it("includes what background work adds", async () => {
    const { session, done } = run(false);
    session.text("\n\nBuilt.");
    session.complete();
    expect((await done).text).toBe("Looking.\n\nBuilding.\n\nBuilt.");
  });

  it("is taken as it stands in a group, where others wait for their turn", async () => {
    expect((await run(true).done).text).toBe("Looking.\n\nBuilding.");
  });

  it("does not hold a group's discussion", async () => {
    const fixture = await turnFixture();
    const ranch = await fixture.room();
    await ranch.send("Build the fence");
    const session = await fixture.driver.session();
    session.text("Started.");
    session.wait();
    await vi.waitFor(() => expect(ranch.texts()).toContain("Started."));
  });
});

describe("a conversation the provider refuses from now on", () => {
  it("is not resumed by the next turn, even when this one had already replied", async () => {
    const fixture = await turnFixture();
    await fixture.submit("first");
    (await fixture.driver.session()).complete("One.");
    expect(fixture.store.sessions.getSession(fixture.bot.id)).toBeDefined();
    await fixture.submit("second");
    const session = await fixture.driver.session(0, 2);
    session.text("Partial");
    session.fail("The saved conversation can no longer be sent.", { resumeFailed: true });
    expect(fixture.store.sessions.getSession(fixture.bot.id)).toBeUndefined();
    // The live session holds the same conversation, so it goes too.
    await fixture.submit("third");
    expect((await fixture.driver.session(1)).spec.resumeSessionId).toBeUndefined();
  });
});
