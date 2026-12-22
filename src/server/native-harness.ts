import { join } from "node:path";
import type { HarnessOption, RealtimeSessionInput, Runtime } from "../shared/types.js";
import type { ManagedBotRecord } from "../shared/harness.js";
import { DEFAULT_GROK_TALK_VOICE, DEFAULT_TALK_VOICE, isGrokTalkVoice } from "../shared/voice.js";
import type { Config } from "./config.js";
import { createDirectVoiceService, createGrokVoiceService } from "./direct-voice.js";
import { makeManagedScope } from "./effect-support.js";
import type { FileSigner } from "./file-signer.js";
import type { HarnessDriver, HarnessDriverId, HarnessMcpServerSpec } from "./harness/driver.js";
import {
  createDefaultHarnessDrivers,
  createHarnessRuntime,
  listOwnerPersonalBots,
  type HarnessVoiceDelegate,
} from "./harness/index.js";
import { createNativeComputerService } from "./harness/native-computer.js";
import { createStageLogger } from "./harness/runtime-log.js";
import { quietLog, type Log } from "./logging.js";
import { createProviderAccounts, type ProviderAccountsService } from "./provider-accounts.js";
import { createProviderUpdater } from "./provider-updates.js";
import { createArtifactMcpTools } from "./mcp/artifact-tools.js";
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
  /** Wires the app's structured Pino logger into the runtime after Fastify initializes. */
  attachLog(log: Log): void;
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
  log,
}: {
  config: Pick<Config, "nativeHarness" | "computerDesktop">;
  store: Store;
  files: FileSigner;
  drivers?: Partial<Record<HarnessDriverId, HarnessDriver>>;
  log?: Log;
}): Promise<ServerRuntime> {
  if (!config.nativeHarness)
    throw new Error("WILDBOTS_WORKSPACE_ROOT is required when running with an in-memory database.");
  let activeLog: Log = log ?? quietLog;
  const delegatingLog: Log = {
    info: (...args: Parameters<Log["info"]>) => activeLog.info(...args),
    warn: (...args: Parameters<Log["warn"]>) => activeLog.warn(...args),
    error: (...args: Parameters<Log["error"]>) => activeLog.error(...args),
  };
  const logStage = createStageLogger(delegatingLog);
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
  const directVoice = createDirectVoiceService();
  const grokVoice = createGrokVoiceService();
  const openAiDirect = directVoice.status().available;
  const grokAvailable = grokVoice.status().available;
  const openAiImageKey = process.env.OPENAI_API_KEY?.trim() || undefined;
  const mintRealtime = (input: RealtimeSessionInput) => {
    if (isGrokTalkVoice(input.voice)) return grokVoice.realtimeSession(input);
    if (grokAvailable && !openAiDirect && input.voice === DEFAULT_TALK_VOICE)
      return grokVoice.realtimeSession({ ...input, voice: DEFAULT_GROK_TALK_VOICE });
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
  const harnessRuntime = createHarnessRuntime({
    store,
    drivers: activeDrivers,
    workspaceRoot: config.nativeHarness.workspaceRoot,
    files,
    startScheduler: true,
    autoStart: false,
    fallback: config.nativeHarness.fallback,
    voice,
    computer: (onHandoffChanged) =>
      createNativeComputerService(config.computerDesktop, {
        botName: (botId) => store.managedBots.getManagedBot(botId)?.name || botId,
        onHandoffChanged,
      }),
    sharedOsUser: config.nativeHarness.sharedOsUser,
    imageGenerationAvailable: Boolean(openAiImageKey),
    log: delegatingLog,
  });
  const computer = harnessRuntime.computer!;
  runtimeScope.addFinalizer(() => computer.close());
  try {
    const artifactsDir = join(config.nativeHarness.workspaceRoot, "artifacts");
    const onArtifactCreated: NonNullable<
      Parameters<typeof createWildbotsMcpServer>[0]["onArtifactCreated"]
    > = ({ context, file }) => {
      harnessRuntime.recordArtifact({
        botId: context.botId,
        sessionKey: context.sessionKey,
        scheduled: context.scheduled,
        file,
      });
    };
    const extraToolProviders: McpToolProvider[] = [
      createArtifactMcpTools({
        outputDir: artifactsDir,
        files,
        resolveWorkspaceDir: (botId) => harnessRuntime.workspaceDirFor(botId),
        redactForBot: (botId, text) => store.secrets.redactForBot(botId, text),
        trackPreparation: (botId, work) => harnessRuntime.trackBotWork(botId, work),
        onArtifactCreated,
      }),
      memoryToolProvider(store.memory, (ownerId) => listOwnerPersonalBots(store, ownerId)),
      createTranscriptMcpTools({
        transcripts: store.transcripts,
        redact: (botId, value) => store.secrets.redactForBot(botId, value),
      }),
      createTaskMcpTools(store.tasks, harnessRuntime.taskSourceMessageId),
      createConfirmationMcpTools(store.confirmations, {
        redactForBot: (botId, text) => store.secrets.redactForBot(botId, text),
      }),
      createMacMcpTools({ store, relay }),
      createVaultMcpTools({
        secrets: store.secrets,
        assertSession: (ctx) => assertBotSession(store, ctx),
        browserBridge: computer.enabled ? computer.browserBridge : undefined,
        onRequestLogin: ({ origin, label, purpose, context }, signal) =>
          harnessRuntime.requestLogin({ botId: context.botId, origin, label, purpose }, signal),
        onRequestCode: ({ site, hint, context }, signal) =>
          harnessRuntime.requestCode({ botId: context.botId, site, hint }, signal),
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
    const mcp = await createWildbotsMcpServer({
      store,
      secrets: store.secrets,
      onToolDispatch: ({ botId, sessionKey }) => {
        if (sessionKey) harnessRuntime.recordToolDispatch(botId, sessionKey);
      },
      onSecretRequest: ({ name, prompt, context }, signal) =>
        harnessRuntime.requestSecret({ botId: context.botId, name, prompt }, signal),
      onMessageBot: ({ source, targetBotId, message }) =>
        harnessRuntime.deliverBotMessage({
          sourceBotId: source.botId,
          sourceSessionKey: source.sessionKey,
          targetBotId,
          message,
        }),
      onArtifactCreated,
      ...(openAiImageKey
        ? {
            imageGeneration: {
              apiKey: openAiImageKey,
              outputDir: artifactsDir,
              files,
            },
          }
        : {}),
      extraToolProviders,
    });
    runtimeScope.addFinalizer(() => mcp.close());
    harnessRuntime.setDefaultMcpServers((bot) => [wildbotsServer(mcp, bot)]);
    const sweptQueueItems = harnessRuntime.start();
    const providerAccounts = createProviderAccounts({
      store,
      drivers: activeDrivers,
      workspaceRoot: config.nativeHarness.workspaceRoot,
      updater: createProviderUpdater(),
      onChanged: (credential) =>
        void harnessRuntime.retireCredentialSessions(credential.id).catch((error: unknown) => {
          logStage(
            "warn",
            { stage: "provider.retire_sessions", error },
            "Failed to retire sessions after provider credential update",
          );
        }),
    });
    return {
      runtime: harnessRuntime,
      probeHarnesses: () => harnessRuntime.harnessOptions(),
      attachMacs: (broker) => {
        macs = broker;
      },
      attachLog: (nextLog) => {
        activeLog = nextLog;
      },
      sweptQueueItems,
      providerAccounts,
      close: async () => {
        await runtimeScope.close().catch((error: unknown) => {
          logStage(
            "error",
            { stage: "shutdown.close", error },
            "Failed to close native runtime services",
          );
        });
      },
    };
  } catch (error) {
    await harnessRuntime.close().catch((closeError: unknown) => {
      logStage(
        "error",
        { stage: "startup.rollback_runtime", error: closeError },
        "Failed to close harness runtime during startup rollback",
      );
    });
    await runtimeScope.close().catch((closeError: unknown) => {
      logStage(
        "error",
        { stage: "startup.rollback_services", error: closeError },
        "Failed to close native services during startup rollback",
      );
    });
    throw error;
  }
}
