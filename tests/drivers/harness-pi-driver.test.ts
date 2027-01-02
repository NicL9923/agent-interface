import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as deadlineTimer, clearTimeout as cancelDeadline } from "node:timers";
import { setTimeout as realDelay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CLI_PROBE_MAX_BYTES } from "../../src/server/harness/cli-probe.js";
import { OPENROUTER_BACKUP_MODELS } from "../../src/server/harness/openrouter-models.js";
import type {
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
} from "../../src/server/harness/driver.js";
import {
  createPiDriver,
  PI_BRIDGE_EXTENSION_SOURCE,
  PI_MCP_CONFIG_ENV,
  piThinkingLevel,
  type PiDriverOptions,
} from "../../src/server/harness/pi-driver.js";
import { createWildbotsMcpServer } from "../../src/server/mcp/wildbots-mcp.js";
import { SecretRepository } from "../../src/server/store-secrets.js";
import { Store } from "../../src/server/store.js";

const MOCK = fileURLToPath(new URL("../fixtures/harness/pi-mock-rpc.mjs", import.meta.url));

let dir: string;
let logPath: string;
const open: HarnessSession[] = [];
const gateCleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "pi-driver-test-"));
  logPath = path.join(dir, "mock.log");
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(open.splice(0).map((session) => session.close()));
  await Promise.all(gateCleanups.splice(0).map((close) => close()));
  await rm(dir, { recursive: true, force: true });
});

