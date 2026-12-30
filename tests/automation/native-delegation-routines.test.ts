import { quietLog } from "../../src/server/logging.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conflict } from "../../src/shared/errors.js";
import { agentEnvelope, type GroupPage } from "../../src/shared/collaboration.js";
import { scheduledPost } from "../../src/shared/group-activity.js";
import type {
  HarnessDriver,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../../src/server/harness/driver.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { Store } from "../../src/server/store.js";
import { signIn } from "../helpers/server.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

class StubSession implements HarnessSession {
  private listener?: (event: HarnessEvent) => void;
  readonly providerSessionId: string;
  constructor(
    readonly id: string,
    private readonly reply: (input: HarnessTurnInput) => string,
  ) {
    this.providerSessionId = `provider-${id}`;
  }
  events(listener: (event: HarnessEvent) => void) {
    this.listener = listener;
    return () => {
      delete this.listener;
    };
  }
  async startTurn(input: HarnessTurnInput) {
    this.listener?.({ type: "turn.started", turnId: input.turnId });
    const text = this.reply(input);
    this.listener?.({ type: "text.delta", turnId: input.turnId, delta: text });
    this.listener?.({ type: "turn.completed", turnId: input.turnId, text });
  }
  async answerQuestion() {}
  async interrupt() {}
  async close() {}
}

class StubDriver implements HarnessDriver {
  readonly id = "codex" as const;
  readonly displayName = "Codex";
  readonly capabilities = {
    nativeSteering: false,
    resumable: true,
    supportsMcp: true,
    supportsImages: false,
    supportsReasoning: false,
    supportsSpeed: false,
  };
  readonly specs: HarnessSessionSpec[] = [];
  nextReply: (spec: HarnessSessionSpec, input: HarnessTurnInput) => string = () => "ok";

  async probe() {
    return { available: true };
  }
  async listModels() {
    return [
      {
        id: "openai",
        name: "OpenAI",
        authenticated: true,
        models: [{ id: "gpt-5.4", name: "GPT-5.4", available: true }],
      },
    ];
  }
  async openSession(spec: HarnessSessionSpec) {
    this.specs.push(spec);
    return new StubSession(spec.sessionKey, (input) => this.nextReply(spec, input));
  }
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "wildbots-native-delegation-"));
  const store = new Store(join(dir, "app.sqlite"));
  store.accounts.user({ id: "local-one", email: "one@localhost.invalid", name: "Alice" });
  store.accounts.user({ id: "local-two", email: "two@localhost.invalid", name: "Bob" });
  store.managedBots.upsertCredential({
    id: "cred-1",
    label: "API key",
    kind: "api_key",
    vendor: "openai",
    envVar: "TEST_OPENAI_KEY",
    allowedHarnesses: ["codex"],
  });
  process.env.TEST_OPENAI_KEY = "test-key";
  const driver = new StubDriver();
  const runtime = createHarnessRuntime({
    store,
    drivers: { codex: driver },
    workspaceRoot: join(dir, "harness"),
    files: fileSigner(store.files.fileKeys()),
  });

  const makeBot = (id: string, name: string, shared: boolean, ownerId: string) =>
    store.managedBots.upsertManagedBot({
      id,
      name,
      description: `${name} helper`,
      instructions: `You are ${name}.`,
      harness: "codex",
      model: "gpt-5.4",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId,
      ownerOsUser: "",
      shared,
      credentialId: "cred-1",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: ["wildbots"],
      createdAt: 1,
      updatedAt: 1,
    });

  makeBot("alice-main", "Alice Main", false, "local-one");
  makeBot("alice-side", "Alice Side", false, "local-one");
  makeBot("bob-private", "Bob Private", false, "local-two");
  makeBot("shared-ops", "Shared Ops", true, "local-one");

  cleanups.push(async () => {
    delete process.env.TEST_OPENAI_KEY;
    await runtime.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { store, runtime, driver, dir };
}

describe("native delegation policy, main assistant check-ins, and routine group delivery", () => {
  it("enforces live delegation scope from store, injects roster into system prompt, and delivers agent-envelope handoffs", async () => {
    const { store, runtime, driver } = await setup();
    store.personalState.savePreferences("local-one", {
      ...store.personalState.preferences("local-one"),
      mainBotId: "alice-main",
    });

    // Refuses handoff to an assistant outside the active policy (e.g. Bob's private bot).
    await expect(
      runtime.deliverBotMessage({
        sourceBotId: "alice-main",
        targetBotId: "bob-private",
        message: "secret peek",
      }),
    ).rejects.toThrow(Conflict);

    // Allowed handoff enqueues and formats as an agentEnvelope message without human sender.
    driver.nextReply = () => "Handled by Alice Side";
    await runtime.deliverBotMessage({
      sourceBotId: "alice-main",
      targetBotId: "alice-side",
      message: "Please check the calendar.",
    });

    // Wait for drain to finish the turn.
    await new Promise((resolve) => setTimeout(resolve, 40));
    const convo = await runtime.conversation("alice-side");
    const userMsg = convo.messages.find((m) => m.role === "user");
    expect(userMsg).toBeDefined();
    expect(userMsg?.sender).toBeUndefined();
    expect(agentEnvelope(userMsg!)).toEqual({
      name: "Alice Main",
      handle: "alice-main",
      text: "Please check the calendar.",
    });

    // Verify main assistant system prompt includes roster guidance.
    await runtime.submit({
      requestId: "req-main-prompt",
      botId: "alice-main",
      senderId: "local-one",
      text: "hello",
      attachments: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const mainSpec = driver.specs.find((s) => s.botId === "alice-main");
    expect(mainSpec?.systemPrompt).toContain("# Household assistants");
    expect(mainSpec?.systemPrompt).toContain("Alice's main assistant");
    expect(mainSpec?.systemPrompt).toContain("asynchronous one-way handoff");
    expect(mainSpec?.systemPrompt).toContain('{ status: "sent" }');
    expect(mainSpec?.systemPrompt).toContain("`alice-side` (Alice Side)");
    expect(mainSpec?.systemPrompt).toContain("`shared-ops` (Shared Ops)");
  });

  it("gates WildBots MCP prompt sections when wildbots MCP is disabled while keeping main-assistant identity", async () => {
    const { store, runtime, driver } = await setup();
    store.personalState.savePreferences("local-one", {
      ...store.personalState.preferences("local-one"),
      mainBotId: "alice-main",
    });
    const mainBot = store.managedBots.getManagedBot("alice-main")!;
    store.managedBots.upsertManagedBot({ ...mainBot, enabledMcpServers: [] });
    const sharedBot = store.managedBots.getManagedBot("shared-ops")!;
    store.managedBots.upsertManagedBot({ ...sharedBot, enabledMcpServers: [] });

    await runtime.submit({
      requestId: "req-main-no-mcp",
      botId: "alice-main",
      senderId: "local-one",
      text: "hello",
      attachments: [],
    });
    await runtime.submit({
      requestId: "req-shared-no-mcp",
      botId: "shared-ops",
      senderId: "local-one",
      text: "hello",
      attachments: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const mainSpec = driver.specs.find((s) => s.botId === "alice-main");
    expect(mainSpec?.systemPrompt).toContain("# Household assistants");
    expect(mainSpec?.systemPrompt).toContain("Alice's main assistant in WildBots.");
    expect(mainSpec?.systemPrompt).not.toContain("# Memory & skills");
    expect(mainSpec?.systemPrompt).not.toContain("# Vault & secrets");
    expect(mainSpec?.systemPrompt).not.toContain("# Tasks & external actions");
    expect(mainSpec?.systemPrompt).not.toContain("message_bot");
    expect(mainSpec?.systemPrompt).not.toContain("`alice-side`");

    const sharedSpec = driver.specs.find((s) => s.botId === "shared-ops");
    expect(sharedSpec?.systemPrompt).not.toContain("# Household assistants");
    expect(sharedSpec?.systemPrompt).not.toContain("# Memory & skills");
    expect(sharedSpec?.systemPrompt).not.toContain("# Vault & secrets");
    expect(sharedSpec?.systemPrompt).not.toContain("# Tasks & external actions");
    expect(sharedSpec?.systemPrompt).not.toContain("message_bot");
  });

  it("persists agent activity origin on bot handoff prompts and replies so Home preview stays unaffected", async () => {
    const { store, runtime, driver } = await setup();

    // First, complete a normal human turn so alice-side has a Home conversation preview.
    driver.nextReply = () => "Your morning agenda is ready.";
    await runtime.submit({
      requestId: "req-human-agenda",
      botId: "alice-side",
      senderId: "local-one",
      text: "Show my agenda",
      attachments: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(store.transcripts.latestPreview("alice-side")?.text).toBe(
      "Your morning agenda is ready.",
    );

    // Now deliver a bot-to-bot handoff from alice-main to alice-side.
    driver.nextReply = () => "Internal handoff reply that should stay in activity.";
    await runtime.deliverBotMessage({
      sourceBotId: "alice-main",
      targetBotId: "alice-side",
      message: "Sync calendar behind the scenes.",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const page = store.transcripts.listPage("alice-side", { limit: 20 });
    const handoffPrompt = page.messages.find((m) =>
      m.text.includes("Sync calendar behind the scenes."),
    );
    const handoffReply = page.messages.find((m) =>
      m.text.includes("Internal handoff reply that should stay in activity."),
    );
    const expectedOrigin = {
      kind: "agent",
      visibility: "activity",
      name: "Alice Main",
      handle: "alice-main",
    };
    expect(handoffPrompt?.origin).toEqual(expectedOrigin);
    expect(handoffReply?.origin).toEqual(expectedOrigin);

    // Home preview / bot listing must still show the human turn reply, not the bot handoff reply.
    expect(store.transcripts.latestPreview("alice-side")?.text).toBe(
      "Your morning agenda is ready.",
    );
    const bots = await runtime.listBots();
    expect(bots.find((b) => b.id === "alice-side")?.lastMessage?.text).toBe(
      "Your morning agenda is ready.",
    );
  });

  it("rejects self-messaging, interrupted targets, and bot-to-bot hop chains beyond 3 hops, and adds no sender name to bot handoffs", async () => {
    const { runtime } = await setup();
    const receivedInputs: { botId: string; input: HarnessTurnInput }[] = [];
    const pendingTurns = new Map<
      string,
      {
        input: HarnessTurnInput;
        listener?: (event: HarnessEvent) => void;
        finish: (text?: string) => void;
      }
    >();

    // Use a manual-control driver so we can inspect active handoff turns, senderName, and hop chains.
    const dir = await mkdtemp(join(tmpdir(), "wildbots-handoff-guards-"));
    const manualDriver: HarnessDriver = {
      id: "claude-code",
      displayName: "Claude Code",
      capabilities: {
        nativeSteering: false,
        resumable: true,
        supportsMcp: true,
        supportsImages: false,
        supportsReasoning: false,
        supportsSpeed: false,
      },
      async probe() {
        return { available: true };
      },
      async listModels() {
        return [
          {
            id: "anthropic",
            name: "Anthropic",
            authenticated: true,
            models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet", available: true }],
          },
        ];
      },
      async openSession(spec) {
        let listener: ((event: HarnessEvent) => void) | undefined;
        return {
          id: spec.sessionKey,
          providerSessionId: `provider-${spec.sessionKey}`,
          events(fn) {
            listener = fn;
            return () => {
              listener = undefined;
            };
          },
          async startTurn(input) {
            receivedInputs.push({ botId: spec.botId, input });
            listener?.({ type: "turn.started", turnId: input.turnId });
            pendingTurns.set(spec.botId, {
              input,
              ...(listener !== undefined ? { listener } : {}),
              finish(text = "done") {
                listener?.({ type: "turn.completed", turnId: input.turnId, text });
              },
            });
          },
          async answerQuestion() {},
          async interrupt() {},
          async close() {},
        };
      },
    };
    const guardStore = new Store(join(dir, "app.sqlite"));
    guardStore.accounts.user({ id: "local-one", email: "one@localhost.invalid", name: "Alice" });
    guardStore.managedBots.upsertCredential({
      id: "cred-claude",
      label: "Claude key",
      kind: "api_key",
      vendor: "anthropic",
      envVar: "TEST_ANTHROPIC_KEY",
      allowedHarnesses: ["claude-code"],
    });
    process.env.TEST_ANTHROPIC_KEY = "test-key";
    for (const [id, name] of [
      ["bot-a", "Bot A"],
      ["bot-b", "Bot B"],
    ] as const) {
      guardStore.managedBots.upsertManagedBot({
        id,
        name,
        description: `${name} helper`,
        instructions: `You are ${name}.`,
        harness: "claude-code",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
        reasoning: "",
        speed: "",
        ownerId: "local-one",
        ownerOsUser: "",
        shared: true,
        credentialId: "cred-claude",
        enabledTools: [],
        enabledSkills: [],
        enabledMcpServers: ["wildbots"],
        createdAt: 1,
        updatedAt: 1,
      });
    }
    const guardRuntime = createHarnessRuntime({
      store: guardStore,
      drivers: { "claude-code": manualDriver },
      workspaceRoot: join(dir, "harness"),
      files: fileSigner(guardStore.files.fileKeys()),
    });
    cleanups.push(async () => {
      delete process.env.TEST_ANTHROPIC_KEY;
      await guardRuntime.close();
      guardStore.close();
      await rm(dir, { recursive: true, force: true });
    });

    // 1. Self-message is rejected with a clear Conflict error.
    await expect(
      runtime.deliverBotMessage({
        sourceBotId: "alice-main",
        targetBotId: "alice-main",
        message: "Talking to myself",
      }),
    ).rejects.toThrow("An assistant cannot message itself.");

    // 2. A person's turn on a shared assistant names them.
    await guardRuntime.submit({
      requestId: "req-human-claude",
      botId: "bot-a",
      senderId: "local-one",
      text: "Kick off work",
      attachments: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(receivedInputs[0]?.input.text).toBe("Alice: Kick off work");

    // 3. Hop 1 (A -> B): succeeds, adds no second name to the handoff text, and sets inflight origin.
    await guardRuntime.deliverBotMessage({
      sourceBotId: "bot-a",
      targetBotId: "bot-b",
      message: "Hop 1",
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(receivedInputs[1]?.botId).toBe("bot-b");
    expect(receivedInputs[1]?.input.text).toBe("Message from Bot A (@bot-a): Hop 1");
    expect(guardRuntime.inflight("bot-b")?.message.origin).toEqual({
      kind: "agent",
      visibility: "activity",
      name: "Bot A",
      handle: "bot-a",
    });

    // Tool messages emitted during a handoff turn also inherit the handoff origin.
    const hop1Turn = pendingTurns.get("bot-b")!;
    hop1Turn.listener?.({
      type: "tool.started",
      turnId: hop1Turn.input.turnId,
      callId: "call-1",
      name: "mcp__wildbots__memory_read",
      arguments: "{}",
    });
    hop1Turn.listener?.({
      type: "tool.completed",
      turnId: hop1Turn.input.turnId,
      callId: "call-1",
      name: "mcp__wildbots__memory_read",
      output: "ok",
    });
    const hop1ToolMsg = guardStore.transcripts
      .listPage("bot-b", { limit: 10 })
      .messages.find((m) => m.role === "tool");
    expect(hop1ToolMsg?.origin).toEqual({
      kind: "agent",
      visibility: "activity",
      name: "Bot A",
      handle: "bot-a",
    });

    // Finish bot-a's human turn so bot-a can accept hop 2 immediately.
    pendingTurns.get("bot-a")!.finish("sent to B");
    pendingTurns.delete("bot-a");
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Hop 2 (B -> A): succeeds while B is at depth 1.
    await guardRuntime.deliverBotMessage({
      sourceBotId: "bot-b",
      targetBotId: "bot-a",
      message: "Hop 2",
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pendingTurns.has("bot-a")).toBe(true);

    // Finish bot-b's hop 1 turn so bot-b can accept hop 3 immediately.
    pendingTurns.get("bot-b")!.finish("sent to A");
    pendingTurns.delete("bot-b");
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Hop 3 (A -> B): succeeds while A is at depth 2.
    await guardRuntime.deliverBotMessage({
      sourceBotId: "bot-a",
      targetBotId: "bot-b",
      message: "Hop 3",
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pendingTurns.has("bot-b")).toBe(true);

    // Finish bot-a's hop 2 turn.
    pendingTurns.get("bot-a")!.finish("sent to B again");
    pendingTurns.delete("bot-a");
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Hop 4 (B -> A): rejected because B is at depth 3 (nextDepth = 4 > MAX_BOT_HANDOFF_HOPS).
    await expect(
      guardRuntime.deliverBotMessage({
        sourceBotId: "bot-b",
        targetBotId: "bot-a",
        message: "Hop 4 should fail",
      }),
    ).rejects.toThrow(
      "Bot-to-bot handoff limit reached. Let a household member step in before continuing.",
    );

    // 4. Interrupted target rejects incoming handoff instead of silently enqueueing.
    await guardRuntime.stop("bot-b");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(
      guardRuntime.deliverBotMessage({
        sourceBotId: "bot-a",
        targetBotId: "bot-b",
        message: "Are you awake?",
      }),
    ).rejects.toThrow(
      "Bot B is paused on an interrupted turn and cannot accept handoff messages right now.",
    );
    expect(guardStore.queue.list("bot-b")).toHaveLength(0);
  });

  it("activates a Main Assistant and creates managed check-ins natively through the HTTP API", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wildbots-main-http-"));
    const store = new Store(join(dir, "app.sqlite"));
    store.accounts.user({ id: "local-one", email: "one@localhost.invalid", name: "Alice" });
    store.managedBots.upsertCredential({
      id: "cred-1",
      label: "API key",
      kind: "api_key",
      vendor: "openai",
      envVar: "TEST_OPENAI_KEY",
      allowedHarnesses: ["codex"],
    });
    process.env.TEST_OPENAI_KEY = "test-key";
    store.managedBots.upsertManagedBot({
      id: "alice-main",
      name: "Alice Main",
      description: "",
      instructions: "You are Alice Main.",
      harness: "codex",
      model: "gpt-5.4",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "local-one",
      ownerOsUser: "",
      shared: false,
      credentialId: "cred-1",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: ["wildbots"],
      createdAt: 1,
      updatedAt: 1,
    });
    const runtime = createHarnessRuntime({
      store,
      drivers: { codex: new StubDriver() },
      workspaceRoot: join(dir, "harness"),
      files: fileSigner(store.files.fileKeys()),
    });
    const config = loadConfig({
      LOCAL_DEV_AUTH: "true",
      APP_ORIGIN: "http://127.0.0.1:3000",
      APP_DATABASE: ":memory:",
    });
    const { app } = await createApp(config, runtime, { store, background: false });
    cleanups.push(async () => {
      delete process.env.TEST_OPENAI_KEY;
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });
    const alice = signIn(store, "http://127.0.0.1:3000", "local-one");

    const setMain = await app.inject({
      method: "PUT",
      url: "/api/preferences/main",
      headers: alice,
      payload: { botId: "alice-main" },
    });
    expect(setMain.statusCode).toBe(200);

    const setCheckIns = await app.inject({
      method: "PUT",
      url: "/api/preferences/check-ins",
      headers: alice,
      payload: { enabled: true, everyHours: 2, timezone: "America/Chicago" },
    });
    expect(setCheckIns.statusCode).toBe(200);

    const routines = await runtime.routines("alice-main");
    expect(routines).toHaveLength(1);
    expect(routines[0]!.name).toBe("Check-ins");
    expect(store.checkIns.isCheckIn("alice-main", routines[0]!.id)).toBe(true);
  });

  it("recalls only shared personal facts for a topic when other assistants have more than fits", async () => {
    const { store, runtime, driver } = await setup();
    const add = (botId: string, key: string, content: string, kind: "user" | "memory" = "user") => {
      store.memory.updateSettings(botId, { autoApply: true });
      expect(
        store.memory.proposeMemoryEdit(
          botId,
          { op: "add", key, content, kind },
          { origin: "learning", reason: "Preference" },
        ).status,
      ).toBe("applied");
    };
    add("alice-side", "orchard", "Use cedar in the orchard.");
    for (let i = 0; i < 5; i++) add("alice-side", "other-" + i, "Other plans. ".repeat(80));
    add("alice-side", "orchard.other", "Orchard budget is private.", "memory");
    add("bob-private", "orchard.bob", "Bob prefers elm for the orchard.");
    add("shared-ops", "orchard.public", "Shared orchard note.");
    await runtime.submit({
      botId: "alice-main",
      requestId: "recall",
      text: "Which material for the orchard?",
      attachments: [],
      senderId: "local-one",
    });
    await vi.waitFor(() =>
      expect(driver.specs[0]?.systemPrompt).toContain("Use cedar in the orchard."),
    );
    const prompt = driver.specs[0]!.systemPrompt!;
    expect(prompt).not.toMatch(/Orchard budget|Bob prefers elm|Shared orchard note/);
    expect(prompt.split("# Shared personal memory\n")[1]!.length).toBeLessThanOrEqual(4000);
  });

  it("observes local check-in hours and only carries delivered reminders into the next check", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    vi.setSystemTime(new Date("2026-12-10T03:59:00Z"));
    const { store, runtime, driver } = await setup();
    const botId = "alice-main",
      userId = "local-one";
    const timezone = "America/Chicago";
    store.personalState.savePreferences(userId, {
      ...store.personalState.preferences(userId),
      mainBotId: botId,
      checkIns: { enabled: true, everyHours: 2, timezone },
    });
    const routine = await runtime.saveRoutine({
      botId,
      name: "Check-ins",
      schedule: "every 2h",
      enabled: true,
      timezone,
      prompt: "Legacy prompt",
    });
    store.checkIns.track({ botId, jobId: routine.id, userId });
    const checks: string[] = [];
    driver.nextReply = (_, input) => {
      checks.push(input.text);
      return checks.length === 1 ? "The crew is waiting at the gate." : "[SILENT]";
    };
    const run = async (requestId: string, date: string) => {
      vi.setSystemTime(new Date(date));
      await runtime.experienceRequest({
        operation: "run",
        profile: botId,
        routineId: routine.id,
        requestId,
        senderId: userId,
      });
      await vi.waitFor(() =>
        expect(store.nativeRoutines.get(routine.id)?.lastStatus).not.toBe("running"),
      );
      return store.nativeRoutines.listRuns(routine.id)[0]!;
    };
    expect((await run("last-check", "2026-12-10T03:59:00Z")).delivered).toBe(true);
    expect((await run("quiet-start", "2026-12-10T04:00:00Z")).status).toBe("suppressed");
    expect((await run("quiet-end", "2026-12-10T12:59:00Z")).status).toBe("suppressed");
    expect(checks).toHaveLength(1);
    const undelivered = store.nativeRoutines.claimManual(routine.id, Date.now());
    store.nativeRoutines.recordCompletion(
      undelivered.run.id,
      Date.now(),
      "Private unsent text",
      false,
    );
    await run("next-day", "2026-12-10T13:00:00Z");
    expect(checks).toHaveLength(2);
    expect(checks[1]).toContain("The crew is waiting at the gate.");
    expect(checks[1]).not.toContain("Private unsent text");
    expect(checks[1]).toContain("followUpAt");
  });

  it("reads inclusive native windows in newest-first tie order and scopes output to the bot and routine", async () => {
    const { store, runtime } = await setup();
    const botId = "alice-main";
    const input = { botId, name: "Daily", prompt: "Check", schedule: "every 1h", enabled: true };
    const routine = await runtime.saveRoutine(input);
    const other = await runtime.saveRoutine({ ...input, name: "Other" });
    const record = (time: number, text: string) => {
      const { run } = store.nativeRoutines.claimManual(routine.id, time);
      store.nativeRoutines.recordCompletion(run.id, time, text, false);
      return run.id;
    };
    const old = record(-1, "older");
    const first = record(0, "first");
    const second = record(0, "second");
    const newest = record(1, "newest");
    const ids = async (since?: number) =>
      (await runtime.routineResults(botId, routine.id, since)).map((row) => row.id);
    expect(await ids(0)).toEqual([newest, second, first]);
    expect(await ids(2)).toEqual([]);
    expect(await ids()).toEqual([newest, second, first, old]);
    expect((await runtime.routineOutput(botId, routine.id, old)).messages[0]?.text).toBe("older");
    await expect(runtime.routineOutput(botId, other.id, old)).rejects.toThrow(
      "Routine output not found.",
    );
    await expect(runtime.routineOutput("bob-private", routine.id, old)).rejects.toThrow(
      "Routine not found.",
    );
  });

  it("uses only the latest three runs of the same assistant for prompt context", async () => {
    const { store, runtime, driver } = await setup();
    const botId = "alice-main";
    const input = { botId, prompt: "Check", schedule: "every 1h", enabled: true };
    const source = await runtime.saveRoutine({ ...input, name: "Source" });
    const stale = await runtime.saveRoutine({ ...input, name: "Stale" });
    const foreign = await runtime.saveRoutine({ ...input, name: "Foreign", botId: "bob-private" });
    const routine = await runtime.saveRoutine({
      ...input,
      name: "Daily",
      contextFrom: [source.id, stale.id, foreign.id],
    });
    for (const [id, texts] of [
      [source.id, ["older", "latest useful", " ", ""]],
      [stale.id, ["too old", "", " ", ""]],
      [foreign.id, ["private"]],
    ] as const) {
      for (const text of texts) {
        const { run } = store.nativeRoutines.claimManual(id, 100);
        store.nativeRoutines.recordCompletion(run.id, 100, text, false);
      }
    }
    let prompt = "";
    driver.nextReply = (_, input) => {
      prompt = input.text;
      return "Done";
    };
    await runtime.experienceRequest({
      operation: "run",
      profile: botId,
      routineId: routine.id,
      requestId: "run-context",
      senderId: "local-one",
    });
    await vi.waitFor(() => expect(prompt).toContain("latest useful"));
    expect(prompt).not.toContain("too old");
    expect(prompt).not.toContain("private");
  });

  it("delivers routine output to target group chats as scheduledPost events and triggers @mentioned members", async () => {
    const { store, runtime, driver } = await setup();
    await runtime.groupRequest({
      operation: "create",
      roomId: "ops-room",
      name: "Ops Sync",
      members: [
        {
          member_id: "shared-ops",
          profile: "shared-ops",
          handle: "shared-ops",
          display_name: "Shared Ops",
        },
        {
          member_id: "alice-side",
          profile: "alice-side",
          handle: "alice-side",
          display_name: "Alice Side",
        },
      ],
      actorId: "local-one",
    });

    const saved = await runtime.saveRoutine({
      botId: "shared-ops",
      name: "Morning Digest",
      prompt: "Summarize ops.",
      schedule: "every 1h",
      enabled: true,
      roomIds: ["ops-room"],
    });
    expect(saved.roomIds).toEqual(["ops-room"]);

    // Simulate the scheduler running and delivering a message mentioning @alice-side.
    driver.nextReply = (_spec, input) =>
      input.text.includes("Morning Digest") || input.text.includes("Summarize ops")
        ? "All systems nominal. @alice-side please review the checklist."
        : "Reviewed the checklist!";

    // Mark the routine due with missed_policy='run_once' so the scheduler catches up immediately on start.
    store.db
      .prepare("UPDATE native_routines SET next_run_at=?, missed_policy='run_once' WHERE id=?")
      .run(Date.now() - 1000, saved.id);
    const dir2 = await mkdtemp(join(tmpdir(), "wildbots-sched-"));
    const runtime2 = createHarnessRuntime({
      store,
      drivers: { codex: driver },
      workspaceRoot: dir2,
      files: fileSigner(store.files.fileKeys()),
      startScheduler: true,
    });
    cleanups.push(async () => {
      await runtime2.close();
      await rm(dir2, { recursive: true, force: true });
    });

    // Wait for routine execution + group mention reply to settle.
    let page: GroupPage = { events: [], cursor: 0, latest_seq: 0, has_more: false };
    for (let i = 0; i < 60; i++) {
      page = (await runtime2.groupRequest({
        operation: "log",
        roomId: "ops-room",
        since: 0,
      })) as GroupPage;
      if (page.events.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(page.events.length).toBeGreaterThanOrEqual(2);
    expect(scheduledPost(page.events[0]!)).toEqual({ name: "Morning Digest", failed: false });
    expect(page.events[0]!.payload.text).toContain("All systems nominal.");
    expect(page.events[1]).toMatchObject({
      kind: "message.member",
      actor: { id: "alice-side" },
      payload: { text: "Reviewed the checklist!" },
    });

    // The scheduled delivery written to the bot's transcript carries canonical routineId and runId on origin.
    const runs = store.nativeRoutines.listRuns(saved.id);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    const transcript = store.transcripts.listPage("shared-ops", { limit: 20 }).messages;
    const delivered = transcript.find((msg) => msg.id === `routine-run-${runs[0]!.id}`);
    expect(delivered?.origin).toEqual({
      kind: "scheduled",
      visibility: "conversation",
      name: "Morning Digest",
      title: "Morning Digest",
      routineId: saved.id,
      runId: runs[0]!.id,
    });
  });

  it("emits redacted RuntimeEvents for delivered, failed, and interrupted native routine runs and skips silent completions", async () => {
    const { store, runtime, driver } = await setup();
    store.secrets.setSecret(
      { kind: "bot", id: "shared-ops" },
      "API_TOKEN",
      "super-secret-routine-token-12345",
      "local-one",
    );
    const routine = await runtime.saveRoutine({
      botId: "shared-ops",
      name: "Status Check",
      prompt: "Check status.",
      schedule: "every 1h",
      enabled: true,
    });
    const eventsFor = () =>
      store.db
        .prepare("SELECT id,value FROM notification_events ORDER BY rowid ASC")
        .all()
        .map((row) => JSON.parse((row as { value: string }).value));

    // 1. Delivered completion emits a completed event with redacted excerpt <= 240 chars.
    driver.nextReply = () =>
      `All green with super-secret-routine-token-12345 ${"word ".repeat(80)}`;
    await runtime.experienceRequest({
      operation: "run",
      profile: "shared-ops",
      routineId: routine.id,
      requestId: "ev-delivered",
      senderId: "local-one",
    });
    await vi.waitFor(() =>
      expect(store.nativeRoutines.listRuns(routine.id)[0]?.status).toBe("completed"),
    );
    const deliveredRun = store.nativeRoutines.listRuns(routine.id)[0]!;
    const deliveredEvent = eventsFor().find(
      (event) => event.id === `harness:routine:${deliveredRun.id}`,
    );
    expect(deliveredEvent).toMatchObject({
      id: `harness:routine:${deliveredRun.id}`,
      botId: "shared-ops",
      routineId: routine.id,
      runId: deliveredRun.id,
      kind: "completed",
      title: "Status Check",
    });
    expect(deliveredEvent.body).not.toContain("super-secret-routine-token-12345");
    expect(deliveredEvent.body.length).toBeLessThanOrEqual(240);
    expect(Number.isFinite(Date.parse(deliveredEvent.occurredAt))).toBe(true);

    // 2. Non-delivered silent completion emits NO RuntimeEvent.
    const countBeforeSilent = eventsFor().length;
    driver.nextReply = () => "[SILENT]";
    await runtime.experienceRequest({
      operation: "run",
      profile: "shared-ops",
      routineId: routine.id,
      requestId: "ev-silent",
      senderId: "local-one",
    });
    await vi.waitFor(() =>
      expect(store.nativeRoutines.listRuns(routine.id)[0]?.status).toBe("completed"),
    );
    expect(store.nativeRoutines.listRuns(routine.id)[0]?.delivered).toBe(false);
    expect(eventsFor()).toHaveLength(countBeforeSilent);

    // 3. Failure emits a failed event with redacted error.
    driver.nextReply = () => {
      throw new Error("Boom super-secret-routine-token-12345");
    };
    await runtime.experienceRequest({
      operation: "run",
      profile: "shared-ops",
      routineId: routine.id,
      requestId: "ev-failed",
      senderId: "local-one",
    });
    await vi.waitFor(() =>
      expect(store.nativeRoutines.listRuns(routine.id)[0]?.status).toBe("failed"),
    );
    const failedRun = store.nativeRoutines.listRuns(routine.id)[0]!;
    const failedEvent = eventsFor().find((event) => event.id === `harness:routine:${failedRun.id}`);
    expect(failedEvent).toMatchObject({
      id: `harness:routine:${failedRun.id}`,
      botId: "shared-ops",
      routineId: routine.id,
      runId: failedRun.id,
      kind: "failed",
      title: "Status Check",
    });
    expect(failedEvent.body).not.toContain("super-secret-routine-token-12345");
    expect(failedEvent.body).toContain("Boom");

    // 4. Listener errors in onSettled never break scheduler bookkeeping, and interruptions notify onSettled.
    const { NativeScheduler } = await import("../../src/server/scheduler.js");
    const onError = vi.fn();
    const failingScheduler = new NativeScheduler(store.nativeRoutines, {
      log: quietLog,
      executeRun: () => "healthy output",
      onDeliver: () => true,
      onSettled: () => {
        throw new Error("listener boom");
      },
      onError,
    });
    const settled = await failingScheduler.runNow(routine.id);
    expect(settled?.status).toBe("completed");
    expect(settled?.delivered).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(store.nativeRoutines.get(routine.id)?.lastStatus).toBe("completed");

    const settledRuns: string[] = [];
    const interruptScheduler = new NativeScheduler(store.nativeRoutines, {
      log: quietLog,
      executeRun: (_routine, _run, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
        }),
      onDeliver: () => true,
      onSettled: (_routine, run) => {
        settledRuns.push(`${run.status}:${run.error ?? ""}`);
      },
    });
    const pendingRun = interruptScheduler.runNow(routine.id);
    await vi.waitFor(() =>
      expect(store.nativeRoutines.get(routine.id)?.lastStatus).toBe("running"),
    );
    expect(interruptScheduler.stopRun(routine.id)).toBe(true);
    const interrupted = await pendingRun;
    expect(interrupted?.status).toBe("interrupted");
    expect(settledRuns).toEqual(["interrupted:Routine stopped."]);
  });

  it("tracks and clears Morning Brief recipients across enable, disable, and main-assistant changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wildbots-brief-recipients-"));
    const store = new Store(join(dir, "app.sqlite"));
    store.accounts.user({ id: "local-one", email: "one@localhost.invalid", name: "Alice" });
    store.managedBots.upsertCredential({
      id: "cred-1",
      label: "API key",
      kind: "api_key",
      vendor: "openai",
      envVar: "TEST_OPENAI_KEY",
      allowedHarnesses: ["codex"],
    });
    process.env.TEST_OPENAI_KEY = "test-key";
    store.managedBots.upsertManagedBot({
      id: "alice-main",
      name: "Alice Main",
      description: "",
      instructions: "You are Alice Main.",
      harness: "codex",
      model: "gpt-5.4",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "local-one",
      ownerOsUser: "",
      shared: false,
      credentialId: "cred-1",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: ["wildbots"],
      createdAt: 1,
      updatedAt: 1,
    });
    const runtime = createHarnessRuntime({
      store,
      drivers: { codex: new StubDriver() },
      workspaceRoot: join(dir, "harness"),
      files: fileSigner(store.files.fileKeys()),
    });
    const config = loadConfig({
      LOCAL_DEV_AUTH: "true",
      APP_ORIGIN: "http://127.0.0.1:3000",
      APP_DATABASE: ":memory:",
    });
    const { app } = await createApp(config, runtime, { store, background: false });
    cleanups.push(async () => {
      delete process.env.TEST_OPENAI_KEY;
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });
    const alice = signIn(store, "http://127.0.0.1:3000", "local-one");

    await app.inject({
      method: "PUT",
      url: "/api/preferences/main",
      headers: alice,
      payload: { botId: "alice-main" },
    });
    const enable = await app.inject({
      method: "PUT",
      url: "/api/preferences/morning-brief",
      headers: alice,
      payload: { enabled: true, timeOfDay: "07:30", timezone: "America/Chicago" },
    });
    expect(enable.statusCode).toBe(200);
    const brief = (await runtime.routines("alice-main"))[0]!;
    expect(store.routines.getRoutineRecipients("alice-main", brief.id)).toEqual(["local-one"]);

    // Disable clears recipients.
    const disable = await app.inject({
      method: "PUT",
      url: "/api/preferences/morning-brief",
      headers: alice,
      payload: { enabled: false, timeOfDay: "07:30", timezone: "America/Chicago" },
    });
    expect(disable.statusCode).toBe(200);
    expect(store.routines.getRoutineRecipients("alice-main", brief.id)).toEqual([]);

    // Re-enable then clear main assistant also clears recipients via removeManagedRoutinesForBot.
    const reenable = await app.inject({
      method: "PUT",
      url: "/api/preferences/morning-brief",
      headers: alice,
      payload: { enabled: true, timeOfDay: "07:30", timezone: "America/Chicago" },
    });
    expect(reenable.statusCode).toBe(200);
    const brief2 = (await runtime.routines("alice-main"))[0]!;
    expect(store.routines.getRoutineRecipients("alice-main", brief2.id)).toEqual(["local-one"]);
    const clearMain = await app.inject({
      method: "PUT",
      url: "/api/preferences/main",
      headers: alice,
      payload: { botId: null },
    });
    expect(clearMain.statusCode).toBe(200);
    expect(store.routines.getRoutineRecipients("alice-main", brief2.id)).toEqual([]);
  });
});
