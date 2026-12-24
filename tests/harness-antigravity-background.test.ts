// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  antigravityLiveTasks,
  readAntigravityBackgroundWork,
} from "../src/server/harness/antigravity-background.js";
import {
  createAntigravityDriver,
  type AntigravityDriverOptions,
} from "../src/server/harness/antigravity-driver.js";
import type { HarnessEvent, HarnessSession } from "../src/server/harness/driver.js";

const MOCK = fileURLToPath(
  new URL("./fixtures/harness/antigravity-background-acp.mjs", import.meta.url),
);

let dir: string;
let release: string;
let logPath: string;
const sessions: HarnessSession[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wildbots-agy-background-"));
  release = join(dir, "release");
  logPath = join(dir, "log.ndjson");
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  rmSync(dir, { recursive: true, force: true });
});

const log = () =>
  existsSync(logPath)
    ? readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { pid: number; prompt?: string; cancel?: boolean })
    : [];
const prompts = () => log().flatMap(({ prompt }) => prompt ?? []);
const processes = () => new Set(log().map(({ pid }) => pid)).size;

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function start(options: AntigravityDriverOptions = {}) {
  const session = await createAntigravityDriver({
    command: process.execPath,
    args: [MOCK],
    geminiDir: join(dir, "gemini"),
    env: { MOCK_LOG: logPath, MOCK_RELEASE: release },
    unsettledReplyVerifyGraceMs: 40,
    ...options,
  }).openSession({
    botId: "tars",
    sessionKey: "s-1",
    cwd: dir,
    model: "gemini-4-neon",
    fullPermissions: true,
  });
  sessions.push(session);
  const events: HarnessEvent[] = [];
  session.events((event) => events.push(event));
  const count = (type: HarnessEvent["type"]) => events.filter((e) => e.type === type).length;
  const completion = (turnId: string) =>
    vi.waitFor(
      () => {
        const done = events.find(
          (event) =>
            (event.type === "turn.completed" || event.type === "turn.failed") &&
            event.turnId === turnId,
        );
        if (!done) throw new Error(`${turnId} is still running`);
        return done;
      },
      { timeout: 5_000, interval: 5 },
    );
  /** Long enough for several checks, each of which used to end the turn. */
  const held = () => vi.waitFor(() => expect(count("turn.waiting")).toBeGreaterThan(2));
  return { session, events, count, completion, held };
}

