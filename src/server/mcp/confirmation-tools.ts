import { z } from "zod";
import { Conflict, InvalidInput } from "../../shared/errors.js";
import { CONFIRMATION_KINDS, CONFIRMATION_LIMITS } from "../../shared/confirmations.js";
import type { MessageOrigin } from "../../shared/types.js";
import type { ConfirmationRepository } from "../store-confirmations.js";
import { mcpInputSchema } from "./schema.js";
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

const nonEmptyString = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0, "Must not be blank.");

const actionConfirmSchema = z.strictObject({
  kind: z.enum(CONFIRMATION_KINDS).describe("The sort of action to be approved."),
  title: nonEmptyString(CONFIRMATION_LIMITS.titleMax).describe(
    `The action in one line, at most ${CONFIRMATION_LIMITS.titleMax} characters.`,
  ),
  summary: nonEmptyString(CONFIRMATION_LIMITS.summaryMax).describe(
    `What will happen if approved, at most ${CONFIRMATION_LIMITS.summaryMax} characters.`,
  ),
  target: z
    .string()
    .max(CONFIRMATION_LIMITS.targetMax)
    .optional()
    .describe(
      `Who or what it acts on, such as a recipient. At most ${CONFIRMATION_LIMITS.targetMax} characters.`,
    ),
  fields: z
    .array(
      z.strictObject({
        label: nonEmptyString(CONFIRMATION_LIMITS.fieldLabelMax).describe(
          `The detail's name, at most ${CONFIRMATION_LIMITS.fieldLabelMax} characters.`,
        ),
        value: nonEmptyString(CONFIRMATION_LIMITS.fieldValueMax).describe(
          `The exact value, at most ${CONFIRMATION_LIMITS.fieldValueMax} characters.`,
        ),
      }),
    )
    .max(CONFIRMATION_LIMITS.fieldsMax)
    .optional()
    .describe(
      `The exact details to approve, such as subject or amount. At most ${CONFIRMATION_LIMITS.fieldsMax}.`,
    ),
});

function confirmationInputError(error: z.ZodError): InvalidInput {
  const issue = error.issues[0];
  if (!issue) return new InvalidInput("Invalid action_confirm arguments.");
  const first = issue.path[0];
  if (first === "kind")
    return new InvalidInput("Invalid kind: choose a supported external action kind.");
  if (first === "title")
    return new InvalidInput(
      `Invalid confirmation title: provide text of 1 to ${CONFIRMATION_LIMITS.titleMax} characters.`,
    );
  if (first === "summary")
    return new InvalidInput(
      `Invalid confirmation summary: provide text of 1 to ${CONFIRMATION_LIMITS.summaryMax} characters.`,
    );
  const path = issue.path.length
    ? issue.path
        .map((segment, index) =>
          typeof segment === "number"
            ? `[${segment}]`
            : index === 0
              ? String(segment)
              : `.${String(segment)}`,
        )
        .join("")
    : "arguments";
  return new InvalidInput(`Invalid ${path}: ${issue.message}`);
}

const definitions: readonly McpToolDefinition[] = [
  {
    name: "action_confirm",
    description:
      "Ask a household member to confirm an irreversible external action (sending email/messages, deleting external data, publishing, payments, or modifying external records) before executing it. Waits for their structured approval or decline.",
    inputSchema: mcpInputSchema(actionConfirmSchema, "action_confirm"),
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
      const parsed = actionConfirmSchema.safeParse(args);
      if (!parsed.success) throw confirmationInputError(parsed.error);
      const redact = (text: string) =>
        options.redactForBot ? options.redactForBot(ctx.botId, text) : text;
      const redactedInput = {
        kind: parsed.data.kind,
        title: redact(parsed.data.title),
        summary: redact(parsed.data.summary),
        ...(parsed.data.target !== undefined ? { target: redact(parsed.data.target) } : {}),
        ...(parsed.data.fields !== undefined
          ? {
              fields: parsed.data.fields.map((item) => ({
                label: redact(item.label),
                value: redact(item.value),
              })),
            }
          : {}),
      };
      const validated = actionConfirmSchema.safeParse(redactedInput);
      if (!validated.success) throw confirmationInputError(validated.error);
      const created = confirmations.createPending({
        botId: ctx.botId,
        kind: validated.data.kind,
        title: validated.data.title,
        summary: validated.data.summary,
        target: validated.data.target,
        fields: validated.data.fields ?? [],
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
