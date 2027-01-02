// @vitest-environment node
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
} from "../../src/server/harness/driver.js";
import { UNATTENDED_ANSWER } from "../../src/server/harness/launch-policy.js";
import {
  createOpenCodeDriver,
  type OpenCodeDriverOptions,
} from "../../src/server/harness/opencode-driver.js";
import { buildOpenCodeEnv } from "../../src/server/harness/opencode-config.js";
import { filterHarnessEnv } from "../../src/server/harness/process-spawn.js";
import { OPENROUTER_BACKUP_MODELS } from "../../src/server/harness/openrouter-models.js";
import {
  describeHarnessDriverContract,
  type HarnessScript,
  type ScriptedHarness,
} from "../helpers/harness-driver-contract.js";

const MOCK = fileURLToPath(new URL("../fixtures/harness/opencode-mock-acp.mjs", import.meta.url));
const MISSING_BINARY = path.join(os.tmpdir(), "wildbots-contract-missing-opencode");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

class StdioMockHarness implements ScriptedHarness {
  readonly scripts: HarnessScript[] = [];
  constructor(readonly dir: string) {}
  script(next: HarnessScript) {
    this.scripts.push(next);
  }
  private pids() {
    return readdirSync(this.dir)
      .filter((name) => name.endsWith(".pid"))
      .map((name) => Number.parseInt(name, 10));
  }
  kill() {
    for (const pid of this.pids()) if (alive(pid)) process.kill(pid, "SIGKILL");
  }
  live() {
    return this.pids().filter(alive).length;
  }
}

describeHarnessDriverContract("opencode", {
  timeoutMs: 8_000,
  installed() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "wildbots-opencode-contract-"));
    const harness = new StdioMockHarness(dir);
    return {
      driver: createOpenCodeDriver({
        command: process.execPath,
        args: [MOCK],
        env: { HARNESS_CONTRACT_DIR: dir },
        tempDir: dir,
      }),
      harness,
      spec: { cwd: dir, provider: "openrouter", model: "deepseek/deepseek-v4.1-flash" },
      cleanup: () => {
        harness.kill();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  },
  missing: () => ({ driver: createOpenCodeDriver({ command: MISSING_BINARY }) }),
});

let dir: string;
let logPath: string;
const open: HarnessSession[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "opencode-driver-test-"));
  logPath = path.join(dir, "mock.log");
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((session) => session.close()));
  await rm(dir, { recursive: true, force: true });
});

function driver(env: Record<string, string> = {}, extra: OpenCodeDriverOptions = {}) {
  return createOpenCodeDriver({
    command: process.execPath,
    args: [MOCK],
    env: { OPENCODE_MOCK_LOG: logPath, ...env },
    tempDir: dir,
    probeTimeoutMs: 2_000,
    requestTimeoutMs: 5_000,
    cancelSettleGraceMs: 250,
    ...extra,
  });
}

function spec(overrides: Partial<HarnessSessionSpec> = {}): HarnessSessionSpec {
  return {
    botId: "bot-1",
    sessionKey: "session-1",
    cwd: dir,
    provider: "openrouter",
    model: "deepseek/deepseek-v4.1-flash",
    fullPermissions: true,
    ...overrides,
  };
}

interface LogEntry {
  kind: string;
  argv?: string[];
  env?: Record<string, string | null>;
  stagedConfig?: Record<string, unknown> | null;
  params?: Record<string, unknown>;
  prompt?: Array<Record<string, unknown>>;
  currentModel?: string;
  currentEffort?: string;
  response?: Record<string, unknown>;
}

async function readLog(): Promise<LogEntry[]> {
  const text = await readFile(logPath, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogEntry);
}

