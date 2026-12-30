import type { FailedRoom, RoutineResult } from "./collaboration.js";
import type { Message, Preferences } from "./types.js";

/**
 * Routine runs shown in a conversation: each run's normalized status, where it falls among the
 * conversation's turns, and which runs a delivered scheduled message already shows. Pure, so the
 * web and its tests share one rule; the iOS app mirrors it in RoutineRuns.swift.
 */
// "stopped" was cancelled on request and "missed" never ran while the server was off: neither succeeded nor failed.
export const routineRunStatuses = [
  "succeeded",
  "failed",
  "running",
  "stopped",
  "missed",
  "skipped",
  "unknown",
] as const;
export type RoutineRunStatus = (typeof routineRunStatuses)[number];
export interface RoutineRun {
  /** The routine result ID, which the result output route reads. */
  id: string;
  routineId: string;
  routineName: string;
  startedAt?: string;
  finishedAt?: string;
  status: RoutineRunStatus;
  skipReason?: string;
  nextRunAt?: string;
  /** It ran, but its output could not be delivered. */
  deliveryFailed?: boolean;
  error?: string;
  preview?: string;
  previewOnly: boolean;
  failedRooms?: FailedRoom[];
}
export interface RoutineRunPage {
  runs: RoutineRun[];
  /** Routines whose history the server could not read this time. Their runs are missing, not absent. */
  unavailable: string[];
}

/** Any status the server did not name, or named in a newer way, reads as unknown. */
export const runStatus = (value: unknown): RoutineRunStatus =>
  routineRunStatuses.includes(value as RoutineRunStatus) ? (value as RoutineRunStatus) : "unknown";

export function routineRun(
  routine: { id: string; name: string },
  result: RoutineResult,
): RoutineRun {
  return {
    id: result.id,
    routineId: routine.id,
    routineName: routine.name,
    status: runStatus(result.status),
    previewOnly: result.previewOnly,
    ...(result.startedAt !== undefined ? { startedAt: result.startedAt } : {}),
    ...(result.finishedAt !== undefined ? { finishedAt: result.finishedAt } : {}),
    ...(result.skipReason !== undefined ? { skipReason: result.skipReason } : {}),
    ...(result.nextRunAt !== undefined ? { nextRunAt: result.nextRunAt } : {}),
    ...(result.deliveryFailed ? { deliveryFailed: true } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.preview !== undefined ? { preview: result.preview } : {}),
    ...(result.failedRooms !== undefined ? { failedRooms: result.failedRooms } : {}),
  };
}

/** When the run happened, in milliseconds: its start, else its finish. NaN when undated. */
export const runTime = (run: Pick<RoutineRun, "startedAt" | "finishedAt">) =>
  Date.parse(run.startedAt ?? run.finishedAt ?? "");

/** What a run says about group chats it could not post to. */
export const failedRoomsText = (run: Pick<RoutineRun, "failedRooms">) =>
  run.failedRooms?.length
    ? `Couldn't post to ${run.failedRooms.map((room) => room.name).join(", ")}.`
    : undefined;

type Delivered = Pick<RoutineRun, "status" | "deliveryFailed" | "failedRooms">;

/** The words that go with the status dot, so the dot never carries meaning alone. */
export function runStatusLabel(run: Delivered) {
  if (run.status === "succeeded" && run.deliveryFailed) return "Finished, not delivered";
  if (run.status === "succeeded" && run.failedRooms?.length) return "Finished, group post failed";
  return {
    succeeded: "Succeeded",
    failed: "Failed",
    running: "Running",
    stopped: "Stopped",
    missed: "Didn't run",
    skipped: "Skipped",
    unknown: "Status unknown",
  }[run.status];
}
/** The dot's color class: a delivery failure warns like a run that needs a look. */
export const runTone = (run: Delivered) =>
  run.status === "succeeded" && (run.deliveryFailed || run.failedRooms?.length)
    ? "warning"
    : run.status;

/** Whether this person hid a routine's runs from its assistant's chat. Shown by default. */
export const runsHidden = (
  preferences: Pick<Preferences, "hiddenRoutineRuns">,
  botId: string,
  routineId: string,
) =>
  !!preferences.hiddenRoutineRuns?.some(
    (entry) => entry.botId === botId && entry.routineId === routineId,
  );
