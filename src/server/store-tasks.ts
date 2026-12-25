import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import {
  BOT_TASK_STATUSES,
  TASK_LIMITS,
  TASK_STATUSES,
  type BotTaskStatus,
  type NativeTask,
  type TaskStatus,
  type TaskCounts,
  type TaskDelivery,
} from "../shared/tasks.js";
import type { StoreDatabase } from "./store-database.js";

export const followUpAtSchema = z.iso.datetime({ offset: true }).nullish();

function followUpMillis(value: string | null | undefined) {
  if (value == null) return null;
  if (!followUpAtSchema.safeParse(value).success)
    throw new InvalidInput("Provide followUpAt as an ISO timestamp with Z or a UTC offset.");
  return Date.parse(value);
}

function staleTask() {
  return new Conflict(
    "This task changed. Refresh and check the latest version before trying again.",
    "task_conflict",
  );
}

type TaskRow = {
  revision: number;
  delivery_state: TaskDelivery | null;
  delivery_sender: string | null;
  delivery_text: string | null;
  id: string;
  bot_id: string;
  title: string;
  notes: string;
  status: TaskStatus;
  summary: string | null;
  follow_up_at: number | null;
  source_message_id: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  completed_by: string | null;
};

function toTask(row: TaskRow): NativeTask {
  return {
    id: row.id,
    revision: row.revision,
    ...(row.delivery_state ? { delivery: row.delivery_state } : {}),
    ...(row.delivery_sender ? { deliverySender: row.delivery_sender } : {}),
    botId: row.bot_id,
    title: row.title,
    notes: row.notes,
    status: row.status,
    summary: row.summary,
    followUpAt: row.follow_up_at === null ? null : new Date(row.follow_up_at).toISOString(),
    sourceMessageId: row.source_message_id,
    createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    completedAt: row.completed_at === null ? null : new Date(row.completed_at).toISOString(),
    completedBy: row.completed_by,
  };
}

export class TaskRepository {
  constructor(private readonly database: StoreDatabase) {}
  private get db() {
    return this.database.db;
  }

  get(id: string): NativeTask | undefined {
    const row = this.db.prepare("SELECT * FROM native_tasks WHERE id=?").get(id) as
      | TaskRow
      | undefined;
    return row ? toTask(row) : undefined;
  }

  findRequestTaskId(userId: string, requestId: string): string | undefined {
    const row = this.db
      .prepare("SELECT task_id FROM native_task_requests WHERE user_id=? AND request_id=?")
      .get(userId, requestId) as { task_id: string } | undefined;
    return row?.task_id;
  }

  recordRequest(userId: string, requestId: string, taskId: string, now = Date.now()) {
    this.db
      .prepare(
        "INSERT INTO native_task_requests(user_id,request_id,task_id,created_at) VALUES(?,?,?,?)",
      )
      .run(userId, requestId, taskId, now);
  }

  countsForBots(botIds: readonly string[], now: number): TaskCounts {
    if (!botIds.length) return { open: 0, completed: 0, due: 0, decisions: 0 };
    return this.db
      .prepare(`
      SELECT count(*) FILTER (WHERE status<>'done') AS open,
             count(*) FILTER (WHERE status='done') AS completed,
             count(*) FILTER (WHERE status<>'done' AND follow_up_at<=?) AS due,
             count(*) FILTER (WHERE status<>'done' AND (follow_up_at IS NULL OR follow_up_at>?)
               AND (status IN ('needs_input','ready_for_review') OR delivery_state<>'accepted')) AS decisions
      FROM native_tasks WHERE bot_id IN (${botIds.map(() => "?").join(",")})
    `)
      .get(now, now, ...botIds) as TaskCounts;
  }

