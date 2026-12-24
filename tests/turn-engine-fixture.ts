import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { fileSigner } from "../src/server/file-signer.js";
import type {
  HarnessDriver,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../src/server/harness/driver.js";
import { createHarnessRuntime, type HarnessRuntimeOptions } from "../src/server/harness/runtime.js";
import { Store } from "../src/server/store.js";

/** A harness session the test scripts by hand: it records what it was asked and emits on demand. */
export class ScriptedSession implements HarnessSession {
  private listeners = new Set<(event: HarnessEvent) => void>();
  readonly providerSessionId: string;
  readonly turns: HarnessTurnInput[] = [];
  readonly answers: { requestId: string; answers: Record<string, string> }[] = [];
  readonly interrupts: (string | undefined)[] = [];
  private waiting = false;
  closed = false;

  constructor(
    readonly id: string,
    readonly spec: HarnessSessionSpec,
  ) {
    this.providerSessionId = spec.resumeSessionId ?? `provider-${id}`;
  }

  events(listener: (event: HarnessEvent) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: HarnessEvent) {
    for (const listener of this.listeners) listener(event);
  }

  get turnId() {
    return this.turns.at(-1)!.turnId;
  }

  text(delta: string) {
    this.emit({ type: "text.delta", turnId: this.turnId, delta });
  }

  usage(inputTokens: number) {
    this.emit({ type: "usage.reported", turnId: this.turnId, inputTokens, outputTokens: 0 });
  }

  complete(text?: string) {
    this.emit({
      type: "turn.completed",
      turnId: this.turnId,
      ...(text !== undefined ? { text } : {}),
      stopReason: "end_turn",
    });
  }

  /** Reports a finished reply whose background work is still running. */
  wait() {
    this.waiting = true;
    this.emit({ type: "turn.waiting", turnId: this.turnId });
  }

  yieldTurn(turnId: string) {
    if (!this.waiting || turnId !== this.turnId) return;
    this.waiting = false;
    this.complete();
  }

  fail(message: string, extra: { resumeFailed?: boolean } = {}) {
    this.emit({ type: "turn.failed", turnId: this.turnId, message, ...extra });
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
  }

  async close() {
    this.closed = true;
  }
}

export class ScriptedDriver implements HarnessDriver {
  readonly id = "codex";
  readonly displayName = "Codex";
  readonly capabilities = {
    nativeSteering: false,
    resumable: true,
    supportsMcp: true,
    supportsImages: true,
    supportsReasoning: true,
    supportsSpeed: false,
  };
  readonly opened: ScriptedSession[] = [];

  async probe() {
    return { available: true };
  }

  async listModels() {
    return [
      {
        id: "codex",
        name: "Codex",
        authenticated: true,
        models: [{ id: "model-1", name: "Model One", available: true }],
      },
    ];
  }

  async openSession(spec: HarnessSessionSpec) {
    const session = new ScriptedSession(spec.sessionKey, spec);
    this.opened.push(session);
    return session;
  }

  /** The `index`th session once it has been asked to run `turns` turns. */
  async session(index = 0, turns = 1): Promise<ScriptedSession> {
    return vi.waitFor(
      () => {
        const session = this.opened[index];
        expect(session?.turns.length ?? 0).toBeGreaterThanOrEqual(turns);
        return session!;
      },
      { interval: 5 },
    );
  }
}

const cleanups: (() => Promise<void>)[] = [];

export async function cleanupTurnFixtures() {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export async function turnFixture(
  options: Partial<HarnessRuntimeOptions> & { dbPath?: string } = {},
) {
  const { dbPath = ":memory:", ...runtimeOptions } = options;
  const directory = await mkdtemp(join(tmpdir(), "turn-engine-"));
  const store = new Store(dbPath === "disk" ? join(directory, "store.sqlite") : dbPath);
  const driver = new ScriptedDriver();
  store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.net" });
  store.managedBots.upsertCredential({
    id: "codex-sub",
    label: "Codex sub",
    kind: "subscription",
    vendor: "openai",
    ownerId: "sam",
    osUser: userInfo().username,
    allowedHarnesses: ["codex"],
  });
  const runtime = createHarnessRuntime({
    store,
    files: fileSigner(store.files.fileKeys()),
    workspaceRoot: join(directory, "sandbox"),
    drivers: { codex: driver },
    ...runtimeOptions,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await runtime.close();
    store.close();
  };
  cleanups.push(async () => {
    try {
      await close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const saveBot = (name: string) =>
    runtime.saveBot({
      name,
      instructions: "Help out.",
      model: "model-1",
      harness: "codex",
      shared: true,
      ownerId: "sam",
      credentialId: "codex-sub",
    });
  const bot = await saveBot("Alpha");

  const submit = (requestId: string, text = requestId, botId = bot.id) =>
    runtime.submit({ botId, requestId, text, attachments: [], senderId: "sam" });

  async function room(roomId = "ranch-room") {
    const beta = await saveBot("Beta");
    await runtime.groupRequest({
      operation: "create",
      roomId,
      name: "Ranch Room",
      actorId: "sam",
      members: [bot, beta].map(({ id, name }) => ({
        member_id: id,
        profile: id,
        handle: id,
        display_name: name,
      })),
    });
    let sends = 0;
    return {
      roomId,
      beta,
      send: (text: string) =>
        runtime.groupRequest({
          operation: "send",
          roomId,
          requestId: `${roomId}-${(sends += 1)}`,
          threadId: `thread-${sends}`,
          text,
          actorId: "sam",
          actorName: "Sam",
        }),
      texts: () => store.nativeGroups.listMessages(roomId).map((message) => message.text),
    };
  }

  async function routine(name = "Daily brief") {
    const saved = await runtime.saveRoutine({
      botId: bot.id,
      name,
      schedule: "every 2h",
      enabled: true,
      prompt: "Write the brief.",
    });
    return {
      id: saved.id,
      run: (requestId: string) =>
        runtime.experienceRequest({
          operation: "run",
          profile: bot.id,
          routineId: saved.id,
          requestId,
          senderId: "sam",
        }),
      latest: () => store.nativeRoutines.listRuns(saved.id)[0],
    };
  }

  return { runtime, store, driver, bot, saveBot, submit, room, routine, close, directory };
}
