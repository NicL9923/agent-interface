const DAY_MS = 24 * 60 * 60_000;

/** Parses an `"HH:MM"` 24-hour clock string into milliseconds since midnight. */
export function parseClockMs(value: string): number {
  const [hour, minute] = value.split(":").map(Number);
  return ((hour ?? 0) * 60 + (minute ?? 0)) * 60_000;
}

/**
 * Whether `now` falls inside the `[start, end)` local-time quiet window in `timezone`.
 * When `start === end`, the window is empty and always returns `false`.
 * When `start > end`, the window wraps across midnight (`time >= start || time < end`).
 */
export function isTimeInQuietHours(
  startClock: string,
  endClock: string,
  timezone: string | undefined,
  now: Date | number = Date.now(),
): boolean {
  const start = parseClockMs(startClock);
  const end = parseClockMs(endClock);
  if (start === end) return false;
  const date = typeof now === "number" ? new Date(now) : now;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0) % 24;
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
  const time = ((hour * 60 + minute) * 60_000) % DAY_MS;
  return start < end ? time >= start && time < end : time >= start || time < end;
}
