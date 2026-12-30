import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isAuthenticationFailure,
  type HarnessSessionSpec,
} from "../../src/server/harness/driver.js";
import { runTurn } from "../../src/server/harness/launch-policy.js";
import type { TurnFailure } from "../../src/server/harness/turn-failure.js";
import { quietLog, type Log } from "../../src/server/logging.js";
import {
  cleanupTurnFixtures,
  ScriptedDriver,
  ScriptedSession,
  turnFixture,
} from "../turn-engine-fixture.js";

afterEach(async () => {
  vi.useRealTimers();
  await cleanupTurnFixtures();
});

const TOKEN = "sk-live-0123456789abcdef";
const REASON = `401 Unauthorized: refresh token revoked (Bearer ${TOKEN})`;

async function logged(options: Parameters<typeof turnFixture>[0] = {}) {
  const failures: Record<string, unknown>[] = [];
  const log: Log = {
    ...quietLog,
    warn: (fields: unknown, message?: string) => {
      if (message === "Turn failed") failures.push(fields as Record<string, unknown>);
    },
  };
  const rejected: TurnFailure[] = [];
  const fixture = await turnFixture({
    log,
    onAuthFailure: (failure) => rejected.push(failure),
    ...options,
  });
  return { ...fixture, failures, rejected };
}
type Logged = Awaited<ReturnType<typeof logged>>;

const eventually = (check: () => unknown) => vi.waitFor(check);
const activity = async ({ runtime, bot }: Logged) => (await runtime.conversation(bot.id)).activity;
const about = (stage: string) => ({ driver: "codex", model: "model-1", stage });

describe("a failed chat reply", () => {
  it("is logged once with its real reason, redacted, under an ID the client can show", async () => {
    const fixture = await logged();
    await fixture.submit("first");
    const session = await fixture.driver.session();

    session.fail(REASON);

    await eventually(async () => expect((await activity(fixture)).state).toBe("failed"));
    const { runId, reference } = await activity(fixture);
    expect(reference).toBe(runId!.slice(-8));
    expect(fixture.failures).toEqual([
      {
        ...about("provider"),
        botId: fixture.bot.id,
        credentialId: "codex-sub",
        runId,
        reference,
        reason: "401 Unauthorized: refresh token revoked (Bearer [REDACTED])",
      },
    ]);
    const shown = JSON.stringify([
      await activity(fixture),
      await fixture.runtime.conversation(fixture.bot.id),
    ]);
    expect(shown).not.toContain("refresh token");
  });

  it("reports a sign-in rejection with the account it used", async () => {
    const fixture = await logged();
    await fixture.submit("first");
    (await fixture.driver.session()).fail(REASON);

    await eventually(() => expect(fixture.rejected).toHaveLength(1));
    expect(fixture.rejected[0]).toMatchObject({
      botId: fixture.bot.id,
      credentialId: "codex-sub",
      reason: expect.not.stringContaining(TOKEN),
    });
  });

  it("caps a long reason and hides the assistant's saved secrets", async () => {
    const fixture = await logged();
    fixture.store.secrets.setSecret(
      { kind: "bot", id: fixture.bot.id },
      "GATE_CODE",
      "horse-battery-staple",
      "sam",
    );
    await fixture.submit("first");
    (await fixture.driver.session()).fail(`horse-battery-staple ${"x".repeat(2000)}`);

    await eventually(() => expect(fixture.failures).toHaveLength(1));
    const reason = fixture.failures[0]!.reason as string;
    expect(reason).toHaveLength(300);
    expect(reason).toMatch(/^\[REDACTED\] x/);
  });

  it("is logged when the harness cannot start", async () => {
    const driver = new ScriptedDriver();
    driver.openSession = async () => {
      throw new Error("spawn codex ENOENT");
    };
    const fixture = await logged({ drivers: { codex: driver } });
    await fixture.submit("first");

    await eventually(() =>
      expect(fixture.failures).toEqual([
        expect.objectContaining({ ...about("start"), reason: "spawn codex ENOENT" }),
      ]),
    );
    expect(fixture.rejected).toEqual([]);
  });

  it("is logged when the harness session dies", async () => {
    const fixture = await logged();
    await fixture.submit("first");
    const session = await fixture.driver.session();
    session.text("Working.");

    session.emit({ type: "session.closed", reason: "exit code 137", unexpected: true });

    await eventually(() =>
      expect(fixture.failures).toEqual([
        expect.objectContaining({ ...about("session_closed"), reason: "exit code 137" }),
      ]),
    );
  });

  it("reports a CLI that exits over its sign-in", async () => {
    const fixture = await logged();
    await fixture.submit("first");
    const session = await fixture.driver.session();
    session.text("Working.");

    session.emit({ type: "session.closed", reason: "Please run /login", unexpected: true });

    await eventually(() =>
      expect(fixture.rejected).toEqual([expect.objectContaining({ credentialId: "codex-sub" })]),
    );
  });

  it("is logged when it goes silent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const fixture = await logged();
    await fixture.submit("first");
    await fixture.driver.session();

    await vi.advanceTimersByTimeAsync(13 * 60_000);

    expect(fixture.failures).toEqual([expect.objectContaining(about("timeout"))]);
    expect((await activity(fixture)).reference).toBeDefined();
  });

  it("says nothing when a person stops it", async () => {
    const fixture = await logged();
    await fixture.submit("first");
    await fixture.driver.session();

    await fixture.runtime.stop(fixture.bot.id);

    expect(fixture.failures).toEqual([]);
  });
});

