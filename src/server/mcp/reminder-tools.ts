import { Conflict, InvalidInput, NotFound } from "../../shared/errors.js";
import { REMINDER_LIMITS, type ReminderPerson } from "../../shared/reminders.js";
import { householdMembers, localTime, memberTimezone, wireReminder } from "../reminders.js";
import type { HouseholdConfig } from "../config.js";
import type { ReminderRecord } from "../store-reminders.js";
import type { Store } from "../store.js";
import type {
  McpBotContext,
  McpToolDefinition,
  McpToolProvider,
  McpToolResult,
} from "./wildbots-mcp.js";

const definitions: readonly McpToolDefinition[] = [
  {
    name: "reminder_create",
    description: `Alert a household member on their devices at an exact time, such as "remind me at 5 to move the sprinkler". No assistant runs when it fires: the text is the whole alert. Use a task follow-up for work you will revisit, and a routine for anything that repeats. Set "for" to another member only when a person in this turn asks you to.`,
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          minLength: 1,
          maxLength: REMINDER_LIMITS.textMax,
          description: `What to remind the person about, at most ${REMINDER_LIMITS.textMax} characters.`,
        },
        at: {
          type: "string",
          format: "date-time",
          description: `Exact time in ISO 8601 with seconds and the member's UTC offset, such as 2026-05-01T17:00:00-05:00. In the future, at most ${REMINDER_LIMITS.daysAhead} days ahead.`,
        },
        for: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: `Household member to remind, by name. Omit or "me" for the person asking.`,
        },
      },
      required: ["text", "at"],
      additionalProperties: false,
    },
  },
  {
    name: "reminder_list",
    description:
      "List open reminders with their IDs, times and recipients, and the current time (now). Check it before creating a duplicate.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "reminder_cancel",
    description:
      "Cancel a reminder by ID from reminder_list, when the person in this turn asks. To change a time or the text, cancel and create it again.",
    inputSchema: {
      type: "object",
      properties: {
        reminderId: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Reminder ID from reminder_list.",
        },
      },
      required: ["reminderId"],
      additionalProperties: false,
    },
  },
];

function textResult(value: Record<string, unknown>): McpToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

/** The member a name refers to: their ID, full name, or a first name only one member has. */
function memberNamed(name: string, members: ReminderPerson[]) {
  const wanted = name.trim().toLowerCase();
  for (const matches of [
    (member: ReminderPerson) => member.id === name || member.name.toLowerCase() === wanted,
    (member: ReminderPerson) => member.name.toLowerCase().split(/\s+/)[0] === wanted,
  ]) {
    const found = members.filter(matches);
    if (found.length === 1) return found[0]!;
  }
  throw new InvalidInput(
    `"${name}" does not name one household member. Members: ${members.map((member) => member.name).join(", ")}.`,
  );
}

export function createReminderMcpTools({
  store,
  config,
  requester,
}: {
  store: Store;
  config: HouseholdConfig;
  /** The one person whose messages the calling turn is answering, when a person is there. */
  requester: (botId: string, sessionKey: string) => string | undefined;
}): McpToolProvider {
  const person = (ctx: McpBotContext) =>
    ctx.scheduled !== true && ctx.sessionKey ? requester(ctx.botId, ctx.sessionKey) : undefined;

  /** A personal assistant works for its owner. A shared one only for whoever is asking now. */
  function member(ctx: McpBotContext): string {
    const asking = person(ctx);
    if (!ctx.shared && ctx.ownerId && (asking === undefined || asking === ctx.ownerId))
      return ctx.ownerId;
    if (asking) return asking;
    throw new Conflict(
      "A shared assistant can only handle reminders while a person is asking in a one-to-one chat. They can also add one in Today.",
    );
  }

  const shown = (record: ReminderRecord) => {
    const wire = wireReminder(store, record);
    return {
      id: wire.id,
      text: wire.text,
      at: wire.at,
      localTime: localTime(record.dueAt, memberTimezone(store, record.recipientId)),
      for: wire.recipient.name,
      setBy: wire.creator.name,
      state: wire.state,
    };
  };
  const now = () => new Date().toISOString();

  return {
    listTools: () => definitions,
    callTool(ctx: McpBotContext, name: string, args: Record<string, unknown>): McpToolResult {
      if (name === "reminder_list") {
        const userId = member(ctx);
        const open = store.reminders
          .open(userId)
          // A shared chat is read by others, so it lists only what was set in it.
          .filter((record) => !ctx.shared || record.botId === ctx.botId);
        return textResult({ now: now(), reminders: open.map(shown) });
      }
      if (name === "reminder_create") {
        if (typeof args.text !== "string" || typeof args.at !== "string")
          throw new InvalidInput("Provide the reminder text and its time.");
        if (args.for !== undefined && typeof args.for !== "string")
          throw new InvalidInput("Name the household member to remind.");
        const creatorId = member(ctx);
        const members = householdMembers(store, config);
        const recipientId =
          args.for === undefined || ["me", "myself"].includes(args.for.trim().toLowerCase())
            ? creatorId
            : memberNamed(args.for, members).id;
        if (recipientId !== creatorId && !person(ctx))
          throw new Conflict(
            "Reminding someone else needs a person to ask for it in this turn. This unattended run can only remind the person it works for.",
          );
        if (!members.some((item) => item.id === recipientId))
          throw new NotFound("Household member not found.");
        const record = store.reminders.create({
          recipientId,
          creatorId,
          botId: ctx.botId,
          text: store.secrets.redactForBot(ctx.botId, args.text),
          at: args.at,
        });
        return textResult({ now: now(), reminder: shown(record) });
      }
      if (name === "reminder_cancel") {
        const asking = person(ctx);
        if (!asking) throw new Conflict("Cancel a reminder only when a person asks for it.");
        if (typeof args.reminderId !== "string" || !args.reminderId)
          throw new InvalidInput("Provide the reminderId from reminder_list.");
        const found = store.reminders.forMember(asking, args.reminderId);
        if (ctx.shared && found.botId !== ctx.botId) throw new NotFound("Reminder not found.");
        return textResult({ reminder: shown(store.reminders.cancel(asking, found.id)) });
      }
      throw new NotFound("Unknown tool.");
    },
  };
}
