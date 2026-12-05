import { join } from "node:path";
import type { HarnessOption, RealtimeSessionInput, Runtime } from "../shared/types.js";
import type { ManagedBotRecord } from "../shared/harness.js";
import { isGrokTalkVoice } from "../shared/voice.js";
import type { Config } from "./config.js";
import { createDirectVoiceService, createGrokVoiceService } from "./direct-voice.js";
import { makeManagedScope } from "./effect-support.js";
import type { FileSigner } from "./file-signer.js";
import type { HarnessDriver, HarnessDriverId, HarnessMcpServerSpec } from "./harness/driver.js";
import { createDefaultHarnessDrivers, type HarnessVoiceDelegate } from "./harness/index.js";
import { createNativeComputerService } from "./harness/native-computer.js";
import { createServerHarnessRuntime } from "./harness/wiring.js";
import { createProviderAccounts, type ProviderAccountsService } from "./provider-accounts.js";
import { createProviderUpdater } from "./provider-updates.js";
import { createComputerMcpTools } from "./mcp/computer-tools.js";
import { createConfirmationMcpTools } from "./mcp/confirmation-tools.js";
import { createMacMcpTools, type MacLinkRelay } from "./mcp/mac-tools.js";
import { createTaskMcpTools } from "./mcp/task-tools.js";
import { createTranscriptMcpTools } from "./mcp/transcript-tools.js";
import { createVaultMcpTools } from "./mcp/vault-tools.js";
import {
  assertBotSession,
  createWildbotsMcpServer,
  type McpToolProvider,
} from "./mcp/wildbots-mcp.js";
import { createMemoryMcpTools } from "./memory-learning.js";
import type { MemorySkillsRepository } from "./store-memory.js";
import type { Store } from "./store.js";

type WildbotsMcp = Awaited<ReturnType<typeof createWildbotsMcpServer>>;

/** The server's native runtime and what `createApp` and `index.ts` need beside it. */
export interface ServerRuntime {
  runtime: Runtime;
  /** For `/api/bootstrap`'s `harnesses`. */
  probeHarnesses: () => Promise<HarnessOption[]>;
  /** Hands the app's Mac link broker to the Mac tools, which the MCP server needed before the app existed. */
  attachMacs(relay: MacLinkRelay): void;
  /** Running queue rows nothing recovered at startup, for the start-up log. */
  sweptQueueItems: number;
  /** Model provider sign-ins and keys, for `/api/provider-accounts`. */
  providerAccounts: ProviderAccountsService;
  /** Closes the WildBots MCP server. The runtime closes with the app. */
  close(): Promise<void>;
}

