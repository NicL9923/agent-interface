import { createHash, randomUUID } from "node:crypto";
import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import { fromPromise, makeManagedScope, type ManagedScope } from "../effect-support.js";
import type { Store } from "../store.js";
import {
  materializeMcpServers,
  mcpServerFingerprint,
  type HarnessDriver,
  type HarnessDriverId,
  type HarnessEvent,
  type HarnessSession,
  type HarnessSessionSpec,
} from "./driver.js";
import { buildStructuredHandoff, PRE_ROTATION_FLUSH_FRACTION } from "./session-context.js";

export const DEFAULT_IDLE_SESSION_TTL_MS = 15 * 60_000;
export const DEFAULT_MAX_IDLE_SESSIONS = 8;

export type SessionOpenMode = "fresh" | "reused" | "resumed";

export interface OpenSessionMetadata {
  /**
   * Stable base system prompt used for session fingerprinting instead of `spec.systemPrompt`.
   * Keeps volatile memory/skills/tasks snapshots frozen in the opening prompt so live and resumed
   * sessions preserve KV caches and receive updates as per-turn deltas.
   */
  fingerprintPrompt?: string;
  /** Hashes of the volatile memory/skills and tasks sections currently rendered into `spec.systemPrompt`. */
  dynamicHashes?: {
    memoryHash: string;
    tasksHash: string;
  };
  /** Marks non-interactive turns (routines, group turns, bot-to-bot handoffs). Defaults to `false`. */
  scheduled?: boolean;
}

export interface LiveSessionInfo {
  mode: SessionOpenMode;
  harness: HarnessDriverId;
  model: string;
  baseFingerprint: string;
  providerSessionId?: string;
  syncedMemoryHash: string;
  syncedTasksHash: string;
  lastSeq: number;
  /**
   * Turns this session already took part in whose rows sit above `lastSeq`, because an
   * out-of-band row landed mid-turn. Missed-message replays skip them.
   */
  seenRunIds: ReadonlySet<string>;
  contextTokens?: number;
  contextWindow?: number;
}

export interface HarnessSessionCoordinatorOptions {
  /** How long an idle warm session stays alive before being reaped. Default 15 minutes. 0 disables TTL reaping. */
  idleTtlMs?: number;
  /** Maximum number of idle warm sessions kept alive across bots (LRU eviction). Default 8. */
  maxIdleSessions?: number;
  /** Clock for idle expiry and LRU ordering. Defaults to `Date.now`. */
  now?: () => number;
  /** Optional upper bound on how often the idle reaper checks expired sessions. */
  reapIntervalMs?: number;
  /** Durable session & checkpoint summary store for cross-restart resumption and rich handoffs. */
  sessions?: Store["sessions"];
  /** Fired once per live session when context usage crosses the pre-rotation flush threshold (~68%). */
  onPreRotationFlush?: (
    botId: string,
    usage: { contextTokens: number; contextWindow: number },
  ) => void;
}

type LiveSession<T> = {
  session: HarnessSession;
  scope: Scope.Closeable;
  touchMcp: () => void;
  harness: HarnessDriverId;
  model: string;
  fingerprint: string;
  openMode: SessionOpenMode;
  providerSessionId?: string;
  syncedMemoryHash: string;
  syncedTasksHash: string;
  lastSeq: number;
  seenRunIds: Set<string>;
  preRotationFlushed: boolean;
  onEvent: (turn: T | undefined, event: HarnessEvent) => void;
  idleSince?: number;
  contextTokens?: number;
  contextWindow?: number;
};

type Slot<T> = {
  epoch: number;
  active?: T;
  live?: LiveSession<T>;
  opening?: Promise<HarnessSession | undefined>;
  closing?: Promise<void>;
};

const sessionFingerprint = (
  driver: HarnessDriver,
  spec: Omit<HarnessSessionSpec, "sessionKey">,
  fingerprintPrompt?: string,
  scheduled = false,
) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        driver.id,
        {
          ...spec,
          ...(fingerprintPrompt !== undefined ? { systemPrompt: fingerprintPrompt } : {}),
          ...(spec.mcpServers ? { mcpServers: spec.mcpServers.map(mcpServerFingerprint) } : {}),
          ...(scheduled ? { scheduled: true } : {}),
        },
      ]),
    )
    .digest("hex");

