import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactAgents, Roster } from "../src/server/bot-access.js";
import { fileSigner } from "../src/server/file-signer.js";
import type {
  HarnessDriver,
  HarnessEvent,
  HarnessMcpServerSpec,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../src/server/harness/driver.js";
import { createLaunchPolicy } from "../src/server/harness/launch-policy.js";
import { createMaintenanceScheduler } from "../src/server/harness/maintenance.js";
import { createNativeVaultService } from "../src/server/harness/native-vault.js";
import { createPromptBuilder } from "../src/server/harness/prompt-builder.js";
import { createHarnessRuntime } from "../src/server/harness/runtime.js";
import { createStageLogger } from "../src/server/harness/runtime-log.js";
import { createTurnFailures } from "../src/server/harness/turn-failure.js";
import { quietLog } from "../src/server/logging.js";
import { HarnessSessionCoordinator } from "../src/server/harness/session-coordinator.js";
import {
  createTurnEngine,
  type ActiveTurn,
  type GroupTurn,
} from "../src/server/harness/turn-engine.js";
import { createWorkspaceFileStore } from "../src/server/harness/workspace-files.js";
import { Store } from "../src/server/store.js";

class MockSession implements HarnessSession {
  private listener?: (event: HarnessEvent) => void;
  readonly turns: HarnessTurnInput[] = [];
  closed = false;
  interrupted = false;
  providerSessionId: string;
  beforeClose?: () => Promise<void>;
  onStartTurn?: (input: HarnessTurnInput, session: MockSession) => Promise<void> | void;
  onInterrupt?: (turnId?: string) => Promise<void> | void;

  constructor(
    readonly id: string,
    readonly spec: HarnessSessionSpec,
    providerSessionId?: string,
  ) {
    this.providerSessionId = providerSessionId ?? spec.resumeSessionId ?? `prov-${id}`;
  }

  events(listener: (event: HarnessEvent) => void) {
    this.listener = listener;
    listener({ type: "session.ready", providerSessionId: this.providerSessionId });
    return () => {
      this.listener = undefined;
    };
  }

  emit(event: HarnessEvent) {
    this.listener?.(event);
  }

  async startTurn(input: HarnessTurnInput) {
    this.turns.push(input);
    this.emit({ type: "turn.started", turnId: input.turnId });
    await this.onStartTurn?.(input, this);
  }

  async steer(input: HarnessTurnInput) {
    this.turns.push(input);
  }

  async answerQuestion() {}

  async interrupt(turnId?: string) {
    this.interrupted = true;
    await this.onInterrupt?.(turnId);
  }

  async close() {
    await this.beforeClose?.();
    this.closed = true;
  }
}

class MockDriver implements HarnessDriver {
  readonly displayName: string;
  readonly capabilities = {
    nativeSteering: true,
    resumable: true,
    supportsMcp: true,
    supportsImages: true,
    supportsReasoning: true,
    supportsSpeed: true,
  };
  readonly opened: MockSession[] = [];
  onOpen?: (spec: HarnessSessionSpec) => Promise<MockSession> | MockSession;

  constructor(readonly id: "codex" | "claude-code" = "codex") {
    this.displayName = id;
  }

  async probe() {
    return { available: true };
  }

  async listModels() {
    return [
      {
        id: this.id === "codex" ? "openai" : "anthropic",
        name: this.displayName,
        authenticated: true,
        models: [
          {
            id: this.id === "codex" ? "gpt-5.4" : "claude-sonnet-4-6",
            name: this.id === "codex" ? "GPT-5.4" : "Claude Sonnet 4.6",
            available: true,
          },
        ],
      },
    ];
  }

  async openSession(spec: HarnessSessionSpec) {
    const session = this.onOpen ? await this.onOpen(spec) : new MockSession(spec.sessionKey, spec);
    this.opened.push(session);
    return session;
  }
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function createEnv(
  options: {
    backgroundMaintenance?: boolean;
    idleSessionTtlMs?: number;
    now?: () => number;
    fallback?: { harness: "claude-code"; model: string; provider: string; credentialId?: string };
    fallbackCooldownMs?: number;
    defaultMcpServers?: (bot: { id: string }) => HarnessMcpServerSpec[];
    sharedOsUser?: string;
    memberOsUsers?: Record<string, string>;
    grantAcl?: (path: string, user: string, permissions: string) => Promise<void>;
    onTurnUsage?: (entry: {
      botId: string;
      runId?: string | null;
      model?: string | null;
      inputTokens: number;
      outputTokens: number;
      contextTokens?: number | null;
      contextWindow?: number | null;
    }) => void;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "wildbots-runtime-hardening-"));
  const store = new Store(":memory:");
  const files = fileSigner(store.files.fileKeys());
  const codex = new MockDriver("codex");
  const claude = new MockDriver("claude-code");
  const runtime = createHarnessRuntime({
    store,
    drivers: { codex, "claude-code": claude },
    workspaceRoot: dir,
    files,
    backgroundMaintenance: options.backgroundMaintenance ?? false,
    idleSessionTtlMs: options.idleSessionTtlMs ?? 60_000,
    now: options.now,
    fallback: options.fallback,
    fallbackCooldownMs: options.fallbackCooldownMs,
    defaultMcpServers: options.defaultMcpServers,
    sharedOsUser: options.sharedOsUser,
    memberOsUsers: options.memberOsUsers,
    grantAcl: options.grantAcl,
    onTurnUsage: options.onTurnUsage,
  });

  store.accounts.user({ id: "alice", name: "Alice", email: "alice@example.net" });
  store.accounts.user({ id: "bob", name: "Bob", email: "bob@example.net" });
  store.managedBots.upsertCredential({
    id: "codex-cred",
    label: "Codex Subscription",
    vendor: "openai",
    kind: "subscription",
    source: "cli_login",
    ownerId: "alice",
    allowedHarnesses: ["codex"],
  });
  store.managedBots.upsertCredential({
    id: "claude-fallback-cred",
    label: "Claude Household Key",
    vendor: "anthropic",
    kind: "api_key",
    source: "stored_key",
    allowedHarnesses: ["claude-code"],
  });
  store.secrets.setSecret(
    { kind: "household", id: "" },
    "provider_key:claude-fallback-cred",
    "sk-ant-test-fallback-key",
    "alice",
  );

  cleanups.push(async () => {
    await runtime.close().catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, store, files, codex, claude, runtime };
}

async function createBot(
  runtime: ReturnType<typeof createHarnessRuntime>,
  overrides: {
    name?: string;
    shared?: boolean;
    ownerId?: string;
    credentialId?: string;
    enabledMcpServers?: string[];
  } = {},
) {
  return runtime.saveBot({
    name: overrides.name ?? "Scout",
    harness: "codex",
    model: "gpt-5.4",
    instructions: "You are a helpful household assistant.",
    credentialId: overrides.credentialId ?? "codex-cred",
    ownerId: overrides.ownerId ?? "alice",
    shared: overrides.shared ?? true,
    ...(overrides.enabledMcpServers ? { enabledMcpServers: overrides.enabledMcpServers } : {}),
  });
}

function submitReq(botId: string, requestId: string, text: string, senderId = "alice") {
  return {
    botId,
    requestId,
    text,
    attachments: [],
    senderId,
    senderName: senderId === "bob" ? "Bob" : "Alice",
  };
}

describe("separate Unix accounts", () => {
  it("launches each assistant as the configured account without storing it", async () => {
    const granted: string[] = [];
    const { store, codex, runtime } = createEnv({
      sharedOsUser: "wildbots-shared",
      memberOsUsers: { "alice@example.net": "wildbots-alice" },
      grantAcl: async (_path, user) => {
        granted.push(user);
      },
    });
    // A sign-in lives in the account that made it: one for Alice's assistants, one for shared ones.
    store.managedBots.setLoginAccount("codex-cred", "wildbots-alice");
    store.managedBots.upsertCredential({
      ...store.managedBots.getCredential("codex-cred")!,
      id: "codex-shared",
      label: "Shared Codex",
    });
    store.managedBots.setLoginAccount("codex-shared", "wildbots-shared");
    const personal = await createBot(runtime, { name: "Diary", shared: false });
    const household = await createBot(runtime, {
      name: "Household",
      credentialId: "codex-shared",
    });
    for (const [botId, requestId] of [
      [personal.id, "as-alice"],
      [household.id, "as-shared"],
    ] as const)
      await runtime.submit(submitReq(botId, requestId, "hello"));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(2));

    expect(
      codex.opened.map((session) => session.spec.osUser).sort((a, b) => a!.localeCompare(b!)),
    ).toEqual(["wildbots-alice", "wildbots-shared"]);
    expect(new Set(granted)).toEqual(new Set(["wildbots-alice", "wildbots-shared"]));
    expect(store.managedBots.getManagedBot(personal.id)!.ownerOsUser).toBe("");
    expect(store.managedBots.getManagedBot(household.id)!.ownerOsUser).toBe("");
    await expect(
      createBot(runtime, { name: "Bob's", shared: false, ownerId: "bob" }),
    ).rejects.toThrow(/no Unix account of their own/);
  });
});

describe("routine scripts and routine validation", () => {
  it("runs routine scripts without server secrets and redacts their output wherever it lands", async () => {
    const prevVault = process.env.WILDBOTS_VAULT_KEY;
    const prevApns = process.env.APNS_KEY_ID;
    const prevVapid = process.env.VAPID_PRIVATE_KEY;
    process.env.WILDBOTS_VAULT_KEY = "super-secret-vault-key";
    process.env.APNS_KEY_ID = "apns-secret-id";
    process.env.VAPID_PRIVATE_KEY = "vapid-secret-key";
    cleanups.push(() => {
      if (prevVault === undefined) delete process.env.WILDBOTS_VAULT_KEY;
      else process.env.WILDBOTS_VAULT_KEY = prevVault;
      if (prevApns === undefined) delete process.env.APNS_KEY_ID;
      else process.env.APNS_KEY_ID = prevApns;
      if (prevVapid === undefined) delete process.env.VAPID_PRIVATE_KEY;
      else process.env.VAPID_PRIVATE_KEY = prevVapid;
    });

    const { store, runtime } = createEnv();
    const bot = await createBot(runtime);
    const peer = await createBot(runtime, { name: "Helper" });
    const botSecret = "top-secret-garden-token-9981";
    store.secrets.setSecret({ kind: "bot", id: bot.id }, "garden_api", botSecret, "alice");
    const room = store.nativeGroups.createRoom({
      name: "Patio",
      leadBotId: bot.id,
      memberBotIds: [bot.id, peer.id],
      createdBy: "alice",
    });

    // Script dumps env check + emits bot secret to stdout.
    const envScript = `${process.execPath} -e console.log(JSON.stringify({vault:process.env.WILDBOTS_VAULT_KEY||null,apns:process.env.APNS_KEY_ID||null,vapid:process.env.VAPID_PRIVATE_KEY||null,secret:'${botSecret}'}))`;
    const routine = await runtime.saveRoutine({
      botId: bot.id,
      name: "EnvCheck",
      prompt: "",
      script: envScript,
      noAgent: true,
      schedule: "every 1h",
      enabled: true,
      roomIds: [room.id],
    });

    await runtime.experienceRequest({
      operation: "run",
      profile: bot.id,
      routineId: routine.id,
      requestId: "trial-env-1",
      senderId: "alice",
    });

    await vi.waitFor(async () => {
      const runs = store.nativeRoutines.listRuns(routine.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.status).toBe("completed");
    });

    const listed = store.nativeRoutines.listRuns(routine.id)[0]!;
    const run = store.nativeRoutines.getRun(bot.id, routine.id, listed.id)!;
    expect(run.outputText).not.toContain("super-secret-vault-key");
    expect(run.outputText).not.toContain("apns-secret-id");
    expect(run.outputText).not.toContain("vapid-secret-key");
    expect(run.outputText).not.toContain(botSecret);
    expect(run.outputText).toContain('"vault":null');
    expect(run.outputText).toContain('"apns":null');
    expect(run.outputText).toContain('"vapid":null');
    expect(run.outputText).toContain("[REDACTED]");

    // Transcript delivery and group room delivery must also be redacted.
    const transcript = store.transcripts.listPage(bot.id, { limit: 10 }).messages;
    const deliveredMsg = transcript.find((m) => m.id === `routine-run-${run.id}`);
    expect(deliveredMsg).toBeDefined();
    expect(deliveredMsg!.text).not.toContain(botSecret);

    const groupMsgs = store.nativeGroups.listMessages(room.id, { limit: 10 });
    const groupDelivery = groupMsgs.find((m) => m.text.includes('"vault":null'));
    expect(groupDelivery?.text).toContain("[REDACTED]");
    expect(groupMsgs.some((m) => m.text.includes(botSecret))).toBe(false);
  });

  it("fails a routine script whose output passes 2 MiB", async () => {
    const { store, runtime } = createEnv();
    const bot = await createBot(runtime);
    const bigScript = `${process.execPath} -e process.stdout.write('x'.repeat(2_200_000))`;
    const bigRoutine = await runtime.saveRoutine({
      botId: bot.id,
      name: "TooBig",
      prompt: "",
      script: bigScript,
      noAgent: true,
      schedule: "every 1h",
      enabled: true,
    });
    await runtime.experienceRequest({
      operation: "run",
      profile: bot.id,
      routineId: bigRoutine.id,
      requestId: "trial-big-1",
      senderId: "alice",
    });
    await vi.waitFor(() => {
      const runs = store.nativeRoutines.listRuns(bigRoutine.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.status).toBe("failed");
    });
    expect(store.nativeRoutines.listRuns(bigRoutine.id)[0]!.error).toMatch(/2 MiB/i);
  });

  it("stops a running routine script", async () => {
    const { store, runtime } = createEnv();
    const bot = await createBot(runtime);
    const slowRoutine = await runtime.saveRoutine({
      botId: bot.id,
      name: "SlowScript",
      prompt: "",
      script: `${process.execPath} -e setTimeout(()=>{},30000)`,
      noAgent: true,
      schedule: "every 1h",
      enabled: true,
    });

    await runtime.experienceRequest({
      operation: "run",
      profile: bot.id,
      routineId: slowRoutine.id,
      requestId: "trial-slow-1",
      senderId: "alice",
    });

    await vi.waitFor(() => {
      const runs = store.nativeRoutines.listRuns(slowRoutine.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.status).toBe("running");
    });

    const stopped = await runtime.stopRoutineRun(bot.id, slowRoutine.id);
    expect(stopped).toBe(true);

    await vi.waitFor(() => {
      const runs = store.nativeRoutines.listRuns(slowRoutine.id);
      expect(runs[0]!.status).toBe("interrupted");
    });
  });

  it("never runs an isolated assistant's script as the server account", async () => {
    const grants: string[] = [];
    const { dir, store, runtime } = createEnv({
      sharedOsUser: "wildbots-shared-test",
      grantAcl: async (path, user) => {
        grants.push(`${user}:${path}`);
      },
    });
    store.managedBots.setLoginAccount("codex-cred", "wildbots-shared-test");
    const bot = await createBot(runtime);
    const routine = await runtime.saveRoutine({
      botId: bot.id,
      name: "Marker",
      prompt: "",
      script: `${process.execPath} -e require('fs').writeFileSync('ran-as-server','1')`,
      noAgent: true,
      schedule: "every 1h",
      enabled: true,
    });

    await runtime.experienceRequest({
      operation: "run",
      profile: bot.id,
      routineId: routine.id,
      requestId: "trial-marker-1",
      senderId: "alice",
    });

    // The script goes through sudo to the shared account, which this test host cannot become.
    await vi.waitFor(() =>
      expect(store.nativeRoutines.listRuns(routine.id)[0]?.status).toBe("failed"),
    );
    const cwd = join(dir, "workspaces", bot.id, "owner-wildbots-shared-test");
    expect(grants).toContain(`wildbots-shared-test:${cwd}`);
    expect(existsSync(join(cwd, "ran-as-server"))).toBe(false);
  });

  it.each([
    ["an hour past 23", { start: "24:00", end: "07:00" }],
    ["a missing leading zero", { start: "7:00", end: "22:00" }],
    ["an empty end", { start: "22:00", end: "" }],
  ])("rejects quiet hours with %s when a routine is updated", async (_label, quietHours) => {
    const { store, runtime } = createEnv();
    const bot = await createBot(runtime);
    const created = await runtime.saveRoutine({
      botId: bot.id,
      name: "Quiet",
      prompt: "Check in",
      schedule: "every 1h",
      enabled: true,
    });

    await expect(
      runtime.saveRoutine(
        {
          botId: bot.id,
          name: "Quiet",
          prompt: "Check in",
          schedule: "every 1h",
          enabled: true,
          quietHours,
        },
        created.id,
      ),
    ).rejects.toThrow("Enter quiet hours as HH:MM.");
    expect(store.nativeRoutines.get(created.id)!.quietHours).toBeNull();
  });

  it("saves valid quiet hours on update and keeps them when an update omits them", async () => {
    const { store, runtime } = createEnv();
    const bot = await createBot(runtime);
    const created = await runtime.saveRoutine({
      botId: bot.id,
      name: "Quiet",
      prompt: "Check in",
      schedule: "every 1h",
      enabled: true,
    });
    const update = { botId: bot.id, name: "Quiet", prompt: "Check in", schedule: "every 1h" };

    await runtime.saveRoutine(
      { ...update, enabled: true, quietHours: { start: "22:00", end: "07:00" } },
      created.id,
    );
    await runtime.saveRoutine({ ...update, enabled: false }, created.id);

    expect(store.nativeRoutines.get(created.id)!.quietHours).toEqual({
      start: "22:00",
      end: "07:00",
    });
  });

  it.each([
    ["a script-only routine", { prompt: "", noAgent: true }],
    ["a routine with instructions", { prompt: "Summarize", noAgent: false }],
  ])("keeps the script of %s when an update omits it, and clears it on null", async (_, body) => {
    const { store, runtime } = createEnv();
    const bot = await createBot(runtime);
    const base = { botId: bot.id, name: "Report", schedule: "every 1h", enabled: true };
    const created = await runtime.saveRoutine(
      { ...base, ...body, script: "reports/morning.sh" },
      undefined,
      { scriptAuthorId: "alice" },
    );
    expect(created.scriptOwner).toBe("Last saved by Alice.");

    // The routine route leaves out whatever did not change.
    const renamed = await runtime.saveRoutine(
      { ...base, name: "Renamed", prompt: body.prompt },
      created.id,
    );
    expect(renamed.script).toBe("reports/morning.sh");
    expect(renamed.scriptOwner).toBe("Last saved by Alice.");
    expect(store.nativeRoutines.get(created.id)!.scriptCommand).toBe("reports/morning.sh");

    const cleared = await runtime.saveRoutine(
      { ...base, prompt: "Just ask", script: null },
      created.id,
    );
    expect(cleared.script).toBeNull();
    expect(cleared.scriptOwner).toBeUndefined();
  });

  it("says whose assistant runs a script nobody was recorded for", async () => {
    const { runtime } = createEnv();
    const shared = await createBot(runtime, { name: "Household" });
    const personal = await createBot(runtime, { name: "Diary", shared: false });
    const save = (botId: string) =>
      runtime.saveRoutine({
        botId,
        name: "Old",
        prompt: "",
        script: "old.sh",
        noAgent: true,
        schedule: "every 1h",
        enabled: true,
      });
    expect((await save(shared.id)).scriptOwner).toBe(
      "Shared assistant. Who added this script was not recorded.",
    );
    expect((await save(personal.id)).scriptOwner).toBe(
      "Alice's assistant. Who added this script was not recorded.",
    );
  });
});

describe("windowed conversation context", () => {
  it("keeps provenance on file-bearing context rows so a private assistant's attachment is hidden", async () => {
    const { store, runtime } = createEnv();
    const sharedBot = await createBot(runtime, { name: "Household", shared: true });
    const privateBot = await createBot(runtime, {
      name: "AliceDiary",
      shared: false,
      ownerId: "alice",
    });
    store.presentations.savePresentation(privateBot.id, { ownerId: "alice", shared: false });

    const secretFile = {
      id: "file-private-1",
      name: "private-scan.png",
      mime: "image/png",
      url: "/api/files/file-private-1",
    };

    // Earlier turn with attachment from Alice's private assistant, followed by newer turns so it lands in window.context.
    store.transcripts.appendMessages(
      sharedBot.id,
      [
        {
          id: "m1",
          role: "user",
          text: `Message from AliceDiary (@${privateBot.id}): Here is the private attachment.`,
          files: [secretFile],
          origin: {
            kind: "agent",
            visibility: "activity",
            handle: privateBot.id,
            name: "AliceDiary",
          },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "m2",
          role: "assistant",
          text: "Noted from AliceDiary.",
          createdAt: "2026-01-01T00:00:05.000Z",
        },
        {
          id: "m3",
          role: "user",
          text: "Public turn 2",
          sender: { id: "bob", name: "Bob" },
          createdAt: "2026-01-01T00:01:00.000Z",
        },
        {
          id: "m4",
          role: "assistant",
          text: "Public reply 2",
          createdAt: "2026-01-01T00:01:05.000Z",
        },
      ],
      "harness",
    );

    const conv = await runtime.conversation(sharedBot.id, { window: { turns: 1 } });
    expect(conv.messages.map((m) => m.id)).toEqual(["m3", "m4"]);
    expect(conv.window?.context).toHaveLength(1);
    const ctxMsg = conv.window!.context![0]!;
    expect(ctxMsg.id).toBe("m1");
    expect(ctxMsg.text).toContain(privateBot.id);
    expect(ctxMsg.origin?.handle).toBe(privateBot.id);
    expect(ctxMsg.files).toEqual([secretFile]);

    // When Bob views this shared bot, redactAgents must detect Alice's private assistant and hide the file.
    const redact = await redactAgents(store, new Roster(runtime, store), "bob");
    const redactedCtx = redact.message(ctxMsg);
    expect(redactedCtx.files).toBeUndefined();
    expect(redactedCtx.text).not.toContain("private attachment");
  });
});

describe("scheduled MCP sessions", () => {
  it("opens MCP as interactive only for people's chats and never reuses a session across that line", async () => {
    const openedMcpCalls: { sessionKey: string; scheduled?: boolean }[] = [];
    const trackingMcp = (): HarnessMcpServerSpec[] => [
      {
        name: "wildbots",
        transport: "http",
        fingerprint: "wildbots-mcp",
        open: (ctx) => {
          openedMcpCalls.push({ sessionKey: ctx.sessionKey, scheduled: ctx.scheduled });
          return {
            spec: {
              name: "wildbots",
              transport: "http",
              url: "http://127.0.0.1:1/mcp",
            },
          };
        },
      },
    ];

    const { store, codex, runtime } = createEnv({ defaultMcpServers: trackingMcp });
    const bot = await createBot(runtime, { enabledMcpServers: ["wildbots"] });
    const peer = await createBot(runtime, { name: "Helper", enabledMcpServers: ["wildbots"] });

    // 1. warmSession -> scheduled: false
    await runtime.warmSession(bot.id);
    expect(openedMcpCalls).toHaveLength(1);
    expect(openedMcpCalls[0]!.scheduled).toBe(false);

    // 2. Interactive human turn -> reuses warm session (still scheduled: false, no new open needed)
    const r1 = await runtime.submit(submitReq(bot.id, "req-human-1", "Hi Scout"));
    await vi.waitFor(() => expect(codex.opened[0]!.turns).toHaveLength(1));
    expect(codex.opened).toHaveLength(1);
    codex.opened[0]!.emit({ type: "turn.completed", turnId: r1.runId!, text: "Hello Alice!" });
    await vi.waitFor(() => expect(store.sessions.getSession(bot.id)).toBeDefined());

    // 3. Bot-to-bot handoff -> scheduled: true AND must NOT reuse the interactive session!
    await runtime.deliverBotMessage({
      sourceBotId: "helper",
      targetBotId: bot.id,
      message: "Sync household calendar",
    });
    await vi.waitFor(() => expect(codex.opened).toHaveLength(2));
    expect(openedMcpCalls).toHaveLength(2);
    expect(openedMcpCalls[1]!.scheduled).toBe(true);
    const handoffSession = codex.opened[1]!;
    await vi.waitFor(() => expect(handoffSession.turns).toHaveLength(1));
    handoffSession.emit({
      type: "turn.completed",
      turnId: handoffSession.turns[0]!.turnId,
      text: "Synced.",
    });

    // 4. Routine prompt -> executeOneShotOn -> scheduled: true
    codex.onOpen = (spec) => {
      const s = new MockSession(spec.sessionKey, spec);
      s.onStartTurn = (input) => {
        s.emit({ type: "turn.completed", turnId: input.turnId, text: "Routine done." });
      };
      return s;
    };
    const routine = await runtime.saveRoutine({
      botId: bot.id,
      name: "ScheduledCheck",
      prompt: "Check systems",
      schedule: "every 1h",
      enabled: true,
    });
    await runtime.experienceRequest({
      operation: "run",
      profile: bot.id,
      routineId: routine.id,
      requestId: "trial-sched-1",
      senderId: "alice",
    });
    await vi.waitFor(() => expect(openedMcpCalls).toHaveLength(3));
    expect(openedMcpCalls[2]!.scheduled).toBe(true);

    // 5. Pooled group turn -> groupCoordinator.open -> scheduled: true
    const room = store.nativeGroups.createRoom({
      name: "Kitchen",
      leadBotId: bot.id,
      memberBotIds: [bot.id, peer.id],
      createdBy: "alice",
    });
    await runtime.groupRequest({
      operation: "send",
      roomId: room.id,
      requestId: "grp-1",
      threadId: "grp-thread-1",
      text: `@${bot.id} hello group`,
      actorId: "alice",
      actorName: "Alice",
    });
    await vi.waitFor(() => expect(openedMcpCalls.length).toBeGreaterThanOrEqual(4));
    expect(openedMcpCalls[3]!.scheduled).toBe(true);
  });
});

describe("persistent session continuity", () => {
  it("does not replay a fallback turn's own reply to the next turn during cooldown", async () => {
    let clock = 10_000;
    const { store, codex, claude, runtime } = createEnv({
      now: () => clock,
      fallback: {
        harness: "claude-code",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
        credentialId: "claude-fallback-cred",
      },
      fallbackCooldownMs: 60_000,
    });
    const bot = await createBot(runtime);

    // Turn 1: primary fails with 429 quota -> enters cooldown and falls back to Claude.
    const r1 = await runtime.submit(submitReq(bot.id, "req-fb-1", "First question"));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    await vi.waitFor(() => expect(codex.opened[0]!.turns).toHaveLength(1));
    codex.opened[0]!.emit({
      type: "turn.failed",
      turnId: r1.runId!,
      message: "429 RESOURCE_EXHAUSTED quota exceeded",
    });

    await vi.waitFor(() => expect(claude.opened).toHaveLength(1));
    const fbSession = claude.opened[0]!;
    await vi.waitFor(() => expect(fbSession.turns).toHaveLength(1));
    fbSession.emit({
      type: "turn.completed",
      turnId: r1.runId!,
      text: "Fallback answer to first question.",
    });

    await vi.waitFor(async () => {
      const conv = await runtime.conversation(bot.id);
      expect(conv.activity.state).toBe("idle");
    });
    // Fallback session must NOT be persisted to DB.
    expect(store.sessions.getSession(bot.id)).toBeUndefined();

    // Turn 2 during cooldown reuses the same live fallback session without re-injecting Turn 1's reply!
    const r2 = await runtime.submit(submitReq(bot.id, "req-fb-2", "Second question"));
    await vi.waitFor(() => expect(fbSession.turns).toHaveLength(2));
    expect(claude.opened).toHaveLength(1);
    expect(fbSession.turns[1]!.text).toBe("Alice: Second question");
    expect(fbSession.turns[1]!.text).not.toContain("Fallback answer to first question.");
    fbSession.emit({
      type: "turn.completed",
      turnId: r2.runId!,
      text: "Fallback answer to second question.",
    });
  });

  it("resends memory and task updates after a turn fails", async () => {
    const { store, codex, runtime } = createEnv();
    const bot = await createBot(runtime);

    // Turn 1 completes normally.
    const r1 = await runtime.submit(submitReq(bot.id, "req-d1", "Hello"));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const s1 = codex.opened[0]!;
    await vi.waitFor(() => expect(s1.turns).toHaveLength(1));
    s1.emit({ type: "turn.completed", turnId: r1.runId!, text: "Hi!" });
    await vi.waitFor(() => expect(store.sessions.getSession(bot.id)).toBeDefined());

    // Mutate memory and tasks.
    const proposed = store.memory.proposeMemoryEdit(
      bot.id,
      { op: "add", kind: "user", key: "alice.tea", content: "Alice drinks oolong tea." },
      { origin: "learning", reason: "test" },
    );
    if (proposed.status === "pending")
      store.memory.approveProposal(bot.id, proposed.revision.id, "user:test");
    store.tasks.create({
      botId: bot.id,
      title: "Fix greenhouse latch",
      createdBy: "alice",
    });

    // Newer failed deliveries must not occupy any of the 15 prompt slots.
    for (let index = 0; index < 15; index++) {
      const failed = store.tasks.create({
        botId: bot.id,
        title: "Undelivered " + index,
        createdBy: "alice",
        now: Date.now() + index + 1,
      });
      store.tasks.queueDelivery(failed, "alice", failed.title);
      store.tasks.settleDelivery(failed.id, failed.revision, "failed");
    }

    // Turn 2 receives delta prefix, then FAILS on the same live session.
    const r2 = await runtime.submit(submitReq(bot.id, "req-d2", "What tea do I like?"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(2));
    expect(s1.turns[1]!.text).toContain("Alice drinks oolong tea.");
    expect(s1.turns[1]!.text).toContain("Fix greenhouse latch");
    expect(s1.turns[1]!.text).not.toContain("Undelivered");
    s1.emit({ type: "turn.failed", turnId: r2.runId!, message: "transient model error" });
    await vi.waitFor(async () => {
      const conv = await runtime.conversation(bot.id);
      expect(conv.activity.state).toBe("failed");
    });

    // Turn 3 on the SAME session must STILL receive the memory/task deltas because Turn 2 failed!
    const r3 = await runtime.submit(submitReq(bot.id, "req-d3", "Try again please"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(3));
    expect(codex.opened).toHaveLength(1);
    expect(s1.turns[2]!.text).toContain("Alice drinks oolong tea.");
    expect(s1.turns[2]!.text).toContain("Fix greenhouse latch");
    s1.emit({ type: "turn.completed", turnId: r3.runId!, text: "You drink oolong tea." });
    await vi.waitFor(async () => {
      const conv = await runtime.conversation(bot.id);
      expect(conv.activity.state).toBe("idle");
    });

    // Turn 4 with no further changes receives NO redundant delta.
    const r4 = await runtime.submit(submitReq(bot.id, "req-d4", "Thanks"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(4));
    expect(s1.turns[3]!.text).toBe("Alice: Thanks");
    s1.emit({ type: "turn.completed", turnId: r4.runId!, text: "Welcome!" });
  });

  it("saves only the run IDs that still own rows above the watermark", async () => {
    const { store, codex, runtime } = createEnv();
    const bot = await createBot(runtime);
    const delivery = (id: string, text: string) =>
      store.transcripts.appendMessages(
        bot.id,
        [
          {
            id,
            role: "assistant",
            text,
            origin: {
              kind: "scheduled",
              visibility: "conversation",
              name: "Alert",
              title: "Alert",
            },
          },
        ],
        "harness",
      );
    const idle = () =>
      vi.waitFor(async () =>
        expect((await runtime.conversation(bot.id)).activity.state).toBe("idle"),
      );
    const r1 = await runtime.submit(submitReq(bot.id, "req-prune-1", "First"));
    await vi.waitFor(() => expect(codex.opened[0]?.turns).toHaveLength(1));
    const s1 = codex.opened[0]!;
    delivery("prune-delivery-1", "[Cron delivery: Alert]\n\nOne.");
    s1.emit({ type: "turn.completed", turnId: r1.runId!, text: "Reply one." });
    await idle();
    expect(store.sessions.getSession(bot.id)?.seenRunIds).toEqual([r1.runId]);

    const r2 = await runtime.submit(submitReq(bot.id, "req-prune-2", "Second"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(2));
    delivery("prune-delivery-2", "[Cron delivery: Alert]\n\nTwo.");
    s1.emit({ type: "turn.completed", turnId: r2.runId!, text: "Reply two." });
    await idle();
    // Turn one's rows now sit below the watermark, so only turn two can still be replayed.
    expect(store.sessions.getSession(bot.id)?.seenRunIds).toEqual([r2.runId]);

    const r3 = await runtime.submit(submitReq(bot.id, "req-prune-3", "Third"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(3));
    s1.emit({ type: "turn.completed", turnId: r3.runId!, text: "Reply three." });
    await idle();
    expect(store.sessions.getSession(bot.id)?.seenRunIds).toEqual([]);
  });

  it("keeps skipping the turn's own reply after a restart resumes the provider session", async () => {
    const { store, files, dir, codex, runtime } = createEnv();
    const bot = await createBot(runtime);
    const r1 = await runtime.submit(submitReq(bot.id, "req-res-1", "Check barn"));
    await vi.waitFor(() => expect(codex.opened[0]?.turns).toHaveLength(1));
    const s1 = codex.opened[0]!;
    store.transcripts.appendMessages(
      bot.id,
      [
        {
          id: "routine-run-resume-1",
          role: "assistant",
          text: "[Cron delivery: Freeze Alert]\n\nPipe heater tripped at 26F.",
          origin: {
            kind: "scheduled",
            visibility: "conversation",
            name: "Freeze Alert",
            title: "Freeze Alert",
          },
        },
      ],
      "harness",
    );
    s1.emit({ type: "turn.completed", turnId: r1.runId!, text: "Barn doors are latched." });
    await vi.waitFor(async () =>
      expect((await runtime.conversation(bot.id)).activity.state).toBe("idle"),
    );
    await runtime.close();

    // The server restarts: a new runtime over the same database resumes the stored provider session.
    const codex2 = new MockDriver("codex");
    const restarted = createHarnessRuntime({
      store,
      drivers: { codex: codex2, "claude-code": new MockDriver("claude-code") },
      workspaceRoot: dir,
      files,
      backgroundMaintenance: false,
      idleSessionTtlMs: 60_000,
    });
    cleanups.push(() => restarted.close().catch(() => {}));
    const r2 = await restarted.submit(submitReq(bot.id, "req-res-2", "Any alerts?"));
    await vi.waitFor(() => expect(codex2.opened[0]?.turns).toHaveLength(1));
    const resumed = codex2.opened[0]!;
    expect(resumed.spec.resumeSessionId).toBe(s1.providerSessionId);
    expect(resumed.turns[0]!.text).toContain("Pipe heater tripped at 26F.");
    expect(resumed.turns[0]!.text).not.toContain("Barn doors are latched.");
    resumed.emit({ type: "turn.completed", turnId: r2.runId!, text: "Yes." });
  });

  it("replays routine deliveries that land mid-turn without replaying the turn's own reply", async () => {
    const { store, codex, runtime } = createEnv();
    const bot = await createBot(runtime);

    // Turn 1 starts.
    const r1 = await runtime.submit(submitReq(bot.id, "req-oob-1", "Check barn"));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const s1 = codex.opened[0]!;
    await vi.waitFor(() => expect(s1.turns).toHaveLength(1));

    // Mid-turn, an out-of-band scheduled routine message lands in the transcript BEFORE Turn 1's reply.
    store.transcripts.appendMessages(
      bot.id,
      [
        {
          id: "routine-run-midturn-1",
          role: "assistant",
          text: "[Cron delivery: Freeze Alert]\n\nPipe heater tripped at 26F.",
          origin: {
            kind: "scheduled",
            visibility: "conversation",
            name: "Freeze Alert",
            title: "Freeze Alert",
          },
        },
      ],
      "harness",
    );

    // Turn 1 completes with its own reply (written AFTER the mid-turn routine message).
    s1.emit({ type: "turn.completed", turnId: r1.runId!, text: "Barn doors are latched." });
    await vi.waitFor(async () => {
      const conv = await runtime.conversation(bot.id);
      expect(conv.activity.state).toBe("idle");
    });

    // Turn 2 must receive the mid-turn routine delivery as a missed message, NOT Turn 1's own reply!
    const r2 = await runtime.submit(submitReq(bot.id, "req-oob-2", "Any alerts?"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(2));
    expect(s1.turns[1]!.text).toContain("Pipe heater tripped at 26F.");
    expect(s1.turns[1]!.text).not.toContain("Barn doors are latched.");
    s1.emit({ type: "turn.completed", turnId: r2.runId!, text: "Yes, pipe heater tripped." });
    await vi.waitFor(async () => {
      const conv = await runtime.conversation(bot.id);
      expect(conv.activity.state).toBe("idle");
    });

    // Turn 3 must NOT re-inject the already-seen routine delivery.
    const r3 = await runtime.submit(submitReq(bot.id, "req-oob-3", "Reset it"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(3));
    expect(s1.turns[2]!.text).toBe("Alice: Reset it");
    s1.emit({ type: "turn.completed", turnId: r3.runId!, text: "Reset done." });
    await vi.waitFor(async () => {
      const conv = await runtime.conversation(bot.id);
      expect(conv.activity.state).toBe("idle");
    });

    // Empty-reply turn: routine delivery lands after promptSeq with no reply written in finish().
    const r4 = await runtime.submit(submitReq(bot.id, "req-oob-4", "Silent check"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(4));
    store.transcripts.appendMessages(
      bot.id,
      [
        {
          id: "routine-run-midturn-2",
          role: "assistant",
          text: "[Cron delivery: Solar]\n\nBattery reached 100%.",
          origin: {
            kind: "scheduled",
            visibility: "conversation",
            name: "Solar",
            title: "Solar",
          },
        },
      ],
      "harness",
    );
    s1.emit({ type: "turn.completed", turnId: r4.runId!, text: "" });
    await vi.waitFor(async () => {
      const conv = await runtime.conversation(bot.id);
      expect(conv.activity.state).toBe("idle");
    });

    const r5 = await runtime.submit(submitReq(bot.id, "req-oob-5", "Battery status?"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(5));
    expect(s1.turns[4]!.text).toContain("Battery reached 100%.");
    s1.emit({ type: "turn.completed", turnId: r5.runId!, text: "Full at 100%." });
  });

  describe("warming races a turn", () => {
    const botId = "bot-race";
    const spec = (model = "gpt-5.4"): Omit<HarnessSessionSpec, "sessionKey"> => ({
      botId,
      cwd: "/tmp",
      model,
      systemPrompt: "Base instructions.",
      fullPermissions: true,
    });
    const gate = () => {
      let release!: () => void;
      let entered!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      return { release, released, entered, reached };
    };
    function setup() {
      const store = new Store(":memory:");
      cleanups.push(() => store.close());
      const coordinator = () => {
        const created = new HarnessSessionCoordinator<{ runId: string; promptSeq: number }>(
          store.transcripts,
          0.75,
          { idleTtlMs: 60_000, sessions: store.sessions },
        );
        cleanups.push(() => created.close().catch(() => {}));
        return created;
      };
      store.transcripts.appendMessages(
        botId,
        [{ id: "earlier", role: "user", text: "Earlier barn chat" }],
        "harness",
      );
      // The turn's prompt lands and the slot is reserved in one synchronous step, as drain() does.
      const startTurn = (
        target: HarnessSessionCoordinator<{ runId: string; promptSeq: number }>,
      ) => {
        store.transcripts.appendMessages(
          botId,
          [{ id: "prompt", role: "user", text: "Real user turn prompt" }],
          "harness",
        );
        const turn = {
          runId: "run-real",
          promptSeq: store.transcripts.messageSeq(botId, "prompt")!,
        };
        target.reserve(botId, turn);
        return turn;
      };
      return { store, coordinator, startTurn };
    }

    it("leaves the slot to a turn that reserved it while the old session closed", async () => {
      const { coordinator: make, startTurn } = setup();
      const coordinator = make();
      const driver = new MockDriver("codex");
      await coordinator.warm(botId, driver, spec("gpt-5.4"), () => {});
      const closing = gate();
      driver.opened[0]!.beforeClose = async () => {
        closing.entered();
        await closing.released;
      };

      // A changed model makes warm() dispose the old session first.
      const warming = coordinator.warm(botId, driver, spec("gpt-5.4-mini"), () => {});
      await closing.reached;
      const turn = startTurn(coordinator);
      const opening = coordinator.open(botId, turn, driver, spec("gpt-5.4-mini"), () => {});
      closing.release();

      expect(await warming).toBeUndefined();
      const session = (await opening) as MockSession;
      expect(driver.opened).toHaveLength(2);
      expect(driver.opened[1]).toBe(session);
      expect(session.spec.systemPrompt).toContain("Earlier barn chat");
      expect(session.spec.systemPrompt).not.toContain("Real user turn prompt");
      expect(coordinator.liveInfo(botId)?.lastSeq).toBe(turn.promptSeq);
    });

    it("keeps a prompt that lands during a failed resume out of the warm handoff", async () => {
      const { coordinator: make, startTurn } = setup();
      const driver = new MockDriver("codex");
      // A previous process persisted a resumable session.
      const before = make();
      const seed = { runId: "seed", promptSeq: 1 };
      before.reserve(botId, seed);
      await before.open(botId, seed, driver, spec(), () => {});
      before.markSynced(botId, { lastSeq: 1, persist: true });
      before.release(botId, seed);
      await before.close();

      const coordinator = make();
      const resuming = gate();
      driver.onOpen = async (opened) => {
        if (opened.resumeSessionId) {
          resuming.entered();
          await resuming.released;
          throw new Error("provider session expired");
        }
        return new MockSession(opened.sessionKey, opened);
      };
      const warming = coordinator.warm(botId, driver, spec(), () => {});
      await resuming.reached;
      const turn = startTurn(coordinator);
      const opening = coordinator.open(botId, turn, driver, spec(), () => {});
      resuming.release();

      const warmed = (await warming) as MockSession;
      // The turn reuses the warm session, and its prompt is sent once, as the turn input.
      expect(await opening).toBe(warmed);
      expect(warmed.spec.resumeSessionId).toBeUndefined();
      expect(warmed.spec.systemPrompt).toContain("Earlier barn chat");
      expect(warmed.spec.systemPrompt).not.toContain("Real user turn prompt");
      expect(coordinator.liveInfo(botId)).toMatchObject({ mode: "reused", lastSeq: 1 });
    });
  });
});

describe("deleting an assistant", () => {
  it("does not start maintenance whose session was still opening when the assistant was deleted", async () => {
    const { store, codex, runtime } = createEnv({ backgroundMaintenance: true });
    const bot = await createBot(runtime, { name: "Alpha" });
    store.transcripts.appendMessages(
      bot.id,
      [
        { id: `${bot.id}-m1`, role: "user", text: "Remember our barn schedule." },
        { id: `${bot.id}-m2`, role: "assistant", text: "Noted barn schedule." },
      ],
      "harness",
    );
    let maintSession: MockSession | undefined;
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    let openingMaint!: () => void;
    const maintOpening = new Promise<void>((resolve) => {
      openingMaint = resolve;
    });
    codex.onOpen = async (spec) => {
      const session = new MockSession(spec.sessionKey, spec);
      if (spec.sessionKey.startsWith("maintenance-")) {
        maintSession = session;
        openingMaint();
        await openGate;
      }
      return session;
    };
    const r1 = await runtime.submit(submitReq(bot.id, "req-open-1", "Check context"));
    await vi.waitFor(() => {
      const chat = codex.opened.find(
        (s) => s.spec.botId === bot.id && !s.spec.sessionKey.startsWith("maintenance-"),
      );
      expect(chat?.turns).toHaveLength(1);
    });
    const chat = codex.opened.find(
      (s) => s.spec.botId === bot.id && !s.spec.sessionKey.startsWith("maintenance-"),
    )!;
    chat.emit({
      type: "usage.reported",
      turnId: r1.runId!,
      contextTokens: 70_000,
      contextWindow: 100_000,
    });
    await maintOpening;

    const deleting = runtime.deleteBot(bot.id);
    // The provider finishes opening only after the delete aborted maintenance.
    await Promise.resolve();
    releaseOpen();
    await deleting;
    expect(maintSession!.turns, "maintenance must not start a turn after the delete").toEqual([]);
    expect(maintSession!.closed).toBe(true);
    expect(store.managedBots.getManagedBot(bot.id)).toBeUndefined();
  });

  it("stops and awaits that assistant's background maintenance only", async () => {
    const { store, codex, runtime } = createEnv({ backgroundMaintenance: true });
    const botA = await createBot(runtime, { name: "Alpha" });
    const botB = await createBot(runtime, { name: "Beta" });

    // Seed enough messages so pre-rotation flush triggers maintenance for both bots.
    for (const bot of [botA, botB]) {
      store.transcripts.appendMessages(
        bot.id,
        [
          { id: `${bot.id}-m1`, role: "user", text: "Remember our barn schedule." },
          { id: `${bot.id}-m2`, role: "assistant", text: "Noted barn schedule." },
        ],
        "harness",
      );
    }

    let botAMaintSession!: MockSession;
    let botBMaintSession!: MockSession;
    let releaseBotAMaint!: () => void;
    let botAMaintStarted!: () => void;
    let botBMaintStarted!: () => void;
    const botAMaintGate = new Promise<void>((resolve) => {
      releaseBotAMaint = resolve;
    });
    const botAMaintReady = new Promise<void>((resolve) => {
      botAMaintStarted = resolve;
    });
    const botBMaintReady = new Promise<void>((resolve) => {
      botBMaintStarted = resolve;
    });

    codex.onOpen = (spec) => {
      const session = new MockSession(spec.sessionKey, spec);
      if (spec.sessionKey.startsWith("maintenance-")) {
        if (spec.botId === botA.id) {
          botAMaintSession = session;
          session.onStartTurn = async () => {
            botAMaintStarted();
          };
          session.beforeClose = async () => {
            await botAMaintGate;
          };
        } else if (spec.botId === botB.id) {
          botBMaintSession = session;
          session.onStartTurn = async () => {
            botBMaintStarted();
          };
        }
      }
      return session;
    };

    // Trigger pre-rotation flush (>= 68% context) on both bots to start background maintenance tasks.
    const rA = await runtime.submit(submitReq(botA.id, "req-ma-1", "Check context A"));
    const rB = await runtime.submit(submitReq(botB.id, "req-mb-1", "Check context B"));
    await vi.waitFor(() => {
      const sA = codex.opened.find(
        (s) => s.spec.botId === botA.id && !s.spec.sessionKey.startsWith("maintenance-"),
      );
      const sB = codex.opened.find(
        (s) => s.spec.botId === botB.id && !s.spec.sessionKey.startsWith("maintenance-"),
      );
      expect(sA?.turns).toHaveLength(1);
      expect(sB?.turns).toHaveLength(1);
    });
    const sA = codex.opened.find(
      (s) => s.spec.botId === botA.id && !s.spec.sessionKey.startsWith("maintenance-"),
    )!;
    const sB = codex.opened.find(
      (s) => s.spec.botId === botB.id && !s.spec.sessionKey.startsWith("maintenance-"),
    )!;
    sA.emit({
      type: "usage.reported",
      turnId: rA.runId!,
      contextTokens: 70_000,
      contextWindow: 100_000,
    });
    sB.emit({
      type: "usage.reported",
      turnId: rB.runId!,
      contextTokens: 70_000,
      contextWindow: 100_000,
    });

    await Promise.all([botAMaintReady, botBMaintReady]);

    let deleteFinished = false;
    const deleting = runtime.deleteBot(botA.id).then(() => {
      deleteFinished = true;
    });

    // Bot A's maintenance session must be interrupted immediately, while deleteBot waits for it to finish closing.
    await vi.waitFor(() => expect(botAMaintSession.interrupted).toBe(true));
    expect(deleteFinished).toBe(false);
    expect(botBMaintSession.interrupted).toBe(false);

    // Once Bot A's maintenance cleanup completes, deleteBot finishes cleanly.
    releaseBotAMaint();
    await deleting;
    expect(deleteFinished).toBe(true);
    expect(botAMaintSession.closed).toBe(true);
    expect(store.managedBots.getManagedBot(botA.id)).toBeUndefined();
    expect(store.sessions.getSummary(botA.id)).toBeUndefined();
    // Bot B's maintenance was untouched.
    expect(botBMaintSession.interrupted).toBe(false);
    expect(botBMaintSession.closed).toBe(false);
  });
});

describe("launch policy, collected turns, and canonical sessionId", () => {
  const fallback = {
    harness: "claude-code",
    model: "claude-sonnet-4-6",
    provider: "anthropic",
    credentialId: "claude-fallback-cred",
  } as const;

  it("does not replay the original request after the provider accepted a steering correction", async () => {
    const { runtime, codex, claude, store } = createEnv({ fallback });
    const bot = await createBot(runtime);
    const receipt = await runtime.submit(submitReq(bot.id, "order", "Order the supplies."));
    await vi.waitFor(() => expect(codex.opened[0]?.turns.length).toBe(1));
    const primary = codex.opened[0]!;
    const change = await runtime.steer(
      submitReq(bot.id, "hold-order", "Wait for my approval first."),
    );
    expect(change.steered).toBe(true);
    primary.emit({ type: "turn.failed", turnId: receipt.runId!, message: "Unavailable" });
    await vi.waitFor(() =>
      expect(
        store.events.runOutcome(bot.id, receipt.runId!) ?? claude.opened[0]?.turns[0]?.text,
      ).toBeDefined(),
    );
    expect(claude.opened).toHaveLength(0);
    expect(store.events.runOutcome(bot.id, receipt.runId!)).toBe("failed");
    expect((await runtime.conversation(bot.id)).messages).toContainEqual(
      expect.objectContaining({ steered: true, text: "Wait for my approval first." }),
    );
  });

  it("keeps a rejected startTurn from replaying a tool that already started", async () => {
    const { runtime, codex, claude, store } = createEnv({ fallback });
    const bot = await createBot(runtime);
    codex.onOpen = (spec) => {
      const session = new MockSession(spec.sessionKey, spec);
      session.onStartTurn = ({ turnId }) => {
        session.emit({ type: "tool.started", turnId, callId: "send", name: "send_email" });
        throw new Error("Driver disconnected before acknowledging the turn.");
      };
      return session;
    };

    const receipt = await runtime.submit(submitReq(bot.id, "mail", "Send the invoice."));
    await vi.waitFor(() => expect(codex.opened[0]?.closed).toBe(true));
    expect(store.events.runOutcome(bot.id, receipt.runId!)).toBe("failed");
    expect(claude.opened).toHaveLength(0);
    expect((await runtime.conversation(bot.id)).messages.at(-1)?.toolCall).toMatchObject({
      id: "send",
      status: "failed",
    });
  });

  it("keeps a late rejection and handoff from a retired session out of its replacement", async () => {
    const { runtime, codex, claude, store } = createEnv({ fallback });
    const bot = await createBot(runtime);
    const peer = await createBot(runtime, { name: "Helper" });
    let rejectStart!: (reason: Error) => void;
    codex.onOpen = (spec) => {
      const session = new MockSession(spec.sessionKey, spec);
      session.onStartTurn = ({ turnId }) => {
        session.emit({ type: "turn.failed", turnId, message: "Unavailable" });
        return new Promise<void>((_, reject) => {
          rejectStart = reject;
        });
      };
      return session;
    };
    const receipt = await runtime.submit(submitReq(bot.id, "check", "Check the barn."));
    await vi.waitFor(() => expect(claude.opened[0]?.turns[0]?.turnId).toBe(receipt.runId));
    rejectStart(new Error("Late disconnect"));
    await expect(
      runtime.deliverBotMessage({
        sourceBotId: bot.id,
        sourceSessionKey: codex.opened[0]!.id,
        targetBotId: peer.id,
        message: "Stale request",
      }),
    ).rejects.toThrow("The sending assistant's turn is no longer active.");
    expect(store.queue.list(peer.id, { includeSettled: true })).toEqual([]);
    claude.opened[0]!.emit({ type: "turn.completed", turnId: receipt.runId!, text: "All clear." });
    expect(store.events.runOutcome(bot.id, receipt.runId!)).toBe("completed");
    expect((await runtime.conversation(bot.id)).messages.at(-1)?.text).toBe("All clear.");
  });

  it.each(["handoff", "tool", "interruption"] as const)(
    "does not replay or publish an incomplete routine after %s",
    async (scenario) => {
      const { runtime, codex, claude, store } = createEnv({ fallback });
      const bot = await createBot(runtime);
      const peer = await createBot(runtime, { name: "Helper" });
      const routine = await runtime.saveRoutine({
        botId: bot.id,
        name: "Fence check",
        prompt: "Arrange the fence inspection.",
        schedule: "every 1h",
        enabled: true,
      });
      let lateHandoffError: unknown;
      const open = (spec: HarnessSessionSpec) => {
        const session = new MockSession(spec.sessionKey, spec);
        session.onStartTurn = async ({ turnId }) => {
          if (spec.botId === peer.id) {
            session.emit({ type: "turn.completed", turnId, text: "Booked." });
            return;
          }
          if (scenario === "handoff") {
            // The MCP call reaches the server before any provider tool event.
            await runtime.deliverBotMessage({
              sourceBotId: bot.id,
              sourceSessionKey: spec.sessionKey,
              targetBotId: peer.id,
              message: "Book a fence inspection.",
            });
          } else if (scenario === "tool") {
            session.emit({ type: "tool.started", turnId, callId: "book", name: "book_visit" });
          }
          if (spec.model === fallback.model) {
            session.emit({ type: "turn.completed", turnId, text: "Booked again." });
          } else if (scenario === "interruption") {
            session.emit({
              type: "turn.completed",
              turnId,
              stopReason: "interrupted",
              text: "Partial",
            });
            // startTurn has not returned yet, but the provider has ended the turn.
            await runtime
              .deliverBotMessage({
                sourceBotId: bot.id,
                sourceSessionKey: spec.sessionKey,
                targetBotId: peer.id,
                message: "Too late",
              })
              .catch((error: unknown) => {
                lateHandoffError = error;
              });
          } else {
            session.emit({ type: "turn.failed", turnId, message: "Lost connection" });
          }
        };
        return session;
      };
      codex.onOpen = open;
      claude.onOpen = open;
      await runtime.experienceRequest({
        operation: "run",
        profile: bot.id,
        routineId: routine.id,
        requestId: "fence",
        senderId: "alice",
      });
      await vi.waitFor(() => {
        const run = store.nativeRoutines.listRuns(routine.id)[0];
        expect(run && run.status !== "running").toBe(true);
      });
      if (scenario === "handoff") {
        expect(store.queue.list(peer.id, { includeSettled: true })).toMatchObject([
          { senderId: `bot:${bot.id}`, text: expect.stringContaining("Book a fence inspection.") },
        ]);
      } else if (scenario === "interruption") {
        expect(lateHandoffError).toMatchObject({
          message: "The sending assistant's turn is no longer active.",
        });
        expect(store.queue.list(peer.id, { includeSettled: true })).toEqual([]);
      }
      expect(claude.opened).toHaveLength(0);
      const listed = store.nativeRoutines.listRuns(routine.id)[0]!;
      expect(listed).toMatchObject({
        status: "failed",
        error:
          scenario === "interruption" ? expect.stringMatching(/interrupted/i) : "Lost connection",
        outputHead: null,
      });
      expect(store.nativeRoutines.getRun(bot.id, routine.id, listed.id)?.outputText).toBeNull();
      expect(store.transcripts.listPage(bot.id, { limit: 10 }).messages).toEqual([]);
    },
  );

  it("treats one-shot turn.completed stopReason error as a failure and triggers fallback without clearing cooldown", async () => {
    let nowMs = 10_000;
    const { runtime, codex, claude } = createEnv({
      now: () => nowMs,
      fallback: {
        harness: "claude-code",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
        credentialId: "claude-fallback-cred",
      },
      fallbackCooldownMs: 60_000,
    });
    const bot = await createBot(runtime, { name: "OneShotError" });

    codex.onOpen = (spec) => {
      const s = new MockSession(spec.sessionKey, spec);
      s.onStartTurn = (input) => {
        s.emit({
          type: "turn.completed",
          turnId: input.turnId,
          text: "partial bad text",
          stopReason: "error",
        });
      };
      return s;
    };
    claude.onOpen = (spec) => {
      const s = new MockSession(spec.sessionKey, spec);
      s.onStartTurn = (input) => {
        s.emit({
          type: "turn.completed",
          turnId: input.turnId,
          text: "Recovered via fallback.",
          stopReason: "end_turn",
        });
      };
      return s;
    };

    const saved = await runtime.saveRoutine({
      botId: bot.id,
      name: "Daily check",
      schedule: "every 1h",
      prompt: "Check the barn.",
      enabled: true,
    });
    await runtime.experienceRequest({
      operation: "run",
      profile: bot.id,
      routineId: saved.id,
      requestId: "oneshot-err-1",
      senderId: "alice",
    });

    await vi.waitFor(async () => {
      const results = await runtime.routineResults(bot.id, saved.id);
      expect(results[0]?.status).toBe("succeeded");
    });

    expect(codex.opened).toHaveLength(1);
    expect(claude.opened).toHaveLength(1);
    const results = await runtime.routineResults(bot.id, saved.id);
    const output = await runtime.routineOutput(bot.id, saved.id, results[0]!.id);
    expect(output.messages[0]?.text).toContain("Recovered via fallback.");

    // Also verify a quota-rate-limited primary starts cooldown so a subsequent one-shot skips primary.
    codex.onOpen = (spec) => {
      const s = new MockSession(spec.sessionKey, spec);
      s.onStartTurn = (input) => {
        s.emit({
          type: "turn.failed",
          turnId: input.turnId,
          message: "HTTP 429 rate_limit_exceeded",
        });
      };
      return s;
    };
    await runtime.experienceRequest({
      operation: "run",
      profile: bot.id,
      routineId: saved.id,
      requestId: "oneshot-err-2",
      senderId: "alice",
    });
    await vi.waitFor(async () => {
      const runs = await runtime.routineResults(bot.id, saved.id);
      expect(runs.filter((r) => r.status === "succeeded")).toHaveLength(2);
    });
    expect(codex.opened).toHaveLength(2);
    expect(claude.opened).toHaveLength(2);

    // Within cooldown window, the next routine run routes straight to fallback without touching primary.
    nowMs += 10_000;
    await runtime.experienceRequest({
      operation: "run",
      profile: bot.id,
      routineId: saved.id,
      requestId: "oneshot-err-3",
      senderId: "alice",
    });
    await vi.waitFor(async () => {
      const runs = await runtime.routineResults(bot.id, saved.id);
      expect(runs.filter((r) => r.status === "succeeded")).toHaveLength(3);
    });
    expect(codex.opened).toHaveLength(2);
    expect(claude.opened).toHaveLength(3);
  });

  it("filters pooled group session usage.reported by turnId so reused sessions cannot bleed cross-turn usage", async () => {
    const usages: Array<{
      botId: string;
      runId?: string | null;
      inputTokens: number;
      outputTokens: number;
    }> = [];
    const { runtime, codex } = createEnv({
      onTurnUsage: (entry) => usages.push(entry),
    });
    const bot = await createBot(runtime, { name: "GroupUsage" });
    const peer = await createBot(runtime, { name: "GroupPeer" });

    let firstTurnId: string | undefined;
    let turnNumber = 0;
    codex.onOpen = (spec) => {
      const s = new MockSession(spec.sessionKey, spec);
      s.onStartTurn = (input) => {
        if (spec.botId !== bot.id) {
          s.emit({ type: "turn.completed", turnId: input.turnId, text: "Peer ack." });
          return;
        }
        turnNumber += 1;
        if (turnNumber === 1) {
          firstTurnId = input.turnId;
          s.emit({
            type: "usage.reported",
            turnId: input.turnId,
            inputTokens: 120,
            outputTokens: 30,
          });
          s.emit({ type: "turn.completed", turnId: input.turnId, text: "First reply." });
        } else {
          // Emit a stale usage event tagged with Turn 1's turnId alongside Turn 2's real usage.
          s.emit({
            type: "usage.reported",
            turnId: firstTurnId!,
            mode: "delta",
            inputTokens: 9_999,
            outputTokens: 8_888,
          });
          s.emit({
            type: "usage.reported",
            turnId: input.turnId,
            mode: "delta",
            inputTokens: 45,
            outputTokens: 15,
          });
          s.emit({ type: "turn.completed", turnId: input.turnId, text: "Second reply." });
        }
      };
      return s;
    };

    const roomId = "usage-room";
    await runtime.groupRequest({
      operation: "create",
      roomId,
      name: "Usage room",
      actorId: "alice",
      members: [
        {
          member_id: bot.id,
          profile: bot.id,
          handle: bot.id,
          display_name: bot.name,
        },
        {
          member_id: peer.id,
          profile: peer.id,
          handle: peer.id,
          display_name: peer.name,
        },
      ],
    });

    await runtime.groupRequest({
      operation: "send",
      roomId,
      actorId: "alice",
      actorName: "Alice",
      requestId: "req-g1",
      threadId: "t1",
      text: `@${bot.id} turn one`,
    });
    await vi.waitFor(() => expect(usages.filter((u) => u.botId === bot.id)).toHaveLength(1));

    await runtime.groupRequest({
      operation: "send",
      roomId,
      actorId: "alice",
      actorName: "Alice",
      requestId: "req-g2",
      threadId: "t1",
      text: `@${bot.id} turn two`,
    });
    await vi.waitFor(() => expect(usages.filter((u) => u.botId === bot.id)).toHaveLength(2));

    // Pooled session was reused across both turns for `bot`.
    expect(codex.opened.filter((s) => s.spec.botId === bot.id)).toHaveLength(1);
    const botUsages = usages.filter((u) => u.botId === bot.id);
    expect(botUsages[0]).toMatchObject({ botId: bot.id, inputTokens: 120, outputTokens: 30 });
    expect(botUsages[1]).toMatchObject({ botId: bot.id, inputTokens: 45, outputTokens: 15 });
  });

  it("keeps Bot.sessionId and Conversation.sessionId stable as bot.id when idle, active, and after session rotation", async () => {
    const { runtime, codex } = createEnv();
    const bot = await createBot(runtime, { name: "CanonicalSession" });

    // 1. Idle (before any live session opens).
    expect((await runtime.botDetail(bot.id)).sessionId).toBe(bot.id);
    expect((await runtime.listBots()).find((b) => b.id === bot.id)?.sessionId).toBe(bot.id);
    expect((await runtime.conversation(bot.id)).sessionId).toBe(bot.id);

    // 2. Active turn with a live internal UUID session.
    const r1 = await runtime.submit(submitReq(bot.id, "req-canon-1", "First message"));
    await vi.waitFor(() => expect(codex.opened[0]?.turns).toHaveLength(1));
    const firstInternalSessionId = codex.opened[0]!.id;
    expect(firstInternalSessionId).not.toBe(bot.id);

    expect((await runtime.botDetail(bot.id)).sessionId).toBe(bot.id);
    expect((await runtime.conversation(bot.id)).sessionId).toBe(bot.id);

    // Trigger over-budget context usage so the next turn rotates to a brand-new internal session.
    codex.opened[0]!.emit({
      type: "usage.reported",
      turnId: r1.runId!,
      contextTokens: 90_000,
      contextWindow: 100_000,
    });
    codex.opened[0]!.emit({ type: "turn.completed", turnId: r1.runId!, text: "First answer." });
    await vi.waitFor(async () => {
      expect((await runtime.conversation(bot.id)).activity.state).toBe("idle");
    });

    // Historical `before` window continues to omit sessionId.
    const currentConvo = await runtime.conversation(bot.id);
    expect(currentConvo.sessionId).toBe(bot.id);
    const earlierWindow = await runtime.conversation(bot.id, {
      window: { before: currentConvo.messages.at(-1)!.id },
    });
    expect(earlierWindow.sessionId).toBeUndefined();

    // 3. After session rotation to a second internal session UUID.
    const r2 = await runtime.submit(submitReq(bot.id, "req-canon-2", "Second message"));
    await vi.waitFor(() => expect(codex.opened[1]?.turns).toHaveLength(1));
    expect(codex.opened[1]!.id).not.toBe(firstInternalSessionId);

    expect((await runtime.botDetail(bot.id)).sessionId).toBe(bot.id);
    expect((await runtime.conversation(bot.id)).sessionId).toBe(bot.id);

    codex.opened[1]!.emit({ type: "turn.completed", turnId: r2.runId!, text: "Second answer." });
    await vi.waitFor(async () => {
      expect((await runtime.conversation(bot.id)).activity.state).toBe("idle");
    });
    expect((await runtime.botDetail(bot.id)).sessionId).toBe(bot.id);
    expect((await runtime.conversation(bot.id)).sessionId).toBe(bot.id);
  });
});

describe("maintenance timeouts, idle turn watchdog, and crash fallback", () => {
  it("times out a hung maintenance pass so later maintenance runs proceed", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.managedBots.upsertCredential({
      id: "codex-cred",
      label: "Codex",
      vendor: "openai",
      kind: "subscription",
      source: "cli_login",
      ownerId: "alice",
      allowedHarnesses: ["codex"],
    });
    const bot = store.managedBots.upsertManagedBot({
      id: "maint-bot",
      name: "MaintBot",
      description: "",
      harness: "codex",
      model: "gpt-5.4",
      provider: "openai",
      reasoning: "",
      speed: "",
      instructions: "Test bot",
      credentialId: "codex-cred",
      ownerId: "alice",
      ownerOsUser: "",
      shared: true,
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });
    store.transcripts.appendMessages(
      bot.id,
      [
        { id: "u1", role: "user", text: "Hello", createdAt: new Date().toISOString() },
        { id: "a1", role: "assistant", text: "Hi there", createdAt: new Date().toISOString() },
      ],
      "harness",
    );

    const signals: AbortSignal[] = [];
    let calls = 0;
    const scheduler = createMaintenanceScheduler({
      store,
      clock: () => 10_000,
      isClosed: () => false,
      isDeleting: () => false,
      getBot: (id) => (id === bot.id ? bot : undefined),
      driverFor: () => new MockDriver("codex"),
      passTimeoutMs: 40,
      logStage: () => {},
      runOneShotPrompt: (_bot, _prefix, promptText, signal) => {
        signals.push(signal);
        calls += 1;
        // Wedge the very first call by ignoring signal and never resolving.
        if (calls === 1) return new Promise<string>(() => {});
        expect(promptText).toContain("<summary>");
        return Promise.resolve(
          '<summary>Saved summary.</summary><changes>{"memoryOps":[],"skillOps":[]}</changes>',
        );
      },
    });

    scheduler.schedule(bot.id, { forceFlush: true });
    await scheduler.settled(bot.id);
    // The hung pass was aborted by passTimeoutMs and left nothing marked as reviewed.
    expect(signals[0]!.aborted).toBe(true);
    expect(store.sessions.getSummary(bot.id)).toBeUndefined();
    scheduler.schedule(bot.id, { forceFlush: true });
    await vi.waitFor(() => {
      expect(store.sessions.getSummary(bot.id)?.summaryMarkdown).toBe("Saved summary.");
    });

    // Subsequent schedule() runs cleanly because tasks.delete(botId) was released.
    const before = calls;
    store.transcripts.appendMessages(
      bot.id,
      [
        { id: "u2", role: "user", text: "Second", createdAt: new Date().toISOString() },
        { id: "a2", role: "assistant", text: "Done", createdAt: new Date().toISOString() },
      ],
      "harness",
    );
    scheduler.schedule(bot.id, { forceFlush: true });
    await vi.waitFor(() => {
      expect(calls).toBeGreaterThan(before);
    });
    await Promise.all(scheduler.abortAll());
  });

  it("triggers configured fallback on unexpected session.closed before output, but not after output or clean close", async () => {
    const { store, codex, claude, runtime } = createEnv({
      fallback: {
        harness: "claude-code",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
        credentialId: "claude-fallback-cred",
      },
    });
    const bot = await createBot(runtime, { name: "CrashFallback" });

    // 1. Unexpected crash before any output triggers Claude fallback.
    const r1 = await runtime.submit(submitReq(bot.id, "req-crash-fb-1", "Recover me"));
    await vi.waitFor(() => expect(codex.opened[0]?.turns).toHaveLength(1));
    codex.opened[0]!.emit({
      type: "session.closed",
      reason: "Codex exited unexpectedly",
      unexpected: true,
    });
    await vi.waitFor(() => expect(claude.opened[0]?.turns).toHaveLength(1));
    claude.opened[0]!.emit({
      type: "turn.completed",
      turnId: r1.runId!,
      text: "Recovered on fallback.",
    });
    await vi.waitFor(async () => {
      expect((await runtime.conversation(bot.id)).activity.state).toBe("idle");
    });
    expect(store.transcripts.listPage(bot.id, { limit: 10 }).messages.at(-1)?.text).toBe(
      "Recovered on fallback.",
    );

    // 2. Clean close before output does NOT trigger fallback.
    await runtime.submit(submitReq(bot.id, "req-crash-fb-2", "Clean close"));
    await vi.waitFor(() => expect(codex.opened[1]?.turns).toHaveLength(1));
    codex.opened[1]!.emit({
      type: "session.closed",
      reason: "Closed cleanly",
      unexpected: false,
    });
    await vi.waitFor(async () => {
      expect((await runtime.conversation(bot.id)).activity.state).toBe("interrupted");
    });
    expect(claude.opened).toHaveLength(1);

    // 3. Unexpected crash AFTER partial output does NOT trigger fallback.
    await runtime.submit({
      ...submitReq(bot.id, "req-crash-fb-3", "Partial output"),
      reviewedInterruption: true,
    });
    await vi.waitFor(() => expect(codex.opened[2]?.turns).toHaveLength(1));
    codex.opened[2]!.emit({
      type: "text.delta",
      turnId: codex.opened[2]!.turns[0]!.turnId,
      delta: "Partial",
    });
    codex.opened[2]!.emit({
      type: "session.closed",
      reason: "Codex exited unexpectedly",
      unexpected: true,
    });
    await vi.waitFor(async () => {
      expect((await runtime.conversation(bot.id)).activity.state).toBe("interrupted");
    });
    expect(claude.opened).toHaveLength(1);
  });

  it("interrupts and retires wedged turns after idleTimeoutMs, resets on activity, and pauses while awaiting human input", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    cleanups.push(() => {
      vi.useRealTimers();
    });

    const dir = mkdtempSync(join(tmpdir(), "wildbots-idle-watchdog-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    const codex = new MockDriver("codex");
    const drivers = { codex };
    store.accounts.user({ id: "alice", name: "Alice", email: "alice@example.net" });
    store.managedBots.upsertCredential({
      id: "codex-cred",
      label: "Codex",
      vendor: "openai",
      kind: "subscription",
      source: "cli_login",
      ownerId: "alice",
      allowedHarnesses: ["codex"],
    });
    const bot = store.managedBots.upsertManagedBot({
      id: "watchdog-bot",
      name: "Watchdog",
      description: "",
      harness: "codex",
      model: "gpt-5.4",
      provider: "openai",
      reasoning: "",
      speed: "",
      instructions: "Test bot",
      credentialId: "codex-cred",
      ownerId: "alice",
      ownerOsUser: "",
      shared: true,
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });

    const coordinator = new HarnessSessionCoordinator<ActiveTurn>(store.transcripts, undefined, {
      idleTtlMs: 60_000,
      maxIdleSessions: 4,
      now: Date.now,
      sessions: store.sessions,
    });
    const groupCoordinator = new HarnessSessionCoordinator<GroupTurn>(
      store.transcripts,
      undefined,
      { idleTtlMs: 60_000, maxIdleSessions: 4, now: Date.now },
    );
    const workspaceFiles = createWorkspaceFileStore({
      workspaceRoot: dir,
      files,
      getBot: (id) => (id === bot.id ? bot : undefined),
      requireBot: () => bot,
      effectiveOsUserFor: () => undefined,
      isDeleting: () => false,
      isClosed: () => false,
      assertOpen: () => {},
      trackPreparation: (_id, work) => work,
    });
    const launchPolicy = createLaunchPolicy({
      store,
      drivers,
      authRoot: workspaceFiles.authRoot,
      extraEnvForBot: () => ({}),
    });
    const promptBuilder = createPromptBuilder({
      store,
      drivers,
      imageGenerationAvailable: false,
      isDeleting: () => false,
    });
    const nativeVault = createNativeVaultService({ store, requireBot: () => bot });
    const engine = createTurnEngine({
      store,
      runtimeId: "harness",
      eventPrefix: "harness:",
      coordinator,
      groupCoordinator,
      launchPolicy,
      workspaceFiles,
      promptBuilder,
      nativeVault,
      prepareMcpServersFor: async () => [],
      getBot: (id) => (id === bot.id ? bot : undefined),
      isClosed: () => false,
      isDeleting: () => false,
      backgroundMaintenance: false,
      scheduleMaintenance: () => {},
      trackPreparation: (_id, work) => work,
      version: (id) => `b:0:${store.queue.version(id)}`,
      changed: () => {},
      structural: () => {},
      notifyTurnFollowers: () => {},
      rosterChanged: () => {},
      logStage: createStageLogger(),
      failures: createTurnFailures({ log: quietLog, redact: (_, text) => text }),
      idleTimeoutMs: 100,
    });

    cleanups.push(async () => {
      nativeVault.close();
      await coordinator.close();
      await groupCoordinator.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const flush = async () => {
      for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
    };

    // 1. Activity resets the timer; prolonged silence interrupts and retires the session.
    store.queue.enqueue({
      botId: bot.id,
      requestId: "wd-1",
      senderId: "alice",
      senderName: "Alice",
      text: "Hello",
      files: [],
    });
    const turn1 = engine.drain(bot.id)!;
    await flush();
    const s1 = codex.opened[0]!;
    await vi.advanceTimersByTimeAsync(70);
    s1.emit({ type: "text.delta", turnId: turn1.runId, delta: "Working" });
    await vi.advanceTimersByTimeAsync(70);
    expect(s1.interrupted).toBe(false);
    expect(s1.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(40);
    await flush();
    expect(s1.interrupted).toBe(true);
    expect(s1.closed).toBe(true);
    expect(engine.activity(bot).state).toBe("interrupted");

    // 2. Pauses while awaiting a question, then times out after the question is cleared.
    store.queue.enqueue({
      botId: bot.id,
      requestId: "wd-2",
      senderId: "alice",
      senderName: "Alice",
      text: "Ask me something",
      files: [],
    });
    const turn2 = engine.drain(bot.id, true)!;
    await flush();
    const s2 = codex.opened[1]!;
    s2.emit({
      type: "question.asked",
      turnId: turn2.runId,
      requestId: "q1",
      prompt: "Pick one",
      questions: [{ id: "opt", question: "Color?" }],
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(s2.interrupted).toBe(false);
    expect(s2.closed).toBe(false);
    turn2.questions.clear();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(s2.interrupted).toBe(true);
    expect(s2.closed).toBe(true);

    // 3. Pauses while awaiting a pending confirmation, then times out once decided.
    store.queue.enqueue({
      botId: bot.id,
      requestId: "wd-3",
      senderId: "alice",
      senderName: "Alice",
      text: "Confirm action",
      files: [],
    });
    engine.drain(bot.id, true);
    await flush();
    const s3 = codex.opened[2]!;
    const confirmation = store.confirmations.createPending({
      botId: bot.id,
      kind: "send_email",
      title: "Send email",
      summary: "Confirm send",
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(s3.interrupted).toBe(false);
    store.confirmations.decide(bot.id, confirmation.id, "approved", "alice");
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(s3.interrupted).toBe(true);
    expect(s3.closed).toBe(true);
  });
});
