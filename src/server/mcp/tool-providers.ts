import type { GoogleConnections } from "../google/connections.js";
import type { HouseholdConfig } from "../config.js";
import { createMemoryMcpTools } from "../memory-learning.js";
import type { MemorySkillsRepository } from "../store-memory.js";
import type { Store } from "../store.js";
import { createArtifactMcpTools, type ArtifactMcpToolsOptions } from "./artifact-tools.js";
import { createComputerMcpTools } from "./computer-tools.js";
import { createConfirmationMcpTools, type TurnOrigin } from "./confirmation-tools.js";
import { createGoogleMcpTools } from "./google-tools.js";
import { createListMcpTools } from "./list-tools.js";
import { createMacMcpTools, type MacLinkRelay } from "./mac-tools.js";
import { createReminderMcpTools } from "./reminder-tools.js";
import { createTaskMcpTools } from "./task-tools.js";
import { createTranscriptMcpTools } from "./transcript-tools.js";
import { createVaultMcpTools } from "./vault-tools.js";
import type { McpToolProvider } from "./wildbots-mcp.js";

/** The memory and skill tools, as the WildBots MCP server's provider for the calling session's bot. */
export function memoryToolProvider(
  memory: MemorySkillsRepository,
  ownerPersonalBots?: (ownerId: string) => string[],
  /** Whether the calling turn holds something not everyone who reads this memory may. */
  holdsPrivate?: (botId: string, sessionKey: string | undefined) => boolean,
): McpToolProvider {
  const tools = new Map(createMemoryMcpTools(memory).map((tool) => [tool.name, tool]));
  const definitions = [...tools.values()].map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
  const sharedReadDef = {
    name: "shared_memory_read",
    description:
      "Read active personal facts shared across your owner's other personal assistants (unavailable to shared household assistants).",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  };
  return {
    listTools: (ctx) =>
      ownerPersonalBots && ctx.shared === false && ctx.ownerId
        ? [...definitions, sharedReadDef]
        : definitions,
    callTool: (ctx, name, args) => {
      if (name.endsWith("_propose") && holdsPrivate?.(ctx.botId, ctx.sessionKey))
        return {
          content: [
            {
              type: "text",
              text: "Not recorded: this request came from another member's private assistant, and everyone who uses this assistant reads its memory.",
            },
          ],
          isError: true,
        };
      if (name === "shared_memory_read") {
        if (!ownerPersonalBots || ctx.shared !== false || !ctx.ownerId)
          return {
            content: [
              {
                type: "text",
                text: "Shared personal memory is only available to personal assistants.",
              },
            ],
            isError: true,
          };
        const { markdown: text } = memory.sharedOwnerMemory(
          ctx.ownerId,
          ctx.botId,
          ownerPersonalBots(ctx.ownerId),
          { charBudget: Number.POSITIVE_INFINITY },
        );
        return { content: [{ type: "text", text: text || "_No shared personal facts yet._" }] };
      }
      const tool = tools.get(name);
      if (!tool)
        return { content: [{ type: "text", text: "Unknown memory tool." }], isError: true };
      return tool.handler(args, { botId: ctx.botId });
    },
  };
}

export interface WildbotsToolProviderDeps {
  store: Store;
  config: HouseholdConfig;
  artifacts: ArtifactMcpToolsOptions;
  ownerPersonalBots?: (ownerId: string) => string[];
  holdsPrivate?: (botId: string, sessionKey: string | undefined) => boolean;
  redactForBot: (botId: string, text: string) => string;
  turnOrigin: TurnOrigin;
  taskSourceMessageId?: Parameters<typeof createTaskMcpTools>[1];
  requester: (botId: string, sessionKey: string) => string | undefined;
  macRelay: MacLinkRelay;
  google: Pick<GoogleConnections, "connected" | "callTool">;
  vault: Parameters<typeof createVaultMcpTools>[0];
  computer?: Parameters<typeof createComputerMcpTools>[0];
}

/**
 * Builds the canonical ordered list of WildBots MCP tool providers. Keep this order stable:
 * `tools/list` order is part of every provider's prompt cache.
 */
export function wildbotsToolProviders(deps: WildbotsToolProviderDeps): McpToolProvider[] {
  return [
    createArtifactMcpTools(deps.artifacts),
    memoryToolProvider(deps.store.memory, deps.ownerPersonalBots, deps.holdsPrivate),
    createTranscriptMcpTools({
      transcripts: deps.store.transcripts,
      redact: deps.redactForBot,
      presentations: deps.store.presentations,
      turnOrigin: deps.turnOrigin,
    }),
    createTaskMcpTools(deps.store.tasks, deps.taskSourceMessageId),
    createReminderMcpTools({
      store: deps.store,
      config: deps.config,
      requester: deps.requester,
    }),
    createListMcpTools({ store: deps.store, requester: deps.requester }),
    createConfirmationMcpTools(deps.store.confirmations, {
      turnOrigin: deps.turnOrigin,
      redactForBot: deps.redactForBot,
    }),
    createMacMcpTools({ store: deps.store, relay: deps.macRelay }),
    createGoogleMcpTools(deps.google),
    createVaultMcpTools(deps.vault),
    ...(deps.computer ? [createComputerMcpTools(deps.computer)] : []),
  ];
}