/** Loopback HTTP gate so pi-mock-rpc.mjs pauses cleanly without hardcoded sleeps. */
async function createMockGate() {
  const waiting = new Map<string, ServerResponse[]>();
  const reachedWaiters = new Map<string, Array<() => void>>();
  const released = new Set<string>();
  const server = createServer((req, res) => {
    const phase = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("phase") ?? "";
    if (released.has(phase)) {
      res.writeHead(200).end("go");
      return;
    }
    const list = waiting.get(phase) ?? [];
    list.push(res);
    waiting.set(phase, list);
    for (const wake of reachedWaiters.get(phase)?.splice(0) ?? []) wake();
    req.on("close", () => {
      const current = waiting.get(phase);
      if (!current) return;
      const idx = current.indexOf(res);
      if (idx >= 0) current.splice(idx, 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = async () => {
    for (const list of waiting.values()) for (const res of list) res.destroy();
    waiting.clear();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  gateCleanups.push(close);
  return {
    env: { PI_MOCK_GATE_URL: `http://127.0.0.1:${port}/gate` },
    reached(phase: string, timeoutMs = 5_000) {
      if ((waiting.get(phase)?.length ?? 0) > 0) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const list = reachedWaiters.get(phase) ?? [];
        const wake = () => {
          cancelDeadline(timer);
          resolve();
        };
        const timer = deadlineTimer(() => {
          list.splice(list.indexOf(wake), 1);
          reject(new Error("Timed out waiting for mock gate phase " + phase));
        }, timeoutMs);
        list.push(wake);
        reachedWaiters.set(phase, list);
      });
    },
    release(phase: string) {
      released.add(phase);
      for (const res of waiting.get(phase)?.splice(0) ?? []) {
        if (!res.destroyed) res.writeHead(200).end("go");
      }
    },
  };
}

function driver(env: Record<string, string> = {}, extra: PiDriverOptions = {}) {
  return createPiDriver({
    command: process.execPath,
    args: [MOCK],
    env: { PI_MOCK_LOG: logPath, PI_MOCK_SESSION_DIR: dir, ...env },
    tempDir: dir,
    probeTimeoutMs: 2_000,
    terminationGraceMs: 500,
    settleProbeMs: 50,
    ...extra,
  });
}

function spec(overrides: Partial<HarnessSessionSpec> = {}): HarnessSessionSpec {
  return {
    botId: "bot-1",
    sessionKey: "session-1",
    cwd: dir,
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    fullPermissions: true,
    ...overrides,
  };
}

type LogEntry = {
  kind: string;
  pid?: number;
  argv?: string[];
  approval?: string | null;
  extensionExists?: boolean | null;
  appendSystemPrompt?: string | null;
  mcpConfig?: { servers: unknown[] } | null;
  command?: Record<string, unknown>;
};

async function readLog(): Promise<LogEntry[]> {
  const text = await readFile(logPath, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogEntry);
}

async function commands(type: string) {
  return (await readLog())
    .filter((entry) => entry.command?.["type"] === type)
    .map((e) => e.command!);
}

async function bridgeDirs() {
  return (await readdir(dir)).filter((name) => name.startsWith("wildbots-pi-"));
}

/** Opens a session and records every event, with a waiter for a specific one. */
async function openRecorded(d: ReturnType<typeof driver>, s = spec()) {
  const session = await d.openSession(s);
  open.push(session);
  const events: HarnessEvent[] = [];
  const waiters: Array<() => void> = [];
  session.events((event) => {
    events.push(event);
    for (const wake of waiters.splice(0)) wake();
  });
  async function waitFor<T extends HarnessEvent["type"]>(
    type: T,
    match: (event: Extract<HarnessEvent, { type: T }>) => boolean = () => true,
    advanceClock = true,
  ): Promise<Extract<HarnessEvent, { type: T }>> {
    const deadline = performance.now() + 5_000;
    for (;;) {
      const found = events.find(
        (event): event is Extract<HarnessEvent, { type: T }> =>
          event.type === type && match(event as Extract<HarnessEvent, { type: T }>),
      );
      if (found) return found;
      if (performance.now() > deadline)
        throw new Error(`Timed out waiting for ${type}: ${JSON.stringify(events)}`);
      if (vi.isFakeTimers()) {
        if (advanceClock) await vi.advanceTimersByTimeAsync(25);
        await realDelay(5);
      } else {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 100);
        });
      }
    }
  }
  return { session, events, waitFor };
}

describe("probe", () => {
  it("reports the version printed by --version", async () => {
    const pi = (PI_MOCK_VERSION: string) => driver({ PI_MOCK_VERSION });
    await expect(pi("0.84.3").probe()).resolves.toEqual({ available: true, version: "0.84.3" });
    const old = pi("0.84.2");
    await expect(old.openSession(spec({ reasoning: "high" }))).rejects.toThrow("0.84.3");
    expect(await commands("set_thinking_level")).toEqual([]);
    await expect(old.probe()).resolves.toMatchObject({
      available: false,
      reason: expect.stringContaining("0.84.3"),
    });
  });

  it("reports a missing binary, a hang and a failing exit with distinct reasons", async () => {
    const missing = await createPiDriver({ command: path.join(dir, "no-such-pi") }).probe();
    expect(missing).toMatchObject({
      available: false,
      reason: expect.stringContaining("was not found"),
    });

    const hang = await driver({ PI_MOCK_VERSION_MODE: "hang" }, { probeTimeoutMs: 300 }).probe();
    expect(hang).toMatchObject({ available: false, reason: expect.stringContaining("timed out") });

    const failed = await driver({ PI_MOCK_VERSION_MODE: "fail" }).probe();
    expect(failed).toMatchObject({ available: false, reason: expect.stringContaining("code 2") });
  });
});

describe("listModels", () => {
  it("groups Pi's configured models by provider", async () => {
    const providers = await driver().listModels();
    expect(providers.map((p) => [p.id, p.name, p.authenticated])).toEqual([
      ["openrouter", "OpenRouter", true],
      ["google", "Google Gemini", true],
      ["anthropic", "Anthropic", true],
      ["ollama", "Ollama", true],
    ]);
    expect(providers[0]!.models).toEqual([
      { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5", available: true },
      { id: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro", available: true },
    ]);
    // A model without a name falls back to its id.
    expect(providers[3]!.models).toEqual([
      { id: "llama3.1", name: "llama3.1", available: true, reasoning: { levels: [] } },
    ]);
    const start = (await readLog()).find((entry) => entry.kind === "start");
    expect(start?.argv).toEqual(
      expect.arrayContaining(["--no-session", "--no-extensions", "--offline"]),
    );
  });

  it("offers only reasoning levels supported by each configured Pi model", async () => {
    const providers = await driver().listModels();
    const levels = Object.fromEntries(
      providers.flatMap((p) => p.models.map((m) => [m.id, m.reasoning?.levels])),
    );
    const basic = ["none", "minimal", "low", "medium", "high"];
    expect(levels["claude-sonnet-4-5"]).toEqual(basic);
    expect(levels.extended).toEqual([...basic, "xhigh", "max"]);
    expect(levels.limited).toEqual([...basic, "xhigh"]);
    expect(levels["gemini-2.5-flash"]).toEqual(["low", "high"]);
    expect(levels["llama3.1"]).toEqual([]);
  });

  it("falls back to an unauthenticated catalog with the reason when Pi rejects the request", async () => {
    const providers = await driver({ PI_MOCK_MODELS: "fail" }).listModels();
    const ids = providers.map((p) => p.id);
    expect(ids).toEqual(["openrouter", "google", "anthropic", "openai", "ollama"]);
    expect(providers[0]!.models).toEqual(
      OPENROUTER_BACKUP_MODELS.map((model) => ({ ...model, available: false })),
    );
    for (const provider of providers) {
      expect(provider.authenticated).toBe(false);
      expect(provider.warning).toContain("models unavailable");
      if (provider.id !== "openrouter") expect(provider.models).toEqual([]);
    }
  });

  it("falls back when the Pi binary is missing", async () => {
    const providers = await createPiDriver({ command: path.join(dir, "no-such-pi") }).listModels();
    expect(providers[0]).toMatchObject({ id: "openrouter", authenticated: false });
    expect(providers[0]!.warning).toContain("not found");
  });
});

describe("piThinkingLevel", () => {
  it.each([
    ["none", "off"],
    ["high", "high"],
    ["max", "max"],
    ["ultra", "max"],
    ["turbo", undefined],
    [undefined, undefined],
  ])("maps %s to %s", (input, expected) => {
    expect(piThinkingLevel(input)).toBe(expected);
  });
});

describe("openSession", () => {
  it("launches pi --mode rpc with model flags, a file-backed system prompt and replays session.ready", async () => {
    const prompt = "You are Clem.\nRemember the ranch.";
    const { session, waitFor } = await openRecorded(
      driver(),
      spec({
        provider: "openrouter",
        model: "google/gemini-2.5-pro",
        reasoning: "max",
        systemPrompt: prompt,
      }),
    );
    // session.ready fired during openSession, before the listener existed.
    const ready = await waitFor("session.ready");
    expect(ready.providerSessionId).toMatch(/session-\d+\.jsonl$/);
    expect(session.providerSessionId).toBe(ready.providerSessionId);

    const start = (await readLog()).find((entry) => entry.kind === "start")!;
    expect(start.argv).toEqual(
      expect.arrayContaining([
        "--mode",
        "rpc",
        "--provider",
        "openrouter",
        "--model",
        "google/gemini-2.5-pro",
      ]),
    );
    expect(await commands("set_thinking_level")).toEqual([
      expect.objectContaining({ level: "high" }),
    ]);
    expect(start.appendSystemPrompt).toBe(prompt);
    expect(start.argv!.join(" ")).not.toContain("Remember the ranch");
    // No MCP and full permissions: no bridge extension.
    expect(start.argv).not.toContain("--extension");
  });

  it.each([
    ["anthropic", "extended", "max", "max"],
    ["anthropic", "limited", "max", "xhigh"],
    ["google", "gemini-2.5-flash", "medium", "high"],
    ["google", "gemini-2.5-flash", "none", "low"],
    ["ollama", "llama3.1", "max", undefined],
  ])(
    "applies %s/%s's available thinking level for %s",
    async (provider, model, reasoning, level) => {
      await openRecorded(driver(), spec({ provider, model, reasoning }));
      expect(await commands("set_thinking_level")).toEqual(
        level ? [expect.objectContaining({ level })] : [],
      );
    },
  );

  it("resumes a session file and re-applies the requested model over the saved one", async () => {
    const first = await openRecorded(driver(), spec());
    const sessionFile = (await first.waitFor("session.ready")).providerSessionId;
    await first.session.close();

    const second = await openRecorded(
      driver(),
      spec({
        resumeSessionId: sessionFile,
        provider: "google",
        model: "gemini-2.5-flash",
        reasoning: "medium",
      }),
    );
    expect((await second.waitFor("session.ready")).providerSessionId).toBe(sessionFile);
    const starts = (await readLog()).filter((entry) => entry.kind === "start");
    expect(starts[1]!.argv).toEqual(expect.arrayContaining(["--session", sessionFile]));
    expect(await commands("set_model")).toEqual([
      expect.objectContaining({ provider: "google", modelId: "gemini-2.5-flash" }),
    ]);
    expect(await commands("set_thinking_level")).toEqual([
      expect.objectContaining({ level: "high" }),
    ]);
  });

  it("does not send set_model when the running model already matches", async () => {
    await openRecorded(driver(), spec());
    expect(await commands("set_model")).toEqual([]);
  });

  it("refuses to run as a different OS user", async () => {
    await expect(driver().openSession(spec({ osUser: "someone-else-entirely" }))).rejects.toThrow(
      "cannot run as OS user someone-else-entirely",
    );
    expect(await bridgeDirs()).toEqual([]);
  });
});

describe("turns", () => {
  it("streams UTF-8 text and thinking split across chunk boundaries and reports usage", async () => {
    const { session, events, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "t1", text: "hello" });
    const done = await waitFor("turn.completed");
    expect(done).toEqual({
      type: "turn.completed",
      turnId: "t1",
      text: "Héllo 🤠 wörld !",
      stopReason: "end_turn",
    });
    const text = events.flatMap((e) => (e.type === "text.delta" ? [e.delta] : [])).join("");
    const thinking = events
      .flatMap((e) => (e.type === "reasoning.delta" ? [e.delta] : []))
      .join("");
    expect(text).toBe("Héllo 🤠 wörld !");
    expect(thinking).toBe("Let me think… done.");
    expect(events.filter((e) => e.type === "turn.started")).toEqual([
      { type: "turn.started", turnId: "t1" },
    ]);
    expect(await waitFor("usage.reported")).toEqual({
      type: "usage.reported",
      turnId: "t1",
      inputTokens: 105,
      cachedInputTokens: 30,
      outputTokens: 20,
      contextTokens: 155,
      contextWindow: 200_000,
    });
    // Usage arrives before the turn closes so consumers can attach it.
    expect(events.findIndex((e) => e.type === "usage.reported")).toBeLessThan(
      events.findIndex((e) => e.type === "turn.completed"),
    );
  });

  it("sends images inline and lists every attachment path in the message", async () => {
    const imagePath = path.join(dir, "photo.png");
    const pdfPath = path.join(dir, "notes.pdf");
    await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(pdfPath, "pdf");
    const { session, waitFor } = await openRecorded(driver());
    await session.startTurn({
      turnId: "t1",
      text: "look",
      attachments: [
        { id: "a1", name: "photo.png", mime: "image/png", path: imagePath },
        { id: "a2", name: "notes.pdf", mime: "application/pdf", path: pdfPath },
      ],
    });
    await waitFor("turn.completed");
    const [prompt] = await commands("prompt");
    expect(prompt!["images"]).toEqual([{ type: "image", data: "iVBORw==", mimeType: "image/png" }]);
    expect(prompt!["message"]).toBe(
      `look\n\nAttached files:\n- photo.png (image/png): ${imagePath}\n- notes.pdf (application/pdf): ${pdfPath}`,
    );
  });

  it("sniffs image magic bytes so JPEG data in a .png attachment uses image/jpeg", async () => {
    const imagePath = path.join(dir, "photo.png");
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    await writeFile(imagePath, jpegBytes);
    const { session, waitFor } = await openRecorded(driver());
    await session.startTurn({
      turnId: "t1",
      text: "look",
      attachments: [{ id: "a1", name: "photo.png", mime: "image/png", path: imagePath }],
    });
    await waitFor("turn.completed");
    const [prompt] = await commands("prompt");
    expect(prompt!["images"]).toEqual([
      { type: "image", data: jpegBytes.toString("base64"), mimeType: "image/jpeg" },
    ]);
  });

  it("maps tool execution start and end, including failed tools", async () => {
    const { session, events, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "t1", text: "use a tool" });
    expect((await waitFor("turn.completed")).text).toBe("Listed.");
    expect(events.filter((e) => e.type.startsWith("tool."))).toEqual([
      {
        type: "tool.started",
        turnId: "t1",
        callId: "call_1",
        name: "bash",
        arguments: '{"command":"ls"}',
      },
      {
        type: "tool.completed",
        turnId: "t1",
        callId: "call_1",
        name: "bash",
        output: "README.md\n",
      },
      {
        type: "tool.started",
        turnId: "t1",
        callId: "call_2",
        name: "read",
        arguments: '{"path":"missing"}',
      },
      {
        type: "tool.completed",
        turnId: "t1",
        callId: "call_2",
        name: "read",
        error: "ENOENT: missing",
      },
    ]);
  });

  it("reports a model error as turn.failed with Pi's message", async () => {
    const { session, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "t1", text: "fail please" });
    expect(await waitFor("turn.failed")).toEqual({
      type: "turn.failed",
      turnId: "t1",
      message: "429 rate limited",
    });
  });

  // Pi 0.80.4 and later says when it settled, and Pi 0.75.4 and later whether it will retry.
  describe.each([
    ["Pi 0.80.4", {}],
    ["Pi 0.75.4", { PI_MOCK_SETTLES: "never" }],
    ["an older Pi", { PI_MOCK_SETTLES: "unsaid" }],
  ])("a turn of several runs on %s", (_version, env: Record<string, string>) => {
    it.each([
      ["retries a model error", "overloaded, wait patiently", "Recovered", "retry"],
      ["compacts an overflowing conversation and goes on", "overflow", "Fits now", "overflow"],
      ["has nothing more to do", "tool", "Listed.", undefined],
    ] as const)("ends once, after Pi %s", async (_name, text, reply, gatePhase) => {
      const gate = await createMockGate();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { session, events, waitFor } = await openRecorded(driver({ ...env, ...gate.env }));
      await session.startTurn({ turnId: "t1", text });
      if (gatePhase === "retry" || (gatePhase === "overflow" && env.PI_MOCK_SETTLES)) {
        await gate.reached(gatePhase);
        // HTTP can beat the driver's stdio reader. Wait for the intervening
        // retry or compaction event before advancing the probe clock.
        await waitFor(gatePhase === "retry" ? "activity" : "context.compacted", undefined, false);
        const stateReadsBefore = (await commands("get_state")).length;
        // Advance past the 50ms settle probe while the mock is held between runs.
        await vi.advanceTimersByTimeAsync(50);
        await realDelay(15);
        expect((await commands("get_state")).length).toBe(stateReadsBefore);
        expect(events.filter((event) => event.type === "turn.completed")).toEqual([]);
        gate.release(gatePhase);
      }
      expect(await waitFor("turn.completed")).toMatchObject({
        text: reply,
        stopReason: "end_turn",
      });
      // Pi settled before the turn ended, so nothing of it leaks into the next one.
      await session.startTurn({ turnId: "t2", text: "hello" });
      await waitFor("turn.completed", (event) => event.turnId === "t2");
      expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(2);
      expect(events.filter((event) => event.type === "turn.failed")).toEqual([]);
    });

    it("fails once when Pi runs out of retries", async () => {
      const { session, events, waitFor } = await openRecorded(driver(env));
      await session.startTurn({ turnId: "t1", text: "overloaded for good" });
      expect(await waitFor("turn.failed")).toMatchObject({ message: "overloaded_error" });
      expect(events.filter((event) => event.type === "turn.completed")).toEqual([]);
    });

    it.each(["activity", "turn.started"] as const)("stops a retry on %s", async (moment) => {
      const gate = await createMockGate();
      const { session, events, waitFor } = await openRecorded(driver({ ...env, ...gate.env }));
      let stop: Promise<void> | undefined;
      session.events((event) => {
        if (event.type === moment) stop ??= session.interrupt("t1");
      });
      await session.startTurn({ turnId: "t1", text: "overloaded, wait patiently" });
      expect(await waitFor("turn.completed")).toMatchObject({ stopReason: "interrupted" });
      await stop;
      expect(events).not.toContainEqual(expect.objectContaining({ delta: "Recovered" }));
    });
  });

  it("rejects a second turn while one runs, since Pi has no native steering here", async () => {
    const { session, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "t1", text: "slow" });
    await expect(session.startTurn({ turnId: "t2", text: "again" })).rejects.toThrow(
      "t1 is still running",
    );
    await session.interrupt();
    await waitFor("turn.completed");
    // The session accepts a new turn once the first ends.
    await session.startTurn({ turnId: "t3", text: "hello" });
    await waitFor("turn.completed", (e) => e.turnId === "t3");
  });

  it("interrupts with abort and completes the turn as interrupted", async () => {
    const { session, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "t1", text: "slow" });
    await waitFor("text.delta");
    await session.interrupt("other-turn");
    expect(await commands("abort")).toEqual([]);
    await session.interrupt("t1");
    expect(await waitFor("turn.completed")).toMatchObject({
      turnId: "t1",
      stopReason: "interrupted",
      text: "working",
    });
    expect(await commands("abort")).toHaveLength(1);
  });
});