export class HarnessSessionCoordinator<T extends { runId: string; promptSeq: number }> {
  private readonly slots = new Map<string, Slot<T>>();
  private readonly idleTtlMs: number;
  private readonly maxIdleSessions: number;
  private readonly now: () => number;
  private readonly reapIntervalMs?: number;
  private readonly sessions?: Store["sessions"];
  private readonly onPreRotationFlush?: HarnessSessionCoordinatorOptions["onPreRotationFlush"];
  private readonly scope: ManagedScope = makeManagedScope();
  private reaperFiber?: Fiber.Fiber<void, never>;
  private closed = false;

  constructor(
    private readonly transcripts: Store["transcripts"],
    private readonly contextFraction = 0.75,
    options: HarnessSessionCoordinatorOptions = {},
  ) {
    if (!(contextFraction > 0 && contextFraction <= 1))
      throw new RangeError(
        "The harness context fraction must be greater than zero and at most one.",
      );
    const idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_SESSION_TTL_MS;
    const maxIdleSessions = options.maxIdleSessions ?? DEFAULT_MAX_IDLE_SESSIONS;
    if (!Number.isFinite(idleTtlMs) || idleTtlMs < 0)
      throw new RangeError("The harness idle session TTL must be non-negative.");
    if (!Number.isInteger(maxIdleSessions) || maxIdleSessions < 0)
      throw new RangeError(
        "The maximum idle harness session count must be a non-negative integer.",
      );
    this.idleTtlMs = idleTtlMs;
    this.maxIdleSessions = maxIdleSessions;
    this.now = options.now ?? Date.now;
    this.reapIntervalMs = options.reapIntervalMs;
    this.sessions = options.sessions;
    this.onPreRotationFlush = options.onPreRotationFlush;
  }

  active(botId: string): T | undefined {
    return this.slots.get(botId)?.active;
  }

  session(botId: string): HarnessSession | undefined {
    return this.slots.get(botId)?.live?.session;
  }

  /** Returns live session continuity metadata (open mode, synced context hashes, lastSeq). */
  liveInfo(botId: string): LiveSessionInfo | undefined {
    const live = this.slots.get(botId)?.live;
    if (!live) return undefined;
    return {
      mode: live.openMode,
      harness: live.harness,
      model: live.model,
      baseFingerprint: live.fingerprint,
      providerSessionId: live.providerSessionId ?? live.session.providerSessionId,
      syncedMemoryHash: live.syncedMemoryHash,
      syncedTasksHash: live.syncedTasksHash,
      lastSeq: live.lastSeq,
      seenRunIds: new Set(live.seenRunIds),
      contextTokens: live.contextTokens,
      contextWindow: live.contextWindow,
    };
  }

  /**
   * Advances the live session's synced context hashes / transcript watermark, and optionally
   * persists the provider session ID to SQLite so idle reaps and server restarts can resume it.
   */
  markSynced(
    botId: string,
    update: {
      lastSeq?: number;
      memoryHash?: string;
      tasksHash?: string;
      /** Replaces the turns whose rows sit above `lastSeq` that the session already took part in. */
      seenRunIds?: readonly string[];
      persist?: boolean;
    },
  ) {
    const live = this.slots.get(botId)?.live;
    if (!live) return;
    if (update.lastSeq !== undefined && update.lastSeq > live.lastSeq)
      live.lastSeq = update.lastSeq;
    if (update.memoryHash !== undefined) live.syncedMemoryHash = update.memoryHash;
    if (update.tasksHash !== undefined) live.syncedTasksHash = update.tasksHash;
    if (update.seenRunIds) live.seenRunIds = new Set(update.seenRunIds);
    if (update.persist && this.sessions) {
      const providerSessionId = live.session.providerSessionId ?? live.providerSessionId;
      if (providerSessionId) {
        live.providerSessionId = providerSessionId;
        this.sessions.saveSession({
          botId,
          harness: live.harness,
          model: live.model,
          providerSessionId,
          baseFingerprint: live.fingerprint,
          lastSeq: live.lastSeq,
          contextTokens: live.contextTokens ?? null,
          contextWindow: live.contextWindow ?? null,
          syncedMemoryHash: live.syncedMemoryHash,
          syncedTasksHash: live.syncedTasksHash,
          seenRunIds: [...live.seenRunIds],
          updatedAt: this.now(),
        });
      }
    }
  }

