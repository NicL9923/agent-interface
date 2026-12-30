import { once } from "node:events";
import { mkdtemp, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAntigravityDriver } from "../../src/server/harness/antigravity-driver.js";
import type {
  HarnessDriver,
  HarnessDriverId,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../../src/server/harness/driver.js";
import { spawnHarnessProcess } from "../../src/server/harness/process-spawn.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { Store } from "../../src/server/store.js";
import { formatModelSlugName } from "../../src/shared/model-name.js";
import type { ModelProvider, Submission } from "../../src/shared/types.js";
import { MAX_UPLOAD_BYTES } from "../../src/shared/uploads.js";

class FakeSession implements HarnessSession {
  private listener: ((event: HarnessEvent) => void) | undefined;
  readonly providerSessionId: string;
  readonly turns: HarnessTurnInput[] = [];
  readonly steers: HarnessTurnInput[] = [];
  readonly answers: { requestId: string; answers: Record<string, string> }[] = [];
  readonly interrupts: (string | undefined)[] = [];
  closed = false;
  beforeInterrupt?: () => Promise<void>;

  constructor(
    readonly id: string,
    supportsSteering: boolean,
  ) {
    this.providerSessionId = `provider-${id}`;
    if (supportsSteering) {
      this.steer = async (input) => {
        this.steers.push(input);
      };
    }
  }

  steer?: (input: HarnessTurnInput) => Promise<void>;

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

  async answerQuestion(requestId: string, answers: Record<string, string>) {
    this.answers.push({ requestId, answers });
  }

  async interrupt(turnId?: string) {
    this.interrupts.push(turnId);
    await this.beforeInterrupt?.();
  }

  async close() {
    this.closed = true;
  }
}

class FakeDriver implements HarnessDriver {
  readonly displayName: string;
  readonly capabilities;
  readonly opened: { spec: HarnessSessionSpec; session: FakeSession }[] = [];
  probeFailure = false;
  beforeOpen: ((spec: HarnessSessionSpec) => Promise<void>) | undefined;

  constructor(
    readonly id: HarnessDriverId,
    nativeSteering: boolean,
  ) {
    this.displayName = id;
    this.capabilities = {
      nativeSteering,
      resumable: true,
      supportsMcp: true,
      supportsImages: true,
      supportsReasoning: true,
      supportsSpeed: nativeSteering,
    };
  }

  async probe() {
    if (this.probeFailure) throw new Error("Probe crashed");
    return { available: true };
  }

  async listModels(_ctx?: { cacheKey?: string }): Promise<ModelProvider[]> {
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
    await this.beforeOpen?.(spec);
    const session = new FakeSession(spec.sessionKey, this.capabilities.nativeSteering);
    this.opened.push({ spec, session });
    return session;
  }
}

const owner = userInfo().username;
const botInput = {
  name: "Planner",
  instructions: "Plan the work.",
  model: "model-1",
  shared: false,
};
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.unstubAllEnvs();
  }
});

