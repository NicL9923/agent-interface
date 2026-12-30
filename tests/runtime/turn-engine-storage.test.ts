import { afterEach, describe, expect, it, vi } from "vitest";
import { quietLog, type Log } from "../../src/server/logging.js";
import { MAX_MESSAGE_TEXT } from "../../src/shared/api.js";
import { cleanupTurnFixtures, ScriptedDriver, turnFixture } from "../turn-engine-fixture.js";

afterEach(cleanupTurnFixtures);

type Fixture = Awaited<ReturnType<typeof turnFixture>>;

/** Lets the database file grow by only a few more pages, so the next large write fails as on a full disk. */
function fillDisk({ store }: Fixture) {
  const { page_count: pages } = store.db.prepare("PRAGMA page_count").get() as {
    page_count: number;
  };
  store.db.exec(`PRAGMA max_page_count=${pages + 4}`);
}
const freeDisk = ({ store }: Fixture) => store.db.exec("PRAGMA max_page_count=1073741823");

const turnTexts = (driver: ScriptedDriver) =>
  driver.opened.flatMap((session) => session.turns.map((turn) => turn.text));
const statuses = ({ store, bot }: Fixture) =>
  store.queue
    .list(bot.id, { includeSettled: true })
    .toSorted((a, b) => a.position - b.position)
    .map(({ status }) => status);
const activity = async ({ runtime }: Fixture) => (await runtime.listBots())[0]!.activity;
const replies = ({ store, bot }: Fixture) =>
  store.transcripts
    .listPage(bot.id, { limit: 20 })
    .messages.filter(({ role }) => role === "assistant");
const eventually = (check: () => unknown) => vi.waitFor(check);
/** A reply too large for the few pages left. */
const longReply = "A long answer. ".repeat(30_000);