  reserve(botId: string, turn: T) {
    const slot = this.slots.get(botId) ?? { epoch: 0 };
    if (slot.active) throw new Error("A harness turn is already active.");
    slot.active = turn;
    if (slot.live) slot.live.idleSince = undefined;
    this.slots.set(botId, slot);
  }

  release(botId: string, turn: T) {
    const slot = this.slots.get(botId);
    if (slot?.active === turn) {
      slot.active = undefined;
      if (slot.live && !slot.opening && !slot.closing) {
        slot.live.touchMcp();
        slot.live.idleSince = this.now();
        this.enforceIdleLimit();
        this.scheduleReaper();
      }
      this.prune(botId, slot);
    }
  }

  async open(
    botId: string,
    turn: T,
    driver: HarnessDriver,
    spec: Omit<HarnessSessionSpec, "sessionKey">,
    onEvent: (turn: T | undefined, event: HarnessEvent) => void,
    metadata?: OpenSessionMetadata,
  ): Promise<HarnessSession | undefined> {
    const slot = this.slots.get(botId);
    if (!slot || slot.active !== turn || this.closed) return;
    await Promise.allSettled([slot.opening, slot.closing]);
    if (slot.active !== turn || this.closed) return;

    const scheduled = metadata?.scheduled ?? false;
    const fingerprint = sessionFingerprint(driver, spec, metadata?.fingerprintPrompt, scheduled);
    const live = slot.live;
    if (live?.fingerprint === fingerprint && !this.isOverBudget(live)) {
      live.onEvent = onEvent;
      live.idleSince = undefined;
      live.openMode = "reused";
      live.touchMcp();
      return live.session;
    }

    const rotatingOverBudget = Boolean(live && this.isOverBudget(live));
    const epoch = slot.epoch;
    const opening = (async () => {
      if (live) await this.dispose(botId, slot);
      if (rotatingOverBudget) this.sessions?.clearSession(botId);
      if (slot.active !== turn || slot.epoch !== epoch || this.closed) return;

      const opened = await this.openOrResume({
        botId,
        driver,
        spec,
        fingerprint,
        beforeSeq: turn.promptSeq,
        allowResume: !rotatingOverBudget,
        dynamicHashes: metadata?.dynamicHashes,
        scheduled,
      });

      if (slot.active !== turn || slot.epoch !== epoch || this.closed) {
        await Effect.runPromise(Scope.close(opened.scope, Exit.void)).catch(() => {});
        return;
      }
      const entry = this.attachSession(
        botId,
        slot,
        opened.session,
        opened.scope,
        opened.touchMcp,
        driver.id,
        spec.model,
        fingerprint,
        opened.mode,
        opened.syncedMemoryHash,
        opened.syncedTasksHash,
        opened.lastSeq,
        opened.seenRunIds,
        opened.contextTokens,
        opened.contextWindow,
        onEvent,
      );
      return slot.live === entry && slot.active === turn ? opened.session : undefined;
    })();
    slot.opening = opening;
    try {
      return await opening;
    } finally {
      if (slot.opening === opening) slot.opening = undefined;
      this.prune(botId, slot);
    }
  }