describe("extension dialogs", () => {
  it("surfaces a select as question.asked and answers it with extension_ui_response", async () => {
    const { session, events, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "t1", text: "ask me" });
    const asked = await waitFor("question.asked");
    expect(asked).toEqual({
      type: "question.asked",
      turnId: "t1",
      requestId: "ui-select-1",
      title: "Pick a color",
      prompt: "Pick a color",
      questions: [
        {
          id: "ui-select-1",
          header: "Pick a color",
          question: "Pick a color",
          options: ["red", "blue"],
        },
      ],
    });
    // Fire-and-forget setStatus never becomes a question.
    expect(events.filter((e) => e.type === "question.asked")).toHaveLength(1);
    await expect(session.answerQuestion("nope", { nope: "x" })).rejects.toThrow(
      "No pending Pi question nope",
    );
    await session.answerQuestion("ui-select-1", { "ui-select-1": "blue" });
    expect((await waitFor("turn.completed")).text).toBe('{"value":"blue"}');
  });

  it("asks before a confirm without full permissions and sends the decision", async () => {
    const { session, waitFor } = await openRecorded(driver(), spec({ fullPermissions: false }));
    await session.startTurn({ turnId: "t1", text: "confirm it" });
    const asked = await waitFor("question.asked");
    expect(asked.prompt).toBe("rm -rf build");
    expect(asked.questions[0]!.options).toEqual(["Allow", "Deny"]);
    await session.answerQuestion(asked.requestId, { [asked.requestId]: "Deny" });
    expect((await waitFor("turn.completed")).text).toBe('{"confirmed":false}');
  });

  it("cancels the dialog when the answer map is empty", async () => {
    const { session, waitFor } = await openRecorded(driver(), spec({ fullPermissions: false }));
    await session.startTurn({ turnId: "t1", text: "confirm it" });
    const asked = await waitFor("question.asked");
    await session.answerQuestion(asked.requestId, {});
    expect((await waitFor("turn.completed")).text).toBe('{"cancelled":true}');
  });

  it("reports a timed dialog that Pi has answered itself", async () => {
    const gate = await createMockGate();
    const { session, waitFor } = await openRecorded(driver(gate.env));
    await session.startTurn({ turnId: "t1", text: "expiring" });
    const asked = await waitFor("question.asked");
    expect(await waitFor("question.dropped")).toEqual({
      type: "question.dropped",
      turnId: "t1",
      requestId: asked.requestId,
    });
    gate.release("expiring");
    await waitFor("turn.completed");
  });

  it("auto-confirms with full permissions without asking", async () => {
    const { session, events, waitFor } = await openRecorded(
      driver(),
      spec({ fullPermissions: true }),
    );
    await session.startTurn({ turnId: "t1", text: "confirm it" });
    expect((await waitFor("turn.completed")).text).toBe('{"confirmed":true}');
    expect(events.some((e) => e.type === "question.asked")).toBe(false);
  });
});

