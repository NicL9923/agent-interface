// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  codexDefaultReasoningEffortOverride,
  codexEffort,
  codexMessageResetAt,
  codexServiceTier,
  createCodexDriver,
  type CodexModelProvider,
} from "../src/server/harness/codex-driver.js";
import type {
  HarnessDriver,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
} from "../src/server/harness/driver.js";
import {
  MAX_CONSECUTIVE_STRAY_LINES,
  openJsonRpcStdio,
} from "../src/server/harness/json-rpc-stdio.js";

const fixture = fileURLToPath(new URL("./fixtures/harness/codex-mock-server.mjs", import.meta.url));
const cwd = resolve(fileURLToPath(new URL("..", import.meta.url)));
const launches = {
  command: process.execPath,
  args: [fixture, "app-server"],
  versionArgs: [fixture, "--version"],
  requestTimeoutMs: 2_000,
};

const spec: HarnessSessionSpec = {
  botId: "mock-bot",
  sessionKey: "logical-session",
  cwd,
  osUser: userInfo().username,
  model: "gpt-6-sol",
  provider: "codex",
  reasoning: "high",
  speed: "normal",
  systemPrompt: "Follow instructions",
  env: { CODEX_MOCK_SESSION_ENV: "session override" },
  fullPermissions: false,
};

function driver(scenario: string) {
  return createCodexDriver({
    ...launches,
    env: { CODEX_MOCK_SCENARIO: scenario, CODEX_MOCK_SESSION_ENV: "driver setting" },
  });
}

const cleanup: (() => Promise<void>)[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createInlineMockDriver(scriptSource: string, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codex-inline-mock-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "mock-server.mjs");
  writeFileSync(scriptPath, scriptSource, "utf8");
  return {
    dir,
    scriptPath,
    driver: createCodexDriver({
      command: process.execPath,
      args: [scriptPath, "app-server"],
      versionArgs: [scriptPath, "--version"],
      requestTimeoutMs: 2_000,
      env: extraEnv,
    }),
  };
}

async function open(harness: HarnessDriver, overrides: Partial<HarnessSessionSpec> = {}) {
  const session = await harness.openSession({ ...spec, ...overrides });
  cleanup.push(() => session.close());
  return session;
}

function observe(session: HarnessSession) {
  const events: HarnessEvent[] = [];
  session.events((event) => events.push(event));
  return {
    events,
    wait: async <T extends HarnessEvent["type"]>(type: T) => {
      const find = () =>
        events.find((event): event is Extract<HarnessEvent, { type: T }> => event.type === type);
      await expect.poll(find).toBeDefined();
      return find()!;
    },
  };
}