  /**
   * Speculatively opens or refreshes a warm idle session for `botId` without interfering with
   * active turns or in-flight opens/closes.
   */
  async warm(
    botId: string,
    driver: HarnessDriver,
    spec: Omit<HarnessSessionSpec, "sessionKey">,
    onEvent: (turn: T | undefined, event: HarnessEvent) => void,
    metadata?: OpenSessionMetadata,
  ): Promise<HarnessSession | undefined> {
    if (this.closed) return;
    const existing = this.slots.get(botId);
    if (existing?.active || existing?.opening || existing?.closing) {
      return existing.live?.session;
    }

    const scheduled = metadata?.scheduled ?? false;
    const fingerprint = sessionFingerprint(driver, spec, metadata?.fingerprintPrompt, scheduled);
    if (
      existing?.live &&
      existing.live.fingerprint === fingerprint &&
      !this.isOverBudget(existing.live)
    ) {
      existing.live.onEvent = onEvent;
      existing.live.touchMcp();
      existing.live.idleSince = this.now();
      this.scheduleReaper();
      return existing.live.session;
    }

    const rotatingOverBudget = Boolean(existing?.live && this.isOverBudget(existing.live));
    const slot = existing ?? { epoch: 0 };
    this.slots.set(botId, slot);
    const epoch = slot.epoch;
    const opening = (async () => {
      if (slot.live) await this.dispose(botId, slot);
      if (rotatingOverBudget) this.sessions?.clearSession(botId);
      // A turn reserved the slot while the old session closed. Its prompt may already be in the
      // transcript, so a warm handoff read now could embed it; the turn opens its own session.
      if (slot.active || slot.epoch !== epoch || this.closed) return;

      const latestSeq = this.transcripts.listPage(botId, { limit: 1 }).newestSeq ?? 0;
      const opened = await this.openOrResume({
        botId,
        driver,
        spec,
        fingerprint,
        beforeSeq: undefined,
        fallbackLastSeq: latestSeq,
        allowResume: !rotatingOverBudget,
        dynamicHashes: metadata?.dynamicHashes,
        scheduled,
      });

      if (slot.epoch !== epoch || this.closed) {
        await Effect.runPromise(Scope.close(opened.scope, Exit.void)).catch(() => {});
        return;
      }
      const entry = this.attachSession(
        botId,
        slot,
        opened.session,
        opened.scope,
        opened.touchMcp,
        driver.id,
        spec.model,
        fingerprint,
        opened.mode,
        opened.syncedMemoryHash,
        opened.syncedTasksHash,
        opened.lastSeq,
        opened.seenRunIds,
        opened.contextTokens,
        opened.contextWindow,
        onEvent,
        // A turn that reserved the slot while this opened reuses it. Its prompt is newer than the
        // handoff, so the session is not idle.
        slot.active ? undefined : this.now(),
      );
      return slot.live === entry ? opened.session : undefined;
    })();
    slot.opening = opening;
    try {
      return await opening;
    } finally {
      if (slot.opening === opening) slot.opening = undefined;
      if (slot.live && !slot.active && !slot.closing) {
        slot.live.idleSince ??= this.now();
        this.enforceIdleLimit();
        this.scheduleReaper();
      }
      this.prune(botId, slot);
    }
  }

  /** Disposes every idle session that has exceeded `idleTtlMs`. Preserves persisted session IDs for resume. */
  async reapIdle(): Promise<void> {
    if (this.idleTtlMs <= 0) return;
    const now = this.now();
    const expired: [string, Slot<T>][] = [];
    for (const [botId, slot] of [...this.slots.entries()]) {
      if (slot.active || slot.opening || slot.closing || !slot.live) continue;
      if (slot.live.idleSince === undefined) continue;
      if (now - slot.live.idleSince >= this.idleTtlMs) expired.push([botId, slot]);
    }
    if (expired.length) {
      await Effect.runPromise(
        Effect.forEach(
          expired,
          ([botId, slot]) => Effect.exit(fromPromise(() => this.dispose(botId, slot))),
          { concurrency: "unbounded" },
        ),
      );
    }
    this.scheduleReaper();
  }

  /** Retires the live session AND clears any persisted provider session so the next turn starts fresh. */
  async retireSession(botId: string) {
    this.sessions?.clearSession(botId);
    const slot = this.slots.get(botId);
    if (!slot) return;
    slot.epoch += 1;
    const disposal = this.dispose(botId, slot);
    await Promise.all([Promise.allSettled([slot.opening]), disposal]);
    this.prune(botId, slot);
  }

  async closeBot(botId: string) {
    this.sessions?.clearSession(botId);
    const slot = this.slots.get(botId);
    if (!slot) return;
    slot.active = undefined;
    await this.retireSession(botId);
  }

  async closeMatching(predicate: (slotKey: string) => boolean) {
    const matching = [...this.slots.keys()].filter(predicate);
    if (!matching.length) return;
    const exits = await Effect.runPromise(
      Effect.forEach(matching, (key) => Effect.exit(fromPromise(() => this.closeBot(key))), {
        concurrency: "unbounded",
      }),
    );
    const failures = exits.flatMap((exit) =>
      Exit.isFailure(exit) ? [Cause.squash(exit.cause)] : [],
    );
    if (failures.length) throw new AggregateError(failures, "Harness session teardown failed.");
  }

