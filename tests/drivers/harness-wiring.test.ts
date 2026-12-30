import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import type {
  HarnessDriver,
  HarnessDriverId,
  HarnessProbeResult,
} from "../../src/server/harness/driver.js";
import {
  createHarnessRuntime,
  type HarnessRuntime,
  type HarnessRuntimeOptions,
} from "../../src/server/harness/runtime.js";
import { createHarnessRuntimeLifecycle } from "../../src/server/harness/runtime-lifecycle.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { Store } from "../../src/server/store.js";
import { localLogin } from "../helpers/server.js";

/** A native harness that only answers probes. Opening a session means the test routed a turn it should not have. */
class ProbeOnlyDriver implements HarnessDriver {
  readonly displayName: string;
  readonly capabilities = {
    nativeSteering: false,
    resumable: true,
    supportsMcp: true,
    supportsImages: true,
    supportsReasoning: true,
    supportsSpeed: false,
  };
  probes = 0;
  closeCount = 0;
  onClose: (() => Promise<void> | void) | undefined;
  result: HarnessProbeResult | Error = { available: true, version: "1.0.0" };
  /** Set by `stall()`: probes wait on it, as they do while a CLI is slow to print its version. */
  private held: Promise<void> | undefined;

  /** Later probes answer at once; the ones already waiting keep waiting. */
  resume() {
    this.held = undefined;
  }

  stall() {
    let release!: () => void;
    this.held = new Promise<void>((resolve) => (release = resolve));
    return () => {
      this.held = undefined;
      release();
    };
  }

  constructor(readonly id: HarnessDriverId) {
    this.displayName = id;
  }

  async probe() {
    this.probes += 1;
    // The answer is the one that was true when the probe started.
    const result = this.result;
    await this.held;
    if (result instanceof Error) throw result;
    return result;
  }

  async listModels() {
    return [];
  }

  async openSession(): Promise<never> {
    throw new Error(`ProbeOnlyDriver ${this.id} was asked to open a session.`);
  }

  close(): Promise<void> {
    this.closeCount += 1;
    return this.onClose?.() ?? Promise.resolve();
  }
}