async function setup({ disk = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "harness-runtime-"));
  const dbPath = disk ? join(directory, "store.sqlite") : ":memory:";
  const store = new Store(dbPath);
  const codex = new FakeDriver("codex", true);
  const claude = new FakeDriver("claude-code", false);
  const options = {
    drivers: { codex, "claude-code": claude },
    workspaceRoot: join(directory, "sandbox"),
  };
  const files = fileSigner(store.files.fileKeys());
  store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
  for (const [id, harness, vendor] of [
    ["codex-subscription", "codex", "openai"],
    ["claude-subscription", "claude-code", "anthropic"],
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

  const runtime = createHarnessRuntime({ ...options, store, files });
  cleanups.push(async () => {
    try {
      await runtime.close();
    } finally {
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  const planner = await runtime.saveBot({
    ...botInput,
    harness: "codex",
    ownerId: "sam",
    credentialId: "codex-subscription",
  });
  const writer = await runtime.saveBot({
    ...botInput,
    name: "Writer",
    harness: "claude-code",
    ownerId: "sam",
    credentialId: "claude-subscription",
  });
  return { runtime, store, files, codex, claude, planner, writer, options, dbPath };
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
      const session = driver.opened.find(({ session }) =>
        session.turns.some((turn) => turn.turnId === turnId),
      )?.session;
      expect(session, `No session started turn ${turnId}`).toBeDefined();
      return session!;
    },
    { interval: 5 },
  );
}

describe("native harness runtime", () => {
  it("prioritizes the first visible reply once, after whitespace and withheld secret prefixes", async () => {
    const { runtime, store, planner, codex } = await setup();
    store.secrets.setSecret({ kind: "bot", id: planner.id }, "token", "secret-value", "sam");
    const { runId } = await runtime.submit(submission(planner.id, "first-text"));
    const session = await nextSession(codex, runId);
    const prioritized: string[] = [];
    const stop = runtime.watch(planner.id, (kind, _version, firstText) => {
      if (kind === "inflight" && firstText)
        prioritized.push(runtime.inflight(planner.id)!.message.text);
    });
    session.emit({ type: "reasoning.delta", turnId: runId!, delta: "Planning" });
    for (const delta of ["\n", "secret-", "value Hi", " there"]) {
      session.emit({ type: "text.delta", turnId: runId!, delta });
    }
    expect(prioritized).toEqual(["\n[REDACTED] Hi"]);
    stop();
    session.emit({ type: "turn.completed", turnId: runId! });
  });

  it("shares one vault read across text and reasoning deltas until a secret changes", async () => {
    const { runtime, store, planner, codex } = await setup();
    const scope = { kind: "bot" as const, id: planner.id };
    store.secrets.setSecret(scope, "short", "shared-prefix", "sam");
    store.secrets.setSecret(scope, "long", "shared-prefix-and-tail", "sam");
    const { runId } = await runtime.submit(submission(planner.id, "secret-stream"));
    const session = await nextSession(codex, runId);
    const emit = (type: "text.delta" | "reasoning.delta", delta: string) =>
      session.emit({ type, turnId: runId!, delta });
    emit("text.delta", "Answer shared-prefix-and");
    expect(runtime.inflight(planner.id)?.message.text).toBe("Answer ");
    const prepare = vi.spyOn(store.db, "prepare");
    emit("reasoning.delta", "Check shared-prefix");
    expect(runtime.inflight(planner.id)?.message.reasoning).toBe("Check ");
    emit("text.delta", "-tail.");
    emit("reasoning.delta", "-and-tail.");
    expect(runtime.inflight(planner.id)?.message).toMatchObject({
      text: "Answer [REDACTED].",
      reasoning: "Check [REDACTED].",
    });
    const vaultReads = prepare.mock.calls.filter(([sql]) => sql.includes("FROM bot_secrets"));
    prepare.mockRestore();
    expect(vaultReads).toHaveLength(0);

    store.secrets.setSecret(scope, "login:site", JSON.stringify({ password: "just-added" }), "sam");
    emit("text.delta", " just-add");
    expect(runtime.inflight(planner.id)?.message.text).toBe("Answer [REDACTED]. ");
    emit("text.delta", "ed!");
    expect(runtime.inflight(planner.id)?.message.text).toBe("Answer [REDACTED]. [REDACTED]!");
    session.emit({ type: "turn.completed", turnId: runId! });
  });

  it("streams text, reasoning, and tools through watchers and persists the reply", async () => {
    const { runtime, store, planner, codex } = await setup();
    const notices: (string | undefined)[] = [];
    const roster = vi.fn();
    const unwatch = runtime.watch(planner.id, (notice) => notices.push(notice));
    const offRoster = runtime.watchRoster(roster);
    const sent = await runtime.submit(submission(planner.id, "first", "Build a plan"));
    const session = await nextSession(codex, sent.runId);
    const turnId = sent.runId!;
    session.emit({ type: "reasoning.delta", turnId, delta: "Considering scope" });
    session.emit({ type: "text.delta", turnId, delta: "Checking scope." });
    session.emit({ type: "tool.started", turnId, callId: "call", name: "read", arguments: "{}" });
    const running = runtime.inflight(planner.id)!.toolCalls;
    expect(runtime.turn(planner.id)!.toolCalls).toBe(running);
    expect(Object.isFrozen(running)).toBe(true);
    expect(Object.isFrozen(running[0])).toBe(true);
    expect(runtime.inflight(planner.id)).toMatchObject({
      message: { runId: turnId, reasoning: "Considering scope", text: "" },
      activity: { state: "working", runId: turnId },
      toolCalls: [{ id: "call", arguments: "{}", status: "running" }],
    });
    session.emit({ type: "tool.completed", turnId, callId: "call", name: "read", output: "scope" });
    const completed = runtime.turn(planner.id)!.toolCalls;
    expect(completed).toMatchObject([{ status: "completed", result: "scope" }]);
    expect(running[0]!.status).toBe("running");
    session.emit({ type: "text.delta", turnId, delta: "Here is the plan." });
    expect(runtime.inflight(planner.id)!.toolCalls).toBe(completed);
    expect(runtime.turn(planner.id)).toMatchObject({
      turn: {
        after: null,
        messages: [
          { id: sent.messageId, role: "user", sender: { id: "sam", name: "Sam" } },
          {
            id: `harness-progress-${turnId}-0`,
            role: "assistant",
            runId: turnId,
            interim: true,
            text: "Checking scope.",
          },
          {
            role: "tool",
            runId: turnId,
            toolCall: { id: "call", result: "scope", status: "completed" },
          },
        ],
      },
      message: { text: "Here is the plan." },
    });
    session.emit({ type: "turn.completed", turnId });
    expect(runtime.inflight(planner.id)).toBeUndefined();
    expect(await runtime.conversation(planner.id)).toMatchObject({
      activity: { state: "idle" },
      messages: [
        { text: "Build a plan" },
        { id: `harness-progress-${turnId}-0`, interim: true, text: "Checking scope." },
        { text: "scope" },
        { text: "Here is the plan.", reasoning: "Considering scope" },
      ],
    });
    expect(store.transcripts.syncState(planner.id)?.canonicalSource).toBe("local");
    expect(store.events.runOutcome(planner.id, turnId)).toBe("completed");
    expect(notices).toContain("inflight");
    expect(roster).toHaveBeenCalled();
    unwatch();
    offRoster();
  });

  it("joins an active native turn and deduplicates its steering receipt", async () => {
    const { runtime, planner, codex } = await setup();
    const start = await runtime.submit(submission(planner.id, "starting"));
    const session = await nextSession(codex, start.runId);
    const input = submission(planner.id, "steer", "Use SQLite");
    const [first, second] = await Promise.all([runtime.steer(input), runtime.steer(input)]);
    expect(first).toMatchObject({ status: "accepted", steered: true, runId: start.runId });
    expect(second).toEqual(first);
    expect(await runtime.lookupSubmission(input.requestId, planner.id)).toEqual(first);
    expect(session.steers).toEqual([{ turnId: start.runId, text: "Use SQLite", attachments: [] }]);
    expect(runtime.turn(planner.id)?.turn.messages.at(-1)).toMatchObject({
      id: first.messageId,
      role: "user",
      steered: true,
      text: "Use SQLite",
    });
    await expect(runtime.steer({ ...input, text: "Use Postgres" })).rejects.toMatchObject({
      code: "submission_conflict",
    });
    session.emit({ type: "turn.completed", turnId: start.runId! });
    await expect(runtime.steer(submission(planner.id, "idle"))).rejects.toMatchObject({
      code: "nothing_to_stop",
    });
  });

  it("drains the durable queue in its edited order and never dispatches cancelled messages", async () => {
    const { runtime, store, writer, claude } = await setup();
    expect((await runtime.capabilities(writer.id)).steering).toEqual({ supported: false });
    expect((await runtime.capabilities(writer.id)).queueManagement).toEqual({ supported: true });
    const initial = await runtime.submit(submission(writer.id, "initial"));
    const session = await nextSession(claude, initial.runId);
    const receipts = await Promise.all(
      ["second", "third", "cancel-me", "fourth"].map((id) =>
        runtime.submit(submission(writer.id, id)),
      ),
    );
    expect(receipts.map(({ turn }) => turn)).toEqual(["queued", "queued", "queued", "queued"]);
    await expect(runtime.steer(submission(writer.id, "steer"))).rejects.toMatchObject({
      statusCode: 409,
      message: "This harness does not support steering.",
    });
    const [, second, third, cancelled] = store.queue.list(writer.id);
    store.queue.edit(writer.id, third!.id, "sam", "updated third");
    store.queue.reorder(writer.id, third!.id, second!.id);
    store.queue.cancel(writer.id, cancelled!.id);
    expect((await runtime.conversation(writer.id)).messages.map(({ text }) => text)).toEqual([
      "initial",
    ]);
    session.emit({ type: "turn.completed", turnId: initial.runId! });
    for (const text of ["updated third", "second", "fourth"]) {
      const next = await vi.waitFor(
        () => {
          const turn = session.turns.at(-1);
          expect(turn?.text).toBe(text);
          return turn!;
        },
        { interval: 5 },
      );
      session.emit({ type: "turn.completed", turnId: next.turnId, text: `Reply to ${text}` });
    }
    expect(session.turns.map(({ text }) => text)).toEqual([
      "initial",
      "updated third",
      "second",
      "fourth",
    ]);
    expect(await runtime.lookupSubmission("cancel-me")).toMatchObject({
      status: "rejected",
      message: "The queued message was cancelled.",
    });
    expect(store.queue.list(writer.id)).toEqual([]);
    const latest = await runtime.conversation(writer.id, { window: { turns: 1 } });
    expect(latest).toMatchObject({
      messages: [{ text: "fourth" }, { text: "Reply to fourth" }],
      window: { earlier: 5 },
    });
    expect(
      await runtime.conversation(writer.id, {
        window: { before: latest.messages[0]!.id, turns: 1 },
      }),
    ).toMatchObject({
      messages: [{ text: "second" }, { text: "Reply to second" }],
      activity: { state: "idle" },
      window: { earlier: 3 },
    });
  });

  it("deduplicates submit across concurrent callers and rejects stale conversation versions", async () => {
    const { runtime, planner, writer, codex } = await setup();
    const { version } = await runtime.conversation(planner.id, { history: false });
    const a = submission(planner.id, "one");
    const [first, replay] = await Promise.all([
      runtime.submit({ ...a, conversationVersion: version }),
      runtime.submit({ ...a, conversationVersion: version }),
    ]);
    expect(first).toEqual(replay);
    const session = await nextSession(codex, first.runId);
    expect(await runtime.lookupSubmission(a.requestId, planner.id)).toMatchObject({
      runId: first.runId,
      messageId: first.messageId,
      status: "accepted",
    });
    expect(await runtime.lookupSubmission(a.requestId, writer.id)).toBeNull();
    await expect(runtime.submit({ ...a, botId: writer.id })).rejects.toMatchObject({
      code: "submission_conflict",
    });
    await expect(
      runtime.submit({ ...submission(planner.id, "stale"), conversationVersion: version }),
    ).rejects.toMatchObject({ code: "conversation_changed" });
    expect(await runtime.lookupSubmission("stale")).toBeNull();
    expect(session.turns.map(({ text }) => text)).toEqual(["one"]);
  });

  it("answers only a pending question for the requested bot", async () => {
    const { runtime, planner, writer, codex } = await setup();
    const start = await runtime.submit(submission(planner.id, "question"));
    const session = await nextSession(codex, start.runId);
    const turnId = start.runId!;
    session.emit({
      type: "question.asked",
      turnId,
      requestId: "provider-request",
      prompt: "Choose a size",
      questions: [{ id: "size", question: "What size?", options: ["small", "large"] }],
    });
    const waiting = await runtime.conversation(planner.id, { history: false });
    const [question] = waiting.attention!;
    expect(waiting.activity).toMatchObject({ state: "blocked", runId: turnId });
    expect(question).toMatchObject({
      kind: "clarify",
      detail: "Choose a size",
      questions: [{ id: "size", prompt: "What size?" }],
    });
    await expect(
      runtime.answerRequest(writer.id, question!.id, { size: "small" }),
    ).rejects.toMatchObject({ code: "request_not_pending" });
    await expect(
      runtime.answerRequest(planner.id, "unknown", { size: "small" }),
    ).rejects.toMatchObject({ code: "request_not_pending" });
    await runtime.answerRequest(planner.id, question!.id, { size: "small" });
    session.emit({ type: "turn.completed", turnId, text: "Selected" });
    expect(session.answers).toEqual([
      { requestId: "provider-request", answers: { size: "small" } },
    ]);
    await expect(
      runtime.answerRequest(planner.id, question!.id, { size: "large" }),
    ).rejects.toMatchObject({ code: "request_not_pending" });
    expect((await runtime.conversation(planner.id)).messages.at(-1)).toMatchObject({
      text: "Selected",
    });
  });

  it.each(["approved", "declined", "expired"] as const)(
    "says it needs approval until the approval is %s, on the roster too",
    async (outcome) => {
      const { runtime, planner, codex, store } = await setup();
      const start = await runtime.submit(submission(planner.id, "send it"));
      const session = await nextSession(codex, start.runId);
      const turnId = start.runId!;
      const states = async () => [
        (await runtime.conversation(planner.id, { history: false })).activity.state,
        (await runtime.listBots()).find(({ id }) => id === planner.id)!.activity,
      ];
      const ask = { type: "tool.started", turnId, callId: "1", name: "action_confirm" } as const;
      session.emit(ask);
      expect(await states()).toEqual(["working", "working"]);

      const told = vi.fn();
      const unwatch = runtime.watchRoster(told);
      const asked = store.confirmations.createPending({
        botId: planner.id,
        kind: "send_email",
        title: "Order feed",
        summary: "Eight bags",
      });
      await vi.waitFor(() => expect(told).toHaveBeenCalled());
      unwatch();
      expect(await states()).toEqual(["waiting", "waiting"]);
      // More of the reply arriving does not hide that someone has to decide.
      session.emit({ type: "text.delta", turnId, delta: "Ready when you are." });
      expect(await states()).toEqual(["waiting", "waiting"]);

      if (outcome === "expired") store.confirmations.expire(asked.id);
      else store.confirmations.decide(planner.id, asked.id, outcome, "sam");
      expect(await states()).toEqual(["working", "working"]);
    },
  );

  it("keeps saying who it waits for while several approvals and a question are open", async () => {
    const { runtime, planner, codex, store } = await setup();
    const start = await runtime.submit(submission(planner.id, "send both"));
    const session = await nextSession(codex, start.runId);
    const turnId = start.runId!;
    const state = async () =>
      (await runtime.conversation(planner.id, { history: false })).activity.state;
    const ask = (title: string) =>
      store.confirmations.createPending({
        botId: planner.id,
        kind: "send_email",
        title,
        summary: "Eight bags",
      });
    const [first, second] = [ask("One"), ask("Two")];
    await vi.waitFor(async () => expect(await state()).toBe("waiting"));
    store.confirmations.decide(planner.id, first.id, "approved", "sam");
    expect(await state()).toBe("waiting");

    session.emit({
      type: "question.asked",
      turnId,
      requestId: "q",
      prompt: "Which day?",
      questions: [{ id: "day", question: "Which day?", options: [] }],
    });
    expect(await state()).toBe("blocked");

    await runtime.stop(planner.id, turnId);
    await vi.waitFor(async () => expect(await state()).not.toMatch(/waiting|blocked|working/));
    // Deciding after the turn is over does not bring it back.
    store.confirmations.decide(planner.id, second.id, "declined", "sam");
    expect(await state()).not.toMatch(/waiting|blocked|working/);
  });

  it("marks a single recommended question option and ignores ambiguous markers", async () => {
    const { runtime, planner, codex } = await setup();
    const start = await runtime.submit(submission(planner.id, "question"));
    const session = await nextSession(codex, start.runId);
    const turnId = start.runId!;
    session.emit({
      type: "question.asked",
      turnId,
      requestId: "provider-recommended",
      prompt: "Pick choices",
      questions: [
        {
          id: "size",
          question: "What size?",
          options: ["Small", "Medium (Recommended)"],
        },
        {
          id: "ambiguous",
          question: "Which color?",
          options: ["Red (Recommended)", "Blue (Recommended)"],
        },
      ],
    });
    const waiting = await runtime.conversation(planner.id, { history: false });
    const [question] = waiting.attention!;
    expect(question!.questions?.[0]).toMatchObject({
      id: "size",
      options: ["Small", "Medium (Recommended)"],
      recommended: 1,
    });
    expect(question!.questions?.[1]?.recommended).toBeUndefined();
  });

  const askSize = (session: { emit(event: HarnessEvent): void }, turnId: string) =>
    session.emit({
      type: "question.asked",
      turnId,
      requestId: "size",
      prompt: "What size?",
      questions: [{ id: "size", question: "What size?" }],
    });

  it("ends a reply whose harness finished without waiting for its question, and says so", async () => {
    const { runtime, planner, codex } = await setup();
    const { runId } = await runtime.submit(submission(planner.id, "question"));
    const session = await nextSession(codex, runId);
    askSize(session, runId!);
    session.emit({ type: "turn.completed", turnId: runId!, text: "Carrying on." });

    const after = await runtime.conversation(planner.id);
    expect(runtime.inflight(planner.id)).toBeUndefined();
    expect(after.attention ?? []).toEqual([]);
    expect(after.messages.slice(-2)).toMatchObject([
      { role: "assistant", text: "Carrying on." },
      {
        role: "system",
        text: expect.stringContaining('stopped waiting for an answer to "What size?"'),
      },
    ]);
    const next = await runtime.submit(submission(planner.id, "next"));
    expect(next.runId).toBeDefined();
  });

  it("closes a question the harness no longer accepts and keeps the reply going", async () => {
    const { runtime, planner, codex } = await setup();
    const { runId } = await runtime.submit(submission(planner.id, "question"));
    const session = await nextSession(codex, runId);
    askSize(session, runId!);
    session.answerQuestion = () => Promise.reject(new Error("No pending question"));
    const [question] = (await runtime.conversation(planner.id)).attention!;

    await expect(
      runtime.answerRequest(planner.id, question!.id, { size: "1" }),
    ).rejects.toMatchObject({
      code: "request_not_pending",
      message: expect.stringContaining("no longer waiting"),
    });
    expect(runtime.inflight(planner.id)?.activity.state).toBe("working");
    expect((await runtime.conversation(planner.id)).attention ?? []).toEqual([]);
    session.emit({ type: "turn.completed", turnId: runId!, text: "Done." });
    expect((await runtime.conversation(planner.id)).messages.at(-1)).toMatchObject({
      role: "system",
    });
  });

  it("drops a question card the moment the harness withdraws it", async () => {
    const { runtime, planner, codex } = await setup();
    const { runId } = await runtime.submit(submission(planner.id, "question"));
    const session = await nextSession(codex, runId);
    askSize(session, runId!);
    session.emit({ type: "question.dropped", turnId: runId!, requestId: "size" });

    expect(runtime.inflight(planner.id)?.activity.state).toBe("working");
    expect((await runtime.conversation(planner.id)).attention ?? []).toEqual([]);
  });

  it("does not call an answer late when the reply finishes while it is being delivered", async () => {
    const { runtime, planner, codex } = await setup();
    const { runId } = await runtime.submit(submission(planner.id, "question"));
    const session = await nextSession(codex, runId);
    askSize(session, runId!);
    let delivered!: () => void;
    session.answerQuestion = () => new Promise<void>((resolve) => (delivered = resolve));
    const [question] = (await runtime.conversation(planner.id)).attention!;
    const answering = runtime.answerRequest(planner.id, question!.id, { size: "1" });
    session.emit({ type: "turn.completed", turnId: runId!, text: "Done." });
    delivered();
    await answering;

    expect(runtime.inflight(planner.id)).toBeUndefined();
    expect((await runtime.conversation(planner.id)).messages.at(-1)).toMatchObject({
      role: "assistant",
      text: "Done.",
    });
  });

  it("does not record a steer into a reply that was stopped while the harness was taking it", async () => {
    const { runtime, planner, codex } = await setup();
    const start = await runtime.submit(submission(planner.id, "replying"));
    const session = await nextSession(codex, start.runId);
    let taken!: () => void;
    const asked = new Promise<void>((resolve) => {
      session.steer = () => {
        resolve();
        return new Promise<void>((done) => (taken = done));
      };
    });
    const steering = runtime.steer(submission(planner.id, "late", "Use SQLite instead"));
    await asked;
    const stopping = runtime.stop(planner.id, start.runId);
    taken();
    await expect(steering).rejects.toMatchObject({ statusCode: 409, code: "run_changed" });
    await stopping;
    const { messages } = await runtime.conversation(planner.id);
    expect(messages.map((message) => message.text)).not.toContain("Use SQLite instead");
  });

  it("stops only the current run and refuses stale and idle stop requests", async () => {
    const { runtime, planner, codex, store } = await setup();
    await expect(runtime.stop(planner.id)).rejects.toMatchObject({
      statusCode: 409,
      code: "nothing_to_stop",
    });
    const start = await runtime.submit(submission(planner.id, "stoppable"));
    const session = await nextSession(codex, start.runId);
    await expect(runtime.stop(planner.id, "other-run")).rejects.toMatchObject({
      statusCode: 409,
      code: "run_changed",
    });
    expect(session.interrupts).toEqual([]);
    await runtime.stop(planner.id, start.runId);
    expect(session.interrupts).toEqual([start.runId]);
    expect(session.closed).toBe(true);
    expect(store.events.runOutcome(planner.id, start.runId!)).toBe("interrupted");
    await expect(runtime.stop(planner.id, start.runId)).rejects.toMatchObject({
      statusCode: 409,
      code: "nothing_to_stop",
    });
  });

  it("keeps a replacement turn open when a stop of the crashed session returns late", async () => {
    const { runtime, planner, codex } = await setup();
    const first = await runtime.submit(submission(planner.id, "first"));
    const crashed = await nextSession(codex, first.runId);
    let finishInterrupt!: () => void;
    const interrupt = new Promise<void>((resolve) => {
      finishInterrupt = resolve;
    });
    crashed.beforeInterrupt = () => interrupt;

    const stopping = runtime.stop(planner.id, first.runId);
    try {
      crashed.emit({ type: "session.closed", unexpected: true });
      const second = await runtime.submit({
        ...submission(planner.id, "second"),
        reviewedInterruption: true,
      });
      const replacement = await nextSession(codex, second.runId);
      finishInterrupt();
      await stopping;
      expect(replacement.closed).toBe(false);
      expect(runtime.inflight(planner.id)?.activity.runId).toBe(second.runId);
    } finally {
      finishInterrupt();
      await stopping;
    }
  });

  it("persists a driver crash, leaves the queue paused, and dispatches only unsent work after review", async () => {
    const { runtime, store, planner, codex } = await setup();
    const first = await runtime.submit(submission(planner.id, "lost"));
    const session = await nextSession(codex, first.runId);
    await runtime.submit(submission(planner.id, "queued"));
    session.emit({ type: "text.delta", turnId: first.runId!, delta: "partial" });
    session.emit({ type: "session.closed", unexpected: true, reason: "process exited" });
    expect(await runtime.lookupSubmission("lost")).toMatchObject({
      status: "interrupted",
      runId: first.runId,
    });
    expect(
      store.queue.list(planner.id, { includeSettled: true }).map(({ status }) => status),
    ).toEqual(["interrupted", "queued"]);
    expect(await runtime.conversation(planner.id)).toMatchObject({
      activity: { state: "interrupted", runId: first.runId },
      messages: [{ text: "lost" }, { text: "partial" }],
    });
    const page = await runtime.discoverEvents("");
    expect(page.events).toEqual([
      expect.objectContaining({ kind: "interrupted", botId: planner.id, runId: first.runId }),
    ]);
    expect((await runtime.discoverEvents(page.cursor)).events).toEqual([]);
    await expect(runtime.submit(submission(planner.id, "next"))).rejects.toMatchObject({
      code: "interruption_pending",
    });
    expect(codex.opened.map(({ session }) => session.turns.map(({ text }) => text))).toEqual([
      ["lost"],
    ]);
    await runtime.submit({ ...submission(planner.id, "next"), reviewedInterruption: true });
    const queued = await runtime.lookupSubmission("queued");
    const newSession = await nextSession(codex, queued?.runId);
    expect(newSession.turns.map(({ text }) => text)).toEqual(["queued"]);
    expect(newSession.id).not.toBe(session.id);
  });

  it("recovers a previously claimed row after restart and exposes its interruption through durable discovery", async () => {
    const { runtime, store, planner, options, dbPath } = await setup({ disk: true });
    await runtime.close();
    for (const requestId of ["previously-claimed", "unsent"]) {
      store.queue.enqueue({
        botId: planner.id,
        requestId,
        senderId: "sam",
        senderName: "Sam",
        text: requestId,
      });
    }
    store.queue.claimNext(planner.id, "orphaned-run");
    const reopened = new Store(dbPath);
    const driver = new FakeDriver("codex", true);
    const restarted = createHarnessRuntime({
      ...options,
      drivers: { codex: driver },
      store: reopened,
      files: fileSigner(reopened.files.fileKeys()),
    });
    cleanups.push(async () => {
      try {
        await restarted.close();
      } finally {
        reopened.close();
      }
    });
    expect(await restarted.lookupSubmission("previously-claimed")).toMatchObject({
      status: "interrupted",
      runId: "orphaned-run",
    });
    expect((await restarted.discoverEvents("")).events).toEqual([
      expect.objectContaining({ kind: "interrupted", runId: "orphaned-run" }),
    ]);
    expect(reopened.queue.list(planner.id)).toMatchObject([
      { requestId: "unsent", status: "queued" },
    ]);
    expect(driver.opened).toEqual([]);
  });

  it("rotates for context usage and changed configuration only at a task boundary", async () => {
    const { runtime, codex, planner, store } = await setup();
    const first = await runtime.submit(submission(planner.id, "first", "Original prompt"));
    const session = await nextSession(codex, first.runId);
    const turnId = first.runId!;
    session.emit({ type: "usage.reported", turnId, contextTokens: 76, contextWindow: 100 });
    session.emit({
      type: "question.asked",
      turnId,
      requestId: "blocking",
      prompt: "Ready?",
      questions: [],
    });
    await runtime.submit(submission(planner.id, "second", "Next task"));
    expect(codex.opened).toHaveLength(1);
    const question = (await runtime.conversation(planner.id)).attention![0];
    await runtime.answerRequest(planner.id, question!.id, {});
    session.emit({ type: "turn.completed", turnId, text: "Original reply" });
    const second = await vi.waitFor(
      async () => {
        const receipt = await runtime.lookupSubmission("second");
        expect(receipt?.runId).toBeDefined();
        return receipt!;
      },
      { interval: 5 },
    );
    const next = await nextSession(codex, second.runId);
    expect(next.id).not.toBe(session.id);
    expect(session.closed).toBe(true);
    expect(codex.opened[1]!.spec.systemPrompt).toContain("Original reply");
    expect(codex.opened[1]!.spec.systemPrompt).toContain("Original prompt");
    expect(codex.opened[1]!.spec.systemPrompt).not.toContain("Next task");
    const secondId = second.runId!;
    next.emit({ type: "usage.reported", turnId: secondId, contextTokens: 75, contextWindow: 100 });
    await runtime.submit(submission(planner.id, "third"));
    next.emit({ type: "turn.completed", turnId: secondId });
    const third = await vi.waitFor(
      async () => {
        const receipt = await runtime.lookupSubmission("third");
        expect(receipt?.runId).toBeDefined();
        return receipt!;
      },
      { interval: 5 },
    );
    expect(await nextSession(codex, third?.runId)).toBe(next);
    await runtime.saveBot(
      { ...botInput, instructions: "New instructions", model: "model-2" },
      planner.id,
    );
    expect(codex.opened).toHaveLength(2);
    expect(store.managedBots.getManagedBot(planner.id)?.model).toBe("model-2");
    next.emit({ type: "turn.completed", turnId: third.runId! });
    const fourth = await runtime.submit(submission(planner.id, "fourth"));
    await nextSession(codex, fourth.runId);
    expect(codex.opened[2]!.spec).toMatchObject({
      model: "model-2",
      systemPrompt: expect.stringContaining("New instructions"),
    });
  });

  it("switches harness and credential for the next task under the same owner", async () => {
    const { runtime, claude, codex, planner } = await setup();
    const first = await runtime.submit(submission(planner.id, "first", "Before switching"));
    const old = await nextSession(codex, first.runId);
    await runtime.saveBot(
      {
        ...botInput,
        harness: "claude",
        credentialId: "claude-subscription",
      },
      planner.id,
    );
    expect(old.closed).toBe(false);
    expect(claude.opened).toEqual([]);
    old.emit({ type: "turn.completed", turnId: first.runId!, text: "End of old session" });
    const second = await runtime.submit(submission(planner.id, "second"));
    await nextSession(claude, second.runId);
    expect(old.closed).toBe(true);
    expect(claude.opened[0]!.spec.systemPrompt).toContain("End of old session");
  });

  it("passes only the selected API key to a shared bot", async () => {
    const { runtime, store, codex, planner } = await setup();
    vi.stubEnv("OPENAI_BILLING_KEY", "selected-key");
    vi.stubEnv("OPENAI_API_KEY", "other-key");
    vi.stubEnv("VAPID_PRIVATE_KEY", "server-secret");
    store.managedBots.upsertCredential({
      id: "api",
      label: "Shared API access",
      vendor: "openai",
      kind: "api_key",
      envVar: "OPENAI_BILLING_KEY",
      allowedHarnesses: ["codex"],
    });
    const bot = await runtime.saveBot({
      ...botInput,
      name: "Shared bot",
      shared: true,
      credentialId: "api",
    });
    await expect(
      runtime.submit({ ...submission(bot.id, "unknown"), senderId: "friend" }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "This sender is not registered.",
    });
    expect(store.queue.list(bot.id)).toEqual([]);
    store.accounts.user({ id: "friend", name: "Friend", email: "friend@example.net" });
    const start = await runtime.submit({ ...submission(bot.id, "shared"), senderId: "friend" });
    await nextSession(codex, start.runId);
    expect(codex.opened[0]!.spec.env).toEqual({ OPENAI_API_KEY: "selected-key" });
    await expect(
      runtime.submit({ ...submission(planner.id, "private"), senderId: "friend" }),
    ).rejects.toMatchObject({
      code: "assistant_not_found",
    });
    store.managedBots.upsertCredential({
      id: "api",
      label: "Shared API access",
      vendor: "openai",
      kind: "api_key",
      envVar: "VAPID_PRIVATE_KEY",
      allowedHarnesses: ["codex"],
    });
    await expect(runtime.submit(submission(bot.id, "reserved"))).rejects.toMatchObject({
      statusCode: 400,
      message: "Choose a vendor API-key environment variable.",
    });
  });

  it("retires a session that opens after its reserved turn was stopped", async () => {
    const { runtime, planner, codex } = await setup();
    let allowOpen!: () => void;
    let signalOpening!: () => void;
    const opening = new Promise<void>((resolve) => {
      allowOpen = resolve;
    });
    const openingStarted = new Promise<void>((resolve) => {
      signalOpening = resolve;
    });
    codex.beforeOpen = async () => {
      signalOpening();
      await opening;
    };
    const sent = await runtime.submit(submission(planner.id, "stopped-before-open"));
    await openingStarted;
    const stopping = runtime.stop(planner.id, sent.runId);
    allowOpen();
    await stopping;
    expect(codex.opened[0]!.session.closed).toBe(true);
    expect(codex.opened[0]!.session.turns).toEqual([]);
    expect(await runtime.lookupSubmission(sent.requestId)).toMatchObject({ status: "interrupted" });
  });

  it("reads the roster once, skips lean configuration and excludes invalid, archived and deleting bots", async () => {
    const { runtime, store, planner, writer } = await setup();
    const bot = store.managedBots.getManagedBot(planner.id)!;
    store.managedBots.upsertManagedBot({ ...bot, id: "../invalid" });
    store.managedBots.upsertManagedBot({ ...bot, id: "old", archivedAt: 1 });
    for (const slug of ["zulu", "alpha", "retired"]) {
      const proposal = store.memory.proposeSkillEdit(
        planner.id,
        { op: "create", slug, title: slug, description: "An example", body: "Details" },
        { origin: "learning", reason: "imported" },
      );
      if (proposal.status === "pending")
        store.memory.approve(planner.id, proposal.revision.id, "user:test");
    }
    await runtime.setSkills(planner.id, ["zulu", "alpha"]);
    const prepare = vi.spyOn(store.db, "prepare");
    const lean = await runtime.listBots({ lean: true });
    expect(lean.map(({ id }) => id)).toEqual([planner.id, writer.id]);
    expect(lean[0]).toMatchObject({ ownerId: "sam", shared: false, model: planner.model });
    expect(lean[0]).not.toHaveProperty("instructions");
    expect(lean[0]).not.toHaveProperty("enabledSkills");
    const registryReads = () =>
      prepare.mock.calls.map(([sql]) => sql).filter((sql) => /managed_bots|bot_skills/.test(sql));
    expect(registryReads()).toHaveLength(1);
    expect(registryReads()[0]).not.toMatch(/instructions|enabled_|bot_skills/);
    prepare.mockClear();
    const full = await runtime.listBots();
    expect(full).toMatchObject([
      { id: planner.id, instructions: botInput.instructions, enabledSkills: ["alpha", "zulu"] },
      { id: writer.id, enabledSkills: [] },
    ]);
    expect(registryReads()).toHaveLength(2);
    expect(registryReads().join(" ")).not.toContain("body_markdown");
    prepare.mockRestore();
    expect(await runtime.botDetail(planner.id)).toMatchObject({
      instructions: botInput.instructions,
      enabledSkills: ["alpha", "zulu"],
    });
    const deleting = runtime.deleteBot(writer.id);
    expect((await runtime.listBots({ lean: true })).map(({ id }) => id)).toEqual([planner.id]);
    await deleting;
  });

  it("keeps bot configuration in the registry and reports each registered driver's capabilities", async () => {
    const { runtime, store, writer, claude } = await setup();
    claude.probeFailure = true;
    expect(await runtime.status()).toMatchObject({ connected: true, code: "ready" });
    expect(await runtime.harnessOptions()).toContainEqual({
      id: "claude-code",
      available: false,
      reason: "The harness probe failed.",
    });
    expect(store.managedBots.getManagedBot(writer.id)?.harness).toBe("claude-code");
    expect(await runtime.botDetail(writer.id)).toMatchObject({
      harness: "claude-code",
      ownerId: "sam",
    });
    expect(await runtime.modelOptions(writer.id)).toMatchObject({
      model: "model-1",
      providers: [{ id: "claude-code" }],
    });
    expect(await runtime.inferenceSettings(writer.id, { reasoning: "high" })).toMatchObject({
      reasoning: "high",
      speed: "normal",
      // Model One lists no reasoning metadata, so the driver's capabilities answer.
      options: { speed: ["normal"] },
    });
    await expect(runtime.inferenceSettings(writer.id, { speed: "fast" })).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(runtime.saveBot({ ...botInput, shared: true }, writer.id)).resolves.toMatchObject({
      shared: true,
    });
    await runtime.deleteBot(writer.id);
    await expect(runtime.botDetail(writer.id)).rejects.toMatchObject({
      code: "assistant_not_found",
    });
    expect((await runtime.listBots()).map(({ id }) => id)).toEqual(["planner"]);
  });

  it("signs uploads, checks size and ownership on each path, and refuses symlinks", async () => {
    const { runtime, files, planner, writer, codex } = await setup();
    const file = await runtime.upload(planner.id, {
      name: "notes.txt",
      mime: "text/plain",
      data: Buffer.from("notes"),
    });
    expect(runtime.fileBotId(file.id)).toBe(planner.id);
    const badId = `${file.id.slice(0, -1)}${file.id.endsWith("A") ? "B" : "A"}`;
    expect(runtime.fileBotId(badId)).toBeUndefined();
    await expect(runtime.download(badId, 5)).rejects.toMatchObject({ code: "file_not_found" });
    await expect(runtime.download(file.id, 5, writer.id)).rejects.toMatchObject({
      code: "file_not_found",
    });
    await expect(
      runtime.submit({ ...submission(writer.id, "cross"), attachments: [file] }),
    ).rejects.toMatchObject({ code: "file_not_found" });
    await expect(runtime.download(file.id, 4, planner.id)).rejects.toMatchObject({
      code: "file_too_large",
    });
    await expect(
      runtime.upload(planner.id, {
        name: "large.txt",
        mime: "text/plain",
        data: Buffer.alloc(MAX_UPLOAD_BYTES + 1),
      }),
    ).rejects.toMatchObject({ code: "file_too_large" });
    const downloaded = await runtime.download(file.id, 5, planner.id);
    expect(downloaded).toMatchObject({ size: 5, mime: "text/plain", name: "notes.txt" });
    expect(await new Response(downloaded.body).text()).toBe("notes");
    const sent = await runtime.submit({
      ...submission(planner.id, "attached"),
      attachments: [{ ...file, name: "untrusted.html" }],
    });
    const session = await nextSession(codex, sent.runId);
    const path = files.fileValue(file.id).path;
    expect(session.turns[0]!.attachments).toEqual([
      { id: file.id, path, name: "notes.txt", mime: "text/plain" },
    ]);
    await unlink(path);
    await writeFile(`${path}.secret`, "secret");
    await symlink(`${path}.secret`, path);
    await expect(runtime.download(file.id, 20, planner.id)).rejects.toMatchObject({
      code: "file_not_found",
    });
  });

  it("manages native routines and injects active memory and skills into session prompts", async () => {
    const { runtime, store, planner, codex } = await setup();
    expect((await runtime.capabilities(planner.id)).routines.supported).toBe(true);
    const created = await runtime.saveRoutine({
      botId: planner.id,
      name: "Daily check",
      prompt: "Summarize status.",
      schedule: "0 9 * * *",
      enabled: true,
    });
    expect(created).toMatchObject({
      botId: planner.id,
      name: "Daily check",
      schedule: "0 9 * * *",
      enabled: true,
    });
    expect(await runtime.routines(planner.id)).toMatchObject([{ id: created.id, enabled: true }]);
    await runtime.setRoutineEnabled(planner.id, created.id, false);
    expect(await runtime.routines(planner.id)).toMatchObject([{ id: created.id, enabled: false }]);
    await runtime.deleteRoutine(created.id, planner.id);
    expect(await runtime.routines(planner.id)).toEqual([]);

    const memOut = store.memory.proposeMemoryEdit(
      planner.id,
      { op: "add", kind: "user", key: "pref", content: "Nicolas prefers concise updates." },
      { origin: "learning", reason: "imported" },
    );
    if (memOut.status === "pending")
      store.memory.approve(planner.id, memOut.revision.id, "user:test");
    const skillOut = store.memory.proposeSkillEdit(
      planner.id,
      {
        op: "create",
        slug: "ops-check",
        title: "Ops Check",
        description: "Check VPS health",
        body: "# Ops",
      },
      { origin: "learning", reason: "imported" },
    );
    if (skillOut.status === "pending")
      store.memory.approve(planner.id, skillOut.revision.id, "user:test");
    const sent = await runtime.submit(submission(planner.id, "with-memory", "hi"));
    await nextSession(codex, sent.runId);
    expect(codex.opened.at(-1)?.spec.systemPrompt).toContain("Nicolas prefers concise updates.");
    expect(codex.opened.at(-1)?.spec.systemPrompt).toContain("ops-check: Ops Check.");

    // Creating and switching harnesses on a personal bot auto-selects the owner's subscription credential.
    const autoBot = await runtime.saveBot({
      ...botInput,
      name: "Auto Sub",
      harness: "claude-code",
      ownerId: "sam",
      shared: false,
    });
    expect(store.managedBots.getManagedBot(autoBot.id)).toMatchObject({
      harness: "claude-code",
      credentialId: "claude-subscription",
      provider: "anthropic",
    });
    await runtime.saveBot(
      { ...botInput, name: "Auto Sub", harness: "codex", ownerId: "sam", shared: false },
      autoBot.id,
    );
    expect(store.managedBots.getManagedBot(autoBot.id)).toMatchObject({
      harness: "codex",
      credentialId: "codex-subscription",
      provider: "openai",
    });
  });

  it("prefers household subscriptions over API keys when creating shared bots", async () => {
    const { runtime, store } = await setup();
    store.managedBots.upsertCredential({
      id: "shared-openai-key",
      label: "Shared OpenAI key",
      kind: "api_key",
      vendor: "openai",
      envVar: "OPENAI_API_KEY",
      allowedHarnesses: ["codex"],
    });
    const sharedBot = await runtime.saveBot({
      ...botInput,
      name: "Shared Sub",
      harness: "codex",
      shared: true,
    });
    expect(store.managedBots.getManagedBot(sharedBot.id)).toMatchObject({
      harness: "codex",
      shared: true,
      credentialId: "codex-subscription",
      ownerOsUser: owner,
    });
  });

  it("falls back to OpenRouter DeepSeek V4.1 Flash when the primary harness fails before streaming and cools down after quota errors", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "synthetic-openrouter-key");
    const directory = await mkdtemp(join(tmpdir(), "harness-fallback-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
    store.managedBots.upsertCredential({
      id: "agy-sub",
      label: "Antigravity sub",
      kind: "subscription",
      vendor: "google",
      ownerId: "sam",
      osUser: owner,
      allowedHarnesses: ["antigravity"],
    });
    store.managedBots.upsertCredential({
      id: "household-openrouter-key",
      label: "OpenRouter key",
      kind: "api_key",
      vendor: "openrouter",
      envVar: "OPENROUTER_API_KEY",
      allowedHarnesses: ["pi"],
    });
    let clock = 10_000;
    const antigravity = new FakeDriver("antigravity", false);
    const pi = new FakeDriver("pi", false);
    const runtime = createHarnessRuntime({
      store,
      files,
      workspaceRoot: join(directory, "sandbox"),
      drivers: { antigravity, pi },
      now: () => clock,
      fallbackCooldownMs: 60_000,
      fallback: {
        harness: "pi",
        model: "deepseek/deepseek-v4.1-flash",
        provider: "openrouter",
        credentialId: "household-openrouter-key",
      },
    });
    cleanups.push(async () => {
      await runtime.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    });

    const bot = await runtime.saveBot({
      ...botInput,
      name: "Neon Bot",
      harness: "antigravity",
      model: "gemini-4-neon",
      shared: true,
    });

    // 1. Non-quota openSession error → falls back seamlessly without triggering quota cooldown.
    antigravity.beforeOpen = async () => {
      throw new Error("socket closed unexpectedly");
    };
    const first = await runtime.submit(submission(bot.id, "fb-open", "Check weather"));
    const fallbackSession1 = await nextSession(pi, first.runId);
    expect(pi.opened.at(-1)?.spec).toMatchObject({
      model: "deepseek/deepseek-v4.1-flash",
      provider: "openrouter",
      env: { OPENROUTER_API_KEY: "synthetic-openrouter-key" },
    });
    fallbackSession1.emit({
      type: "text.delta",
      turnId: first.runId!,
      delta: "Sunny via fallback",
    });
    fallbackSession1.emit({
      type: "turn.completed",
      turnId: first.runId!,
      text: "Sunny via fallback",
      stopReason: "end_turn",
    });
    await vi.waitFor(async () => {
      const convo = await runtime.conversation(bot.id);
      expect(convo.messages.at(-1)?.text).toBe("Sunny via fallback");
    });

    // 2. Primary opens cleanly but emits a 429 quota turn.failed before streaming → falls back & enters cooldown.
    antigravity.beforeOpen = undefined;
    const second = await runtime.submit(submission(bot.id, "fb-fail", "Second check"));
    const primarySession = await nextSession(antigravity, second.runId);
    primarySession.emit({
      type: "reasoning.delta",
      turnId: second.runId!,
      delta: "aborted primary thought",
    });
    primarySession.emit({
      type: "turn.failed",
      turnId: second.runId!,
      message: "RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
    });
    const fallbackSession2 = await nextSession(pi, second.runId);
    fallbackSession2.emit({
      type: "text.delta",
      turnId: second.runId!,
      delta: "Recovered via DeepSeek",
    });
    fallbackSession2.emit({
      type: "turn.completed",
      turnId: second.runId!,
      text: "Recovered via DeepSeek",
      stopReason: "end_turn",
    });
    await vi.waitFor(async () => {
      const convo = await runtime.conversation(bot.id);
      const last = convo.messages.at(-1);
      expect(last?.text).toBe("Recovered via DeepSeek");
      expect(last?.reasoning).toBeUndefined();
    });

    // 3. During cooldown, the next turn routes directly to the warm fallback without retrying Antigravity,
    //    while another bot sharing the same credential still tries Antigravity normally.
    const otherBot = await runtime.saveBot({
      ...botInput,
      name: "Other Neon",
      harness: "antigravity",
      model: "gemini-4-neon",
      shared: true,
    });
    const openedBeforeCooldown = antigravity.opened.length;
    clock += 10_000;
    const otherTurn = await runtime.submit(submission(otherBot.id, "fb-other", "Other check"));
    const otherPrimary = await nextSession(antigravity, otherTurn.runId);
    expect(antigravity.opened.length).toBe(openedBeforeCooldown + 1);
    otherPrimary.emit({
      type: "turn.completed",
      turnId: otherTurn.runId!,
      text: "Other bot stayed on Antigravity",
      stopReason: "end_turn",
    });

    const third = await runtime.submit(submission(bot.id, "fb-cooldown", "Third check"));
    const fallbackSession3 = await nextSession(pi, third.runId);
    expect(antigravity.opened.length).toBe(openedBeforeCooldown + 1);
    expect(fallbackSession3).toBe(fallbackSession2);
    fallbackSession3.emit({
      type: "turn.completed",
      turnId: third.runId!,
      text: "Direct via warm fallback",
      stopReason: "end_turn",
    });
    await vi.waitFor(async () => {
      const convo = await runtime.conversation(bot.id);
      expect(convo.messages.at(-1)?.text).toBe("Direct via warm fallback");
    });

    // 4. Once cooldown expires, the runtime tries Antigravity again automatically.
    clock += 60_000;
    const fourth = await runtime.submit(submission(bot.id, "fb-recover", "Fourth check"));
    const recoveredPrimary = await nextSession(antigravity, fourth.runId);
    expect(antigravity.opened.length).toBe(openedBeforeCooldown + 2);
    recoveredPrimary.emit({
      type: "turn.completed",
      turnId: fourth.runId!,
      text: "Back on Antigravity",
      stopReason: "end_turn",
    });
    await vi.waitFor(async () => {
      const convo = await runtime.conversation(bot.id);
      expect(convo.messages.at(-1)?.text).toBe("Back on Antigravity");
    });
  });

  it("falls back automatically when real Antigravity ACP returns an inline ⚠ RESOURCE_EXHAUSTED banner", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "synthetic-openrouter-key");
    const directory = await mkdtemp(join(tmpdir(), "harness-agy-inline-fb-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    store.accounts.user({ id: "kim", name: "Kim", email: "kim@example.net" });
    store.accounts.user({ id: "nic", name: "Nic", email: "nic@example.net" });
    store.managedBots.upsertCredential({
      id: "nic-agy-sub",
      label: "Antigravity sub",
      kind: "subscription",
      vendor: "google",
      ownerId: "nic",
      osUser: owner,
      allowedHarnesses: ["antigravity"],
    });
    store.managedBots.upsertCredential({
      id: "household-openrouter-key",
      label: "OpenRouter key",
      kind: "api_key",
      vendor: "openrouter",
      envVar: "OPENROUTER_API_KEY",
      allowedHarnesses: ["pi"],
    });
    const antigravity = createAntigravityDriver({
      command: process.execPath,
      args: [
        fileURLToPath(new URL("../fixtures/harness/antigravity-mock-acp.mjs", import.meta.url)),
      ],
      geminiDir: join(directory, "gemini"),
    });
    const pi = new FakeDriver("pi", false);
    const runtime = createHarnessRuntime({
      store,
      files,
      workspaceRoot: join(directory, "sandbox"),
      drivers: { antigravity, pi },
      fallback: {
        harness: "pi",
        model: "deepseek/deepseek-v4.1-flash",
        provider: "openrouter",
        credentialId: "household-openrouter-key",
      },
    });
    cleanups.push(async () => {
      await runtime.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    });

    const bot = await runtime.saveBot({
      ...botInput,
      name: "Kim Thunder",
      harness: "antigravity",
      model: "gemini-4-neon",
      shared: true,
    });

    const sent = await runtime.submit({
      ...submission(bot.id, "kim-429", "InlineQuotaError"),
      senderId: "kim",
    });
    const fallbackSession = await nextSession(pi, sent.runId);
    fallbackSession.emit({
      type: "text.delta",
      turnId: sent.runId!,
      delta: "Here is the comparison.",
    });
    fallbackSession.emit({
      type: "turn.completed",
      turnId: sent.runId!,
      text: "Here is the comparison.",
      stopReason: "end_turn",
    });
    await vi.waitFor(async () => {
      const convo = await runtime.conversation(bot.id);
      expect(convo.messages.at(-1)?.text).toBe("Here is the comparison.");
      expect(convo.messages.some((msg) => msg.text.includes("RESOURCE_EXHAUSTED"))).toBe(false);
    });
  });

  it("exposes liveVoice, realtimeSession, transcribeVoice, and synthesizeVoice when a voice delegate is wired", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-voice-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
    store.managedBots.upsertCredential({
      id: "codex-sub",
      label: "Codex sub",
      kind: "subscription",
      vendor: "openai",
      ownerId: "sam",
      osUser: owner,
      allowedHarnesses: ["codex"],
    });
    const codex = new FakeDriver("codex", true);
    const runtime = createHarnessRuntime({
      store,
      files,
      workspaceRoot: join(directory, "sandbox"),
      drivers: { codex },
      voice: {
        liveVoice: async () => ({ supported: true }),
        realtimeSession: async (input) => ({
          clientSecret: "ek_test_secret_123",
          expiresAt: 1_900_000_000,
          model: "gpt-realtime-2.1",
          voice: input.voice,
        }),
        transcribeVoice: async () => ({ text: "hello voice", provider: "openai" }),
        synthesizeVoice: async (_botId, _text, chosen) => ({
          data: Buffer.from(`audio:${chosen ?? "default"}`),
          mime: "audio/mpeg",
          provider: "openai",
        }),
      },
    });
    cleanups.push(async () => {
      await runtime.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    });

    const bot = await runtime.saveBot({
      ...botInput,
      name: "Voice Bot",
      harness: "codex",
      shared: true,
    });
    store.presentations.saveVoice(bot.id, "cedar");
    expect((await runtime.capabilities(bot.id)).liveVoice).toEqual({ supported: true });
    expect(
      await runtime.realtimeSession!({ voice: "cedar", instructions: "Speak", tools: [] }),
    ).toMatchObject({ clientSecret: "ek_test_secret_123", voice: "cedar" });
    expect(
      await runtime.transcribeVoice!(bot.id, { mime: "audio/webm", data: Buffer.from("abc") }),
    ).toEqual({ text: "hello voice", provider: "openai" });
    expect(await runtime.synthesizeVoice!(bot.id, "Hi there")).toMatchObject({
      mime: "audio/mpeg",
      data: Buffer.from("audio:cedar"),
    });
  });

  it("notifies followTurns on turn start, tools, and steer, and gates canonicalSubmit on idle steering-capable bots", async () => {
    const { runtime, planner, writer, codex } = await setup();
    // Idle steering-capable bot returns true; non-steering bot always returns false.
    expect(await runtime.canonicalSubmit(planner.id)).toBe(true);
    expect(await runtime.canonicalSubmit(writer.id)).toBe(false);
    expect(await runtime.canonicalSubmit("missing-bot")).toBe(false);
    expect(await runtime.canonicalSubmit()).toBe(false);

    const restored = vi.fn();
    const unfollow = runtime.followTurns(planner.id, restored);

    const sent = await runtime.submit(submission(planner.id, "follow-1", "Run tools"));
    // Turn start notified followers immediately.
    expect(restored).toHaveBeenCalledTimes(1);
    // While busy, canonicalSubmit returns false so conversation-routes steers through runtime.steer.
    expect(await runtime.canonicalSubmit(planner.id)).toBe(false);

    const session = await nextSession(codex, sent.runId);
    const turnId = sent.runId!;

    // Streaming text deltas do not fire followTurns (they use watch "inflight").
    session.emit({ type: "text.delta", turnId, delta: "Working..." });
    expect(restored).toHaveBeenCalledTimes(1);

    // tool.started and tool.completed fire followTurns immediately.
    session.emit({ type: "tool.started", turnId, callId: "t1", name: "lookup", arguments: "{}" });
    expect(restored).toHaveBeenCalledTimes(2);
    session.emit({ type: "tool.completed", turnId, callId: "t1", name: "lookup", output: "ok" });
    expect(restored).toHaveBeenCalledTimes(3);

    // Steering fires followTurns immediately.
    await runtime.steer(submission(planner.id, "follow-steer", "Also check fences"));
    expect(restored).toHaveBeenCalledTimes(4);

    // question.asked intentionally forces a conversation refetch without firing followTurns.
    session.emit({
      type: "question.asked",
      turnId,
      requestId: "q1",
      prompt: "Proceed?",
      questions: [],
    });
    expect(restored).toHaveBeenCalledTimes(4);

    const question = (await runtime.conversation(planner.id, { history: false })).attention![0];
    await runtime.answerRequest(planner.id, question!.id, {});
    session.emit({ type: "turn.completed", turnId, text: "Done" });
    expect(await runtime.canonicalSubmit(planner.id)).toBe(true);

    unfollow();
    await runtime.submit(submission(planner.id, "follow-2", "After unfollow"));
    expect(restored).toHaveBeenCalledTimes(4);
  });

  it("reaps idle sessions by TTL, enforces maxIdleSessions LRU without touching active turns, and supports warmSession", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-lifecycle-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
    store.managedBots.upsertCredential({
      id: "codex-sub",
      label: "Codex sub",
      kind: "subscription",
      vendor: "openai",
      ownerId: "sam",
      osUser: owner,
      allowedHarnesses: ["codex"],
    });
    let clock = 10_000;
    const codex = new FakeDriver("codex", true);
    const runtime = createHarnessRuntime({
      store,
      files,
      workspaceRoot: join(directory, "sandbox"),
      drivers: { codex },
      idleSessionTtlMs: 80,
      maxIdleSessions: 2,
      now: () => clock,
    });
    cleanups.push(async () => {
      await runtime.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    });

    const mkBot = (name: string) =>
      runtime.saveBot({
        ...botInput,
        name,
        harness: "codex",
        ownerId: "sam",
        credentialId: "codex-sub",
      });
    const botA = await mkBot("Alpha");
    const botB = await mkBot("Beta");
    const botC = await mkBot("Gamma");

    // warmSession pre-warms botA so the first turn reuses the already-open session.
    await runtime.warmSession(botA.id);
    expect(codex.opened).toHaveLength(1);
    const warmedA = codex.opened[0]!.session;
    const turnA = await runtime.submit(submission(botA.id, "warm-a", "Hi A"));
    const sessionA = await nextSession(codex, turnA.runId);
    expect(sessionA).toBe(warmedA);

    // warmSession on an active turn must not disturb or replace it.
    await runtime.warmSession(botA.id);
    expect(codex.opened).toHaveLength(1);
    expect(sessionA.closed).toBe(false);

    // Finish botA (idle at t=10_000), then warm botB (idle at t=10_010) and botC (idle at t=10_020).
    // With maxIdleSessions=2, botA (oldest idle) is evicted while botB and botC remain warm.
    sessionA.emit({ type: "turn.completed", turnId: turnA.runId! });
    clock += 10;
    await runtime.warmSession(botB.id);
    const sessionB = codex.opened[1]!.session;
    clock += 10;
    await runtime.warmSession(botC.id);
    const sessionC = codex.opened[2]!.session;
    await vi.waitFor(() => expect(sessionA.closed).toBe(true));
    expect(sessionB.closed).toBe(false);
    expect(sessionC.closed).toBe(false);

    // Start an active turn on botB, then advance clock past idleSessionTtlMs and wait for the reaper timer.
    // Active botB must NOT be reaped; idle botC MUST be reaped.
    const turnB = await runtime.submit(submission(botB.id, "active-b", "Stay alive"));
    await nextSession(codex, turnB.runId);
    clock += 100;
    await vi.waitFor(() => expect(sessionC.closed).toBe(true));
    expect(sessionB.closed).toBe(false);
    sessionB.emit({ type: "turn.completed", turnId: turnB.runId! });
  });

  it("memoizes setfacl grants per workspace cwd/user and clears them on deleteBot", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-acl-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
    const otherUser = owner === "alice" ? "bob" : "alice";
    store.managedBots.upsertCredential({
      id: "other-sub",
      label: "Other sub",
      kind: "subscription",
      vendor: "openai",
      ownerId: "sam",
      osUser: otherUser,
      allowedHarnesses: ["codex"],
    });
    const aclCalls: { path: string; user: string; permissions: string }[] = [];
    const codex = new FakeDriver("codex", true);
    const runtime = createHarnessRuntime({
      store,
      files,
      workspaceRoot: join(directory, "sandbox"),
      drivers: { codex },
      grantAcl: async (path, user, permissions) => {
        aclCalls.push({ path, user, permissions });
      },
    });
    cleanups.push(async () => {
      await runtime.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    });

    const bot = await runtime.saveBot({
      ...botInput,
      name: "Isolated",
      harness: "codex",
      ownerId: "sam",
      ownerOsUser: otherUser,
      credentialId: "other-sub",
    });

    const first = await runtime.submit(submission(bot.id, "acl-1", "First"));
    const session = await nextSession(codex, first.runId);
    expect(aclCalls).toHaveLength(4);
    session.emit({ type: "turn.completed", turnId: first.runId! });

    // Second turn on the same bot reuses the memoized ACL grant without calling setfacl again.
    const second = await runtime.submit(submission(bot.id, "acl-2", "Second"));
    await vi.waitFor(() => expect(session.turns).toHaveLength(2));
    expect(aclCalls).toHaveLength(4);
    session.emit({ type: "turn.completed", turnId: second.runId! });

    // Deleting and recreating the bot clears the memoized ACL so setfacl runs again on the fresh directory.
    await runtime.deleteBot(bot.id);
    const recreated = await runtime.saveBot({
      ...botInput,
      name: "Isolated",
      harness: "codex",
      ownerId: "sam",
      ownerOsUser: otherUser,
      credentialId: "other-sub",
    });
    const third = await runtime.submit(submission(recreated.id, "acl-3", "Third"));
    const recreatedSession = await nextSession(codex, third.runId);
    expect(aclCalls).toHaveLength(8);
    recreatedSession.emit({ type: "turn.completed", turnId: third.runId! });

    // Deleting and recreating the workspace directory outside deleteBot changes its inode, so setfacl re-runs.
    const botCwd = join(directory, "sandbox", "workspaces", recreated.id, `owner-${otherUser}`);
    await rename(botCwd, `${botCwd}.old`);
    const fourth = await runtime.submit(submission(recreated.id, "acl-4", "Fourth"));
    await vi.waitFor(() => expect(recreatedSession.turns).toHaveLength(2));
    expect(aclCalls).toHaveLength(12);
    recreatedSession.emit({ type: "turn.completed", turnId: fourth.runId! });
  });

  it("isolates pooled group sessions per room, falls back cleanly on concurrent turns, and closes all room slots on deleteBot", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "synthetic-openrouter-key");
    const directory = await mkdtemp(join(tmpdir(), "harness-group-rooms-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
    store.managedBots.upsertCredential({
      id: "codex-sub",
      label: "Codex sub",
      kind: "subscription",
      vendor: "openai",
      ownerId: "sam",
      osUser: owner,
      allowedHarnesses: ["codex"],
    });
    store.managedBots.upsertCredential({
      id: "openrouter-key",
      label: "OpenRouter key",
      kind: "api_key",
      vendor: "openrouter",
      envVar: "OPENROUTER_API_KEY",
      allowedHarnesses: ["pi"],
    });
    const codex = new FakeDriver("codex", true);
    const pi = new FakeDriver("pi", false);
    const runtime = createHarnessRuntime({
      store,
      files,
      workspaceRoot: join(directory, "sandbox"),
      drivers: { codex, pi },
      groupSessionIdleTtlMs: 60_000,
      fallback: {
        harness: "pi",
        model: "deepseek/deepseek-v4.1-flash",
        provider: "openrouter",
        credentialId: "openrouter-key",
      },
    });
    cleanups.push(async () => {
      await runtime.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    });

    const alpha = await runtime.saveBot({
      ...botInput,
      name: "Alpha",
      harness: "codex",
      shared: true,
      ownerId: "sam",
      credentialId: "codex-sub",
    });
    const beta = await runtime.saveBot({
      ...botInput,
      name: "Beta",
      harness: "codex",
      shared: true,
      ownerId: "sam",
      credentialId: "codex-sub",
    });
    const members = [
      { member_id: alpha.id, profile: alpha.id, handle: alpha.id, display_name: alpha.name },
      { member_id: beta.id, profile: beta.id, handle: beta.id, display_name: beta.name },
    ];
    for (const [roomId, name] of [
      ["room-a", "Room A"],
      ["room-b", "Room B"],
    ] as const) {
      await runtime.groupRequest({
        operation: "create",
        roomId,
        name,
        actorId: "sam",
        members,
      });
    }

    const completeTurn = async (
      session: FakeSession,
      index: number,
      text: string,
      roomId: string,
    ) => {
      await vi.waitFor(() => expect(session.turns.length).toBeGreaterThan(index));
      session.emit({
        type: "turn.completed",
        turnId: session.turns[index]!.turnId,
        text,
        stopReason: "end_turn",
      });
      await vi.waitFor(async () => {
        const state = await runtime.groupRequest({ operation: "state", roomId });
        expect("driver_status" in state && state.driver_status?.running).toBe(false);
      });
    };

    // 1. Alpha taking turns in Room A and Room B opens separate sessions (no cross-room bleed).
    await runtime.groupRequest({
      operation: "send",
      roomId: "room-a",
      requestId: "room-a-1",
      threadId: "thread-a-1",
      text: "Hello room A",
      actorId: "sam",
      actorName: "Sam",
    });
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const roomAAlpha = codex.opened[0]!.session;
    await completeTurn(roomAAlpha, 0, "Reply A1", "room-a");

    await runtime.groupRequest({
      operation: "send",
      roomId: "room-b",
      requestId: "room-b-1",
      threadId: "thread-b-1",
      text: "Hello room B",
      actorId: "sam",
      actorName: "Sam",
    });
    await vi.waitFor(() => expect(codex.opened).toHaveLength(2));
    const roomBAlpha = codex.opened[1]!.session;
    expect(roomBAlpha).not.toBe(roomAAlpha);
    await completeTurn(roomBAlpha, 0, "Reply B1", "room-b");

    // Consecutive turns in Room A reuse Room A's warm session.
    await runtime.groupRequest({
      operation: "send",
      roomId: "room-a",
      requestId: "room-a-2",
      threadId: "thread-a-2",
      text: "Follow up in A",
      actorId: "sam",
      actorName: "Sam",
    });
    await completeTurn(roomAAlpha, 1, "Reply A2", "room-a");
    expect(codex.opened).toHaveLength(2);

    // Beta also opens its own pooled slot in Room A so we can prove deleteBot(alpha) leaves beta open.
    await runtime.groupRequest({
      operation: "send",
      roomId: "room-a",
      requestId: "room-a-beta",
      threadId: "thread-a-beta",
      text: "@beta check status",
      actorId: "sam",
      actorName: "Sam",
    });
    await vi.waitFor(() => expect(codex.opened).toHaveLength(3));
    const roomABeta = codex.opened[2]!.session;
    await completeTurn(roomABeta, 0, "Beta ready", "room-a");

    // 2. Concurrent turn on the same roomId + botId falls back cleanly to one-shot on primary driver
    //    without throwing or triggering the fallback harness.
    let releaseFirstOpen!: () => void;
    let firstOpenStarted!: () => void;
    const firstOpenGate = new Promise<void>((resolve) => {
      releaseFirstOpen = resolve;
    });
    const started = new Promise<void>((resolve) => {
      firstOpenStarted = resolve;
    });
    let blockedOnce = false;
    // Force a fresh open in room-c so the pooled slot is actively opening while a second turn arrives.
    await runtime.groupRequest({
      operation: "create",
      roomId: "room-c",
      name: "Room C",
      actorId: "sam",
      members,
    });
    codex.beforeOpen = async () => {
      if (!blockedOnce) {
        blockedOnce = true;
        firstOpenStarted();
        await firstOpenGate;
      }
    };
    await runtime.groupRequest({
      operation: "send",
      roomId: "room-c",
      requestId: "room-c-1",
      threadId: "thread-c-1",
      text: "First in C",
      actorId: "sam",
      actorName: "Sam",
    });
    await started;
    // Stop Room C so GroupCoordinator accepts a new turn while Turn 1 still holds group:room-c:alpha.
    await runtime.groupRequest({
      operation: "stop",
      roomId: "room-c",
      requestId: "room-c-stop",
    });
    await runtime.groupRequest({
      operation: "send",
      roomId: "room-c",
      requestId: "room-c-2",
      threadId: "thread-c-2",
      text: "Concurrent in C",
      actorId: "sam",
      actorName: "Sam",
    });
    // Turn 2 runs one-shot on primary codex (not fallback pi!) and closes its one-shot session on completion.
    await vi.waitFor(() => expect(codex.opened).toHaveLength(4));
    const oneShotSession = codex.opened[3]!.session;
    expect(pi.opened).toHaveLength(0);
    await completeTurn(oneShotSession, 0, "One-shot reply", "room-c");
    expect(oneShotSession.closed).toBe(true);
    expect(pi.opened).toHaveLength(0);
    // Unblock Turn 1 so it retires cleanly.
    releaseFirstOpen();
    codex.beforeOpen = undefined;
    await vi.waitFor(() => expect(codex.opened).toHaveLength(5));
    await vi.waitFor(() => expect(codex.opened[4]!.session.closed).toBe(true));

    // 3. deleteBot(alpha.id) closes ALL pooled group slots for alpha across rooms, leaving beta open.
    expect(roomAAlpha.closed).toBe(false);
    expect(roomBAlpha.closed).toBe(false);
    expect(roomABeta.closed).toBe(false);
    await runtime.deleteBot(alpha.id);
    expect(roomAAlpha.closed).toBe(true);
    expect(roomBAlpha.closed).toBe(true);
    expect(roomABeta.closed).toBe(false);
  });

  it("reuses pooled group sessions across rounds and retires them on stop or deleteBot", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-group-pool-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
    store.managedBots.upsertCredential({
      id: "codex-sub",
      label: "Codex sub",
      kind: "subscription",
      vendor: "openai",
      ownerId: "sam",
      osUser: owner,
      allowedHarnesses: ["codex"],
    });
    const codex = new FakeDriver("codex", true);
    const runtime = createHarnessRuntime({
      store,
      files,
      workspaceRoot: join(directory, "sandbox"),
      drivers: { codex },
      groupSessionIdleTtlMs: 60_000,
    });
    cleanups.push(async () => {
      await runtime.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    });

    const alpha = await runtime.saveBot({
      ...botInput,
      name: "Alpha",
      harness: "codex",
      shared: true,
      ownerId: "sam",
      credentialId: "codex-sub",
    });
    const beta = await runtime.saveBot({
      ...botInput,
      name: "Beta",
      harness: "codex",
      shared: true,
      ownerId: "sam",
      credentialId: "codex-sub",
    });

    await runtime.groupRequest({
      operation: "create",
      roomId: "ranch-room",
      name: "Ranch Room",
      actorId: "sam",
      members: [
        { member_id: alpha.id, profile: alpha.id, handle: alpha.id, display_name: alpha.name },
        { member_id: beta.id, profile: beta.id, handle: beta.id, display_name: beta.name },
      ],
    });

    // Round 1 opens a pooled group session for alpha.
    await runtime.groupRequest({
      operation: "send",
      roomId: "ranch-room",
      requestId: "grp-1",
      threadId: "thread-1",
      text: "Check the barn",
      actorId: "sam",
      actorName: "Sam",
    });
    await vi.waitFor(() => expect(codex.opened).toHaveLength(1));
    const pooled = codex.opened[0]!.session;
    await vi.waitFor(() => expect(pooled.turns).toHaveLength(1));
    pooled.emit({
      type: "turn.completed",
      turnId: pooled.turns[0]!.turnId,
      text: "Barn looks fine.",
      stopReason: "end_turn",
    });
    await vi.waitFor(async () => {
      const state = await runtime.groupRequest({ operation: "state", roomId: "ranch-room" });
      expect("driver_status" in state && state.driver_status?.running).toBe(false);
    });
    expect(pooled.closed).toBe(false);

    // Round 2 reuses the exact same pooled group session without spawning a second process.
    await runtime.groupRequest({
      operation: "send",
      roomId: "ranch-room",
      requestId: "grp-2",
      threadId: "thread-2",
      text: "Check the fence",
      actorId: "sam",
      actorName: "Sam",
    });
    await vi.waitFor(() => expect(pooled.turns).toHaveLength(2));
    expect(codex.opened).toHaveLength(1);

    // Stopping the room interrupts and retires the pooled group session cleanly.
    await runtime.groupRequest({
      operation: "stop",
      roomId: "ranch-room",
      requestId: "grp-stop",
    });
    await vi.waitFor(() => expect(pooled.closed).toBe(true));
    expect(pooled.interrupts).toHaveLength(1);
  });
});