  /** Graceful shutdown: closes live processes while keeping persisted session IDs intact for restart resume. */
  async close() {
    this.closed = true;
    this.reaperFiber = undefined;
    await this.scope.close();
    const exits = await Effect.runPromise(
      Effect.forEach(
        [...this.slots.keys()],
        (id) => Effect.exit(fromPromise(() => this.shutdownSlot(id))),
        { concurrency: "unbounded" },
      ),
    );
    const failures = exits.flatMap((exit) =>
      Exit.isFailure(exit) ? [Cause.squash(exit.cause)] : [],
    );
    if (failures.length) throw new AggregateError(failures, "Harness session teardown failed.");
  }

  private async shutdownSlot(botId: string) {
    const slot = this.slots.get(botId);
    if (!slot) return;
    slot.active = undefined;
    slot.epoch += 1;
    const disposal = this.dispose(botId, slot);
    await Promise.all([Promise.allSettled([slot.opening]), disposal]);
    this.prune(botId, slot);
  }

  private async openOrResume({
    botId,
    driver,
    spec,
    fingerprint,
    beforeSeq,
    fallbackLastSeq,
    allowResume,
    dynamicHashes,
    scheduled,
  }: {
    botId: string;
    driver: HarnessDriver;
    spec: Omit<HarnessSessionSpec, "sessionKey">;
    fingerprint: string;
    beforeSeq: number | undefined;
    fallbackLastSeq?: number;
    allowResume: boolean;
    dynamicHashes?: { memoryHash: string; tasksHash: string };
    scheduled: boolean;
  }): Promise<{
    session: HarnessSession;
    scope: Scope.Closeable;
    touchMcp: () => void;
    mode: "fresh" | "resumed";
    syncedMemoryHash: string;
    syncedTasksHash: string;
    lastSeq: number;
    seenRunIds: string[];
    contextTokens?: number;
    contextWindow?: number;
  }> {
    const acquireScopedSession = async (
      openSpec: HarnessSessionSpec,
      revokeMcp: () => void,
    ): Promise<{ session: HarnessSession; scope: Scope.Closeable }> => {
      const sessionScope = Scope.makeUnsafe("sequential");
      try {
        const session = await Effect.runPromise(
          Scope.provide(
            Effect.gen(function* () {
              // Acquire session first so its close() finalizer runs LAST in LIFO teardown,
              // after event unsubscription and MCP bearer-token revocation.
              const acquired = yield* Effect.acquireRelease(
                fromPromise(() => driver.openSession(openSpec)).pipe(
                  Effect.onError(() => Effect.sync(() => revokeMcp())),
                ),
                (s) =>
                  Effect.tryPromise({
                    try: () => s.close(),
                    catch: (error) => error,
                  }).pipe(Effect.orDie),
              );
              yield* Effect.addFinalizer(() => Effect.sync(() => revokeMcp()));
              return acquired;
            }),
            sessionScope,
          ),
        );
        return { session, scope: sessionScope };
      } catch (error) {
        await Effect.runPromise(Scope.close(sessionScope, Exit.void)).catch(() => {});
        throw error;
      }
    };

    const stored =
      allowResume && driver.capabilities.resumable ? this.sessions?.getSession(botId) : undefined;
    const canResume = Boolean(
      stored &&
      stored.harness === driver.id &&
      stored.baseFingerprint === fingerprint &&
      stored.providerSessionId &&
      !this.isUsageOverBudget(stored.contextTokens ?? undefined, stored.contextWindow ?? undefined),
    );

    if (canResume && stored) {
      const resumeSessionKey = randomUUID();
      const {
        mcpServers,
        touch: touchMcp,
        revoke: revokeMcp,
      } = materializeMcpServers(spec.mcpServers, resumeSessionKey, { scheduled });
      try {
        const { session, scope } = await acquireScopedSession(
          {
            ...spec,
            resumeSessionId: stored.providerSessionId,
            mcpServers,
            sessionKey: resumeSessionKey,
          },
          revokeMcp,
        );
        return {
          session,
          scope,
          touchMcp,
          mode: "resumed",
          syncedMemoryHash: stored.syncedMemoryHash,
          syncedTasksHash: stored.syncedTasksHash,
          lastSeq: stored.lastSeq,
          seenRunIds: stored.seenRunIds ?? [],
          contextTokens: stored.contextTokens ?? undefined,
          contextWindow: stored.contextWindow ?? undefined,
        };
      } catch {
        // Stale, expired, or pruned provider session: clean up and fall back seamlessly to a fresh session.
        this.sessions?.clearSession(botId);
      }
    } else if (stored) {
      // Stored session belongs to a different harness/model/instructions or exceeded context budget.
      this.sessions?.clearSession(botId);
    }

    const sessionKey = randomUUID();
    // A warm open has no turn boundary. Bound its handoff to what existed when it started, so a
    // prompt appended during a failed resume is not embedded here and then sent again as the turn.
    const handoffBeforeSeq =
      beforeSeq ?? (fallbackLastSeq !== undefined ? fallbackLastSeq + 1 : undefined);
    const systemPrompt = this.handoff(botId, handoffBeforeSeq, spec.systemPrompt);
    const {
      mcpServers,
      touch: touchMcp,
      revoke: revokeMcp,
    } = materializeMcpServers(spec.mcpServers, sessionKey, {
      scheduled,
    });
    const { session, scope } = await acquireScopedSession(
      {
        ...spec,
        mcpServers,
        systemPrompt,
        sessionKey,
      },
      revokeMcp,
    );
    return {
      session,
      scope,
      touchMcp,
      mode: "fresh",
      syncedMemoryHash: dynamicHashes?.memoryHash ?? "",
      syncedTasksHash: dynamicHashes?.tasksHash ?? "",
      lastSeq: beforeSeq ?? fallbackLastSeq ?? 0,
      seenRunIds: [],
    };
  }