const origin = "http://127.0.0.1:3000";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** With `appOwnsStore`, the test hands the store to `createApp`, whose `close()` closes it and the runtime. */
async function setup(appOwnsStore = false) {
  const directory = await mkdtemp(join(tmpdir(), "harness-wiring-"));
  const store = new Store(":memory:");
  cleanups.push(async () => {
    if (!appOwnsStore) store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const codex = new ProbeOnlyDriver("codex");
  const grok = new ProbeOnlyDriver("grok");
  let clock = 1_000;
  const compose = (overrides: Partial<HarnessRuntimeOptions> = {}, manageClose = true) => {
    const runtime = createHarnessRuntime({
      store,
      drivers: { codex, grok },
      workspaceRoot: join(directory, "sandbox"),
      files: fileSigner(store.files.fileKeys()),
      probeTtlMs: 30_000,
      now: () => clock,
      ...overrides,
    });
    if (!appOwnsStore && manageClose) cleanups.push(() => runtime.close());
    return runtime;
  };
  const advance = (ms: number) => {
    clock += ms;
  };
  return { store, codex, grok, compose, advance };
}

/** A personal Codex assistant owned by `ownerId`, saved through the native runtime the way the app saves one. */
async function nativeBot(store: Store, harnessRuntime: HarnessRuntime, ownerId: string) {
  store.accounts.user({ id: ownerId, name: ownerId, email: `${ownerId}@example.invalid` });
  store.managedBots.upsertCredential({
    id: "codex-subscription",
    label: "Codex",
    kind: "subscription",
    vendor: "openai",
    ownerId,
    osUser: userInfo().username,
    allowedHarnesses: ["codex"],
  });
  return harnessRuntime.saveBot({
    name: "Planner",
    instructions: "Plan the work.",
    model: "model-1",
    shared: false,
    harness: "codex",
    ownerId,
    credentialId: "codex-subscription",
  });
}

function claim(store: Store, botId: string, requestId: string, runId: string) {
  store.queue.enqueue({ botId, requestId, senderId: "sam", senderName: "Sam", text: requestId });
  return store.queue.claimNext(botId, runId);
}

describe("createHarnessRuntime startup", () => {
  it("interrupts a running row no runtime recovers, so the next message on that queue can start", async () => {
    const { store, compose } = await setup();
    expect(claim(store, "barn", "crashed", "crashed-run")).toMatchObject({ status: "running" });
    store.queue.enqueue({
      botId: "barn",
      requestId: "next",
      senderId: "sam",
      senderName: "Sam",
      text: "next",
    });
    // Before the sweep, the crashed row holds the queue shut.
    expect(store.queue.claimNext("barn", "blocked-run")).toBeUndefined();

    const runtime = compose();

    expect(runtime.sweptQueueItems).toBe(1);
    expect(store.queue.list("barn", { includeSettled: true })).toMatchObject([
      { requestId: "crashed", status: "interrupted" },
      { requestId: "next", status: "queued" },
    ]);
    expect(store.queue.claimNext("barn", "next-run")).toMatchObject({
      requestId: "next",
      status: "running",
    });
  });

  it("leaves a native assistant's crashed row to the harness runtime, which records why it stopped", async () => {
    const { store, compose } = await setup();
    const first = compose();
    const planner = await nativeBot(store, first, "sam");
    await first.close();
    claim(store, planner.id, "orphaned", "orphaned-run");

    const restarted = compose();

    // The runtime settled it from its own records, so the sweep found nothing left running.
    expect(restarted.sweptQueueItems).toBe(0);
    expect(await restarted.lookupSubmission("orphaned")).toMatchObject({
      status: "interrupted",
      runId: "orphaned-run",
    });
    expect((await restarted.discoverEvents("")).events).toEqual([
      expect.objectContaining({ kind: "interrupted", runId: "orphaned-run" }),
    ]);
  });

  it("defers queue recovery and drain until start() when autoStart is false", async () => {
    const { store, compose } = await setup();
    const first = compose();
    const planner = await nativeBot(store, first, "sam");
    await first.close();
    expect(claim(store, "barn", "crashed", "crashed-run")).toMatchObject({ status: "running" });
    store.queue.enqueue({
      botId: planner.id,
      requestId: "pending",
      senderId: "sam",
      senderName: "Sam",
      text: "wait for mcp wiring",
    });

    const deferred = compose({ autoStart: false });
    await Promise.resolve();
    expect(deferred.sweptQueueItems).toBe(0);
    expect(store.queue.list("barn", { includeSettled: true })).toMatchObject([
      { requestId: "crashed", status: "running" },
    ]);
    expect(store.queue.list(planner.id, { includeSettled: true })).toMatchObject([
      { requestId: "pending", status: "queued" },
    ]);

    let wiredBotId: string | undefined;
    deferred.setDefaultMcpServers((bot) => {
      wiredBotId = bot.id;
      return [];
    });
    expect(deferred.start()).toBe(1);
    expect(deferred.sweptQueueItems).toBe(1);
    // Repeated start() is idempotent.
    expect(deferred.start()).toBe(1);
    expect(store.queue.list("barn", { includeSettled: true })).toMatchObject([
      { requestId: "crashed", status: "interrupted" },
    ]);
    expect(wiredBotId).toBeUndefined();
  });
});

describe("createHarnessRuntime routing", () => {
  it("lists native assistants on /bots and reads their conversations", async () => {
    const { store, compose } = await setup(true);
    const runtime = compose();
    const { app } = await createApp(
      loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
      runtime,
      { store, background: false },
    );
    cleanups.push(() => app.close());
    const headers = await localLogin(app, origin);
    const planner = await nativeBot(store, runtime, "local-one");

    const roster = await app.inject({ url: "/api/bots", headers });
    expect(roster.statusCode).toBe(200);
    expect(
      roster.json<{ id: string; harness?: string }[]>().map(({ id, harness }) => ({
        id,
        harness,
      })),
    ).toEqual([{ id: planner.id, harness: "codex" }]);

    const nativeChat = await app.inject({ url: `/api/bots/${planner.id}/conversation`, headers });
    expect(nativeChat.statusCode).toBe(200);
    expect(nativeChat.json()).toMatchObject({ botId: planner.id, messages: [] });
  });
});

describe("createHarnessRuntime harnessOptions", () => {
  it("probes each registered harness once per cache window, sharing one round between concurrent reads", async () => {
    const { codex, grok, compose, advance } = await setup();
    grok.result = { available: false, reason: "Grok is not signed in." };
    const runtime = compose();

    const [first, concurrent] = await Promise.all([
      runtime.harnessOptions(),
      runtime.harnessOptions(),
    ]);
    expect(first).toEqual([
      { id: "codex", available: true, reason: undefined },
      { id: "grok", available: false, reason: "Grok is not signed in." },
    ]);
    expect(concurrent).toEqual(first);
    expect([codex.probes, grok.probes]).toEqual([1, 1]);

    advance(29_999);
    await runtime.harnessOptions();
    expect([codex.probes, grok.probes]).toEqual([1, 1]);

    grok.result = { available: true };
    advance(1);
    await runtime.harnessOptions();
    expect([codex.probes, grok.probes]).toEqual([2, 2]);
    await vi.waitFor(async () =>
      expect(await runtime.harnessOptions()).toEqual([
        { id: "codex", available: true, reason: undefined },
        { id: "grok", available: true, reason: undefined },
      ]),
    );
    expect([codex.probes, grok.probes]).toEqual([2, 2]);
  });

  it("answers with the last known results while a slow CLI is being asked again", async () => {
    const { codex, grok, compose, advance } = await setup();
    grok.result = { available: false, reason: "Grok is not signed in." };
    const runtime = compose();
    const known = await runtime.harnessOptions();

    grok.result = { available: true };
    const release = codex.stall();
    advance(30_000);
    // Neither read waits: the codex probe stays unanswered until `release`.
    expect(await runtime.harnessOptions()).toEqual(known);
    expect(await runtime.status()).toEqual({ connected: true, code: "ready" });
    expect([codex.probes, grok.probes]).toEqual([2, 2]);

    release();
    await vi.waitFor(async () =>
      expect((await runtime.harnessOptions())[1]).toMatchObject({ id: "grok", available: true }),
    );
  });

  it("answers from the results saved before a restart, and asks again behind the reply", async () => {
    const { codex, grok, compose } = await setup();
    grok.result = { available: false, reason: "Grok is not signed in." };
    const before = compose();
    const known = await before.harnessOptions();
    await before.close();

    grok.result = { available: true };
    const release = codex.stall();
    const after = compose();
    expect(await after.harnessOptions()).toEqual(known);
    expect([codex.probes, grok.probes]).toEqual([2, 2]);
    release();
    await vi.waitFor(async () =>
      expect((await after.harnessOptions())[1]).toMatchObject({ available: true }),
    );
  });

  it("waits for a true answer on the first ever start, and for a harness added since the last one", async () => {
    const { codex, grok, compose } = await setup();
    let release = codex.stall();
    let answered = false;
    const first = compose({ drivers: { codex } });
    const read = first.harnessOptions().then((options) => {
      answered = true;
      return options;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);
    release();
    expect(await read).toEqual([{ id: "codex", available: true, reason: undefined }]);
    await first.close();

    release = grok.stall();
    answered = false;
    const second = compose();
    const both = second.harnessOptions().then((options) => {
      answered = true;
      return options;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);
    release();
    expect(await both).toHaveLength(2);
  });

  it("keeps what a reconnect found when an older probe answers after it", async () => {
    const { codex, compose, advance } = await setup();
    codex.result = { available: false, reason: "Codex is not installed." };
    const runtime = compose();
    await runtime.harnessOptions();

    // A background refresh starts and stalls, then the CLI is installed and the person reconnects.
    const release = codex.stall();
    advance(30_000);
    await runtime.harnessOptions();
    codex.result = { available: true };
    codex.resume();
    await runtime.reconnect();
    // Only now does the abandoned round answer, with what was true before the install.
    release();
    await new Promise((resolve) => setImmediate(resolve));

    expect((await runtime.harnessOptions())[0]).toMatchObject({ available: true });
  });

  it("reports a probe that throws as unavailable instead of failing the read", async () => {
    const { codex, compose } = await setup();
    codex.result = new Error("spawn EACCES");
    const runtime = compose();

    await expect(runtime.harnessOptions()).resolves.toEqual([
      { id: "codex", available: false, reason: "The harness probe failed." },
      { id: "grok", available: true, reason: undefined },
    ]);
  });

  it("shares the probe cache and in-flight round between runtime.status() and harnessOptions(), bypassing on reconnect()", async () => {
    const { codex, grok, compose, advance } = await setup();
    const runtime = compose();

    const [status, options] = await Promise.all([runtime.status(), runtime.harnessOptions()]);
    expect(status).toEqual({ connected: true, code: "ready" });
    expect(options).toEqual([
      { id: "codex", available: true, reason: undefined },
      { id: "grok", available: true, reason: undefined },
    ]);
    expect([codex.probes, grok.probes]).toEqual([1, 1]);

    // Subsequent status() within the TTL reuses the cached probe round.
    advance(10_000);
    await runtime.status();
    expect([codex.probes, grok.probes]).toEqual([1, 1]);

    // Explicit reconnect() clears the cache and forces a fresh probe immediately.
    codex.result = { available: false, reason: "missing" };
    grok.result = { available: false, reason: "missing" };
    const reconnected = await runtime.reconnect();
    expect(reconnected).toEqual({
      connected: true,
      code: "ready",
      detail: "No registered harness passed its availability probe.",
    });
    expect([codex.probes, grok.probes]).toEqual([2, 2]);
  });
});

describe("createHarnessRuntime capabilities and status", () => {
  it("reports not_configured and disables driver-backed capabilities when no drivers are registered", async () => {
    const { compose } = await setup();
    const runtime = compose({ drivers: {} });

    expect(await runtime.status()).toEqual({ connected: false, code: "not_configured" });
    expect(await runtime.reconnect()).toEqual({ connected: false, code: "not_configured" });
    expect(await runtime.capabilities()).toMatchObject({
      chat: { supported: false },
      steering: { supported: false },
      uploads: { supported: false },
      botConfiguration: { supported: false },
      stop: { supported: false },
      generatedFiles: { supported: true },
      queueManagement: { supported: true },
      skills: { supported: true },
      routines: { supported: true },
      durableEvents: { supported: true },
      idempotency: { supported: true },
      imageGeneration: {
        supported: false,
        reason: "Configure OPENAI_API_KEY to enable image generation.",
      },
      avatarMetadata: { supported: false },
      liveVoice: { supported: false },
    });
  });

  it("reports closed for status and reconnect even when close() runs during an in-flight probe", async () => {
    const { codex, compose } = await setup();
    const release = codex.stall();
    const runtime = compose({ drivers: { codex } });

    const pendingStatus = runtime.status();
    await new Promise((resolve) => setImmediate(resolve));
    const closePromise = runtime.close();
    release();
    await closePromise;

    expect(await pendingStatus).toEqual({ connected: false, code: "closed" });
    expect(await runtime.status()).toEqual({ connected: false, code: "closed" });
    expect(await runtime.reconnect()).toEqual({ connected: false, code: "closed" });
  });

  it("disables runtime-gated capabilities and canonicalSubmit once closed, and rejects missing bot capabilities", async () => {
    const { store, codex, compose } = await setup();
    const steeringDriver = new ProbeOnlyDriver("codex");
    Object.defineProperty(steeringDriver, "capabilities", {
      value: { ...codex.capabilities, nativeSteering: true },
    });
    const liveVoice = vi.fn(async () => ({ supported: true }));
    const runtime = compose({
      drivers: { codex: steeringDriver },
      imageGenerationAvailable: true,
      voice: { liveVoice },
    });
    const bot = await nativeBot(store, runtime, "sam");

    expect(await runtime.canonicalSubmit(bot.id)).toBe(true);
    expect(await runtime.capabilities(bot.id)).toMatchObject({
      chat: { supported: true },
      steering: { supported: true },
      imageGeneration: { supported: true },
      liveVoice: { supported: true },
    });
    await expect(runtime.capabilities("missing-bot")).rejects.toMatchObject({
      code: "assistant_not_found",
    });

    await runtime.close();
    expect(liveVoice).toHaveBeenCalledTimes(1);
    expect(await runtime.canonicalSubmit(bot.id)).toBe(false);
    expect(await runtime.capabilities()).toMatchObject({
      chat: { supported: false },
      steering: { supported: false },
      uploads: { supported: false },
      generatedFiles: { supported: false },
      botConfiguration: { supported: false },
      skills: { supported: false },
      routines: { supported: false },
      imageGeneration: { supported: false },
      stop: { supported: false },
      liveVoice: { supported: false },
      queueManagement: { supported: true },
      durableEvents: { supported: true },
      idempotency: { supported: true },
    });
  });
});

describe("createHarnessRuntime lifecycle and teardown", () => {
  it("keeps botLifetime stable for active bots and returns undefined for missing bots", async () => {
    const { store, compose } = await setup();
    const runtime = compose();
    const bot = await nativeBot(store, runtime, "sam");

    const token = runtime.botLifetime(bot.id);
    expect(token).toBeTruthy();
    expect(runtime.botLifetime(bot.id)).toBe(token);
    expect(runtime.botLifetime("missing-bot")).toBeUndefined();
  });

  it("awaits pending trackBotWork before closing drivers and rejects invalid or closed calls", async () => {
    const { store, codex, compose } = await setup();
    const runtime = compose();
    const bot = await nativeBot(store, runtime, "sam");

    expect(() => runtime.trackBotWork("missing-bot", async () => {})).toThrow(
      /not found|no longer exists/i,
    );
    await expect(async () =>
      runtime.trackBotWork("missing-bot", async () => {}),
    ).rejects.toMatchObject({
      code: "assistant_not_found",
    });

    const events: string[] = [];
    let releaseWork!: () => void;
    const work = runtime.trackBotWork(
      bot.id,
      () =>
        new Promise<void>((resolve) => {
          events.push("work:start");
          releaseWork = () => {
            events.push("work:done");
            resolve();
          };
        }),
    );
    codex.onClose = () => {
      events.push("driver:close");
    };

    const closing = runtime.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual(["work:start"]);

    releaseWork();
    await work;
    await closing;
    expect(events).toEqual(["work:start", "work:done", "driver:close"]);

    await expect(async () => runtime.trackBotWork(bot.id, async () => {})).rejects.toMatchObject({
      code: "closed",
    });
    expect(() => runtime.setDefaultMcpServers(() => [])).toThrow(/closed/i);
  });

  it("closes idempotently and aggregates sync and async driver close errors while awaiting settled tracked work", async () => {
    const { store, codex, grok, compose } = await setup();
    // This test asserts the memoized rejection from close(), so it owns closing this instance.
    const runtime = compose({}, false);
    const bot = await nativeBot(store, runtime, "sam");

    const workError = new Error("work failed");
    const codexError = new Error("codex sync close failed");
    const grokError = new Error("grok async close failed");
    let rejectWork!: (error: Error) => void;
    const tracked = runtime.trackBotWork(
      bot.id,
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectWork = reject;
        }),
    );
    const trackedAssertion = expect(tracked).rejects.toThrow("work failed");
    codex.onClose = () => {
      throw codexError;
    };
    grok.onClose = async () => {
      throw grokError;
    };

    const firstClose = runtime.close();
    const secondClose = runtime.close();
    expect(secondClose).toBe(firstClose);
    await new Promise((resolve) => setImmediate(resolve));
    expect([codex.closeCount, grok.closeCount]).toEqual([0, 0]);

    rejectWork(workError);
    await trackedAssertion;
    await expect(firstClose).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).message).toBe("Harness runtime teardown failed.");
      expect((error as AggregateError).errors).toEqual([codexError, grokError]);
      return true;
    });
    expect([codex.closeCount, grok.closeCount]).toEqual([1, 1]);
  });

  it("clears conversation, turn-follower, and roster watchers on close", async () => {
    const { store, codex, compose } = await setup();
    const lifecycle = createHarnessRuntimeLifecycle(store);
    const bot = await nativeBot(store, compose(), "sam");

    const watchListener = vi.fn();
    const followListener = vi.fn();
    const rosterListener = vi.fn();
    lifecycle.watch(bot.id, watchListener);
    lifecycle.followTurns(bot.id, followListener);
    lifecycle.watchRoster(rosterListener);

    lifecycle.notifyHandoffChanged(bot.id);
    lifecycle.notifyTurnFollowers(bot.id);
    expect([
      watchListener.mock.calls.length,
      followListener.mock.calls.length,
      rosterListener.mock.calls.length,
    ]).toEqual([1, 1, 1]);

    await lifecycle.close({
      unwatchApprovals: () => {},
      abortMaintenance: () => [],
      clearProbeCache: () => {},
      closeVault: () => {},
      closeGroups: () => {},
      stopActiveTurns: () => {},
      stopRoutines: async () => {},
      closeCoordinator: async () => {},
      closeGroupCoordinator: async () => {},
      drivers: [codex],
      clearAclCache: () => {},
    });

    lifecycle.changed(bot.id);
    lifecycle.notifyTurnFollowers(bot.id);
    lifecycle.rosterChanged();
    lifecycle.notifyHandoffChanged(bot.id);
    expect([
      watchListener.mock.calls.length,
      followListener.mock.calls.length,
      rosterListener.mock.calls.length,
    ]).toEqual([1, 1, 1]);
  });
});