/** A driver whose catalog carries per-model reasoning and speed metadata, with a cache to invalidate. */
class CatalogDriver extends FakeDriver {
  readonly listed: (string | undefined)[] = [];
  readonly invalidated: (string | undefined)[] = [];
  authenticated = true;
  slow = false;

  override async listModels(ctx?: { cacheKey?: string }): Promise<ModelProvider[]> {
    this.listed.push(ctx?.cacheKey);
    if (this.slow) await new Promise(() => {});
    return [
      {
        id: this.id,
        name: this.displayName,
        authenticated: this.authenticated,
        models: [
          {
            id: "deep",
            name: "Deep Model",
            available: this.authenticated,
            reasoning: { levels: ["low", "high"], default: "low" },
            speeds: { tiers: ["normal", "fast"], default: "normal" },
          },
          {
            id: "quick",
            name: "Quick Model",
            available: this.authenticated,
            reasoning: { levels: ["medium"], default: "medium" },
            speeds: { tiers: ["normal"] },
          },
        ],
      },
    ];
  }

  invalidateModels(cacheKey?: string) {
    this.invalidated.push(cacheKey);
  }
}

describe("native harness provider accounts", () => {
  async function accounts(options: { now?: () => number } = {}) {
    const directory = await mkdtemp(join(tmpdir(), "harness-accounts-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.net" });
    const codex = new CatalogDriver("codex", true);
    const claude = new CatalogDriver("claude-code", false);
    const runtime = createHarnessRuntime({
      store,
      files,
      workspaceRoot: join(directory, "sandbox"),
      drivers: { codex, "claude-code": claude },
      ...options,
    });
    cleanups.push(async () => {
      await runtime.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    });
    return { runtime, store, codex, claude, directory };
  }

  const signIn = (id: string, useHostHome: boolean, ownerId = "sam") => ({
    id,
    label: id,
    kind: "subscription" as const,
    source: "cli_login" as const,
    vendor: "openai" as const,
    ownerId,
    useHostHome,
    allowedHarnesses: ["codex" as const],
  });

  it("runs an isolated sign-in in its own private Codex home and strips host keys that would flip billing", async () => {
    const { runtime, store, codex, directory } = await accounts();
    vi.stubEnv("OPENAI_API_KEY", "host-key");
    store.managedBots.upsertCredential(signIn("acct-isolated", false));
    const bot = await runtime.saveBot({
      ...botInput,
      harness: "codex",
      ownerId: "sam",
    });
    expect(store.managedBots.getManagedBot(bot.id)).toMatchObject({
      credentialId: "acct-isolated",
      ownerOsUser: "",
    });
    // An integration's OpenAI key must not re-add the variable the sign-in strips.
    store.secrets.setSecret(
      { kind: "bot", id: bot.id },
      "integration_key:openai",
      "integration-openai",
      "sam",
    );
    store.secrets.setSecret(
      { kind: "bot", id: bot.id },
      "integration_key:xai",
      "integration-xai",
      "sam",
    );
    const sent = await runtime.submit(submission(bot.id, "isolated"));
    await nextSession(codex, sent.runId);
    const home = join(directory, "sandbox", "auth", "acct-isolated", "codex");
    const { spec } = codex.opened.at(-1)!;
    expect(spec.env).toEqual({
      CODEX_HOME: expect.stringMatching(/auth\/acct-isolated\/codex$/),
      XAI_API_KEY: "integration-xai",
    });
    expect(spec.unsetEnv).toEqual([
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "OPENAI_BASE_URL",
      "CODEX_HOME",
    ]);
    expect(spec.cwd).not.toContain(join("sandbox", "auth"));
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    expect((await stat(join(home, ".."))).mode & 0o777).toBe(0o700);
  });

  it("reuses the host CLI login without an auth home and still strips host API keys", async () => {
    const { runtime, store, codex } = await accounts();
    store.managedBots.upsertCredential(signIn("acct-host", true));
    const bot = await runtime.saveBot({
      ...botInput,
      harness: "codex",
      ownerId: "sam",
    });
    const sent = await runtime.submit(submission(bot.id, "host"));
    await nextSession(codex, sent.runId);
    const { spec } = codex.opened.at(-1)!;
    expect(spec.env).toBeUndefined();
    expect(spec.unsetEnv).toEqual(["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"]);
  });

  it("passes a stored key from the owner's vault scope only to that owner's personal assistant", async () => {
    const { runtime, store, codex } = await accounts();
    store.managedBots.upsertCredential({
      id: "acct-key",
      label: "Sam's OpenAI key",
      kind: "api_key",
      source: "stored_key",
      vendor: "openai",
      ownerId: "sam",
      allowedHarnesses: ["codex"],
    });
    store.secrets.setSecret(
      { kind: "owner", id: "sam" },
      "provider_key:acct-key",
      "sk-sam-stored",
      "sam",
    );
    const bot = await runtime.saveBot({
      ...botInput,
      harness: "codex",
      ownerId: "sam",
    });
    const sent = await runtime.submit(submission(bot.id, "stored"));
    await nextSession(codex, sent.runId);
    expect(codex.opened.at(-1)!.spec).toMatchObject({
      env: { OPENAI_API_KEY: "sk-sam-stored" },
      unsetEnv: [],
    });
    // Assistants never read a provider key through vault tools.
    expect(
      await store.secrets.getSecret(
        { botId: bot.id, ownerId: "sam", shared: false },
        "provider_key:acct-key",
      ),
    ).toBeUndefined();
    await expect(
      runtime.saveBot({
        ...botInput,
        name: "Ada bot",
        harness: "codex",
        ownerId: "ada",
        credentialId: "acct-key",
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "Choose a household API key, or a personal key owned by this assistant's owner.",
    });
    await expect(
      runtime.saveBot({
        ...botInput,
        name: "Family",
        harness: "codex",
        shared: true,
        credentialId: "acct-key",
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("asks for an account when none can serve the harness, and honors an explicit choice", async () => {
    const { runtime, store } = await accounts();
    await expect(
      runtime.saveBot({ ...botInput, harness: "claude-code", ownerId: "sam" }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "credential_required",
      message: "Connect a claude-code account to use this harness.",
    });
    store.managedBots.upsertCredential(signIn("acct-a", false));
    store.managedBots.upsertCredential({
      ...signIn("acct-b", false),
      lastState: "connected",
    });
    // Of two sign-ins, the one last seen healthy wins; an explicit choice wins over both.
    const picked = await runtime.saveBot({
      ...botInput,
      harness: "codex",
      ownerId: "sam",
    });
    expect(store.managedBots.getManagedBot(picked.id)?.credentialId).toBe("acct-b");
    const chosen = await runtime.saveBot({
      ...botInput,
      name: "Chosen",
      harness: "codex",
      ownerId: "sam",
      credentialId: "acct-a",
    });
    expect(store.managedBots.getManagedBot(chosen.id)?.credentialId).toBe("acct-a");
    await expect(
      runtime.saveBot({
        ...botInput,
        name: "Gone",
        harness: "codex",
        ownerId: "sam",
        credentialId: "missing",
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "Choose a provider account that still exists.",
    });
    // Another member's sign-in cannot run a personal assistant.
    store.managedBots.upsertCredential(signIn("acct-ada", false, "ada"));
    await expect(
      runtime.saveBot({
        ...botInput,
        name: "Borrowed",
        harness: "codex",
        ownerId: "sam",
        credentialId: "acct-ada",
      }),
    ).rejects.toMatchObject({
      message: "Choose a subscription credential owned by this bot's owner.",
    });
    // A shared household assistant may run on any member's subscription.
    const family = await runtime.saveBot({
      ...botInput,
      name: "Family",
      harness: "codex",
      shared: true,
      credentialId: "acct-ada",
    });
    expect(store.managedBots.getManagedBot(family.id)?.credentialId).toBe("acct-ada");
  });

  it("lists every harness with its connection, offering setup where no account exists yet", async () => {
    const { runtime, store, codex, claude } = await accounts();
    store.managedBots.upsertCredential({
      ...signIn("acct-codex", false),
      accountLabel: "sam@example.net",
    });
    const catalog = await runtime.modelOptions(undefined, {
      scope: "all",
      userId: "sam",
    });
    expect(catalog.providers).toMatchObject([
      {
        id: "codex",
        harness: "codex",
        authenticated: true,
        connection: {
          state: "connected",
          accountId: "acct-codex",
          accountLabel: "sam@example.net",
        },
        models: [
          { id: "deep", available: true },
          { id: "quick", available: true },
        ],
      },
      {
        id: "claude-code",
        harness: "claude-code",
        authenticated: false,
        connection: {
          state: "needs_account",
          sources: ["cli_login", "stored_key", "host_env"],
        },
        // The host default answers a preview, never as usable models.
        models: [
          { id: "deep", available: false },
          { id: "quick", available: false },
        ],
      },
    ]);
    expect(codex.listed).toEqual(["acct-codex"]);
    expect(claude.listed).toEqual([undefined]);
    // Ada sees no account of Sam's.
    const ada = await runtime.modelOptions(undefined, {
      scope: "all",
      userId: "ada",
    });
    expect(ada.providers[0]).toMatchObject({
      connection: { state: "needs_account" },
    });
    codex.authenticated = false;
    const signedOut = await runtime.modelOptions(undefined, {
      scope: "all",
      userId: "sam",
    });
    expect(signedOut.providers[0]).toMatchObject({
      connection: { state: "signed_out", accountId: "acct-codex" },
    });
  });

  it("shows an assistant's own account for its harness in the all-harness picker", async () => {
    const { runtime, store } = await accounts();
    store.managedBots.upsertCredential({
      ...signIn("acct-healthy", false),
      lastState: "connected",
    });
    store.managedBots.upsertCredential(signIn("acct-chosen", false));
    const bot = await runtime.saveBot({
      ...botInput,
      model: "deep",
      harness: "codex",
      ownerId: "sam",
      credentialId: "acct-chosen",
    });
    const catalog = await runtime.modelOptions(bot.id, { scope: "all" });
    expect(catalog).toMatchObject({ harness: "codex", credentialId: "acct-chosen", model: "deep" });
    expect(catalog.providers[0]).toMatchObject({
      harness: "codex",
      connection: { accountId: "acct-chosen" },
    });
    // Without an assistant, the healthiest account answers.
    const person = await runtime.modelOptions(undefined, { scope: "all", userId: "sam" });
    expect(person.providers[0]).toMatchObject({ connection: { accountId: "acct-healthy" } });
  });

  it("bounds a slow harness in the all-harness picker and marks an uninstalled one unavailable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { runtime, codex, claude } = await accounts();
      claude.probeFailure = true;
      codex.slow = true;
      const listing = runtime.modelOptions(undefined, {
        scope: "all",
        userId: "sam",
      });
      await vi.advanceTimersByTimeAsync(4_000);
      const catalog = await listing;
      expect(catalog.providers).toMatchObject([
        {
          harness: "codex",
          connection: {
            state: "unavailable",
            reason: expect.stringContaining("still loading"),
          },
          models: [],
        },
        {
          harness: "claude-code",
          connection: {
            state: "unavailable",
            reason: "The harness probe failed.",
          },
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers one harness for a pending switch and throttles manual refreshes per account", async () => {
    let clock = 100_000;
    const { runtime, store, codex } = await accounts({ now: () => clock });
    store.managedBots.upsertCredential(signIn("acct-codex", false));
    store.managedBots.upsertCredential({
      ...signIn("acct-claude", false),
      vendor: "anthropic",
      allowedHarnesses: ["claude-code"],
    });
    const writer = await runtime.saveBot({
      ...botInput,
      name: "Writer",
      harness: "claude-code",
      ownerId: "sam",
    });
    const preview = await runtime.modelOptions(writer.id, { harness: "codex" });
    expect(preview).toMatchObject({
      harness: "codex",
      credentialId: "acct-codex",
      model: "",
      providers: [{ harness: "codex", connection: { state: "connected" } }],
    });
    await expect(
      runtime.modelOptions(writer.id, {
        harness: "codex",
        credentialId: "acct-claude",
      }),
    ).rejects.toMatchObject({
      message: "Choose a provider account that supports this harness.",
    });
    await runtime.modelOptions(undefined, {
      harness: "codex",
      userId: "sam",
      refresh: true,
    });
    await runtime.modelOptions(undefined, {
      harness: "codex",
      userId: "sam",
      refresh: true,
    });
    expect(codex.invalidated).toEqual(["acct-codex"]);
    clock += 15_000;
    await runtime.modelOptions(undefined, {
      harness: "codex",
      userId: "sam",
      refresh: true,
    });
    expect(codex.invalidated).toEqual(["acct-codex", "acct-codex"]);
    // An older client asking with botId alone keeps the one-harness answer, now tagged.
    expect(await runtime.modelOptions(writer.id)).toMatchObject({
      harness: "claude-code",
      credentialId: "acct-claude",
      providers: [{ id: "claude-code", harness: "claude-code" }],
    });
  });

  it("offers each model's own inference options, refuses others by name, and clamps on a model change", async () => {
    const { runtime, store } = await accounts();
    store.managedBots.upsertCredential(signIn("acct-codex", false));
    const bot = await runtime.saveBot({
      ...botInput,
      model: "deep",
      harness: "codex",
      ownerId: "sam",
    });
    expect(await runtime.inferenceSettings(bot.id)).toMatchObject({
      options: {
        reasoning: ["low", "high"],
        speed: ["normal", "fast"],
        defaultReasoning: "low",
      },
    });
    await expect(runtime.inferenceSettings(bot.id, { reasoning: "max" })).rejects.toMatchObject({
      statusCode: 409,
      message: "Deep Model does not support max reasoning.",
    });
    expect(
      await runtime.inferenceSettings(bot.id, {
        reasoning: "high",
        speed: "fast",
      }),
    ).toMatchObject({
      reasoning: "high",
      speed: "fast",
    });
    expect(await runtime.botDetail(bot.id)).toMatchObject({
      modelName: "Deep Model",
      credential: {
        id: "acct-codex",
        label: "acct-codex",
        source: "cli_login",
        state: "connected",
      },
    });
    await runtime.saveBot(
      { ...botInput, model: "quick", harness: "codex", ownerId: "sam" },
      bot.id,
    );
    expect(store.managedBots.getManagedBot(bot.id)).toMatchObject({
      reasoning: "medium",
      speed: "normal",
    });
    // A model no catalog has listed keeps the stored values and reads its slug as a name.
    await runtime.saveBot(
      { ...botInput, model: "gpt-9-mystery", harness: "codex", ownerId: "sam" },
      bot.id,
    );
    expect(store.managedBots.getManagedBot(bot.id)).toMatchObject({
      reasoning: "medium",
    });
    expect((await runtime.listBots()).find(({ id }) => id === bot.id)?.modelName).toBe(
      formatModelSlugName("gpt-9-mystery"),
    );
  });

  it("never falls back to another member's personal API key, redacts other members' sign-ins in shared menus, honors shared preview, and clears stale ownerOsUser", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-review-fixes-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.net" });
    // Ada has a personal OpenRouter API key; fallback must never bill it.
    store.managedBots.upsertCredential({
      id: "ada-personal-pi",
      label: "Ada OpenRouter",
      kind: "api_key",
      source: "stored_key",
      vendor: "openrouter",
      ownerId: "ada",
      allowedHarnesses: ["pi"],
    });
    store.secrets.setSecret(
      { kind: "owner", id: "ada" },
      "provider_key:ada-personal-pi",
      "sk-ada-personal-pi",
      "ada",
    );
    // Ada also has a personal isolated Codex CLI sign-in.
    store.managedBots.upsertCredential({
      ...signIn("ada-codex", false, "ada"),
      accountLabel: "ada@example.net",
      lastState: "connected",
    });
    // Sam has a personal stored Codex key and a legacy OS-user Claude subscription.
    store.managedBots.upsertCredential({
      id: "sam-codex-key",
      label: "Sam OpenAI",
      kind: "api_key",
      source: "stored_key",
      vendor: "openai",
      ownerId: "sam",
      allowedHarnesses: ["codex"],
    });
    store.secrets.setSecret(
      { kind: "owner", id: "sam" },
      "provider_key:sam-codex-key",
      "sk-sam-openai",
      "sam",
    );
    store.managedBots.upsertCredential({
      id: "legacy-claude",
      label: "Legacy Claude",
      kind: "subscription",
      vendor: "anthropic",
      ownerId: "sam",
      osUser: owner,
      allowedHarnesses: ["claude-code"],
    });
    const codex = new FakeDriver("codex", false);
    const claude = new FakeDriver("claude-code", false);
    const pi = new FakeDriver("pi", false);
    const runtime = createHarnessRuntime({
      store,
      files,
      workspaceRoot: join(directory, "sandbox"),
      drivers: { codex, "claude-code": claude, pi },
      fallback: {
        harness: "pi",
        model: "deepseek/deepseek-v4.1-flash",
        provider: "openrouter",
      },
    });
    cleanups.push(async () => {
      await runtime.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    });

    // M1: Creating a shared bot without a household key does NOT silently pick Ada's isolated personal sign-in.
    await expect(
      runtime.saveBot({ ...botInput, name: "Shared Codex", harness: "codex", shared: true }),
    ).rejects.toMatchObject({ statusCode: 409, code: "credential_required" });

    // M1: When a shared bot explicitly runs on Ada's subscription, Sam's model menu redacts Ada's email and accountId.
    const family = await runtime.saveBot({
      ...botInput,
      name: "Family Codex",
      harness: "codex",
      shared: true,
      credentialId: "ada-codex",
    });
    const samMenu = await runtime.modelOptions(family.id, { scope: "all", userId: "sam" });
    expect(samMenu.providers[0]!.connection).toEqual({ state: "connected" });
    expect(JSON.stringify(samMenu)).not.toContain("ada@example.net");

    // M3: Previewing shared=true excludes Sam's personal Codex API key.
    const sharedPreview = await runtime.modelOptions(undefined, {
      scope: "all",
      userId: "sam",
      shared: true,
    });
    expect(sharedPreview.providers.find((p) => p.harness === "codex")?.connection).toMatchObject({
      state: "needs_account",
    });

    // H2: When Sam's bot hits a pre-stream failure, fallback skips Ada's personal OpenRouter API key.
    const samBot = await runtime.saveBot({
      ...botInput,
      name: "Sam Bot",
      harness: "claude-code",
      ownerId: "sam",
      shared: false,
    });
    expect(store.managedBots.getManagedBot(samBot.id)?.ownerOsUser).toBe(owner);
    codex.beforeOpen = async () => {
      throw new Error("quota exceeded");
    };
    // M6: Switching Sam's bot from legacy OS-user subscription to Sam's new stored key clears ownerOsUser.
    await runtime.saveBot(
      { ...botInput, name: "Sam Bot", harness: "codex", ownerId: "sam", shared: false },
      samBot.id,
    );
    expect(store.managedBots.getManagedBot(samBot.id)).toMatchObject({
      credentialId: "sam-codex-key",
      ownerOsUser: "",
    });
    const failed = await runtime.submit(submission(samBot.id, "trigger-fallback"));
    expect(failed.status).toBe("accepted");
    await vi.waitFor(async () => {
      const convo = await runtime.conversation(samBot.id);
      expect(convo.activity.state).toBe("failed");
    });
    // Pi fallback must NOT have been opened with Ada's personal key.
    expect(pi.opened).toHaveLength(0);
  });

  it("logs structured warnings for background maintenance, metering, and warmSession failures without disrupting turns", async () => {
    let nowMs = 1_700_000_000_000;
    const warn = vi.fn();
    const error = vi.fn();
    const info = vi.fn();
    const log = { info, warn, error };

    let failOneShot = false;
    let failWarm = false;
    const driver = new FakeDriver("codex", false);
    driver.beforeOpen = async (spec) => {
      if (failOneShot && spec.sessionKey.startsWith("maintenance-")) {
        throw new Error("maintenance model unavailable");
      }
      if (failWarm) {
        throw new Error("warm spawn boom");
      }
    };

    const directory = await mkdtemp(join(tmpdir(), "harness-runtime-log-"));
    const store = new Store(":memory:");
    const files = fileSigner(store.files.fileKeys());
    store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
    store.managedBots.upsertCredential({
      id: "codex-subscription",
      label: "Codex",
      kind: "subscription",
      vendor: "openai",
      ownerId: "sam",
      osUser: owner,
      allowedHarnesses: ["codex"],
    });
    const runtime = createHarnessRuntime({
      store,
      files,
      workspaceRoot: join(directory, "sandbox"),
      drivers: { codex: driver },
      backgroundMaintenance: true,
      now: () => nowMs,
      log,
      onTurnUsage: () => {
        throw new Error("metering hook exploded");
      },
    });
    cleanups.push(async () => {
      try {
        await runtime.close();
      } finally {
        store.close();
        await rm(directory, { recursive: true, force: true });
      }
    });
    const bot = await runtime.saveBot({
      ...botInput,
      harness: "codex",
      ownerId: "sam",
      credentialId: "codex-subscription",
    });

    // Seed enough conversational history (>= CHECKPOINT_MIN_NEW_MESSAGES) and active memory
    // so a completed turn triggers learning review, checkpoint summary, and pruning consolidation.
    const seededMessages = Array.from({ length: 20 }, (_, idx) => ({
      id: `seed-${idx}`,
      role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Message ${idx}`,
      createdAt: new Date(nowMs - (20 - idx) * 1000).toISOString(),
    }));
    store.transcripts.appendMessages(bot.id, seededMessages, "harness");
    store.memory.updateSettings(bot.id, { autoApply: true, lastPrunedAt: 1 });
    store.memory.proposeMemoryEdit(
      bot.id,
      { op: "add", kind: "memory", key: "fact.one", content: "First fact" },
      { origin: "bot", reason: "Seed fact one" },
    );
    store.memory.proposeMemoryEdit(
      bot.id,
      { op: "add", kind: "memory", key: "fact.two", content: "Second fact" },
      { origin: "bot", reason: "Seed fact two" },
    );

    // 1. Failing warmSession logs a structured warning and repeats are throttled by RepeatFilter.
    failWarm = true;
    await runtime.warmSession(bot.id);
    await runtime.warmSession(bot.id);
    const warmWarns = warn.mock.calls.filter(([ctx]) => ctx?.stage === "session.warm");
    expect(warmWarns).toHaveLength(1);
    expect(warmWarns[0]?.[0]).toMatchObject({
      botId: bot.id,
      stage: "session.warm",
      error: expect.objectContaining({ message: "warm spawn boom" }),
    });
    // After 10 minutes, RepeatFilter emits the repeated count.
    nowMs += 10 * 60_000;
    await runtime.warmSession(bot.id);
    const warmWarnsAfterWindow = warn.mock.calls.filter(([ctx]) => ctx?.stage === "session.warm");
    expect(warmWarnsAfterWindow).toHaveLength(2);
    expect(warmWarnsAfterWindow[1]?.[0]).toMatchObject({
      botId: bot.id,
      stage: "session.warm",
      repeats: 2,
    });
    failWarm = false;

    // 2. Turn completes cleanly even when both store.usage.recordTurnUsage and onTurnUsage throw,
    // and background maintenance failures are logged with structured { botId, stage, error }.
    failOneShot = true;
    const usageSpy = vi.spyOn(store.usage, "recordTurnUsage").mockImplementation(() => {
      throw new Error("usage table locked");
    });
    try {
      const receipt = await runtime.submit(submission(bot.id, "trigger maintenance"));
      expect(receipt.status).toBe("accepted");
      const session = await nextSession(driver, receipt.runId);
      const turnId = receipt.runId!;
      session.emit({
        type: "usage.reported",
        turnId,
        inputTokens: 100,
        outputTokens: 50,
      });
      session.emit({ type: "turn.completed", turnId, text: "Done." });

      await vi.waitFor(() => {
        const stages = new Set(warn.mock.calls.map(([ctx]) => ctx?.stage));
        expect(stages.has("usage.record")).toBe(true);
        expect(stages.has("usage.hook")).toBe(true);
        expect(stages.has("maintenance.review")).toBe(true);
        expect(stages.has("maintenance.pruning_consolidation")).toBe(true);
      });

      for (const stage of [
        "usage.record",
        "usage.hook",
        "maintenance.review",
        "maintenance.pruning_consolidation",
      ]) {
        const call = warn.mock.calls.find(([ctx]) => ctx?.stage === stage);
        expect(call?.[0], stage).toMatchObject({
          botId: bot.id,
          stage,
          error: expect.objectContaining({ message: expect.any(String) }),
        });
      }
      expect((await runtime.conversation(bot.id)).activity.state).toBe("idle");
    } finally {
      usageSpy.mockRestore();
    }
  });
});

describe("harness process spawning", () => {
  it("rejects invalid Unix usernames before starting a command", () => {
    for (const osUser of ["", "-root", "root;id", "root\n", "nested/user", "a".repeat(33)]) {
      expect(() =>
        spawnHarnessProcess(process.execPath, ["--version"], {
          cwd: process.cwd(),
          osUser,
        }),
      ).toThrow("Invalid Unix user for a harness process.");
    }
  });

  it("passes only session-scoped secrets and escalates teardown when TERM is ignored", async () => {
    vi.stubEnv("WILDBOTS_ADMIN_TOKEN", "server-secret");
    vi.stubEnv("ANTHROPIC_API_KEY", "different-owner-key");
    expect(() =>
      spawnHarnessProcess(process.execPath, [], {
        cwd: process.cwd(),
        env: { WILDBOTS_ADMIN_TOKEN: "explicit-secret" },
      }),
    ).toThrow("Invalid harness environment override");
    const { child, close } = spawnHarnessProcess(
      process.execPath,
      [
        "-e",
        `
      process.on("SIGTERM", () => {});
      console.log(JSON.stringify({
        key: process.env.OPENAI_API_KEY,
        serverSecret: process.env.WILDBOTS_ADMIN_TOKEN,
        otherOwner: process.env.ANTHROPIC_API_KEY,
        home: process.env.HOME,
      }));
      setInterval(() => {}, 1000);
    `,
      ],
      { cwd: process.cwd(), osUser: owner, env: { OPENAI_API_KEY: "selected-key" } },
    );
    try {
      const [data] = await once(child.stdout, "data");
      expect(JSON.parse(data.toString())).toEqual({
        key: "selected-key",
        home: userInfo().homedir,
      });
      const exited = once(child, "exit");
      await close();
      expect(await exited).toEqual([null, "SIGKILL"]);
    } finally {
      await close();
    }
  });
});
