import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../../src/server/config.js";
import {
  type ClaudeDriverOptions,
  claudeMcpConfig,
  createClaudeDriver,
} from "../../src/server/harness/claude-driver.js";
import { createJsonlFramer } from "../../src/server/harness/jsonl-framer.js";
import {
  normalizeModelImageMime,
  type HarnessEvent,
  type HarnessSession,
  type HarnessSessionSpec,
} from "../../src/server/harness/driver.js";
import { applyUsageEvent, createTurnUsage } from "../../src/server/harness/launch-policy.js";
import {
  assertValidOsUsername,
  OS_USERNAME_PATTERN,
} from "../../src/server/harness/process-spawn.js";

const MOCK = fileURLToPath(new URL("../fixtures/harness/claude-mock-cli.mjs", import.meta.url));

let dir: string;
let recordPath: string;
const open: HarnessSession[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-driver-test-"));
  recordPath = join(dir, "record.jsonl");
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((session) => session.close()));
  rmSync(dir, { recursive: true, force: true });
});

function driver(env: Record<string, string> = {}, overrides: ClaudeDriverOptions = {}) {
  return createClaudeDriver({
    command: process.execPath,
    args: [MOCK],
    env: { CLAUDE_MOCK_RECORD: recordPath, ...env },
    closeGraceMs: 2_000,
    killGraceMs: 2_000,
    ...overrides,
  });
}

function spec(overrides: Partial<HarnessSessionSpec> = {}): HarnessSessionSpec {
  return {
    botId: "bot-1",
    sessionKey: "session-1",
    cwd: dir,
    model: "claude-sonnet-5-5",
    fullPermissions: false,
    ...overrides,
  };
}

interface Recorded {
  argv?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  mcpPath?: string;
  mcpConfig?: unknown;
  stdin?: {
    type?: string;
    message?: { content?: unknown };
    response?: {
      response?: {
        behavior?: string;
        updatedInput?: { answers?: unknown; questions?: { question?: string }[] };
      };
    };
    request?: { subtype?: string };
    [key: string]: unknown;
  };
  wake?: boolean;
  authStatus?: boolean;
  authLogout?: boolean;
  configDir?: string;
  apiKey?: boolean;
}

function records(): Recorded[] {
  if (!existsSync(recordPath)) return [];
  return readFileSync(recordPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Recorded);
}

const launch = () => records().find((entry) => entry.argv)!;
const stdinFrames = () => records().flatMap((entry) => (entry.stdin ? [entry.stdin] : []));

async function start(options: Parameters<typeof driver>[0] = {}, overrides = {}) {
  const session = await driver(options).openSession(spec(overrides));
  open.push(session);
  const events: HarnessEvent[] = [];
  session.events((event) => events.push(event));
  return { session, events };
}

