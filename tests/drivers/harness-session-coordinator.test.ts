import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HarnessDriver,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../../src/server/harness/driver.js";
import { HarnessSessionCoordinator } from "../../src/server/harness/session-coordinator.js";
import { Store } from "../../src/server/store.js";

class FakeSession implements HarnessSession {
  private listener: ((event: HarnessEvent) => void) | undefined;
  readonly providerSessionId: string;
  closed = false;
  closeError?: Error;
  beforeClose?: () => Promise<void>;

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
    this.listener?.(event);
  }

  async startTurn(_input: HarnessTurnInput) {}
  async answerQuestion() {}
  async interrupt() {}

  async close() {
    await this.beforeClose?.();
    this.closed = true;
    if (this.closeError) throw this.closeError;
  }
}

class FakeDriver implements HarnessDriver {
  readonly id = "codex" as const;
  readonly displayName = "codex";
  readonly capabilities = {
    nativeSteering: true,
    resumable: true,
    supportsMcp: true,
    supportsImages: true,
    supportsReasoning: true,
    supportsSpeed: true,
  };
  readonly opened: FakeSession[] = [];
  nextOpen: ((spec: HarnessSessionSpec) => Promise<FakeSession>) | undefined;

  async probe() {
    return { available: true };
  }

  async listModels() {
    return [];
  }