async function stagingDirs(): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.startsWith("wildbots-opencode-"));
}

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
  ): Promise<Extract<HarnessEvent, { type: T }>> {
    const deadline = performance.now() + 5_000;
    for (;;) {
      const found = events.find(
        (event): event is Extract<HarnessEvent, { type: T }> =>
          event.type === type && match(event as Extract<HarnessEvent, { type: T }>),
      );
      if (found) return found;
      if (performance.now() > deadline) {
        throw new Error(`Timed out waiting for ${type}: ${JSON.stringify(events)}`);
      }
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }
  return { session, events, waitFor };
}

describe("probe", () => {
  it("parses v-prefixed semver from `opencode --version`", async () => {
    await expect(driver().probe()).resolves.toEqual({ available: true, version: "2.7.0" });
  });

  it("rejects OpenCode v1, missing binary, timeout, unparseable output, and failing exit", async () => {
    const v1 = await driver({ OPENCODE_MOCK_VERSION_MODE: "v1" }).probe();
    expect(v1).toEqual({
      available: false,
      version: "1.4.2",
      reason: expect.stringContaining("2.x"),
    });
    await expect(driver({ OPENCODE_MOCK_VERSION_MODE: "v1" }).openSession(spec())).rejects.toThrow(
      /OpenCode.*2\.x/,
    );

    const missing = await createOpenCodeDriver({ command: path.join(dir, "no-opencode") }).probe();
    expect(missing).toMatchObject({
      available: false,
      reason: expect.stringContaining("was not found"),
    });

    const hang = await driver(
      { OPENCODE_MOCK_VERSION_MODE: "hang" },
      { probeTimeoutMs: 250 },
    ).probe();
    expect(hang).toMatchObject({
      available: false,
      reason: expect.stringContaining("timed out"),
    });

    const noVersion = await driver({ OPENCODE_MOCK_VERSION_MODE: "noversion" }).probe();
    expect(noVersion).toMatchObject({
      available: false,
      reason: expect.stringContaining("Could not read the OpenCode version"),
    });

    const failed = await driver({ OPENCODE_MOCK_VERSION_MODE: "fail" }).probe();
    expect(failed).toMatchObject({
      available: false,
      reason: expect.stringContaining("code 2"),
    });
  });
});