  listForBots(
    botIds: readonly string[],
    options: {
      status?: TaskStatus | "open";
      limit?: number;
      offset?: number;
      forAssistant?: boolean;
      now?: number;
    } = {},
  ): NativeTask[] {
    if (!botIds.length) return [];
    const placeholders = botIds.map(() => "?").join(",");
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const params: (string | number)[] = [...botIds];
    let filter = "";
    if (options.status === "open") {
      filter = " AND status<>'done'";
    } else if (options.status) {
      filter = " AND status=?";
      params.push(options.status);
    }
    if (options.forAssistant)
      filter += " AND (delivery_state IS NULL OR delivery_state='accepted')";
    params.push(options.now ?? Date.now(), limit, options.offset ?? 0);
    const rows = this.db
      .prepare(
        `SELECT * FROM native_tasks
         WHERE bot_id IN (${placeholders})${filter}
         ORDER BY
           CASE WHEN status<>'done' AND follow_up_at<=? THEN follow_up_at END ASC NULLS LAST,
           CASE WHEN delivery_state<>'accepted' THEN 0 ELSE 1 END,
           CASE status
             WHEN 'ready_for_review' THEN 0
             WHEN 'needs_input' THEN 1
             WHEN 'working' THEN 2
             ELSE 3
           END,
           ${options.forAssistant ? "" : "CASE WHEN status='working' THEN follow_up_at END ASC NULLS LAST,"}
           updated_at DESC,
           id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params) as TaskRow[];
    return rows.map(toTask);
  }

  create(input: {
    botId: string;
    title: string;
    notes?: string;
    status?: BotTaskStatus;
    followUpAt?: string | null;
    sourceMessageId?: string | null;
    createdBy: string;
    now?: number;
  }): NativeTask {
    const title = input.title.trim();
    if (!title || title.length > TASK_LIMITS.titleMax)
      throw new InvalidInput(
        `Task title must be between 1 and ${TASK_LIMITS.titleMax} characters.`,
      );
    const notes = (input.notes ?? "").trim();
    if (notes.length > TASK_LIMITS.notesMax)
      throw new InvalidInput(`Task notes can be at most ${TASK_LIMITS.notesMax} characters.`);
    const status = input.status ?? "working";
    if (!BOT_TASK_STATUSES.includes(status))
      throw new InvalidInput("New tasks must start as working, needs_input, or ready_for_review.");
    const id = randomUUID();
    const now = input.now ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO native_tasks(
          id,bot_id,title,notes,status,summary,follow_up_at,source_message_id,created_by,created_at,updated_at,completed_at,completed_by
        ) VALUES(?,?,?,?,?,NULL,?,?,?,?,?,NULL,NULL)`,
      )
      .run(
        id,
        input.botId,
        title,
        notes,
        status,
        followUpMillis(input.followUpAt),
        input.sourceMessageId ?? null,
        input.createdBy,
        now,
        now,
      );
    return this.get(id)!;
  }

