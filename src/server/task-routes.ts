import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { BOT_TASK_STATUSES, TASK_LIMITS, TASK_STATUSES } from "../shared/tasks.js";
import type { Runtime } from "../shared/types.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { assistantNotFoundError, visibleBots, visibleTo } from "./bot-access.js";
import { httpError } from "./http-error.js";
import { id } from "./schemas.js";
import type { Store } from "./store.js";

export function installTaskRoutes(
  app: FastifyInstance,
  { runtime, store }: { runtime: Runtime; store: Store },
) {
  const notifyBot = async (botId: string, userId: string, text: string) => {
    try {
      await runtime.submit({
        requestId: `task-${randomUUID()}`,
        botId,
        text,
        attachments: [],
        senderId: userId,
      });
    } catch (error) {
      app.log.warn({ botId, error }, "Could not wake assistant for task update");
    }
  };

  apiRoute(app, "GET /tasks", {}, async (req) => {
    const userId = signedIn(req).id;
    const query = z
      .object({
        botId: id.optional(),
        status: z.enum(["open", ...TASK_STATUSES]).optional(),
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
    const tasks = store.tasks
      .listForBots(allowedIds, { status: query.status })
      .map((task) => ({ ...task, botName: names.get(task.botId) ?? task.botId }));
    return { tasks };
  });

  apiRoute(
    app,
    "POST /tasks",
    {
      body: z
        .object({
          botId: id,
          title: z.string().trim().min(1).max(TASK_LIMITS.titleMax),
          notes: z.string().trim().max(TASK_LIMITS.notesMax).optional(),
          status: z.enum(BOT_TASK_STATUSES).optional(),
          notify: z.boolean().optional(),
        })
        .strict(),
    },
    async (req, body) => {
      const userId = signedIn(req).id;
      const bots = await visibleBots(runtime, store, userId);
      const bot = bots.find((item) => item.id === body.botId);
      if (!bot) throw assistantNotFoundError();
      const task = store.tasks.create({
        botId: bot.id,
        title: body.title,
        notes: body.notes,
        status: body.status,
        createdBy: `user:${userId}`,
      });
      if (body.notify) {
        const lines = [
          `[Tracked task created: ${task.title} (id: ${task.id})]`,
          ...(task.notes.trim() ? [`Notes: ${task.notes.trim()}`] : []),
          "Please work on this task and update it via `task_update` when you need input or are ready for review.",
        ];
        void notifyBot(bot.id, userId, lines.join("\n"));
      }
      return { task: { ...task, botName: bot.name } };
    },
  );

  apiRoute(
    app,
    "PATCH /tasks/:id",
    {
      body: z
        .object({
          title: z.string().trim().min(1).max(TASK_LIMITS.titleMax).optional(),
          notes: z.string().trim().max(TASK_LIMITS.notesMax).optional(),
          status: z.enum(TASK_STATUSES).optional(),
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
      const { notify, ...patch } = body;
      const updated = store.tasks.update(taskId, patch, {
        id: `user:${userId}`,
        allowComplete: true,
      });
      if (notify && body.feedback?.trim()) {
        const lines = [
          `[Tracked task update: ${updated.title} (id: ${updated.id})]`,
          `Requested changes: ${body.feedback.trim()}`,
          "Please address these changes and update the task via `task_update` when ready for review.",
        ];
        void notifyBot(updated.botId, userId, lines.join("\n"));
      }
      const bots = await visibleBots(runtime, store, userId);
      const botName = bots.find((item) => item.id === updated.botId)?.name ?? updated.botId;
      return { task: { ...updated, botName } };
    },
  );

  apiRoute(app, "DELETE /tasks/:id", {}, async (req) => {
    const userId = signedIn(req).id;
    const taskId = z.object({ id }).parse(req.params).id;
    const existing = store.tasks.get(taskId);
    if (!existing || !visibleTo(store, existing.botId, userId))
      throw httpError(404, "Task not found.");
    store.tasks.delete(taskId);
    return { ok: true as const };
  });
}