describe("compaction", () => {
  it.each(["already", "race", "cancel"])(
    "holds prompts across background compaction (%s)",
    async (mode) => {
      const gate = await createMockGate();
      const { session, waitFor } = await openRecorded(
        driver({ ...gate.env, PI_MOCK_COMPACTION: mode === "already" ? mode : "race" }),
      );
      const started = session.startTurn({ turnId: "next", text: "hello" });
      void started.catch(() => undefined);
      await gate.reached("background");
      if (mode === "cancel") {
        await waitFor("activity");
        await session.interrupt("next");
      }
      gate.release("background");
      await started;
      expect((await waitFor("turn.completed")).stopReason).toBe(
        mode === "cancel" ? "interrupted" : "end_turn",
      );
      expect(await commands("prompt")).toHaveLength(mode === "race" ? 2 : 1);
    },
  );

  it.each([
    ["during a turn", "compact", [{ type: "context.compacted", turnId: "t1" }]],
    ["between turns", "compact-later", [{ type: "context.compacted" }]],
    ["that failed", "compact-broken", []],
  ])("reports a compaction %s", async (_when, text, expected) => {
    const gate = await createMockGate();
    const { session, events, waitFor } = await openRecorded(driver(gate.env));
    await session.startTurn({ turnId: "t1", text });
    await waitFor("turn.completed");
    if (text === "compact-later") {
      await gate.reached("compact-later");
      gate.release("compact-later");
    }
    if (expected.length) await waitFor("context.compacted");
    expect(events.filter((event) => event.type === "context.compacted")).toEqual(expected);
  });
});