describe("Codex app-server HarnessDriver", () => {
  it("probes the executable and bounds a hung version check", async () => {
    await expect(driver("turn").probe()).resolves.toEqual({
      available: true,
      version: "0.171.0-alpha.1",
    });
    await expect(createCodexDriver({ command: "/nonexistent/codex-cli" }).probe()).resolves.toEqual(
      {
        available: false,
        reason: "Codex executable was not found",
      },
    );
    const hung = createCodexDriver({
      ...launches,
      probeTimeoutMs: 100,
      env: { CODEX_MOCK_SCENARIO: "hanging-version" },
    });
    await expect(hung.probe()).resolves.toEqual({
      available: false,
      reason: "Codex version probe did not finish",
    });
  });

  it("lists visible models across pages with reasoning, speed and login metadata", async () => {
    const [catalog] = await driver("catalog").listModels();
    expect(catalog).toMatchObject({
      id: "codex",
      name: "Codex",
      authenticated: true,
      models: [
        {
          id: "gpt-6-sol",
          name: "GPT-6 Sol",
          available: true,
          supportedReasoningEfforts: ["low", "high"],
          defaultReasoningEffort: "low",
          defaultServiceTier: "priority",
          serviceTiers: [
            { id: "default", name: "Standard" },
            { id: "priority", name: "Fast", description: "Higher priority" },
          ],
        },
        {
          id: "old-catalog-model",
          defaultServiceTier: "default",
          serviceTiers: [{ id: "default" }, { id: "fast" }],
        },
      ],
    });
    // The shared catalog shape: Codex tier IDs become WildBots speeds, efforts become levels.
    expect(catalog.models[0]).toMatchObject({
      reasoning: { levels: ["low", "high"], default: "low" },
      speeds: { tiers: ["normal", "fast"], default: "fast" },
    });
    expect(catalog.models[1]).toMatchObject({
      speeds: { tiers: ["normal", "fast"], default: "normal" },
    });
    expect(catalog.models[1]).not.toHaveProperty("reasoning");
    expect(catalog.warning).toBeUndefined();
    const [signedOut] = await driver("signed-out").listModels();
    expect(signedOut.authenticated).toBe(false);
    expect(signedOut.warning).toBe("Sign in to Codex with ChatGPT or connect an OpenAI API key.");
    expect(signedOut.models.every((model) => !model.available)).toBe(true);
    await expect(driver("bad-cursor").listModels()).rejects.toThrow("repeated a model list cursor");
  });

  it("caches authenticated model lists for modelCacheTtlMs and dedupes concurrent calls", async () => {
    let clock = 1_000;
    const cached = createCodexDriver({
      ...launches,
      env: { CODEX_MOCK_SCENARIO: "catalog", CODEX_MOCK_SESSION_ENV: "driver setting" },
      modelCacheTtlMs: 300_000,
      now: () => clock,
    });
    const [first, concurrent] = await Promise.all([cached.listModels(), cached.listModels()]);
    expect(concurrent).toBe(first);
    clock += 299_999;
    expect(await cached.listModels()).toBe(first);
    clock += 1;
    const refreshed = await cached.listModels();
    expect(refreshed).not.toBe(first);
    expect(refreshed).toEqual(first);

    // Unauthenticated catalogs are not cached.
    const signedOut = createCodexDriver({
      ...launches,
      env: { CODEX_MOCK_SCENARIO: "signed-out" },
      modelCacheTtlMs: 300_000,
      now: () => clock,
    });
    const firstSignedOut = await signedOut.listModels();
    const secondSignedOut = await signedOut.listModels();
    expect(secondSignedOut).not.toBe(firstSignedOut);
  });

  it("resumes the specified thread and closes once on explicit teardown", async () => {
    const session = await open(driver("resume"), { resumeSessionId: "codex-thread" });
    const { events } = observe(session);
    expect(session.id).toBe("logical-session");
    expect(session.providerSessionId).toBe("codex-thread");
    expect(events).toEqual([{ type: "session.ready", providerSessionId: "codex-thread" }]);
    await Promise.all([session.close(), session.close()]);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: "session.closed", unexpected: false });
    await expect(open(driver("wrong-resume"), { resumeSessionId: "codex-thread" })).rejects.toThrow(
      "did not return the requested thread",
    );
  });

  it("rejects a mismatched Unix owner and invalid MCP config", async () => {
    await expect(open(driver("turn"), { osUser: "another-user" })).rejects.toThrow(
      "session's Unix account",
    );
    await expect(
      open(driver("turn"), { mcpServers: [{ name: "missing-command", transport: "stdio" }] }),
    ).rejects.toThrow("requires a name and a command or URL");
  });

  it("streams a turn, accepts scoped approvals, steers and answers the provider's question", async () => {
    const session = await open(driver("turn"), {
      fullPermissions: true,
      speed: "priority",
      mcpServers: [
        {
          name: "local",
          transport: "stdio",
          command: "mcp-tool",
          args: ["--demo"],
          env: { NAME: "value" },
        },
        {
          name: "remote",
          transport: "http",
          url: "https://example.invalid/mcp",
          headers: { Authorization: "example" },
        },
      ],
    });
    const { events, wait } = observe(session);
    await session.startTurn({
      turnId: "local-turn",
      text: "Ask a question",
      attachments: [
        { id: "image", name: "picture.png", mime: "image/png", path: "/safe/picture.png" },
        { id: "file", name: "notes.txt", mime: "text/plain", path: "/safe/notes.txt" },
      ],
    });
    expect(events.slice(0, 5)).toEqual([
      { type: "session.ready", providerSessionId: "codex-thread" },
      { type: "turn.started", turnId: "local-turn" },
      { type: "reasoning.delta", turnId: "local-turn", delta: "Checking " },
      { type: "reasoning.delta", turnId: "local-turn", delta: "the details" },
      { type: "text.delta", turnId: "local-turn", delta: "Hello 🐈" },
    ]);
    expect(events.filter((event) => event.type.startsWith("tool."))).toMatchObject([
      { type: "tool.started", callId: "cmd", name: "commandExecution", arguments: "echo hello" },
      { type: "tool.completed", callId: "cmd", output: "hello\n" },
      { type: "tool.started", callId: "file", name: "fileChange" },
      { type: "tool.completed", callId: "file", error: "Codex tool failed" },
      { type: "tool.started", callId: "mcp", name: "local/lookup", arguments: '{"value":10}' },
      {
        type: "tool.completed",
        callId: "mcp",
        output: '{"content":[{"type":"text","text":"found"}]}',
      },
    ]);
    expect(await wait("usage.reported")).toEqual({
      type: "usage.reported",
      turnId: "local-turn",
      inputTokens: 11,
      outputTokens: 7,
      contextTokens: 18,
      contextWindow: 100_000,
    });
    await expect(session.startTurn({ turnId: "other", text: "Too soon" })).rejects.toThrow(
      "already active",
    );
    await session.steer?.({ turnId: "queued-message", text: "Steer now" });
    const question = await wait("question.asked");
    expect(question).toMatchObject({
      turnId: "local-turn",
      title: "Color",
      prompt: "Which color?\nWhat note?",
      questions: [
        { id: "color", header: "Color", question: "Which color?", options: ["Blue", "Red"] },
        { id: "note", header: "Note", question: "What note?" },
      ],
    });
    await session.answerQuestion(question.requestId, { color: "Blue", note: "Keep going" });
    await expect(session.answerQuestion(question.requestId, {})).rejects.toThrow(
      "No pending Codex question",
    );
    expect(await wait("turn.completed")).toEqual({
      type: "turn.completed",
      turnId: "local-turn",
      text: "Hello 🐈!",
      stopReason: "end_turn",
    });
  });

  it("interrupts only the active turn, cancels its question and reports a later failure once", async () => {
    const session = await open(driver("interrupt"));
    const { events, wait } = observe(session);
    await session.startTurn({ turnId: "first", text: "Run" });
    const question = await wait("question.asked");
    await session.interrupt("stale-turn");
    expect(events.some((event) => event.type === "turn.completed")).toBe(false);
    await session.interrupt();
    expect(await wait("turn.completed")).toMatchObject({
      turnId: "first",
      stopReason: "interrupted",
    });
    await expect(session.answerQuestion(question.requestId, { color: "Blue" })).rejects.toThrow(
      "No pending Codex question",
    );
    await expect(session.steer?.({ turnId: "queued-message", text: "Too late" })).rejects.toThrow(
      "No active Codex turn",
    );
    await session.startTurn({ turnId: "second", text: "Fail" });
    expect(await wait("turn.failed")).toEqual({
      type: "turn.failed",
      turnId: "second",
      message: "model failed",
    });
    expect(
      events.filter((event) => event.type === "turn.started").map((event) => event.turnId),
    ).toEqual(["first", "second"]);
    expect(events.filter((event) => event.type === "turn.failed")).toHaveLength(1);
  });

  it("rejects an in-flight RPC on process exit and reports a sanitized unexpected close", async () => {
    const session = await open(driver("crash"));
    const { events, wait } = observe(session);
    await session.startTurn({ turnId: "first", text: "Run" });
    await expect(session.steer?.({ turnId: "queued-message", text: "Crash" })).rejects.toThrow(
      "exited with code 1 (captured 8192 stderr bytes)",
    );
    const closed = await wait("session.closed");
    expect(closed).toMatchObject({ unexpected: true });
    expect(closed.reason).not.toContain("private prompt");
    await session.close();
    expect(events.filter((event) => event.type === "session.closed")).toEqual([closed]);
  });

  it.each([
    ["unconfirmed-start", "turn/start timed out"],
    ["unannounced-start", "did not report that the turn started"],
  ])("closes a session with an incomplete turn start (%s)", async (scenario, error) => {
    const session = await open(
      createCodexDriver({
        ...launches,
        requestTimeoutMs: 500,
        env: { CODEX_MOCK_SCENARIO: scenario },
      }),
    );
    const { wait } = observe(session);
    await expect(session.startTurn({ turnId: "unconfirmed", text: "Run" })).rejects.toThrow(error);
    expect(await wait("session.closed")).toEqual({
      type: "session.closed",
      unexpected: true,
      reason: "Could not confirm Codex turn start",
    });
  });

  it("accumulates multi-request token usage within a single turn and ignores duplicate total snapshots", async () => {
    const session = await open(driver("multi-usage"));
    const { events, wait } = observe(session);
    await session.startTurn({ turnId: "multi-turn", text: "Run two steps" });
    expect(await wait("turn.completed")).toEqual({
      type: "turn.completed",
      turnId: "multi-turn",
      text: "Multi-step done",
      stopReason: "end_turn",
    });
    expect(events.filter((event) => event.type === "usage.reported")).toEqual([
      {
        type: "usage.reported",
        turnId: "multi-turn",
        inputTokens: 11,
        outputTokens: 7,
        contextTokens: 18,
        contextWindow: 100_000,
      },
      {
        type: "usage.reported",
        turnId: "multi-turn",
        inputTokens: 36,
        outputTokens: 20,
        contextTokens: 43,
        contextWindow: 100_000,
      },
    ]);
  });
});

