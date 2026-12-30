import type { Bot, Message, Preferences, Routine } from "./types.js";
import { handoffTarget, isBotHandoffTool } from "./message-origin.js";
import { scheduleMinutes } from "./routine-schedule.js";

export { scheduleMinutes };

/**
 * A member's main assistant and its check-ins: who may be one, how often it checks in, and how a
 * check-in that finds nothing stays silent. Pure, so the server, the web and their tests share one
 * rule; the iOS app mirrors it in MainAssistant.swift.
 */

/** Check-ins run every 1 to 4 whole hours. Never more often: each one is a model run. */
export const CHECK_IN_HOURS = { min: 1, max: 4, default: 2 } as const;
/** The name the managed routine has in every routine list. */
export const CHECK_IN_ROUTINE_NAME = "Check-ins";
/** The name the managed morning brief routine has in every routine list. */
export const MORNING_BRIEF_ROUTINE_NAME = "Morning brief";
/** Default 24h local time for a member's daily morning brief. */
export const MORNING_BRIEF_DEFAULT_TIME = "07:30";

export const CLOCK_24H_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Whether `value` is a valid named IANA timezone identifier (numeric UTC offsets are rejected). */
export function isValidIanaTimezone(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** What sharing a main assistant switches off, as words for the warning, or "" for nothing. */
export const sharingTurnsOff = (on: { checkIns: boolean; morningBrief: boolean }): string =>
  [on.checkIns && "check-ins", on.morningBrief && "morning brief"].filter(Boolean).join(" and ");

/** Whether a routine is server-managed (Check-ins or Morning brief) and cannot be edited directly. */
export const isManagedRoutine = (routine: Pick<Routine, "managed"> | undefined): boolean =>
  routine?.managed !== undefined;

/** Whether `timeOfDay` is a valid 24-hour HH:MM clock time. */
export const validMorningBriefTime = (value: unknown): value is string =>
  typeof value === "string" && CLOCK_24H_REGEX.test(value);

/** Daily cron expression for a valid HH:MM clock time (e.g. "07:30" -> "30 7 * * *"). */
export function morningBriefCron(timeOfDay: string): string {
  const match = CLOCK_24H_REGEX.exec(timeOfDay);
  if (!match) return "30 7 * * *";
  return `${Number(match[2])} ${Number(match[1])} * * *`;
}

/**
 * Only a member's own personal assistant can be their main one. Its routines, deliveries and
 * followers are scoped to its profile, so only an owned personal assistant keeps check-ins private
 * to that member. Shared assistants and older personal ones without a recorded owner are excluded.
 */
export const mainEligible = (
  bot: { shared?: boolean; ownerId?: string } | undefined,
  userId: string,
) => !!bot && bot.shared === false && bot.ownerId === userId;

/**
 * Whether it can be chosen as the main assistant. A topic channel belongs to a main assistant, so it
 * is left out, though one already chosen keeps working.
 */
export const mainCandidate = (
  bot: { shared?: boolean; ownerId?: string; topicChannel?: boolean } | undefined,
  userId: string,
) => mainEligible(bot, userId) && !bot?.topicChannel;

/** Why an assistant cannot be this member's main one, in words for the picker, or undefined when it can. */
export function mainIneligibleReason(
  bot: { shared?: boolean; ownerId?: string },
  userId: string,
): string | undefined {
  if (mainEligible(bot, userId)) return undefined;
  if (bot.shared !== false)
    return "Shared with the household. Check-ins stay private only on your own personal assistant.";
  return "Visible to the whole household because it has no recorded owner.";
}

/** The routine schedule for checking in every `hours` hours: an interval, so no timezone is involved. */
export const checkInSchedule = (hours: number) => `every ${hours}h`;

/** Whether this many hours is a frequency the server accepts. */
export const validCheckInHours = (hours: unknown): hours is number =>
  typeof hours === "number" &&
  Number.isInteger(hours) &&
  hours >= CHECK_IN_HOURS.min &&
  hours <= CHECK_IN_HOURS.max;

/** "Every 2 hours", for the switch's frequency choices and the routine list. */
export const checkInFrequencyLabel = (hours: number) =>
  hours === 1 ? "Every hour" : `Every ${hours} hours`;

/**
 * Silence matcher for routine answers: `[SILENT]`, SILENT, NO_REPLY or NO REPLY as the whole
 * answer (including wrapped punctuation/backticks) or its own first or last line, or `[SILENT]`
 * opening it.
 */
const silentWords = new Set([
  "[SILENT]",
  "SILENT",
  "NO_REPLY",
  "NO REPLY",
  "[NO_REPLY]",
  "[NO REPLY]",
]);
const bare = (line: string) =>
  line
    .trim()
    .replace(/^[`*_\s]+|[`*_\s.!。]+$/gu, "")
    .toUpperCase();
export function isSilentAnswer(text: string | undefined | null) {
  const stripped = (text ?? "").trim();
  if (!stripped) return false;
  if (/^[\p{P}\s`]*\[SILENT\][\p{P}\s`]*$/iu.test(stripped)) return true;
  const lines = stripped.split(/\r?\n/).filter((line) => line.trim());
  return (
    stripped.toUpperCase().startsWith("[SILENT]") ||
    [stripped, lines[0], lines.at(-1)].some(
      (line) => line !== undefined && silentWords.has(bare(line)),
    )
  );
}

/** The assistant this person made their main one, when it is still on their home. */
export function mainBot(preferences: Pick<Preferences, "mainBotId">, bots: readonly Bot[]) {
  return preferences.mainBotId ? bots.find((bot) => bot.id === preferences.mainBotId) : undefined;
}

/**
 * Pinned assistants in home order: the main assistant first (when present in `bots`), followed by
 * saved favorites in pin order, deduplicated and excluding the main assistant.
 */
export function pinnedBots(
  preferences: Pick<Preferences, "mainBotId" | "favorites">,
  bots: readonly Bot[],
): Bot[] {
  const main = mainBot(preferences, bots);
  const seen = new Set<string>(main ? [main.id] : []);
  const result: Bot[] = main ? [main] : [];
  for (const id of preferences.favorites) {
    if (seen.has(id)) continue;
    const bot = bots.find((item) => item.id === id);
    if (bot) {
      seen.add(id);
      result.push(bot);
    }
  }
  return result;
}

/**
 * The assistant an agent message names, for "Open <name>'s chat": the target of a handoff this
 * assistant sent, or the sender of one it received. Only assistants on this person's home can be
 * named, so another member's personal assistant never resolves; nor does the chat already open.
 * A message to several assistants at once, "ranch, notes", matches no single name, so it names none.
 */
export function exchangePartner(
  message: Pick<Message, "toolCall" | "role">,
  incomingName: string | undefined,
  bots: Bot[],
  currentBotId: string,
): Bot | undefined {
  let name = incomingName;
  if (!name && message.toolCall && isBotHandoffTool(message.toolCall.name)) {
    name = handoffTarget(message.toolCall.arguments);
  }
  const wanted = name?.trim().replace(/^@/, "").toLowerCase();
  if (!wanted) return undefined;
  const bot =
    bots.find((row) => row.id.toLowerCase() === wanted) ??
    bots.find((row) => row.name.trim().toLowerCase() === wanted);
  return bot && bot.id !== currentBotId ? bot : undefined;
}