describe("bridge extension and cleanup", () => {
  it("writes the MCP config and approval gate for the session and removes them on close", async () => {
    const mcpServers = [
      {
        name: "wildbots",
        transport: "http" as const,
        url: "http://127.0.0.1:9/mcp",
        headers: { authorization: "Bearer s3cret" },
      },
      { name: "files", transport: "stdio" as const, command: "node", args: ["server.js"] },
    ];
    const { session, events } = await openRecorded(
      driver(),
      spec({ fullPermissions: false, mcpServers }),
    );
    const start = (await readLog()).find((entry) => entry.kind === "start")!;
    const extension = start.argv![start.argv!.indexOf("--extension") + 1]!;
    expect(start.extensionExists).toBe(true);
    expect(start.approval).toBe("required");
    expect(start.mcpConfig).toEqual({ servers: mcpServers });
    // Credentials travel in the config file, never in argv.
    expect(start.argv!.join(" ")).not.toContain("s3cret");
    expect(existsSync(extension)).toBe(true);

    await session.close();
    expect(existsSync(extension)).toBe(false);
    expect(await bridgeDirs()).toEqual([]);
    expect(events.at(-1)).toEqual({ type: "session.closed", reason: "closed", unexpected: false });
  });

  it("does not leak inherited bridge settings into a session that needs none", async () => {
    await openRecorded(
      driver({ WILDBOTS_PI_APPROVAL: "required", WILDBOTS_PI_MCP_CONFIG: "/etc/passwd" }),
    );
    const start = (await readLog()).find((entry) => entry.kind === "start")!;
    expect(start.approval).toBeNull();
    expect(start.mcpConfig).toBeNull();
    expect(await bridgeDirs()).toEqual([]);
  });

  it("removes temp files when initialization fails", async () => {
    // Write a corrupt session file the mock cannot parse, so it crashes before get_state answers.
    await writeFile(path.join(dir, "corrupt.jsonl"), "{not json");
    await expect(
      driver().openSession(
        spec({ systemPrompt: "x", resumeSessionId: path.join(dir, "corrupt.jsonl") }),
      ),
    ).rejects.toThrow("exited with code 1");
    expect(await bridgeDirs()).toEqual([]);
  });

  it("connects the Pi MCP bridge end-to-end against a real WildBots MCP server (initialize, tools/list, tools/call)", async () => {
    const store = new Store(path.join(dir, "mcp.sqlite"));
    const secrets = new SecretRepository(store);
    store.managedBots.upsertCredential({
      id: "pi-test-key",
      label: "OpenRouter API key",
      vendor: "openrouter",
      kind: "api_key",
      allowedHarnesses: ["pi"],
      envVar: "OPENROUTER_API_KEY",
    });
    store.managedBots.upsertManagedBot({
      id: "pi-bot",
      name: "Pi Bot",
      description: "",
      instructions: "",
      harness: "pi",
      model: "google/gemini-2.5-pro",
      provider: "openrouter",
      reasoning: "",
      speed: "",
      ownerId: "alice",
      ownerOsUser: "wildbots",
      shared: false,
      credentialId: "pi-test-key",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: ["wildbots"],
    });
    secrets.setSecret({ kind: "bot", id: "pi-bot" }, "api_token", "pi-e2e-secret", "alice");
    const mcp = await createWildbotsMcpServer({ store, secrets, turnRunning: () => true });
    const sessionSpec = mcp.createSessionSpec({
      botId: "pi-bot",
      ownerId: "alice",
      shared: false,
      sessionKey: "pi-session-1",
    });

    const seenProtocolHeaders: Array<{ method: string; header: string | null }> = [];
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const parsedBody =
        typeof init?.body === "string" ? (JSON.parse(init.body) as { method?: string }) : undefined;
      if (parsedBody?.method) {
        const hdrs = new Headers(init?.headers);
        seenProtocolHeaders.push({
          method: parsedBody.method,
          header: hdrs.get("mcp-protocol-version"),
        });
      }
      return originalFetch(input, init);
    });

    const configPath = path.join(dir, "mcp-config.json");
    await writeFile(configPath, JSON.stringify({ servers: [sessionSpec.spec] }));
    const bridgePath = path.join(dir, "wildbots-pi-bridge-test.ts");
    // Substitute the Pi-host-provided `typebox` import so Node/Vitest can load the exact bridge source.
    const runnableSource = PI_BRIDGE_EXTENSION_SOURCE.replace(
      'import { Type } from "typebox";',
      "const Type = { Unsafe: (value: unknown) => value, Object: (props: unknown, opts: unknown) => ({ type: 'object', properties: props, ...(opts as object) }) };",
    );
    await writeFile(bridgePath, runnableSource);

    const prevConfig = process.env[PI_MCP_CONFIG_ENV];
    process.env[PI_MCP_CONFIG_ENV] = configPath;
    try {
      const mod = (await import(pathToFileURL(bridgePath).href)) as {
        default: (pi: unknown) => Promise<void>;
      };
      const registered: Array<{
        name: string;
        execute: (
          id: string,
          params: Record<string, unknown>,
          signal?: AbortSignal,
        ) => Promise<{ content: Array<{ type: string; text?: string }> }>;
      }> = [];
      const warnings: string[] = [];
      const startup: Array<(event: unknown, ctx: unknown) => Promise<void>> = [];
      await mod.default({
        on(name: string, fn: (typeof startup)[number]) {
          if (name === "session_start") startup.push(fn);
        },
        registerTool(tool: (typeof registered)[number]) {
          registered.push(tool);
        },
      });
      const ui = { notify: (msg: string) => warnings.push(msg) };
      for (const fn of startup) await fn({}, { ui });

      expect(warnings).toEqual([]);
      const toolNames = registered.map((t) => t.name);
      expect(toolNames).toContain("mcp__wildbots__secret_list");
      expect(toolNames).toContain("mcp__wildbots__secret_get");

      const listTool = registered.find((t) => t.name === "mcp__wildbots__secret_list")!;
      const listResult = await listTool.execute("call-1", {});
      expect(JSON.parse(listResult.content[0]!.text!)).toEqual({ names: ["api_token"] });

      const getTool = registered.find((t) => t.name === "mcp__wildbots__secret_get")!;
      const getResult = await getTool.execute("call-2", { name: "api_token" });
      expect(JSON.parse(getResult.content[0]!.text!)).toEqual({ value: "pi-e2e-secret" });

      // initialize must NOT send mcp-protocol-version; subsequent requests must send the negotiated version.
      expect(seenProtocolHeaders[0]).toEqual({ method: "initialize", header: null });
      expect(seenProtocolHeaders.slice(1)).toEqual([
        { method: "notifications/initialized", header: "2025-06-18" },
        { method: "tools/list", header: "2025-06-18" },
        { method: "tools/call", header: "2025-06-18" },
        { method: "tools/call", header: "2025-06-18" },
      ]);
    } finally {
      if (prevConfig === undefined) delete process.env[PI_MCP_CONFIG_ENV];
      else process.env[PI_MCP_CONFIG_ENV] = prevConfig;
      fetchSpy.mockRestore();
      sessionSpec.revoke();
      await mcp.close();
      store.close();
    }
  });
});

