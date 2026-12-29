import type { RuntimeEvent } from "../shared/types.js";
import type { NotificationRepository } from "./store-notifications.js";
import type { PresentationRepository } from "./store-presentation.js";
import type { StoreDatabase } from "./store-database.js";
import type { CheckInRepository } from "./store-check-ins.js";

/** Default runtime event cursor ID when a runtime does not declare named sources. */
export const defaultEventSource = "default";

/** Each runtime's discovery cursor has its own metadata row. */
export const cursorKey = (runtimeId: string) =>
  runtimeId === defaultEventSource ? "event_cursor" : `event_cursor:${runtimeId}`;

/** The durable event log, its discovery cursor, and each person's Today feed over it. */
export class EventRepository {
  private replayIdle?: { mark: string; now: number };
  // The presentation repository's sharing rules decide which events eventPage returns.
  constructor(
    private readonly database: StoreDatabase,
    private readonly notifications: NotificationRepository,
    readonly presentation: PresentationRepository,
    private readonly checkIns?: CheckInRepository,
  ) {}
  private get db() {
    return this.database.db;
  }
  /** Where discovery resumes for this runtime's events. Empty before its first discovery. */
  cursor(runtimeId = defaultEventSource): string {
    return (
      (
        this.db.prepare("SELECT value FROM metadata WHERE key=?").get(cursorKey(runtimeId)) as
          | { value: string }
          | undefined
      )?.value ?? ""
    );
  }
  recordEvents(events: RuntimeEvent[], cursor: string, runtimeId = defaultEventSource) {
    const key = cursorKey(runtimeId);
    if (!events.length && cursor === this.cursor(runtimeId)) return;
    this.database.transaction(() => {
      for (const found of events)
        if (found.kind !== "activity") {
          // A silent check-in is kept, for run settlement, but marked so nothing tells anyone about it.
          const event = this.checkIns?.quiet(found) ? { ...found, quiet: true } : found;
          this.db
            .prepare("INSERT OR IGNORE INTO notification_events VALUES(?,?,?)")
            .run(event.id, JSON.stringify(event), Date.now());
          this.db
            .prepare(
              "INSERT INTO notification_ingestion(event_id) SELECT ? WHERE NOT EXISTS(SELECT 1 FROM notification_ingestion WHERE event_id=?)",
            )
            .run(event.id, event.id);
          if (event.runId && ["completed", "failed", "interrupted"].includes(event.kind))
            this.db
              .prepare(
                "INSERT OR IGNORE INTO run_settlements(bot_id,run_id,ingestion_id) SELECT ?,?,id FROM notification_ingestion WHERE event_id=?",
              )
              .run(event.botId, event.runId, event.id);
          this.notifications.enqueue(event);
        }
      const existing = this.db.prepare("SELECT value FROM metadata WHERE key=?").get(key) as
        | { value: string }
        | undefined;
      if (existing?.value !== cursor && (existing !== undefined || cursor !== ""))
        this.db
          .prepare(
            "INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          )
          .run(key, cursor);
    });
  }
  enqueueKnownEvents(now = Date.now()) {
    // Take the mark before reading. The 24-hour window only shrinks as time passes, so an empty
    // pass stays empty until a write on this or another connection advances the mark.
    const mark = this.db.isTransaction ? undefined : this.database.changeMark();
    if (
      mark !== undefined &&
      this.replayIdle &&
      this.replayIdle.mark === mark &&
      now >= this.replayIdle.now
    )
      return;
    // Late participants still receive recent events; a new follower never gets a month of history.
    const since = now - 86400000;
    const rows = this.db
      .prepare(
        `SELECT id,
           json_extract(value,'$.botId') AS botId,
           json_extract(value,'$.runId') AS runId,
           json_extract(value,'$.routineId') AS routineId,
           json_extract(value,'$.occurredAt') AS occurredAt,
           json_extract(value,'$.quiet') AS quiet
         FROM notification_events WHERE created_at>=?`,
      )
      .all(since) as {
      id: string;
      botId: string;
      runId: string | null;
      routineId: string | null;
      occurredAt: unknown;
      quiet: unknown;
    }[];
    if (!rows.length) {
      if (mark !== undefined) this.replayIdle = { mark, now };
      return;
    }
    const followers = this.notifications.loadFollowers();
    const followersByBot = new Map<string, string[]>();
    for (const entry of followers) {
      for (const botId of entry.followBots) {
        const list = followersByBot.get(botId);
        if (list) list.push(entry.userId);
        else followersByBot.set(botId, [entry.userId]);
      }
    }
    const queued = new Map<string, Set<string>>();
    for (const row of this.db
      .prepare(
        "SELECT o.event_id AS eventId, o.user_id AS userId FROM notification_events e JOIN outbox o ON o.event_id=e.id WHERE e.created_at>=?",
      )
      .all(since) as { eventId: string; userId: string }[]) {
      let set = queued.get(row.eventId);
      if (!set) queued.set(row.eventId, (set = new Set()));
      set.add(row.userId);
    }
    const participants = new Map<string, string[]>();
    for (const row of this.db
      .prepare(
        "SELECT DISTINCT p.run_id AS runId, p.user_id AS userId FROM notification_events e JOIN participants p ON p.run_id=json_extract(e.value,'$.runId') WHERE e.created_at>=?",
      )
      .all(since) as { runId: string; userId: string }[]) {
      const list = participants.get(row.runId);
      if (list) list.push(row.userId);
      else participants.set(row.runId, [row.userId]);
    }
    const bots = [...new Set(rows.map((row) => row.botId))];
    const receivers = new Map<string, ReturnType<PresentationRepository["receiver"]>>();
    const receiverFor = (userId: string) => {
      let receiver = receivers.get(userId);
      if (!receiver) receivers.set(userId, (receiver = this.presentation.receiver(userId, bots)));
      return receiver;
    };
    const routineCache = new Map<string, string[]>();
    const pendingIds: string[] = [];
    for (const row of rows) {
      if (row.quiet) continue;
      let direct: string[] = [];
      if (row.routineId) {
        const key = `${row.botId}\0${row.routineId}`;
        let cached = routineCache.get(key);
        if (!cached) {
          cached = this.notifications.routineRecipients(row.botId, row.routineId);
          routineCache.set(key, cached);
        }
        direct = cached;
      } else if (row.runId) {
        direct = participants.get(row.runId) ?? [];
      }
      const followed = followersByBot.get(row.botId) ?? [];
      if (!direct.length && !followed.length) continue;
      const already = queued.get(row.id);
      const candidates =
        direct.length && followed.length
          ? new Set([...direct, ...followed])
          : direct.length
            ? direct
            : followed;
      for (const userId of candidates) {
        if (!already?.has(userId) && receiverFor(userId).mayReceive(row.botId, row.occurredAt)) {
          pendingIds.push(row.id);
          break;
        }
      }
    }
    if (!pendingIds.length) {
      if (mark !== undefined) this.replayIdle = { mark, now };
      return;
    }
    const pending = (
      this.db
        .prepare(
          "SELECT value FROM notification_events WHERE id IN (SELECT value FROM json_each(?))",
        )
        .all(JSON.stringify(pendingIds)) as { value: string }[]
    ).map((row) => JSON.parse(row.value) as RuntimeEvent & { quiet?: boolean });
    this.database.transaction(() => {
      for (const event of pending) this.notifications.enqueue(event, followers);
    });
  }
  /** How the runtime last reported a run ending, from discovered events, or undefined before it has. */
  runOutcome(botId: string, runId: string): "completed" | "failed" | "interrupted" | undefined {
    const row = this.db
      .prepare(`SELECT json_extract(e.value,'$.kind') AS kind FROM run_settlements s JOIN notification_ingestion i ON i.id=s.ingestion_id
      JOIN notification_events e ON e.id=i.event_id WHERE s.bot_id=? AND s.run_id=? ORDER BY s.ingestion_id DESC LIMIT 1`)
      .get(botId, runId) as { kind: string } | undefined;
    return row && ["completed", "failed", "interrupted"].includes(row.kind)
      ? (row.kind as "completed" | "failed" | "interrupted")
      : undefined;
  }
  /** Reads ingested events after `afterSeq` whose event ID starts with `idPrefix`, oldest first. */
  listIngestedByPrefix(
    afterSeq: number,
    idPrefix: string,
    limit = 100,
  ): { seq: number; event: RuntimeEvent }[] {
    const rows = this.db
      .prepare(
        `SELECT i.id AS seq,e.value FROM notification_ingestion i JOIN notification_events e ON e.id=i.event_id
         WHERE i.id>? AND e.id GLOB ? ORDER BY i.id LIMIT ?`,
      )
      .all(afterSeq, `${idPrefix}*`, limit) as { seq: number; value: string }[];
    return rows.map(({ seq, value }) => ({ seq, event: JSON.parse(value) as RuntimeEvent }));
  }
  latestEventFrontier(): number {
    return (
      (
        this.db
          .prepare("SELECT seq FROM sqlite_sequence WHERE name='notification_ingestion'")
          .get() as { seq: number } | undefined
      )?.seq ?? 0
    );
  }
  /**
   * One page of this person's events. Events they may not receive, by mayReceive, are
   * skipped and never move the returned frontier, so it reveals nothing about hidden activity.
   * Older visible events before `initialSince` are passed over but do move it.
   */
  eventPage(
    userId: string,
    frontier: number,
    upperFrontier: number,
    botIds: string[],
    initialSince?: string,
  ) {
    const receiver = this.presentation.receiver(userId, botIds);
    if (!receiver.botIds.length) return { events: [], frontier: String(frontier), hasMore: false };
    const parsedSince = initialSince ? Date.parse(initialSince) : null;
    const since = parsedSince !== null && Number.isFinite(parsedSince) ? parsedSince : null;
    let start = frontier;
    if (since !== null) {
      const floor = (
        this.db
          .prepare(
            "SELECT min(i.id) - 1 AS floor FROM notification_events e JOIN notification_ingestion i ON i.event_id=e.id WHERE e.created_at>=?",
          )
          .get(since) as { floor: number | null }
      ).floor;
      start = floor === null ? Math.max(frontier, upperFrontier) : Math.max(frontier, floor);
    }
    const botPlaceholders = receiver.botIds.map(() => "?").join(",");
    // One ordered pass over light columns: whole events are read only for the page. Sharing is
    // checked here, once per assistant, instead of per row in SQL. Past a full page the rest is
    // never read; otherwise the pass has seen every visible event and so the newest one.
    const candidates = this.db
      .prepare(`SELECT i.id,e.id AS eventId,json_extract(e.value,'$.botId') AS botId,json_extract(e.value,'$.occurredAt') AS occurredAt,e.created_at AS createdAt,json_extract(e.value,'$.quiet') AS quiet
      FROM notification_ingestion i JOIN notification_events e ON e.id=i.event_id
      WHERE i.id>? AND i.id<=? AND json_extract(e.value,'$.botId') IN (${botPlaceholders}) ORDER BY i.id`);
    const rows: { id: number; eventId: string }[] = [];
    let last = frontier;
    let sawVisible = false;
    for (const row of candidates.iterate(start, upperFrontier, ...receiver.botIds) as Iterable<{
      id: number;
      eventId: string;
      botId: string;
      occurredAt: unknown;
      createdAt: number;
      quiet: unknown;
    }>) {
      if (!receiver.mayReceive(row.botId, row.occurredAt)) continue;
      sawVisible = true;
      last = row.id;
      if (row.quiet) continue;
      if (since !== null && !(row.createdAt >= since)) continue;
      rows.push(row);
      if (rows.length > 100) break;
    }
    // When skipping ahead to initialSince saw no visible event, walk back from that floor to find
    // the newest visible older event without ever returning the floor itself (which could reveal hidden activity).
    if (!sawVisible && start > frontier) {
      const older = this.db
        .prepare(`SELECT i.id,json_extract(e.value,'$.botId') AS botId,json_extract(e.value,'$.occurredAt') AS occurredAt
        FROM notification_ingestion i JOIN notification_events e ON e.id=i.event_id
        WHERE i.id>? AND i.id<=? AND json_extract(e.value,'$.botId') IN (${botPlaceholders}) ORDER BY i.id DESC`);
      for (const row of older.iterate(
        frontier,
        Math.min(start, upperFrontier),
        ...receiver.botIds,
      ) as Iterable<{ id: number; botId: string; occurredAt: unknown }>) {
        if (receiver.mayReceive(row.botId, row.occurredAt)) {
          last = row.id;
          break;
        }
      }
    }
    const hasMore = rows.length > 100;
    const page = rows.slice(0, 100);
    const values = new Map(
      (
        this.db
          .prepare(
            "SELECT id,value FROM notification_events WHERE id IN (SELECT value FROM json_each(?))",
          )
          .all(JSON.stringify(page.map((row) => row.eventId))) as { id: string; value: string }[]
      ).map((row) => [row.id, row.value]),
    );
    return {
      events: page.map((row) => JSON.parse(values.get(row.eventId)!) as RuntimeEvent),
      frontier: String(hasMore ? page.at(-1)!.id : Math.max(frontier, last)),
      hasMore,
    };
  }
  todaySeen(userId: string): string | undefined {
    return (
      this.db.prepare("SELECT seen_at FROM today_seen WHERE user_id=?").get(userId) as
        | { seen_at: string }
        | undefined
    )?.seen_at;
  }
  todayFrontier(userId: string): number {
    return (
      (
        this.db.prepare("SELECT event_frontier FROM today_seen WHERE user_id=?").get(userId) as
          | { event_frontier: number }
          | undefined
      )?.event_frontier ?? 0
    );
  }
  markTodaySeen(userId: string, seenAt: string, frontier: number) {
    this.db
      .prepare(
        "INSERT INTO today_seen VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET seen_at=max(today_seen.seen_at,excluded.seen_at),event_frontier=max(today_seen.event_frontier,excluded.event_frontier)",
      )
      .run(userId, seenAt, frontier);
  }
}