  private isUsageOverBudget(
    contextTokens: number | undefined,
    contextWindow: number | undefined,
  ): boolean {
    return (
      contextWindow !== undefined &&
      contextTokens !== undefined &&
      contextTokens > contextWindow * this.contextFraction
    );
  }

  private isOverBudget(live: LiveSession<T>): boolean {
    return this.isUsageOverBudget(live.contextTokens, live.contextWindow);
  }

  private attachSession(
    botId: string,
    slot: Slot<T>,
    session: HarnessSession,
    scope: Scope.Closeable,
    touchMcp: () => void,
    harness: HarnessDriverId,
    model: string,
    fingerprint: string,
    openMode: SessionOpenMode,
    syncedMemoryHash: string,
    syncedTasksHash: string,
    lastSeq: number,
    seenRunIds: readonly string[],
    contextTokens: number | undefined,
    contextWindow: number | undefined,
    onEvent: (turn: T | undefined, event: HarnessEvent) => void,
    idleSince?: number,
  ): LiveSession<T> {
    const entry: LiveSession<T> = {
      session,
      scope,
      touchMcp,
      harness,
      model,
      fingerprint,
      openMode,
      providerSessionId: session.providerSessionId,
      syncedMemoryHash,
      syncedTasksHash,
      lastSeq,
      seenRunIds: new Set(seenRunIds),
      preRotationFlushed: false,
      onEvent,
      idleSince,
      contextTokens,
      contextWindow,
    };
    slot.live = entry;
    const unsubscribe = session.events((event) => {
      if (slot.live !== entry) return;
      const active = slot.active;
      if (event.type === "session.closed") {
        void this.dispose(botId, slot).catch(() => {});
        entry.onEvent(active, event);
      } else if (event.type === "session.ready") {
        if (event.providerSessionId) {
          entry.providerSessionId = event.providerSessionId;
          const existing = this.sessions?.getSession(botId);
          if (existing && existing.baseFingerprint === entry.fingerprint) {
            this.sessions?.updateSessionProgress(botId, {
              providerSessionId: event.providerSessionId,
              updatedAt: this.now(),
            });
          }
        }
        entry.onEvent(active, event);
      } else if (active && event.turnId === active.runId) {
        if (event.type === "usage.reported") {
          const { contextTokens: nextTokens, contextWindow: nextWindow } = event;
          if (nextTokens !== undefined && Number.isFinite(nextTokens) && nextTokens >= 0)
            entry.contextTokens = nextTokens;
          if (nextWindow !== undefined && Number.isFinite(nextWindow) && nextWindow > 0)
            entry.contextWindow = nextWindow;
          const existing = this.sessions?.getSession(botId);
          if (existing && existing.baseFingerprint === entry.fingerprint) {
            this.sessions?.updateSessionProgress(botId, {
              contextTokens: entry.contextTokens ?? null,
              contextWindow: entry.contextWindow ?? null,
              updatedAt: this.now(),
            });
          }
          if (
            !entry.preRotationFlushed &&
            entry.contextTokens !== undefined &&
            entry.contextWindow !== undefined &&
            entry.contextTokens >= entry.contextWindow * PRE_ROTATION_FLUSH_FRACTION
          ) {
            entry.preRotationFlushed = true;
            this.onPreRotationFlush?.(botId, {
              contextTokens: entry.contextTokens,
              contextWindow: entry.contextWindow,
            });
          }
        }
        entry.onEvent(active, event);
      }
    });
    if (slot.live !== entry) {
      unsubscribe();
    } else {
      Effect.runSync(
        Scope.addFinalizer(
          scope,
          Effect.sync(() => unsubscribe()),
        ),
      );
    }
    return entry;
  }