describe("unexpected exit", () => {
  it("fails the running turn and closes the session as unexpected when Pi exits 1", async () => {
    const { session, events, waitFor } = await openRecorded(driver(), spec({ systemPrompt: "p" }));
    await session.startTurn({ turnId: "t1", text: "crash now" });
    const closed = await waitFor("session.closed");
    expect(closed).toEqual({
      type: "session.closed",
      reason: "pi process exited with code 1",
      unexpected: true,
    });
    expect(events.find((e) => e.type === "turn.failed")).toMatchObject({
      turnId: "t1",
    });
    expect(await bridgeDirs()).toEqual([]);
    await expect(session.startTurn({ turnId: "t2", text: "hi" })).rejects.toThrow("closed");
  });

  it("closes as unexpected when Pi is killed with SIGKILL", async () => {
    const { waitFor } = await openRecorded(driver());
    const pid = (await readLog()).find((entry) => entry.kind === "start")!.pid!;
    process.kill(pid, "SIGKILL");
    expect(await waitFor("session.closed")).toEqual({
      type: "session.closed",
      reason: "pi process killed by SIGKILL",
      unexpected: true,
    });
  });

  it("rejects a pending RPC when Pi dies before answering it", async () => {
    const { session, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "t1", text: "abort-crash" });
    await expect(session.interrupt()).rejects.toThrow(
      "Pi RPC read failed: pi process exited with code 1",
    );
    expect((await waitFor("session.closed")).unexpected).toBe(true);
  });
});

