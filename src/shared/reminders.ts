/** One alert at an exact time, delivered through the notification queue without a model call. */
export const REMINDER_LIMITS = { textMax: 500, daysAhead: 366, pendingPerPerson: 200 } as const;

/** "due" has reached its time and waits for its recipient to mark it done. */
export type ReminderState = "scheduled" | "due" | "done" | "cancelled";

export interface ReminderPerson {
  id: string;
  name: string;
}
export interface Reminder {
  id: string;
  text: string;
  /** When it alerts, in UTC. Clients show it in the viewer's own timezone. */
  at: string;
  state: ReminderState;
  recipient: ReminderPerson;
  creator: ReminderPerson;
}
export interface ReminderList {
  /** The signed-in member, who may finish and snooze the reminders addressed to them. */
  you: string;
  /** Household members a person may remind. */
  members: ReminderPerson[];
  /** Not done or cancelled: what you are due to get, and what you set for others that has not fired. */
  reminders: Reminder[];
}
export interface CreateReminderInput {
  text: string;
  /** ISO 8601 with Z or a UTC offset. */
  at: string;
  /** Omit to remind yourself. */
  recipientId?: string;
}

/** Ready-made snooze choices, as minutes from now or as tomorrow at 9 in the viewer's timezone. */
export const SNOOZE_CHOICES = [
  { id: "10m", label: "10 minutes", minutes: 10 },
  { id: "1h", label: "1 hour", minutes: 60 },
  { id: "tomorrow", label: "Tomorrow 9 AM" },
] as const;
export type SnoozeChoice = (typeof SNOOZE_CHOICES)[number]["id"];

export function snoozedUntil(choice: SnoozeChoice, now = new Date()): string {
  const found = SNOOZE_CHOICES.find((item) => item.id === choice)!;
  if ("minutes" in found) return new Date(now.getTime() + found.minutes * 60_000).toISOString();
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  next.setHours(9, 0, 0, 0);
  return next.toISOString();
}

/** Whether `at` falls on today or earlier by the calendar in `timeZone`. */
export function dueByToday(at: number, now: number, timeZone: string): boolean {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" });
  return day.format(at) <= day.format(now);
}
