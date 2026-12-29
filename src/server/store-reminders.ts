import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import { REMINDER_LIMITS, type ReminderState } from "../shared/reminders.js";
import type { StoreDatabase } from "./store-database.js";

export interface ReminderRecord {
  id: string;
  recipientId: string;
  creatorId: string;
  /** The assistant that set it. Undefined for one a person set, or whose assistant was deleted. */
  botId?: string;
  text: string;
  dueAt: number;
  state: ReminderState;
  /** The person being reminded chose this time, by snoozing to it. */
  snoozed: boolean;
}
type Row = {
  id: string;
  recipient_id: string;
  creator_id: string;
  bot_id: string | null;
  text: string;
  due_at: number;
  fired_at: number | null;
  done_at: number | null;
  cancelled_at: number | null;
  snoozed_at: number | null;
};
const record = (row: Row): ReminderRecord => ({
  id: row.id,
  recipientId: row.recipient_id,
  creatorId: row.creator_id,
  ...(row.bot_id === null ? {} : { botId: row.bot_id }),
  text: row.text,
  dueAt: row.due_at,
  snoozed: row.snoozed_at !== null,
  state:
    row.cancelled_at !== null
      ? "cancelled"
      : row.done_at !== null
        ? "done"
        : row.fired_at !== null
          ? "due"
          : "scheduled",
});

/** The exact time of a reminder, which must say its offset so it can't be read in the wrong zone. */
export function reminderTime(value: unknown, now: number): number {
  if (typeof value !== "string" || !z.iso.datetime({ offset: true }).safeParse(value).success)
    throw new InvalidInput(
      "Give the reminder time as ISO 8601 with seconds and Z or a UTC offset, such as 2026-05-01T17:00:00-05:00.",
    );
  const at = Date.parse(value);
  if (at <= now)
    throw new InvalidInput(
      `A reminder time must be in the future. It is now ${new Date(now).toISOString()}.`,
    );
  if (at > now + REMINDER_LIMITS.daysAhead * 86_400_000)
    throw new InvalidInput(
      `A reminder can be at most ${REMINDER_LIMITS.daysAhead} days ahead. Use a routine for later or repeating work.`,
    );
  return at;
}

export class ReminderRepository {
  constructor(private readonly database: StoreDatabase) {}
  private get db() {
    return this.database.db;
  }