export function withRunsShown<T extends Pick<Preferences, "hiddenRoutineRuns">>(
  preferences: T,
  botId: string,
  routineId: string,
  shown: boolean,
): T {
  const rest = (preferences.hiddenRoutineRuns ?? []).filter(
    (entry) => entry.botId !== botId || entry.routineId !== routineId,
  );
  // Already in the asked-for state: the same value, so running this twice changes nothing.
  const hidden = rest.length !== (preferences.hiddenRoutineRuns ?? []).length;
  if (hidden === !shown) return preferences;
  return { ...preferences, hiddenRoutineRuns: shown ? rest : [...rest, { botId, routineId }] };
}

/**
 * The runs that belong in the loaded part of the conversation: dated, not hidden, and no older
 * than its oldest loaded message unless the history reaches the start. Paging earlier history
 * then brings in earlier runs with it, so the transcript never shows a run without its neighbors.
 */
export function runsInWindow(
  runs: RoutineRun[],
  window: { oldest?: string; complete: boolean; hidden(routineId: string): boolean },
) {
  const oldest = Date.parse(window.oldest ?? "");
  if (!window.complete && Number.isNaN(oldest)) return [];
  return runs
    .filter((run) => {
      const at = runTime(run);
      return (
        !Number.isNaN(at) && !window.hidden(run.routineId) && (window.complete || at >= oldest)
      );
    })
    .sort((a, b) => runTime(a) - runTime(b));
}

// Both delivery forms name the routine. The `[Cronjob …]` form and a "[bot:profile] " name prefix remain for
// routines and history the retired migrator imported (c33d1640, `bot-migrator.ts`).
export const CRON_PROMPT_PREFIX = /^\[Cronjob "([^\n]+)" output [—-] scheduled job/u;
export const CRON_DELIVERY_PREFIX = /^\[Cron delivery: ([^\n\]]+)\]/u;
export const formatCronDeliveryPrefix = (routineName: string) => `[Cron delivery: ${routineName}]`;
export function parseCronDeliveryPrefix(text: string): string | undefined {
  const match = CRON_DELIVERY_PREFIX.exec(text);
  return match ? match[1] : undefined;
}
export function stripCronDeliveryPrefix(text: string): string {
  return text.replace(/^\[Cron delivery:[^\n\]]*\]\s*\n*/u, "");
}
const plainName = (name: string) =>
  name
    .replace(/^\[bot:[^\]]+\]\s*/u, "")
    .trim()
    .toLowerCase();
/** The routine name a scheduled delivery names, or undefined for any other message. */
export function deliveredRoutineName(message: Pick<Message, "text">) {
  const match = CRON_PROMPT_PREFIX.exec(message.text) ?? CRON_DELIVERY_PREFIX.exec(message.text);
  const name = match?.[1];
  return name === undefined ? undefined : plainName(name);
}
/** A delivery lands after its run finishes, usually within seconds; a slow agent turn can take minutes. */
export const DELIVERY_BEFORE_MS = 60_000;
export const DELIVERY_AFTER_MS = 30 * 60_000;
const ROUTINE_RUN_MESSAGE_PREFIX = "routine-run-";

function canonicalRunId(message: { id?: string; origin?: Message["origin"] }): string | undefined {
  const originRunId = message.origin?.runId?.trim();
  if (originRunId) return originRunId;
  if (message.id?.startsWith(ROUTINE_RUN_MESSAGE_PREFIX)) {
    const suffix = message.id.slice(ROUTINE_RUN_MESSAGE_PREFIX.length);
    if (suffix) return suffix;
  }
  return undefined;
}

function canonicalRoutineId(message: { origin?: Message["origin"] }): string | undefined {
  const originRoutineId = message.origin?.routineId?.trim();
  return originRoutineId || undefined;
}

export type DeliveredRunMessage = Pick<Message, "text" | "createdAt"> &
  Partial<Pick<Message, "id" | "origin">>;

