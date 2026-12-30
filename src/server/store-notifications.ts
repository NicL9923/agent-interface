import { randomUUID } from "node:crypto";
import type { PushSubscription } from "web-push";
import { digestCopy, notificationCopy } from "../shared/event-copy.js";
import { markdownPlain } from "../shared/plain-text.js";
import type { RuntimeEvent } from "../shared/types.js";
import { httpError } from "./http-error.js";
import { timingSafeEqualText } from "./timing-safe.js";
import type { AccountRepository } from "./store-accounts.js";
import type { PersonalRepository } from "./store-personal.js";
import type { PresentationRepository } from "./store-presentation.js";
import type { RoutineRepository } from "./store-routines.js";
import type { SubmissionRepository } from "./store-submissions.js";
import type { TranscriptRepository } from "./store-transcripts.js";
import { withheld } from "./turn-privacy.js";
import type { StoreDatabase } from "./store-database.js";

type StoredNotificationPayload = {
  title: string;
  body: string;
  kind?: string;
  botId?: string;
  url?: string;
  tag?: string;
  queuedAt?: number;
  [key: string]: unknown;
};
const parsePayload = (raw: string) => JSON.parse(raw) as StoredNotificationPayload;

/** Whether a stored subscription carries exactly these keys, which only the browser that made it holds. */
function sameKeys(stored: string, keys: { p256dh: string; auth: string }) {
  let held: { keys?: { p256dh?: unknown; auth?: unknown } };
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!parsed || typeof parsed !== "object") return false;
    held = parsed;
  } catch {
    return false;
  }
  return (
    timingSafeEqualText(held.keys?.p256dh, keys.p256dh) &&
    timingSafeEqualText(held.keys?.auth, keys.auth)
  );
}
// Exponential backoff spends about an hour on these; later news is stale.
export const maxDeliveryAttempts = 12;
// Clients report an open chat every 15 seconds, so a missed beat or two never counts as leaving.
export const presenceTtl = 45000;
/** What a client reports about a chat: reading it, gone after reading it, or still open but unattended. */
export type ChatPresence = "active" | "left" | "idle";
// Discovery lags the runtime by a poll, or longer after an outage, so the runtime's own timestamp says
// when the reply could first be read. One from a clock running ahead falls back to discovery.
function eventTime(occurredAt: string | undefined, discovered: number) {
  const occurred = Date.parse(occurredAt ?? "");
  return Number.isFinite(occurred) && occurred <= discovered ? occurred : discovered;
}
// A cleared notification is recorded as a delivery to a derived endpoint, so every path that
// forgets a notification's deliveries forgets its clears too.
const clearedEndpoint = (endpoint: string) => `cleared:${endpoint}`;
export interface NotificationCollaborators {
  accounts: AccountRepository;
  personal: PersonalRepository;
  presentation: PresentationRepository;
  routines: RoutineRepository;
  submissions: SubmissionRepository;
  transcripts: Pick<TranscriptRepository, "runOrigin">;
}

type FollowSnapshot = { userId: string; followBots: Set<string> }[];

