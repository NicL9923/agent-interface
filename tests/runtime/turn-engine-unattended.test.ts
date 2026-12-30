import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScriptedSession } from "../turn-engine-fixture.js";
import { cleanupTurnFixtures, turnFixture } from "../turn-engine-fixture.js";

afterEach(cleanupTurnFixtures);

const ask = (session: ScriptedSession) =>
  session.emit({
    type: "question.asked",
    turnId: session.turnId,
    requestId: "q1",
    prompt: "Delete?",
    questions: [
      { id: "delete", question: "Delete the old logs?", options: ["yes", "no"] },
      { id: "folder", question: "Which folder?" },
    ],
  });

async function expectNobodyHere(session: ScriptedSession) {
  await vi.waitFor(() => expect(session.answers).toHaveLength(1));
  const { requestId, answers } = session.answers[0]!;
  expect(requestId).toBe("q1");
  expect(Object.keys(answers)).toEqual(["delete", "folder"]);
  for (const answer of Object.values(answers)) {
    expect(answer).toMatch(/no person is present/i);
    expect(answer).toMatch(/cannot be undone/i);
    expect(answer).toMatch(/what you need/i);
  }
}

describe("turns nobody is watching", () => {
  it("answers a question in a group turn at once, and the reply reaches the room", async () => {
    const { driver, room } = await turnFixture();
    const ranch = await room();
    await ranch.send("Tidy the barn");
    const session = await driver.session();
    ask(session);
    await expectNobodyHere(session);
    session.complete("I need someone to pick the folder.");
    await vi.waitFor(() => expect(ranch.texts()).toContain("I need someone to pick the folder."));
  });

  it("answers a question in a routine run at once", async () => {
    const { driver, routine } = await turnFixture();
    const brief = await routine();
    await brief.run("run-1");
    const session = await driver.session();
    ask(session);
    await expectNobodyHere(session);
    session.complete("Brief ready.");
    await vi.waitFor(() => expect(brief.latest()?.status).toBe("completed"));
  });

  it("fails a group turn whose question cannot be answered instead of waiting", async () => {
    const { driver, room } = await turnFixture();
    const ranch = await room();
    await ranch.send("Tidy the barn");
    const session = await driver.session();
    session.answerQuestion = () => Promise.reject(new Error("pipe closed"));
    ask(session);
    await vi.waitFor(() => expect(ranch.texts().at(-1)).toMatch(/could not reply/));
  });
});