describe("a failed unattended turn", () => {
  it("is logged for a group, and the room notice carries the same ID", async () => {
    const fixture = await logged();
    const room = await fixture.room();
    await room.send("What should we plant?");
    (await fixture.driver.session()).fail(REASON);

    await eventually(() => expect(fixture.failures).toHaveLength(1));
    expect(fixture.failures[0]).toMatchObject({ ...about("provider"), botId: fixture.bot.id });
    const reference = fixture.failures[0]!.reference as string;
    await eventually(() =>
      expect(room.texts().at(-1)).toBe(`Alpha could not reply. Reference ${reference}.`),
    );
    expect(fixture.rejected).toHaveLength(1);
  });

  it("is logged for a group turn that goes silent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const fixture = await logged();
    const room = await fixture.room();
    await room.send("What should we plant?");
    await fixture.driver.session();

    await vi.advanceTimersByTimeAsync(13 * 60_000);

    expect(fixture.failures).toEqual([expect.objectContaining(about("timeout"))]);
    expect(room.texts().at(-1)).toBe(
      `Alpha took too long to reply. Reference ${fixture.failures[0]!.reference as string}.`,
    );
  });

  it("says nothing when a person stops a group discussion", async () => {
    const fixture = await logged();
    const room = await fixture.room();
    await room.send("What should we plant?");
    await fixture.driver.session();

    await fixture.runtime.groupRequest({
      operation: "stop",
      roomId: room.roomId,
      requestId: "stop",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(fixture.failures).toEqual([]);
  });

  it("is logged once for a routine run", async () => {
    const fixture = await logged();
    const routine = await fixture.routine();
    await routine.run("run-1");
    (await fixture.driver.session()).fail(REASON);

    await eventually(() => expect(routine.latest()?.status).toBe("failed"));
    expect(fixture.failures).toEqual([expect.objectContaining(about("provider"))]);
  });
});

describe("recognizing a sign-in failure", () => {
  it.each([
    "401 Unauthorized",
    "HTTP status 401",
    "invalid x-api-key",
    "Invalid API key. Please run /login",
    "authentication_error: OAuth token has expired",
    "refresh token revoked",
    "You are not logged in. Run `codex login`.",
    "invalid_grant",
  ])("sees one in %s", (message) => {
    expect(isAuthenticationFailure(message)).toBe(true);
  });

  it.each([
    "spawn codex ENOENT",
    "429 Too Many Requests",
    "The tool returned 4013 rows",
    "Could not read /home/family/login.html",
    "The harness reported a turn failure.",
    undefined,
  ])("sees none in %s", (message) => {
    expect(isAuthenticationFailure(message)).toBe(false);
  });
});

describe("a driver that holds startTurn open", () => {
  const hung = () => {
    const session = new ScriptedSession("held", { sessionKey: "held" } as HarnessSessionSpec);
    session.startTurn = async (input) => {
      session.turns.push(input);
      return new Promise<void>(() => {});
    };
    return session;
  };
  const run = (session: ScriptedSession, signal: AbortSignal) =>
    runTurn(
      session,
      { turnId: "t1", text: "Hello", signal },
      { botId: "bot", registry: new Map(), onUsage: () => {} },
    );

  it("settles an aborted turn even when the interrupt is ignored", async () => {
    const session = hung();
    const controller = new AbortController();
    const turn = run(session, controller.signal);
    controller.abort(new Error("took too long"));
    await expect(turn).rejects.toThrow("took too long");
    expect(session.interrupts).toEqual(["t1"]);
  });

  it("returns a finished reply without waiting for startTurn", async () => {
    const session = hung();
    const turn = run(session, new AbortController().signal);
    session.complete("All done.");
    await expect(turn).resolves.toMatchObject({ text: "All done." });
  });

  it("still fails at once when startTurn rejects without a terminal event", async () => {
    const session = hung();
    session.startTurn = () => Promise.reject(new Error("pipe closed"));
    await expect(run(session, new AbortController().signal)).rejects.toThrow("pipe closed");
  });
});