async function until<T extends HarnessEvent["type"]>(
  events: HarnessEvent[],
  type: T,
): Promise<Extract<HarnessEvent, { type: T }>> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = events.find((event) => event.type === type);
    if (found) return found as Extract<HarnessEvent, { type: T }>;
    if (Date.now() > deadline) throw new Error(`No ${type} in ${JSON.stringify(events)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("probe", () => {
  it("reports the CLI version", async () => {
    await expect(driver().probe()).resolves.toEqual({ available: true, version: "2.1.330" });
  });

  it("reports a failing --version as unavailable with the exit code", async () => {
    const result = await driver({ CLAUDE_MOCK_VERSION_EXIT: "2" }).probe();
    expect(result.available).toBe(false);
    expect(result.reason).toContain("exited with 2");
  });

  it("reports output without a version as unavailable", async () => {
    const result = await driver({ CLAUDE_MOCK_VERSION: "claude dev build" }).probe();
    expect(result).toEqual({ available: false, reason: expect.stringContaining("no version") });
  });

  it("reports a missing executable", async () => {
    const result = await createClaudeDriver({ command: join(dir, "no-claude") }).probe();
    expect(result.available).toBe(false);
    expect(result.reason).toContain("was not found");
  });
});

describe("listModels", () => {
  it("lists the current catalog and marks models the CLI is too old for", async () => {
    const [provider] = await driver({ CLAUDE_MOCK_VERSION: "2.1.290" }).listModels();
    expect(provider?.authenticated).toBe(true);
    const mediumReasoning = {
      levels: ["low", "medium", "high", "xhigh", "max"],
      default: "medium",
    };
    const fast = { tiers: ["normal", "fast"], default: "normal" };
    const tooOld = (id: string, name: string) => ({
      id,
      name,
      available: false,
      reasoning: mediumReasoning,
      unavailableReason: `Update Claude Code to 2.1.354 or newer to use ${name}.`,
    });
    expect(provider?.models).toEqual([
      tooOld("claude-opus-5-6", "Claude Opus 5.6"),
      tooOld("claude-sonnet-5-6", "Claude Sonnet 5.6"),
      {
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        available: true,
        reasoning: mediumReasoning,
        speeds: fast,
      },
      {
        id: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        available: true,
        reasoning: mediumReasoning,
      },
      {
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        available: false,
        reasoning: mediumReasoning,
        unavailableReason: "Update Claude Code to 2.1.293 or newer to use Claude Haiku 5.5.",
      },
      {
        id: "claude-fable-5-2",
        name: "Claude Fable 5.2",
        available: false,
        reasoning: mediumReasoning,
        speeds: fast,
        unavailableReason: "Update Claude Code to 2.1.321 or newer to use Claude Fable 5.2.",
      },
    ]);
    expect(provider?.warning).toContain("Claude Haiku 5.5, Claude Fable 5.2");
    expect(provider?.warning).toContain("Claude Opus 5.6");
  });

  it("advertises per-model default reasoning levels", async () => {
    const [provider] = await driver().listModels();
    const byId = new Map(provider?.models.map((model) => [model.id, model]));
    expect(byId.get("claude-sonnet-5-6")?.reasoning?.default).toBe("medium");
    expect(byId.get("claude-opus-5-5")?.reasoning?.default).toBe("medium");
  });

  it("marks a signed-out CLI and honors a catalog override", async () => {
    const [provider] = await driver(
      { CLAUDE_MOCK_LOGGED_IN: "0" },
      { models: [{ id: "claude-custom", name: "Custom" }] },
    ).listModels();
    expect(provider?.authenticated).toBe(false);
    expect(provider?.warning).toContain("not signed in");
    expect(provider?.models).toEqual([
      {
        id: "claude-custom",
        name: "Custom",
        available: true,
        reasoning: { levels: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
      },
    ]);
  });

  it("checks one account's isolated config dir and keeps its catalog apart from the host login", async () => {
    const claude = driver({}, { modelCacheTtlMs: 300_000, now: () => 10_000 });
    const account = {
      cacheKey: "acct-1",
      env: { CLAUDE_CONFIG_DIR: join(dir, "claude") },
    };
    await claude.listModels(account);
    await claude.listModels();
    expect(
      records()
        .filter((entry) => entry.authStatus)
        .map((entry) => entry.configDir),
    ).toEqual([join(dir, "claude"), undefined]);
    // Each account is cached on its own key, and invalidating one leaves the other cached.
    await claude.listModels(account);
    await claude.listModels();
    expect(records().filter((entry) => entry.authStatus)).toHaveLength(2);
    claude.invalidateModels?.("acct-1");
    await claude.listModels(account);
    await claude.listModels();
    expect(records().filter((entry) => entry.authStatus)).toHaveLength(3);
  });

  it("treats an Anthropic API key as signed in without asking the CLI", async () => {
    const claude = driver({ CLAUDE_MOCK_LOGGED_IN: "0" });
    const [provider] = await claude.listModels({
      cacheKey: "key",
      env: { ANTHROPIC_API_KEY: "sk-ant-synthetic" },
    });
    expect(provider?.authenticated).toBe(true);
    expect(records().filter((entry) => entry.authStatus)).toEqual([]);
    await expect(claude.auth?.status?.({ env: { ANTHROPIC_API_KEY: "x" } })).resolves.toEqual({
      state: "connected",
      accountLabel: "API key",
    });
  });
});

describe("auth", () => {
  it("reports the signed-in account label and a signed-out CLI", async () => {
    await expect(driver().auth?.status?.({})).resolves.toEqual({
      state: "connected",
      accountLabel: "sam@example.net",
    });
    await expect(driver({ CLAUDE_MOCK_LOGGED_IN: "0" }).auth?.status?.({})).resolves.toMatchObject({
      state: "signed_out",
    });
    await expect(
      createClaudeDriver({ command: join(dir, "no-claude") }).auth?.status?.({}),
    ).resolves.toMatchObject({ state: "unavailable" });
  });

  it("hands the person the exact host sign-in command, quoting an isolated config dir", async () => {
    const claude = createClaudeDriver({ command: "claude" });
    await expect(claude.auth?.startLogin?.({})).resolves.toMatchObject({
      kind: "host_command",
      command: "claude auth login",
    });
    await expect(
      claude.auth?.startLogin?.({
        env: { CLAUDE_CONFIG_DIR: "/srv/wild bots/auth/a'1/claude" },
      }),
    ).resolves.toMatchObject({
      kind: "host_command",
      command: "CLAUDE_CONFIG_DIR='/srv/wild bots/auth/a'\\''1/claude' claude auth login",
    });
  });

  it("signs out in the account's own config dir and drops its cached catalog", async () => {
    const claude = driver({}, { modelCacheTtlMs: 300_000 });
    const account = {
      cacheKey: "acct-1",
      env: { CLAUDE_CONFIG_DIR: join(dir, "claude") },
    };
    await claude.listModels(account);
    await claude.auth?.logout?.(account);
    expect(records().find((entry) => entry.authLogout)?.configDir).toBe(join(dir, "claude"));
    await claude.listModels(account);
    expect(records().filter((entry) => entry.authStatus)).toHaveLength(2);
  });

  it("marks every model unavailable when the CLI is missing", async () => {
    const [provider] = await createClaudeDriver({ command: join(dir, "no-claude") }).listModels();
    expect(provider?.models.length).toBeGreaterThan(0);
    expect(provider?.models.every((model) => !model.available)).toBe(true);
    expect(provider?.warning).toContain("was not found");
  });

  it("caches authenticated model lists for modelCacheTtlMs, dedupes concurrent calls, and skips caching signed-out checks", async () => {
    let clock = 10_000;
    const cached = driver({}, { modelCacheTtlMs: 300_000, now: () => clock });
    const [first, concurrent] = await Promise.all([cached.listModels(), cached.listModels()]);
    expect(concurrent).toEqual(first);
    expect(records().filter((entry) => entry.authStatus)).toHaveLength(1);

    clock += 299_999;
    await cached.listModels();
    expect(records().filter((entry) => entry.authStatus)).toHaveLength(1);

    clock += 1;
    await cached.listModels();
    expect(records().filter((entry) => entry.authStatus)).toHaveLength(2);

    const signedOut = driver(
      { CLAUDE_MOCK_LOGGED_IN: "0" },
      { modelCacheTtlMs: 300_000, now: () => clock },
    );
    await signedOut.listModels();
    await signedOut.listModels();
    expect(records().filter((entry) => entry.authStatus)).toHaveLength(4);
  });
});

describe("session launch", () => {
  it("launches stream-json with model, effort, prompt, speed and a fresh session id", async () => {
    const { session, events } = await start(
      { WILDBOTS_TEST_VAR: "driver" },
      {
        model: "claude-opus-5-5",
        reasoning: "ultra",
        speed: "fast",
        systemPrompt: "You are Ranger.",
        env: { WILDBOTS_TEST_VAR: "spec" },
      },
    );
    const { argv, cwd, env } = launch();
    expect(argv).toEqual(
      expect.arrayContaining(["--print", "--verbose", "--include-partial-messages"]),
    );
    const flag = (name: string) => argv![argv!.indexOf(name) + 1];
    expect(flag("--input-format")).toBe("stream-json");
    expect(flag("--output-format")).toBe("stream-json");
    expect(flag("--permission-prompt-tool")).toBe("stdio");
    expect(flag("--model")).toBe("claude-opus-5-5");
    expect(flag("--effort")).toBe("max");
    expect(argv).not.toContain("--append-system-prompt");
    expect(argv!.some((entry) => entry.includes("You are Ranger."))).toBe(false);
    const promptFile = flag("--append-system-prompt-file")!;
    expect(readFileSync(promptFile, "utf8")).toBe("You are Ranger.");
    if (process.platform !== "win32") {
      expect(statSync(promptFile).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(promptFile)).mode & 0o777).toBe(0o700);
    }
    expect(JSON.parse(flag("--settings") ?? "")).toEqual({ fastMode: true });
    expect(argv).not.toContain("--resume");
    expect(argv).not.toContain("--permission-mode");
    expect(flag("--session-id")).toBe(session.providerSessionId);
    expect(cwd).toBe(dir);
    expect(env?.WILDBOTS_TEST_VAR).toBe("spec");
    expect(env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBeUndefined();
    expect(stdinFrames()[0]?.request).toEqual({ subtype: "initialize" });

    await session.startTurn({ turnId: "t1", text: "hi" });
    expect(await until(events, "session.ready")).toEqual({
      type: "session.ready",
      providerSessionId: session.providerSessionId,
    });
    await session.close();
    expect(existsSync(promptFile)).toBe(false);
    expect(existsSync(dirname(promptFile))).toBe(false);
  });

  it("drops fast mode for a model that lacks it and strips ambient keys a sign-in must not inherit", async () => {
    await start(
      { ANTHROPIC_API_KEY: "host-key-would-bill-the-api" },
      {
        model: "claude-sonnet-5-5",
        speed: "fast",
        env: { CLAUDE_CONFIG_DIR: join(dir, "claude") },
        unsetEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR"],
      },
    );
    const { argv, env } = launch();
    expect(JSON.parse(argv![argv!.indexOf("--settings") + 1]!)).toEqual({ fastMode: false });
    expect(env?.ANTHROPIC_API_KEY).toBeUndefined();
    // An unset name the session itself supplies still reaches the CLI.
    expect(env?.CLAUDE_CONFIG_DIR).toBe(join(dir, "claude"));
  });

  it("resumes a provider session instead of minting one", async () => {
    const resumeSessionId = "11111111-2222-4333-8444-555555555555";
    const { session, events } = await start(
      {},
      { resumeSessionId, model: "claude-opus-5-5", speed: "normal" },
    );
    const { argv } = launch();
    expect(argv![argv!.indexOf("--resume") + 1]).toBe(resumeSessionId);
    expect(argv).not.toContain("--session-id");
    expect(JSON.parse(argv![argv!.indexOf("--settings") + 1]!)).toEqual({ fastMode: false });
    expect(session.providerSessionId).toBe(resumeSessionId);
    await session.startTurn({ turnId: "t1", text: "hi" });
    await until(events, "turn.completed");
    expect(events.filter((event) => event.type === "session.ready")).toEqual([
      { type: "session.ready", providerSessionId: resumeSessionId },
    ]);
  });

  it("fails to open when the CLI exits before the initialize handshake and removes the prompt file", async () => {
    const argvPath = join(dir, "failed-argv.json");
    const script = join(dir, "exit.mjs");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)));
console.error("bad flag");
process.exit(2);\n`,
    );
    const failing = createClaudeDriver({ command: process.execPath, args: [script] });
    await expect(
      failing.openSession(spec({ systemPrompt: "Session startup prompt." })),
    ).rejects.toThrow(/failed to start.*bad flag/);
    const failedArgv = JSON.parse(readFileSync(argvPath, "utf8")) as string[];
    const promptFile = failedArgv[failedArgv.indexOf("--append-system-prompt-file") + 1]!;
    expect(promptFile).toBeDefined();
    expect(existsSync(promptFile)).toBe(false);
    expect(existsSync(dirname(promptFile))).toBe(false);
  });

  it("fails to open when the executable is missing", async () => {
    const missing = createClaudeDriver({ command: join(dir, "no-claude") });
    await expect(missing.openSession(spec())).rejects.toThrow(/was not found/);
  });
});