describe("a reply that leaves work running", () => {
  it.each(["command", "subagent", "settled"])(
    "keeps the process and the turn until the %s reports back",
    async (scenario) => {
      const { session, count, completion, held } = await start();
      await session.startTurn({ turnId: "t1", text: scenario });
      await held();
      expect(count("turn.completed")).toBe(0);
      const [{ pid }] = log() as [{ pid: number }];
      expect(isAlive(pid)).toBe(true);

      writeFileSync(release, "");
      expect(await completion("t1")).toEqual({
        type: "turn.completed",
        turnId: "t1",
        text: "WAITING\n\nFINISHED",
        stopReason: "end_turn",
      });
      await session.startTurn({ turnId: "t2", text: "2+3" });
      expect(await completion("t2")).toMatchObject({ type: "turn.completed", text: "5" });
      expect(processes()).toBe(1);
      expect(log().some(({ cancel }) => cancel)).toBe(false);
    },
  );

  it("yields to a new message, and that turn picks up what the command reports", async () => {
    const { session, events, count, completion, held } = await start();
    await session.startTurn({ turnId: "t1", text: "command" });
    session.yieldTurn!("t1");
    expect(count("turn.completed")).toBe(0);
    await held();
    session.yieldTurn!("another-turn");
    expect(count("turn.completed")).toBe(0);
    session.yieldTurn!("t1");
    expect(await completion("t1")).toMatchObject({ text: "WAITING", stopReason: "end_turn" });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool.completed",
        turnId: "t1",
        callId: "call-build",
        output: "Still running in the background.",
      }),
    );

    await session.startTurn({ turnId: "t2", text: "2+3" });
    await vi.waitFor(() => expect(events).toContainEqual({ type: "turn.waiting", turnId: "t2" }));
    writeFileSync(release, "");
    expect(await completion("t2")).toMatchObject({ text: "5\n\nFINISHED" });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool.completed", turnId: "t2", output: "built" }),
    );
    expect(processes()).toBe(1);
  });

  it("completes beside a daemon and leaves it running", async () => {
    const { session, count, completion } = await start();
    await session.startTurn({ turnId: "t1", text: "daemon" });
    expect(await completion("t1")).toMatchObject({ text: "STARTED", stopReason: "end_turn" });
    expect(count("turn.waiting")).toBe(0);
    await session.startTurn({ turnId: "t2", text: "2+3" });
    expect(await completion("t2")).toMatchObject({ text: "5" });
    expect(processes()).toBe(1);
  });

  it("stops waiting for work that stays quiet too long, without killing it or waiting again", async () => {
    const { session, events, completion } = await start({ backgroundHoldMs: 150 });
    await session.startTurn({ turnId: "t1", text: "command" });
    expect(await completion("t1")).toMatchObject({ text: "WAITING", stopReason: "end_turn" });
    await session.startTurn({ turnId: "t2", text: "2+3" });
    expect(await completion("t2")).toMatchObject({ text: "5" });
    expect(events).not.toContainEqual({ type: "turn.waiting", turnId: "t2" });
    expect(prompts()).toEqual(["command", "2+3"]);
    expect(processes()).toBe(1);
  });

  it("stops the work when a person stops the reply", async () => {
    const { session, completion, held } = await start({ cancelSettleGraceMs: 50 });
    await session.startTurn({ turnId: "t1", text: "command" });
    await held();
    const [{ pid }] = log() as [{ pid: number }];
    await session.interrupt("t1");
    expect(await completion("t1")).toMatchObject({ text: "WAITING", stopReason: "interrupted" });
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 });
  });

  it("asks for a fresh session when the saved conversation can no longer be sent", async () => {
    const { session, completion } = await start();
    await session.startTurn({ turnId: "t1", text: "broken" });
    expect(await completion("t1")).toMatchObject({ type: "turn.failed", resumeFailed: true });
  });
});

