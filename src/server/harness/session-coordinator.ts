import type { MessageOrigin } from "../../shared/types.js";
import { createHash, randomUUID } from "node:crypto";
import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import { fromPromise, makeManagedScope, type ManagedScope } from "../effect-support.js";
import type { Store } from "../store.js";
import {
  keepAlive,
  materializeMcpServers,
  mcpServerFingerprint,
  type HarnessDriver,
  type HarnessDriverId,
  type HarnessEvent,
  type HarnessSession,
  type HarnessSessionSpec,
  type SessionAccess,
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
  /** The hand-off the turn answers. Absent, its session holds only what everyone may read. */
  turnOrigin?: MessageOrigin;
  /** Hashes of the volatile memory/skills and tasks sections currently rendered into `spec.systemPrompt`. */
  dynamicHashes?: {
    memoryHash: string;
    tasksHash: string;
  };
  /** Marks non-interactive turns (routines, group turns, bot-to-bot handoffs). Defaults to `false`. */
  scheduled?: boolean;
  /** See `SessionAccess`. Absent means the session may not act. */
  mayAct?: boolean;
  /** See `SessionAccess`. Absent means others may read what the session writes. */
  ownerOnly?: boolean;
  /** Opaque revision tag for the credential backing the session so revocation/re-auth forces rotation. */
  credentialRevision?: string;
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
  /** How many times the provider has compacted this session. */
  compactions: number;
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

const EVENT_TOUCH_INTERVAL_MS = 60_000;

type LiveSession<T> = {
  session: HarnessSession;
  scope: Scope.Closeable;
  touchMcp: () => void;
  stopKeepAlive?: () => void;
  lastEventTouchAt?: number;
  harness: HarnessDriverId;
  model: string;
  fingerprint: string;
  tuning: string;
  /** The provider compacted this turn, so the turn must not record what it sent as still known. */
  compacted?: boolean;
  /** How many times the provider has compacted this session. */
  compactions: number;
  openMode: SessionOpenMode;
  /** True when a warmed resumed session has not yet been exercised by a real turn. */
  unverifiedResume: boolean;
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

type SlotPhase<T> =
  | { kind: "empty" }
  | { kind: "opening"; epoch: number; promise: Promise<HarnessSession | undefined> }
  | { kind: "live"; epoch: number; session: LiveSession<T> }
  | { kind: "closing"; epoch: number; promise: Promise<void> };

type Slot<T> = {
  epoch: number;
  active?: T;
  phase: SlotPhase<T>;
};

const sessionAccess = (metadata: OpenSessionMetadata | undefined): SessionAccess => ({
  scheduled: metadata?.scheduled ?? false,
  mayAct: metadata?.mayAct ?? false,
  ownerOnly: metadata?.ownerOnly ?? false,
});
/**
 * Settings a provider session can take on when it is resumed. A change reopens the process but
 * keeps the conversation the provider already holds. Everything else in the spec starts clean.
 */
const sessionTuning = ({ reasoning, speed }: Omit<HarnessSessionSpec, "sessionKey">) =>
  JSON.stringify([reasoning, speed]);

const sessionFingerprint = (
  driver: HarnessDriver,
  spec: Omit<HarnessSessionSpec, "sessionKey">,
  fingerprintPrompt: string | undefined,
  access: SessionAccess,
  audience: ReturnType<Store["transcripts"]["promptAudience"]>,
  credentialRevision?: string,
) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        driver.id,
        {
          ...spec,
          reasoning: undefined,
          speed: undefined,
          ...(fingerprintPrompt !== undefined ? { systemPrompt: fingerprintPrompt } : {}),
          ...(spec.mcpServers ? { mcpServers: spec.mcpServers.map(mcpServerFingerprint) } : {}),
          ...(access.scheduled ? { scheduled: true } : {}),
          // Added only when withheld, so stored chat sessions keep their fingerprint.
          ...(access.mayAct ? {} : { readOnly: true }),
          ...(credentialRevision !== undefined ? { credentialRevision } : {}),
          // Always present, so no session an earlier release saved is resumed with what it held.
          audience,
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

  private liveOf(slot: Slot<T> | undefined): LiveSession<T> | undefined {
    return slot?.phase.kind === "live" ? slot.phase.session : undefined;
  }

  private async settleTransition(slot: Slot<T>): Promise<void> {
    while (slot.phase.kind === "opening" || slot.phase.kind === "closing") {
      await Promise.allSettled([slot.phase.promise]);
    }
  }

  private async drainSlot(botId: string, slot: Slot<T>, targetEpoch: number): Promise<void> {
    while (slot.phase.kind !== "empty" && slot.phase.epoch < targetEpoch) {
      if (slot.phase.kind === "closing") {
        await slot.phase.promise;
      } else if (slot.phase.kind === "opening") {
        await Promise.allSettled([slot.phase.promise]);
      } else {
        await this.dispose(botId, slot, targetEpoch);
      }
    }
    this.prune(botId, slot);
  }

  session(botId: string): HarnessSession | undefined {
    return this.liveOf(this.slots.get(botId))?.session;
  }

  /** Returns live session continuity metadata (open mode, synced context hashes, lastSeq). */
  liveInfo(botId: string): LiveSessionInfo | undefined {
    const live = this.liveOf(this.slots.get(botId));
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
      compactions: live.compactions,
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
    const live = this.liveOf(this.slots.get(botId));
    if (!live) return;
    if (update.lastSeq !== undefined && update.lastSeq > live.lastSeq)
      live.lastSeq = update.lastSeq;
    if (!live.compacted) {
      if (update.memoryHash !== undefined) live.syncedMemoryHash = update.memoryHash;
      if (update.tasksHash !== undefined) live.syncedTasksHash = update.tasksHash;
    }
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
    const slot = this.slots.get(botId) ?? { epoch: 0, phase: { kind: "empty" } };
    if (slot.active) throw new Error("A harness turn is already active.");
    slot.active = turn;
    const live = this.liveOf(slot);
    if (live) live.idleSince = undefined;
    this.slots.set(botId, slot);
  }

  release(botId: string, turn: T) {
    const slot = this.slots.get(botId);
    if (slot?.active === turn) {
      slot.active = undefined;
      if (slot.phase.kind === "live") {
        this.stopTurnKeepAlive(slot.phase.session);
        slot.phase.session.touchMcp();
        slot.phase.session.idleSince = this.now();
        this.enforceIdleLimit();
        this.scheduleReaper();
      }
      this.prune(botId, slot);
    }
  }

  private startTurnKeepAlive(live: LiveSession<T>) {
    this.stopTurnKeepAlive(live);
    live.lastEventTouchAt = this.now();
    live.stopKeepAlive = keepAlive(() => {
      live.lastEventTouchAt = this.now();
      live.touchMcp();
    });
  }

  private stopTurnKeepAlive(live: LiveSession<T>) {
    live.stopKeepAlive?.();
    live.stopKeepAlive = undefined;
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
    await this.settleTransition(slot);
    if (this.slots.get(botId) !== slot || slot.active !== turn || this.closed) return;

    const access = sessionAccess(metadata);
    const fingerprint = sessionFingerprint(
      driver,
      spec,
      metadata?.fingerprintPrompt,
      access,
      this.transcripts.promptAudience(botId, metadata?.turnOrigin),
      metadata?.credentialRevision,
    );
    const tuning = sessionTuning(spec);
    const live = this.liveOf(slot);
    if (live?.fingerprint === fingerprint && live.tuning === tuning && !this.isOverBudget(live)) {
      live.compacted = false;
      live.onEvent = onEvent;
      live.idleSince = undefined;
      if (live.unverifiedResume) {
        live.unverifiedResume = false;
      } else {
        live.openMode = "reused";
      }
      live.touchMcp();
      this.startTurnKeepAlive(live);
      return live.session;
    }

    const rotatingOverBudget = Boolean(live && this.isOverBudget(live));
    const epoch = slot.epoch;
    if (live) {
      await this.dispose(botId, slot, epoch + 1);
      await this.settleTransition(slot);
    }
    if (rotatingOverBudget && slot.epoch === epoch && !this.closed) {
      this.sessions?.clearSession(botId);
    }
    if (
      this.slots.get(botId) !== slot ||
      slot.active !== turn ||
      slot.epoch !== epoch ||
      this.closed ||
      slot.phase.kind !== "empty"
    ) {
      this.prune(botId, slot);
      return;
    }

    const opening = (async () => {
      const opened = await this.openOrResume({
        botId,
        driver,
        spec,
        fingerprint,
        beforeSeq: turn.promptSeq,
        allowResume: !rotatingOverBudget,
        dynamicHashes: metadata?.dynamicHashes,
        access,
        turnOrigin: metadata?.turnOrigin,
      });

      if (slot.active !== turn || slot.epoch !== epoch || this.closed) {
        await Effect.runPromise(Scope.close(opened.scope, Exit.void)).catch(() => {});
        return;
      }
      const entry = this.attachSession(
        botId,
        slot,
        epoch,
        opened.session,
        opened.scope,
        opened.touchMcp,
        driver.id,
        spec,
        fingerprint,
        opened.mode,
        false,
        opened.syncedMemoryHash,
        opened.syncedTasksHash,
        opened.lastSeq,
        opened.seenRunIds,
        opened.contextTokens,
        opened.contextWindow,
        onEvent,
      );
      if (this.liveOf(slot) === entry && slot.active === turn) {
        this.startTurnKeepAlive(entry);
        return opened.session;
      }
      return undefined;
    })();
    slot.phase = { kind: "opening", epoch, promise: opening };
    try {
      return await opening;
    } finally {
      if (slot.phase.kind === "opening" && slot.phase.promise === opening) {
        slot.phase = { kind: "empty" };
      }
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
    if (
      existing?.active ||
      existing?.phase.kind === "opening" ||
      existing?.phase.kind === "closing"
    ) {
      return this.liveOf(existing)?.session;
    }

    const access = sessionAccess(metadata);
    const fingerprint = sessionFingerprint(
      driver,
      spec,
      metadata?.fingerprintPrompt,
      access,
      this.transcripts.promptAudience(botId),
      metadata?.credentialRevision,
    );
    const existingLive = this.liveOf(existing);
    if (
      existingLive &&
      existingLive.fingerprint === fingerprint &&
      existingLive.tuning === sessionTuning(spec) &&
      !this.isOverBudget(existingLive)
    ) {
      existingLive.onEvent = onEvent;
      existingLive.touchMcp();
      existingLive.idleSince = this.now();
      this.scheduleReaper();
      return existingLive.session;
    }

    const rotatingOverBudget = Boolean(existingLive && this.isOverBudget(existingLive));
    const slot = existing ?? { epoch: 0, phase: { kind: "empty" } };
    this.slots.set(botId, slot);
    const epoch = slot.epoch;
    if (existingLive) {
      await this.dispose(botId, slot, epoch + 1);
      await this.settleTransition(slot);
    }
    if (rotatingOverBudget && slot.epoch === epoch && !this.closed) {
      this.sessions?.clearSession(botId);
    }
    // A turn reserved the slot while the old session closed (or pruned & recreated the slot).
    // Its prompt may already be in the transcript, so a warm handoff read now could embed it;
    // the turn opens its own session.
    const current = this.slots.get(botId);
    if (
      (current && current !== slot) ||
      slot.active ||
      slot.epoch !== epoch ||
      this.closed ||
      slot.phase.kind !== "empty"
    ) {
      this.prune(botId, slot);
      return;
    }
    this.slots.set(botId, slot);

    const opening = (async () => {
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
        access,
      });

      if (slot.epoch !== epoch || this.closed) {
        await Effect.runPromise(Scope.close(opened.scope, Exit.void)).catch(() => {});
        return;
      }
      const entry = this.attachSession(
        botId,
        slot,
        epoch,
        opened.session,
        opened.scope,
        opened.touchMcp,
        driver.id,
        spec,
        fingerprint,
        opened.mode,
        opened.mode === "resumed",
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
      return this.liveOf(slot) === entry ? opened.session : undefined;
    })();
    slot.phase = { kind: "opening", epoch, promise: opening };
    try {
      return await opening;
    } finally {
      if (slot.phase.kind === "opening" && slot.phase.promise === opening) {
        slot.phase = { kind: "empty" };
      }
      const live = this.liveOf(slot);
      if (live && !slot.active) {
        live.idleSince ??= this.now();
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
    const expired: [string, Slot<T>, number][] = [];
    for (const [botId, slot] of [...this.slots.entries()]) {
      if (slot.active || slot.phase.kind !== "live") continue;
      if (slot.phase.session.idleSince === undefined) continue;
      if (now - slot.phase.session.idleSince >= this.idleTtlMs) {
        expired.push([botId, slot, slot.phase.epoch]);
      }
    }
    if (expired.length) {
      await Effect.runPromise(
        Effect.forEach(
          expired,
          ([botId, slot, epoch]) =>
            slot.active
              ? Effect.void
              : Effect.exit(fromPromise(() => this.dispose(botId, slot, epoch + 1))),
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
    await this.drainSlot(botId, slot, slot.epoch);
  }

  async closeBot(botId: string) {
    this.sessions?.clearSession(botId);
    const slot = this.slots.get(botId);
    if (!slot) return;
    slot.active = undefined;
    await this.retireSession(botId);
  }

  /** Retires idle matching slots without interrupting active turns. */
  async retireIdleMatching(predicate: (slotKey: string) => boolean) {
    const matching = [...this.slots.entries()]
      .filter(([key, slot]) => !slot.active && predicate(key))
      .map(([key]) => key);
    if (!matching.length) return;
    await Promise.allSettled(matching.map((key) => this.retireSession(key)));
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
    await this.drainSlot(botId, slot, slot.epoch);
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
    access,
    turnOrigin,
  }: {
    botId: string;
    driver: HarnessDriver;
    spec: Omit<HarnessSessionSpec, "sessionKey">;
    fingerprint: string;
    beforeSeq: number | undefined;
    fallbackLastSeq?: number;
    allowResume: boolean;
    dynamicHashes?: { memoryHash: string; tasksHash: string };
    access: SessionAccess;
    turnOrigin?: MessageOrigin;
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
      } = materializeMcpServers(spec.mcpServers, resumeSessionKey, access);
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
    const systemPrompt = this.handoff(botId, handoffBeforeSeq, spec.systemPrompt, turnOrigin);
    const {
      mcpServers,
      touch: touchMcp,
      revoke: revokeMcp,
    } = materializeMcpServers(spec.mcpServers, sessionKey, access);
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
    epoch: number,
    session: HarnessSession,
    scope: Scope.Closeable,
    touchMcp: () => void,
    harness: HarnessDriverId,
    spec: Omit<HarnessSessionSpec, "sessionKey">,
    fingerprint: string,
    openMode: SessionOpenMode,
    unverifiedResume: boolean,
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
      model: spec.model,
      tuning: sessionTuning(spec),
      fingerprint,
      openMode,
      unverifiedResume,
      providerSessionId: session.providerSessionId,
      syncedMemoryHash,
      syncedTasksHash,
      lastSeq,
      seenRunIds: new Set(seenRunIds),
      preRotationFlushed: false,
      compactions: 0,
      onEvent,
      idleSince,
      contextTokens,
      contextWindow,
    };
    slot.phase = { kind: "live", epoch, session: entry };
    const unsubscribe = session.events((event) => {
      if (this.liveOf(slot) !== entry) return;
      const active = slot.active;
      // In a turn or between turns, so the next one sends everything again.
      if (event.type === "context.compacted") {
        entry.compacted = true;
        entry.compactions += 1;
        entry.syncedMemoryHash = "";
        entry.syncedTasksHash = "";
        if (this.sessions?.getSession(botId)?.baseFingerprint === entry.fingerprint) {
          this.sessions.updateSessionProgress(botId, {
            syncedMemoryHash: "",
            syncedTasksHash: "",
            updatedAt: this.now(),
          });
        }
      }
      if (event.type === "session.closed") {
        void this.dispose(botId, slot, epoch + 1).catch(() => {});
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
        const now = this.now();
        if (
          entry.lastEventTouchAt === undefined ||
          now - entry.lastEventTouchAt >= EVENT_TOUCH_INTERVAL_MS
        ) {
          entry.lastEventTouchAt = now;
          entry.touchMcp();
        }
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
    if (this.liveOf(slot) !== entry) {
      unsubscribe();
      this.stopTurnKeepAlive(entry);
    } else {
      Effect.runSync(
        Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            this.stopTurnKeepAlive(entry);
            unsubscribe();
          }),
        ),
      );
    }
    return entry;
  }

  private enforceIdleLimit() {
    const idle: {
      botId: string;
      slot: Slot<T>;
      epoch: number;
      idleSince: number;
      order: number;
    }[] = [];
    let order = 0;
    for (const [botId, slot] of this.slots.entries()) {
      if (slot.active || slot.phase.kind !== "live") continue;
      if (slot.phase.session.idleSince === undefined) continue;
      idle.push({
        botId,
        slot,
        epoch: slot.phase.epoch,
        idleSince: slot.phase.session.idleSince,
        order: order++,
      });
    }
    if (idle.length <= this.maxIdleSessions) return;
    idle.sort((a, b) => a.idleSince - b.idleSince || a.order - b.order);
    const evictCount = idle.length - this.maxIdleSessions;
    for (let i = 0; i < evictCount; i += 1) {
      const target = idle[i]!;
      void this.dispose(target.botId, target.slot, target.epoch + 1).catch(() => {});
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
      if (slot.active || slot.phase.kind !== "live") continue;
      if (slot.phase.session.idleSince === undefined) continue;
      const expiresAt = slot.phase.session.idleSince + this.idleTtlMs;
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

  private async dispose(botId: string, slot: Slot<T>, maxEpoch?: number): Promise<void> {
    while (true) {
      const { phase } = slot;
      if (phase.kind === "closing") {
        if (maxEpoch !== undefined && phase.epoch >= maxEpoch) return;
        await phase.promise;
        continue;
      }
      if (phase.kind !== "live") return;
      if (maxEpoch !== undefined && phase.epoch >= maxEpoch) return;
      const { epoch, session: live } = phase;
      const closing = Effect.runPromise(Scope.close(live.scope, Exit.void)).finally(() => {
        if (slot.phase.kind === "closing" && slot.phase.promise === closing) {
          slot.phase = { kind: "empty" };
        }
        this.prune(botId, slot);
        this.scheduleReaper();
      });
      slot.phase = { kind: "closing", epoch, promise: closing };
      await closing;
      return;
    }
  }

  private prune(botId: string, slot: Slot<T>) {
    if (this.slots.get(botId) === slot && !slot.active && slot.phase.kind === "empty") {
      this.slots.delete(botId);
    }
  }

  private handoff(
    botId: string,
    beforeSeq: number | undefined,
    prompt?: string,
    turnOrigin?: MessageOrigin,
  ): string | undefined {
    const summary = this.sessions?.getSummary(botId);
    const history = this.transcripts.forPrompt(botId, turnOrigin);
    return buildStructuredHandoff(history, summary, beforeSeq, prompt);
  }
}
