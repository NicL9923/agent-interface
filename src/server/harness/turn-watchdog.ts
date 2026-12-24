import type { HarnessEvent } from "./driver.js";

export interface TurnTimeLimits {
  /** Silence allowed while no tool is running. */
  idleMs: number;
  /** Silence allowed while a tool is running: builds and downloads can be quiet for a long time. */
  toolIdleMs: number;
  /** Longest one tool call may hold a turn open, however much the driver reports. */
  toolMs: number;
  /** Longest the whole turn may run. Omitted for a turn that a person is watching and can stop. */
  totalMs?: number;
}

/** Default inactivity limit before a wedged turn is stopped. */
export const DEFAULT_TURN_IDLE_TIMEOUT_MS = 12 * 60_000;
export const DEFAULT_TURN_TOOL_IDLE_TIMEOUT_MS = 45 * 60_000;
export const DEFAULT_TURN_TOOL_TIMEOUT_MS = 60 * 60_000;
/** Longest a turn that nobody is watching may run. */
export const DEFAULT_UNATTENDED_TURN_TIMEOUT_MS = 60 * 60_000;

/**
 * How often a turn is checked for waiting on a person. An answer says nothing to the watchdog, so a
 * wait must be seen while it lasts for the turn to get a fresh window after it. Nobody reads and
 * answers a request faster than this.
 */
const WAIT_CHECK_MS = 5_000;

export type TurnLimit = "idle" | "tool" | "total";

export class TurnTimeoutError extends Error {
  override readonly name = "TurnTimeoutError";
  constructor(
    readonly limit: TurnLimit,
    readonly limitMs: number,
  ) {
    super(`Turn passed its ${limit} limit of ${limitMs}ms`);
  }
}

export interface TurnWatchdog {
  /** Counts a harness event for the turn as activity and tracks which tools are running. */
  observe(event: HarnessEvent): void;
  /** Starts a fresh idle window for a retried attempt. The total limit keeps running. */
  restart(): void;
  stop(): void;
}

export function createTurnWatchdog({
  limits: { idleMs, toolIdleMs, toolMs, totalMs },
  isWaiting = () => false,
  onExpire,
}: {
  limits: TurnTimeLimits;
  /** True while the turn waits on a person. No limit counts against that wait. */
  isWaiting?: () => boolean;
  onExpire: (error: TurnTimeoutError) => void;
}): TurnWatchdog {
  let startedAt = Date.now();
  let lastActivity = startedAt;
  /** Start time of each running tool call. */
  const tools = new Map<string, number>();
  let paused = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerAt = Infinity;

  const usable = (ms: number | undefined): ms is number =>
    ms !== undefined && Number.isFinite(ms) && ms > 0;

  /** The next limit to pass, as the time it passes and the error that says which. */
  function next(): { at: number; limit: TurnLimit; limitMs: number } | undefined {
    const candidates: { from: number; limit: TurnLimit; limitMs: number | undefined }[] =
      tools.size > 0
        ? [
            { from: lastActivity, limit: "tool", limitMs: toolIdleMs },
            { from: Math.min(...tools.values()), limit: "tool", limitMs: toolMs },
          ]
        : [{ from: lastActivity, limit: "idle", limitMs: idleMs }];
    candidates.push({ from: startedAt, limit: "total", limitMs: totalMs });
    return candidates
      .flatMap(({ from, limit, limitMs }) =>
        usable(limitMs) ? [{ at: from + limitMs, limit, limitMs }] : [],
      )
      .sort((a, b) => a.at - b.at)[0];
  }

  function clear() {
    clearTimeout(timer);
    timer = undefined;
    timerAt = Infinity;
  }

  /** Keeps one timer no later than the next limit or check. A limit that moved later is re-read on firing. */
  function schedule() {
    if (stopped) return;
    const limit = next();
    if (!limit) return;
    const at = Math.min(limit.at, Date.now() + Math.min(WAIT_CHECK_MS, limit.limitMs / 4));
    if (timer !== undefined && timerAt <= at) return;
    clear();
    timerAt = at;
    timer = setTimeout(fire, Math.max(0, at - Date.now()));
    timer.unref?.();
  }

  function renew() {
    const now = Date.now();
    startedAt = now;
    lastActivity = now;
    for (const callId of tools.keys()) tools.set(callId, now);
  }

  /** A check that cannot be made counts as waiting, so a storage fault never ends a turn. */
  function waiting() {
    try {
      return isWaiting();
    } catch {
      return true;
    }
  }

  function fire() {
    timer = undefined;
    timerAt = Infinity;
    if (stopped) return;
    if (waiting()) {
      // Keep the turn alive while it waits, and grant a full fresh window once answered.
      paused = true;
      renew();
      return schedule();
    }
    if (paused) {
      paused = false;
      renew();
      return schedule();
    }
    const limit = next();
    if (!limit) return;
    if (Date.now() < limit.at) return schedule();
    stopped = true;
    onExpire(new TurnTimeoutError(limit.limit, limit.limitMs));
  }

  schedule();

  return {
    observe(event) {
      if (stopped) return;
      lastActivity = Date.now();
      paused = event.type === "question.asked";
      // The driver bounds this wait itself, and a tool still running behind it was left on purpose.
      if (event.type === "turn.waiting") tools.clear();
      else if (event.type === "tool.started") tools.set(event.callId, lastActivity);
      else if (event.type === "tool.completed") tools.delete(event.callId);
      else if (
        event.type === "turn.completed" ||
        event.type === "turn.failed" ||
        event.type === "session.closed"
      )
        tools.clear();
      schedule();
    },
    restart() {
      if (stopped) return;
      tools.clear();
      paused = false;
      lastActivity = Date.now();
      schedule();
    },
    stop() {
      stopped = true;
      clear();
    },
  };
}
