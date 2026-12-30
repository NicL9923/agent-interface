import { randomUUID } from "node:crypto";
import { Conflict, NotFound, assistantNotFoundMessage } from "../../shared/errors.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import { validBotId, type ConversationListener } from "../../shared/types.js";
import type { Store } from "../store.js";
import type { HarnessDriver } from "./driver.js";
import type { ActiveTurn } from "./turn-engine.js";

/** Creates the canonical error for missing, archived, or deleting assistants. */
export const missingBot = () => new NotFound(assistantNotFoundMessage, "assistant_not_found");

/** Startup hooks supplied by wired harness services. */
export interface HarnessRuntimeStartTargets {
  reportInterruptedGroups: () => void;
  finishPendingDeletions: () => Promise<void>;
  startSubmissions: () => number;
}

/** Teardown hooks supplied by wired harness services. */
export interface HarnessRuntimeCloseTargets {
  unwatchApprovals: () => void;
  abortMaintenance: () => Promise<void>[];
  clearProbeCache: () => void;
  closeVault: () => void;
  closeGroups: () => void;
  stopActiveTurns: () => void;
  stopRoutines: () => Promise<void>;
  closeCoordinator: () => Promise<void>;
  closeGroupCoordinator: () => Promise<void>;
  drivers: readonly HarnessDriver[];
  clearAclCache: () => void;
}

/** Runtime state, bot availability, listener registries, and startup/teardown orchestration. */
export interface HarnessRuntimeLifecycle {
  readonly bootId: string;
  readonly deleting: Set<string>;
  readonly preparations: Map<string, Set<Promise<void>>>;
  isClosed: () => boolean;
  assertOpen: () => void;
  version: (botId: string) => string;
  availableBot: (bot: Pick<ManagedBotRecord, "id" | "archivedAt">) => boolean;
  getBot: (id: string) => ManagedBotRecord | undefined;
  requireBot: (id: string) => ManagedBotRecord;
  rotateBotLifetime: (botId: string) => void;
  invalidateBotLifetime: (botId: string) => void;
  botLifetime: (botId: string) => string | undefined;
  trackPreparation: <T>(botId: string, work: Promise<T>) => Promise<T>;
  trackBotWork: <T>(botId: string, work: () => Promise<T>) => Promise<T>;
  changed: (botId: string, ...args: Parameters<ConversationListener>) => void;
  rosterChanged: () => void;
  notifyTurnFollowers: (botId: string) => void;
  structural: (botId: string, turn?: ActiveTurn, urgent?: boolean) => void;
  notifyHandoffChanged: (botId: string) => void;
  watch: (botId: string, listener: ConversationListener) => () => void;
  followTurns: (botId: string, restored: () => void) => () => void;
  watchRoster: (listener: () => void) => () => void;
  start: (targets: HarnessRuntimeStartTargets) => number;
  close: (targets: HarnessRuntimeCloseTargets) => Promise<void>;
}