describe("full permissions guard", () => {
  const asRoot = (options: ClaudeDriverOptions = {}) => driver({}, { getuid: () => 0, ...options });

  it("refuses bypassPermissions as root without an osUser", async () => {
    await expect(asRoot().openSession(spec({ fullPermissions: true }))).rejects.toThrow(
      /refuses full permissions.*root/,
    );
    expect(records()).toEqual([]);
  });

  it("refuses bypassPermissions when the osUser is root", async () => {
    await expect(
      asRoot().openSession(spec({ fullPermissions: true, osUser: "root" })),
    ).rejects.toThrow(/refuses full permissions/);
  });

  it("refuses bypassPermissions as root even when a non-root osUser is set", async () => {
    await expect(
      asRoot().openSession(spec({ fullPermissions: true, osUser: "wildbots-other-user" })),
    ).rejects.toThrow(/refuses full permissions.*root/);
  });

  it("allows root without full permissions", async () => {
    const session = await asRoot().openSession(spec());
    open.push(session);
    expect(launch().argv).not.toContain("bypassPermissions");
  });

  it("refuses to switch users without allowUserSwitch", async () => {
    await expect(
      driver({}, { getuid: () => 1000 }).openSession(spec({ osUser: "someone-else" })),
    ).rejects.toThrow(/session's Unix account/);
  });

  it("passes bypassPermissions with its acknowledgement flag for a non-root server", async () => {
    await start({}, { fullPermissions: true });
    const { argv } = launch();
    expect(argv![argv!.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    expect(argv).toContain("--allow-dangerously-skip-permissions");
  });
});

describe("turns", () => {
  it("streams reasoning and text, then reports usage and the final text", async () => {
    const { session, events } = await start();
    await session.startTurn({ turnId: "t1", text: "hello" });
    await until(events, "turn.completed");
    const user = stdinFrames().find((frame) => frame.type === "user");
    expect(user?.message?.content).toEqual([{ type: "text", text: "hello" }]);
    expect(events.filter((event) => event.type !== "session.ready")).toEqual([
      { type: "turn.started", turnId: "t1" },
      { type: "reasoning.delta", turnId: "t1", delta: "Let me think." },
      { type: "text.delta", turnId: "t1", delta: "Hello" },
      { type: "text.delta", turnId: "t1", delta: " world" },
      {
        type: "usage.reported",
        turnId: "t1",
        inputTokens: 15,
        cachedInputTokens: 90,
        outputTokens: 7,
        contextTokens: 112,
        contextWindow: 1_000_000,
      },
      { type: "turn.completed", turnId: "t1", text: "Hello world", stopReason: "end_turn" },
    ]);
  });

  it("never sends chat text that the CLI would run as its own command", async () => {
    const { session, events } = await start();
    await session.startTurn({ turnId: "t1", text: "/compact" });
    await until(events, "turn.completed");
    const user = stdinFrames().find((frame) => frame.type === "user");
    expect(user?.message?.content).toEqual([{ type: "text", text: " /compact" }]);
  });

  it("sends images as base64 blocks and other files as path references", async () => {
    const image = join(dir, "pic.png");
    writeFileSync(image, Buffer.from([1, 2, 3]));
    const { session, events } = await start();
    await session.startTurn({
      turnId: "t1",
      text: "look",
      attachments: [
        { id: "a1", name: "pic.png", mime: "image/PNG", path: image },
        { id: "a2", name: "notes.pdf", mime: "application/pdf", path: "/data/notes.pdf" },
      ],
    });
    await until(events, "turn.completed");
    const content = stdinFrames().find((frame) => frame.type === "user")?.message?.content as
      | { type: string; text?: string }[]
      | undefined;
    expect(content?.[0]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AQID" },
    });
    expect(content?.[1]?.text).toContain("notes.pdf (application/pdf): /data/notes.pdf");
    expect(content).toHaveLength(2);
  });

  it("sniffs magic bytes so JPEG data in a .png attachment uses image/jpeg", async () => {
    const mislabeled = join(dir, "pic.png");
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    writeFileSync(mislabeled, jpegBytes);
    const { session, events } = await start();
    await session.startTurn({
      turnId: "t1",
      text: "inspect",
      attachments: [{ id: "a1", name: "pic.png", mime: "image/png", path: mislabeled }],
    });
    await until(events, "turn.completed");
    const content = stdinFrames().find((frame) => frame.type === "user")?.message?.content as
      | { type: string; text?: string }[]
      | undefined;
    expect(content?.[0]).toEqual({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/jpeg",
        data: jpegBytes.toString("base64"),
      },
    });
  });

  it("strips [1m] suffix when resolving modelUsage contextWindow", async () => {
    const script = join(dir, "model-usage-1m.cjs");
    writeFileSync(
      script,
      `
      const { createInterface } = require("node:readline");
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const frame = JSON.parse(line);
        if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
          send({
            type: "control_response",
            response: { subtype: "success", request_id: frame.request_id, response: {} },
          });
        } else if (frame.type === "user") {
          send({ type: "system", subtype: "init", session_id: "sess-1m", model: "claude-opus-5-5[1m]" });
          send({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "ok",
            usage: { input_tokens: 50, output_tokens: 10 },
            modelUsage: {
              "claude-opus-5-5": { contextWindow: 200_000 },
              "claude-subagent": { contextWindow: 1_000_000 },
            },
          });
        }
      });
      rl.on("close", () => process.exit(0));
    `,
    );
    const session = await createClaudeDriver({
      command: process.execPath,
      args: [script],
    }).openSession(spec({ model: "claude-opus-5-5[1m]" }));
    open.push(session);
    const events: HarnessEvent[] = [];
    session.events((event) => events.push(event));
    await session.startTurn({ turnId: "t1", text: "hi" });
    await until(events, "turn.completed");
    expect(events.find((event) => event.type === "usage.reported")).toEqual({
      type: "usage.reported",
      turnId: "t1",
      inputTokens: 50,
      outputTokens: 10,
      contextWindow: 200_000,
    });
  });

  it("rejects a second turn while one is running", async () => {
    const { session, events } = await start();
    await session.startTurn({ turnId: "t1", text: "wait" });
    await expect(session.startTurn({ turnId: "t2", text: "hi" })).rejects.toThrow(
      /t1 is still running/,
    );
    await session.interrupt();
    await until(events, "turn.completed");
  });

  it("reports a failed result with the CLI's errors", async () => {
    const { session, events } = await start();
    await session.startTurn({ turnId: "t1", text: "fail" });
    expect(await until(events, "turn.failed")).toEqual({
      type: "turn.failed",
      turnId: "t1",
      message: "mock failure",
    });
  });

  it("auto-approves a tool permission request with full permissions", async () => {
    const { session, events } = await start({}, { fullPermissions: true });
    await session.startTurn({ turnId: "t1", text: "tool" });
    await until(events, "turn.completed");
    expect(events.find((event) => event.type === "tool.started")).toEqual({
      type: "tool.started",
      turnId: "t1",
      callId: "toolu_bash",
      name: "Bash",
      arguments: '{"command":"ls"}',
    });
    expect(events.find((event) => event.type === "tool.completed")).toEqual({
      type: "tool.completed",
      turnId: "t1",
      callId: "toolu_bash",
      name: "Bash",
      output: "file.txt",
    });
    const answer = stdinFrames().find((frame) => frame.type === "control_response");
    expect(answer?.response).toEqual({
      subtype: "success",
      request_id: "cli-1",
      response: { behavior: "allow", updatedInput: { command: "ls" } },
    });
  });

  it("denies a tool permission request without full permissions", async () => {
    const { session, events } = await start();
    await session.startTurn({ turnId: "t1", text: "tool" });
    await until(events, "turn.completed");
    const completed = events.find((event) => event.type === "tool.completed");
    expect(completed).toMatchObject({
      callId: "toolu_bash",
      error: expect.stringContaining("Bash needs approval"),
    });
    const answer = stdinFrames().find((frame) => frame.type === "control_response");
    expect(answer?.response?.response?.behavior).toBe("deny");
  });

  it("asks AskUserQuestion questions and returns the answers keyed by question text", async () => {
    const { session, events } = await start({}, { fullPermissions: true });
    await session.startTurn({ turnId: "t1", text: "ask" });
    const asked = await until(events, "question.asked");
    expect(asked).toEqual({
      type: "question.asked",
      turnId: "t1",
      requestId: "cli-1",
      title: "Color",
      prompt: "Which color?",
      questions: [
        { id: "q1", header: "Color", question: "Which color?", options: ["Red", "Blue"] },
      ],
    });
    await expect(session.answerQuestion("nope", { q1: "Red" })).rejects.toThrow(/No pending/);
    await session.answerQuestion(asked.requestId, { q1: "Blue" });
    expect(await until(events, "turn.completed")).toMatchObject({ text: "You chose Blue" });
    const answer = stdinFrames().find((frame) => frame.type === "control_response");
    expect(answer?.response?.response?.updatedInput?.answers).toEqual({ "Which color?": "Blue" });
    expect(answer?.response?.response?.updatedInput?.questions?.[0]?.question).toBe("Which color?");
    await expect(session.answerQuestion(asked.requestId, { q1: "Red" })).rejects.toThrow(
      /No pending/,
    );
  });

  it("reports a question the CLI withdraws", async () => {
    const { session, events } = await start({}, { fullPermissions: true });
    await session.startTurn({ turnId: "t1", text: "withdraw" });
    const asked = await until(events, "question.asked");
    expect(await until(events, "question.dropped")).toEqual({
      type: "question.dropped",
      turnId: "t1",
      requestId: asked.requestId,
    });
    await expect(session.answerQuestion(asked.requestId, {})).rejects.toThrow(/No pending/);
  });

  it("reports a compaction that lands between turns", async () => {
    const { session, events } = await start();
    await session.startTurn({ turnId: "t-done", text: "compaction-later" });
    await until(events, "turn.completed");
    await until(events, "context.compacted");
    expect(events).toContainEqual({ type: "context.compacted" });
  });

  it("reports when the CLI compacts its own context", async () => {
    const { session, events } = await start();
    await session.startTurn({ turnId: "t-compact", text: "compact" });
    await until(events, "turn.completed");
    expect(events).toContainEqual({ type: "context.compacted", turnId: "t-compact" });
    expect(events.find((event) => event.type === "usage.reported")).toMatchObject({
      cost: { usd: 0.25, runningSession: { id: session.providerSessionId, resumed: false } },
    });
  });

  it("preserves U+2028 and U+2029 inside streamed JSONL text_delta frames", async () => {
    const { session, events } = await start();
    await session.startTurn({ turnId: "t-unicode", text: "unicode-sep" });
    const completed = await until(events, "turn.completed");
    expect(completed).toEqual({
      type: "turn.completed",
      turnId: "t-unicode",
      text: "before\u2028middle\u2029after",
      stopReason: "end_turn",
    });
    expect(
      events
        .filter(
          (event): event is Extract<HarnessEvent, { type: "text.delta" }> =>
            event.type === "text.delta",
        )
        .map((event) => event.delta)
        .join(""),
    ).toBe("before\u2028middle\u2029after");

    // Oversized records are dropped cleanly without corrupting subsequent frames.
    const framer = createJsonlFramer(16);
    expect(framer('0123456789abcdefX\n{"ok":true}\n')).toEqual(['{"ok":true}']);
  });

  it("interrupts through a control request and completes as interrupted", async () => {
    const { session, events } = await start();
    await session.startTurn({ turnId: "t1", text: "wait" });
    await until(events, "text.delta");
    await session.interrupt("other-turn");
    expect(stdinFrames().some((frame) => frame.request?.subtype === "interrupt")).toBe(false);
    await session.interrupt("t1");
    expect(await until(events, "turn.completed")).toEqual({
      type: "turn.completed",
      turnId: "t1",
      text: "working",
      stopReason: "interrupted",
    });
    expect(stdinFrames().some((frame) => frame.request?.subtype === "interrupt")).toBe(true);
  });
});

describe("MCP config and shutdown", () => {
  it("writes a private MCP config, disables built-in memory, and deletes it on close", async () => {
    const { session, events } = await start(
      {},
      {
        resumeSessionId: "11111111-2222-4333-8444-555555555555",
        mcpServers: [
          {
            name: "wildbots",
            transport: "stdio",
            command: "node",
            args: ["mcp.js"],
            env: { A: "1" },
          },
          {
            name: "remote",
            transport: "http",
            url: "https://mcp.example/x",
            headers: { Authorization: "Bearer t" },
          },
        ],
      },
    );
    const { argv, mcpPath, mcpConfig, env } = launch();
    expect(argv).toContain("--strict-mcp-config");
    expect(env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(env?.MCP_CONNECTION_NONBLOCKING).toBe("0");
    expect(mcpConfig).toEqual({
      mcpServers: {
        wildbots: {
          type: "stdio",
          command: "node",
          args: ["mcp.js"],
          env: { A: "1" },
          timeout: 86_400_000,
        },
        remote: {
          type: "http",
          url: "https://mcp.example/x",
          headers: { Authorization: "Bearer t" },
          timeout: 86_400_000,
        },
      },
    });
    expect(existsSync(mcpPath!)).toBe(true);
    await session.close();
    expect(existsSync(mcpPath!)).toBe(false);
    expect(events.at(-1)).toEqual({ type: "session.closed", reason: "closed", unexpected: false });
  });

  it("does not attach supplied servers during internal no-tools turns", async () => {
    const mcpServers = [{ name: "wildbots", transport: "stdio", command: "node" }];
    await start({}, { noTools: true, mcpServers });
    expect(launch().argv).not.toContain("--mcp-config");
  });

  it("rejects an MCP server without its transport target", async () => {
    await expect(
      driver().openSession(spec({ mcpServers: [{ name: "broken", transport: "http" }] })),
    ).rejects.toThrow(/"broken" needs a url/);
  });

  it("sets a long tool timeout on both http and stdio MCP servers", () => {
    expect(
      claudeMcpConfig([
        { name: "local", transport: "stdio", command: "node", args: ["a.js"] },
        { name: "remote", transport: "http", url: "http://127.0.0.1:9/mcp" },
      ]),
    ).toEqual({
      mcpServers: {
        local: { type: "stdio", command: "node", args: ["a.js"], timeout: 86_400_000 },
        remote: { type: "http", url: "http://127.0.0.1:9/mcp", timeout: 86_400_000 },
      },
    });
  });

  it("reports a non-zero exit mid-turn as an unexpected close and cleans up", async () => {
    const { session, events } = await start(
      {},
      { mcpServers: [{ name: "m", transport: "stdio", command: "node" }] },
    );
    await session.startTurn({ turnId: "t1", text: "crash" });
    const closed = await until(events, "session.closed");
    expect(closed.unexpected).toBe(true);
    expect(closed.reason).toContain("code 3");
    expect(await until(events, "turn.failed")).toMatchObject({
      turnId: "t1",
      message: expect.stringContaining("fatal: mock crash"),
    });
    // Nobody called close(): the exit handler alone must remove the token-bearing config.
    const mcpPath = launch().mcpPath!;
    const deadline = Date.now() + 5_000;
    while (existsSync(mcpPath) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(mcpPath)).toBe(false);
    await expect(session.startTurn({ turnId: "t2", text: "hi" })).rejects.toThrow(/closed/);
  });

  it("reports SIGKILL as an unexpected close", async () => {
    const { session, events } = await start();
    await session.startTurn({ turnId: "t1", text: "sigkill" });
    expect(await until(events, "session.closed")).toEqual({
      type: "session.closed",
      reason: "Claude Code exited on SIGKILL",
      unexpected: true,
    });
  });

  it("escalates to SIGKILL when the CLI ignores stdin close and SIGTERM", async () => {
    const session = await driver(
      { CLAUDE_MOCK_IGNORE_SIGTERM: "1" },
      { closeGraceMs: 100, killGraceMs: 100 },
    ).openSession(spec());
    const events: HarnessEvent[] = [];
    session.events((event) => events.push(event));
    await session.startTurn({ turnId: "t1", text: "wait" });
    await until(events, "text.delta");
    await session.close();
    expect(events.slice(-2)).toEqual([
      { type: "turn.completed", turnId: "t1", stopReason: "interrupted" },
      { type: "session.closed", reason: "closed", unexpected: false },
    ]);
  });

  it("clears pendingControls when control_request write throws or times out", async () => {
    // 1) Write throw path: close() ends stdin while the child is still waiting on a turn,
    //    so a concurrent interrupt() hits stdin.writableEnded inside this.write(...) before exit.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const writeSession = await driver(
        { CLAUDE_MOCK_IGNORE_SIGTERM: "1" },
        { closeGraceMs: 150, killGraceMs: 100, interruptTimeoutMs: 500 },
      ).openSession(spec());
      const writeEvents: HarnessEvent[] = [];
      writeSession.events((event) => writeEvents.push(event));
      await writeSession.startTurn({ turnId: "t-write", text: "wait" });
      await until(writeEvents, "text.delta");

      const closing = writeSession.close();
      await writeSession.interrupt("t-write");
      expect((writeSession as unknown as { pendingControlCount: number }).pendingControlCount).toBe(
        0,
      );
      await closing;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // 2) Timeout path: a CLI that answers initialize but ignores interrupt control requests and
    //    SIGINT causes withTimeout to expire while the session remains alive.
    const silentInterruptPath = join(dir, "silent-interrupt.cjs");
    writeFileSync(
      silentInterruptPath,
      `
      const { createInterface } = require("node:readline");
      process.on("SIGINT", () => {});
      const keepAlive = setInterval(() => {}, 1000);
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const frame = JSON.parse(line);
        if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
          process.stdout.write(JSON.stringify({
            type: "control_response",
            response: { subtype: "success", request_id: frame.request_id, response: {} },
          }) + "\\n");
        }
      });
      rl.on("close", () => { clearInterval(keepAlive); process.exit(0); });
    `,
    );
    const timeoutSession = await createClaudeDriver({
      command: process.execPath,
      args: [silentInterruptPath],
      interruptTimeoutMs: 50,
      closeGraceMs: 200,
      killGraceMs: 200,
    }).openSession(spec());
    open.push(timeoutSession);
    await timeoutSession.startTurn({ turnId: "t-timeout", text: "hang" });
    await timeoutSession.interrupt("t-timeout");
    expect((timeoutSession as unknown as { pendingControlCount: number }).pendingControlCount).toBe(
      0,
    );
    await timeoutSession.close();
  });

  it("clears providerSessionId on pre-init exit of a fresh session but preserves it after init and on resume", async () => {
    // Fresh session closing before system/init must drop its uninitialized UUID.
    const fresh = await start();
    expect(fresh.session.providerSessionId).toBeTruthy();
    let idDuringClosed: string | undefined = "sentinel";
    fresh.session.events((event) => {
      if (event.type === "session.closed") idDuringClosed = fresh.session.providerSessionId;
    });
    await fresh.session.close();
    expect(idDuringClosed).toBeUndefined();
    expect(fresh.session.providerSessionId).toBeUndefined();

    // Fresh session closing after system/init must preserve its providerSessionId.
    const initialized = await start();
    const expectedId = initialized.session.providerSessionId;
    expect(expectedId).toBeTruthy();
    await initialized.session.startTurn({ turnId: "t1", text: "hi" });
    await until(initialized.events, "turn.completed");
    await initialized.session.close();
    expect(initialized.session.providerSessionId).toBe(expectedId);

    // Resumed session closing before a turn must keep its existing providerSessionId.
    const resumeSessionId = "11111111-2222-4333-8444-555555555555";
    const resumed = await start({}, { resumeSessionId });
    await resumed.session.close();
    expect(resumed.session.providerSessionId).toBe(resumeSessionId);
  });

  it("clears providerSessionId on No conversation found", async () => {
    const script = join(dir, "no-conversation.cjs");
    writeFileSync(
      script,
      `
      const { createInterface } = require("node:readline");
      const mode = process.env.TEST_MODE;
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const frame = JSON.parse(line);
        if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
          send({
            type: "control_response",
            response: { subtype: "success", request_id: frame.request_id, response: {} },
          });
          if (mode === "before-turn") {
            send({
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              errors: ["No conversation found with session ID: dead-before-turn"],
            });
            process.exit(1);
          }
        } else if (frame.type === "user") {
          if (mode === "errors") {
            send({
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              errors: ["No conversation found with session ID: dead-session"],
            });
          } else if (mode === "result-field") {
            send({
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              result: "No conversation found with session ID: dead-session-result",
            });
          } else if (mode === "success-text") {
            send({ type: "system", subtype: "init", session_id: "live-session", model: "claude-sonnet-5-5" });
            send({
              type: "result",
              subtype: "success",
              is_error: false,
              result: "No conversation found in the archive.",
            });
          }
        }
      });
      rl.on("close", () => process.exit(0));
    `,
    );

    const resume = (TEST_MODE: string, resumeSessionId: string) =>
      driver({ TEST_MODE }, { args: [script] }).openSession(spec({ resumeSessionId }));
    const errorsSession = await resume("errors", "dead-session");
    open.push(errorsSession);
    const errorsEvents: HarnessEvent[] = [];
    let idOnTurnFailed: string | undefined = "sentinel";
    errorsSession.events((event) => {
      errorsEvents.push(event);
      if (event.type === "turn.failed") idOnTurnFailed = errorsSession.providerSessionId;
    });
    await errorsSession.startTurn({ turnId: "t1", text: "resume me" });
    expect(await until(errorsEvents, "turn.failed")).toEqual({
      type: "turn.failed",
      turnId: "t1",
      resumeFailed: true,
      message: "No conversation found with session ID: dead-session",
    });
    expect(idOnTurnFailed).toBeUndefined();
    expect(errorsSession.providerSessionId).toBeUndefined();

    // 2) Reported in `result` field during a turn on a resumed session.
    const resultFieldSession = await resume("result-field", "dead-session-result");
    open.push(resultFieldSession);
    const resultFieldEvents: HarnessEvent[] = [];
    resultFieldSession.events((event) => resultFieldEvents.push(event));
    await resultFieldSession.startTurn({ turnId: "t2", text: "resume me" });
    expect(await until(resultFieldEvents, "turn.failed")).toEqual({
      type: "turn.failed",
      turnId: "t2",
      resumeFailed: true,
      message: "No conversation found with session ID: dead-session-result",
    });
    expect(resultFieldSession.providerSessionId).toBeUndefined();

    // 3) Emitted right after startup on --resume before any turn starts.
    const beforeTurnSession = await resume("before-turn", "dead-before-turn");
    open.push(beforeTurnSession);
    const beforeTurnEvents: HarnessEvent[] = [];
    beforeTurnSession.events((event) => beforeTurnEvents.push(event));
    await until(beforeTurnEvents, "session.closed");
    expect(beforeTurnSession.providerSessionId).toBeUndefined();

    // 4) A successful assistant reply starting with "No conversation found" must not clear the session ID.
    const successSession = await resume("success-text", "live-session");
    open.push(successSession);
    const successEvents: HarnessEvent[] = [];
    successSession.events((event) => successEvents.push(event));
    await successSession.startTurn({ turnId: "t3", text: "search archive" });
    await until(successEvents, "turn.completed");
    expect(successSession.providerSessionId).toBe("live-session");
  });
});

describe("background tasks", () => {
  const RELEASE = "release";
  const wakes = () => records().filter((entry) => entry.wake).length;
  const release = (how = "") => writeFileSync(join(dir, RELEASE), how);

  async function startBackground(overrides: ClaudeDriverOptions = {}) {
    const session = await driver(
      { CLAUDE_MOCK_RELEASE: join(dir, RELEASE) },
      { wakeGraceMs: 150, waitReportMs: 30, ...overrides },
    ).openSession(spec({ fullPermissions: true }));
    open.push(session);
    const events: HarnessEvent[] = [];
    session.events((event) => events.push(event));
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
        { timeout: 14_000, interval: 5 },
      );
    const streamed = (turnId: string) =>
      events
        .flatMap((e) => (e.type === "text.delta" && e.turnId === turnId ? e.delta : []))
        .join("");
    const held = (turnId = "t1") =>
      vi.waitFor(() =>
        expect(
          events.filter((e) => e.type === "turn.waiting" && e.turnId === turnId).length,
        ).toBeGreaterThan(2),
      );
    await session.startTurn({ turnId: "t1", text: "background" });
    return { session, events, completion, streamed, held };
  }

  it("keeps the turn open until the task wakes the CLI, and counts both replies", async () => {
    const { events, completion, streamed, held } = await startBackground();
    await held();
    expect(events.some(({ type }) => type === "turn.completed")).toBe(false);
    release();
    // Without a text of its own the completion stands for everything streamed.
    expect(await completion("t1")).toEqual({
      type: "turn.completed",
      turnId: "t1",
      stopReason: "end_turn",
    });
    expect(streamed("t1")).toBe("WAITING\n\nFINISHED");
    const usage = createTurnUsage();
    for (const event of events) if (event.type === "usage.reported") applyUsageEvent(usage, event);
    expect(usage).toMatchObject({ inputTokens: 30, outputTokens: 14, cost: { usd: 0.5 } });
  });

  it("yields to a new message, whose turn then waits for the task", async () => {
    const { session, completion, streamed, held } = await startBackground();
    await held();
    session.yieldTurn!("t1");
    expect(await completion("t1")).toMatchObject({ text: "WAITING", stopReason: "end_turn" });
    await session.startTurn({ turnId: "t2", text: "hello" });
    await held("t2");
    release();
    await completion("t2");
    expect(streamed("t2")).toBe("Hello world\n\nFINISHED");
  });

  it.each([
    ["began just before the next message", "with-message", "FINISHED\n\nHello world"],
    ["is half written when the next message comes", "half", "FINISHED\n\nHello world"],
    ["ended between two turns", "at-once", "FINISHED\n\nHello world"],
    ["failed", "failing", "Hello world"],
  ])("tells the answer to a message from a woken reply that %s", async (_name, how, shown) => {
    const { session, events, completion, streamed, held } = await startBackground();
    await held();
    session.yieldTurn!("t1");
    await completion("t1");
    release(how);
    await vi.waitFor(() => expect(wakes()).toBe(1));
    // The mock's last output can still be in the pipe.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await session.startTurn({ turnId: "t2", text: "hello" });
    expect(await completion("t2")).toMatchObject({
      type: "turn.completed",
      stopReason: "end_turn",
    });
    expect(streamed("t2")).toBe(shown);
    expect(events).not.toContainEqual({ type: "turn.waiting", turnId: "t2" });
  });

  it("goes quiet when the reply it waits for fails before it starts", async () => {
    const { events, completion, held } = await startBackground();
    await held();
    release("bare");
    expect(await completion("t1")).toMatchObject({ type: "turn.failed" });
    const seen = events.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(events.slice(seen)).toEqual([]);
  });

  it("stops the task when a person stops the reply that waits for it", async () => {
    const { session, completion, held } = await startBackground();
    await held();
    await session.interrupt("t1");
    expect(await completion("t1")).toMatchObject({ text: "WAITING", stopReason: "interrupted" });
    expect(stdinFrames()).toContainEqual(
      expect.objectContaining({ request: { subtype: "stop_task", task_id: "task-1" } }),
    );
  });

  it("stops waiting for a task that stays quiet too long, and never waits for it again", async () => {
    const { session, events, completion } = await startBackground({ backgroundHoldMs: 80 });
    expect(await completion("t1")).toMatchObject({ text: "WAITING", stopReason: "end_turn" });
    await session.startTurn({ turnId: "t2", text: "hello" });
    expect(await completion("t2")).toMatchObject({ text: "Hello world" });
    expect(events).not.toContainEqual({ type: "turn.waiting", turnId: "t2" });
  });
});