describe("antigravityLiveTasks", () => {
  const at = "2026-12-24T02:54:43Z";
  const since = Date.parse(at);
  const planner = (...calls: object[]) => ({ type: "PLANNER_RESPONSE", tool_calls: calls });
  const run = (args: object = {}) => ({ name: "run_command", args });
  const started = (task: string, created_at = at) => ({
    type: "GENERIC",
    status: "RUNNING",
    created_at,
    content: `Created At: now\nTool is running as a background task with task id: ${task}\nTask Description: x`,
  });
  const ended = (task: string, sender = task, how = "finished") => ({
    type: "SYSTEM_MESSAGE",
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${at} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=Task id "${task}" ${how} with result:\nok`,
  });
  const work = (...steps: object[]) =>
    antigravityLiveTasks(steps.map((step) => JSON.stringify(step)).join("\n"), since);

  it.each([
    ["a running command", [planner(run()), started("a")], "awaited"],
    ["a finished command", [planner(run()), started("a"), ended("a")], "none"],
    ["a canceled command", [planner(run()), started("a"), ended("a", "a", "was canceled")], "none"],
    [
      "a finish quoted by another sender",
      [planner(run()), started("a"), ended("a", "b")],
      "awaited",
    ],
    [
      "a killed command",
      [
        planner(run()),
        started("a"),
        planner({ name: "manage_task", args: {} }),
        { type: "GENERIC", status: "DONE", content: 'Task "a" cancelled.' },
      ],
      "none",
    ],
    ["a daemon", [planner(run({ IsDaemon: "true" })), started("a")], "daemon"],
    [
      "a daemon beside a command",
      [planner(run({ IsDaemon: "true" }), run()), started("a"), started("b")],
      "awaited",
    ],
    [
      "a command of an earlier process",
      [planner(run()), started("a", "2026-12-24T02:54:42Z")],
      "none",
    ],
  ])("reports %s", (_name, steps, expected) => {
    expect(work(...steps)).toBe(expected);
  });

  it("skips lines it cannot parse", () => {
    const lines = [planner(run()), started("a")].map((step) => JSON.stringify(step));
    expect(antigravityLiveTasks(['ENT","x":1}', ...lines, '{"type":'].join("\n"), since)).toBe(
      "awaited",
    );
  });
});

describe("readAntigravityBackgroundWork", () => {
  const start = Date.parse("2026-12-24T03:00:00Z");
  const time = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  const put = (id: string, path: string, value: unknown) => {
    const file = join(dir, "antigravity-acp", "brain", id, ".system_generated", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  };
  const read = () =>
    readAntigravityBackgroundWork({ profileDir: dir, sessionId: "root", agentStartedAt: start });
  const child = (id: string, instructedAt: number, parent = "root", state = "ALIVE") => {
    put(parent, `subagents/${id}.json`, { conversationId: id, state: `SUBAGENT_STATE_${state}` });
    put(id, "messages/launch.json", { sender: parent, timestamp: time(instructedAt) });
  };
  const report = (from: string, at: number, to = "root") =>
    put(to, `messages/report-${from}-${at}.json`, { sender: from, timestamp: time(at) });

  it("finds nothing without records", async () => {
    expect(await read()).toBe("none");
  });

  it("waits for a child until it reports, and again after a new instruction", async () => {
    child("c1", 1);
    expect(await read()).toBe("awaited");
    report("c1", 5);
    expect(await read()).toBe("none");
    put("c1", "messages/again.json", { sender: "root", timestamp: time(9) });
    expect(await read()).toBe("awaited");
    put("root", "messages/idle.json", {
      sender: "system",
      timestamp: time(12),
      sourceMetadata: { conversationId: "c1" },
      content: "Command Runner has gone idle",
    });
    expect(await read()).toBe("none");
  });

  it("waits for a child whose own child is at work", async () => {
    child("c1", 1);
    report("c1", 5);
    child("c2", 3, "c1");
    expect(await read()).toBe("awaited");
    report("c2", 6, "c1");
    expect(await read()).toBe("none");
  });

  it("ignores children that were killed, stopped, or run by an earlier process", async () => {
    child("killed", 1, "root", "KILLED");
    child("earlier", -60);
    child("stopped", 1);
    put("root", "messages/stop.json", {
      sender: "system",
      timestamp: time(4),
      content: "[Notice] Subagents were stopped due to user force cancellation.",
    });
    expect(await read()).toBe("none");
  });

  it("trusts the roster for swarm workers, who report to a board", async () => {
    child("w1", 1);
    const roster = (wake_mode: string) =>
      put("root", "swarm/members.json", {
        members: { w1: { conversation_id: "w1", wake_mode, phase: "RUNNING" } },
      });
    roster("working");
    expect(await read()).toBe("awaited");
    roster("mentions");
    expect(await read()).toBe("none");
  });

  it("waits for an unread message that will wake the agent", async () => {
    const wake = { sender: "root/task-2", priority: "MESSAGE_PRIORITY_HIGH", timestamp: time(3) };
    put("root", "messages/wake.json", wake);
    expect(await read()).toBe("awaited");
    put("root", "messages/read.json", { wake: true });
    expect(await read()).toBe("none");
  });

  it("throws on records it cannot read, so unknown work is never taken for none", async () => {
    child("c1", 1);
    put("root", "subagents/c1.json", "{");
    await expect(read()).rejects.toThrow("JSON");
  });
});