/** Creates the lifecycle coordinator shared across runtime services and the runtime facade. */
export function createHarnessRuntimeLifecycle(store: Store): HarnessRuntimeLifecycle {
  const watching = new Map<string, Set<ConversationListener>>();
  const turnFollowers = new Map<string, Set<() => void>>();
  const rosterWatchers = new Set<() => void>();
  const deleting = new Set<string>();
  const preparations = new Map<string, Set<Promise<void>>>();
  const botLifetimes = new Map<string, string>();
  const pendingCleanupRuns = new Set<Promise<void>>();
  const bootId = randomUUID();
  let closed = false;
  let closing: Promise<void> | undefined;

  const availableBot = ({ id, archivedAt }: Pick<ManagedBotRecord, "id" | "archivedAt">) =>
    validBotId(id) &&
    archivedAt == null &&
    !deleting.has(id) &&
    !store.managedBots.hasPendingDeletion(id);

  const getBot = (id: string) => {
    const bot = store.managedBots.getManagedBot(id);
    return bot && availableBot(bot) ? bot : undefined;
  };

  const requireBot = (id: string) => {
    const bot = getBot(id);
    if (!bot) throw missingBot();
    return bot;
  };

  const assertOpen = () => {
    if (closed) throw new Conflict("The harness runtime is closed.", "closed");
  };

  function rotateBotLifetime(botId: string) {
    botLifetimes.set(botId, randomUUID());
  }

  function invalidateBotLifetime(botId: string) {
    botLifetimes.delete(botId);
  }

  function botLifetime(botId: string): string | undefined {
    const bot = getBot(botId);
    if (!bot) return undefined;
    let token = botLifetimes.get(botId);
    if (!token) {
      token = randomUUID();
      botLifetimes.set(botId, token);
    }
    return token;
  }

  function trackPreparation<T>(botId: string, work: Promise<T>): Promise<T> {
    const pending = preparations.get(botId) ?? new Set<Promise<void>>();
    preparations.set(botId, pending);
    const settled = work.then(
      () => {},
      () => {},
    );
    pending.add(settled);
    void settled.then(() => {
      pending.delete(settled);
      if (!pending.size) preparations.delete(botId);
    });
    return work;
  }

  function trackBotWork<T>(botId: string, work: () => Promise<T>): Promise<T> {
    assertOpen();
    if (deleting.has(botId) || !getBot(botId)) throw missingBot();
    return trackPreparation(botId, work());
  }

  function changed(botId: string, ...args: Parameters<ConversationListener>) {
    for (const listener of watching.get(botId) ?? []) listener(...args);
  }

  function rosterChanged() {
    for (const listener of rosterWatchers) listener();
  }

  function notifyTurnFollowers(botId: string) {
    for (const restored of turnFollowers.get(botId) ?? []) restored();
  }

  function structural(botId: string, turn?: ActiveTurn, urgent = false) {
    const generation = store.queue.bumpVersion(botId);
    changed(botId, urgent ? "urgent" : undefined, turn ? `${bootId}:0:${generation}` : undefined);
    if (turn) notifyTurnFollowers(botId);
  }

  function notifyHandoffChanged(botId: string) {
    if (!closed) {
      structural(botId);
      rosterChanged();
    }
  }

  function watch(botId: string, listener: ConversationListener) {
    const listeners = watching.get(botId) ?? new Set<ConversationListener>();
    const entry: ConversationListener = (...args) => listener(...args);
    watching.set(botId, listeners);
    listeners.add(entry);
    return () => {
      listeners.delete(entry);
      if (!listeners.size && watching.get(botId) === listeners) watching.delete(botId);
    };
  }

  function followTurns(botId: string, restored: () => void) {
    const followers = turnFollowers.get(botId) ?? new Set<() => void>();
    const entry = () => restored();
    turnFollowers.set(botId, followers);
    followers.add(entry);
    return () => {
      followers.delete(entry);
      if (!followers.size && turnFollowers.get(botId) === followers) turnFollowers.delete(botId);
    };
  }

  function watchRoster(listener: () => void) {
    rosterWatchers.add(listener);
    return () => {
      rosterWatchers.delete(listener);
    };
  }

  function start(targets: HarnessRuntimeStartTargets): number {
    targets.reportInterruptedGroups();
    const cleanup = targets.finishPendingDeletions();
    pendingCleanupRuns.add(cleanup);
    void cleanup.finally(() => pendingCleanupRuns.delete(cleanup));
    return targets.startSubmissions();
  }

  function close(targets: HarnessRuntimeCloseTargets): Promise<void> {
    return (closing ??= (async () => {
      closed = true;
      targets.unwatchApprovals();
      const maintenancePromises = targets.abortMaintenance();
      targets.clearProbeCache();
      targets.closeVault();
      targets.closeGroups();
      targets.stopActiveTurns();
      const results = await Promise.allSettled([
        targets.stopRoutines(),
        targets.closeCoordinator(),
        targets.closeGroupCoordinator(),
        ...maintenancePromises,
        ...[...preparations.values()].flatMap((pending) => [...pending]),
        ...[...pendingCleanupRuns],
      ]);
      const driverResults = await Promise.allSettled(
        targets.drivers.map(async (driver) => driver.close?.()),
      );
      watching.clear();
      turnFollowers.clear();
      rosterWatchers.clear();
      targets.clearAclCache();
      const failures = [...results, ...driverResults].flatMap((result): unknown[] =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length) throw new AggregateError(failures, "Harness runtime teardown failed.");
    })());
  }

  return {
    bootId,
    deleting,
    preparations,
    isClosed: () => closed,
    assertOpen,
    version: (botId: string) => `${bootId}:0:${store.queue.version(botId)}`,
    availableBot,
    getBot,
    requireBot,
    rotateBotLifetime,
    invalidateBotLifetime,
    botLifetime,
    trackPreparation,
    trackBotWork,
    changed,
    rosterChanged,
    notifyTurnFollowers,
    structural,
    notifyHandoffChanged,
    watch,
    followTurns,
    watchRoster,
    start,
    close,
  };
}