  async openSession(spec: HarnessSessionSpec) {
    if (this.nextOpen) {
      const fn = this.nextOpen;
      this.nextOpen = undefined;
      return fn(spec);
    }
    const session = new FakeSession(spec.sessionKey);
    this.opened.push(session);
    return session;
  }
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(withSessions = false) {
  const store = new Store(":memory:");
  let clock = 1_000;
  const coordinator = new HarnessSessionCoordinator<{ runId: string; promptSeq: number }>(
    store.transcripts,
    0.75,
    {
      idleTtlMs: 60_000,
      now: () => clock,
      ...(withSessions ? { sessions: store.sessions } : {}),
    },
  );
  const driver = new FakeDriver();
  cleanups.push(async () => {
    await coordinator.close().catch(() => {});
    store.close();
  });
  const spec = (botId: string): Omit<HarnessSessionSpec, "sessionKey"> => ({
    botId,
    cwd: "/tmp",
    model: "model-1",
    fullPermissions: true,
  });
  return {
    store,
    coordinator,
    driver,
    spec,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("HarnessSessionCoordinator", () => {
  it("recovers cleanly in open() when an in-flight speculative warm() rejects", async () => {
    const { coordinator, driver, spec } = setup();
    let rejectWarm!: (error: Error) => void;
    let warmStarted!: () => void;
    const warmGate = new Promise<FakeSession>((_resolve, reject) => {
      rejectWarm = reject;
    });
    const started = new Promise<void>((resolve) => {
      warmStarted = resolve;
    });
    driver.nextOpen = async () => {
      warmStarted();
      return warmGate;
    };

    const warming = coordinator.warm("alpha", driver, spec("alpha"), () => {});
    await started;

    const turn = { runId: "run-1", promptSeq: 1 };
    coordinator.reserve("alpha", turn);
    const opening = coordinator.open("alpha", turn, driver, spec("alpha"), () => {});

    rejectWarm(new Error("speculative warm failed"));
    await expect(warming).rejects.toThrow("speculative warm failed");

    const session = await opening;
    expect(session).toBeDefined();
    expect(driver.opened).toHaveLength(1);
    expect(coordinator.session("alpha")).toBe(session);
    coordinator.release("alpha", turn);
  });

  it("recovers cleanly in open() when an in-flight background dispose() rejects", async () => {
    const { coordinator, driver, spec, advance } = setup();
    const initial = await coordinator.warm("alpha", driver, spec("alpha"), () => {});
    expect(initial).toBeDefined();
    const fakeInitial = driver.opened[0]!;
    let releaseClose!: () => void;
    let closeStarted!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const started = new Promise<void>((resolve) => {
      closeStarted = resolve;
    });
    fakeInitial.beforeClose = async () => {
      closeStarted();
      await closeGate;
    };
    fakeInitial.closeError = new Error("stale process failed to exit");

    advance(60_001);
    const reaping = coordinator.reapIdle();
    await started;

    const turn = { runId: "run-2", promptSeq: 1 };
    coordinator.reserve("alpha", turn);
    const opening = coordinator.open("alpha", turn, driver, spec("alpha"), () => {});

    releaseClose();
    await reaping;

    const fresh = await opening;
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(fakeInitial);
    expect(driver.opened).toHaveLength(2);
    expect(coordinator.session("alpha")).toBe(fresh);
    coordinator.release("alpha", turn);
  });

  it("closes only slots matching the predicate in closeMatching()", async () => {
    const { coordinator, driver, spec } = setup();
    await coordinator.warm("group:room-a:alpha", driver, spec("alpha"), () => {});
    await coordinator.warm("group:room-b:alpha", driver, spec("alpha"), () => {});
    await coordinator.warm("group:room-a:beta", driver, spec("beta"), () => {});
    const [alphaRoomA, alphaRoomB, betaRoomA] = driver.opened;

    await coordinator.closeMatching((key) => key.endsWith(":alpha"));

    expect(alphaRoomA?.closed).toBe(true);
    expect(alphaRoomB?.closed).toBe(true);
    expect(betaRoomA?.closed).toBe(false);
    expect(coordinator.session("group:room-a:alpha")).toBeUndefined();
    expect(coordinator.session("group:room-b:alpha")).toBeUndefined();
    expect(coordinator.session("group:room-a:beta")).toBe(betaRoomA);
  });

  it("touches opened MCP handles on warm reuse, warm refresh, and turn release, and revokes on disposal", async () => {
    const { coordinator, driver, spec } = setup();
    let touches = 0;
    let revokes = 0;
    const mcpSpec = {
      ...spec("alpha"),
      mcpServers: [
        {
          name: "wildbots",
          transport: "http" as const,
          fingerprint: "wildbots:alpha",
          open: () => ({
            spec: {
              name: "wildbots",
              transport: "http" as const,
              url: "http://127.0.0.1:9999/mcp",
            },
            touch: () => {
              touches += 1;
            },
            revoke: () => {
              revokes += 1;
            },
          }),
        },
      ],
    };

    await coordinator.warm("alpha", driver, mcpSpec, () => {});
    expect(touches).toBe(0);
    expect(revokes).toBe(0);

    // Refreshing an already-warm idle session touches the MCP bearer token.
    await coordinator.warm("alpha", driver, mcpSpec, () => {});
    expect(touches).toBe(1);

    // Reusing a warm session in open() touches the MCP bearer token.
    const turn = { runId: "run-touch-1", promptSeq: 1 };
    coordinator.reserve("alpha", turn);
    await coordinator.open("alpha", turn, driver, mcpSpec, () => {});
    expect(touches).toBe(2);

    // Releasing the turn into idle touches the MCP bearer token again.
    coordinator.release("alpha", turn);
    expect(touches).toBe(3);

    // Retiring the session revokes the MCP session cleanly.
    await coordinator.retireSession("alpha");
    expect(revokes).toBe(1);
    expect(touches).toBe(3);
  });

  it("preserves mode='resumed' for the first turn after warming a persisted session, then marks subsequent turns 'reused'", async () => {
    const { coordinator, driver, spec, advance } = setup(true);
    const botSpec = spec("alpha");

    // Establish and persist a provider session on turn 1, then reap it while idle.
    const firstTurn = { runId: "r-seed", promptSeq: 1 };
    coordinator.reserve("alpha", firstTurn);
    await coordinator.open("alpha", firstTurn, driver, botSpec, () => {});
    expect(coordinator.liveInfo("alpha")?.mode).toBe("fresh");
    coordinator.markSynced("alpha", { lastSeq: 1, persist: true });
    coordinator.release("alpha", firstTurn);
    advance(60_001);
    await coordinator.reapIdle();
    expect(coordinator.session("alpha")).toBeUndefined();

    // Warm resumes the persisted session.
    let seenResumeId: string | undefined;
    driver.nextOpen = async (openSpec) => {
      seenResumeId = openSpec.resumeSessionId;
      const session = new FakeSession(openSpec.sessionKey);
      driver.opened.push(session);
      return session;
    };
    await coordinator.warm("alpha", driver, botSpec, () => {});
    expect(seenResumeId).toBe(driver.opened[0]!.providerSessionId);
    expect(coordinator.liveInfo("alpha")?.mode).toBe("resumed");

    // First real turn on the warmed resumed session must still see mode === "resumed".
    const t2 = { runId: "r-2", promptSeq: 2 };
    coordinator.reserve("alpha", t2);
    await coordinator.open("alpha", t2, driver, botSpec, () => {});
    expect(coordinator.liveInfo("alpha")?.mode).toBe("resumed");
    coordinator.release("alpha", t2);

    // Next turn on that verified live session transitions to mode === "reused".
    const t3 = { runId: "r-3", promptSeq: 3 };
    coordinator.reserve("alpha", t3);
    await coordinator.open("alpha", t3, driver, botSpec, () => {});
    expect(coordinator.liveInfo("alpha")?.mode).toBe("reused");
    coordinator.release("alpha", t3);

    // A warmed fresh session (no persisted resume) still reports "reused" on its first turn.
    await coordinator.warm("beta", driver, spec("beta"), () => {});
    expect(coordinator.liveInfo("beta")?.mode).toBe("fresh");
    const tb = { runId: "rb-1", promptSeq: 1 };
    coordinator.reserve("beta", tb);
    await coordinator.open("beta", tb, driver, spec("beta"), () => {});
    expect(coordinator.liveInfo("beta")?.mode).toBe("reused");
    coordinator.release("beta", tb);
  });

  it("serializes open() behind async close triggered by session.closed during warm() so retireSession() never leaks S2", async () => {
    const { coordinator, driver, spec } = setup();
    let releaseWarm!: (s: FakeSession) => void;
    let warmEntered!: () => void;
    const warmGate = new Promise<FakeSession>((resolve) => {
      releaseWarm = resolve;
    });
    const warmReady = new Promise<void>((resolve) => {
      warmEntered = resolve;
    });
    let releaseS1Close!: () => void;
    let s1CloseEntered!: () => void;
    const s1CloseGate = new Promise<void>((resolve) => {
      releaseS1Close = resolve;
    });
    const s1CloseStarted = new Promise<void>((resolve) => {
      s1CloseEntered = resolve;
    });

    driver.nextOpen = async () => {
      warmEntered();
      return warmGate;
    };

    const warming = coordinator.warm("alpha", driver, spec("alpha"), () => {});
    await warmReady;

    const turn = { runId: "run-race", promptSeq: 1 };
    coordinator.reserve("alpha", turn);
    const opening = coordinator.open("alpha", turn, driver, spec("alpha"), () => {});

    const s1 = new FakeSession("s1");
    s1.beforeClose = async () => {
      s1CloseEntered();
      await s1CloseGate;
    };
    driver.opened.push(s1);
    releaseWarm(s1);
    await warming;

    // Emit session.closed right as warm() completes so dispose(s1) enters "closing".
    s1.emit({ type: "session.closed", unexpected: true });
    await s1CloseStarted;

    // S2 must NOT open while S1 is still closing.
    await Promise.resolve();
    await Promise.resolve();
    expect(driver.opened).toHaveLength(1);

    releaseS1Close();
    const s2 = await opening;
    expect(s2).toBeDefined();
    expect(s2).not.toBe(s1);
    expect(driver.opened).toHaveLength(2);
    expect(s1.closed).toBe(true);

    // Retiring the slot closes S2 cleanly with zero leak.
    await coordinator.retireSession("alpha");
    expect(driver.opened[1]!.closed).toBe(true);
    expect(coordinator.session("alpha")).toBeUndefined();
    coordinator.release("alpha", turn);
  });

  it("keeps the MCP session alive during a silent turn and throttles event touches, then stops on release and disposal", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const store = new Store(":memory:");
    const coordinator = new HarnessSessionCoordinator<{ runId: string; promptSeq: number }>(
      store.transcripts,
      0.75,
      { idleTtlMs: 60_000, now: () => Date.now() },
    );
    const driver = new FakeDriver();
    cleanups.push(async () => {
      await coordinator.close().catch(() => {});
      store.close();
    });

    let touches = 0;
    const mcpSpec: Omit<HarnessSessionSpec, "sessionKey"> = {
      botId: "alpha",
      cwd: "/tmp",
      model: "model-1",
      fullPermissions: true,
      mcpServers: [
        {
          name: "wildbots",
          transport: "http",
          fingerprint: "wildbots:alpha",
          open: () => ({
            spec: {
              name: "wildbots",
              transport: "http",
              url: "http://127.0.0.1:9999/mcp",
            },
            touch: () => {
              touches += 1;
            },
          }),
        },
      ],
    };

    const turn1 = { runId: "run-1", promptSeq: 1 };
    coordinator.reserve("alpha", turn1);
    await coordinator.open("alpha", turn1, driver, mcpSpec, () => {});
    const session = driver.opened[0]!;
    expect(touches).toBe(0);

    // Silent turn touches every 5 minutes.
    vi.advanceTimersByTime(30 * 60_000);
    expect(touches).toBe(6);

    // Driver events touch at most once per minute.
    vi.advanceTimersByTime(60_000);
    session.emit({ type: "text.delta", turnId: "run-1", delta: "a" });
    session.emit({ type: "text.delta", turnId: "run-1", delta: "b" });
    expect(touches).toBe(7);

    vi.advanceTimersByTime(30_000);
    session.emit({ type: "text.delta", turnId: "run-1", delta: "c" });
    expect(touches).toBe(7);

    vi.advanceTimersByTime(30_000);
    session.emit({ type: "text.delta", turnId: "run-1", delta: "d" });
    expect(touches).toBe(8);

    // Releasing the turn touches once and clears the active-turn interval.
    coordinator.release("alpha", turn1);
    expect(touches).toBe(9);
    vi.advanceTimersByTime(10 * 60_000);
    expect(touches).toBe(9);

    // Disposal mid-turn also clears the active-turn interval.
    const turn2 = { runId: "run-2", promptSeq: 2 };
    coordinator.reserve("alpha", turn2);
    await coordinator.open("alpha", turn2, driver, mcpSpec, () => {});
    const afterOpen = touches;
    await coordinator.retireSession("alpha");
    vi.advanceTimersByTime(15 * 60_000);
    expect(touches).toBe(afterOpen);
  });
});
