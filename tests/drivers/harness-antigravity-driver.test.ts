// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAntigravityDriver,
  extractAntigravityInlineError,
} from "../../src/server/harness/antigravity-driver.js";
import {
  getAntigravityQuotaHit,
  resetAntigravityQuotaHit,
} from "../../src/server/harness/antigravity-outcome.js";
import type { HarnessEvent } from "../../src/server/harness/driver.js";

const fixture = fileURLToPath(
  new URL("../fixtures/harness/antigravity-mock-acp.mjs", import.meta.url),
);
const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  resetAntigravityQuotaHit();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeMockAcpScript(dir: string, name: string, source: string): string {
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

function encodeVarint(value: number): Uint8Array {
  const out: number[] = [];
  let v = value;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Uint8Array.from(out);
}

function encodeLengthDelimited(field: number, payload: Uint8Array): Uint8Array {
  return Buffer.concat([encodeVarint(field * 8 + 2), encodeVarint(payload.length), payload]);
}

function encodePlannerStep(withToolCalls = false): Uint8Array {
  const responseText = encodeLengthDelimited(1, Buffer.from("Done."));
  const body = withToolCalls
    ? Buffer.concat([
        responseText,
        encodeLengthDelimited(7, encodeLengthDelimited(2, Buffer.from("bash"))),
      ])
    : responseText;
  return encodeLengthDelimited(20, body);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "wildbots-agy-test-"));
  dirs.push(dir);
  return dir;
}