describe("close", () => {
  it("terminates Pi with SIGTERM and ends a running turn as interrupted", async () => {
    const { session, events, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "t1", text: "slow" });
    await waitFor("text.delta");
    await session.close();
    expect((await readLog()).some((entry) => entry.kind === "sigterm")).toBe(true);
    expect(events.slice(-2)).toEqual([
      { type: "turn.completed", turnId: "t1", text: "working", stopReason: "interrupted" },
      { type: "session.closed", reason: "closed", unexpected: false },
    ]);
    // A second close is a no-op.
    await session.close();
    expect(events.filter((e) => e.type === "session.closed")).toHaveLength(1);
  });

  it("driver.close closes every open session", async () => {
    const d = driver();
    const a = await openRecorded(d, spec({ sessionKey: "a", systemPrompt: "a" }));
    const b = await openRecorded(d, spec({ sessionKey: "b", systemPrompt: "b" }));
    await d.close!();
    expect(a.events.at(-1)).toMatchObject({ type: "session.closed", unexpected: false });
    expect(b.events.at(-1)).toMatchObject({ type: "session.closed", unexpected: false });
    expect(await bridgeDirs()).toEqual([]);
  });
});

describe("listModels caching and runOnce bounds", () => {
  it("caches listModels for modelCacheTtlMs, dedupes concurrent calls, isolates cacheKey, and skips caching fallbacks", async () => {
    let clock = 1_000;
    const cache = { modelCacheTtlMs: 60_000, now: () => clock };
    const d = driver({}, cache);
    const [first, concurrent] = await Promise.all([d.listModels(), d.listModels()]);
    expect(concurrent).toBe(first);
    expect(await commands("get_available_models")).toHaveLength(1);

    clock += 59_999;
    expect(await d.listModels()).toBe(first);
    expect(await commands("get_available_models")).toHaveLength(1);

    // Distinct cacheKey does not share cache with the default entry; invalidating it leaves default warm.
    await d.listModels({ cacheKey: "acct-2" });
    expect(await commands("get_available_models")).toHaveLength(2);
    d.invalidateModels?.("acct-2");
    expect(await d.listModels()).toBe(first);
    expect(await commands("get_available_models")).toHaveLength(2);

    // Advancing past TTL triggers a fresh RPC call.
    clock += 1;
    const refreshed = await d.listModels();
    expect(refreshed).toEqual(first);
    expect(await commands("get_available_models")).toHaveLength(3);

    // Failed RPC fallback responses must not be cached.
    const failing = driver({ PI_MOCK_MODELS: "fail" }, cache);
    const failA = await failing.listModels();
    const failB = await failing.listModels();
    expect(failA[0]?.authenticated).toBe(false);
    expect(failB[0]?.authenticated).toBe(false);
    expect(await commands("get_available_models")).toHaveLength(5);
  });

  it("rejects oversized --version output cleanly in probe()", async () => {
    const noisyScript = path.join(dir, "noisy-pi.mjs");
    await writeFile(
      noisyScript,
      `process.stdout.write("x".repeat(${DEFAULT_CLI_PROBE_MAX_BYTES + 1024}));\n`,
    );
    const probed = await driver({}, { args: [noisyScript] }).probe();
    expect(probed.available).toBe(false);
    expect(probed.reason).toContain("exceeded the size limit");
  });
});
