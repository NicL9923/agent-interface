import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { MacBroker } from "../mac-link.js";
import type { Store } from "../store.js";
import { mcpInputSchema } from "./schema.js";

/** Identity supplied by the MCP session, never by tool arguments. */
export interface McpToolContext {
  botId: string;
  ownerId?: string;
  shared: boolean;
  /** WildBots conversation that issued the tool call, when one is available. */
  sessionKey?: string;
  /** False only for an attended WildBots chat. Omitted means unattended. */
  scheduled?: boolean;
  /** Whether the session may fill saved logins and change things. Omitted means it may not. */
  mayAct?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolResult {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpToolProvider {
  listTools(ctx: McpToolContext): readonly McpToolDefinition[];
  callTool(
    ctx: McpToolContext,
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<McpToolResult>;
}

export function toolResult(value: Record<string, unknown>, isError = false): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    ...(isError ? { isError } : {}),
  };
}

export function toolFailure(code: string, message: string): McpToolResult {
  return toolResult({ ok: false, error: { code, message } }, true);
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const screenshotSchema = z.object({
  pngBase64: z.string(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});

/** Send screenshots as MCP images and keep their bytes out of the text result. */
export function screenshotResult(value: unknown): McpToolResult {
  const parsed = screenshotSchema.safeParse(value);
  if (!parsed.success) return toolFailure("failed", "The computer did not return a valid PNG.");
  const { pngBase64, ...size } = parsed.data;
  const png = Buffer.from(pngBase64, "base64");
  if (
    !png.subarray(0, pngSignature.length).equals(pngSignature) ||
    png.toString("base64") !== pngBase64
  )
    return toolFailure("failed", "The computer did not return a valid PNG.");
  const result = toolResult({ ok: true, value: size });
  result.content.push({ type: "image", mimeType: "image/png", data: pngBase64 });
  return result;
}

export function toolDefinition(
  name: string,
  description: string,
  schema: z.ZodObject,
): McpToolDefinition {
  return { name, description, inputSchema: mcpInputSchema(schema, name) };
}

/** The app's live MacBroker implements the same relay contract. */
export type MacLinkRelay = Pick<MacBroker, "invoke">;

type MacAction = Parameters<MacLinkRelay["invoke"]>[0]["action"];
type MacStore = Pick<Store, "presentations"> & {
  macs: Pick<Store["macs"], "linked">;
  managedBots?: { getManagedBot(id: string): { name?: string } | undefined };
};
export const ACTION_LIMITS = {
  maxCommandLength: 16_384,
  minTimeoutSeconds: 1,
  maxTimeoutSeconds: 600,
  defaultTimeoutSeconds: 120,
  minReadLength: 1,
  maxReadLength: 1_048_576,
  defaultReadLength: 262_144,
  maxWriteBytes: 1_048_576,
  minListLimit: 1,
  maxListLimit: 500,
  defaultListLimit: 200,
  maxPathLength: 4096,
} as const;
const MAX_WRITE_BYTES = ACTION_LIMITS.maxWriteBytes;
const MAX_BASE64_INPUT_CHARS = 8 * 1024 * 1024;

const device = z.string().min(1).max(200).describe("A Mac's name from mac_list, or its ID.");
const path = z
  .string()
  .min(1)
  .max(ACTION_LIMITS.maxPathLength)
  .describe("Absolute, ~/..., or relative to the first granted folder.");
const macTools = new Map<
  string,
  { action: MacAction; definition: McpToolDefinition; schema: z.ZodObject }
>();
function macTool(action: MacAction, description: string, parameters: z.ZodRawShape = {}) {
  const name = `mac_${action}`;
  const schema = z.strictObject({ ...parameters, device: device.optional() });
  macTools.set(name, { action, definition: toolDefinition(name, description, schema), schema });
}

macTool(
  "list",
  "List the user's linked Macs, their online status, granted folders and available abilities.",
);
macTool(
  "run",
  "Run a zsh command confined to the Mac's granted folders and a private temporary folder.",
  {
    command: z
      .string()
      .min(1)
      .max(ACTION_LIMITS.maxCommandLength)
      .describe("The zsh command, at most 16384 characters."),
    cwd: z
      .string()
      .min(1)
      .max(ACTION_LIMITS.maxPathLength)
      .optional()
      .describe(
        "Absolute, ~/..., or relative to the first granted folder. Defaults to that folder.",
      ),
    timeoutSeconds: z
      .number()
      .int()
      .min(ACTION_LIMITS.minTimeoutSeconds)
      .max(ACTION_LIMITS.maxTimeoutSeconds)
      .optional()
      .describe("Defaults to 120 seconds."),
  },
);
macTool(
  "read_file",
  "Read a granted file as UTF-8 or base64. Returns the SHA-256 of the whole file.",
  {
    path,
    offset: z.number().int().min(0).optional().describe("Byte to start at. Defaults to 0."),
    length: z
      .number()
      .int()
      .min(ACTION_LIMITS.minReadLength)
      .max(ACTION_LIMITS.maxReadLength)
      .optional()
      .describe("Defaults to 262144 bytes."),
  },
);
macTool("write_file", "Create or atomically replace a file in a granted folder. Up to 1 MiB.", {
  path,
  content: z.string().describe("The whole file, at most 1 MiB."),
  encoding: z.enum(["utf8", "base64"]).optional().describe("Defaults to utf8."),
  expectedSha256: z
    .string()
    .optional()
    .describe("Replace only if this SHA-256 still matches the file."),
  createOnly: z.boolean().optional().describe("Fail if the file exists."),
});
macTool("list_dir", "List a directory in a granted folder.", {
  path: path.optional().describe("Defaults to the first granted folder."),
  offset: z.number().int().min(0).optional().describe("Entries to skip. Defaults to 0."),
  limit: z
    .number()
    .int()
    .min(ACTION_LIMITS.minListLimit)
    .max(ACTION_LIMITS.maxListLimit)
    .optional()
    .describe("Defaults to 200 entries."),
});
macTool(
  "screenshot",
  "Capture the Mac's main display, including all visible apps. Fails while the screen is locked.",
);

const definitions = [...macTools.values()].map(({ definition }) => definition);
const permissionDenied = () =>
  toolFailure(
    "assistant_not_personal",
    "Only the Mac owner's personal bot may use their linked Mac.",
  );
const macNotFound = () => toolFailure("mac_not_found", "Mac not found");

export function createMacMcpTools({
  store,
  relay,
}: {
  store: MacStore;
  relay: MacLinkRelay;
}): McpToolProvider {
  const personalOwner = (ctx: McpToolContext) => {
    if (ctx.shared !== false || !ctx.ownerId) return undefined;
    const current = store.presentations.presentation(ctx.botId);
    return current.shared === false && current.ownerId === ctx.ownerId ? ctx.ownerId : undefined;
  };

  return {
    listTools: (ctx) => (personalOwner(ctx) ? definitions : []),
    async callTool(ctx, name, args, signal) {
      const ownerId = personalOwner(ctx);
      if (!ownerId) return permissionDenied();
      const tool = macTools.get(name);
      if (!tool) return toolFailure("unknown_tool", "Unknown Mac tool.");
      const { action, schema } = tool;
      const parsed = schema.safeParse(args === undefined ? {} : args);
      if (!parsed.success) return toolFailure("invalid_arguments", parsed.error.issues[0].message);
      const { device: requested, ...actionArgs } = parsed.data as {
        device?: string;
        [key: string]: unknown;
      };
      if (action === "write_file") {
        const content = typeof actionArgs.content === "string" ? actionArgs.content : "";
        const encoding = actionArgs.encoding === "base64" ? "base64" : "utf8";
        if (encoding === "base64") {
          if (content.length > MAX_BASE64_INPUT_CHARS)
            return toolFailure("too_large", "File content exceeds the 1 MiB limit.");
          const compact = content.replace(/\s+/g, "");
          if (Buffer.byteLength(compact, "base64") > MAX_WRITE_BYTES)
            return toolFailure("too_large", "File content exceeds the 1 MiB limit.");
        } else if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
          return toolFailure("too_large", "File content exceeds the 1 MiB limit.");
        }
      }
      // Resolve a supplied name or ID within this owner's current links before calling the broker.
      // Leave `target` undefined when duplicate names match so the broker returns `choose_mac` with IDs.
      let target: string | undefined;
      let invokeDevice: string | undefined;
      if (requested !== undefined) {
        const linked = store.macs.linked(ownerId);
        const exact = linked.find((mac) => mac.id === requested);
        if (exact) {
          target = exact.id;
          invokeDevice = exact.id;
        } else {
          const wanted = requested.toLowerCase();
          const matches = linked.filter((mac) => mac.name.toLowerCase() === wanted);
          if (!matches.length) return macNotFound();
          if (matches.length === 1) {
            target = matches[0].id;
            invokeDevice = matches[0].id;
          } else {
            invokeDevice = requested;
          }
        }
      }
      if (signal?.aborted)
        return toolFailure("cancelled", "The Mac action was cancelled before dispatch.");
      const assistantName = store.managedBots?.getManagedBot(ctx.botId)?.name?.trim() || undefined;
      const outcome = await relay.invoke({
        invocationId: `inv-${randomUUID()}`,
        assistantId: ctx.botId,
        ...(assistantName ? { assistantName } : {}),
        scheduled: ctx.scheduled !== false,
        mayAct: ctx.mayAct === true,
        action,
        ...(invokeDevice === undefined ? {} : { device: invokeDevice }),
        args: actionArgs,
        ...(signal ? { signal } : {}),
      });
      if (!outcome.ok && target && ["choose_mac", "no_mac"].includes(outcome.error.code))
        return macNotFound();
      if (outcome.ok && action === "screenshot") return screenshotResult(outcome.value);
      return toolResult(outcome, !outcome.ok);
    },
  };
}