describe("Codex accounts", () => {
  let scratch: string;
  const records = () =>
    readFileSync(join(scratch, "record.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const accountDriver = (scenario: string, home = "") =>
    createCodexDriver({
      ...launches,
      env: {
        CODEX_MOCK_SCENARIO: scenario,
        CODEX_MOCK_SESSION_ENV: "session override",
        CODEX_MOCK_RECORD: join(scratch, "record.jsonl"),
        CODEX_MOCK_EXPECT_HOME: home,
        // A host key a ChatGPT sign-in must never inherit.
        OPENAI_API_KEY: "host-key-would-bill-the-api",
      },
    });

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "codex-accounts-"));
  });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  it("signs in with a device code in the account's own Codex home and reports the account", async () => {
    const home = join(scratch, "codex");
    const codex = accountDriver("login", home);
    const ctx = {
      cacheKey: "acct-1",
      env: { CODEX_HOME: home },
      unsetEnv: ["OPENAI_API_KEY"],
    };
    await expect(codex.auth?.status?.(ctx)).resolves.toMatchObject({
      state: "signed_out",
    });
    const flow = await codex.auth!.startLogin!(ctx);
    expect(flow).toMatchObject({
      kind: "device_code",
      url: "https://auth.openai.com/codex/device",
      userCode: "WILD-1234",
    });
    if (flow.kind !== "device_code") throw new Error("Expected a device code");
    await expect(flow.completion).resolves.toEqual({
      state: "connected",
      accountLabel: "sam@example.net",
    });
  });

  it("reports a denied device sign-in and cancels a pending one", async () => {
    const denied = await accountDriver("login-fail").auth!.startLogin!({});
    if (denied.kind !== "device_code") throw new Error("Expected a device code");
    await expect(denied.completion).rejects.toThrow("The code was denied.");
    const pending = await accountDriver("turn").auth!.startLogin!({});
    if (pending.kind !== "device_code") throw new Error("Expected a device code");
    await pending.cancel();
    await expect(pending.completion).rejects.toThrow("cancelled");
  });

  it("bills an OpenAI API key through the API-key provider, never the ChatGPT login", async () => {
    const codex = accountDriver("api-key");
    const ctx = {
      cacheKey: "key",
      env: { OPENAI_API_KEY: "sk-synthetic-openai-key" },
    };
    const [catalog] = await codex.listModels(ctx);
    expect(catalog.authenticated).toBe(true);
    await expect(codex.auth?.status?.(ctx)).resolves.toEqual({
      state: "connected",
      accountLabel: "API key",
    });
    await open(codex, {
      env: { OPENAI_API_KEY: "sk-synthetic-openai-key" },
      provider: "openai",
    });
    // A ChatGPT session strips the host key and keeps the stock provider and args.
    await open(accountDriver("api-key"), {
      provider: "codex",
      env: { CODEX_HOME: join(scratch, "codex") },
      unsetEnv: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    });
    expect(records()).toEqual([
      expect.objectContaining({
        apiKeyProvider: true,
        modelProvider: "openai-api",
        openaiKey: "sk-synthetic-openai-key",
      }),
      expect.objectContaining({
        apiKeyProvider: false,
        modelProvider: null,
        openaiKey: null,
      }),
    ]);
  });

  it("maps fast and ultrafast onto the model's fast tier and falls back to catalog default effort", async () => {
    const codex = accountDriver("clamped");
    await codex.listModels();
    // gpt-6-sol offers low and high effort (default low) and serves Fast as its priority tier.
    await open(codex, { reasoning: "xhigh", speed: "fast" });
    await open(codex, { reasoning: "high", speed: "ultrafast" });
    await open(codex, { reasoning: "high", speed: "flex" });
    expect(records()).toEqual([
      expect.objectContaining({ effort: "low", serviceTier: "priority" }),
      expect.objectContaining({ effort: "high", serviceTier: "priority" }),
      expect.objectContaining({ effort: "high", serviceTier: null }),
    ]);
  });

  it("caches catalogs per account and invalidates one account at a time", async () => {
    const codex = createCodexDriver({
      ...launches,
      env: { CODEX_MOCK_SCENARIO: "catalog" },
      modelCacheTtlMs: 300_000,
      now: () => 1_000,
    });
    const host = await codex.listModels();
    const account = await codex.listModels({ cacheKey: "acct-1" });
    expect(account).not.toBe(host);
    expect(await codex.listModels({ cacheKey: "acct-1" })).toBe(account);
    codex.invalidateModels?.("acct-1");
    expect(await codex.listModels({ cacheKey: "acct-1" })).not.toBe(account);
    expect(await codex.listModels()).toBe(host);
  });
});

