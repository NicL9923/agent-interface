import { Conflict, InvalidInput } from "../../shared/errors.js";
import {
  CONFIRMATION_KINDS,
  CONFIRMATION_LIMITS,
  type ConfirmationField,
  type ConfirmationKind,
} from "../../shared/confirmations.js";
import type { MessageOrigin } from "../../shared/types.js";
import type { ConfirmationRepository } from "../store-confirmations.js";
import type {
  McpBotContext,
  McpToolDefinition,
  McpToolProvider,
  McpToolResult,
} from "./wildbots-mcp.js";

export type TurnOrigin = (
  botId: string,
  sessionKey: string | undefined,
) => MessageOrigin | undefined;

function textResult(value: unknown): McpToolResult {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    ...(typeof value === "object" && value !== null && !Array.isArray(value)
      ? { structuredContent: value as Record<string, unknown> }
      : {}),
  };
}

/**
 * A personal assistant may put words in front of the whole household only when its owner, present
 * in the chat, has read them and chosen to send. Returns the decision when it was not to.
 */
export async function confirmSharedHandoff(
  confirmations: ConfirmationRepository,
  ctx: McpBotContext,
  target: { name: string },
  message: string,
  origin: MessageOrigin | undefined,
  signal: AbortSignal,
): Promise<{ status: string; note?: string } | undefined> {
  if (ctx.scheduled !== false)
    throw new Conflict(
      `Messaging ${target.name}, a shared assistant, needs your member's OK and nobody is here to give it. Put the message in your reply instead.`,
    );
  const parts = Array.from(
    { length: Math.ceil(message.length / CONFIRMATION_LIMITS.fieldValueMax) },
    (_, index) =>
      message.slice(
        index * CONFIRMATION_LIMITS.fieldValueMax,
        (index + 1) * CONFIRMATION_LIMITS.fieldValueMax,
      ),
  );
  const created = confirmations.createPending({
    botId: ctx.botId,
    kind: "external_write",
    title: `Send this to ${target.name}? Everyone in the household can read its chat`,
    summary: "Nothing is sent unless you choose Send it.",
    target: target.name,
    fields: parts.map((value, index) => ({
      label: index ? `Message, part ${index + 1}` : "Message",
      value,
    })),
    approveLabel: "Send it",
    origin,
  });
  const settled = await confirmations.waitForDecision(created.id, signal);
  if (settled.status === "approved") return undefined;
  return {
    status: settled.status,
    ...(settled.decisionNote ? { note: settled.decisionNote } : {}),
  };
}

const definitions: readonly McpToolDefinition[] = [
  {
    name: "action_confirm",
    description:
      "Ask a household member to confirm an irreversible external action (sending email/messages, deleting external data, publishing, payments, or modifying external records) before executing it. Waits for their structured approval or decline.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: [...CONFIRMATION_KINDS],
          description: "The sort of action to be approved.",
        },
        title: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "The action in one line, at most 200 characters.",
        },
        summary: {
          type: "string",
          minLength: 1,
          maxLength: 4_000,
          description: "What will happen if approved, at most 4000 characters.",
        },
        target: {
          type: "string",
          maxLength: 500,
          description: "Who or what it acts on, such as a recipient. At most 500 characters.",
        },
        fields: {
          type: "array",
          maxItems: 20,
          description: "The exact details to approve, such as subject or amount. At most 20.",
          items: {
            type: "object",
            properties: {
              label: {
                type: "string",
                minLength: 1,
                maxLength: 120,
                description: "The detail's name, at most 120 characters.",
              },
              value: {
                type: "string",
                minLength: 1,
                maxLength: 4_000,
                description: "The exact value, at most 4000 characters.",
              },
            },
            required: ["label", "value"],
            additionalProperties: false,
          },
        },
      },
      required: ["kind", "title", "summary"],
      additionalProperties: false,
    },
  },
];

export function createConfirmationMcpTools(
  confirmations: ConfirmationRepository,
  options: {
    /** The hand-off the calling turn answers, so only its people read what it asks. */
    turnOrigin: TurnOrigin;
    timeoutMs?: number;
    redactForBot?: (botId: string, text: string) => string;
  },
): McpToolProvider {
  return {
    listTools: () => definitions,
    async callTool(
      ctx: McpBotContext,
      name: string,
      args: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<McpToolResult> {
      if (name !== "action_confirm")
        return { content: [{ type: "text", text: "Unknown confirmation tool." }], isError: true };
      if (ctx.scheduled !== false)
        throw new Conflict(
          "No person is present in this unattended run to confirm an external action.",
        );
      const kind = args.kind as ConfirmationKind;
      if (!CONFIRMATION_KINDS.includes(kind))
        throw new InvalidInput("Choose a supported external action kind.");
      if (typeof args.title !== "string" || !args.title.trim())
        throw new InvalidInput("Provide a confirmation title of 1 to 200 characters.");
      if (typeof args.summary !== "string" || !args.summary.trim())
        throw new InvalidInput("Provide a confirmation summary of 1 to 4000 characters.");
      const redact = (text: string) =>
        options.redactForBot ? options.redactForBot(ctx.botId, text) : text;
      const target = typeof args.target === "string" ? redact(args.target) : undefined;
      const fields: ConfirmationField[] = Array.isArray(args.fields)
        ? args.fields
            .filter(
              (item): item is ConfirmationField =>
                !!item &&
                typeof item === "object" &&
                typeof (item as ConfirmationField).label === "string" &&
                typeof (item as ConfirmationField).value === "string",
            )
            .map((item) => ({ label: redact(item.label), value: redact(item.value) }))
        : [];
      const created = confirmations.createPending({
        botId: ctx.botId,
        kind,
        title: redact(args.title),
        summary: redact(args.summary),
        target,
        fields,
        origin: options.turnOrigin(ctx.botId, ctx.sessionKey),
      });
      const settled = await confirmations.waitForDecision(created.id, signal, options.timeoutMs);
      return textResult({
        id: settled.id,
        status: settled.status,
        ...(settled.decidedBy ? { decidedBy: settled.decidedBy } : {}),
        ...(settled.decisionNote ? { note: settled.decisionNote } : {}),
      });
    },
  };
}