  private enforceIdleLimit() {
    const idle: { botId: string; slot: Slot<T>; idleSince: number; order: number }[] = [];
    let order = 0;
    for (const [botId, slot] of this.slots.entries()) {
      if (slot.active || slot.opening || slot.closing || !slot.live) continue;
      if (slot.live.idleSince === undefined) continue;
      idle.push({ botId, slot, idleSince: slot.live.idleSince, order: order++ });
    }
    if (idle.length <= this.maxIdleSessions) return;
    idle.sort((a, b) => a.idleSince - b.idleSince || a.order - b.order);
    const evictCount = idle.length - this.maxIdleSessions;
    for (let i = 0; i < evictCount; i += 1) {
      const target = idle[i]!;
      void this.dispose(target.botId, target.slot).catch(() => {});
    }
  }

  private scheduleReaper() {
    if (this.reaperFiber) {
      const previous = this.reaperFiber;
      this.reaperFiber = undefined;
      Effect.runFork(Fiber.interrupt(previous));
    }
    if (this.closed || this.idleTtlMs <= 0) return;
    let earliestExpiry: number | undefined;
    for (const slot of this.slots.values()) {
      if (slot.active || slot.opening || slot.closing || !slot.live) continue;
      if (slot.live.idleSince === undefined) continue;
      const expiresAt = slot.live.idleSince + this.idleTtlMs;
      if (earliestExpiry === undefined || expiresAt < earliestExpiry) earliestExpiry = expiresAt;
    }
    if (earliestExpiry === undefined) return;
    const remaining = Math.max(1, earliestExpiry - this.now());
    const delay =
      this.reapIntervalMs !== undefined && this.reapIntervalMs > 0
        ? Math.min(remaining, this.reapIntervalMs)
        : remaining;
    const fiber = this.scope.delay(
      Math.min(delay, 2_147_483_647),
      fromPromise(() => this.reapIdle()),
      { unref: true, onError: () => {} },
    );
    this.reaperFiber = fiber;
    fiber.addObserver(() => {
      if (this.reaperFiber === fiber) this.reaperFiber = undefined;
    });
  }

  private dispose(botId: string, slot: Slot<T>): Promise<void> {
    if (slot.closing) return slot.closing;
    const live = slot.live;
    if (!live) return Promise.resolve();
    slot.live = undefined;
    const closing = Effect.runPromise(Scope.close(live.scope, Exit.void)).finally(() => {
      slot.closing = undefined;
      this.prune(botId, slot);
      this.scheduleReaper();
    });
    slot.closing = closing;
    return closing;
  }

  private prune(botId: string, slot: Slot<T>) {
    if (
      this.slots.get(botId) === slot &&
      !slot.active &&
      !slot.live &&
      !slot.opening &&
      !slot.closing
    )
      this.slots.delete(botId);
  }

  private handoff(
    botId: string,
    beforeSeq: number | undefined,
    prompt?: string,
  ): string | undefined {
    const summary = this.sessions?.getSummary(botId);
    return buildStructuredHandoff(this.transcripts, summary, botId, beforeSeq, prompt);
  }
}