describe("antigravity ACP driver", () => {
  it("probes CLI version and rejects versions below 1.5.1", async () => {
    const dir = makeTempDir();
    const okDriver = createAntigravityDriver({
      command: process.execPath,
      args: [fixture],
      geminiDir: join(dir, "gemini"),
      env: { AGY_FIXTURE_LOG: join(dir, "ok.ndjson") },
    });
    expect(await okDriver.probe()).toEqual({ available: true, version: "1.5.16" });

    const oldDriver = createAntigravityDriver({
      command: process.execPath,
      args: [fixture],
      geminiDir: join(dir, "gemini-old"),
      env: { AGY_FIXTURE_SCENARIO: "version-old" },
    });
    expect(await oldDriver.probe()).toEqual({
      available: false,
      version: "1.4.2",
      reason: "Antigravity CLI 1.4.2 is too old; upgrade to 1.5.1 or newer.",
    });

    const versionScript = writeMockAcpScript(
      dir,
      "version-mock.mjs",
      "console.log(`antigravity ${process.env.MOCK_VERSION}`);\n",
    );
    const v150Driver = createAntigravityDriver({
      command: process.execPath,
      args: [versionScript],
      geminiDir: join(dir, "gemini-150"),
      env: { MOCK_VERSION: "1.5.0" },
    });
    expect(await v150Driver.probe()).toEqual({
      available: false,
      version: "1.5.0",
      reason: "Antigravity CLI 1.5.0 is too old; upgrade to 1.5.1 or newer.",
    });

    const v151Driver = createAntigravityDriver({
      command: process.execPath,
      args: [versionScript],
      geminiDir: join(dir, "gemini-151"),
      env: { MOCK_VERSION: "1.5.1" },
    });
    expect(await v151Driver.probe()).toEqual({ available: true, version: "1.5.1" });
  });

  it("discovers Gemini 4 Neon via ACP listModels and caches results", async () => {
    let clock = 10_000;
    const dir = makeTempDir();
    const logPath = join(dir, "models.ndjson");
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [fixture],
      geminiDir: join(dir, "gemini"),
      env: { AGY_FIXTURE_LOG: logPath },
      modelCacheTtlMs: 60_000,
      now: () => clock,
    });
    const launches = () =>
      readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.includes('"argv"')).length;

    const first = await driver.listModels();
    const reasoning = { levels: ["low", "medium", "high"] };
    expect(first).toEqual([
      {
        id: "google",
        name: "Antigravity (Google)",
        aliases: ["antigravity"],
        authenticated: true,
        models: [
          // The session's advertised thought levels apply to whichever model it runs.
          { id: "gemini-4-neon", name: "Gemini 4 Neon", available: true, reasoning },
          { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", available: true, reasoning },
        ],
      },
    ]);
    expect(launches()).toBe(1);

    clock += 59_999;
    const second = await driver.listModels();
    expect(second).toBe(first);
    expect(launches()).toBe(1);

    // Advancing past modelCacheTtlMs via the injectable clock forces a fresh ACP discovery.
    clock += 1;
    const refreshed = await driver.listModels();
    expect(refreshed).toEqual(first);
    expect(launches()).toBe(2);

    // Another account has its own cache entry, and invalidating it leaves the host catalog cached.
    await driver.listModels({ cacheKey: "acct-1" });
    driver.invalidateModels?.("acct-1");
    await driver.listModels({ cacheKey: "acct-1" });
    await driver.listModels();
    expect(launches()).toBe(4);
  });

  it("passes systemPrompt via _meta, configures gemini-4-neon and thought_level, and streams replies", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "session.ndjson");
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [fixture],
      geminiDir: join(dir, "gemini"),
      env: { AGY_FIXTURE_LOG: logPath, DISPLAY: ":0" },
    });
    const session = await driver.openSession({
      botId: "tars",
      sessionKey: "s1",
      cwd: dir,
      model: "gemini-4-neon",
      reasoning: "high",
      systemPrompt: "You are Chief TARS.",
      mcpServers: [{ name: "wildbots", transport: "http", url: "http://127.0.0.1:9999/mcp" }],
      fullPermissions: true,
    });
    const events: HarnessEvent[] = [];
    const done = new Promise<void>((resolve) => {
      session.events((event) => {
        events.push(event);
        if (event.type === "turn.completed" || event.type === "turn.failed") resolve();
      });
    });
    await session.startTurn({ turnId: "t1", text: "Hello Neon" });
    await done;
    await session.close();

    expect(events).toContainEqual({
      type: "reasoning.delta",
      turnId: "t1",
      delta: "Neon reasoning",
    });
    expect(events).toContainEqual({
      type: "turn.completed",
      turnId: "t1",
      text: "Model=gemini-4-neon Effort=high",
      stopReason: "end_turn",
    });
    expect(events).toContainEqual({
      type: "usage.reported",
      turnId: "t1",
      inputTokens: undefined,
      outputTokens: undefined,
      contextTokens: 1200,
      contextWindow: 1_000_000,
    });

    const wire = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(wire[0]).toMatchObject({
      hasDisplay: false,
      forceFileStorage: "1",
      updaterDisabled: "true",
    });
    expect(wire[0].argv).toContain("--dangerously-skip-permissions");
    const initMsg = wire.find((entry) => entry.method === "initialize");
    expect(initMsg.params.clientInfo).toEqual({
      name: "wildbots",
      title: "WildBots",
      version: "0.1.0",
    });
    expect(initMsg.params.clientCapabilities.elicitation).toEqual({ form: {} });
    const newSession = wire.find((entry) => entry.method === "session/new");
    expect(newSession.params._meta).toEqual({
      antigravity: { systemPrompt: { append: "You are Chief TARS." } },
    });
    const promptMsg = wire.find((entry) => entry.method === "session/prompt");
    expect(promptMsg.params.prompt).toEqual([{ type: "text", text: "Hello Neon" }]);
  });

  it("turns inline ⚠ RESOURCE_EXHAUSTED ACP replies into turn.failed without streaming error text, while preserving normal ⚠ replies", async () => {
    const dir = makeTempDir();
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [fixture],
      geminiDir: join(dir, "gemini"),
    });
    const session = await driver.openSession({
      botId: "kimberly",
      sessionKey: "s-quota",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    try {
      const collect = async (turnId: string, text: string) => {
        const events: HarnessEvent[] = [];
        const done = new Promise<void>((resolve) => {
          const unsub = session.events((event) => {
            events.push(event);
            if (
              (event.type === "turn.completed" || event.type === "turn.failed") &&
              event.turnId === turnId
            ) {
              unsub();
              resolve();
            }
          });
        });
        await session.startTurn({ turnId, text });
        await done;
        return events;
      };

      const quotaEvents = await collect("t-quota", "InlineQuotaError");
      expect(quotaEvents.filter((event) => event.type === "text.delta")).toEqual([]);
      expect(quotaEvents).toContainEqual({
        type: "turn.failed",
        turnId: "t-quota",
        message: "RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
      });

      const warningEvents = await collect("t-warn", "NormalWarning");
      expect(warningEvents).toContainEqual({
        type: "text.delta",
        turnId: "t-warn",
        delta: "⚠ Remember to close the barn gate.",
      });
      expect(warningEvents).toContainEqual({
        type: "turn.completed",
        turnId: "t-warn",
        text: "⚠ Remember to close the barn gate.",
        stopReason: "end_turn",
      });
    } finally {
      await session.close();
    }

    expect(
      extractAntigravityInlineError(
        "\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n",
      ),
    ).toBe("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).");
    expect(extractAntigravityInlineError("⚠ UNAVAILABLE (code 503): Service unavailable")).toBe(
      "UNAVAILABLE (code 503): Service unavailable",
    );
    expect(extractAntigravityInlineError("⚠ Remember to lock the gate.")).toBeUndefined();
    expect(
      extractAntigravityInlineError("⚠ RESOURCE_EXHAUSTED (code 429)\n\nHere is what that means:"),
    ).toBeUndefined();
    expect(extractAntigravityInlineError("")).toBeUndefined();
  });

  it("fails fast when Antigravity ACP logs repeated HTTP 429 retries before streaming output", async () => {
    const dir = makeTempDir();
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [fixture],
      geminiDir: join(dir, "gemini"),
      maxRateLimitRetries: 2,
      logPollIntervalMs: 25,
    });
    const session = await driver.openSession({
      botId: "kimberly",
      sessionKey: "s-retry",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    try {
      const events: HarnessEvent[] = [];
      const done = new Promise<void>((resolve) => {
        session.events((event) => {
          events.push(event);
          if (event.type === "turn.completed" || event.type === "turn.failed") resolve();
        });
      });
      await session.startTurn({ turnId: "t-retry", text: "RetryQuotaLoop" });
      await done;
      expect(events.filter((event) => event.type === "text.delta")).toEqual([]);
      expect(events).toContainEqual({
        type: "turn.failed",
        turnId: "t-retry",
        message: "RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
      });
    } finally {
      await session.close();
    }
  });

  it("scrubs desktop/electron env vars, sets AGY_CLI_DISABLE_AUTO_UPDATE=true, and resolves Linux SSL_CERT_FILE", async () => {
    const dir = makeTempDir();
    const envDump = join(dir, "env.json");
    const tempCaFile = join(dir, "ca-bundle.crt");
    writeFileSync(tempCaFile, "");
    const script = writeMockAcpScript(
      dir,
      "env-probe.mjs",
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({
  crashpad: process.env.CHROME_CRASHPAD_PIPE_NAME ?? null,
  electron: process.env.ELECTRON_RUN_AS_NODE ?? null,
  display: process.env.DISPLAY ?? null,
  wayland: process.env.WAYLAND_DISPLAY ?? null,
  disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
  sslCertFile: process.env.SSL_CERT_FILE ?? null,
}));
console.log("antigravity 1.5.16");
`,
    );
    vi.stubEnv("SSL_CERT_FILE", undefined);
    vi.stubEnv("SSL_CERT_DIR", undefined);
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "gemini"),
      env: {
        CHROME_CRASHPAD_PIPE_NAME: "/tmp/crashpad",
        ELECTRON_RUN_AS_NODE: "1",
        DISPLAY: ":1",
        WAYLAND_DISPLAY: "wayland-0",
        NIX_SSL_CERT_FILE: tempCaFile,
      },
    });
    expect(await driver.probe()).toEqual({ available: true, version: "1.5.16" });
    const seen = JSON.parse(readFileSync(envDump, "utf8")) as Record<string, string | null>;
    expect(seen.crashpad).toBeNull();
    expect(seen.electron).toBeNull();
    expect(seen.display).toBeNull();
    expect(seen.wayland).toBeNull();
    expect(seen.disableAutoUpdate).toBe("true");
    expect(seen.sslCertFile).toBe(process.platform === "linux" ? tempCaFile : null);
  });

  it("marks completed shell tool calls with non-zero exitCode or exit_code as failed", async () => {
    const dir = makeTempDir();
    const script = writeMockAcpScript(
      dir,
      "tool-exit.mjs",
      `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (method === "authenticate") {
    send({ id, result: {} });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "s-tools", configOptions: [] } });
  } else if (method === "session/set_model") {
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    const upd = (update) => send({ method: "session/update", params: { sessionId: "s-tools", update } });
    upd({ sessionUpdate: "tool_call", toolCallId: "c1", kind: "execute", title: "run tests", status: "in_progress" });
    upd({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: { combinedOutput: "FAIL", exitCode: 2 } });
    upd({ sessionUpdate: "tool_call", toolCallId: "c2", kind: "execute", title: "missing bin", status: "in_progress" });
    upd({ sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed", rawOutput: { output: "not found", exit_code: 127, error: "command not found" } });
    upd({ sessionUpdate: "tool_call", toolCallId: "c3", kind: "execute", title: "ok cmd", status: "in_progress" });
    upd({ sessionUpdate: "tool_call_update", toolCallId: "c3", status: "completed", rawOutput: { output: "OK", exitCode: 0 } });
    send({ id, result: { stopReason: "end_turn" } });
  }
}
`,
    );
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "gemini"),
    });
    const session = await driver.openSession({
      botId: "tars",
      sessionKey: "s-tools",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    try {
      const events: HarnessEvent[] = [];
      const done = new Promise<void>((resolve) => {
        session.events((event) => {
          events.push(event);
          if (event.type === "turn.completed" || event.type === "turn.failed") resolve();
        });
      });
      await session.startTurn({ turnId: "t-tools", text: "run commands" });
      await done;

      const completed = events.filter(
        (event): event is Extract<HarnessEvent, { type: "tool.completed" }> =>
          event.type === "tool.completed",
      );
      expect(completed).toEqual([
        {
          type: "tool.completed",
          turnId: "t-tools",
          callId: "c1",
          name: "run tests",
          output: "FAIL",
          error: "Command exited with code 2",
        },
        {
          type: "tool.completed",
          turnId: "t-tools",
          callId: "c2",
          name: "missing bin",
          output: "not found",
          error: "command not found",
        },
        {
          type: "tool.completed",
          turnId: "t-tools",
          callId: "c3",
          name: "ok cmd",
          output: "OK",
          error: undefined,
        },
      ]);
    } finally {
      await session.close();
    }
  });

  it("recovers silent completed prompts via unsettledReplyVerifyGraceMs, ignores planner steps with tool calls, and fails on error steps", async () => {
    const dir = makeTempDir();
    const geminiDir = join(dir, "gemini");
    const convDir = join(geminiDir, "antigravity-acp", "conversations");
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, "s-silent.db");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
    );
    db.close();

    const pidLog = join(dir, "pids.txt");
    const script = writeMockAcpScript(
      dir,
      "silent-reply.mjs",
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

appendFileSync(${JSON.stringify(pidLog)}, process.pid + "\\n");
const dbPath = ${JSON.stringify(dbPath)};
const finalStep = Buffer.from(${JSON.stringify(Buffer.from(encodePlannerStep(false)).toString("base64"))}, "base64");
const toolStep = Buffer.from(${JSON.stringify(Buffer.from(encodePlannerStep(true)).toString("base64"))}, "base64");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const insertStep = (stepType, status, payload) => {
  const db = new DatabaseSync(dbPath);
  const nextIdx = (db.prepare("SELECT coalesce(max(idx), -1) AS idx FROM steps").get().idx) + 1;
  db.prepare("INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, 0, ?)").run(nextIdx, stepType, status, payload);
  db.close();
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true } } });
  } else if (method === "authenticate") {
    send({ id, result: {} });
  } else if (method === "session/new" || method === "session/load") {
    send({ id, result: { sessionId: "s-silent", configOptions: [] } });
  } else if (method === "session/set_model") {
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    const text = params.prompt.at(-1).text;
    const upd = (update) => send({ method: "session/update", params: { sessionId: "s-silent", update } });
    if (text === "silent-done") {
      insertStep(15, 3, finalStep);
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered answer" } });
      upd({ sessionUpdate: "usage_update", used: 500, size: 100000 });
      // Intentionally never resolve session/prompt.
    } else if (text === "still-running-tools") {
      insertStep(15, 3, toolStep);
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking tools" } });
      upd({ sessionUpdate: "usage_update", used: 600, size: 100000 });
      setTimeout(() => {
        upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " -> done" } });
        send({ id, result: { stopReason: "end_turn" } });
      }, 120);
    } else if (text === "silent-quota-error") {
      insertStep(
        17,
        3,
        Buffer.from('Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED {"reason":"QUOTA_EXHAUSTED","quotaResetTimeStamp":"2030-01-01T00:00:00Z"}'),
      );
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } });
      upd({ sessionUpdate: "usage_update", used: 700, size: 100000 });
    } else {
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fresh process ok" } });
      send({ id, result: { stopReason: "end_turn" } });
    }
  }
}
`,
    );

    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir,
      unsettledReplyVerifyGraceMs: 50,
    });
    const session = await driver.openSession({
      botId: "tars",
      sessionKey: "s-silent",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    const runTurn = async (turnId: string, text: string) => {
      const events: HarnessEvent[] = [];
      const done = new Promise<void>((resolve) => {
        const unsub = session.events((event) => {
          events.push(event);
          if (
            (event.type === "turn.completed" || event.type === "turn.failed") &&
            event.turnId === turnId
          ) {
            unsub();
            resolve();
          }
        });
      });
      await session.startTurn({ turnId, text });
      await done;
      return events;
    };

    try {
      // 1. Silent DONE planner response without tool calls completes cleanly and recycles the hung process.
      const silentEvents = await runTurn("t-silent", "silent-done");
      expect(silentEvents).toContainEqual({
        type: "turn.completed",
        turnId: "t-silent",
        text: "Recovered answer",
        stopReason: "end_turn",
      });
      const firstPid = Number(readFileSync(pidLog, "utf8").trim().split("\n")[0]);
      await vi.waitFor(() => expect(isPidAlive(firstPid)).toBe(false));

      // 2. Next turn launches a fresh process PID and succeeds; a planner step with tool calls does NOT prematurely complete.
      const toolEvents = await runTurn("t-tools-pending", "still-running-tools");
      expect(toolEvents).toContainEqual({
        type: "turn.completed",
        turnId: "t-tools-pending",
        text: "Checking tools -> done",
        stopReason: "end_turn",
      });
      const pidsAfterSecond = readFileSync(pidLog, "utf8").trim().split("\n").map(Number);
      expect(pidsAfterSecond).toHaveLength(2);
      expect(pidsAfterSecond[1]).not.toBe(pidsAfterSecond[0]);

      // 3. Unsettled turn ending with a SQLite error step fails the turn and records the quota hit.
      const errEvents = await runTurn("t-silent-err", "silent-quota-error");
      expect(errEvents).toContainEqual(
        expect.objectContaining({
          type: "turn.failed",
          turnId: "t-silent-err",
        }),
      );
      expect(getAntigravityQuotaHit(geminiDir)?.resetAt).toBe("2030-01-01T00:00:00.000Z");
    } finally {
      await session.close();
    }
  });

  it("recycles the ACP process on explicit Stop (interrupt), including when session/prompt never settles", async () => {
    const dir = makeTempDir();
    const pidLog = join(dir, "interrupt-pids.txt");
    const script = writeMockAcpScript(
      dir,
      "wedged-cancel.mjs",
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(pidLog)}, process.pid + "\\n");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let promptId;
let mode;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true } } });
  } else if (method === "authenticate") {
    send({ id, result: {} });
  } else if (method === "session/new" || method === "session/load") {
    send({ id, result: { sessionId: "s-stop", configOptions: [] } });
  } else if (method === "session/set_model") {
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    promptId = id;
    mode = params.prompt.at(-1).text;
    send({ method: "session/update", params: { sessionId: "s-stop", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } } });
    if (mode === "ok") {
      send({ id, result: { stopReason: "end_turn" } });
      promptId = undefined;
    }
  } else if (method === "session/cancel") {
    if (mode === "normal-cancel" && promptId !== undefined) {
      send({ id: promptId, result: { stopReason: "cancelled" } });
      promptId = undefined;
    }
    // For "wedged-cancel", intentionally ignore session/cancel.
  }
}
`,
    );
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "gemini"),
      cancelSettleGraceMs: 60,
    });
    const session = await driver.openSession({
      botId: "tars",
      sessionKey: "s-stop",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    const events: HarnessEvent[] = [];
    session.events((event) => events.push(event));

    try {
      // 1. Normal cancel: emits turn.completed (interrupted) and recycles the process.
      await session.startTurn({ turnId: "t1", text: "normal-cancel" });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "text.delta" && e.turnId === "t1")).toBe(true),
      );
      await session.interrupt("t1");
      expect(events).toContainEqual({
        type: "turn.completed",
        turnId: "t1",
        text: "working...",
        stopReason: "interrupted",
      });
      const pid1 = Number(readFileSync(pidLog, "utf8").trim().split("\n")[0]);
      await vi.waitFor(() => expect(isPidAlive(pid1)).toBe(false));

      // 2. Wedged cancel: prompt ignores session/cancel; driver still interrupts cleanly and recycles.
      await session.startTurn({ turnId: "t2", text: "wedged-cancel" });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "text.delta" && e.turnId === "t2")).toBe(true),
      );
      await session.interrupt("t2");
      expect(events).toContainEqual({
        type: "turn.completed",
        turnId: "t2",
        text: "working...",
        stopReason: "interrupted",
      });
      const pids2 = readFileSync(pidLog, "utf8").trim().split("\n").map(Number);
      expect(pids2).toHaveLength(2);
      expect(pids2[1]).not.toBe(pid1);
      await vi.waitFor(() => expect(isPidAlive(pids2[1]!)).toBe(false));

      // 3. Subsequent turn runs on a third fresh PID.
      await session.startTurn({ turnId: "t3", text: "ok" });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "turn.completed" && e.turnId === "t3")).toBe(true),
      );
      const pids3 = readFileSync(pidLog, "utf8").trim().split("\n").map(Number);
      expect(pids3).toHaveLength(3);
      expect(new Set(pids3).size).toBe(3);
      expect(events.some((e) => e.type === "session.closed")).toBe(false);
    } finally {
      await session.close();
    }
  });

  it("waits unrequestedCancelGraceMs on unrequested stopReason: cancelled to surface crashes while finishing healthy sessions as interrupted", async () => {
    const dir = makeTempDir();
    const script = writeMockAcpScript(
      dir,
      "unrequested-cancel.mjs",
      `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (method === "authenticate") {
    send({ id, result: {} });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "s-cancel", configOptions: [] } });
  } else if (method === "session/set_model") {
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    const text = params.prompt.at(-1).text;
    send({ id, result: { stopReason: "cancelled" } });
    if (text === "crash-after-cancel") {
      process.stderr.write("fatal upstream crash\\n");
      setTimeout(() => process.exit(1), 20);
    }
  }
}
`,
    );

    // Case A: crash within grace window -> turn.failed with exit reason (NOT turn.completed interrupted).
    const crashDriver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "gemini-crash"),
      unrequestedCancelGraceMs: 1_000,
    });
    const crashSession = await crashDriver.openSession({
      botId: "tars",
      sessionKey: "s-crash",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    try {
      const events: HarnessEvent[] = [];
      const closed = new Promise<void>((resolve) => {
        crashSession.events((event) => {
          events.push(event);
          if (event.type === "session.closed") resolve();
        });
      });
      await crashSession.startTurn({ turnId: "t-crash", text: "crash-after-cancel" });
      await closed;
      expect(events.filter((e) => e.type === "turn.completed")).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn.failed",
          turnId: "t-crash",
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: "session.closed", unexpected: true }),
      );
    } finally {
      await crashSession.close();
    }

    // Case B: process stays healthy past grace -> turn.completed with stopReason: "interrupted".
    const okDriver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "gemini-ok"),
      unrequestedCancelGraceMs: 60,
    });
    const okSession = await okDriver.openSession({
      botId: "tars",
      sessionKey: "s-ok",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    try {
      const events: HarnessEvent[] = [];
      const done = new Promise<void>((resolve) => {
        okSession.events((event) => {
          events.push(event);
          if (event.type === "turn.completed" || event.type === "turn.failed") resolve();
        });
      });
      await okSession.startTurn({ turnId: "t-ok", text: "stay-alive" });
      await done;
      expect(events).toContainEqual({
        type: "turn.completed",
        turnId: "t-ok",
        text: "",
        stopReason: "interrupted",
      });
    } finally {
      await okSession.close();
    }
  });

  it("discovers per-model thought_level options via session/set_model and config_option_update in listModels and restores initial model", async () => {
    const dir = makeTempDir();
    const setModelLog = join(dir, "set-model.json");
    const script = writeMockAcpScript(
      dir,
      "per-model-thinking.mjs",
      `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const modelList = [
  { value: "model-alpha", name: "Model Alpha" },
  { value: "model-beta", name: "Model Beta" },
  { value: "model-lite", name: "Model Lite" },
];
const levelsByModel = {
  "model-alpha": [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }],
  "model-beta": [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
  "model-lite": null,
};
let current = "model-alpha";
const calls = [];
const makeOptions = (modelId) => [
  { id: "model", type: "select", category: "model", currentValue: modelId, options: modelList },
  ...(levelsByModel[modelId]
    ? [{ id: "thought_level", type: "select", category: "thought_level", currentValue: levelsByModel[modelId][0].value, options: levelsByModel[modelId] }]
    : []),
];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (method === "authenticate") {
    send({ id, result: {} });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "s-models", configOptions: makeOptions(current) } });
  } else if (method === "session/set_model") {
    current = params.modelId;
    calls.push(current);
    writeFileSync(${JSON.stringify(setModelLog)}, JSON.stringify(calls));
    send({
      method: "session/update",
      params: {
        sessionId: "s-models",
        update: { sessionUpdate: "config_option_update", configOptions: makeOptions(current) },
      },
    });
    send({ id, result: {} });
  }
}
`,
    );

    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "gemini"),
    });
    const providers = await driver.listModels();
    expect(providers).toEqual([
      {
        id: "google",
        name: "Antigravity (Google)",
        aliases: ["antigravity"],
        authenticated: true,
        models: [
          {
            id: "model-alpha",
            name: "Model Alpha",
            available: true,
            reasoning: { levels: ["low", "medium", "high"] },
          },
          {
            id: "model-beta",
            name: "Model Beta",
            available: true,
            reasoning: { levels: ["low", "high"] },
          },
          {
            id: "model-lite",
            name: "Model Lite",
            available: true,
          },
        ],
      },
    ]);
    expect(JSON.parse(readFileSync(setModelLog, "utf8"))).toEqual([
      "model-beta",
      "model-lite",
      "model-alpha",
    ]);
  });

  it("handles ACP elicitation forms (elicitation/create and legacy _session/elicitation) with numeric qN sorting, _other folding, and cancel envelopes", async () => {
    const dir = makeTempDir();
    const responsesLog = join(dir, "elicitation-responses.json");
    const script = writeMockAcpScript(
      dir,
      "elicitation-mock.mjs",
      `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const responses = [];
