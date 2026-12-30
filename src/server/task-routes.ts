import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  BOT_TASK_STATUSES,
  TASK_LIMITS,
  TASK_STATUSES,
  type TaskDelivery,
} from "../shared/tasks.js";
import type { Runtime } from "../shared/types.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { assistantNotFoundError, visibleBots, visibleTo } from "./bot-access.js";
import { httpError } from "./http-error.js";
import { safeError } from "./logging.js";
import { id, stripUndefined } from "./schemas.js";
import { followUpAtSchema } from "./store-tasks.js";
import type { Store } from "./store.js";

export function installTaskRoutes(
  app: FastifyInstance,
  { runtime, store }: { runtime: Runtime; store: Store },
) {
  // Runtime submission is idempotent by request ID. A lost response retries the original
  // task revision with the same sender and text, without applying its feedback a second time.
  const sending = new Set<string>();
  async function deliver(id: string, revision: number, userId: string) {
    const input = store.tasks.delivery(id, revision);
    if (input.senderId !== userId)
      throw httpError(403, "Only the original sender can retry this delivery.");
    if (sending.has(input.requestId))
      throw httpError(409, "This assignment is already being delivered.");
    sending.add(input.requestId);
    let delivery: TaskDelivery = "uncertain";
    let messageId: string | undefined;
    try {
      const receipt = await runtime.submit(input);
      messageId = receipt.messageId;
      delivery =
        receipt.status === "accepted"
          ? "accepted"
          : receipt.status === "uncertain"
            ? "uncertain"
            : "failed";
    } catch (error) {
      app.log.warn(
        { botId: input.botId, error: safeError(error) },
        "Could not confirm task delivery",
      );
    } finally {
      sending.delete(input.requestId);
    }
    const task = store.tasks.settleDelivery(id, revision, delivery, messageId);
    if (!visibleTo(store, task.botId, userId)) throw assistantNotFoundError();
    return task;
  }

  apiRoute(app, "GET /tasks", {}, async (req) => {
    const userId = signedIn(req).id;
    const query = z
      .object({
        botId: id.optional(),
        status: z.enum(["open", ...TASK_STATUSES]).optional(),
        offset: z.coerce.number().int().nonnegative().optional(),
      })
      .strict()
      .parse(req.query);
    const bots = await visibleBots(runtime, store, userId);
    const names = new Map(bots.map((bot) => [bot.id, bot.name]));
    const allowedIds = query.botId
      ? bots.some((bot) => bot.id === query.botId)
        ? [query.botId]
        : []
      : bots.map((bot) => bot.id);
    if (query.botId && !allowedIds.length) throw assistantNotFoundError();
    const offset = query.offset ?? 0;
    const page = store.tasks.listForBots(allowedIds, {
      ...(query.status !== undefined ? { status: query.status } : {}),
      offset,
      limit: 101,
    });
    const tasks = page
      .slice(0, 100)
      .map((task) => ({ ...task, botName: names.get(task.botId) ?? task.botId }));
    return { tasks, ...(page.length > tasks.length ? { nextOffset: offset + tasks.length } : {}) };
  });

  apiRoute(
    app,
    "POST /tasks",
    {
      body: z
        .object({
          requestId: z.uuid().optional(),
          botId: id,
          title: z.string().trim().min(1).max(TASK_LIMITS.titleMax),
          notes: z.string().trim().max(TASK_LIMITS.notesMax).optional(),
          status: z.enum(BOT_TASK_STATUSES).optional(),
          followUpAt: followUpAtSchema,
          notify: z.boolean().optional(),
        })
        .strict(),
    },
    async (req, body) => {
      const userId = signedIn(req).id;
      const bots = await visibleBots(runtime, store, userId);
      const bot = bots.find((item) => item.id === body.botId);
      if (!bot) throw assistantNotFoundError();
      const { task: created, createdNow } = store.transaction(() => {
        if (body.requestId) {
          const existingId = store.tasks.findRequestTaskId(userId, body.requestId);
          if (existingId) {
            const existing = store.tasks.get(existingId);
            if (!existing)
              throw httpError(409, "That task was already created and removed.", {
                code: "task_conflict",
              });
            return { task: existing, createdNow: false };
          }
        }
        const task = store.tasks.create({
          botId: bot.id,
          title: body.title,
          ...(body.notes !== undefined ? { notes: body.notes } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.followUpAt !== undefined ? { followUpAt: body.followUpAt } : {}),
          createdBy: `user:${userId}`,
        });
        if (body.requestId) store.tasks.recordRequest(userId, body.requestId, task.id);
        if (body.notify) {
          const lines = [
            `[Tracked task created: ${task.title} (id: ${task.id})]`,
            ...(task.notes.trim() ? [`Notes: ${task.notes.trim()}`] : []),
            ...(task.followUpAt ? [`Follow up at ${task.followUpAt}.`] : []),
            "Please work on this task and update it via `task_update` when you need input or are ready for review.",
          ];
          store.tasks.queueDelivery(task, userId, lines.join("\n"));
        }
        return { task, createdNow: true };
      });
      if (!createdNow) {
        if (!visibleTo(store, created.botId, userId)) throw assistantNotFoundError();
        const botName = bots.find((item) => item.id === created.botId)?.name ?? created.botId;
        return { task: { ...created, botName } };
      }
      const task = body.notify ? await deliver(created.id, created.revision, userId) : created;
      return { task: { ...task, botName: bot.name } };
    },
  );

  apiRoute(
    app,
    "PATCH /tasks/:id",
    {
      before: async (req) => {
        if (req.body && typeof req.body === "object" && !("revision" in req.body))
          throw httpError(409, "Update WildBots and refresh this task before making changes.", {
            code: "task_conflict",
          });
      },
      body: z
        .object({
          revision: z.number().int().positive(),
          retryDelivery: z.literal(true).optional(),
          reopen: z.literal(true).optional(),
          resume: z.literal(true).optional(),
          title: z.string().trim().min(1).max(TASK_LIMITS.titleMax).optional(),
          notes: z.string().trim().max(TASK_LIMITS.notesMax).optional(),
          status: z.enum(TASK_STATUSES).optional(),
          followUpAt: followUpAtSchema,
          summary: z.string().trim().max(TASK_LIMITS.summaryMax).nullable().optional(),
          feedback: z.string().trim().max(TASK_LIMITS.feedbackMax).optional(),
          notify: z.boolean().optional(),
        })
        .strict(),
    },
    async (req, body) => {
      const userId = signedIn(req).id;
      const taskId = z.object({ id }).parse(req.params).id;
      const existing = store.tasks.get(taskId);
      if (!existing || !visibleTo(store, existing.botId, userId))
        throw httpError(404, "Task not found.");
      const { notify, retryDelivery, resume, ...patch } = body;
      if ((retryDelivery || patch.reopen || resume) && Object.keys(body).length !== 2)
        throw httpError(400, "Retry, reopen or resume a task separately from editing it.");
      if (notify && (!body.feedback?.trim() || body.status !== "working"))
        throw httpError(
          400,
          "Provide feedback and set the task to working before notifying the assistant.",
        );
      const changed = retryDelivery
        ? existing
        : store.transaction(() => {
            const updated = store.tasks.update(
              taskId,
              resume ? { revision: body.revision, reopen: true } : stripUndefined(patch),
              {
                id: `user:${userId}`,
                allowComplete: true,
              },
            );
            if (resume) {
              store.tasks.queueDelivery(
                updated,
                userId,
                [
                  `[Tracked task reopened: ${updated.title} (id: ${updated.id})]`,
                  ...(updated.notes ? [`Notes: ${updated.notes}`] : []),
                  ...(updated.followUpAt ? [`Follow up at ${updated.followUpAt}.`] : []),
                  "Please resume this task and update it via `task_update` when you need input or are ready for review.",
                ].join("\n"),
              );
            } else if (notify && body.feedback?.trim()) {
              const lines = [
                `[Tracked task update: ${updated.title} (id: ${updated.id})]`,
                `Requested changes: ${body.feedback.trim()}`,
                ...(updated.followUpAt ? [`Follow up at ${updated.followUpAt}.`] : []),
                "Please address these changes and update the task via `task_update` when ready for review.",
              ];
              store.tasks.queueDelivery(updated, userId, lines.join("\n"));
            }
            return updated;
          });
      const updated =
        retryDelivery || notify || resume
          ? await deliver(taskId, retryDelivery ? body.revision : changed.revision, userId)
          : changed;
      const bots = await visibleBots(runtime, store, userId);
      const bot = bots.find((item) => item.id === updated.botId);
      if (!bot) throw assistantNotFoundError();
      const botName = bot.name;
      return { task: { ...updated, botName } };
    },
  );

  apiRoute(app, "DELETE /tasks/:id", {}, async (req) => {
    const userId = signedIn(req).id;
    const taskId = z.object({ id }).parse(req.params).id;
    const existing = store.tasks.get(taskId);
    if (!existing || !visibleTo(store, existing.botId, userId))
      throw httpError(404, "Task not found.");
    const { revision } = z
      .object({ revision: z.coerce.number().int().positive().optional() })
      .strict()
      .parse(req.query);
    if (revision === undefined)
      throw httpError(409, "Update WildBots and refresh this task before deleting it.", {
        code: "task_conflict",
      });
    store.tasks.delete(taskId, revision);
    return { ok: true as const };
  });
}