describe("Codex harness updates (t3code parity)", () => {
  type CodexModel = CodexModelProvider["models"][number];

  function makeModel(overrides: Partial<CodexModel> = {}): CodexModel {
    return {
      id: "gpt-6-sol",
      name: "GPT-6 Sol",
      available: true,
      supportedReasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "low",
      serviceTiers: [
        { id: "default", name: "Standard" },
        { id: "priority", name: "Fast" },
      ],
      defaultServiceTier: "default",
      ...overrides,
    };
  }

  it("computes multi-step token deltas from thread total, handles counter regression, and isolates late finished-turn updates", async () => {
    const mockScript = `
import { createInterface } from "node:readline";
const threadId = "codex-delta-thread";
let turnNumber = 0;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const notify = (method, params) => send({ method, params: { threadId, ...params } });
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { userAgent: "codex/0.171.0" } });
  } else if (method === "thread/start") {
    notify("thread/started", { thread: { id: threadId } });
    send({ id, result: { thread: { id: threadId } } });
  } else if (method === "turn/start") {
    const turnId = "provider-turn-" + (++turnNumber);
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    notify("turn/started", { turn: { id: turnId, status: "inProgress" } });
    if (turnNumber === 1) {
      // Step 1: no baseline yet -> falls back to last (100, 20) and sets baseline (100, 20).
      notify("thread/tokenUsage/updated", {
        turnId,
        tokenUsage: {
          last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          total: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          modelContextWindow: 200_000,
        },
      });
      // Duplicate total snapshot -> delta 0, suppressed.
      notify("thread/tokenUsage/updated", {
        turnId,
        tokenUsage: {
          last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          total: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          modelContextWindow: 200_000,
        },
      });
      // Step 2: total advances by (160, 35) even though last only shows (90, 15).
      notify("thread/tokenUsage/updated", {
        turnId,
        tokenUsage: {
          last: { inputTokens: 90, outputTokens: 15, totalTokens: 150 },
          total: { inputTokens: 260, outputTokens: 55, totalTokens: 315 },
          modelContextWindow: 200_000,
        },
      });
      notify("turn/completed", { turn: { id: turnId, status: "completed", items: [] } });
      // Late update for finished turn 1 while idle -> must advance baseline to (300, 70) without emitting.
      notify("thread/tokenUsage/updated", {
        turnId,
        tokenUsage: {
          last: { inputTokens: 40, outputTokens: 15, totalTokens: 170 },
          total: { inputTokens: 300, outputTokens: 70, totalTokens: 370 },
          modelContextWindow: 200_000,
        },
      });
    } else if (turnNumber === 2) {
      // Late update for finished turn 1 arriving after turn 2 starts -> advances baseline to (320, 75), no emit.
      notify("thread/tokenUsage/updated", {
        turnId: "provider-turn-1",
        tokenUsage: {
          last: { inputTokens: 20, outputTokens: 5, totalTokens: 175 },
          total: { inputTokens: 320, outputTokens: 75, totalTokens: 395 },
          modelContextWindow: 200_000,
        },
      });
      // Turn 2's own update -> delta from (320, 75) is (60, 25), NOT (380 - 260, 100 - 55).
      notify("thread/tokenUsage/updated", {
        turnId,
        tokenUsage: {
          last: { inputTokens: 60, outputTokens: 25, totalTokens: 200 },
          total: { inputTokens: 380, outputTokens: 100, totalTokens: 480 },
          modelContextWindow: 200_000,
        },
      });
      // Counter regression (total drops below baseline) -> falls back to last (40, 10) and resets baseline to (40, 10).
      notify("thread/tokenUsage/updated", {
        turnId,
        tokenUsage: {
          last: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
          total: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
          modelContextWindow: 200_000,
        },
      });
      // Subsequent step after regression uses new baseline (40, 10) -> delta (50, 15).
      notify("thread/tokenUsage/updated", {
        turnId,
        tokenUsage: {
          last: { inputTokens: 30, outputTokens: 5, totalTokens: 90 },
          total: { inputTokens: 90, outputTokens: 25, totalTokens: 115 },
          modelContextWindow: 200_000,
        },
      });
      // Partial regression (totalOut < baseline.outputTokens) -> falls back to last (12, 4) and resets baseline.
      notify("thread/tokenUsage/updated", {
        turnId,
        tokenUsage: {
          last: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
          total: { inputTokens: 120, outputTokens: 10, totalTokens: 130 },
          modelContextWindow: 200_000,
        },
      });
      notify("turn/completed", { turn: { id: turnId, status: "completed", items: [] } });
    }
  }
}
`;
    const { driver: customDriver } = createInlineMockDriver(mockScript);
    const session = await open(customDriver);
    const { events } = observe(session);

    await session.startTurn({ turnId: "turn-1", text: "First" });
    await expect
      .poll(() => events.some((e) => e.type === "turn.completed" && e.turnId === "turn-1"))
      .toBe(true);

    await session.startTurn({ turnId: "turn-2", text: "Second" });
    await expect
      .poll(() => events.some((e) => e.type === "turn.completed" && e.turnId === "turn-2"))
      .toBe(true);

    expect(events.filter((e) => e.type === "usage.reported")).toEqual([
      {
        type: "usage.reported",
        turnId: "turn-1",
        inputTokens: 100,
        outputTokens: 20,
        contextTokens: 120,
        contextWindow: 200_000,
      },
      {
        type: "usage.reported",
        turnId: "turn-1",
        inputTokens: 260,
        outputTokens: 55,
        contextTokens: 150,
        contextWindow: 200_000,
      },
      {
        type: "usage.reported",
        turnId: "turn-2",
        inputTokens: 60,
        outputTokens: 25,
        contextTokens: 200,
        contextWindow: 200_000,
      },
      {
        type: "usage.reported",
        turnId: "turn-2",
        inputTokens: 100,
        outputTokens: 35,
        contextTokens: 50,
        contextWindow: 200_000,
      },
      {
        type: "usage.reported",
        turnId: "turn-2",
        inputTokens: 150,
        outputTokens: 50,
        contextTokens: 90,
        contextWindow: 200_000,
      },
      {
        type: "usage.reported",
        turnId: "turn-2",
        inputTokens: 162,
        outputTokens: 54,
        contextTokens: 16,
        contextWindow: 200_000,
      },
    ]);
  });

  it("unarchives archived threads on thread/resume and retries once", async () => {
    const mockScript = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const mode = process.env.ARCHIVE_MODE;
const logPath = process.env.ARCHIVE_LOG;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let unarchived = false;
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const { id, method, params } = JSON.parse(line);
  if (logPath && method) appendFileSync(logPath, JSON.stringify({ method, params }) + "\\n");
  if (method === "initialize") {
    send({ id, result: { userAgent: "codex/0.171.0" } });
  } else if (method === "thread/resume") {
    if (mode === "non-archived") {
      send({ id, error: { code: -32000, message: "thread not found" } });
    } else if (mode === "still-archived" || !unarchived) {
      const message = mode === "cli-hint"
        ? "Run codex unarchive thr_archived first"
        : "session thr_archived is archived";
      send({ id, error: { code: -32000, message } });
    } else {
      send({ id, result: { thread: { id: params.threadId } } });
    }
  } else if (method === "thread/unarchive") {
    unarchived = true;
    send({ id, result: {} });
  }
}
`;
    const runMode = async (mode: string) => {
      const logDir = mkdtempSync(join(tmpdir(), "codex-archive-log-"));
      tempDirs.push(logDir);
      const logPath = join(logDir, "calls.jsonl");
      const { driver: customDriver } = createInlineMockDriver(mockScript, {
        ARCHIVE_MODE: mode,
        ARCHIVE_LOG: logPath,
      });
      return {
        driver: customDriver,
        calls: () =>
          readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .map(
              (line) => JSON.parse(line) as { method: string; params?: Record<string, unknown> },
            ),
      };
    };

    // 1. "session <id> is archived" -> unarchives and retries once.
    const archived = await runMode("session-archived");
    const session1 = await open(archived.driver, { resumeSessionId: "thr_archived" });
    expect(session1.providerSessionId).toBe("thr_archived");
    expect(archived.calls().map((c) => c.method)).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "thread/unarchive",
      "thread/resume",
    ]);
    expect(archived.calls()[3]?.params).toEqual({ threadId: "thr_archived" });

    // 2. "codex unarchive" hint -> unarchives and retries once.
    const cliHint = await runMode("cli-hint");
    const session2 = await open(cliHint.driver, { resumeSessionId: "thr_archived" });
    expect(session2.providerSessionId).toBe("thr_archived");
    expect(cliHint.calls().map((c) => c.method)).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "thread/unarchive",
      "thread/resume",
    ]);

    // 3. Non-archived error does NOT call thread/unarchive.
    const otherErr = await runMode("non-archived");
    await expect(open(otherErr.driver, { resumeSessionId: "thr_archived" })).rejects.toThrow(
      "thread/resume failed",
    );
    expect(otherErr.calls().map((c) => c.method)).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
    ]);

    // 4. Persistent archived error retries only once.
    const persistent = await runMode("still-archived");
    await expect(open(persistent.driver, { resumeSessionId: "thr_archived" })).rejects.toThrow(
      "thread/resume failed",
    );
    expect(persistent.calls().map((c) => c.method)).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "thread/unarchive",
      "thread/resume",
    ]);
  });

  it("applies catalog default reasoning effort fallback and gpt-6-astra medium override across catalog, thread, and turn", async () => {
    expect(codexDefaultReasoningEffortOverride("gpt-6-astra")).toBe("medium");
    expect(codexDefaultReasoningEffortOverride("gpt-6-astra-2026-04-01")).toBe("medium");
    expect(codexDefaultReasoningEffortOverride("gpt-6-astra@latest")).toBe("medium");
    expect(codexDefaultReasoningEffortOverride("GPT-6-ASTRA")).toBe("medium");
    expect(codexDefaultReasoningEffortOverride("gpt-6-astrax")).toBeUndefined();
    expect(codexDefaultReasoningEffortOverride("gpt-6-sol")).toBeUndefined();

    const astra = makeModel({
      id: "gpt-6-astra",
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "high",
    });
    const astraNoMedium = makeModel({
      id: "gpt-6-astra",
      supportedReasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "high",
    });
    const sol = makeModel({
      id: "gpt-6-sol",
      supportedReasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "low",
    });
    const noDefault = makeModel({
      id: "legacy",
      supportedReasoningEfforts: ["low"],
      defaultReasoningEffort: undefined,
    });

    expect(codexEffort("high", astra)).toBe("high");
    expect(codexEffort(undefined, astra)).toBe("medium");
    expect(codexEffort("xhigh", astra)).toBe("medium");
    expect(codexEffort(undefined, astraNoMedium)).toBe("high");
    expect(codexEffort(undefined, sol)).toBe("low");
    expect(codexEffort("xhigh", sol)).toBe("low");
    expect(codexEffort("xhigh", noDefault)).toBeUndefined();
    expect(codexEffort("high", undefined)).toBe("high");
    expect(codexEffort(undefined, undefined)).toBeUndefined();

    const logDir = mkdtempSync(join(tmpdir(), "codex-astra-log-"));
    tempDirs.push(logDir);
    const logPath = join(logDir, "wire.jsonl");
    const mockScript = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = process.env.WIRE_LOG;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
appendFileSync(logPath, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const { id, method, params } = JSON.parse(line);
  if (method) appendFileSync(logPath, JSON.stringify({ method, params }) + "\\n");
  if (method === "initialize") {
    send({ id, result: { userAgent: "codex/0.171.0" } });
  } else if (method === "account/read") {
    send({ id, result: { requiresOpenaiAuth: false, account: null } });
  } else if (method === "model/list") {
    send({
      id,
      result: {
        data: [
          {
            id: "gpt-6-astra",
            model: "gpt-6-astra",
            displayName: "GPT-6 Astra",
            supportedReasoningEfforts: [
              { reasoningEffort: "low" },
              { reasoningEffort: "medium" },
              { reasoningEffort: "high" },
            ],
            defaultReasoningEffort: "high",
            serviceTiers: [
              { id: "default", name: "Standard" },
              { id: "priority", name: "Fast" },
              { id: "ultrafast", name: "Ultrafast" },
            ],
            defaultServiceTier: "ultrafast",
          },
        ],
        nextCursor: null,
      },
    });
  } else if (method === "thread/start" || method === "thread/resume") {
    const tid = params.threadId ?? "astra-thread";
    send({ id, result: { thread: { id: tid } } });
  } else if (method === "turn/start") {
    const turnId = "astra-turn";
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: params.threadId, turn: { id: turnId } } });
    send({
      method: "turn/completed",
      params: { threadId: params.threadId, turn: { id: turnId, status: "completed", items: [] } },
    });
  }
}
`;
    const { driver: customDriver } = createInlineMockDriver(mockScript, { WIRE_LOG: logPath });
    const [catalog] = await customDriver.listModels();
    expect(catalog.models[0]).toMatchObject({
      id: "gpt-6-astra",
      defaultReasoningEffort: "medium",
      reasoning: { levels: ["low", "medium", "high"], default: "medium" },
      speeds: { tiers: ["normal", "fast", "ultrafast"], default: "ultrafast" },
    });

    // Open fresh session with unset reasoning and ultrafast speed.
    const started = await open(customDriver, {
      model: "gpt-6-astra",
      reasoning: undefined,
      speed: "ultrafast",
    });
    await started.startTurn({ turnId: "t1", text: "Hello" });

    // Resume session with unsupported reasoning -> falls back to "medium" on resume and turn/start.
    const resumed = await open(customDriver, {
      model: "gpt-6-astra",
      resumeSessionId: "astra-thread",
      reasoning: "xhigh",
      speed: "ultrafast",
    });
    await resumed.startTurn({ turnId: "t2", text: "Continue" });

    const entries = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            argv?: string[];
            method?: string;
            params?: Record<string, unknown>;
          },
      );

    // Verify -c thread_unload_delay_secs=0 is passed before app-server.
    const argvs = entries.filter((e) => e.argv).map((e) => e.argv!);
    expect(argvs.length).toBeGreaterThan(0);
    for (const argv of argvs) {
      expect(argv).toEqual(["-c", "thread_unload_delay_secs=0", "app-server"]);
    }

    // Verify optOutNotificationMethods includes turn/diff/updated.
    const initCall = entries.find((e) => e.method === "initialize");
    expect(initCall?.params?.capabilities).toMatchObject({
      experimentalApi: true,
      requestAttestation: false,
      optOutNotificationMethods: ["turn/diff/updated"],
    });

    // Verify resolved effort and ultrafast service tier on thread/start, thread/resume, and turn/start.
    const threadStart = entries.find((e) => e.method === "thread/start");
    expect(threadStart?.params).toMatchObject({
      serviceTier: "ultrafast",
      config: { model_reasoning_effort: "medium" },
    });
    const threadResume = entries.find((e) => e.method === "thread/resume");
    expect(threadResume?.params).toMatchObject({
      serviceTier: "ultrafast",
      config: { model_reasoning_effort: "medium" },
    });
    const turnStarts = entries.filter((e) => e.method === "turn/start");
    expect(turnStarts.map((e) => e.params?.effort)).toEqual(["medium", "medium"]);
  });

  it("preserves ultrafast service tier when supported or unknown and falls back to fast/priority otherwise", () => {
    const withUltrafast = makeModel({
      serviceTiers: [
        { id: "default", name: "Standard" },
        { id: "priority", name: "Fast" },
        { id: "ultrafast", name: "Ultrafast" },
      ],
    });
    const withPriorityOnly = makeModel({
      serviceTiers: [
        { id: "default", name: "Standard" },
        { id: "priority", name: "Fast" },
      ],
    });
    const withFastOnly = makeModel({
      serviceTiers: [
        { id: "default", name: "Standard" },
        { id: "fast", name: "Fast" },
      ],
    });
    const standardOnly = makeModel({
      serviceTiers: [{ id: "default", name: "Standard" }],
    });

    expect(codexServiceTier("ultrafast", undefined)).toBe("ultrafast");
    expect(codexServiceTier("ultrafast", withUltrafast)).toBe("ultrafast");
    expect(codexServiceTier("ultrafast", withPriorityOnly)).toBe("priority");
    expect(codexServiceTier("ultrafast", withFastOnly)).toBe("fast");
    expect(codexServiceTier("ultrafast", standardOnly)).toBeUndefined();
    expect(codexServiceTier("fast", withUltrafast)).toBe("priority");
    expect(codexServiceTier("normal", withUltrafast)).toBe("default");
    expect(codexServiceTier("auto", withUltrafast)).toBeUndefined();
  });

  it("parses Codex Try again at reset timestamps with timezone, DST, and +1 minute rounding", () => {
    const nov11MorningUtc = Date.parse("2026-11-11T12:00:00.000Z");

    // Time-only in UTC: 3:37 PM -> 15:38:00Z.
    expect(
      codexMessageResetAt(
        "You've hit your usage limit. Try again at 3:37 PM.",
        nov11MorningUtc,
        "UTC",
      ),
    ).toBe("2026-11-11T15:38:00.000Z");

    // Time-only in America/Chicago (CST, UTC-6 on Nov 11): 3:37 PM CST -> 21:38:00Z.
    expect(
      codexMessageResetAt(
        "You've hit your usage limit. Try again at 3:37 PM.",
        nov11MorningUtc,
        "America/Chicago",
      ),
    ).toBe("2026-11-11T21:38:00.000Z");

    // Dated timestamp with ordinal suffix in America/Chicago (CST, UTC-6).
    expect(
      codexMessageResetAt(
        "Upgrade to Pro or try again at Nov 11th, 2026 3:37 PM.",
        Date.parse("2026-11-10T18:00:00.000Z"),
        "America/Chicago",
      ),
    ).toBe("2026-11-11T21:38:00.000Z");

    // Dated timestamp in summer DST (America/Chicago CDT, UTC-5) with full month name.
    expect(
      codexMessageResetAt(
        "Try again at July 1st, 2026 9:05 am.",
        Date.parse("2026-07-01T10:00:00.000Z"),
        "America/Chicago",
      ),
    ).toBe("2026-07-01T14:06:00.000Z");

    // Spring-forward DST day in America/Chicago (2026-03-08, CDT UTC-5 at 3:30 AM).
    expect(
      codexMessageResetAt(
        "Try again at Mar 8th, 2026 3:30 AM.",
        Date.parse("2026-03-08T06:00:00.000Z"),
        "America/Chicago",
      ),
    ).toBe("2026-03-08T08:31:00.000Z");

    // 12:00 AM (midnight) and 12:00 PM (noon) plus 11:59 PM rollover across midnight.
    expect(
      codexMessageResetAt(
        "Try again at Jan 2nd, 2026 12:00 AM.",
        Date.parse("2026-01-01T23:00:00.000Z"),
        "UTC",
      ),
    ).toBe("2026-01-02T00:01:00.000Z");
    expect(
      codexMessageResetAt(
        "Try again at Jan 2nd, 2026 12:00 PM.",
        Date.parse("2026-01-02T10:00:00.000Z"),
        "UTC",
      ),
    ).toBe("2026-01-02T12:01:00.000Z");
    expect(
      codexMessageResetAt("Try again at 11:59 PM.", Date.parse("2026-11-11T23:59:30.000Z"), "UTC"),
    ).toBe("2026-11-12T00:00:00.000Z");

    // Still returns resetAt when failedAtMs is within the same minute (3:37:30 -> 3:38:00 > failedAtMs).
    expect(
      codexMessageResetAt("Try again at 3:37 PM.", Date.parse("2026-11-11T15:37:30.000Z"), "UTC"),
    ).toBe("2026-11-11T15:38:00.000Z");

    // Rejects timestamps not strictly after failedAtMs.
    expect(
      codexMessageResetAt("Try again at 3:37 PM.", Date.parse("2026-11-11T15:38:00.000Z"), "UTC"),
    ).toBeUndefined();
    expect(
      codexMessageResetAt(
        "Try again at Nov 11th, 2026 3:37 PM.",
        Date.parse("2026-11-12T00:00:00.000Z"),
        "UTC",
      ),
    ).toBeUndefined();

    // Rejects invalid dates, clock values, timezones, and unrelated text.
    expect(codexMessageResetAt("Try again in 5 minutes.", nov11MorningUtc, "UTC")).toBeUndefined();
    expect(
      codexMessageResetAt("Try again at Feb 30th, 2026 3:37 PM.", nov11MorningUtc, "UTC"),
    ).toBeUndefined();
    expect(codexMessageResetAt("Try again at 13:37 PM.", nov11MorningUtc, "UTC")).toBeUndefined();
    expect(codexMessageResetAt("Try again at 3:60 PM.", nov11MorningUtc, "UTC")).toBeUndefined();
    expect(
      codexMessageResetAt("Try again at 3:37 PM.", nov11MorningUtc, "Mars/Olympus"),
    ).toBeUndefined();
    expect(codexMessageResetAt("Try again at 3:37 PM.", Number.NaN, "UTC")).toBeUndefined();

    // Local timezone (no explicit timeZone argument).
    const localBase = new Date(2026, 10, 11, 12, 0, 0, 0);
    const localExpected = new Date(2026, 10, 11, 15, 38, 0, 0).toISOString();
    expect(codexMessageResetAt("Try again at 3:37 PM.", localBase.getTime())).toBe(localExpected);
  });
});