/**
 * The runs a scheduled delivery in the transcript already shows. Matches in strict priority order:
 * 1. Canonical run ID (`origin.runId` or `routine-run-<runId>` message ID)
 * 2. Canonical routine ID (`origin.routineId`) within the delivery window (when canonical run ID is absent)
 * 3. Legacy name-prefix + timestamp heuristic (only when neither canonical run ID nor routine ID is present)
 */
export function deliveredRuns(runs: RoutineRun[], messages: DeliveredRunMessage[]) {
  const claimed = new Set<string>();

  // 1. Canonical run ID match.
  for (const message of messages) {
    const runId = canonicalRunId(message);
    if (!runId) continue;
    const routineId = canonicalRoutineId(message);
    const matched = runs.find(
      (run) =>
        !claimed.has(run.id) &&
        run.id === runId &&
        (routineId === undefined || run.routineId === routineId),
    );
    if (matched) claimed.add(matched.id);
  }

  // 2. Canonical routine ID match within the delivery window (only when canonical run ID is absent).
  for (const message of messages) {
    if (canonicalRunId(message)) continue;
    const routineId = canonicalRoutineId(message);
    if (!routineId) continue;
    const at = Date.parse(message.createdAt ?? "");
    if (Number.isNaN(at)) continue;
    let best: { id: string; gap: number } | undefined;
    for (const run of runs) {
      if (claimed.has(run.id) || run.routineId !== routineId) continue;
      const start = runTime(run),
        end = Date.parse(run.finishedAt ?? "") || start;
      if (Number.isNaN(start) || at < start - DELIVERY_BEFORE_MS || at > end + DELIVERY_AFTER_MS)
        continue;
      const gap = Math.abs(at - end);
      if (!best || gap < best.gap) best = { id: run.id, gap };
    }
    if (best) claimed.add(best.id);
  }

  // 3. Legacy name-prefix + timestamp heuristic only when no canonical run/routine identity is present.
  for (const message of messages) {
    if (canonicalRunId(message) || canonicalRoutineId(message)) continue;
    const name = deliveredRoutineName(message),
      at = Date.parse(message.createdAt ?? "");
    if (!name || Number.isNaN(at)) continue;
    let best: { id: string; gap: number } | undefined;
    for (const run of runs) {
      if (
        claimed.has(run.id) ||
        (plainName(run.routineName) !== name && run.routineId.toLowerCase() !== name)
      )
        continue;
      const start = runTime(run),
        end = Date.parse(run.finishedAt ?? "") || start;
      if (Number.isNaN(start) || at < start - DELIVERY_BEFORE_MS || at > end + DELIVERY_AFTER_MS)
        continue;
      const gap = Math.abs(at - end);
      if (!best || gap < best.gap) best = { id: run.id, gap };
    }
    if (best) claimed.add(best.id);
  }

  // The chat has the message, but only the run says which group chats missed it.
  for (const run of runs) if (run.failedRooms?.length) claimed.delete(run.id);
  return claimed;
}

/**
 * Which runs go before each turn: `slots[i]` precede turn `i`, and `slots[turns.length]` follow the
 * last. A turn is placed at its first dated message; an undated turn keeps the previous turn's time.
 * A run goes before the first turn that started after it, so equal times keep the turn first.
 */
export function placeRuns(turnTimes: (string | undefined)[], runs: RoutineRun[]): RoutineRun[][] {
  const slots: RoutineRun[][] = Array.from({ length: turnTimes.length + 1 }, () => []);
  let previous = -Infinity;
  const times = turnTimes.map((value) => {
    const at = Date.parse(value ?? "");
    previous = Number.isNaN(at) ? previous : Math.max(previous, at);
    return previous;
  });
  for (const run of [...runs].sort((a, b) => runTime(a) - runTime(b))) {
    const at = runTime(run);
    const index = times.findIndex((time) => time > at);
    slots[index === -1 ? turnTimes.length : index]?.push(run);
  }
  return slots;
}

/** How often an open conversation rereads its runs: sooner while one is running. */
export const RUNS_POLL_MS = 60_000;
export const RUNS_RUNNING_POLL_MS = 15_000;
