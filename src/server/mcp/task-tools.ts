import { InvalidInput } from "../../shared/errors.js";
import {
  BOT_TASK_STATUSES,
  TASK_STATUSES,
  type BotTaskStatus,
  type TaskStatus,
} from "../../shared/tasks.js";
import type { TaskRepository } from "../store-tasks.js";
import {
  jsonResult,
  type McpBotContext,
  type McpToolDefinition,
  type McpToolProvider,
  type McpToolResult,
} from "./tool-types.js";

function optionalText(args: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max)
    throw new InvalidInput(`Provide ${key} as text of at most ${max} characters.`);
  return value;
}

const followUpAt = {
  type: ["string", "null"],
  format: "date-time",
  description:
    "Agreed time to revisit this task in ISO 8601 with seconds and Z or a UTC offset. Omit to leave unchanged or pass null to clear. This alerts nobody; use reminder_create for an alert at an exact time.",
};

function followUpInput(args: Record<string, unknown>) {
  if (
    args.followUpAt === null ||
    args.followUpAt === undefined ||
    typeof args.followUpAt === "string"
  )
    return args.followUpAt;
  throw new InvalidInput("Provide followUpAt as a zoned ISO timestamp or null.");
}

const title = {
  type: "string",
  minLength: 1,
  maxLength: 200,
  description: "What is to be done, in a few words. At most 200 characters.",
};
const notes = {
  type: "string",
  maxLength: 10_000,
  description: "Who owes what and the evidence. At most 10000 characters.",
};

const definitions: readonly McpToolDefinition[] = [
  {
    name: "task_list",
    description:
      "List this assistant's tracked tasks and the current UTC time (now). Defaults to open tasks, due follow-ups first.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["open", ...TASK_STATUSES],
          description: "Which tasks to list. Defaults to open.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "task_create",
    description:
      "Track a commitment or multi-step work in Today. Check task_list first and update a matching task instead of creating a duplicate.",
    inputSchema: {
      type: "object",
      properties: {
        title,
        notes,
        status: {
          type: "string",
          enum: [...BOT_TASK_STATUSES],
          description: "Where it stands. Defaults to working.",
        },
        followUpAt,
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "task_update",
    description:
      "Update a task's progress or propose completion by setting status to 'ready_for_review' with a summary. Use the current revision from task_list. Only a household member can mark a task 'done' or reopen it.",
    inputSchema: {
      type: "object",
      properties: {
        revision: {
          type: "integer",
          minimum: 1,
          description: "The task's revision as task_list last showed it.",
        },
        taskId: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "The task's ID from task_list.",
        },
        title,
        notes,
        status: {
          type: "string",
          enum: [...TASK_STATUSES],
          description: "New status. Only a household member can set done.",
        },
        followUpAt,
        summary: {
          type: "string",
          maxLength: 4_000,
          description: "The result to sign off, for ready_for_review. At most 4000 characters.",
        },
      },
      required: ["taskId", "revision"],
      additionalProperties: false,
    },
  },
];

export function createTaskMcpTools(
  tasks: TaskRepository,
  sourceMessageId?: (botId: string, sessionKey: string) => string | undefined,
): McpToolProvider {
  return {
    listTools: () => definitions,
    callTool(ctx: McpBotContext, name: string, args: Record<string, unknown>): McpToolResult {
      if (name === "task_list") {
        const raw = args.status === undefined ? "open" : args.status;
        if (
          raw !== "open" &&
          (typeof raw !== "string" || !TASK_STATUSES.includes(raw as TaskStatus))
        )
          throw new InvalidInput("Choose a valid task status filter.");
        const now = Date.now();
        return jsonResult({
          now: new Date(now).toISOString(),
          tasks: tasks.listForBots([ctx.botId], {
            now,
            status: raw as TaskStatus | "open",
            forAssistant: true,
          }),
        });
      }
      if (name === "task_create") {
        const title = optionalText(args, "title", 200);
        if (!title?.trim()) throw new InvalidInput("Provide a task title.");
        const notes = optionalText(args, "notes", 10_000);
        const status = args.status === undefined ? "working" : (args.status as BotTaskStatus);
        if (!BOT_TASK_STATUSES.includes(status))
          throw new InvalidInput(
            "New tasks must start as working, needs_input, or ready_for_review.",
          );
        const followUpAt = followUpInput(args);
        const sourceId = ctx.sessionKey ? sourceMessageId?.(ctx.botId, ctx.sessionKey) : undefined;
        const task = tasks.create({
          botId: ctx.botId,
          title,
          ...(notes !== undefined ? { notes } : {}),
          status,
          ...(followUpAt !== undefined ? { followUpAt } : {}),
          ...(sourceId !== undefined ? { sourceMessageId: sourceId } : {}),
          createdBy: `bot:${ctx.botId}`,
        });
        return jsonResult({ task });
      }
      if (name === "task_update") {
        const taskId = optionalText(args, "taskId", 128);
        if (!taskId?.trim()) throw new InvalidInput("Provide a taskId.");
        const status = args.status === undefined ? undefined : (args.status as TaskStatus);
        if (status !== undefined && !TASK_STATUSES.includes(status))
          throw new InvalidInput("Choose a valid task status.");
        if (
          typeof args.revision !== "number" ||
          !Number.isSafeInteger(args.revision) ||
          args.revision < 1
        )
          throw new InvalidInput("Provide the current revision from task_list.");
        const title = optionalText(args, "title", 200);
        const notes = optionalText(args, "notes", 10_000);
        const followUpAt = followUpInput(args);
        const summary = optionalText(args, "summary", 4_000);
        const task = tasks.update(
          taskId,
          {
            revision: args.revision,
            ...(title !== undefined ? { title } : {}),
            ...(notes !== undefined ? { notes } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(followUpAt !== undefined ? { followUpAt } : {}),
            ...(summary !== undefined ? { summary } : {}),
          },
          { id: `bot:${ctx.botId}`, allowComplete: false, expectedBotId: ctx.botId },
        );
        return jsonResult({ task });
      }
      return { content: [{ type: "text", text: "Unknown task tool." }], isError: true };
    },
  };
}