describe("JSON-RPC stdio transport", () => {
  function connect(extra: { strictJsonRpc?: boolean } = {}) {
    const rpc = openJsonRpcStdio({
      ...launches,
      ...extra,
      env: { ...process.env, CODEX_MOCK_SCENARIO: "transport" },
    });
    cleanup.push(() => rpc.close());
    return rpc;
  }

  it("correlates out-of-order replies and supports timed out and canceled requests", async () => {
    const rpc = connect();
    const later = rpc.request("later");
    await expect(rpc.request("now", { value: "second request" })).resolves.toEqual({
      value: "second request",
    });
    await expect(later).resolves.toBe("first request");

    const abort = new AbortController();
    const canceled = rpc.request("must-not-send", undefined, { signal: abort.signal });
    abort.abort();
    await expect(canceled).rejects.toThrow("must-not-send canceled");
    await expect(rpc.request("later", undefined, { timeoutMs: 10 })).rejects.toThrow(
      "later timed out",
    );
    await expect(rpc.request("after-late")).resolves.toBe("still alive");
    await expect(rpc.request("rpc-error")).rejects.toMatchObject({
      code: -32001,
      message: expect.not.stringContaining("private prompt"),
    });
  });

  it("closes a corrupt stream in strict mode and after consecutive stray lines without exposing the frame", async () => {
    const strictRpc = connect({ strictJsonRpc: true });
    const strictPending = Promise.allSettled([
      strictRpc.request("ignore"),
      strictRpc.request("bad-frame"),
    ]);
    expect(await strictPending).toEqual([
      {
        status: "rejected",
        reason: expect.objectContaining({
          message: "ACP agent sent malformed JSON on stdout",
        }),
      },
      {
        status: "rejected",
        reason: expect.objectContaining({
          message: "ACP agent sent malformed JSON on stdout",
        }),
      },
    ]);

    // Non-strict mode tolerates stray lines up to the limit and shuts down once exceeded.
    const dir = mkdtempSync(join(tmpdir(), "codex-stray-"));
    tempDirs.push(dir);
    const scriptPath = join(dir, "stray.mjs");
    writeFileSync(
      scriptPath,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const { id, method } = JSON.parse(line);
  if (method === "flood") {
    for (let i = 0; i <= ${MAX_CONSECUTIVE_STRAY_LINES}; i++) {
      process.stdout.write("stray private prompt line " + i + "\\n");
    }
  } else if (method === "ping") {
    process.stdout.write(JSON.stringify({ id, result: "pong" }) + "\\n");
  }
}
`,
      "utf8",
    );
    const rpc = openJsonRpcStdio({
      command: process.execPath,
      args: [scriptPath],
      requestTimeoutMs: 2_000,
    });
    cleanup.push(() => rpc.close());
    const pending = Promise.allSettled([rpc.request("ignore"), rpc.request("flood")]);
    expect(await pending).toEqual([
      {
        status: "rejected",
        reason: expect.objectContaining({ message: "Invalid JSON-RPC message from process" }),
      },
      {
        status: "rejected",
        reason: expect.objectContaining({ message: "Invalid JSON-RPC message from process" }),
      },
    ]);
  });
});
