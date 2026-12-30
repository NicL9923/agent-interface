import { randomUUID } from "node:crypto";
import { Conflict, InvalidInput, NotFound, submissionConflictMessage } from "../shared/errors.js";
import type { QueueItem, QueueItemPriority, QueueListRequest } from "../shared/queue.js";
import type { StoreDatabase } from "./store-database.js";
import { provenanceTag } from "./turn-privacy.js";

export type EnqueueInput = Pick<
  QueueItem,
  "botId" | "requestId" | "senderId" | "senderName" | "text"
> &
  Partial<Pick<QueueItem, "files" | "priority">> & { expectedVersion?: number };

type QueueRow = Omit<QueueItem, "files" | "priority" | "claimedAt" | "settledAt" | "error"> & {
  files: string;
  priority: number;
  claimedAt: number | null;
  settledAt: number | null;
  error: string | null;
};
type QueueOrder = { id: string; position: number; priority: number };

const columns = `id, bot_id AS botId, request_id AS requestId, sender_id AS senderId,
  sender_name AS senderName, text, files, position, status, priority,
  conversation_version AS conversationVersion, edit_revision AS editRevision,
  created_at AS createdAt, updated_at AS updatedAt,
  claimed_at AS claimedAt, settled_at AS settledAt, error`;
const order = "priority DESC, position ASC, created_at ASC, id ASC";
const priorityValue = (priority?: QueueItemPriority) => (priority === "send_now" ? 1 : 0);
const missingItem = () => new NotFound("Queued message not found", "queue_item_not_found");

function queueItem({ files, priority, claimedAt, settledAt, error, ...row }: QueueRow): QueueItem {
  return {
    ...row,
    files: JSON.parse(files) as QueueItem["files"],
    priority: priority === 1 ? "send_now" : "normal",
    ...(claimedAt !== null ? { claimedAt } : {}),
    ...(settledAt !== null ? { settledAt } : {}),
    ...(error !== null ? { error } : {}),
  };
}

export type QueueAdmission = Pick<
  QueueItem,
  "id" | "botId" | "senderId" | "text" | "status" | "conversationVersion"
> & {
  runId: string | null;
};

export type QueueSettlement = {
  runId: string | null;
  status: "interrupted" | "completed";
  at: number;
};

/** Durable admission and dispatch. SQLite serializes writers across store connections. */
export class QueueRepository {
  constructor(private readonly database: StoreDatabase) {}
  private get db() {
    return this.database.db;
  }
  readonly #listeners = new Set<(botId: string) => void>();

  /**
   * Hears every queue table mutation for an assistant, so open `?queue=1` streams reload the
   * queue without firing on unrelated conversation version bumps. Runs inside the writing
   * transaction; a listener only queues a notice.
   */
  watch(listener: (botId: string) => void) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  private notify(botId: string) {
    for (const listener of this.#listeners) {
      try {
        listener(botId);
      } catch {
        /* A watcher never fails a queue write. */
      }
    }
  }

  version(botId: string): number {
    const row = this.db
      .prepare("SELECT version FROM bot_conversation_versions WHERE bot_id=?")
      .get(botId) as { version: number } | undefined;
    return row?.version ?? 0;
  }

  /** Runtime callers can also advance this in the transaction that records an external turn or prompt. */
  bumpVersion(botId: string): number {
    const row = this.db
      .prepare(`INSERT INTO bot_conversation_versions(bot_id,version) VALUES(?,1)
        ON CONFLICT(bot_id) DO UPDATE SET version=version+1 RETURNING version`)
      .get(botId) as { version: number };
    return row.version;
  }

