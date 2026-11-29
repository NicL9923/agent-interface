import { z } from "zod";
import type { TranscriptRepository } from "../store-transcripts.js";
import type { McpToolDefinition, McpToolProvider } from "./wildbots-mcp.js";

const MAX_MESSAGE_CHARS = 2_000;

const searchArgs = z
  .object({
    query: z.string().trim().min(1).max(200).describe("Keywords to search in past conversation."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe("Maximum number of matching messages to return (default 8, max 20)."),
  })
  .strict();

const readArgs = z
  .object({
    aroundSeq: z
      .number()
      .int()
      .min(1)
      .describe("The message sequence number (`seq`) returned by `conversation_search`."),
    before: z
      .number()
      .int()
      .min(0)
      .max(15)
      .optional()
      .describe("Number of earlier messages to include (default 4, max 15)."),
    after: z
      .number()
      .int()
      .min(0)
      .max(15)
      .optional()
      .describe("Number of later messages to include (default 6, max 15)."),
  })
  .strict();

const jsonSchema = (schema: z.ZodType) => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
};

const definitions: McpToolDefinition[] = [
  {
    name: "conversation_search",
    description:
      "Search your own past conversation transcript by keyword (full-text search). Returns matching message snippets with their `seq` numbers so you can recall details from older sessions.",
    inputSchema: jsonSchema(searchArgs),
  },
  {
    name: "conversation_read",
    description:
      "Read a window of messages around a specific `seq` number returned by `conversation_search` to inspect the surrounding context from past conversations.",
    inputSchema: jsonSchema(readArgs),
  },
];

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * Recall-memory MCP tools backed by the canonical SQLite FTS5 transcript.
 * Strictly scoped to the calling session's own `ctx.botId` and redacted through the bot's secret filter.
 */
export function createTranscriptMcpTools({
  transcripts,
  redact,
}: {
  transcripts: Pick<TranscriptRepository, "search" | "listWindow">;
  redact: (botId: string, text: string) => string;
}): McpToolProvider {
  return {
    listTools: () => definitions,
    callTool: async (ctx, name, args) => {
      if (name === "conversation_search") {
        const parsed = searchArgs.safeParse(args);
        if (!parsed.success) {
          return {
            content: [
              {
                type: "text",
                text: parsed.error.issues[0]?.message ?? "Invalid search arguments.",
              },
            ],
            isError: true,
          };
        }
        // FTS highlighting can split a literal secret before redaction.
        const hits = transcripts.search([ctx.botId], parsed.data.query, {
          limit: parsed.data.limit ?? 8,
          highlight: false,
        });
        if (!hits.length) {
          return {
            content: [{ type: "text", text: "No matching messages found in past conversation." }],
          };
        }
        const safeHits = hits.map((hit) => ({
          seq: hit.seq,
          role: hit.role,
          ...(hit.createdAt ? { createdAt: hit.createdAt } : {}),
          snippet: redact(ctx.botId, hit.snippet),
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(safeHits, null, 2) }],
        };
      }

      if (name === "conversation_read") {
        const parsed = readArgs.safeParse(args);
        if (!parsed.success) {
          return {
            content: [
              { type: "text", text: parsed.error.issues[0]?.message ?? "Invalid read arguments." },
            ],
            isError: true,
          };
        }
        const messages = transcripts.listWindow(ctx.botId, parsed.data.aroundSeq, {
          before: parsed.data.before ?? 4,
          after: parsed.data.after ?? 6,
        });
        if (!messages.length) {
          return {
            content: [{ type: "text", text: "No messages found around that sequence number." }],
          };
        }
        const formatted = messages
          .filter((msg) => !msg.interim)
          .map((msg) => ({
            seq: msg.seq,
            role: msg.role,
            ...(msg.sender?.name ? { sender: msg.sender.name } : {}),
            ...(msg.toolName ? { toolName: msg.toolName } : {}),
            ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
            text: clip(redact(ctx.botId, msg.text), MAX_MESSAGE_CHARS),
          }));
        return {
          content: [{ type: "text", text: JSON.stringify(formatted, null, 2) }],
        };
      }

      return {
        content: [{ type: "text", text: "Unknown conversation recall tool." }],
        isError: true,
      };
    },
  };
}