describe("driver OS username and image MIME normalization", () => {
  it("shares OS_USERNAME_PATTERN / assertValidOsUsername across process-spawn, config, and claude-driver", async () => {
    expect(OS_USERNAME_PATTERN.test("wildbots-shared")).toBe(true);
    expect(OS_USERNAME_PATTERN.test("BadUser")).toBe(false);
    expect(OS_USERNAME_PATTERN.test("bad.user")).toBe(false);
    expect(OS_USERNAME_PATTERN.test("bad$")).toBe(false);
    expect(() => assertValidOsUsername("BadUser")).toThrow(
      "Invalid Unix user for a harness process.",
    );

    expect(() =>
      loadConfig({
        APP_DATABASE: ":memory:",
        WILDBOTS_WORKSPACE_ROOT: "/tmp/ws",
        WILDBOTS_SHARED_OS_USER: "Bad.User",
      }),
    ).toThrow(/WILDBOTS_SHARED_OS_USER/);

    const claude = createClaudeDriver({ getuid: () => 0 });
    await expect(
      claude.openSession({
        botId: "b",
        sessionKey: "s",
        cwd: tmpdir(),
        osUser: "Bad.User$",
        model: "claude-opus-5-5",
        fullPermissions: false,
      }),
    ).rejects.toThrow("Invalid Unix user for a harness process.");
  });

  it("normalizes image MIME types with parameters and uppercase in normalizeModelImageMime", () => {
    expect(normalizeModelImageMime("IMAGE/PNG; charset=binary")).toBe("image/png");
    expect(normalizeModelImageMime(" image/jpeg ; foo=bar ")).toBe("image/jpeg");
    expect(normalizeModelImageMime("image/webp")).toBe("image/webp");
    expect(normalizeModelImageMime("image/gif")).toBe("image/gif");
    expect(normalizeModelImageMime("image/svg+xml")).toBeUndefined();
    expect(normalizeModelImageMime("application/pdf")).toBeUndefined();
  });
});
