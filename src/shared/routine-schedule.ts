export const SECOND_MS = 1_000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

const INTERVAL_SCHEDULE_REGEX =
  /^(?:every\s+)?(\d+)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/i;

/**
 * Parses an interval schedule such as `"every 5s"`, `"30m"`, `"every 2h"`, or `"every 1d"`
 * into milliseconds, or `undefined` when `schedule` is not an interval expression.
 */
export function parseIntervalScheduleMs(schedule: string): number | undefined {
  const match = INTERVAL_SCHEDULE_REGEX.exec(schedule.trim());
  const rawUnit = match?.[2];
  if (!match || !rawUnit) return undefined;
  const amount = Number(match[1]);
  const unit = rawUnit.toLowerCase()[0];
  const multiplier =
    unit === "s" ? SECOND_MS : unit === "m" ? MINUTE_MS : unit === "h" ? HOUR_MS : DAY_MS;
  return amount * multiplier;
}

/**
 * Formats a positive millisecond interval using the largest whole unit (`d`, `h`, `m`, `s`).
 * Non-positive values or sub-second remainders fall back to their numeric millisecond string.
 */
export function formatIntervalSchedule(ms: number): string {
  if (Number.isFinite(ms) && ms > 0) {
    if (ms % DAY_MS === 0) return `every ${ms / DAY_MS}d`;
    if (ms % HOUR_MS === 0) return `every ${ms / HOUR_MS}h`;
    if (ms % MINUTE_MS === 0) return `every ${ms / MINUTE_MS}m`;
    if (ms % SECOND_MS === 0) return `every ${ms / SECOND_MS}s`;
  }
  return String(ms);
}

/** Minutes between runs for an interval schedule, or NaN when the schedule is not an interval. */
export function scheduleMinutes(schedule: string): number {
  const ms = parseIntervalScheduleMs(schedule);
  return ms === undefined ? NaN : ms / MINUTE_MS;
}
