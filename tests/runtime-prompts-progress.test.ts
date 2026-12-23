import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileSigner } from "../src/server/file-signer.js";
import type {
  HarnessDriver,
  HarnessDriverId,
  HarnessEvent,
  HarnessMcpServerSpec,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../src/server/harness/driver.js";
import type { NativeComputerService } from "../src/server/harness/native-computer.js";
import {
  createHarnessRuntime,
  type HarnessRuntimeOptions,
  type HarnessTurnUsage,
} from "../src/server/harness/runtime.js";
import { Store } from "../src/server/store.js";
import { inlineUiInstructions, progressLineInstructions } from "../src/shared/inline-ui.js";
import { isConversationReply, isProgressLine } from "../src/shared/message-origin.js";
import type { ModelProvider, Submission } from "../src/shared/types.js";

class FakeSession implements HarnessSession {
  private listener?: (event: HarnessEvent) => void;
  readonly providerSessionId: string;
  readonly turns: HarnessTurnInput[] = [];
  closed = false;

  constructor(readonly id: string) {
    this.providerSessionId = `provider-${id}`;
  }

  events(listener: (event: HarnessEvent) => void) {
    this.listener = listener;
    return () => {
      this.listener = undefined;
    };
  }

  emit(event: HarnessEvent) {
    if (!this.listener) throw new Error("No harness event listener.");
    this.listener(event);
  }

  async startTurn(input: HarnessTurnInput) {
    this.turns.push(input);
    this.emit({ type: "turn.started", turnId: input.turnId });
  }

  async answerQuestion() {
    throw new Error("Unexpected answerQuestion call.");
  }

  async interrupt() {}

  async close() {
    this.closed = true;
  }
}

class FakeDriver implements HarnessDriver {
  readonly displayName: string;
  readonly capabilities = {
    nativeSteering: false,
    resumable: true,
    supportsMcp: true,
    supportsImages: true,
    supportsReasoning: true,
    supportsSpeed: false,
  };
  readonly opened: { spec: HarnessSessionSpec; session: FakeSession }[] = [];

  constructor(readonly id: HarnessDriverId) {
    this.displayName = id;
  }

  async probe() {
    return { available: true };
  }

  async listModels(): Promise<ModelProvider[]> {
    return [
      {
        id: this.id,
        name: this.displayName,
        authenticated: true,
        models: [{ id: "model-1", name: "Model One", available: true }],
      },
    ];
  }

  async openSession(spec: HarnessSessionSpec) {
    const session = new FakeSession(spec.sessionKey);
    this.opened.push({ spec, session });
    return session;
  }
}

const owner = userInfo().username;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fakeComputer(enabled: boolean): NativeComputerService {
  return {
    enabled,
    backend: {} as NativeComputerService["backend"],
    browserBridge: {} as NativeComputerService["browserBridge"],
    listHandoffs: () => [],
    cancelHandoffs: () => {},
    requestHandoff: async () => {
      throw new Error("Unexpected requestHandoff call.");
    },
    computerRequest: async () => {
      throw new Error("Unexpected computerRequest call.");
    },
    connectComputerDisplay: () => {
      throw new Error("Unexpected connectComputerDisplay call.");
    },
    close: async () => {},
  };
}

const wildbotsMcpSpec: HarnessMcpServerSpec = {
  name: "wildbots",
  transport: "http",
  url: "http://127.0.0.1:0/mcp",
  fingerprint: "wildbots-test",
};

async function setup(
  overrides: {
    imageGenerationAvailable?: boolean;
    computer?: NativeComputerService;
    withWildbotsMcp?: boolean;
    onTurnUsage?: HarnessRuntimeOptions["onTurnUsage"];
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "runtime-prompts-progress-"));
  const store = new Store(":memory:");
  const files = fileSigner(store.files.fileKeys());
  const antigravity = new FakeDriver("antigravity");
  const claude = new FakeDriver("claude-code");
  const codex = new FakeDriver("codex");

  store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
  for (const [id, harness, vendor] of [
    ["agy-sub", "antigravity", "google"],
    ["claude-sub", "claude-code", "anthropic"],
    ["codex-sub", "codex", "openai"],
  ] as const) {
    store.managedBots.upsertCredential({
      id,
      label: id,
      kind: "subscription",
      vendor,
      ownerId: "sam",
      osUser: owner,
      allowedHarnesses: [harness],
    });
  }

  const runtime = createHarnessRuntime({
    store,
    drivers: { antigravity, "claude-code": claude, codex },
    workspaceRoot: join(directory, "sandbox"),
    files,
    ...(overrides.withWildbotsMcp ? { defaultMcpServers: () => [wildbotsMcpSpec] } : {}),
    ...(overrides.computer ? { computer: overrides.computer } : {}),
    ...(overrides.imageGenerationAvailable !== undefined
      ? { imageGenerationAvailable: overrides.imageGenerationAvailable }
      : {}),
    ...(overrides.onTurnUsage ? { onTurnUsage: overrides.onTurnUsage } : {}),
  });

  cleanups.push(async () => {
    try {
      await runtime.close();
    } finally {
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  const agyBot = await runtime.saveBot({
    name: "Scout",
    instructions: "Help the ranch.",
    harness: "antigravity",
    model: "model-1",
    shared: false,
    ownerId: "sam",
    credentialId: "agy-sub",
  });
  const claudeBot = await runtime.saveBot({
    name: "Writer",
    instructions: "Write clearly.",
    harness: "claude-code",
    model: "model-1",
    shared: false,
    ownerId: "sam",
    credentialId: "claude-sub",
  });

  return { runtime, store, antigravity, claude, codex, agyBot, claudeBot };
}

const submission = (botId: string, requestId: string, text = requestId): Submission => ({
  botId,
  requestId,
  text,
  attachments: [],
  senderId: "sam",
});

function nextSession(driver: FakeDriver, turnId: string | undefined) {
  return vi.waitFor(
    () => {
      const opened = driver.opened.find(({ session }) =>
        session.turns.some((turn) => turn.turnId === turnId),
      );
      expect(opened, `No session started turn ${turnId}`).toBeDefined();
      return opened!;
    },
    { interval: 5 },
  );
}

describe("runtime prompt instructions and capabilities", () => {
  it("injects inline UI and progress-line instructions, and gates computer/Mac and image guidance", async () => {
    const enabled = await setup({
      withWildbotsMcp: true,
      computer: fakeComputer(true),
      imageGenerationAvailable: true,
    });
    const sentEnabled = await enabled.runtime.submit(
      submission(enabled.agyBot.id, "prompt-on", "Check weather"),
    );
    const { spec: enabledSpec, session: enabledSession } = await nextSession(
      enabled.antigravity,
      sentEnabled.runId,
    );
    enabledSession.emit({ type: "turn.completed", turnId: sentEnabled.runId!, text: "Sunny." });

    expect(enabledSpec.systemPrompt).toContain("Help the ranch.");
    expect(enabledSpec.systemPrompt).toContain(inlineUiInstructions);
    expect(enabledSpec.systemPrompt).toContain(progressLineInstructions);
    expect(enabledSpec.systemPrompt).toContain("# Shared computer & Mac tools");
    expect(enabledSpec.systemPrompt).toContain("computer_*");
    expect(enabledSpec.systemPrompt).toContain("computer_request_handoff");
    expect(enabledSpec.systemPrompt).toContain("mac_*");
    expect(enabledSpec.systemPrompt).toContain("# Image generation");
    expect(enabledSpec.systemPrompt).toContain("image_generate");

    // Disabled/omitted configuration omits Shared computer/Mac and Image generation sections.
    const disabled = await setup({
      withWildbotsMcp: false,
      computer: fakeComputer(false),
      imageGenerationAvailable: false,
    });
    const sentDisabled = await disabled.runtime.submit(
      submission(disabled.agyBot.id, "prompt-off", "Say hi"),
    );
    const { spec: disabledSpec, session: disabledSession } = await nextSession(
      disabled.antigravity,
      sentDisabled.runId,
    );
    disabledSession.emit({ type: "turn.completed", turnId: sentDisabled.runId!, text: "Hi." });

    expect(disabledSpec.systemPrompt).toContain(inlineUiInstructions);
    expect(disabledSpec.systemPrompt).toContain(progressLineInstructions);
    expect(disabledSpec.systemPrompt).not.toContain("# Shared computer & Mac tools");
    expect(disabledSpec.systemPrompt).not.toContain("# Image generation");

    // Even when computer and image generation are enabled on the server, a bot without wildbots MCP
    // must not be told to call computer_*, mac_*, or image_generate tools it does not have.
    const noMcp = await setup({
      withWildbotsMcp: false,
      computer: fakeComputer(true),
      imageGenerationAvailable: true,
    });
    const sentNoMcp = await noMcp.runtime.submit(
      submission(noMcp.agyBot.id, "prompt-no-mcp", "Say hi"),
    );
    const { spec: noMcpSpec, session: noMcpSession } = await nextSession(
      noMcp.antigravity,
      sentNoMcp.runId,
    );
    noMcpSession.emit({ type: "turn.completed", turnId: sentNoMcp.runId!, text: "Hi." });
    expect(noMcpSpec.systemPrompt).not.toContain("# Shared computer & Mac tools");
    expect(noMcpSpec.systemPrompt).not.toContain("# Image generation");
    expect(noMcpSpec.systemPrompt).not.toContain("computer_*");
    expect(noMcpSpec.systemPrompt).not.toContain("image_generate");
  });

  it("omits progress-line instructions from non-interactive routine and group prompts", async () => {
    const { runtime, antigravity, agyBot, claudeBot } = await setup({
      withWildbotsMcp: true,
    });

    // Routine one-shot prompt omits `# Progress updates`.
    const routine = await runtime.saveRoutine({
      botId: agyBot.id,
      name: "Daily check",
      prompt: "Summarize updates.",
      schedule: "0 8 * * *",
      enabled: true,
    });
    await runtime.experienceRequest({
      operation: "run",
      profile: agyBot.id,
      routineId: routine.id,
      requestId: "routine-no-progress",
      senderId: "sam",
    });
    const routineOpened = await vi.waitFor(
      () => {
        const entry = antigravity.opened.find(({ session }) => session.turns.length > 0);
        expect(entry).toBeDefined();
        return entry!;
      },
      { interval: 5 },
    );
    expect(routineOpened.spec.systemPrompt).not.toContain("# Progress updates");
    expect(routineOpened.spec.systemPrompt).not.toContain(progressLineInstructions);
    routineOpened.session.emit({
      type: "turn.completed",
      turnId: routineOpened.session.turns[0]!.turnId,
      text: "Done.",
      stopReason: "end_turn",
    });

    // Pooled group prompt omits `# Progress updates`.
    await runtime.groupRequest({
      operation: "create",
      roomId: "quiet-room",
      name: "Quiet",
      actorId: "sam",
      members: [
        { member_id: agyBot.id, profile: agyBot.id, handle: agyBot.id, display_name: agyBot.name },
        {
          member_id: claudeBot.id,
          profile: claudeBot.id,
          handle: claudeBot.id,
          display_name: claudeBot.name,
        },
      ],
    });
    await runtime.groupRequest({
      operation: "send",
      roomId: "quiet-room",
      requestId: "grp-no-progress",
      threadId: "thread-1",
      text: `@${agyBot.id} Quick status?`,
      actorId: "sam",
      actorName: "Sam",
    });
    const groupOpened = await vi.waitFor(
      () => {
        const entry = antigravity.opened[1];
        expect(entry?.session.turns.length).toBeGreaterThan(0);
        return entry!;
      },
      { interval: 5 },
    );
    expect(groupOpened.spec.systemPrompt).not.toContain("# Progress updates");
    expect(groupOpened.spec.systemPrompt).not.toContain(progressLineInstructions);
    groupOpened.session.emit({
      type: "turn.completed",
      turnId: groupOpened.session.turns[0]!.turnId,
      text: "All green.",
      stopReason: "end_turn",
    });
  });

  it("reports imageGeneration capability accurately based on imageGenerationAvailable and runtime state", async () => {
    const off = await setup();
    const offCaps = await off.runtime.capabilities(off.agyBot.id);
    expect(offCaps.imageGeneration.supported).toBe(false);
    expect(offCaps.imageGeneration.reason).toBeTruthy();

    const on = await setup({ imageGenerationAvailable: true });
    const onCaps = await on.runtime.capabilities(on.agyBot.id);
    expect(onCaps.imageGeneration).toEqual({ supported: true });

    await on.runtime.close();
    const closedCaps = await on.runtime.capabilities(on.agyBot.id);
    expect(closedCaps.imageGeneration.supported).toBe(false);
  });
});

describe("progress-line splitting on tool.started", () => {
  it("splits pre-tool text into an interim progress message and strips duplicated prefix on full-concatenation drivers", async () => {
    const { runtime, antigravity, agyBot } = await setup();
    const watchKinds: (string | undefined)[] = [];
    const unwatch = runtime.watch(agyBot.id, (kind) => watchKinds.push(kind));

    const sent = await runtime.submit(submission(agyBot.id, "full-concat", "Weather in Austin?"));
    const { session } = await nextSession(antigravity, sent.runId);
    const turnId = sent.runId!;

    session.emit({ type: "text.delta", turnId, delta: "I'll check today's forecast for Austin." });
    watchKinds.length = 0;

    session.emit({
      type: "tool.started",
      turnId,
      callId: "weather-1",
      name: "fetch_weather",
      arguments: '{"city":"Austin"}',
    });

    // Live inflight text resets immediately and structural watcher fires (kind === undefined).
    expect(watchKinds).toContain(undefined);
    expect(runtime.inflight(agyBot.id)?.message.text).toBe("");
    const liveProgress = runtime.turn(agyBot.id)?.turn.messages.find((m) => m.interim === true);
    expect(liveProgress).toMatchObject({
      id: `harness-progress-${turnId}-0`,
      role: "assistant",
      runId: turnId,
      interim: true,
      text: "I'll check today's forecast for Austin.",
    });
    expect(isProgressLine(liveProgress!)).toBe(true);
    expect(isConversationReply(liveProgress!)).toBe(false);

    // Persisted immediately so Live Talk and refetches observe it before the turn ends.
    const midConversation = await runtime.conversation(agyBot.id);
    expect(midConversation.messages).toContainEqual(
      expect.objectContaining({
        id: `harness-progress-${turnId}-0`,
        interim: true,
        text: "I'll check today's forecast for Austin.",
      }),
    );

    session.emit({
      type: "tool.completed",
      turnId,
      callId: "weather-1",
      name: "fetch_weather",
      output: "78F sunny",
    });
    session.emit({ type: "text.delta", turnId, delta: "\n\nIt's 78F and sunny in Austin." });

    // Full-concatenation driver (Antigravity/Grok) emits entire concatenated text in turn.completed.
    session.emit({
      type: "turn.completed",
      turnId,
      text: "I'll check today's forecast for Austin.\n\nIt's 78F and sunny in Austin.",
      stopReason: "end_turn",
    });

    const conv = await runtime.conversation(agyBot.id);
    expect(conv.messages).toMatchObject([
      { role: "user", text: "Weather in Austin?" },
      {
        id: `harness-progress-${turnId}-0`,
        role: "assistant",
        interim: true,
        text: "I'll check today's forecast for Austin.",
      },
      { role: "tool", text: "78F sunny" },
      {
        id: `harness-reply-${turnId}`,
        role: "assistant",
        text: "It's 78F and sunny in Austin.",
      },
    ]);
    expect(conv.messages.at(-1)?.interim).toBeUndefined();
    unwatch();
  });

  it("preserves final-only driver replies without losing text after splitting progress lines", async () => {
    const { runtime, claude, claudeBot } = await setup();
    const sent = await runtime.submit(submission(claudeBot.id, "final-only", "Check forecast"));
    const { session } = await nextSession(claude, sent.runId);
    const turnId = sent.runId!;

    session.emit({ type: "text.delta", turnId, delta: "Checking the forecast now." });
    session.emit({ type: "tool.started", turnId, callId: "t1", name: "weather" });
    session.emit({
      type: "tool.completed",
      turnId,
      callId: "t1",
      name: "weather",
      output: "Clear",
    });
    session.emit({ type: "text.delta", turnId, delta: "Clear skies all afternoon." });

    // Final-only driver (Claude/Pi) emits only the final assistant block in turn.completed.
    session.emit({
      type: "turn.completed",
      turnId,
      text: "Clear skies all afternoon.",
      stopReason: "end_turn",
    });

    const conv = await runtime.conversation(claudeBot.id);
    expect(conv.messages).toMatchObject([
      { role: "user", text: "Check forecast" },
      {
        id: `harness-progress-${turnId}-0`,
        role: "assistant",
        interim: true,
        text: "Checking the forecast now.",
      },
      { role: "tool", text: "Clear" },
      {
        id: `harness-reply-${turnId}`,
        role: "assistant",
        text: "Clear skies all afternoon.",
      },
    ]);
  });

  it.each([
    {
      name: "full-concatenation driver",
      driverKey: "antigravity" as const,
      finalEventText:
        "Checking the forecast.\n\nChecking the radar next.\n\nClear skies with zero rain expected.",
    },
    {
      name: "final-only driver",
      driverKey: "claude-code" as const,
      finalEventText: "Clear skies with zero rain expected.",
    },
  ])(
    "handles multi-tool turns with 2+ progress lines and parallel tool calls on a $name",
    async ({ driverKey, finalEventText }) => {
      const { runtime, antigravity, claude, agyBot, claudeBot } = await setup();
      const driver = driverKey === "antigravity" ? antigravity : claude;
      const bot = driverKey === "antigravity" ? agyBot : claudeBot;

      const sent = await runtime.submit(submission(bot.id, `multi-${driverKey}`, "Rain today?"));
      const { session } = await nextSession(driver, sent.runId);
      const turnId = sent.runId!;

      session.emit({ type: "text.delta", turnId, delta: "Checking the forecast." });
      session.emit({ type: "tool.started", turnId, callId: "c1", name: "forecast" });
      // Second parallel tool call with no intervening text must NOT emit an empty progress line.
      session.emit({ type: "tool.started", turnId, callId: "c2", name: "alerts" });
      session.emit({
        type: "tool.completed",
        turnId,
        callId: "c1",
        name: "forecast",
        output: "0%",
      });
      session.emit({
        type: "tool.completed",
        turnId,
        callId: "c2",
        name: "alerts",
        output: "none",
      });

      // Whitespace-only delta before a tool call must NOT emit an empty progress line either.
      session.emit({ type: "text.delta", turnId, delta: "\n\n" });
      session.emit({ type: "tool.started", turnId, callId: "c3", name: "noop" });
      session.emit({ type: "tool.completed", turnId, callId: "c3", name: "noop", output: "ok" });

      session.emit({ type: "text.delta", turnId, delta: "Checking the radar next." });
      session.emit({ type: "tool.started", turnId, callId: "c4", name: "radar" });
      session.emit({
        type: "tool.completed",
        turnId,
        callId: "c4",
        name: "radar",
        output: "clear",
      });

      session.emit({
        type: "text.delta",
        turnId,
        delta: "\n\nClear skies with zero rain expected.",
      });
      session.emit({
        type: "turn.completed",
        turnId,
        text: finalEventText,
        stopReason: "end_turn",
      });

      const conv = await runtime.conversation(bot.id);
      const progressLines = conv.messages.filter((m) => m.interim === true);
      expect(progressLines).toMatchObject([
        { id: `harness-progress-${turnId}-0`, text: "Checking the forecast." },
        { id: `harness-progress-${turnId}-1`, text: "Checking the radar next." },
      ]);
      const finalReplies = conv.messages.filter((m) => m.role === "assistant" && !m.interim);
      expect(finalReplies).toMatchObject([
        { id: `harness-reply-${turnId}`, text: "Clear skies with zero rain expected." },
      ]);
    },
  );

  it.each([
    {
      label: "full-concatenation (Antigravity)",
      driverKey: "antigravity" as const,
      repeatOnComplete: true,
    },
    { label: "final-text-only (Claude/Pi)", driverKey: "claude" as const, repeatOnComplete: false },
  ])(
    "promotes the last pre-tool answer into the canonical reply when a turn ends right after a tool call ($label)",
    async ({ driverKey, repeatOnComplete }) => {
      const env = await setup();
      const driver = driverKey === "antigravity" ? env.antigravity : env.claude;
      const bot = driverKey === "antigravity" ? env.agyBot : env.claudeBot;
      const sent = await env.runtime.submit(
        submission(bot.id, `promote-${driverKey}`, "Share report"),
      );
      const { session } = await nextSession(driver, sent.runId);
      const turnId = sent.runId!;

      // Step 1: genuine progress line before reading data.
      session.emit({ type: "text.delta", turnId, delta: "Pulling the weekly numbers." });
      session.emit({ type: "tool.started", turnId, callId: "c1", name: "read_data" });
      session.emit({
        type: "tool.completed",
        turnId,
        callId: "c1",
        name: "read_data",
        output: "ok",
      });

      // Step 2: full answer written right before file_share, followed by no extra text.
      session.emit({ type: "text.delta", turnId, delta: "Here is your weekly summary report." });
      session.emit({ type: "tool.started", turnId, callId: "c2", name: "file_share" });
      const shared = {
        id: `report-${driverKey}`,
        name: "report.pdf",
        mime: "application/pdf",
        size: 1024,
        url: `/api/files/report-${driverKey}`,
      };
      env.runtime.recordArtifact({ botId: bot.id, sessionKey: session.id, file: shared });
      session.emit({
        type: "tool.completed",
        turnId,
        callId: "c2",
        name: "file_share",
        output: "shared",
      });
      session.emit({
        type: "turn.completed",
        turnId,
        text: repeatOnComplete
          ? "Pulling the weekly numbers.Here is your weekly summary report."
          : "",
        stopReason: "end_turn",
      });

      const conv = await env.runtime.conversation(bot.id);
      const assistantRows = conv.messages.filter((m) => m.role === "assistant");
      expect(assistantRows).toMatchObject([
        { id: `harness-progress-${turnId}-0`, interim: true, text: "Pulling the weekly numbers." },
        {
          id: `harness-reply-${turnId}`,
          text: "Here is your weekly summary report.",
          files: [shared],
        },
      ]);
      expect(assistantRows[1]!.interim).toBeUndefined();
      // transcript_sync.messageCount must match the actual persisted row count (no drift from promoting the interim row).
      expect(env.store.transcripts.syncState(bot.id)?.messageCount).toBe(conv.messages.length);
    },
  );

  it("redacts bot secrets in emitted progress lines", async () => {
    const { runtime, store, antigravity, agyBot } = await setup();
    const secret = "TOP_SECRET_PROGRESS_TOKEN_42";
    store.secrets.setSecret({ kind: "bot", id: agyBot.id }, "TOKEN", secret, "sam");

    const sent = await runtime.submit(submission(agyBot.id, "redact-progress", "Check token"));
    const { session } = await nextSession(antigravity, sent.runId);
    const turnId = sent.runId!;

    session.emit({ type: "text.delta", turnId, delta: `Checking with ${secret} now.` });
    session.emit({ type: "tool.started", turnId, callId: "c1", name: "check" });

    const liveProgress = runtime.turn(agyBot.id)?.turn.messages.find((m) => m.interim === true);
    expect(liveProgress?.text).toBe("Checking with [REDACTED] now.");
    expect(liveProgress?.text).not.toContain(secret);

    session.emit({ type: "tool.completed", turnId, callId: "c1", name: "check", output: "ok" });
    session.emit({
      type: "turn.completed",
      turnId,
      text: `Checking with ${secret} now.\n\nAll good.`,
      stopReason: "end_turn",
    });
    const conv = await runtime.conversation(agyBot.id);
    expect(JSON.stringify(conv.messages)).not.toContain(secret);
  });
});

describe("onTurnUsage metering across interactive, one-shot, and group turns", () => {
  it("merges multi-event usage without double-counting and fires once per interactive turn (completed or interrupted)", async () => {
    const recorded: HarnessTurnUsage[] = [];
    const { runtime, antigravity, agyBot } = await setup({
      onTurnUsage: (entry) => recorded.push(entry),
    });

    // Turn 1: ACP-style usage_update (context) + cumulative update + final result.usage.
    const first = await runtime.submit(submission(agyBot.id, "u1", "First"));
    const { session } = await nextSession(antigravity, first.runId);
    const turn1 = first.runId!;
    session.emit({
      type: "usage.reported",
      turnId: turn1,
      contextTokens: 1_200,
      contextWindow: 1_000_000,
    });
    session.emit({ type: "usage.reported", turnId: turn1, inputTokens: 100, outputTokens: 20 });
    session.emit({ type: "usage.reported", turnId: turn1, inputTokens: 350, outputTokens: 85 });
    session.emit({ type: "turn.completed", turnId: turn1, text: "Done", stopReason: "end_turn" });

    expect(recorded).toEqual([
      {
        botId: agyBot.id,
        runId: turn1,
        model: "model-1",
        inputTokens: 350,
        outputTokens: 85,
        cachedInputTokens: 0,
        source: "chat",
        contextTokens: 1_200,
        contextWindow: 1_000_000,
      },
    ]);

    // Turn 2: no usage.reported emitted -> callback is NOT invoked.
    const second = await runtime.submit(submission(agyBot.id, "u2", "Second"));
    await vi.waitFor(() => expect(session.turns).toHaveLength(2), { interval: 5 });
    session.emit({
      type: "turn.completed",
      turnId: second.runId!,
      text: "No usage",
      stopReason: "end_turn",
    });
    expect(recorded).toHaveLength(1);

    // Turn 3: stopped/interrupted turn that reported usage still fires once.
    const third = await runtime.submit(submission(agyBot.id, "u3", "Third"));
    await vi.waitFor(() => expect(session.turns).toHaveLength(3), { interval: 5 });
    const turn3 = third.runId!;
    session.emit({
      type: "usage.reported",
      turnId: turn3,
      inputTokens: 42,
      outputTokens: 13,
      contextTokens: 55,
      contextWindow: 200_000,
    });
    await runtime.stop(agyBot.id, turn3);

    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toEqual({
      botId: agyBot.id,
      runId: turn3,
      model: "model-1",
      inputTokens: 42,
      outputTokens: 13,
      cachedInputTokens: 0,
      source: "chat",
      contextTokens: 55,
      contextWindow: 200_000,
    });
  });

  it("reports token usage once for one-shot routine turns", async () => {
    const recorded: HarnessTurnUsage[] = [];
    const { runtime, antigravity, agyBot } = await setup({
      onTurnUsage: (entry) => recorded.push(entry),
    });

    const routine = await runtime.saveRoutine({
      botId: agyBot.id,
      name: "Morning brief",
      prompt: "Summarize tasks.",
      schedule: "0 8 * * *",
      enabled: true,
    });

    await runtime.experienceRequest({
      operation: "run",
      profile: agyBot.id,
      routineId: routine.id,
      requestId: "trial-usage-1",
      senderId: "sam",
    });

    const opened = await vi.waitFor(
      () => {
        const entry = antigravity.opened.find(({ session }) => session.turns.length > 0);
        expect(entry).toBeDefined();
        return entry!;
      },
      { interval: 5 },
    );
    const turnId = opened.session.turns[0]!.turnId;
    opened.session.emit({
      type: "usage.reported",
      turnId,
      inputTokens: 500,
      outputTokens: 120,
      contextTokens: 620,
      contextWindow: 500_000,
    });
    opened.session.emit({
      type: "turn.completed",
      turnId,
      text: "All tasks on track.",
      stopReason: "end_turn",
    });

    await vi.waitFor(() => expect(recorded).toHaveLength(1), { interval: 5 });
    expect(recorded[0]).toEqual({
      botId: agyBot.id,
      runId: turnId,
      model: "model-1",
      inputTokens: 500,
      outputTokens: 120,
      cachedInputTokens: 0,
      source: "routine",
      contextTokens: 620,
      contextWindow: 500_000,
    });
  });

  it("reports token usage once for pooled group turns", async () => {
    const recorded: HarnessTurnUsage[] = [];
    const { runtime, antigravity, agyBot, claudeBot } = await setup({
      onTurnUsage: (entry) => recorded.push(entry),
    });

    await runtime.groupRequest({
      operation: "create",
      roomId: "barn-room",
      name: "Barn",
      actorId: "sam",
      members: [
        { member_id: agyBot.id, profile: agyBot.id, handle: agyBot.id, display_name: agyBot.name },
        {
          member_id: claudeBot.id,
          profile: claudeBot.id,
          handle: claudeBot.id,
          display_name: claudeBot.name,
        },
      ],
    });
    await runtime.groupRequest({
      operation: "send",
      roomId: "barn-room",
      requestId: "grp-usage-1",
      threadId: "thread-1",
      text: `@${agyBot.id} Status update?`,
      actorId: "sam",
      actorName: "Sam",
    });

    const opened = await vi.waitFor(
      () => {
        const entry = antigravity.opened.find(({ session }) => session.turns.length > 0);
        expect(entry).toBeDefined();
        return entry!;
      },
      { interval: 5 },
    );
    const turnId = opened.session.turns[0]!.turnId;
    opened.session.emit({
      type: "usage.reported",
      turnId,
      inputTokens: 210,
      outputTokens: 64,
      contextTokens: 274,
      contextWindow: 128_000,
    });
    opened.session.emit({
      type: "turn.completed",
      turnId,
      text: "Fences look solid.",
      stopReason: "end_turn",
    });

    await vi.waitFor(() => expect(recorded).toHaveLength(1), { interval: 5 });
    expect(recorded[0]).toEqual({
      botId: agyBot.id,
      runId: turnId,
      model: "model-1",
      inputTokens: 210,
      outputTokens: 64,
      cachedInputTokens: 0,
      source: "group",
      contextTokens: 274,
      contextWindow: 128_000,
    });
  });

  it("persists turn usage into store.usage and surfaces real totals through experienceRequest usage", async () => {
    const { runtime, store, antigravity, agyBot } = await setup();

    const sent = await runtime.submit(submission(agyBot.id, "usage-persist-1", "Count tokens"));
    const { session } = await nextSession(antigravity, sent.runId);
    const turnId = sent.runId!;
    session.emit({
      type: "usage.reported",
      turnId,
      inputTokens: 820,
      outputTokens: 195,
      contextTokens: 1_015,
      contextWindow: 200_000,
    });
    session.emit({ type: "turn.completed", turnId, text: "Counted.", stopReason: "end_turn" });

    expect(store.usage.summarize(agyBot.id, 0)).toEqual({
      inputTokens: 820,
      outputTokens: 195,
      turns: 1,
    });

    const usageReport = (await runtime.experienceRequest({
      operation: "usage",
      profile: agyBot.id,
      days: 7,
    })) as { inputTokens: number; outputTokens: number; partial: boolean };
    expect(usageReport.inputTokens).toBe(820);
    expect(usageReport.outputTokens).toBe(195);
    expect(usageReport.partial).toBe(false);
  });
});

describe("pooled group turn artifacts", () => {
  it("attaches artifacts recorded on the pooled group session to the group message without leaking to the next turn", async () => {
    const { runtime, antigravity, agyBot, claudeBot } = await setup();

    await runtime.groupRequest({
      operation: "create",
      roomId: "design-room",
      name: "Design",
      actorId: "sam",
      members: [
        { member_id: agyBot.id, profile: agyBot.id, handle: agyBot.id, display_name: agyBot.name },
        {
          member_id: claudeBot.id,
          profile: claudeBot.id,
          handle: claudeBot.id,
          display_name: claudeBot.name,
        },
      ],
    });

    await runtime.groupRequest({
      operation: "send",
      roomId: "design-room",
      requestId: "grp-art-1",
      threadId: "thread-1",
      text: `@${agyBot.id} Share the mock.`,
      actorId: "sam",
      actorName: "Sam",
    });

    const opened = await vi.waitFor(
      () => {
        const entry = antigravity.opened.find(({ session }) => session.turns.length > 0);
        expect(entry).toBeDefined();
        return entry!;
      },
      { interval: 5 },
    );
    const turn1 = opened.session.turns[0]!.turnId;
    const sharedFile = {
      id: "grp-file-1",
      name: "wireframe.png",
      mime: "image/png",
      size: 2048,
      url: "/api/files/grp-file-1?sig=test",
    };
    runtime.recordArtifact({
      botId: agyBot.id,
      sessionKey: opened.session.id,
      scheduled: true,
      file: sharedFile,
    });
    opened.session.emit({
      type: "turn.completed",
      turnId: turn1,
      text: "Here is the wireframe.",
      stopReason: "end_turn",
    });

    await vi.waitFor(
      async () => {
        const page = (await runtime.groupRequest({
          operation: "log",
          roomId: "design-room",
          since: 0,
        })) as { events: Array<{ kind: string; payload: Record<string, unknown> }> };
        const replies = page.events.filter((e) => e.kind === "message.member");
        expect(replies).toHaveLength(1);
        expect(replies[0]!.payload.files).toEqual([sharedFile]);
      },
      { interval: 10 },
    );

    // Second turn on the same pooled session emits no artifacts and must not inherit turn 1's file.
    await runtime.groupRequest({
      operation: "send",
      roomId: "design-room",
      requestId: "grp-art-2",
      threadId: "thread-1",
      text: `@${agyBot.id} Any notes?`,
      actorId: "sam",
      actorName: "Sam",
    });
    await vi.waitFor(() => expect(opened.session.turns).toHaveLength(2), { interval: 5 });
    const turn2 = opened.session.turns[1]!.turnId;
    opened.session.emit({
      type: "turn.completed",
      turnId: turn2,
      text: "Looks ready.",
      stopReason: "end_turn",
    });

    await vi.waitFor(
      async () => {
        const page = (await runtime.groupRequest({
          operation: "log",
          roomId: "design-room",
          since: 0,
        })) as { events: Array<{ kind: string; payload: Record<string, unknown> }> };
        const replies = page.events.filter((e) => e.kind === "message.member");
        expect(replies).toHaveLength(2);
        expect(replies[1]!.payload.text).toBe("Looks ready.");
        expect(replies[1]!.payload.files).toBeUndefined();
      },
      { interval: 10 },
    );
  });
});