/** Who hears about each event, the push outbox and its subscriptions, and which chats people have seen. */
export class NotificationRepository {
  private readOnDevicesIdle?: { mark: string; now: number };
  constructor(
    private readonly database: StoreDatabase,
    private readonly areas: NotificationCollaborators,
  ) {}
  private get db() {
    return this.database.db;
  }
  routineRecipients(botId: string, routineId: string): string[] {
    return this.areas.routines.getRoutineRecipients(botId, routineId);
  }
  loadFollowers(): FollowSnapshot {
    return this.areas.accounts.users().map((user) => ({
      userId: user.id,
      followBots: new Set(this.areas.personal.preferences(user.id).followBots),
    }));
  }
  recipients(event: RuntimeEvent, followers?: FollowSnapshot): string[] {
    const ids = new Set<string>();
    if (event.routineId)
      for (const userId of this.areas.routines.getRoutineRecipients(event.botId, event.routineId))
        ids.add(userId);
    else if (event.runId)
      for (const userId of this.areas.submissions.participants(event.runId)) ids.add(userId);
    if (followers) {
      for (const entry of followers) if (entry.followBots.has(event.botId)) ids.add(entry.userId);
    } else {
      for (const user of this.areas.accounts.users())
        if (this.areas.personal.preferences(user.id).followBots.includes(event.botId))
          ids.add(user.id);
    }
    // A private assistant's news goes only to its owner, whoever else followed or joined in.
    return [...ids].filter((userId) => this.areas.presentation.mayReceive(event, userId));
  }
  pendingRecipients(
    event: RuntimeEvent & { quiet?: boolean },
    followers?: FollowSnapshot,
  ): string[] {
    // A silent check-in run: see CheckInRepository.quiet.
    if (event.quiet) return [];
    // The replay in enqueueKnownEvents offers every recent event again, and almost every row already
    // exists, so work out who has none before doing anything that costs more.
    const queued = new Set(
      (
        this.db.prepare("SELECT user_id FROM outbox WHERE event_id=?").all(event.id) as {
          user_id: string;
        }[]
      ).map((row) => row.user_id),
    );
    return this.recipients(event, followers).filter((userId) => !queued.has(userId));
  }
  queueNotification(eventId: string, userId: string, payload: object) {
    return (
      this.db
        .prepare(
          "INSERT OR IGNORE INTO outbox(id,event_id,user_id,payload,created_at) VALUES(?,?,?,?,?)",
        )
        .run(randomUUID(), eventId, userId, JSON.stringify(payload), Date.now()).changes > 0
    );
  }
  /** Assistant display names for notification titles, refreshed by the background worker. */
  botNames = new Map<string, string>();
  enqueue(event: RuntimeEvent & { quiet?: boolean }, followers?: FollowSnapshot) {
    const waiting = this.pendingRecipients(event, followers);
    if (!waiting.length) return;
    // A notification is plain text, so the reply's Markdown becomes its words.
    const botName =
      this.botNames.get(event.botId) ??
      (
        this.db.prepare("SELECT name FROM managed_bots WHERE id=?").get(event.botId) as
          | { name: string }
          | undefined
      )?.name;
    const { body: rawBody, ...restEvent } = event;
    const whole = notificationCopy(
      { ...restEvent, ...(rawBody ? { body: markdownPlain(rawBody) } : {}) },
      botName,
    );
    const origin = event.runId
      ? this.areas.transcripts.runOrigin(event.botId, event.runId)
      : undefined;
    const ownerOf = (id: string) => this.areas.presentation.privateOwner(id);
    for (const userId of waiting) {
      // A reply to another member's private hand-off is announced without its words.
      const copy = withheld(origin, ownerOf, userId) ? notificationCopy(restEvent, botName) : whole;
      this.queueNotification(event.id, userId, {
        title: copy.title,
        body: copy.body,
        url: `/?bot=${encodeURIComponent(event.botId)}${event.routineId ? `&routine=${encodeURIComponent(event.routineId)}` : ""}`,
        tag: event.id,
        kind: event.kind,
        botId: event.botId,
        queuedAt: Date.now(),
      });
    }
  }
  /** Records what one client reports about one chat. Reading and leaving after reading both mark it read until now. */
  chatPresence(
    userId: string,
    botId: string,
    clientId: string,
    state: ChatPresence,
    now = Date.now(),
  ) {
    this.database.transaction(() => {
      if (state === "active")
        this.db
          .prepare(
            "INSERT INTO chat_presence VALUES(?,?,?,?) ON CONFLICT(user_id,client_id) DO UPDATE SET bot_id=excluded.bot_id,updated_at=excluded.updated_at",
          )
          .run(userId, clientId, botId, now);
      else
        this.db
          .prepare("DELETE FROM chat_presence WHERE user_id=? AND client_id=? AND bot_id=?")
          .run(userId, clientId, botId);
      if (state !== "idle")
        this.db
          .prepare(
            "INSERT INTO chat_reads VALUES(?,?,?,?) ON CONFLICT(user_id,bot_id) DO UPDATE SET read_at=max(chat_reads.read_at,excluded.read_at),client_id=excluded.client_id",
          )
          .run(userId, botId, now, clientId);
    });
  }
  /** When this person last read each chat, in milliseconds, for the home list's unread marks. */
  chatReads(userId: string): Map<string, number> {
    const rows = this.db
      .prepare("SELECT bot_id,read_at FROM chat_reads WHERE user_id=?")
      .all(userId) as { bot_id: string; read_at: number }[];
    return new Map(rows.map((row) => [row.bot_id, row.read_at]));
  }
  /**
   * Whether the recipient has a notification's chat open now, or read it after the event.
   * Security alerts and routine results are not part of a chat, so they never count as seen.
   */
  seenInChat(outboxId: string, now = Date.now()) {
    const row = this.db
      .prepare(
        "SELECT o.user_id,o.payload,o.created_at,e.value,e.created_at AS discovered FROM outbox o LEFT JOIN notification_events e ON e.id=o.event_id WHERE o.id=?",
      )
      .get(outboxId) as
      | {
          user_id: string;
          payload: string;
          created_at: number;
          value: string | null;
          discovered: number | null;
        }
      | undefined;
    if (!row) return false;
    const payload = JSON.parse(row.payload) as { botId?: string; kind?: string; url?: string };
    if (
      !payload.botId ||
      payload.kind === "security" ||
      new URL(payload.url ?? "/", "http://app").searchParams.has("routine")
    )
      return false;
    if (
      this.db
        .prepare("SELECT 1 FROM chat_presence WHERE user_id=? AND bot_id=? AND updated_at>?")
        .get(row.user_id, payload.botId, now - presenceTtl)
    )
      return true;
    const read = this.db
      .prepare("SELECT read_at FROM chat_reads WHERE user_id=? AND bot_id=?")
      .get(row.user_id, payload.botId) as { read_at: number } | undefined;
    const event = row.value ? (JSON.parse(row.value) as RuntimeEvent) : undefined;
    return !!read && read.read_at >= eventTime(event?.occurredAt, row.discovered ?? row.created_at);
  }
  /**
   * iOS deliveries of notifications their recipient has since read, with who read them, that no clear
   * was sent for. A device left quiet while its person used another (a `skipped:` endpoint) is
   * listed too: it showed nothing, but its badge counted the news.
   */
  readOnDevices(now = Date.now()) {
    // Take the mark before reading. The 7-day and presence windows only shrink as time passes, so
    // an empty pass stays empty until a write on this or another connection advances the mark.
    const mark = this.db.isTransaction ? undefined : this.database.changeMark();
    if (
      mark !== undefined &&
      this.readOnDevicesIdle &&
      this.readOnDevicesIdle.mark === mark &&
      now >= this.readOnDevicesIdle.now
    )
      return [];
    // A week covers what a lock screen plausibly still shows. Join events and presence in one query
    // instead of running N+1 seenInChat() lookups per delivered row.
    const rows = this.db
      .prepare(`SELECT d.outbox_id,d.endpoint,o.user_id,o.payload,o.created_at,
        e.value AS event_value,e.created_at AS discovered,
        r.read_at,r.client_id AS reader,
        COALESCE(dt.tag,json_extract(b.payload,'$.tag'),json_extract(o.payload,'$.tag'),'') AS shown_tag,
        EXISTS(SELECT 1 FROM chat_presence p WHERE p.user_id=o.user_id AND p.bot_id=json_extract(o.payload,'$.botId') AND p.updated_at>?) AS present
      FROM delivered d
      JOIN outbox o ON o.id=d.outbox_id
      LEFT JOIN notification_delivery_tags dt ON dt.outbox_id=d.outbox_id AND dt.endpoint=d.endpoint
      LEFT JOIN notification_batch_items bi ON bi.outbox_id=d.outbox_id
      LEFT JOIN notification_batches b ON b.id=bi.batch_id
      LEFT JOIN chat_reads r ON r.user_id=o.user_id AND r.bot_id=json_extract(o.payload,'$.botId')
      LEFT JOIN notification_events e ON e.id=o.event_id
      WHERE (d.endpoint LIKE 'apns:%' OR d.endpoint LIKE 'skipped:apns:%') AND o.created_at>?
        AND NOT EXISTS(SELECT 1 FROM delivered c WHERE c.outbox_id=d.outbox_id AND c.endpoint='cleared:'||d.endpoint)
      ORDER BY o.created_at`)
      .all(now - presenceTtl, now - 7 * 86400000) as {
      outbox_id: string;
      endpoint: string;
      user_id: string;
      payload: string;
      created_at: number;
      event_value: string | null;
      discovered: number | null;
      read_at: number | null;
      reader: string | null;
      shown_tag: string;
      present: number;
    }[];
    type Candidate = {
      outbox_id: string;
      endpoint: string;
      user_id: string;
      tag: string;
      reader: string;
      isRead: boolean;
      skipped: boolean;
      batched: boolean;
    };
    const matched: {
      outbox_id: string;
      endpoint: string;
      user_id: string;
      tag: string;
      reader: string;
    }[] = [];
    const grouped = new Map<string, Candidate[]>();
    for (const row of rows) {
      const payload = JSON.parse(row.payload) as {
        botId?: string;
        kind?: string;
        url?: string;
        tag?: string;
      };
      if (
        !payload.botId ||
        payload.kind === "security" ||
        new URL(payload.url ?? "/", "http://app").searchParams.has("routine")
      )
        continue;
      const event = row.event_value ? (JSON.parse(row.event_value) as RuntimeEvent) : undefined;
      const isRead =
        row.present === 1 ||
        (row.read_at !== null &&
          row.read_at >= eventTime(event?.occurredAt, row.discovered ?? row.created_at));
      const skipped = row.endpoint.startsWith("skipped:");
      const tag = row.shown_tag;
      const batched = !skipped && !!tag && tag !== (payload.tag ?? "");
      if (batched) {
        const key = `${row.user_id}\0${row.endpoint}\0${tag}`;
        const list = grouped.get(key) ?? [];
        list.push({
          outbox_id: row.outbox_id,
          endpoint: row.endpoint,
          user_id: row.user_id,
          tag,
          reader: row.reader ?? "",
          isRead,
          skipped,
          batched,
        });
        grouped.set(key, list);
        continue;
      }
      if (!isRead) continue;
      matched.push({
        outbox_id: row.outbox_id,
        endpoint: row.endpoint,
        user_id: row.user_id,
        tag,
        reader: row.reader ?? "",
      });
    }
    // A digest shares one iOS notification tag across its items; wait until every applicable chat in it is read.
    for (const entries of grouped.values()) {
      if (!entries.every((entry) => entry.isRead)) continue;
      for (const entry of entries)
        matched.push({
          outbox_id: entry.outbox_id,
          endpoint: entry.endpoint,
          user_id: entry.user_id,
          tag: entry.tag,
          reader: entry.reader,
        });
    }
    if (!matched.length && mark !== undefined) this.readOnDevicesIdle = { mark, now };
    return matched;
  }
  markCleared(id: string, endpoint: string) {
    this.markDelivered(id, clearedEndpoint(endpoint));
  }
  /**
   * Records this person's browser subscription. An endpoint names one browser profile, which has one
   * cookie jar, so a member signing in there while another's subscription for it is still held, as
   * after that member's session lapsed, is the browser's account now: the endpoint moves to them, and
   * the previous member's row and device label go, so the previous member can never be sent a push
   * through it. Only a request that holds the subscription's own keys may move it. A member who knows an
   * endpoint alone is refused, so one member cannot silence another's browser.
   */
  subscribe(
    userId: string,
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    deviceId?: string,
  ) {
    const existing = this.db
      .prepare("SELECT user_id,value FROM subscriptions WHERE endpoint=?")
      .get(subscription.endpoint) as { user_id: string; value: string } | undefined;
    if (existing && existing.user_id !== userId && !sameKeys(existing.value, subscription.keys))
      throw httpError(409, "This browser push subscription belongs to another household member.");
    this.db
      .prepare(
        "INSERT INTO subscriptions VALUES(?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,value=excluded.value",
      )
      .run(subscription.endpoint, userId, JSON.stringify(subscription));
    // A registration from a client without a device ID forgets any earlier one: that ID may be stale.
    this.attachSubscriptionDevice(userId, subscription.endpoint, deviceId);
  }
  // BEGIN device activity
  /** Names the installation behind this person's own subscription. Another person's endpoint is left alone. */
  attachSubscriptionDevice(userId: string, endpoint: string, deviceId: string | undefined) {
    if (!this.hasSubscription(userId, endpoint)) return;
    if (deviceId)
      this.db
        .prepare(
          "INSERT INTO push_subscription_devices VALUES(?,?) ON CONFLICT(endpoint) DO UPDATE SET device_id=excluded.device_id",
        )
        .run(endpoint, deviceId);
    else this.db.prepare("DELETE FROM push_subscription_devices WHERE endpoint=?").run(endpoint);
  }
  /** The installation behind each of this person's subscriptions, by endpoint, for those that named one. */
  subscriptionDevices(userId: string): Map<string, string> {
    const rows = this.db
      .prepare(
        "SELECT d.endpoint,d.device_id FROM push_subscription_devices d JOIN subscriptions s ON s.endpoint=d.endpoint WHERE s.user_id=?",
      )
      .all(userId) as { endpoint: string; device_id: string }[];
    return new Map(rows.map((row) => [row.endpoint, row.device_id]));
  }
  // END device activity
  unsubscribe(userId: string, endpoint: string) {
    const removed = this.db
      .prepare("DELETE FROM subscriptions WHERE user_id=? AND endpoint=?")
      .run(userId, endpoint).changes;
    if (removed)
      this.db.prepare("DELETE FROM push_subscription_devices WHERE endpoint=?").run(endpoint);
  }
  hasSubscription(userId: string, endpoint: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM subscriptions WHERE user_id=? AND endpoint=?")
      .get(userId, endpoint);
  }
  /** A browser whose sign-in expired still gets these: only signing out, there or from elsewhere, ends them. */
  subscriptions(userId: string): PushSubscription[] {
    return (
      this.db.prepare("SELECT value FROM subscriptions WHERE user_id=?").all(userId) as {
        value: string;
      }[]
    ).map((r) => JSON.parse(r.value) as PushSubscription);
  }
  outbox() {
    return this.db
      .prepare(
        "SELECT rowid AS sequence,* FROM outbox WHERE state='pending' AND next_attempt<=? ORDER BY rowid",
      )
      .all(Date.now()) as unknown as {
      id: string;
      user_id: string;
      payload: string;
      attempts: number;
      sequence: number;
      next_attempt: number;
    }[];
  }
  newestNotification() {
    return Number(this.db.prepare("SELECT coalesce(max(rowid),0) AS id FROM outbox").get()!.id);
  }
  urgentSince(userId: string, sequence: number, limit: number) {
    return this.db
      .prepare(`SELECT rowid AS sequence,* FROM outbox
      WHERE rowid>? AND user_id=? AND state='pending' AND next_attempt<=?
        AND json_extract(payload,'$.kind') IN ('reminder','security') ORDER BY rowid LIMIT ?`)
      .all(sequence, userId, Date.now(), limit) as unknown as ReturnType<
      NotificationRepository["outbox"]
    >;
  }
  deliveryGroups(now = Date.now()) {
    const ready = this.outbox();
    if (!ready.length) return [];
    const readyIdsJson = JSON.stringify(ready.map((row) => row.id));
    const batchedIds = new Set(
      (
        this.db
          .prepare(
            "SELECT outbox_id FROM notification_batch_items WHERE outbox_id IN (SELECT value FROM json_each(?))",
          )
          .all(readyIdsJson) as { outbox_id: string }[]
      ).map((row) => row.outbox_id),
    );
    // A frozen digest retries as one send. A row with its own receipts or retry deadlines
    // must keep them, even if the user turned batching on while that row was backing off.
    const attemptedIds = new Set(
      (
        this.db
          .prepare(`SELECT ready.value AS outbox_id FROM json_each(?) AS ready
            WHERE EXISTS (SELECT 1 FROM delivered WHERE outbox_id=ready.value)
               OR EXISTS (SELECT 1 FROM notification_retries WHERE outbox_id=ready.value)`)
          .all(readyIdsJson) as { outbox_id: string }[]
      ).map((row) => row.outbox_id),
    );
    for (const row of ready) if (row.attempts > 0) attemptedIds.add(row.id);
    const groups: { id: string; user_id: string; payload: string; items: typeof ready }[] = [];
    const seen = new Set<string>();
    for (const item of ready) {
      if (seen.has(item.id)) continue;
      const existing = batchedIds.has(item.id)
        ? (this.db
            .prepare(
              "SELECT b.* FROM notification_batches b JOIN notification_batch_items i ON i.batch_id=b.id WHERE i.outbox_id=?",
            )
            .get(item.id) as { id: string; user_id: string; payload: string } | undefined)
        : undefined;
      if (existing) {
        const members = this.db
          .prepare(
            "SELECT o.id FROM outbox o JOIN notification_batch_items i ON i.outbox_id=o.id WHERE i.batch_id=? AND o.state='pending'",
          )
          .all(existing.id) as { id: string }[];
        const ids = new Set(members.map((row) => row.id));
        // A failed constituent's retry deadline applies to the entire frozen digest.
        const items = ready.filter((row) => ids.has(row.id));
        items.forEach((row) => seen.add(row.id));
        if (items.length === ids.size) groups.push({ ...existing, items });
        continue;
      }
      const prefs = this.areas.personal.preferences(item.user_id).notifications;
      const payload = parsePayload(item.payload);
      const created = this.db
        .prepare(
          "SELECT created_at FROM notification_events WHERE id=(SELECT event_id FROM outbox WHERE id=?)",
        )
        .get(item.id) as { created_at: number } | undefined;
      const minutes = prefs?.batchMinutes ?? 0;
      if (
        !minutes ||
        !payload.kind ||
        attemptedIds.has(item.id) ||
        payload.kind === "approval" ||
        payload.kind === "failed" ||
        payload.kind === "security" ||
        payload.kind === "reminder"
      ) {
        groups.push({ ...item, items: [item] });
        seen.add(item.id);
        continue;
      }
      if (now < (payload.queuedAt ?? created?.created_at ?? 0) + minutes * 60000) continue;
      const items = ready.filter((row) => {
        if (
          row.user_id !== item.user_id ||
          seen.has(row.id) ||
          batchedIds.has(row.id) ||
          attemptedIds.has(row.id)
        )
          return false;
        const kind = parsePayload(row.payload).kind;
        return kind === "completed" || kind === "activity" || kind === "interrupted";
      });
      const batchId = randomUUID();
      const digest = JSON.stringify({
        ...digestCopy(items.map((row) => parsePayload(row.payload))),
        url: "/?view=today",
        tag: batchId,
      });
      this.database.transaction(() => {
        this.db
          .prepare("INSERT INTO notification_batches VALUES(?,?,?)")
          .run(batchId, item.user_id, digest);
        for (const row of items)
          this.db.prepare("INSERT INTO notification_batch_items VALUES(?,?)").run(row.id, batchId);
      });
      for (const row of items) {
        seen.add(row.id);
        batchedIds.add(row.id);
      }
      groups.push({ id: batchId, user_id: item.user_id, payload: digest, items });
    }
    return groups;
  }
  delivered(id: string, endpoint: string) {
    return !!this.db
      .prepare("SELECT 1 FROM delivered WHERE outbox_id=? AND endpoint=?")
      .get(id, endpoint);
  }
  markDelivered(id: string, endpoint: string, tag?: string) {
    this.db.prepare("INSERT OR IGNORE INTO delivered VALUES(?,?)").run(id, endpoint);
    if (tag !== undefined)
      this.db
        .prepare("INSERT OR IGNORE INTO notification_delivery_tags VALUES(?,?,?)")
        .run(id, endpoint, tag);
  }
  /** Still wanted: nothing has sent, dropped or withdrawn it since it was read for delivery. */
  isPending(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM outbox WHERE id=? AND state='pending'").get(id);
  }
  finishDelivery(id: string, state: "delivered" | "suppressed" = "delivered") {
    return (
      this.db.prepare("UPDATE outbox SET state=? WHERE id=? AND state='pending'").run(state, id)
        .changes > 0
    );
  }
  endpointRetry(id: string, endpoint: string) {
    return this.db
      .prepare(
        "SELECT attempts,retry_at AS at FROM notification_retries WHERE outbox_id=? AND endpoint=?",
      )
      .get(id, endpoint) as { attempts: number; at: number } | undefined;
  }
  recordFailure(id: string, endpoint: string, attempts: number, at: number) {
    this.db
      .prepare("INSERT OR REPLACE INTO notification_retries VALUES(?,?,?,?)")
      .run(id, endpoint, attempts, at);
  }
  deferDelivery(id: string, attempts: number, at: number, error: string) {
    this.db
      .prepare(
        "UPDATE outbox SET attempts=?,next_attempt=?,last_error=? WHERE id=? AND state='pending'",
      )
      .run(attempts, at, error, id);
  }
  /** Returns true when a still-pending notification used its last attempt and is now failed. */
  retryDelivery(id: string, attempts: number, error?: string) {
    const failed = attempts >= maxDeliveryAttempts;
    const updated =
      this.db
        .prepare(
          "UPDATE outbox SET attempts=?,next_attempt=?,last_error=?,state=? WHERE id=? AND state='pending'",
        )
        .run(
          attempts,
          Date.now() + Math.min(3600000, 1000 * 2 ** Math.min(attempts, 12)),
          error ?? null,
          failed ? "failed" : "pending",
          id,
        ).changes > 0;
    return updated && failed;
  }
  expireNotifications(now = Date.now()) {
    // Matches the Web Push TTL: push services drop older messages anyway. Rows queued by an
    // older release have created_at 0 and no reliable age.
    return Number(
      this.db
        .prepare(
          "UPDATE outbox SET state='expired' WHERE state='pending' AND created_at>0 AND created_at<?",
        )
        .run(now - 86400000).changes,
    );
  }
}
