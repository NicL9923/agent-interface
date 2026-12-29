import type { Reminder, ReminderPerson } from "../shared/reminders.js";
import { isValidIanaTimezone } from "../shared/main-assistant.js";
import { isTimeInQuietHours } from "../shared/quiet-hours.js";
import { allowedIdentity, type HouseholdConfig } from "./config.js";
import type { ReminderRecord } from "./store-reminders.js";
import type { Store } from "./store.js";

/** How far past its time a reminder alerts before it says it is late. */
export const REMINDER_LATE_MS = 2 * 60_000;

/** The member's own timezone: what their device last reported, else what their settings name. */
export function memberTimezone(store: Store, userId: string): string {
  const preferences = store.personalState.preferences(userId);
  const known = [
    store.reminders.timezone(userId),
    preferences.notifications?.timezone,
    preferences.checkIns?.timezone,
    preferences.morningBrief?.timezone,
  ].find((zone) => zone && isValidIanaTimezone(zone));
  return known ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export const localTime = (at: number, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(at);

/** The household members who can sign in, so the only ones worth reminding. */
export function householdMembers(store: Store, config: HouseholdConfig): ReminderPerson[] {
  return store.accounts
    .users()
    .filter((user) => allowedIdentity(config, user))
    .map(({ id, name }) => ({ id, name }));
}

export function wireReminder(
  store: Store,
  record: ReminderRecord,
  names: Map<string, string> = new Map(),
): Reminder {
  const person = (id: string) => {
    let name = names.get(id);
    if (name === undefined) {
      name = store.accounts.getUser(id)?.name ?? "Someone";
      names.set(id, name);
    }
    return { id, name };
  };
  return {
    id: record.id,
    text: record.text,
    at: new Date(record.dueAt).toISOString(),
    state: record.state,
    recipient: person(record.recipientId),
    creator: person(record.creatorId),
  };
}

/**
 * Queues the notification of every reminder that has reached its time, including those that came
 * due while the server was down. No model runs. The queue's one row per event and person, written
 * with the fired mark, sends each once across restarts.
 */
export function fireDueReminders(store: Store, now = Date.now()) {
  for (const reminder of store.reminders.due(now)) {
    const zone = memberTimezone(store, reminder.recipientId);
    const fromOther = reminder.creatorId !== reminder.recipientId;
    const { quietStart, quietEnd, timezone } =
      store.personalState.preferences(reminder.recipientId).notifications ?? {};
    // A time you chose sounds when you asked, whether you set the reminder or snoozed it. One
    // someone else chose waits out your quiet hours.
    const theirTime = fromOther && !reminder.snoozed;
    const held =
      theirTime &&
      !!quietStart &&
      !!quietEnd &&
      isTimeInQuietHours(quietStart, quietEnd, timezone, new Date(now));
    const when = localTime(reminder.dueAt, zone);
    const lead =
      now - reminder.dueAt > REMINDER_LATE_MS
        ? `Late, it was due ${when}. `
        : held
          ? `Set for ${when}. `
          : "";
    store.transaction(() => {
      store.reminders.markFired(reminder.id, now);
      store.notifications.queueNotification(
        `reminder:${reminder.id}:${reminder.dueAt}`,
        reminder.recipientId,
        {
          title: fromOther
            ? `Reminder from ${store.accounts.getUser(reminder.creatorId)?.name ?? "someone"}`
            : "Reminder",
          body: lead + reminder.text,
          url: `/?view=today&reminder=${encodeURIComponent(reminder.id)}`,
          tag: `reminder:${reminder.id}`,
          kind: "reminder",
          queuedAt: now,
          held: theirTime,
          timeSensitive: true,
        },
      );
    });
  }
}