  /**
   * Updates a task. When `allowComplete` is false (bot/MCP callers), transitioning to `done`
   * is refused so only a human member can formally sign off on completed work.
   */
  update(
    id: string,
    patch: {
      revision: number;
      reopen?: true;
      title?: string;
      notes?: string;
      status?: TaskStatus;
      summary?: string | null;
      followUpAt?: string | null;
      feedback?: string;
    },
    actor: { id: string; allowComplete: boolean; expectedBotId?: string; now?: number },
  ): NativeTask {
    const existing = this.db.prepare("SELECT * FROM native_tasks WHERE id=?").get(id) as
      | TaskRow
      | undefined;
    if (!existing || (actor.expectedBotId && existing.bot_id !== actor.expectedBotId))
      throw new NotFound("Task not found.");
    if (existing.revision !== patch.revision) throw staleTask();
    if (existing.status === "done" && (!actor.allowComplete || !patch.reopen)) {
      throw new Conflict(
        "Only a household member can reopen a completed task. Reopen it before making changes.",
        "human_signoff_required",
      );
    }
    if (patch.reopen && existing.status !== "done") throw staleTask();
    if (
      existing.delivery_state &&
      existing.delivery_state !== "accepted" &&
      patch.status !== "done"
    ) {
      throw new Conflict("Retry delivery before editing this task.", "task_conflict");
    }
    const title = patch.title !== undefined ? patch.title.trim() : existing.title;
    if (!title || title.length > TASK_LIMITS.titleMax)
      throw new InvalidInput(
        `Task title must be between 1 and ${TASK_LIMITS.titleMax} characters.`,
      );
    let notes = patch.notes !== undefined ? patch.notes.trim() : existing.notes;
    if (patch.feedback?.trim()) {
      const note = `Changes requested: ${patch.feedback.trim().slice(0, TASK_LIMITS.feedbackMax)}`;
      notes = notes ? `${notes}\n\n${note}` : note;
    }
    if (notes.length > TASK_LIMITS.notesMax)
      throw new InvalidInput(`Task notes can be at most ${TASK_LIMITS.notesMax} characters.`);
    const status = patch.reopen ? "working" : (patch.status ?? existing.status);
    if (!TASK_STATUSES.includes(status)) throw new InvalidInput("Unsupported task status.");
    if (status === "done" && !actor.allowComplete)
      throw new Conflict(
        "Only a household member can mark a task done. Set status to 'ready_for_review' with a summary instead.",
        "human_signoff_required",
      );
    const summary =
      patch.summary === undefined
        ? existing.summary
        : patch.summary === null
          ? null
          : patch.summary.trim().slice(0, TASK_LIMITS.summaryMax) || null;
    const now = actor.now ?? Date.now();
    const followUpAt =
      patch.followUpAt === undefined ? existing.follow_up_at : followUpMillis(patch.followUpAt);
    const completedAt = status === "done" ? (existing.completed_at ?? now) : null;
    const completedBy = status === "done" ? (existing.completed_by ?? actor.id) : null;
    const changed = this.db
      .prepare(
        `UPDATE native_tasks
         SET title=?,notes=?,status=?,summary=?,follow_up_at=?,updated_at=?,completed_at=?,completed_by=?,
           revision=revision+1, delivery_state=NULL, delivery_sender=NULL, delivery_text=NULL
         WHERE id=? AND revision=?`,
      )
      .run(
        title,
        notes,
        status,
        summary,
        followUpAt,
        now,
        completedAt,
        completedBy,
        id,
        patch.revision,
      );
    if (!changed.changes) throw staleTask();
    return this.get(id)!;
  }

  /** Written in the same transaction as the task change. A restart leaves the exact request retryable. */
  queueDelivery(task: NativeTask, sender: string, text: string) {
    this.db
      .prepare(
        "UPDATE native_tasks SET delivery_state='pending',delivery_sender=?,delivery_text=? WHERE id=? AND revision=?",
      )
      .run(sender, text, task.id, task.revision);
  }

  delivery(id: string, revision: number) {
    const row = this.db
      .prepare("SELECT * FROM native_tasks WHERE id=? AND revision=?")
      .get(id, revision) as TaskRow | undefined;
    if (!row?.delivery_sender || !row.delivery_text) throw staleTask();
    return {
      senderId: row.delivery_sender,
      text: row.delivery_text,
      requestId: `task-${id}-${revision}`,
      botId: row.bot_id,
      attachments: [],
    };
  }

  settleDelivery(id: string, revision: number, delivery: TaskDelivery, messageId?: string) {
    // Rejected and interrupted requests can have terminal queue receipts. Retry those with a new ID, but preserve the key for unknown outcomes.
    // A delayed failure cannot undo another retry's acceptance or resurrect a completed task.
    this.db
      .prepare(`UPDATE native_tasks SET revision=revision+?, delivery_state=?,
      source_message_id=COALESCE(source_message_id,?),
      delivery_sender=CASE WHEN ?='accepted' THEN NULL ELSE delivery_sender END,
      delivery_text=CASE WHEN ?='accepted' THEN NULL ELSE delivery_text END
      WHERE id=? AND revision=? AND delivery_text IS NOT NULL`)
      .run(
        Number(delivery === "failed"),
        delivery,
        delivery === "accepted" ? (messageId ?? null) : null,
        delivery,
        delivery,
        id,
        revision,
      );
    const task = this.get(id);
    if (!task) throw new NotFound("Task not found.");
    return task;
  }

  delete(id: string, revision: number) {
    if (
      !this.db.prepare("DELETE FROM native_tasks WHERE id=? AND revision=?").run(id, revision)
        .changes
    )
      throw staleTask();
  }
}