  /** Asking twice for the same pending reminder returns the first, so a retried call adds nothing. */
  create(
    input: { recipientId: string; creatorId: string; botId?: string; text: string; at: string },
    now = Date.now(),
  ): ReminderRecord {
    const text = input.text.trim();
    if (!text) throw new InvalidInput("Say what to remind about.");
    if (text.length > REMINDER_LIMITS.textMax)
      throw new InvalidInput(
        `A reminder can be at most ${REMINDER_LIMITS.textMax} characters. This one is ${text.length}.`,
      );
    const dueAt = reminderTime(input.at, now);
    return this.database.transaction(() => {
      const pending = "fired_at IS NULL AND done_at IS NULL AND cancelled_at IS NULL";
      const same = this.db
        .prepare(
          `SELECT * FROM reminders WHERE creator_id=? AND recipient_id=? AND due_at=? AND text=? AND ${pending}`,
        )
        .get(input.creatorId, input.recipientId, dueAt, text) as Row | undefined;
      if (same) return record(same);
      const { count } = this.db
        .prepare(`SELECT count(*) AS count FROM reminders WHERE creator_id=? AND ${pending}`)
        .get(input.creatorId) as { count: number };
      if (count >= REMINDER_LIMITS.pendingPerPerson)
        throw new Conflict(
          `There are already ${REMINDER_LIMITS.pendingPerPerson} upcoming reminders. Cancel one before adding another.`,
        );
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO reminders(id,recipient_id,creator_id,bot_id,text,due_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(id, input.recipientId, input.creatorId, input.botId ?? null, text, dueAt, now, now);
      return this.get(id)!;
    });
  }

  get(id: string): ReminderRecord | undefined {
    const row = this.db.prepare("SELECT * FROM reminders WHERE id=?").get(id) as Row | undefined;
    return row && record(row);
  }

  /**
   * What a member sees as open: everything addressed to them that is not done or cancelled, and
   * what they set for others that has not alerted yet.
   */
  open(userId: string): ReminderRecord[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM reminders WHERE done_at IS NULL AND cancelled_at IS NULL
           AND (recipient_id=? OR (creator_id=? AND fired_at IS NULL)) ORDER BY due_at,rowid`,
        )
        .all(userId, userId) as Row[]
    ).map(record);
  }

  /** The reminder, only for its recipient or creator: to anyone else it does not exist. */
  forMember(userId: string, id: string): ReminderRecord {
    const found = this.get(id);
    if (!found || (found.recipientId !== userId && found.creatorId !== userId))
      throw new NotFound("Reminder not found.");
    return found;
  }

  /** Only the recipient finishes or snoozes a reminder. Its creator can cancel it. */
  private asRecipient(userId: string, id: string) {
    const found = this.forMember(userId, id);
    if (found.recipientId !== userId)
      throw new Conflict("Only the person being reminded can do that. You can cancel it.");
    if (found.state === "cancelled") throw new Conflict("This reminder was cancelled.");
    return found;
  }

  /** Drops an alert still waiting to be delivered, such as one quiet hours are holding. */
  private withdraw(id: string) {
    this.db
      .prepare("UPDATE outbox SET state='suppressed' WHERE state='pending' AND event_id GLOB ?")
      .run(`reminder:${id}:*`);
  }

  done(userId: string, id: string, now = Date.now()) {
    return this.database.transaction(() => {
      this.asRecipient(userId, id);
      this.db
        .prepare("UPDATE reminders SET done_at=coalesce(done_at,?),updated_at=? WHERE id=?")
        .run(now, now, id);
      this.withdraw(id);
      return this.get(id)!;
    });
  }

  cancel(userId: string, id: string, now = Date.now()) {
    return this.database.transaction(() => {
      if (this.forMember(userId, id).state === "done")
        throw new Conflict("This reminder is already done, so there is nothing to cancel.");
      this.db
        .prepare(
          "UPDATE reminders SET cancelled_at=coalesce(cancelled_at,?),updated_at=? WHERE id=?",
        )
        .run(now, now, id);
      this.withdraw(id);
      return this.get(id)!;
    });
  }

  snooze(userId: string, id: string, at: string, now = Date.now()) {
    const dueAt = reminderTime(at, now);
    return this.database.transaction(() => {
      this.asRecipient(userId, id);
      this.withdraw(id);
      this.db
        .prepare(
          "UPDATE reminders SET due_at=?,fired_at=NULL,done_at=NULL,snoozed_at=?,updated_at=? WHERE id=?",
        )
        .run(dueAt, now, now, id);
      return this.get(id)!;
    });
  }

  /** Undoes done or cancel. An alert those withdrew before it reached any device is sent again. */
  restore(userId: string, id: string, now = Date.now()) {
    return this.database.transaction(() => {
      const found = this.forMember(userId, id);
      // A finished reminder can also read as cancelled, so ask the row whether it was finished.
      const finished = this.db
        .prepare("SELECT 1 FROM reminders WHERE id=? AND done_at IS NOT NULL")
        .get(id);
      if (finished && found.recipientId !== userId)
        throw new Conflict("Only the person being reminded can reopen a reminder they finished.");
      this.db
        .prepare("UPDATE reminders SET done_at=NULL,cancelled_at=NULL,updated_at=? WHERE id=?")
        .run(now, id);
      const unsent = this.db
        .prepare(
          `UPDATE outbox
           SET state='pending',created_at=?,attempts=0,next_attempt=0,last_error=NULL
           WHERE state='suppressed' AND event_id=?
             AND NOT EXISTS(
               SELECT 1 FROM delivered d
               WHERE d.outbox_id=outbox.id
                 AND d.endpoint NOT LIKE 'dead:%'
                 AND d.endpoint NOT LIKE 'skipped:%'
                 AND d.endpoint NOT LIKE 'cleared:%'
             )
           RETURNING id`,
        )
        .all(now, `reminder:${id}:${found.dueAt}`) as { id: string }[];
      if (unsent.length) {
        const clearRetries = this.db.prepare("DELETE FROM notification_retries WHERE outbox_id=?");
        for (const row of unsent) clearRetries.run(row.id);
        this.db.prepare("UPDATE reminders SET fired_at=NULL WHERE id=?").run(id);
      }
      return this.get(id)!;
    });
  }

  /** Reached their time and not alerted yet, oldest first. */
  due(now: number, limit = 100): ReminderRecord[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM reminders WHERE fired_at IS NULL AND done_at IS NULL AND cancelled_at IS NULL AND due_at<=? ORDER BY due_at,rowid LIMIT ?",
        )
        .all(now, limit) as Row[]
    ).map(record);
  }

  /** Call in the transaction that queues the alert, so it is queued exactly once across restarts. */
  markFired(id: string, now: number) {
    this.db.prepare("UPDATE reminders SET fired_at=? WHERE id=?").run(now, id);
  }

  setTimezone(userId: string, timezone: string, now = Date.now()) {
    this.db
      .prepare(
        "INSERT INTO member_timezones VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET timezone=excluded.timezone,updated_at=excluded.updated_at WHERE member_timezones.timezone<>excluded.timezone",
      )
      .run(userId, timezone, now);
  }
  /** The timezone this member's device last reported. */
  timezone(userId: string): string | undefined {
    return (
      this.db.prepare("SELECT timezone FROM member_timezones WHERE user_id=?").get(userId) as
        | { timezone: string }
        | undefined
    )?.timezone;
  }
}
