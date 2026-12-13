import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileSigner } from "../src/server/file-signer.js";
import type {
  HarnessDriver,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../src/server/harness/driver.js";
import { createHarnessRuntime } from "../src/server/harness/runtime.js";
import {
  buildStructuredHandoff,
  updateCheckpointSummary,
} from "../src/server/harness/session-context.js";
import { createTranscriptMcpTools } from "../src/server/mcp/transcript-tools.js";
import { composeServerRuntime } from "../src/server/native-harness.js";
import { Store } from "../src/server/store.js";

class MockSession implements HarnessSession {
  private listener?: (event: HarnessEvent) => void;
  readonly turns: HarnessTurnInput[] = [];
  closed = false;
  providerSessionId: string;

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
  }

  async answerQuestion() {}
  async interrupt() {}
  async close() {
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
    return [];
  }

  async openSession(spec: HarnessSessionSpec) {
    if (this.onOpen) {
      const result = await this.onOpen(spec);
      this.opened.push(result);
      return result;
    }
    const session = new MockSession(spec.sessionKey, spec);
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
    store?: Store;
    workspaceRoot?: string;
  } = {},
) {
  const dir = options.workspaceRoot ?? mkdtempSync(join(tmpdir(), "wildbots-persist-"));
  const store = options.store ?? new Store(":memory:");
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
  });

  if (!options.store) {
    store.accounts.user({ id: "nic", name: "Nic", email: "nic@example.net" });
    store.managedBots.upsertCredential({
      id: "codex-cred",
      label: "Codex Subscription",
      vendor: "openai",
      kind: "subscription",
      source: "cli_login",
      ownerId: "nic",
      allowedHarnesses: ["codex"],
    });
  }

  cleanups.push(async () => {
    await runtime.close().catch(() => {});
    if (!options.store) {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return { dir, store, files, codex, claude, runtime };
}

async function createBot(runtime: ReturnType<typeof createHarnessRuntime>, name = "Scout") {
  return runtime.saveBot({
    name,
    harness: "codex",
    model: "gpt-5.4",
    instructions: "You are a helpful household assistant.",
    credentialId: "codex-cred",
    ownerId: "nic",
    shared: true,
  });
}

function submitReq(botId: string, requestId: string, text: string) {
  return {
    botId,
    requestId,
    text,
    attachments: [],
    senderId: "nic",
    senderName: "Nic",
  };
}

describe("Phase 1: persisted providerSessionId resumption & recovery", () => {
  it("resumes persisted providerSessionId across idle reap and across runtime restart", async () => {
    let clock = 10_000;
    const { dir, store, codex, runtime } = createEnv({
      idleSessionTtlMs: 1_000,
      now: () => clock,
    });
    const bot = await createBot(runtime);

    // Turn 1 opens a fresh session and completes.
    const r1 = await runtime.submit(submitReq(bot.id, "req-1", "Remember the barn roof check."));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const s1 = codex.opened[0]!;
    expect(s1.spec.resumeSessionId).toBeUndefined();
    await vi.waitFor(() => expect(s1.turns).toHaveLength(1));
    s1.emit({ type: "turn.completed", turnId: r1.runId!, text: "Got it, barn roof check noted." });

    await vi.waitFor(() =>
      expect(store.sessions.getSession(bot.id)?.providerSessionId).toBe(s1.providerSessionId),
    );

    // Simulate a full server restart: close old runtime (must NOT clear persisted session!), open new runtime.
    await runtime.close();
    expect(s1.closed).toBe(true);
    expect(store.sessions.getSession(bot.id)?.providerSessionId).toBe(s1.providerSessionId);

    const restarted = createEnv({
      store,
      workspaceRoot: dir,
      idleSessionTtlMs: 1_000,
      now: () => clock,
    });

    // Turn 2 on restarted runtime resumes the exact providerSessionId without re-dumping full handoff.
    const r2 = await restarted.runtime.submit(
      submitReq(bot.id, "req-2", "When should we inspect it?"),
    );
    await vi.waitFor(() => expect(restarted.codex.opened).toHaveLength(1));
    const s2 = restarted.codex.opened[0]!;
    expect(s2.spec.resumeSessionId).toBe(s1.providerSessionId);
    expect(s2.spec.systemPrompt).not.toContain("Prior conversation context for continuity");
    await vi.waitFor(() => expect(s2.turns).toHaveLength(1));
    expect(s2.turns[0]!.text).toBe("When should we inspect it?");
    s2.emit({ type: "turn.completed", turnId: r2.runId!, text: "Tomorrow morning looks clear." });
    await vi.waitFor(() =>
      expect(store.sessions.getSession(bot.id)?.lastSeq).toBeGreaterThanOrEqual(4),
    );
  });

  it("falls back cleanly to a fresh session with handoff when resumeSessionId throws in openSession", async () => {
    const { dir, store, codex, runtime } = createEnv();
    const bot = await createBot(runtime);

    const r1 = await runtime.submit(submitReq(bot.id, "req-1", "Check irrigation valve 4."));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const s1 = codex.opened[0]!;
    await vi.waitFor(() => expect(s1.turns).toHaveLength(1));
    s1.emit({ type: "turn.completed", turnId: r1.runId!, text: "Valve 4 is open." });
    await vi.waitFor(() => expect(store.sessions.getSession(bot.id)).toBeDefined());
    await runtime.close();

    const restarted = createEnv({ store, workspaceRoot: dir });
    let rejectedResume = false;
    restarted.codex.onOpen = (spec) => {
      if (spec.resumeSessionId) {
        rejectedResume = true;
        throw new Error("provider session expired");
      }
      return new MockSession(spec.sessionKey, spec);
    };

    const r2 = await restarted.runtime.submit(submitReq(bot.id, "req-2", "Status now?"));
    await vi.waitFor(() => expect(restarted.codex.opened).toHaveLength(1));
    expect(rejectedResume).toBe(true);
    const s2 = restarted.codex.opened[0]!;
    expect(s2.spec.resumeSessionId).toBeUndefined();
    expect(s2.spec.systemPrompt).toContain("Valve 4 is open.");
    await vi.waitFor(() => expect(s2.turns).toHaveLength(1));
    s2.emit({ type: "turn.completed", turnId: r2.runId!, text: "Still running smoothly." });
    await vi.waitFor(() =>
      expect(store.sessions.getSession(bot.id)?.providerSessionId).toBe(s2.providerSessionId),
    );
  });

  it("recovers transparently when a resumed session exits unexpectedly before emitting output", async () => {
    const { dir, store, codex, runtime } = createEnv();
    const bot = await createBot(runtime);

    const r1 = await runtime.submit(submitReq(bot.id, "req-1", "Start pasture inventory."));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const s1 = codex.opened[0]!;
    await vi.waitFor(() => expect(s1.turns).toHaveLength(1));
    s1.emit({ type: "turn.completed", turnId: r1.runId!, text: "Counted 42 head." });
    await vi.waitFor(() => expect(store.sessions.getSession(bot.id)).toBeDefined());
    await runtime.close();

    const restarted = createEnv({ store, workspaceRoot: dir });
    const r2 = await restarted.runtime.submit(submitReq(bot.id, "req-2", "Any strays?"));
    await vi.waitFor(() => expect(restarted.codex.opened).toHaveLength(1));
    const resumed = restarted.codex.opened[0]!;
    expect(resumed.spec.resumeSessionId).toBe(s1.providerSessionId);
    await vi.waitFor(() => expect(resumed.turns).toHaveLength(1));

    // Simulate Claude CLI exiting unexpectedly because the resumed JSONL was missing on disk.
    resumed.emit({ type: "session.closed", reason: "session not found", unexpected: true });

    // Runtime should automatically retry on a fresh session with structured handoff!
    await vi.waitFor(() => expect(restarted.codex.opened).toHaveLength(2));
    const fresh = restarted.codex.opened[1]!;
    expect(fresh.spec.resumeSessionId).toBeUndefined();
    expect(fresh.spec.systemPrompt).toContain("Counted 42 head.");
    await vi.waitFor(() => expect(fresh.turns).toHaveLength(1));
    fresh.emit({ type: "turn.completed", turnId: r2.runId!, text: "All accounted for." });
    await vi.waitFor(() =>
      expect(store.sessions.getSession(bot.id)?.providerSessionId).toBe(fresh.providerSessionId),
    );
  });

  it("retries on a fresh session with history when a live session's hidden respawn fails to resume", async () => {
    const { store, codex, runtime } = createEnv();
    const bot = await createBot(runtime);

    const r1 = await runtime.submit(submitReq(bot.id, "req-1", "Check the north gate."));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const live = codex.opened[0]!;
    await vi.waitFor(() => expect(live.turns).toHaveLength(1));
    live.emit({ type: "turn.completed", turnId: r1.runId!, text: "North gate is latched." });
    await vi.waitFor(() => expect(store.sessions.getSession(bot.id)).toBeDefined());

    // The coordinator still sees the session as live, so the next turn reuses it. The driver had
    // recycled its process and its hidden `session/resume` respawn fails before any output.
    const r2 = await runtime.submit(submitReq(bot.id, "req-2", "And the south gate?"));
    await vi.waitFor(() => expect(live.turns).toHaveLength(2));
    live.emit({
      type: "turn.failed",
      turnId: r2.runId!,
      message: "session not found",
      recoverable: false,
      resumeFailed: true,
    });
    live.emit({ type: "session.closed", reason: "session not found", unexpected: true });

    await vi.waitFor(() => expect(codex.opened).toHaveLength(2));
    const fresh = codex.opened[1]!;
    expect(live.closed).toBe(true);
    expect(fresh.spec.resumeSessionId).toBeUndefined();
    expect(fresh.spec.systemPrompt).toContain("North gate is latched.");
    await vi.waitFor(() => expect(fresh.turns).toHaveLength(1));
    expect(fresh.turns[0]!.text).toContain("And the south gate?");
    fresh.emit({ type: "turn.completed", turnId: r2.runId!, text: "South gate is open." });
    await vi.waitFor(async () => {
      const convo = await runtime.conversation(bot.id);
      expect(convo.activity.state).toBe("idle");
      expect(convo.messages.at(-1)).toMatchObject({
        role: "assistant",
        text: "South gate is open.",
      });
    });
  });

  it("does not retry a failure that is not a resume failure on a live session", async () => {
    const { codex, runtime } = createEnv();
    const bot = await createBot(runtime);

    const r1 = await runtime.submit(submitReq(bot.id, "req-1", "Check the north gate."));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const live = codex.opened[0]!;
    await vi.waitFor(() => expect(live.turns).toHaveLength(1));
    live.emit({ type: "turn.completed", turnId: r1.runId!, text: "North gate is latched." });

    const r2 = await runtime.submit(submitReq(bot.id, "req-2", "And the south gate?"));
    await vi.waitFor(() => expect(live.turns).toHaveLength(2));
    live.emit({ type: "turn.failed", turnId: r2.runId!, message: "model overloaded" });
    await vi.waitFor(async () =>
      expect((await runtime.conversation(bot.id)).activity.state).toBe("failed"),
    );
    expect(codex.opened).toHaveLength(1);
  });

  it("clears persisted session and checkpoint summary on forgetBot", async () => {
    const { store, codex, runtime } = createEnv();
    const bot = await createBot(runtime);
    const r1 = await runtime.submit(submitReq(bot.id, "req-1", "Hello"));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    codex.opened[0]!.emit({ type: "turn.completed", turnId: r1.runId!, text: "Hi!" });
    await vi.waitFor(() => expect(store.sessions.getSession(bot.id)).toBeDefined());
    store.sessions.saveSummary(bot.id, 2, "### Ongoing context\nTest summary");
    expect(store.sessions.getSummary(bot.id)).toBeDefined();

    store.forgetBot(bot.id);
    expect(store.sessions.getSession(bot.id)).toBeUndefined();
    expect(store.sessions.getSummary(bot.id)).toBeUndefined();
  });
});

describe("Phase 2: frozen system prefix & per-turn delta context", () => {
  it("keeps live session warm when memory or tasks change and injects only the delta on the next turn", async () => {
    const { store, codex, runtime } = createEnv();
    const bot = await createBot(runtime);

    // Turn 1: fresh session.
    const r1 = await runtime.submit(submitReq(bot.id, "req-1", "Morning check-in"));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const s1 = codex.opened[0]!;
    await vi.waitFor(() => expect(s1.turns).toHaveLength(1));
    expect(s1.turns[0]!.text).toBe("Morning check-in");
    s1.emit({ type: "turn.completed", turnId: r1.runId!, text: "All good." });
    await vi.waitFor(() => expect(store.sessions.getSession(bot.id)).toBeDefined());

    // Mutate memory AND open tasks while the session is alive.
    const memOut = store.memory.proposeMemoryEdit(
      bot.id,
      { op: "add", kind: "user", key: "nic.coffee", content: "Nic takes coffee black." },
      { origin: "learning", reason: "test" },
    );
    if (memOut.status === "pending")
      store.memory.approveProposal(bot.id, memOut.revision.id, "user:test");
    store.tasks.create({
      botId: bot.id,
      title: "Order fence posts",
      notes: "Need 30 cedar posts",
      createdBy: "nic",
    });

    // Turn 2: SAME session stays open (no cold restart!), delta prepended.
    const r2 = await runtime.submit(submitReq(bot.id, "req-2", "What is on my list?"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(2));
    expect(codex.opened).toHaveLength(1);
    expect(s1.turns[1]!.text).toContain("[Context updates since your last turn]");
    expect(s1.turns[1]!.text).toContain("Nic takes coffee black.");
    expect(s1.turns[1]!.text).toContain("Order fence posts");
    expect(s1.turns[1]!.text).toContain("What is on my list?");
    s1.emit({ type: "turn.completed", turnId: r2.runId!, text: "Order fence posts." });
    await vi.waitFor(() =>
      expect(store.sessions.getSession(bot.id)?.lastSeq).toBeGreaterThanOrEqual(4),
    );

    // Turn 3: nothing changed since turn 2 -> NO redundant delta prefix!
    const r3 = await runtime.submit(submitReq(bot.id, "req-3", "Thanks!"));
    await vi.waitFor(() => expect(s1.turns).toHaveLength(3));
    expect(codex.opened).toHaveLength(1);
    expect(s1.turns[2]!.text).toBe("Thanks!");
    s1.emit({ type: "turn.completed", turnId: r3.runId!, text: "Anytime!" });
  });

  it("recalls a buried project decision on a live turn without changing the saved request or restarting", async () => {
    const { store, runtime, codex } = createEnv();
    const bot = await createBot(runtime);
    store.memory.updateSettings(bot.id, { autoApply: true });
    for (const [key, content] of [
      ["fence", "Use cedar posts for the orchard fence."],
      ["camp", "Bring a spare lantern for the campsite."],
      ["garden", "Plant the tomatoes after the last frost."],
    ] as const) {
      store.memory.proposeMemoryEdit(
        bot.id,
        { op: "add", key, content, kind: "memory" },
        { origin: "learning", reason: "Member decision" },
      );
    }
    store.memory.updateSettings(bot.id, { memoryCharBudget: 160 });
    const first = await runtime.submit(submitReq(bot.id, "first", "Any plans?"));
    await vi.waitFor(() => expect(codex.opened[0]?.turns.length).toBe(1));
    const session = codex.opened[0]!;
    expect(session.spec.systemPrompt).toContain("Plant the tomatoes");
    expect(session.spec.systemPrompt).not.toContain("Use cedar posts");
    session.emit({
      type: "turn.completed",
      turnId: first.runId!,
      text: "We can plant after the frost.",
    });
    await vi.waitFor(() => expect(store.sessions.getSession(bot.id)).toBeDefined());
    const text = "What did we choose for the orchard fence?";
    await runtime.submit(submitReq(bot.id, "second", text));
    await vi.waitFor(() => expect(session.turns.length).toBe(2));
    expect(session.turns[1]!.text).toContain("Use cedar posts");
    expect(session.turns[1]!.text).not.toContain("Plant the tomatoes");
    expect(session.turns[1]!.text.endsWith(text)).toBe(true);
    const users = store.transcripts
      .listPage(bot.id, { limit: 10 })
      .messages.filter((row) => row.role === "user");
    expect(users.at(-1)?.text).toBe(text);
    expect(codex.opened).toHaveLength(1);
  });

  it("injects messages logged while a resumed session was inactive", async () => {
    const { dir, store, codex, runtime } = createEnv();
    const bot = await createBot(runtime);

    const r1 = await runtime.submit(submitReq(bot.id, "req-1", "First turn"));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    codex.opened[0]!.emit({ type: "turn.completed", turnId: r1.runId!, text: "First reply" });
    await vi.waitFor(() => expect(store.sessions.getSession(bot.id)).toBeDefined());
    await runtime.close();

    // Simulate a routine/channel message logged to the canonical transcript while the session was cold.
    store.transcripts.appendMessages(
      bot.id,
      [
        {
          id: "routine-msg-1",
          role: "assistant",
          text: "Morning routine: freeze warning tonight at 28F.",
        },
      ],
      "harness",
    );

    const restarted = createEnv({ store, workspaceRoot: dir });
    const r2 = await restarted.runtime.submit(submitReq(bot.id, "req-2", "Any weather alerts?"));
    await vi.waitFor(() => expect(restarted.codex.opened).toHaveLength(1));
    const s2 = restarted.codex.opened[0]!;
    expect(s2.spec.resumeSessionId).toBe(codex.opened[0]!.providerSessionId);
    await vi.waitFor(() => expect(s2.turns).toHaveLength(1));
    expect(s2.turns[0]!.text).toContain("Messages logged while this session was inactive");
    expect(s2.turns[0]!.text).toContain("freeze warning tonight at 28F");
    s2.emit({ type: "turn.completed", turnId: r2.runId!, text: "Yes, freeze warning tonight." });
  });
});

describe("Phase 3: rolling checkpoint summary & pre-rotation memory flush", () => {
  it("combines checkpoint summary, uncovered turns, and folded tool lines in structured handoff", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());

    store.transcripts.appendMessages(
      "bot-a",
      [
        { id: "m1", role: "user", text: "Help me plan the spring garden." },
        { id: "m2", role: "assistant", text: "Let's start with tomatoes and peppers." },
        {
          id: "m3",
          role: "tool",
          toolName: "web_search",
          text: "A".repeat(1_000),
        },
        { id: "m4", role: "user", text: "Also add basil near the tomatoes." },
        { id: "m5", role: "assistant", text: "Added basil companion planting." },
      ],
      "harness",
    );

    const saved = await updateCheckpointSummary({
      botId: "bot-a",
      transcripts: store.transcripts,
      sessions: store.sessions,
      invokeModel: async () =>
        "```markdown\n### Active goals & open threads\n- Planning spring garden with tomatoes, peppers, and basil.\n```",
    });
    expect(saved).toBeDefined();
    expect(saved?.throughSeq).toBe(5);
    expect(saved?.summaryMarkdown).not.toContain("```");

    store.transcripts.appendMessages(
      "bot-a",
      [
        { id: "m6", role: "user", text: "Should we buy compost this weekend?" },
        { id: "m7", role: "assistant", text: "Yes, grab 4 bags of organic compost." },
        { id: "m8", role: "user", text: "Current prompt not yet answered" },
      ],
      "harness",
    );

    const handoff = buildStructuredHandoff(
      store.transcripts,
      store.sessions.getSummary("bot-a"),
      "bot-a",
      8,
      "BASE PROMPT",
    );
    expect(handoff).toContain("BASE PROMPT");
    expect(handoff).toContain("Conversation checkpoint (through message #5)");
    expect(handoff).toContain("Planning spring garden with tomatoes, peppers, and basil.");
    expect(handoff).toContain("4 bags of organic compost");
    expect(handoff).toContain("[tool:web_search]");
    expect(handoff).not.toContain("A".repeat(400));
    expect(handoff).not.toContain("Current prompt not yet answered");
  });

  it("triggers pre-rotation memory flush and checkpoint before 75% rotation when backgroundMaintenance is enabled", async () => {
    const { store, codex, runtime } = createEnv({ backgroundMaintenance: true });
    const bot = await createBot(runtime);
    store.memory.updateSettings(bot.id, { autoApply: true, lastPrunedAt: Date.now() });

    const maintenancePrompts: string[] = [];
    codex.onOpen = (spec) => {
      const session = new MockSession(spec.sessionKey, spec);
      if (spec.sessionKey.startsWith("maintenance-")) {
        const origStart = session.startTurn.bind(session);
        session.startTurn = async (input) => {
          await origStart(input);
          maintenancePrompts.push(input.text);
          const reply = input.text.includes('"memoryOps"')
            ? JSON.stringify({
                memoryOps: [
                  {
                    op: "add",
                    kind: "user",
                    key: "nic.truck",
                    content: "Nic drives a blue Tacoma.",
                    reason: "Mentioned during maintenance check.",
                  },
                ],
                skillOps: [],
              })
            : "### Active goals & open threads\n- Scheduled oil change for Nic's blue Tacoma.";
          queueMicrotask(() =>
            session.emit({ type: "turn.completed", turnId: input.turnId, text: reply }),
          );
        };
      }
      return session;
    };

    // Turn 1 builds initial conversation history.
    const r1 = await runtime.submit(
      submitReq(bot.id, "req-1", "My blue Tacoma needs an oil change."),
    );
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const chatSession = codex.opened[0]!;
    await vi.waitFor(() => expect(chatSession.turns).toHaveLength(1));
    chatSession.emit({ type: "turn.completed", turnId: r1.runId!, text: "I will remind you." });
    await vi.waitFor(() => expect(store.sessions.getSession(bot.id)).toBeDefined());

    // Turn 2 crosses the 68% pre-rotation threshold (70/100) then later hits 76/100.
    const r2 = await runtime.submit(submitReq(bot.id, "req-2", "Book it for Friday morning."));
    await vi.waitFor(() => expect(chatSession.turns).toHaveLength(2));
    chatSession.emit({
      type: "usage.reported",
      turnId: r2.runId!,
      contextTokens: 70,
      contextWindow: 100,
    });
    chatSession.emit({
      type: "usage.reported",
      turnId: r2.runId!,
      contextTokens: 76,
      contextWindow: 100,
    });
    chatSession.emit({ type: "turn.completed", turnId: r2.runId!, text: "Booked for Friday." });

    // Background pre-rotation flush extracts durable memory AND writes the checkpoint summary!
    await vi.waitFor(() => expect(store.memory.listEntries(bot.id, "active")).toHaveLength(1));
    expect(store.memory.listEntries(bot.id, "active")[0]?.content).toContain("blue Tacoma");
    await vi.waitFor(() => expect(store.sessions.getSummary(bot.id)).toBeDefined());
    expect(store.sessions.getSummary(bot.id)?.summaryMarkdown).toContain("oil change");
    expect(maintenancePrompts.length).toBeGreaterThanOrEqual(2);

    // Turn 3 rotates over budget (76 > 75) into a fresh session carrying the freshly saved checkpoint!
    const r3 = await runtime.submit(submitReq(bot.id, "req-3", "What time Friday?"));
    await vi.waitFor(() => {
      const chatOpens = codex.opened.filter((s) => !s.spec.sessionKey.startsWith("maintenance-"));
      expect(chatOpens).toHaveLength(2);
    });
    const rotated = codex.opened.filter((s) => !s.spec.sessionKey.startsWith("maintenance-"))[1]!;
    expect(rotated.spec.resumeSessionId).toBeUndefined();
    expect(rotated.spec.systemPrompt).toContain("Conversation checkpoint");
    expect(rotated.spec.systemPrompt).toContain("oil change for Nic's blue Tacoma");
    rotated.emit({ type: "turn.completed", turnId: r3.runId!, text: "9 AM Friday." });
  });
});

describe("Phase 4: recall memory MCP tools & automated memory consolidation", () => {
  it("scopes conversation_search and conversation_read strictly to the calling bot and redacts secrets", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());

    store.secrets.setSecret(
      { kind: "bot", id: "bot-a" },
      "GATE_PIN",
      "super-secret-pin-9911",
      "nic",
    );
    store.transcripts.appendMessages(
      "bot-a",
      [
        { id: "a1", role: "user", text: "What was the irrigation pump model we bought?" },
        {
          id: "a2",
          role: "assistant",
          text: "Grundfos SQE 3-inch pump; gate code super-secret-pin-9911.",
        },
        { id: "a3", role: "user", text: "Great, thanks!" },
      ],
      "harness",
    );
    store.transcripts.appendMessages(
      "bot-b",
      [{ id: "b1", role: "user", text: "Private note about Grundfos pump in another bot." }],
      "harness",
    );

    const provider = createTranscriptMcpTools({
      transcripts: store.transcripts,
      redact: (botId, value) => store.secrets.redactForBot(botId, value),
    });

    const ctx = { botId: "bot-a", sessionKey: "s1", shared: true };
    expect(provider.listTools(ctx).map((t) => t.name)).toEqual([
      "conversation_search",
      "conversation_read",
    ]);

    const signal = new AbortController().signal;
    const searchResult = await provider.callTool(
      ctx,
      "conversation_search",
      {
        query: "Grundfos",
        limit: 5,
      },
      signal,
    );
    expect(searchResult.isError).toBeUndefined();
    const searchContent = searchResult.content[0]!;
    if (searchContent.type !== "text") throw new Error("Expected text content");
    const hits = JSON.parse(searchContent.text) as { seq: number; snippet: string }[];
    expect(hits).toHaveLength(1);
    expect(hits[0]!.seq).toBe(2);
    expect(hits[0]!.snippet).not.toContain("super-secret-pin-9911");
    expect(hits[0]!.snippet).not.toContain("another bot");

    // A query for part of a hyphenated secret must not let match highlighting split it before redaction.
    const partial = await provider.callTool(
      ctx,
      "conversation_search",
      { query: "super", limit: 5 },
      signal,
    );
    const partialContent = partial.content[0]!;
    if (partialContent.type !== "text") throw new Error("Expected text content");
    expect(partialContent.text).toContain("[REDACTED]");
    expect(partialContent.text).not.toContain("9911");
    expect(partialContent.text).not.toMatch(/\[super\]/);

    const readResult = await provider.callTool(
      ctx,
      "conversation_read",
      {
        aroundSeq: 2,
        before: 1,
        after: 1,
      },
      signal,
    );
    expect(readResult.isError).toBeUndefined();
    const readContent = readResult.content[0]!;
    if (readContent.type !== "text") throw new Error("Expected text content");
    const window = JSON.parse(readContent.text) as { seq: number; text: string }[];
    expect(window.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(window[1]!.text).not.toContain("super-secret-pin-9911");
    expect(window[1]!.text).toContain("Grundfos SQE 3-inch pump");
  });

  it("exposes conversation_search and conversation_read on the WildBots MCP server in composeServerRuntime", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-mcp-recall-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    const codex = new MockDriver("codex");
    const composed = await composeServerRuntime({
      config: {
        nativeHarness: { workspaceRoot: dir, userIsolation: false },
        computerDesktop: undefined,
      },
      store,
      files,
      drivers: { codex },
    });
    cleanups.push(async () => {
      await composed.runtime.close().catch(() => {});
      await composed.close().catch(() => {});
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    store.accounts.user({ id: "nic", name: "Nic", email: "nic@example.net" });
    store.managedBots.upsertCredential({
      id: "codex-cred",
      label: "Codex",
      vendor: "openai",
      kind: "subscription",
      source: "cli_login",
      ownerId: "nic",
      allowedHarnesses: ["codex"],
    });

    const harnessRuntime = composed.runtime as ReturnType<typeof createHarnessRuntime>;
    const bot = await harnessRuntime.saveBot({
      name: "RecallBot",
      harness: "codex",
      model: "gpt-5.4",
      instructions: "Test bot",
      credentialId: "codex-cred",
      ownerId: "nic",
      shared: true,
    });

    await composed.runtime.submit(submitReq(bot.id, "req-mcp", "Ping"));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const mcp = codex.opened[0]!.spec.mcpServers![0]!;
    expect(codex.opened[0]!.spec.systemPrompt).toContain("conversation_search");
    expect(codex.opened[0]!.spec.systemPrompt).toContain("conversation_read");

    await fetch(mcp.url!, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...mcp.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      }),
    });
    const response = await fetch(mcp.url!, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...mcp.headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const body = (await response.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["conversation_search", "conversation_read"]),
    );
  });

  it("runs periodic memory consolidation when pruning is due and respects autoApply approval policy", async () => {
    const { store, codex, runtime } = createEnv({ backgroundMaintenance: true });
    const bot = await createBot(runtime);
    // Require manual review (autoApply: false) and mark pruning due (lastPrunedAt: null).
    store.memory.updateSettings(bot.id, { autoApply: false, lastPrunedAt: null });
    for (const [key, content] of [
      ["coffee.one", "Nic drinks black coffee."],
      ["coffee.dup", "Nic drinks black coffee!"],
      ["coffee.roast", "Nic prefers dark roast."],
    ]) {
      const out = store.memory.proposeMemoryEdit(
        bot.id,
        { op: "add", kind: "user", key, content },
        { origin: "learning", reason: "seed" },
      );
      if (out.status === "pending")
        store.memory.approveProposal(bot.id, out.revision.id, "user:test");
    }

    codex.onOpen = (spec) => {
      const session = new MockSession(spec.sessionKey, spec);
      if (spec.sessionKey.startsWith("maintenance-")) {
        const origStart = session.startTurn.bind(session);
        session.startTurn = async (input) => {
          await origStart(input);
          const reply = JSON.stringify({
            memoryOps: [
              {
                op: "update",
                key: "coffee.one",
                content: "Nic drinks dark roast coffee black.",
                reason: "Merged roast preference into coffee entry.",
              },
              {
                op: "retire",
                key: "coffee.roast",
                reason: "Merged into coffee.one.",
              },
            ],
            skillOps: [],
          });
          queueMicrotask(() =>
            session.emit({ type: "turn.completed", turnId: input.turnId, text: reply }),
          );
        };
      }
      return session;
    };

    const r1 = await runtime.submit(submitReq(bot.id, "req-prune", "Good morning"));
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    codex.opened[0]!.emit({ type: "turn.completed", turnId: r1.runId!, text: "Morning!" });

    // Consolidation runs in background, updates lastPrunedAt, and stages proposals as pending (autoApply=false).
    await vi.waitFor(() => expect(store.memory.settings(bot.id).lastPrunedAt).not.toBeNull());
    const pending = store.memory.listRevisions(bot.id).filter((rev) => rev.status === "pending");
    expect(pending.length).toBeGreaterThanOrEqual(2);
    expect(pending.some((rev) => rev.actor === "pruning" && rev.action === "retire")).toBe(true);
    expect(pending.some((rev) => rev.actor === "pruning" && rev.action === "update")).toBe(true);
    // Because autoApply is false, original entries remain active until approved by a household member!
    expect(store.memory.listEntries(bot.id, "active")).toHaveLength(3);
  });
});