describe("a full database", () => {
  it("releases an assistant whose reply cannot be saved, and saves it once there is room", async () => {
    const fixture = await turnFixture({ dbPath: "disk" });
    await fixture.submit("first");
    const session = await fixture.driver.session();
    fillDisk(fixture);
    session.complete(longReply);

    expect(await activity(fixture)).toBe("failed");
    expect(statuses(fixture)).toEqual(["running"]);

    freeDisk(fixture);
    await eventually(() => expect(statuses(fixture)).toEqual(["completed"]));
    expect(await activity(fixture)).toBe("idle");
    expect(replies(fixture).map(({ text }) => text)).toEqual([longReply]);
  });

  it("keeps a message queued when its prompt cannot be saved, and sends it once there is room", async () => {
    const fixture = await turnFixture({ dbPath: "disk" });
    const large = "é".repeat(MAX_MESSAGE_TEXT);
    await fixture.submit("first");
    const session = await fixture.driver.session();
    await fixture.submit("second", large);
    fillDisk(fixture);
    session.complete("Done.");

    await eventually(() => expect(statuses(fixture)).toEqual(["completed", "queued"]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await activity(fixture)).toBe("idle");
    expect(statuses(fixture)).toEqual(["completed", "queued"]);
    expect(turnTexts(fixture.driver)).toHaveLength(1);

    freeDisk(fixture);
    await eventually(() => expect(turnTexts(fixture.driver)).toHaveLength(2));
    expect(turnTexts(fixture.driver)[1]).toContain(large);
  });
});

describe("a fault while saving", () => {
  it("is logged without ending the reply that was running", async () => {
    const logged: unknown[] = [];
    const log: Log = { ...quietLog, error: (fields: unknown) => logged.push(fields) };
    const fixture = await turnFixture({ log });
    fixture.store.db.exec(`CREATE TRIGGER refuse_progress BEFORE INSERT ON transcript_messages
      WHEN new.message_id LIKE 'harness-progress-%' BEGIN SELECT RAISE(ABORT,'no room'); END`);
    await fixture.submit("first");
    const session = await fixture.driver.session();
    session.text("Looking.");
    session.emit({ type: "tool.started", turnId: session.turnId, callId: "1", name: "search" });
    session.complete("Done.");

    await eventually(() => expect(statuses(fixture)).toEqual(["completed"]));
    expect(logged).toEqual([
      expect.objectContaining({ botId: fixture.bot.id, stage: "turn.event" }),
    ]);
  });

  it("saves a finished reply whose secrets could not be read at first", async () => {
    const fixture = await turnFixture();
    await fixture.submit("first");
    const session = await fixture.driver.session();
    vi.spyOn(fixture.store.secrets, "redactForBot").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    session.complete("Done.");

    await eventually(() => expect(statuses(fixture)).toEqual(["completed"]));
    expect(replies(fixture).map(({ text }) => text)).toEqual(["Done."]);
    expect(await activity(fixture)).toBe("idle");
  });

  it("releases the assistant when a failed reply's fallback cannot be looked up", async () => {
    const fixture = await turnFixture({
      fallback: { harness: "codex", model: "model-2", provider: "" },
    });
    await fixture.submit("first");
    const session = await fixture.driver.session();
    vi.spyOn(fixture.store.managedBots, "listCredentials").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    session.emit({ type: "turn.failed", turnId: session.turnId, message: "Overloaded." });

    await eventually(() => expect(statuses(fixture)).toEqual(["interrupted"]));
    expect(await activity(fixture)).toBe("failed");
  });

  it("releases the assistant when an unexpected session close throws during fallback lookup", async () => {
    const fixture = await turnFixture({
      fallback: { harness: "codex", model: "backup", provider: "", credentialId: "codex-sub" },
    });
    await fixture.submit("go");
    const session = await fixture.driver.session();
    vi.spyOn(fixture.store.managedBots, "listCredentials").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    session.emit({ type: "session.closed", unexpected: true, reason: "exit code 137" });

    await eventually(async () => {
      expect((await fixture.runtime.conversation(fixture.bot.id)).activity.state).toBe(
        "interrupted",
      );
    });
  });

  it("retains completed tool rows and attachments across a failed tool insert and close retry", async () => {
    const fixture = await turnFixture();
    await fixture.submit("plan");
    const session = await fixture.driver.session();
    session.emit({
      type: "tool.started",
      turnId: session.turnId,
      callId: "1",
      name: "file_share",
    });
    fixture.runtime.recordArtifact({
      botId: fixture.bot.id,
      sessionKey: session.id,
      file: { id: "file-101", name: "plan.md", size: 10, mime: "text/markdown" },
    });
    fixture.store.db.exec(
      "CREATE TRIGGER refuse_tool BEFORE INSERT ON transcript_messages WHEN new.message_id LIKE 'harness-tool-%' BEGIN SELECT RAISE(ABORT,'no room'); END",
    );
    session.emit({
      type: "tool.completed",
      turnId: session.turnId,
      callId: "1",
      name: "file_share",
      output: "file-101",
    });
    // A second failure during close still preserves the completed tool row for retry.
    session.complete("Your plan is ready.");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(statuses(fixture)).toEqual(["running"]);

    fixture.store.db.exec("DROP TRIGGER refuse_tool");
    await eventually(() => expect(statuses(fixture)).toEqual(["completed"]));
    const page = fixture.store.transcripts.listPage(fixture.bot.id, { limit: 20 });
    expect(page.messages.flatMap((m) => m.files ?? []).map((f) => f.id)).toEqual(["file-101"]);
  });

  it("still sends the next message when it could not be looked up at first", async () => {
    const fixture = await turnFixture();
    await fixture.submit("first");
    const session = await fixture.driver.session();
    await fixture.submit("second");
    vi.spyOn(fixture.store.managedBots, "getManagedBot").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    session.complete("Done.");

    await eventually(() => expect(turnTexts(fixture.driver)).toHaveLength(2));
    expect(turnTexts(fixture.driver)[1]).toContain("second");
  });

  it("does not leave a claimed message that no turn is running to block the queue", async () => {
    const fixture = await turnFixture();
    fixture.store.queue.enqueue({
      botId: fixture.bot.id,
      requestId: "stuck",
      senderId: "sam",
      senderName: "Sam",
      text: "stuck",
    });
    fixture.store.queue.claimNext(fixture.bot.id, "run-without-a-turn");

    await fixture.submit("next");

    await fixture.driver.session();
    expect(turnTexts(fixture.driver)[0]).toContain("next");
    expect(statuses(fixture)).toEqual(["interrupted", "running"]);
    expect(fixture.store.events.runOutcome(fixture.bot.id, "run-without-a-turn")).toBe(
      "interrupted",
    );
  });
});