/** The memory and skill tools, as the WildBots MCP server's provider for the calling session's bot. */
export function memoryToolProvider(
  memory: MemorySkillsRepository,
  ownerPersonalBots?: (ownerId: string) => string[],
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
        const text = memory.renderSharedOwnerMemoryMarkdown(
          ctx.ownerId,
          ctx.botId,
          ownerPersonalBots(ctx.ownerId),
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

/**
 * The WildBots MCP server for one bot. Exposes a stable logical fingerprint so warm harness
 * sessions are reused across turns; a bearer-token MCP session is minted only when a harness
 * session is actually opened, and revoked when that session is disposed.
 */
export function wildbotsServer(mcp: WildbotsMcp, bot: ManagedBotRecord): HarnessMcpServerSpec {
  const ownerId = bot.ownerId || undefined;
  return {
    name: "wildbots",
    transport: "http",
    fingerprint: JSON.stringify({
      name: "wildbots",
      transport: "http",
      botId: bot.id,
      ownerId,
      shared: bot.shared,
    }),
    // `scheduled` is the session's origin: interactive chats pass false, routines pass true.
    open: ({ sessionKey, scheduled }) => {
      const session = mcp.createSessionSpec({
        botId: bot.id,
        ownerId,
        shared: bot.shared,
        sessionKey,
        ...(scheduled === undefined ? {} : { scheduled }),
      });
      return {
        spec: session.spec,
        touch: session.touch,
        revoke: session.revoke,
      };
    },
  };
}

/**
 * Composes the native WildBots runtime: `HarnessRuntime` with the WildBots MCP server (memory, skills,
 * secrets, Mac tools) and direct OpenAI / xAI Grok voice services.
 */
export async function composeServerRuntime({
  config,
  store,
  files,
  drivers,
}: {
  config: Pick<Config, "nativeHarness" | "computerDesktop">;
  store: Store;
  files: FileSigner;
  drivers?: Partial<Record<HarnessDriverId, HarnessDriver>>;
}): Promise<ServerRuntime> {
  if (!config.nativeHarness)
    throw new Error("WILDBOTS_WORKSPACE_ROOT is required when running with an in-memory database.");
  const activeDrivers =
    drivers ?? createDefaultHarnessDrivers({ allowUserSwitch: config.nativeHarness.userIsolation });
  let macs: MacLinkRelay | undefined;
  const relay: MacLinkRelay = {
    invoke: async (request) => {
      if (!macs) throw new Error("Mac links are not ready yet.");
      return macs.invoke(request);
    },
  };
  const runtimeScope = makeManagedScope("sequential");
  let onHandoffChanged: ((botId: string) => void) | undefined;
  const computer = createNativeComputerService(config.computerDesktop, {
    botName: (botId) => store.managedBots.getManagedBot(botId)?.name || botId,
    onHandoffChanged: (botId) => onHandoffChanged?.(botId),
  });
  runtimeScope.addFinalizer(() => computer.close());
  let deliverMessage:
    | ((input: { sourceBotId: string; targetBotId: string; message: string }) => Promise<void>)
    | undefined;
  let requestSecret:
    | ((
        input: { botId: string; name: string; prompt: string },
        signal: AbortSignal,
      ) => Promise<import("./mcp/wildbots-mcp.js").SecretInputOutcome>)
    | undefined;
  let requestLogin:
    | ((
        input: { botId: string; origin: string; label: string; purpose: string },
        signal: AbortSignal,
      ) => Promise<import("./harness/native-vault.js").LoginInputOutcome>)
    | undefined;
  let requestCode:
    | ((
        input: { botId: string; site?: string; hint?: string },
        signal: AbortSignal,
      ) => Promise<import("./harness/native-vault.js").CodeInputOutcome>)
    | undefined;
  const ownerPersonalBots = (ownerId: string) =>
    store.managedBots
      .listManagedBots()
      .filter((row) => row.archivedAt == null && row.shared === false && row.ownerId === ownerId)
      .map((row) => row.id);
  const extraToolProviders: McpToolProvider[] = [
    memoryToolProvider(store.memory, ownerPersonalBots),
    createTranscriptMcpTools({
      transcripts: store.transcripts,
      redact: (botId, value) => store.secrets.redactForBot(botId, value),
    }),
    createTaskMcpTools(store.tasks),
    createConfirmationMcpTools(store.confirmations),
    createMacMcpTools({ store, relay }),
    createVaultMcpTools({
      secrets: store.secrets,
      assertSession: (ctx) => assertBotSession(store, ctx),
      browserBridge: computer.enabled ? computer.browserBridge : undefined,
      onRequestLogin: async ({ origin, label, purpose, context }, signal) => {
        if (!requestLogin) throw new Error("Interactive login requests are not ready yet.");
        return requestLogin({ botId: context.botId, origin, label, purpose }, signal);
      },
      onRequestCode: async ({ site, hint, context }, signal) => {
        if (!requestCode) throw new Error("Interactive code requests are not ready yet.");
        return requestCode({ botId: context.botId, site, hint }, signal);
      },
    }),
    ...(computer.enabled
      ? [
          createComputerMcpTools({
            backend: computer.backend,
            onHandoffRequest: (ctx, card, signal) =>
              computer.requestHandoff(
                {
                  botId: ctx.botId,
                  sessionId: ctx.sessionKey ?? ctx.botId,
                  reason: card.reason,
                  whatToDo: card.whatToDo,
                },
                signal,
              ),
          }),
        ]
      : []),
  ];
  const openAiImageKey = process.env.OPENAI_API_KEY?.trim() || undefined;
  const mcp = await createWildbotsMcpServer({
    store,
    secrets: store.secrets,
    onSecretRequest: async ({ name, prompt, context }, signal) => {
      if (!requestSecret) throw new Error("Secure input requests are not ready yet.");
      return requestSecret({ botId: context.botId, name, prompt }, signal);
    },
    onMessageBot: async ({ source, targetBotId, message }) => {
      if (!deliverMessage) throw new Error("Assistant messaging is not ready yet.");
      await deliverMessage({ sourceBotId: source.botId, targetBotId, message });
    },
    ...(openAiImageKey
      ? {
          imageGeneration: {
            apiKey: openAiImageKey,
            outputDir: join(config.nativeHarness.workspaceRoot, "artifacts"),
            files,
          },
        }
      : {}),
    extraToolProviders,
  });
  runtimeScope.addFinalizer(() => mcp.close());
  try {
    const directVoice = createDirectVoiceService();
    const grokVoice = createGrokVoiceService();
    const openAiDirect = directVoice.status().available;
    const grokAvailable = grokVoice.status().available;
    const mintRealtime = (input: RealtimeSessionInput) => {
      if (isGrokTalkVoice(input.voice)) return grokVoice.realtimeSession(input);
      return directVoice.realtimeSession(input);
    };
    const voice: HarnessVoiceDelegate = {
      liveVoice: async () =>
        openAiDirect || grokAvailable
          ? { supported: true }
          : { supported: false, reason: "Configure OPENAI_API_KEY or XAI_API_KEY for live voice." },
      ...(openAiDirect || grokAvailable ? { realtimeSession: mintRealtime } : {}),
      ...(openAiDirect
        ? {
            transcribeVoice: (botId, input) => directVoice.transcribeVoice(botId, input),
            synthesizeVoice: (botId, text, chosen) =>
              directVoice.synthesizeVoice(botId, text, chosen),
          }
        : {}),
    };
    const server = createServerHarnessRuntime({
      store,
      drivers: activeDrivers,
      workspaceRoot: config.nativeHarness.workspaceRoot,
      files,
      defaultMcpServers: (bot) => [wildbotsServer(mcp, bot)],
      startScheduler: true,
      fallback: config.nativeHarness.fallback,
      voice,
      computer,
      sharedOsUser: config.nativeHarness.sharedOsUser,
    });
    const providerAccounts = createProviderAccounts({
      store,
      drivers: activeDrivers,
      workspaceRoot: config.nativeHarness.workspaceRoot,
      updater: createProviderUpdater(),
      onChanged: (credential) =>
        void server.harnessRuntime.retireCredentialSessions(credential.id).catch(() => undefined),
    });
    deliverMessage = server.harnessRuntime.deliverBotMessage;
    requestSecret = server.harnessRuntime.requestSecret;
    requestLogin = server.harnessRuntime.requestLogin;
    requestCode = server.harnessRuntime.requestCode;
    onHandoffChanged = (botId) => server.harnessRuntime.notifyHandoffChanged(botId);
    return {
      runtime: server.runtime,
      probeHarnesses: server.probeHarnesses,
      attachMacs: (broker) => {
        macs = broker;
      },
      sweptQueueItems: server.sweptQueueItems,
      providerAccounts,
      close: async () => {
        await runtimeScope.close().catch(() => undefined);
      },
    };
  } catch (error) {
    await runtimeScope.close().catch(() => undefined);
    throw error;
  }
}