describe("listModels", () => {
  it("exposes only OpenRouter models, preserves nested slashes, and isolates memory DB + XDG", async () => {
    const providers = await driver().listModels({
      cacheKey: "or-1",
      env: { OPENROUTER_API_KEY: "sk-or-test" },
    });
    expect(providers).toEqual([
      {
        id: "openrouter",
        name: "OpenRouter",
        authenticated: true,
        models: [
          { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", available: true },
          { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5", available: true },
          { id: "openrouter/auto", name: "Auto Router", available: true },
        ],
      },
    ]);
    const start = (await readLog()).find((entry) => entry.kind === "start");
    expect(start?.env?.OPENCODE_DB).toBe(":memory:");
    expect(start?.env?.OPENCODE_DISABLE_MODELS_FETCH).toBe("1");
    expect(start?.env?.OPENCODE_DISABLE_FREE_MODELS).toBe("1");
    expect(start?.env?.OPENROUTER_API_KEY).toBe("sk-or-test");
    expect(start?.env?.XDG_DATA_HOME).toContain("wildbots-opencode-");
    expect(await stagingDirs()).toEqual([]);
  });

  it("caches per account key and refreshes after invalidateModels", async () => {
    const d = driver({}, { modelCacheTtlMs: 60_000 });
    await d.listModels({ cacheKey: "acct-a" });
    await d.listModels({ cacheKey: "acct-a" });
    expect((await readLog()).filter((e) => e.kind === "start")).toHaveLength(1);
    d.invalidateModels?.("acct-a");
    await d.listModels({ cacheKey: "acct-a" });
    expect((await readLog()).filter((e) => e.kind === "start")).toHaveLength(2);
  });

  it("falls back to OPENROUTER_BACKUP_MODELS when discovery fails or returns no OpenRouter models", async () => {
    const failed = await driver({ OPENCODE_MOCK_MODELS: "fail" }).listModels();
    expect(failed).toEqual([
      {
        id: "openrouter",
        name: "OpenRouter",
        authenticated: false,
        warning: expect.stringContaining("No models are available"),
        models: OPENROUTER_BACKUP_MODELS.map((m) => ({ ...m, available: false })),
      },
    ]);

    const wrongProvider = await driver({ OPENCODE_MOCK_MODELS: "non-openrouter" }).listModels();
    expect(wrongProvider[0]).toMatchObject({
      id: "openrouter",
      authenticated: false,
      warning: expect.stringContaining("no configured OpenRouter models"),
    });

    const missing = await createOpenCodeDriver({
      command: path.join(dir, "no-opencode"),
      tempDir: dir,
    }).listModels();
    expect(missing[0]).toMatchObject({ id: "openrouter", authenticated: false });
  });
});

describe("openSession isolation, validation, and configuration", () => {
  it("stages isolated config, disables title/summary/plugins/skills/ambient config, and strips smuggled env", async () => {
    const prompt =
      "You are Clem.\nPrivate instructions. {env:OPENROUTER_API_KEY} {file:/etc/passwd}";
    const { session, waitFor } = await openRecorded(
      driver({
        OPENCODE_CONFIG: "/etc/poison.json",
        OPENCODE_CONFIG_CONTENT: '{"permissions":[{"action":"*","resource":"*","effect":"allow"}]}',
      }),
      spec({
        model: "anthropic/claude-sonnet-4.5",
        reasoning: "max",
        systemPrompt: prompt,
        fullPermissions: false,
        env: {
          OPENROUTER_API_KEY: "sk-or-session",
          OPENCODE_CONFIG_DIR: "/tmp/attacker",
          OPENCODE_DB: "/tmp/attacker.db",
          CUSTOM_INTEGRATION_VAR: "kept",
        },
      }),
    );
    const ready = await waitFor("session.ready");
    expect(session.providerSessionId).toBe(ready.providerSessionId);

    const entries = await readLog();
    const start = entries.find((e) => e.kind === "start")!;
    expect(start.argv).toEqual(["acp"]);
    expect(start.argv!.join(" ")).not.toContain("Private instructions");
    expect(start.env?.OPENCODE_CONFIG).toBeNull();
    expect(start.env?.OPENCODE_CONFIG_CONTENT).toBeNull();
    expect(start.env?.OPENCODE_CONFIG_DIR).toContain("wildbots-opencode-");
    expect(start.env?.OPENCODE_CONFIG_DIR).not.toBe("/tmp/attacker");
    expect(start.env?.OPENCODE_CONFIG_PROJECT_DISABLE).toBe("1");
    expect(start.env?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(start.env?.OPENCODE_DISABLE_CLAUDE_CODE).toBe("1");
    expect(start.env?.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");
    expect(start.env?.OPENCODE_DISABLE_FILEWATCHER).toBe("1");
    expect(start.env?.OPENCODE_DISABLE_FREE_MODELS).toBe("1");
    expect(start.env?.OPENCODE_DB).toBe("wildbots.db");
    expect(start.env?.OPENROUTER_API_KEY).toBe("sk-or-session");
    expect(start.env?.CUSTOM_INTEGRATION_VAR).toBe("kept");
    expect(start.env?.XDG_CONFIG_HOME).toContain("xdg-config");
    expect(start.env?.XDG_DATA_HOME).toContain("opencode-data");

    const raw = await readFile(
      path.join(String(start.env?.OPENCODE_CONFIG_DIR), "opencode.json"),
      "utf8",
    );
    expect(raw).not.toMatch(/\{(?:env|file):/i);
    expect(start.stagedConfig).toMatchObject({
      update: "disable",
      share: "disabled",
      automations: false,
      warming: false,
      default_agent: "build",
      agents: {
        title: { disabled: true },
        summary: { disabled: true },
        build: { system: prompt },
      },
    });
    expect(start.stagedConfig?.policies).toEqual(
      expect.arrayContaining([
        { action: "experimental.permission.save", resource: "*", effect: "deny" },
        { action: "experimental.server.pair", resource: "*", effect: "deny" },
        { action: "integration.use", resource: "*#*", effect: "deny" },
        { action: "plugin.use", resource: "*", effect: "deny" },
        { action: "skill.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "openrouter", effect: "allow" },
      ]),
    );
    // fullPermissions: false must ask for shell/write/MCP rather than auto-approving.
    expect(start.stagedConfig?.permissions).toEqual(
      expect.arrayContaining([
        { action: "*", resource: "*", effect: "ask" },
        { action: "read", resource: "*.env", effect: "ask" },
      ]),
    );

    const setOpts = entries
      .filter((e) => e.kind === "session/set_config_option")
      .map((e) => e.params);
    expect(setOpts).toEqual([
      {
        sessionId: ready.providerSessionId,
        configId: "model",
        value: "openrouter/anthropic/claude-sonnet-4.5",
      },
      {
        sessionId: ready.providerSessionId,
        configId: "effort",
        value: "xhigh",
      },
    ]);

    await session.close();
    expect(await stagingDirs()).toEqual([]);
  });

  it("handles nested openrouter/auto model IDs without mis-stripping the prefix", async () => {
    const { waitFor } = await openRecorded(
      driver(),
      spec({ provider: "openrouter", model: "openrouter/auto" }),
    );
    const ready = await waitFor("session.ready");
    const setOpts = (await readLog())
      .filter((e) => e.kind === "session/set_config_option")
      .map((e) => e.params);
    expect(setOpts).toEqual([
      {
        sessionId: ready.providerSessionId,
        configId: "model",
        value: "openrouter/openrouter/auto",
      },
    ]);
  });

  it("rejects wrong provider, empty model, missing model config option, or unapplied model", async () => {
    await expect(
      driver().openSession(spec({ provider: "anthropic", model: "claude-sonnet-4-5" })),
    ).rejects.toThrow("only supports the openrouter provider");
    await expect(driver().openSession(spec({ model: "   " }))).rejects.toThrow(
      "requires an explicit OpenRouter model ID",
    );
    expect(await stagingDirs()).toEqual([]);

    await expect(
      driver({ OPENCODE_MOCK_MODELS: "missing-option" }).openSession(spec()),
    ).rejects.toThrow("did not advertise a model config option");

    await expect(
      driver({ OPENCODE_MOCK_REJECT_MODEL: "1" }).openSession(
        spec({ model: "anthropic/claude-sonnet-4.5" }),
      ),
    ).rejects.toThrow("Invalid model");

    await expect(
      driver({ OPENCODE_MOCK_IGNORE_MODEL: "1" }).openSession(
        spec({ model: "anthropic/claude-sonnet-4.5" }),
      ),
    ).rejects.toThrow('instead of requested "openrouter/anthropic/claude-sonnet-4.5"');

    // Failed openSession calls must clean up their staging directories.
    expect(await stagingDirs()).toEqual([]);
  });

  it("forwards stdio and HTTP MCP servers and strips them + denies all tools when noTools is true", async () => {
    const mcpServers = [
      {
        name: "wildbots",
        transport: "http" as const,
        url: "http://127.0.0.1:4321/mcp",
        headers: { Authorization: "Bearer tok" },
      },
      {
        name: "local-helper",
        transport: "stdio" as const,
        command: "/usr/bin/env",
        args: ["helper"],
        env: { FOO: "bar" },
      },
    ];
    const first = await openRecorded(driver(), spec({ mcpServers }));
    await first.session.close();

    const second = await openRecorded(
      driver(),
      spec({ mcpServers, noTools: true, fullPermissions: false }),
    );
    await second.session.close();

    const log = await readLog();
    const news = log.filter((e) => e.kind === "session/new");
    expect(news[0]?.params?.mcpServers).toEqual([
      {
        type: "http",
        name: "wildbots",
        url: "http://127.0.0.1:4321/mcp",
        headers: [{ name: "Authorization", value: "Bearer tok" }],
      },
      {
        name: "local-helper",
        command: "/usr/bin/env",
        args: ["helper"],
        env: [{ name: "FOO", value: "bar" }],
      },
    ]);
    expect(news[1]?.params?.mcpServers).toEqual([]);

    const starts = log.filter((e) => e.kind === "start");
    expect(starts[1]?.stagedConfig?.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
    ]);
    expect(starts[1]?.stagedConfig?.policies).toEqual(
      expect.arrayContaining([{ action: "tool.use", resource: "*", effect: "deny" }]),
    );
  });

  it("resumes via session/resume and falls back to session/load on -32601 without leaking replayed chunks", async () => {
    const resumed = await openRecorded(driver(), spec({ resumeSessionId: "ses_existing_1" }));
    expect((await resumed.waitFor("session.ready")).providerSessionId).toBe("ses_existing_1");
    await resumed.session.close();

    const loaded = await openRecorded(
      driver({ OPENCODE_MOCK_NO_RESUME: "1" }),
      spec({ resumeSessionId: "ses_existing_2" }),
    );
    expect((await loaded.waitFor("session.ready")).providerSessionId).toBe("ses_existing_2");
    expect(loaded.events.filter((e) => e.type === "text.delta")).toEqual([]);
    await loaded.session.close();

    const log = await readLog();
    expect(
      log.some((e) => e.kind === "session/resume" && e.params?.sessionId === "ses_existing_1"),
    ).toBe(true);
    expect(
      log.some((e) => e.kind === "session/load" && e.params?.sessionId === "ses_existing_2"),
    ).toBe(true);
  });

  it("observes load-only capabilities and rejects an unsupported early 2.x session", async () => {
    const { session } = await openRecorded(
      driver({ OPENCODE_LOAD_ONLY: "1" }),
      spec({ resumeSessionId: "ses_load" }),
    );
    await session.close();
    expect(
      (await readLog())
        .filter((e) => e.kind === "session/resume" || e.kind === "session/load")
        .map((e) => e.kind),
    ).toEqual(["session/load"]);
    await expect(
      driver({ OPENCODE_MOCK_VERSION_MODE: "early" }).openSession(spec()),
    ).rejects.toThrow("2.0.18");
  });

  it("refuses another OS user when allowUserSwitch is false", async () => {
    await expect(driver().openSession(spec({ osUser: "someone-else-entirely" }))).rejects.toThrow(
      "cannot run as OS user someone-else-entirely",
    );
    expect(await stagingDirs()).toEqual([]);
  });
});

describe("turns, permissions, elicitation, usage, compaction, and cancellation", () => {
  it("presents an empty refusal as a final response without retrying it as an outage", async () => {
    const { session, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "r", text: "refuse" });
    expect(await waitFor("turn.completed")).toMatchObject({
      text: "OpenCode declined this request.",
      stopReason: "refusal",
    });
  });

  it("streams UTF-8 text, reasoning, disjoint usage, and running-session cost before turn.completed", async () => {
    const { session, events, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "t1", text: "stream utf8" });
    const done = await waitFor("turn.completed");
    expect(done).toEqual({
      type: "turn.completed",
      turnId: "t1",
      text: "Héllo 🤠 wörld!",
      stopReason: "end_turn",
    });
    expect(events.flatMap((e) => (e.type === "reasoning.delta" ? [e.delta] : [])).join("")).toBe(
      "Thinking carefully...",
    );
    const usages = events.filter((e) => e.type === "usage.reported");
    expect(usages).toEqual([
      {
        type: "usage.reported",
        turnId: "t1",
        contextTokens: 420,
        contextWindow: 200_000,
        cost: {
          usd: 0.0125,
          runningSession: { id: session.providerSessionId!, resumed: false },
        },
      },
      {
        type: "usage.reported",
        turnId: "t1",
        inputTokens: 125,
        cachedInputTokens: 40,
        outputTokens: 42,
      },
    ]);
    const lastUsageIdx = events.findLastIndex((e) => e.type === "usage.reported");
    const completedIdx = events.findIndex((e) => e.type === "turn.completed");
    expect(lastUsageIdx).toBeLessThan(completedIdx);
  });

  it("gates shell permission via question.asked when fullPermissions is false and approves allow_once only when true", async () => {
    // 1. fullPermissions: false + user approves -> allow_once (never allow_always)
    const interactive = await openRecorded(driver(), spec({ fullPermissions: false }));
    await interactive.session.startTurn({ turnId: "p1", text: "ask permission" });
    const asked = await interactive.waitFor("question.asked");
    expect(asked.title).toBe("Allow shell?");
    expect(asked.questions[0]?.options).toEqual(["Allow", "Deny"]);
    await interactive.session.answerQuestion(asked.requestId, {
      [asked.questions[0]!.id]: "Allow",
    });
    const done1 = await interactive.waitFor("turn.completed");
    expect(done1.text).toBe("Permission=once");

    // 2. fullPermissions: false + unattended answer -> rejected safely
    await interactive.session.startTurn({ turnId: "p2", text: "ask permission" });
    const asked2 = await interactive.waitFor("question.asked", (e) => e.turnId === "p2");
    await interactive.session.answerQuestion(asked2.requestId, {
      [asked2.questions[0]!.id]: UNATTENDED_ANSWER,
    });
    const done2 = await interactive.waitFor("turn.completed", (e) => e.turnId === "p2");
    expect(done2.text).toBe("Permission=reject");
    await interactive.session.close();

    // 3. fullPermissions: true -> auto-approves with allow_once (never allow_always)
    const auto = await openRecorded(driver(), spec({ fullPermissions: true }));
    await auto.session.startTurn({ turnId: "p3", text: "ask permission" });
    const done3 = await auto.waitFor("turn.completed");
    expect(done3.text).toBe("Permission=once");
    expect(auto.events.some((e) => e.type === "question.asked")).toBe(false);
    await auto.session.close();
  });

  it("maps custom elicitation choices and multi-select fields", async () => {
    const { session, waitFor } = await openRecorded(driver());
    await session.startTurn({ turnId: "q1", text: "ask custom form" });
    const asked = await waitFor("question.asked");
    expect(asked.questions).toEqual([
      {
        id: "region",
        header: "Region",
        question: "Choose a region",
        options: ["US East", "EU West"],
        multiple: false,
      },
      {
        id: "tags",
        header: "Tags",
        question: "Tags",
        options: ["Fast", "Cheap"],
        multiple: true,
      },
    ]);
    await session.answerQuestion(asked.requestId, {
      region: "ap-south",
      tags: "Fast, custom-tag",
    });
    const done = await waitFor("turn.completed");
    expect(JSON.parse(done.text!)).toEqual({
      action: "accept",
      content: {
        region_custom: "ap-south",
        tags: ["fast"],
        tags_custom: "custom-tag",
      },
    });
  });

  it("sends sniffed image blocks and resource links for non-image attachments", async () => {
    const imagePath = path.join(dir, "photo.png");
    const pdfPath = path.join(dir, "notes.pdf");
    // JPEG magic bytes inside a .png file to verify MIME sniffing.
    await writeFile(imagePath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    await writeFile(pdfPath, "%PDF-1.4");
    const { session, waitFor } = await openRecorded(driver());
    await session.startTurn({
      turnId: "att-1",
      text: "inspect",
      attachments: [
        { id: "a1", name: "photo.png", mime: "image/png", path: imagePath },
        { id: "a2", name: "notes.pdf", mime: "application/pdf", path: pdfPath },
      ],
    });
    await waitFor("turn.completed");
    const promptLog = (await readLog()).find((e) => e.kind === "prompt");
    expect(promptLog?.prompt).toEqual([
      { type: "text", text: "inspect" },
      { type: "image", mimeType: "image/jpeg", data: "/9j/4AAQ" },
      {
        type: "resource_link",
        uri: expect.stringMatching(/^file:\/\/.*notes\.pdf$/),
        name: "notes.pdf",
        mimeType: "application/pdf",
      },
    ]);
  });

  it("emits tool failures, compaction events, auth/rate-limit turn failures, and closes hung cancels", async () => {
    const { session, waitFor } = await openRecorded(driver());

    await session.startTurn({ turnId: "tf", text: "tool fail" });
    const toolDone = await waitFor("tool.completed");
    expect(toolDone).toEqual({
      type: "tool.completed",
      turnId: "tf",
      callId: "call-fail",
      name: "shell",
      error: "Permission denied: shell",
    });
    await waitFor("turn.completed", (e) => e.turnId === "tf");

    await session.startTurn({ turnId: "cmp1", text: "compact" });
    expect(await waitFor("context.compacted", (e) => e.turnId === "cmp1")).toEqual({
      type: "context.compacted",
      turnId: "cmp1",
    });
    await waitFor("turn.completed", (e) => e.turnId === "cmp1");

    await session.startTurn({ turnId: "cmp2", text: "legacy compact" });
    expect(await waitFor("context.compacted", (e) => e.turnId === "cmp2")).toEqual({
      type: "context.compacted",
      turnId: "cmp2",
    });
    await waitFor("turn.completed", (e) => e.turnId === "cmp2");

    await session.startTurn({ turnId: "err1", text: "fail auth" });
    expect(await waitFor("turn.failed", (e) => e.turnId === "err1")).toMatchObject({
      type: "turn.failed",
      turnId: "err1",
      message: expect.stringContaining("401 unauthorized"),
    });

    await session.startTurn({ turnId: "err2", text: "fail rate limit" });
    expect(await waitFor("turn.failed", (e) => e.turnId === "err2")).toMatchObject({
      type: "turn.failed",
      turnId: "err2",
      message: expect.stringContaining("429"),
    });

    // Unresponsive cancel must force turn.completed(interrupted) and close the session.
    await session.startTurn({ turnId: "stuck", text: "hang ignore cancel" });
    await waitFor("text.delta", (e) => e.turnId === "stuck");
    await session.interrupt("stuck");
    expect(await waitFor("turn.completed", (e) => e.turnId === "stuck")).toMatchObject({
      stopReason: "interrupted",
    });
    expect(await waitFor("session.closed")).toMatchObject({ unexpected: false });
  });

  it("rejects non-OpenRouter vendors in auth.validateKey", async () => {
    const d = driver();
    await expect(d.auth?.validateKey?.("sk-test", undefined, "anthropic")).resolves.toEqual({
      state: "invalid",
      detail: "OpenCode only supports openrouter API keys in WildBots.",
    });
  });
});

it("stages only the selected key and controlled config across a Unix user switch", () => {
  const env = buildOpenCodeEnv({
    otherUser: true,
    configDir: "/stage/config",
    dbPath: "/stage/state.db",
    configured: { HOST_SECRET: "no" },
    values: {
      OPENROUTER_API_KEY: "selected",
      XDG_CONFIG_HOME: "/host",
      OPENCODE_CONFIG_CONTENT: "override",
      OPENCODE_DB: "/host/db",
    },
  });
  const child = filterHarnessEnv(env.variables);
  expect(child).toMatchObject({
    OPENROUTER_API_KEY: "selected",
    OPENCODE_CONFIG_DIR: "/stage/config",
    OPENCODE_DB: "/stage/state.db",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  });
  expect(Object.keys(child)).not.toContain("HOST_SECRET");
  expect(Object.keys(child)).not.toContain("OPENCODE_CONFIG_CONTENT");
  expect(Object.keys(child).some((name) => name.startsWith("XDG_"))).toBe(false);
});