  enqueue(input: EnqueueInput): QueueItem {
    return this.database.transaction(() => {
      const existing = this.db
        .prepare(`SELECT ${columns} FROM bot_queue WHERE request_id=?`)
        .get(input.requestId) as QueueRow | undefined;
      if (existing) {
        if (existing.botId !== input.botId || existing.senderId !== input.senderId)
          throw new Conflict(submissionConflictMessage, "submission_conflict");
        return queueItem(existing);
      }
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== this.version(input.botId)
      )
        throw new Conflict(
          "The conversation changed before your action was sent.",
          "conversation_changed",
        );
      const now = Date.now();
      const version = this.bumpVersion(input.botId);
      const row = this.db
        .prepare(`INSERT INTO bot_queue(id,bot_id,request_id,sender_id,sender_name,text,files,position,status,
          priority,conversation_version,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,(SELECT coalesce(max(position),0)+1 FROM bot_queue WHERE bot_id=?),
            'queued',?,?,?,?) RETURNING ${columns}`)
        .get(
          randomUUID(),
          input.botId,
          input.requestId,
          input.senderId,
          input.senderName,
          input.text,
          JSON.stringify(input.files ?? []),
          input.botId,
          priorityValue(input.priority),
          version,
          now,
          now,
        ) as QueueRow;
      this.notify(input.botId);
      return queueItem(row);
    });
  }

  list(botId: string, { includeSettled = false }: QueueListRequest = {}): QueueItem[] {
    const statuses = includeSettled ? "" : "AND status IN ('queued','running')";
    return (
      this.db
        .prepare(`SELECT ${columns} FROM bot_queue WHERE bot_id=? ${statuses} ORDER BY ${order}`)
        .all(botId) as QueueRow[]
    ).map(queueItem);
  }

  snapshot(
    botId: string,
    options: QueueListRequest = {},
  ): { items: QueueItem[]; conversationVersion: number } {
    return this.database.transaction(() => ({
      items: this.list(botId, options),
      conversationVersion: this.version(botId),
    }));
  }

  get(botId: string, itemId: string): QueueItem {
    const row = this.db
      .prepare(`SELECT ${columns} FROM bot_queue WHERE bot_id=? AND id=?`)
      .get(botId, itemId) as QueueRow | undefined;
    if (!row) throw missingItem();
    return queueItem(row);
  }

  private requireQueued(item: QueueItem) {
    if (item.status !== "queued")
      throw new Conflict("This message is no longer queued.", "queue_item_not_queued");
    return item;
  }

  edit(
    botId: string,
    itemId: string,
    userId: string,
    text: string,
    {
      allowHousehold = false,
      expectedRevision,
    }: { allowHousehold?: boolean; expectedRevision?: number } = {},
  ): QueueItem {
    return this.database.transaction(() => {
      const item = this.get(botId, itemId);
      if (item.senderId !== userId && !allowHousehold) throw missingItem();
      this.requireQueued(item);
      if (!text.trim() && !item.files.length) throw new InvalidInput("Message cannot be empty");
      if (text === item.text) return item;
      if (expectedRevision !== undefined && expectedRevision !== item.editRevision)
        throw new Conflict(
          "This queued message was edited by someone else.",
          "queue_item_conflict",
        );
      const row = this.db
        .prepare(
          `UPDATE bot_queue SET text=?,edit_revision=edit_revision+1,updated_at=? WHERE id=? RETURNING ${columns}`,
        )
        .get(text, Date.now(), itemId) as QueueRow;
      this.bumpVersion(botId);
      this.notify(botId);
      return queueItem(row);
    });
  }

  reorder(botId: string, itemId: string, beforeItemId: string | null): QueueItem {
    return this.database.transaction(() => {
      const item = this.requireQueued(this.get(botId, itemId));
      if (beforeItemId === itemId) return item;
      const target =
        beforeItemId === null ? undefined : this.requireQueued(this.get(botId, beforeItemId));
      // A move across the priority boundary takes the destination's priority so every drop has its requested position.
      return this.move(item, target?.id ?? null, priorityValue(target?.priority));
    });
  }

  promoteToSendNow(botId: string, itemId: string): QueueItem {
    return this.database.transaction(() => {
      const item = this.requireQueued(this.get(botId, itemId));
      const first = this.db
        .prepare(`SELECT id FROM bot_queue WHERE bot_id=? AND status='queued' AND id<>?
        ORDER BY ${order} LIMIT 1`)
        .get(botId, itemId) as { id: string } | undefined;
      return this.move(item, first?.id ?? null, priorityValue("send_now"));
    });
  }

  private move(item: QueueItem, beforeItemId: string | null, priority: number): QueueItem {
    const rows = this.db
      .prepare(`SELECT id,position,priority FROM bot_queue
      WHERE bot_id=? AND status='queued' ORDER BY ${order}`)
      .all(item.botId) as QueueOrder[];
    // Reuse the queued positions. Settled and running rows stay in place and new admissions still append at max+1.
    const positions = rows.map((row) => row.position).sort((a, b) => a - b);
    const [moving] = rows.splice(
      rows.findIndex((row) => row.id === item.id),
      1,
    );
    if (!moving) return item;
    rows.splice(
      beforeItemId === null ? rows.length : rows.findIndex((row) => row.id === beforeItemId),
      0,
      moving,
    );
    const update = this.db.prepare(
      "UPDATE bot_queue SET position=?,priority=?,updated_at=? WHERE id=?",
    );
    const now = Date.now();
    let changed = false;
    for (const [index, row] of rows.entries()) {
      const nextPriority = row.id === item.id ? priority : row.priority;
      const position = positions[index];
      if (position === undefined || (row.position === position && nextPriority === row.priority))
        continue;
      update.run(position, nextPriority, now, row.id);
      changed = true;
    }
    if (!changed) return item;
    this.bumpVersion(item.botId);
    this.notify(item.botId);
    return this.get(item.botId, item.id);
  }

  cancel(botId: string, itemId: string): QueueItem {
    return this.database.transaction(() => {
      this.requireQueued(this.get(botId, itemId));
      return this.settle(botId, itemId, "cancelled");
    });
  }

  /** The message `claimNext` would take, unless the queue is empty or a turn already holds it. */
  nextToClaim(botId: string): QueueItem | undefined {
    const row = this.db
      .prepare(`SELECT ${columns} FROM bot_queue WHERE bot_id=? AND status='queued'
        AND NOT EXISTS(SELECT 1 FROM bot_queue WHERE bot_id=? AND status='running')
        ORDER BY ${order} LIMIT 1`)
      .get(botId, botId) as QueueRow | undefined;
    return row && queueItem(row);
  }

  claimNext(botId: string, runId: string): QueueItem | undefined {
    return this.database.transaction(() => {
      const now = Date.now();
      const row = this.db
        .prepare(`UPDATE bot_queue SET status='running',run_id=?,claimed_at=?,updated_at=?
        WHERE id=(SELECT id FROM bot_queue WHERE bot_id=? AND status='queued'
          AND NOT EXISTS(SELECT 1 FROM bot_queue WHERE bot_id=? AND status='running')
          ORDER BY ${order} LIMIT 1) RETURNING ${columns}`)
        .get(runId, now, now, botId, botId) as QueueRow | undefined;
      if (!row) return undefined;
      this.bumpVersion(botId);
      this.notify(botId);
      return queueItem(row);
    });
  }

  complete(botId: string, itemId: string): QueueItem {
    return this.finishRun(botId, itemId, "completed");
  }

  fail(botId: string, itemId: string, error: string): QueueItem {
    return this.finishRun(botId, itemId, "interrupted", error);
  }

  private finishRun(
    botId: string,
    itemId: string,
    status: "completed" | "interrupted",
    error?: string,
  ): QueueItem {
    return this.database.transaction(() => {
      const item = this.get(botId, itemId);
      if (item.status === status) return item;
      if (item.status !== "running")
        throw new Conflict("This message is no longer running.", "queue_item_not_running");
      return this.settle(botId, itemId, status, error);
    });
  }

  private settle(
    botId: string,
    itemId: string,
    status: "completed" | "interrupted" | "cancelled",
    error?: string,
  ): QueueItem {
    const now = Date.now();
    const row = this.db
      .prepare(`UPDATE bot_queue SET status=?,error=?,settled_at=?,updated_at=?
      WHERE id=? RETURNING ${columns}`)
      .get(status, error ?? null, now, now, itemId) as QueueRow;
    this.bumpVersion(botId);
    this.notify(botId);
    return queueItem(row);
  }

  markRunningInterrupted(botId?: string): number {
    return this.database.transaction(() => {
      const now = Date.now();
      const scope = botId === undefined ? "" : "AND bot_id=?";
      const interrupted = this.db
        .prepare(`UPDATE bot_queue SET status='interrupted',settled_at=?,updated_at=?
        WHERE status='running' ${scope} RETURNING bot_id AS botId`)
        .all(now, now, ...(botId === undefined ? [] : [botId])) as { botId: string }[];
      const notified = new Set<string>();
      for (const row of interrupted) {
        this.bumpVersion(row.botId);
        notified.add(row.botId);
      }
      for (const id of notified) this.notify(id);
      return interrupted.length;
    });
  }

  byRequestId(requestId: string): QueueAdmission | undefined {
    return this.db
      .prepare(
        `SELECT id,bot_id AS botId,sender_id AS senderId,text,status,run_id AS runId,
          conversation_version AS conversationVersion FROM bot_queue WHERE request_id=?`,
      )
      .get(requestId) as QueueAdmission | undefined;
  }

  latestSettlement(botId: string): QueueSettlement | undefined {
    return this.recentSettlements(botId, 1)[0];
  }

  /** The turns that ended most recently, newest first. */
  recentSettlements(botId: string, limit: number): QueueSettlement[] {
    return this.db
      .prepare(
        `SELECT run_id AS runId, status, settled_at AS at FROM bot_queue
         WHERE bot_id=? AND status IN ('completed','interrupted')
         ORDER BY settled_at DESC, rowid DESC LIMIT ?`,
      )
      .all(botId, limit) as QueueSettlement[];
  }

  /** Records, on a private assistant's hand-offs still queued elsewhere, whose they are. */
  keepPrivate(botId: string, ownerId: string) {
    this.db
      .prepare(
        "UPDATE bot_queue SET request_id=request_id||? WHERE sender_id=? AND instr(request_id,':from.')=0",
      )
      .run(`:${provenanceTag({ privateTo: [ownerId] })}`.slice(0, -1), `bot:${botId}`);
  }

  forgetBot(botId: string) {
    const deleted = this.db.prepare("DELETE FROM bot_queue WHERE bot_id=?").run(botId).changes;
    this.bumpVersion(botId);
    if (deleted > 0) this.notify(botId);
  }
}
