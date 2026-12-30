import { useEffect, useState } from "react";
import type { ReadPosition } from "../shared/api";
import type { Message } from "../shared/types";
import { dateFormat } from "../time";

export interface TurnDateDivider {
  /** Local calendar day key in YYYY-MM-DD format. */
  key: string;
  /** Friendly label: "Today", "Yesterday", or localized "EEE, MMM d" / "MMM d, yyyy". */
  label: string;
}

export interface UnreadAnchor {
  /** ISO timestamp from initial read-through or readPosition's message. */
  readAt?: string | undefined;
  /** Initial readPosition.messageId captured when opening the chat. */
  readMessageId?: string | undefined;
}

export interface TurnDescriptor {
  /** Primary timestamp of the turn (usually its first dated message). */
  timestamp?: string | undefined;
  /** Message IDs contained in this turn. */
  messageIds: readonly string[];
}

export interface TurnDividers {
  /** Day divider shown before turn `index`, or undefined when same day as previous dated turn. */
  days: (TurnDateDivider | undefined)[];
  /** Index of the first unread turn where the "New messages" divider appears, or -1 if none. */
  unreadIndex: number;
}

const DAY_MS = 86_400_000;
const SAME_YEAR_DAY_FORMAT: Intl.DateTimeFormatOptions = {
  weekday: "short",
  month: "short",
  day: "numeric",
};
const PRIOR_YEAR_DAY_FORMAT: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
  year: "numeric",
};

const parseTime = (value: string | number | Date | undefined): Date | undefined => {
  if (value === undefined || value === "") return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

const dayNumber = (date: Date) =>
  Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;

/** Local calendar day key (`YYYY-MM-DD`), or undefined if the timestamp is absent or invalid. */
export function calendarDayKey(value: string | number | Date | undefined): string | undefined {
  const date = parseTime(value);
  if (!date) return undefined;
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Friendly divider label for a turn's calendar day:
 * "Today", "Yesterday", localized "EEE, MMM d" for the same year, or "MMM d, yyyy" for prior years.
 */
export function formatDayLabel(
  value: string | number | Date,
  { now = Date.now(), locale }: { now?: number; locale?: string } = {},
): string {
  const date = parseTime(value);
  if (!date) return "";
  const current = new Date(now);
  const diff = dayNumber(date) - dayNumber(current);
  if (diff === 0) return "Today";
  if (diff === -1) return "Yesterday";
  if (date.getFullYear() === current.getFullYear()) {
    return dateFormat(locale, SAME_YEAR_DAY_FORMAT).format(date);
  }
  return dateFormat(locale, PRIOR_YEAR_DAY_FORMAT).format(date);
}

/**
 * Captures the initial unread boundary once when opening a chat, combining the server's saved
 * `readPosition` with any prior session `readThroughAt` timestamp. Returns null when the chat has
 * no prior read position or read-through timestamp.
 */
export function captureUnreadAnchor(
  messages: readonly Pick<Message, "id" | "createdAt">[],
  readPosition: ReadPosition | null | undefined,
  readThroughAt?: string,
): UnreadAnchor | null {
  const readMessageId =
    readPosition?.messageId && !readPosition.messageId.endsWith("-inflight")
      ? readPosition.messageId
      : undefined;
  const positionedAt = readMessageId
    ? messages.find((message) => message.id === readMessageId)?.createdAt
    : undefined;
  const positionedMs = parseTime(positionedAt)?.getTime();
  const throughMs = parseTime(readThroughAt)?.getTime();
  let readAt: string | undefined;
  if (positionedMs !== undefined && throughMs !== undefined) {
    readAt = throughMs >= positionedMs ? readThroughAt : positionedAt;
  } else {
    readAt = positionedAt ?? (throughMs !== undefined ? readThroughAt : undefined);
  }
  if (!readAt && !readMessageId) return null;
  return { readAt, readMessageId };
}

/**
 * Index of the first turn newer than the initial read boundary, or -1 when everything is read or
 * no boundary was captured.
 */
export function unreadTurnIndex(
  turns: readonly TurnDescriptor[],
  anchor: UnreadAnchor | null | undefined,
): number {
  if (!anchor || turns.length === 0) return -1;
  const readMs = parseTime(anchor.readAt)?.getTime();
  const positionedTurn = anchor.readMessageId
    ? turns.findIndex((turn) => turn.messageIds.includes(anchor.readMessageId!))
    : -1;
  if (positionedTurn >= 0) {
    const nextIndex = positionedTurn + 1;
    if (nextIndex >= turns.length) return -1;
    if (readMs !== undefined) {
      for (let index = nextIndex; index < turns.length; index++) {
        const turnMs = parseTime(turns[index]?.timestamp)?.getTime();
        if (turnMs === undefined || turnMs > readMs) return index;
      }
      return -1;
    }
    return nextIndex;
  }
  if (readMs === undefined) return -1;
  return turns.findIndex((turn) => {
    const turnMs = parseTime(turn.timestamp)?.getTime();
    return turnMs !== undefined && turnMs > readMs;
  });
}

/** Milliseconds remaining until the next local calendar midnight. */
export function msUntilNextLocalMidnight(now = Date.now()): number {
  const date = new Date(now);
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0);
  return Math.max(1, next.getTime() - now);
}

/** Tracks the local calendar day, updating at local midnight and when the page becomes visible. */
export function useLocalDay(): { key: string; at: number } {
  const [day, setDay] = useState(() => {
    const now = Date.now();
    return { key: calendarDayKey(now) ?? "", at: now };
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sync = () => {
      const now = Date.now();
      const nextKey = calendarDayKey(now) ?? "";
      setDay((previous) => (previous.key === nextKey ? previous : { key: nextKey, at: now }));
      clearTimeout(timer);
      timer = setTimeout(sync, msUntilNextLocalMidnight(now));
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") sync();
    };
    timer = setTimeout(sync, msUntilNextLocalMidnight());
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return day;
}

/**
 * Computes day dividers and the optional "New messages" divider placement for a list of turns.
 */
export function planTurnDividers(
  turns: readonly TurnDescriptor[],
  {
    unreadAnchor,
    now = Date.now(),
    locale,
  }: {
    unreadAnchor?: UnreadAnchor | null | undefined;
    now?: number | undefined;
    locale?: string | undefined;
  } = {},
): TurnDividers {
  let previousDay: string | undefined;
  const days = turns.map((turn): TurnDateDivider | undefined => {
    const key = calendarDayKey(turn.timestamp);
    if (!key || key === previousDay) return undefined;
    previousDay = key;
    return {
      key,
      label: formatDayLabel(turn.timestamp!, {
        now,
        ...(locale !== undefined ? { locale } : {}),
      }),
    };
  });
  const unreadIndex = unreadTurnIndex(turns, unreadAnchor);
  return { days, unreadIndex };
}