let activePromptId;
let pendingKey;
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === undefined && pendingKey) {
    responses.push({ key: pendingKey, result: msg.result });
    writeFileSync(${JSON.stringify(responsesLog)}, JSON.stringify(responses));
    const doneKey = pendingKey;
    pendingKey = undefined;
    if (doneKey !== "cancel-legacy" && activePromptId !== undefined) {
      send({ id: activePromptId, result: { stopReason: "end_turn" } });
      activePromptId = undefined;
    }
    continue;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true } } });
  } else if (method === "authenticate") {
    send({ id, result: {} });
  } else if (method === "session/new" || method === "session/load") {
    send({ id, result: { sessionId: "s-elicit", configOptions: [] } });
  } else if (method === "session/set_model") {
    send({ id, result: {} });
  } else if (method === "session/cancel") {
    if (activePromptId !== undefined) {
      send({ id: activePromptId, result: { stopReason: "cancelled" } });
      activePromptId = undefined;
    }
  } else if (method === "session/prompt") {
    activePromptId = id;
    const text = params.prompt.at(-1).text;
    if (text === "ask-create") {
      pendingKey = "create";
      send({
        id: "elicit-1",
        method: "elicitation/create",
        params: {
          sessionId: "s-elicit",
          mode: "form",
          message: "3 questions",
          requestedSchema: {
            type: "object",
            properties: {
              q1: { type: "string", title: "Which database?", enum: ["Postgres", "SQLite"] },
              q1_other: { type: "string", title: "Other" },
              q10: {
                type: "string",
                title: "Which mode?",
                oneOf: [
                  { const: "fast", title: "Fast mode" },
                  { const: "safe", title: "Safe mode" },
                ],
              },
              q2: {
                type: "array",
                title: "Target platforms?",
                items: { type: "string", enum: ["Web", "iOS"] },
              },
              q2_other: { type: "string", title: "Other" },
            },
          },
        },
      });
    } else if (text === "ask-legacy") {
      pendingKey = "legacy";
      send({
        id: "elicit-2",
        method: "session/elicitation",
        params: {
          sessionId: "s-elicit",
          mode: "form",
          message: "1 question",
          requestedSchema: {
            type: "object",
            properties: {
              q1: { type: "string", title: "Deploy now?", enum: ["Yes", "No"] },
            },
            required: ["q1"],
          },
        },
      });
    } else if (text === "ask-cancel-legacy") {
      pendingKey = "cancel-legacy";
      send({
        id: "elicit-3",
        method: "_session/elicitation",
        params: {
          sessionId: "s-elicit",
          mode: "form",
          message: "1 question",
          requestedSchema: {
            type: "object",
            properties: {
              q1: { type: "string", title: "Continue?", enum: ["Yes", "No"] },
            },
          },
        },
      });
    }
  }
}
`,
    );

    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "gemini"),
    });
    const session = await driver.openSession({
      botId: "tars",
      sessionKey: "s-elicit",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    const events: HarnessEvent[] = [];
    session.events((event) => events.push(event));

    try {
      // 1. Standard elicitation/create: numeric sort q1, q2, q10; _other folded for single & multi-select; flat accept response.
      await session.startTurn({ turnId: "t-create", text: "ask-create" });
      const asked1 = await vi.waitFor(() => {
        const found = events.find(
          (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
            e.type === "question.asked" && e.turnId === "t-create",
        );
        expect(found).toBeDefined();
        return found!;
      });
      expect(asked1.questions).toEqual([
        {
          id: "q1",
          header: "Question 1",
          question: "Which database?",
          options: ["Postgres", "SQLite"],
          multiple: false,
        },
        {
          id: "q2",
          header: "Question 2",
          question: "Target platforms?",
          options: ["Web", "iOS"],
          multiple: true,
        },
        {
          id: "q10",
          header: "Question 3",
          question: "Which mode?",
          options: ["Fast mode", "Safe mode"],
          multiple: false,
        },
      ]);
      await session.answerQuestion(asked1.requestId, {
        q1: "DuckDB",
        q2: JSON.stringify(["Web", "Desktop"]),
        q10: "Fast mode",
      });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "turn.completed" && e.turnId === "t-create")).toBe(
          true,
        ),
      );

      // 2. Legacy session/elicitation: nested accept envelope.
      await session.startTurn({ turnId: "t-legacy", text: "ask-legacy" });
      const asked2 = await vi.waitFor(() => {
        const found = events.find(
          (e): e is Extract<HarnessEvent, { type: "question.asked" }> =>
            e.type === "question.asked" && e.turnId === "t-legacy",
        );
        expect(found).toBeDefined();
        return found!;
      });
      await session.answerQuestion(asked2.requestId, { q1: "Yes" });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "turn.completed" && e.turnId === "t-legacy")).toBe(
          true,
        ),
      );

      // 3. Legacy _session/elicitation interrupted -> nested cancel envelope.
      await session.startTurn({ turnId: "t-cancel", text: "ask-cancel-legacy" });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "question.asked" && e.turnId === "t-cancel")).toBe(
          true,
        ),
      );
      await session.interrupt("t-cancel");
      await vi.waitFor(() => {
        const recorded = JSON.parse(readFileSync(responsesLog, "utf8")) as Array<{
          key: string;
          result: unknown;
        }>;
        expect(recorded).toHaveLength(3);
      });

      const recorded = JSON.parse(readFileSync(responsesLog, "utf8")) as Array<{
        key: string;
        result: unknown;
      }>;
      expect(recorded).toEqual([
        {
          key: "create",
          result: {
            action: "accept",
            content: {
              q1_other: "DuckDB",
              q2: ["Web"],
              q2_other: "Desktop",
              q10: "fast",
            },
          },
        },
        {
          key: "legacy",
          result: {
            action: {
              action: "accept",
              content: { q1: "Yes" },
            },
          },
        },
        {
          key: "cancel-legacy",
          result: {
            action: { action: "cancel" },
          },
        },
      ]);
    } finally {
      await session.close();
    }
  });

  it("keeps all advertised models when one model switch times out during listModels", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-agy-probe-timeout-"));
    dirs.push(dir);
    const script = join(dir, "mock-agy.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("agy 1.5.28\\n");
  process.exit(0);
}
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "oauth-personal" }] } });
  } else if (msg.method === "authenticate") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({
      id: msg.id,
      result: {
        sessionId: "sess-timeout",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
              { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
  } else if (msg.method === "session/set_model") {
    if (msg.params?.modelId === "gemini-4-carbon") {
      // Intentionally never answer so the per-model switch times out.
      return;
    }
    send({ id: msg.id, result: {} });
  }
});
`,
      "utf8",
    );

    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "profile"),
      probeSwitchTimeoutMs: 250,
    });

    const providers = await driver.listModels();
    expect(providers).toHaveLength(1);
    expect(providers[0]!.authenticated).toBe(true);
    expect(providers[0]!.models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-3.8-flash",
    ]);
    expect(providers[0]!.models[0]!.reasoning?.levels).toEqual(["low", "high"]);
  });

  it("flags a failed respawn after an interrupt as a resume failure and closes the session so the coordinator recovers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-agy-respawn-fail-"));
    dirs.push(dir);
    const script = join(dir, "mock-agy.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("agy 1.5.28\\n");
  process.exit(0);
}
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let activePromptId = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "oauth-personal" }] } });
  } else if (msg.method === "authenticate") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "sess-ephemeral", configOptions: [] } });
  } else if (msg.method === "session/set_model") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/resume" || msg.method === "session/load") {
    send({ id: msg.id, error: { code: -32001, message: "session not found" } });
  } else if (msg.method === "session/prompt") {
    activePromptId = msg.id;
  } else if (msg.method === "session/cancel") {
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ id, result: { stopReason: "cancelled" } });
    }
  }
});
`,
      "utf8",
    );

    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "profile"),
    });
    const session = await driver.openSession({
      botId: "bot-1",
      sessionKey: "sess-respawn-fail",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    const events: HarnessEvent[] = [];
    session.events((event) => events.push(event));

    try {
      await session.startTurn({ turnId: "t1", text: "hi" });
      await session.interrupt("t1");
      await vi.waitFor(() =>
        expect(
          events.some((e) => e.type === "turn.completed" && e.stopReason === "interrupted"),
        ).toBe(true),
      );
      expect(events.some((e) => e.type === "session.closed")).toBe(false);

      // The next turn respawns via session/resume, which fails before any output. The turn fails
      // as a resume failure (the turn engine retries on a fresh session with history), then the
      // session closes so the coordinator retires the slot.
      await session.startTurn({ turnId: "t2", text: "after interrupt" });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.closed")).toBe(true));
      expect(events.slice(-2)).toEqual([
        {
          type: "turn.failed",
          turnId: "t2",
          message: "session not found",
          resumeFailed: true,
        },
        { type: "session.closed", reason: "session not found", unexpected: true },
      ]);
    } finally {
      await session.close();
    }
  });

  it("does not call a respawn that fails before the resume request a resume failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-agy-respawn-sign-in-"));
    dirs.push(dir);
    const script = join(dir, "mock-agy-sign-in.mjs");
    writeFileSync(
      script,
      `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("agy 1.5.28\\n");
  process.exit(0);
}
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let activePromptId = null;
// Every process after the first is refused at initialize, before any resume request.
const marker = ${JSON.stringify(join(dir, "started"))};
const respawn = existsSync(marker);
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize" && respawn) {
    send({ id: msg.id, error: { code: -32000, message: "service unavailable" } });
  } else if (msg.method === "initialize") {
    writeFileSync(marker, "1");
    send({ id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "oauth-personal" }] } });
  } else if (msg.method === "authenticate") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "sess-ephemeral", configOptions: [] } });
  } else if (msg.method === "session/set_model") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/resume" || msg.method === "session/load") {
    send({ id: msg.id, error: { code: -32001, message: "session not found" } });
  } else if (msg.method === "session/prompt") {
    activePromptId = msg.id;
  } else if (msg.method === "session/cancel") {
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ id, result: { stopReason: "cancelled" } });
    }
  }
});
`,
      "utf8",
    );

    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "profile"),
    });
    const session = await driver.openSession({
      botId: "bot-1",
      sessionKey: "sess-respawn-fail",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    const events: HarnessEvent[] = [];
    session.events((event) => events.push(event));

    try {
      await session.startTurn({ turnId: "t1", text: "hi" });
      await session.interrupt("t1");
      await vi.waitFor(() =>
        expect(
          events.some((e) => e.type === "turn.completed" && e.stopReason === "interrupted"),
        ).toBe(true),
      );
      expect(events.some((e) => e.type === "session.closed")).toBe(false);

      // The provider session is still good, so nothing may drop its ID.
      await session.startTurn({ turnId: "t2", text: "after interrupt" });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.closed")).toBe(true));
      expect(events.slice(-2)).toEqual([
        {
          type: "turn.failed",
          turnId: "t2",
          message: "service unavailable",
        },
        { type: "session.closed", reason: "service unavailable", unexpected: true },
      ]);
    } finally {
      await session.close();
    }
  });

  it("keeps a stale respawn failure from an interrupted turn away from the next turn and never respawns twice at once", async () => {
    const dir = makeTempDir();
    const counter = join(dir, "resume-count.txt");
    const inflight = join(dir, "resume-inflight");
    const overlap = join(dir, "resume-overlap");
    const prompts = join(dir, "prompt-count.txt");
    writeFileSync(counter, "0");
    const script = writeMockAcpScript(
      dir,
      "stale-respawn.mjs",
      `
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let activePromptId = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "oauth-personal" }] } });
  } else if (msg.method === "authenticate") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "sess-x", configOptions: [] } });
  } else if (msg.method === "session/set_model") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/resume") {
    if (existsSync(${JSON.stringify(inflight)})) writeFileSync(${JSON.stringify(overlap)}, "1");
    writeFileSync(${JSON.stringify(inflight)}, "1");
    const n = Number(readFileSync(${JSON.stringify(counter)}, "utf8")) + 1;
    writeFileSync(${JSON.stringify(counter)}, String(n));
    const reply = (body) => {
      rmSync(${JSON.stringify(inflight)}, { force: true });
      send({ id: msg.id, ...body });
    };
    // The first respawn is slow and fails; later respawns succeed at once.
    if (n === 1) setTimeout(() => reply({ error: { code: -32001, message: "transient resume failure" } }), 400);
    else reply({ result: { configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    activePromptId = msg.id;
    appendFileSync(${JSON.stringify(prompts)}, "p");
  } else if (msg.method === "session/cancel") {
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ id, result: { stopReason: "cancelled" } });
    }
  }
});
`,
    );
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "profile"),
    });
    const session = await driver.openSession({
      botId: "bot-1",
      sessionKey: "sess-stale",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    const events: HarnessEvent[] = [];
    session.events((event) => events.push(event));
    try {
      // t1 runs and is stopped: the driver recycles the process.
      await session.startTurn({ turnId: "t1", text: "hi" });
      await session.interrupt("t1");
      // t2 starts a respawn, and the user stops it before the respawn finishes.
      const t2 = session.startTurn({ turnId: "t2", text: "second" });
      await session.interrupt("t2");
      // t3 starts while t2's respawn is still in flight.
      await session.startTurn({ turnId: "t3", text: "third" });
      await t2;
      // Done once t3's own respawn has resumed and its prompt has reached the new process.
      await vi.waitFor(() => expect(readFileSync(prompts, "utf8")).toBe("pp"));
      expect(events.filter((e) => e.type === "turn.failed")).toEqual([]);
      expect(events.filter((e) => e.type === "session.closed")).toEqual([]);
      // t3 waited for t2's respawn, then retried once on its own: two resumes, never overlapping.
      expect(readFileSync(counter, "utf8")).toBe("2");
      expect(existsSync(overlap)).toBe(false);
      // t3's prompt reached the respawned process: stopping it completes as interrupted.
      await session.interrupt("t3");
      expect(events).toContainEqual({
        type: "turn.completed",
        turnId: "t3",
        text: "",
        stopReason: "interrupted",
      });
    } finally {
      await session.close();
    }
  });

  it("waits for a recycled process to exit before respawning so its late log lines never count against the next turn", async () => {
    const dir = makeTempDir();
    const pidLog = join(dir, "late-log-pids.txt");
    const script = writeMockAcpScript(
      dir,
      "late-log.mjs",
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(pidLog)}, process.pid + "\\n");
const logFile = process.argv[process.argv.indexOf("--log-file") + 1];
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
// Ignore SIGTERM and keep writing to the shared log after stdin EOF, like a slow agy shutdown.
process.on("SIGTERM", () => undefined);
process.stdin.on("end", () => {
  setTimeout(() => {
    appendFileSync(
      logFile,
      "I1127 23:05:42.162535 207 run.go:308] Run: attempt 2 failed (transport error (ResourceExhausted, HTTP 429): RESOURCE_EXHAUSTED (code 429)), retrying in 7.5s\\n",
    );
  }, 175);
  setInterval(() => undefined, 1000);
});
let promptId = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "s-late-log", configOptions: [] } });
  } else if (method === "session/resume" || method === "session/set_model") {
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    promptId = id;
    if (params.prompt.at(-1).text === "slow") {
      setTimeout(() => {
        send({ method: "session/update", params: { sessionId: "s-late-log", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fresh answer" } } } });
        send({ id, result: { stopReason: "end_turn" } });
      }, 350);
    }
  } else if (method === "session/cancel") {
    if (promptId !== null) send({ id: promptId, result: { stopReason: "cancelled" } });
    promptId = null;
  } else if (id !== undefined) {
    send({ id, result: {} });
  }
});
`,
    );
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir: join(dir, "gemini"),
      maxRateLimitRetries: 2,
      logPollIntervalMs: 20,
    });
    const session = await driver.openSession({
      botId: "tars",
      sessionKey: "s-late-log",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    const events: HarnessEvent[] = [];
    session.events((event) => events.push(event));
    try {
      await session.startTurn({ turnId: "t1", text: "stop-me" });
      await session.interrupt("t1");
      const firstPid = Number(readFileSync(pidLog, "utf8").trim().split("\n")[0]);
      await session.startTurn({ turnId: "t2", text: "slow" });
      // The respawned process started only after the recycled one was gone.
      expect(isPidAlive(firstPid)).toBe(false);
      await vi.waitFor(
        () =>
          expect(
            events.some(
              (e) => (e.type === "turn.completed" || e.type === "turn.failed") && e.turnId === "t2",
            ),
          ).toBe(true),
        { timeout: 3_000 },
      );
      expect(events.filter((e) => e.type === "turn.failed")).toEqual([]);
      expect(events).toContainEqual({
        type: "turn.completed",
        turnId: "t2",
        text: "Fresh answer",
        stopReason: "end_turn",
      });
    } finally {
      await session.close();
    }
  });

  it("never runs the silent-reply check while a question is pending, even after a late usage_update", async () => {
    const dir = makeTempDir();
    const geminiDir = join(dir, "gemini");
    const convDir = join(geminiDir, "antigravity-acp", "conversations");
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, "s-question.db");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
    );
    db.close();
    const script = writeMockAcpScript(
      dir,
      "question-usage.mjs",
      `
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
const finalStep = Buffer.from(${JSON.stringify(Buffer.from(encodePlannerStep(false)).toString("base64"))}, "base64");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const upd = (update) => send({ method: "session/update", params: { sessionId: "s-question", update } });
let promptId = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "s-question", configOptions: [] } });
  } else if (msg.method === "session/set_model") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    db.prepare("INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (0, 15, 3, 0, ?)").run(finalStep);
    db.close();
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Which pasture?" } });
    send({
      id: "perm-1",
      method: "session/request_permission",
      params: {
        sessionId: "s-question",
        toolCall: { toolCallId: "interaction_1", title: "Which pasture should I check?" },
        options: [
          { optionId: "north", name: "North", kind: "allow_once" },
          { optionId: "south", name: "South", kind: "allow_once" },
        ],
      },
    });
    upd({ sessionUpdate: "usage_update", used: 500, size: 100000 });
  } else if (msg.method === "authenticate") {
    send({ id: msg.id, result: {} });
  } else if (msg.id === "perm-1") {
    const picked = msg.result?.outcome?.optionId ?? "cancelled";
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " Checking " + picked + "." } });
    send({ id: promptId, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [script],
      geminiDir,
      unsettledReplyVerifyGraceMs: 30,
    });
    const session = await driver.openSession({
      botId: "tars",
      sessionKey: "s-question",
      cwd: dir,
      model: "gemini-4-neon",
      fullPermissions: true,
    });
    const events: HarnessEvent[] = [];
    session.events((event) => events.push(event));
    try {
      await session.startTurn({ turnId: "t-q", text: "check the pasture" });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "usage.reported" && e.turnId === "t-q")).toBe(true),
      );
      const asked = events.find((e) => e.type === "question.asked");
      expect(asked).toMatchObject({ type: "question.asked", turnId: "t-q" });
      // Well past the silent-reply grace window: the question must still be open.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(events.filter((e) => e.type === "turn.completed" || e.type === "turn.failed")).toEqual(
        [],
      );
      await session.answerQuestion(
        (asked as Extract<HarnessEvent, { type: "question.asked" }>).requestId,
        { interaction_1: "North" },
      );
      await vi.waitFor(() =>
        expect(events).toContainEqual({
          type: "turn.completed",
          turnId: "t-q",
          text: "Which pasture? Checking north.",
          stopReason: "end_turn",
        }),
      );
    } finally {
      await session.close();
    }
  });

  it("emits overwrite-mode ACP usage_update and final result.usage", async () => {
    const dir = makeTempDir();
    const mockScript = writeMockAcpScript(
      dir,
      "mock-acp-usage.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (msg.method === "authenticate") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } });
  } else if (msg.method === "session/set_model" || msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "usage_update", inputTokens: 100, outputTokens: 20, used: 120, size: 500000 } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "usage_update", inputTokens: 150, outputTokens: 30, used: 270, size: 500000 } },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 250, outputTokens: 50 } },
    });
  }
});
`,
    );

    const agy = createAntigravityDriver({
      command: process.execPath,
      args: [mockScript],
      geminiDir: join(dir, "gemini"),
      maxRateLimitRetries: 0,
    });
    const session = await agy.openSession({
      botId: "b",
      sessionKey: "s-agy",
      cwd: dir,
      model: "",
      fullPermissions: true,
    });
    try {
      const events: HarnessEvent[] = [];
      session.events((e) => events.push(e));
      await session.startTurn({ turnId: "t-agy", text: "go" });
      await vi.waitFor(() => expect(events.some((e) => e.type === "turn.completed")).toBe(true));
      expect(events.filter((e) => e.type === "usage.reported")).toEqual([
        {
          type: "usage.reported",
          turnId: "t-agy",
          inputTokens: 100,
          outputTokens: 20,
          contextTokens: 120,
          contextWindow: 500_000,
        },
        {
          type: "usage.reported",
          turnId: "t-agy",
          inputTokens: 150,
          outputTokens: 30,
          contextTokens: 270,
          contextWindow: 500_000,
        },
        {
          type: "usage.reported",
          turnId: "t-agy",
          inputTokens: 250,
          outputTokens: 50,
        },
      ]);
    } finally {
      await session.close();
    }
  });
});
