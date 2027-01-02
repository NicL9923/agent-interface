import { Conflict, InvalidInput } from "../../shared/errors.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type {
  FileRef,
  HarnessOption,
  MessageOrigin,
  RealtimeSessionInput,
  Runtime,
} from "../../shared/types.js";
import type { HarnessFallbackConfig } from "../config.js";
import type { FileSigner } from "../file-signer.js";
import type { Log } from "../logging.js";
import type { SecretInputOutcome } from "../mcp/wildbots-mcp.js";
import type { SharedSignInAdmin } from "../shared-sign-in.js";
import type { Store } from "../store.js";
import { publicMessage, readConversationHistory } from "./conversation-history.js";
import {
  HARNESS_DRIVER_IDS,
  type HarnessDriver,
  type HarnessDriverId,
  type HarnessMcpServerSpec,
} from "./driver.js";
import { DEFAULT_FALLBACK_COOLDOWN_MS } from "./launch-policy.js";
import { DEFAULT_PROBE_TTL_MS } from "./model-catalog.js";
import type { NativeComputerService } from "./native-computer.js";
import { searchNativeTranscripts } from "./native-experience.js";
import type { CodeInputOutcome, CodeInputRequest, LoginInputOutcome } from "./native-vault.js";
import { listOwnerPersonalBots } from "./prompt-builder.js";
import {
  createHarnessRuntimeCapabilities,
  type HarnessVoiceDelegate,
} from "./runtime-capabilities.js";
import { createHarnessRuntimeLifecycle, missingBot } from "./runtime-lifecycle.js";
import { createStageLogger } from "./runtime-log.js";
import { createHarnessRuntimeServices } from "./runtime-services.js";
import { DEFAULT_IDLE_SESSION_TTL_MS, DEFAULT_MAX_IDLE_SESSIONS } from "./session-coordinator.js";
import type { HarnessTurnUsage } from "./turn-engine.js";
import type { TurnFailure } from "./turn-failure.js";

export { listOwnerPersonalBots, type HarnessTurnUsage, type HarnessVoiceDelegate };

/** The runtime ID native harness bots run under. */
export const harnessRuntimeId = "harness";

const runtimeId = harnessRuntimeId;
const eventPrefix = `${runtimeId}:`;
const unsupported = () => new Conflict("This harness does not support that action.");

export interface HarnessRuntimeOptions {
  store: Store;
  drivers: Partial<Record<HarnessDriverId, HarnessDriver>>;
  workspaceRoot: string;
  files: FileSigner;
  defaultMcpServers?: (bot: ManagedBotRecord) => HarnessMcpServerSpec[];
  contextFraction?: number;
  /**
   * How long one round of harness probes stays fresh. Older answers are still served at once by
   * `status()` and `harnessOptions()` while a new round runs. Default 30s; 0 disables the cache.
   */
  probeTtlMs?: number;
  /** Clock for probe caching and idle session reaping. Defaults to `Date.now`. */
  now?: () => number;
  /** Idle TTL for warm chat sessions. Default 15 minutes. */
  idleSessionTtlMs?: number;
  /** Maximum number of idle warm chat sessions kept alive (LRU cap). Default 8. */
  maxIdleSessions?: number;
  /** Idle TTL for pooled group chat sessions. Default 2 minutes. */
  groupSessionIdleTtlMs?: number;
  /** Injectable ACL grant callback (defaults to `/usr/bin/setfacl`). */
  grantAcl?: (path: string, user: string, permissions: string) => Promise<void>;
  /** Starts the background native routine scheduler. Default false. */
  startScheduler?: boolean;
  maxScheduledRuns?: number | undefined;
  /** Runs crash-recovery queue sweep, initial drain, and optional scheduler on construction. Default true. */
  autoStart?: boolean;
  /** Enables background checkpointing, pre-rotation memory flush, and periodic consolidation. Defaults to `startScheduler`. */
  backgroundMaintenance?: boolean;
  /** Automatic fallback harness/model used when a primary harness fails before streaming a reply. */
  fallback?: HarnessFallbackConfig;
  /** Cooldown (ms) after a primary quota/rate-limit failure during which turns route straight to fallback. Default 5 minutes (0 disables). */
  fallbackCooldownMs?: number;
  /** Live Talk, transcription, and speech synthesis provider for native bots. */
  voice?: HarnessVoiceDelegate;
  /** Native shared desktop and browser service, or a factory receiving the runtime's handoff change notifier. */
  computer?:
    | NativeComputerService
    | ((onHandoffChanged: (botId: string) => void) => NativeComputerService);
  /** Optional dedicated Unix user (e.g. `wildbots-shared`) defaulted for shared bots when opted in. */
  sharedOsUser?: string;
  memberOsUsers?: Readonly<Record<string, string>>;
  /** Opens the shared assistants' sign-in to household administrators in the model pickers. */
  administersSharedSignIn?: SharedSignInAdmin;
  /** Whether image generation (`image_generate`) is configured on this server. Default false. */
  imageGenerationAvailable?: boolean;
  /** Optional metering hook invoked once per completed/aborted turn that reported token usage. */
  onTurnUsage?: (entry: HarnessTurnUsage) => void;
  /** Optional structured logger (Pino-compatible) for background maintenance, metering, warming, and shutdown. */
  log?: Log;
  /** Hears each attempt a provider refused for its sign-in, so the account can be checked again. */
  onAuthFailure?: (failure: TurnFailure) => void;
}

const DEFAULT_GROUP_SESSION_IDLE_TTL_MS = 2 * 60_000;

export function createHarnessRuntime({
  store,
  drivers,
  workspaceRoot,
  files,
  defaultMcpServers = () => [],
  contextFraction,
  probeTtlMs = DEFAULT_PROBE_TTL_MS,
  now: clock = Date.now,
  idleSessionTtlMs = DEFAULT_IDLE_SESSION_TTL_MS,
  maxIdleSessions = DEFAULT_MAX_IDLE_SESSIONS,
  groupSessionIdleTtlMs = DEFAULT_GROUP_SESSION_IDLE_TTL_MS,
  grantAcl,
  startScheduler = false,
  maxScheduledRuns,
  autoStart = true,
  backgroundMaintenance = startScheduler,
  fallback,
  fallbackCooldownMs = DEFAULT_FALLBACK_COOLDOWN_MS,
  voice,
  computer,
  sharedOsUser,
  memberOsUsers,
  administersSharedSignIn,
  imageGenerationAvailable = false,
  onTurnUsage,
  onAuthFailure,
  log,
}: HarnessRuntimeOptions) {
  const logStage = createStageLogger(log, clock);
  const registered = HARNESS_DRIVER_IDS.flatMap((id) => (drivers[id] ? [drivers[id]] : []));
  const lifecycle = createHarnessRuntimeLifecycle(store);
  const services = createHarnessRuntimeServices({
    store,
    runtimeId,
    eventPrefix,
    drivers,
    registered,
    lifecycle,
    logStage,
    log,
    workspaceRoot,
    files,
    defaultMcpServers,
    contextFraction,
    probeTtlMs,
    clock,
    idleSessionTtlMs,
    maxIdleSessions,
    groupSessionIdleTtlMs,
    grantAcl,
    startScheduler,
    maxScheduledRuns,
    backgroundMaintenance,
    fallback,
    fallbackCooldownMs,
    computer,
    sharedOsUser,
    memberOsUsers,
    administersSharedSignIn,
    imageGenerationAvailable,
    onTurnUsage,
    onAuthFailure,
  });
  const {
    coordinator,
    nativeIntegrations,
    workspaceFiles,
    launchPolicy,
    resolvedComputer,
    modelCatalog,
    nativeVault,
    turnEngine,
    nativeGroups,
    nativeRoutines,
    botManager,
    submissions,
    nativeExperience,
    setDefaultMcpServers,
    startTargets,
    closeTargets,
  } = services;
  const capabilityState = createHarnessRuntimeCapabilities({
    registered,
    voice,
    images: () => ({ mode: store.managedBots.routing().images, openai: imageGenerationAvailable }),
    isClosed: lifecycle.isClosed,
    getBot: lifecycle.getBot,
    requireBot: lifecycle.requireBot,
    driverFor: launchPolicy.driverFor,
    hasActiveTurn: (botId) => turnEngine.active(botId) !== undefined,
    probeAll: modelCatalog.probeAll,
    reprobe: modelCatalog.reprobe,
  });

  function secureSessionContext(botId: string) {
    const current = turnEngine.active(botId);
    const sessionId =
      current?.sessionId ?? coordinator.session(botId)?.id ?? current?.runId ?? "session";
    const requestedBy =
      current && !current.item.senderId.startsWith("bot:") ? current.item.senderId : undefined;
    return { epoch: lifecycle.bootId, sessionId, requestedBy };
  }

  function requestSecret(
    input: { botId: string; name: string; prompt: string },
    signal: AbortSignal,
  ): Promise<SecretInputOutcome> {
    lifecycle.assertOpen();
    const { epoch, sessionId, requestedBy } = secureSessionContext(input.botId);
    return nativeVault.requestSecret({ ...input, epoch, sessionId, requestedBy }, signal);
  }

  function requestLogin(
    input: { botId: string; origin: string; label: string; purpose: string },
    signal: AbortSignal,
  ): Promise<LoginInputOutcome> {
    lifecycle.assertOpen();
    const { epoch, sessionId, requestedBy } = secureSessionContext(input.botId);
    return nativeVault.requestLogin({ ...input, epoch, sessionId, requestedBy }, signal);
  }

  function requestCode(
    input: CodeInputRequest & { botId: string },
    signal: AbortSignal,
  ): Promise<CodeInputOutcome> {
    lifecycle.assertOpen();
    const { epoch, sessionId, requestedBy } = secureSessionContext(input.botId);
    return nativeVault.requestCode({ ...input, epoch, sessionId, requestedBy }, signal);
  }

  /** Recovers what the last exit cut off, then lets queued work and routines run. */
  const start = () => lifecycle.start(startTargets);
  const close = () => lifecycle.close(closeTargets);

  const runtime = {
    status: capabilityState.status,
    reconnect: capabilityState.reconnect,
    harnessOptions(): Promise<HarnessOption[]> {
      return modelCatalog.probeAll();
    },
    canonicalSubmit: capabilityState.canonicalSubmit,
    capabilities: capabilityState.capabilities,
    activeTurn(botId) {
      const turn = turnEngine.active(botId);
      return turn
        ? {
            runId: turn.runId,
            ...(turn.handoffOrigin !== undefined ? { origin: turn.handoffOrigin } : {}),
          }
        : undefined;
    },
    listBots: botManager.listBots,
    botDetail: botManager.botDetail,
    saveBot: botManager.saveBot,
    botLifetime: lifecycle.botLifetime,
    deleteBot: botManager.deleteBot,
    async conversation(botId, options = {}) {
      const bot = lifecycle.requireBot(botId);
      const current = options.window?.before === undefined ? turnEngine.active(botId) : undefined;
      const result = readConversationHistory(store, botId, options);
      const sessionId = options.window?.before === undefined ? bot.id : undefined;
      const state =
        options.window?.before === undefined
          ? turnEngine.activity(bot)
          : { state: "idle" as const };
      const securePending =
        options.window?.before === undefined ? nativeVault.listPending(botId) : [];
      const handoffPending =
        options.window?.before === undefined && resolvedComputer
          ? resolvedComputer.listHandoffs(botId)
          : [];
      const questionPending = current
        ? [...current.questions.values()].map(({ request }) => request)
        : [];
      const attention =
        questionPending.length || securePending.length || handoffPending.length
          ? [...questionPending, ...securePending, ...handoffPending].map((request) => ({
              ...request,
              // What a hand-off's turn asks for is read by the same rule as what it says.
              ...(current?.handoffOrigin && { origin: current.handoffOrigin }),
            }))
          : current
            ? []
            : undefined;
      return {
        ...result,
        botId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        activity: state,
        version: lifecycle.version(botId),
        ...(attention !== undefined ? { attention } : {}),
        ...(current ? { toolCalls: [...current.tools.values()] } : {}),
        files: [
          ...new Map(
            result.messages.flatMap(({ files }) => files ?? []).map((file) => [file.id, file]),
          ).values(),
        ],
      };
    },
    async toolCallMessage(botId, callId, messageId) {
      lifecycle.requireBot(botId);
      const message = store.transcripts.toolCallMessage(botId, callId, messageId);
      return message && publicMessage(message);
    },
    submit: submissions.submit,
    lookupSubmission: submissions.lookupSubmission,
    steer: submissions.steer,
    answerRequest: submissions.answerRequest,
    sendQueued: submissions.sendQueued,
    stop: submissions.stop,
    watch: lifecycle.watch,
    inflight: turnEngine.inflight,
    turn: turnEngine.turn,
    followTurns: lifecycle.followTurns,
    retireCredentialSessions: botManager.retireCredentialSessions,
    warmSession: turnEngine.warmSession,
    watchRoster: lifecycle.watchRoster,
    eventSources: () => [runtimeId],
    async discoverEvents(cursor: string, source?: string) {
      if (source !== undefined && source !== runtimeId) throw unsupported();
      const after = cursor === "" ? 0 : Number(cursor);
      if (!Number.isSafeInteger(after) || after < 0)
        throw new InvalidInput("Invalid harness event cursor.");
      const rows = store.events.listIngestedByPrefix(after, eventPrefix, 100);
      return {
        cursor: String(rows.at(-1)?.seq ?? after),
        events: rows.map(({ event }) => event),
      };
    },
    upload: workspaceFiles.upload,
    fileBotId: workspaceFiles.fileBotId,
    download: workspaceFiles.download,
    modelOptions: modelCatalog.modelOptions,
    inferenceSettings: modelCatalog.inferenceSettings,
    skills: botManager.skills,
    setSkills: botManager.setSkills,
    ...(startScheduler && { schedulerLastSuccessfulPollAt: nativeRoutines.lastSuccessfulPollAt }),
    routines: nativeRoutines.routines,
    saveRoutine: nativeRoutines.saveRoutine,
    deleteRoutine: nativeRoutines.deleteRoutine,
    setRoutineEnabled: nativeRoutines.setRoutineEnabled,
    stopRoutineRun: nativeRoutines.stopRoutineRun,
    routineResults: nativeRoutines.routineResults,
    routineOutput: nativeRoutines.routineOutput,
    deliverBotMessage: submissions.deliverBotMessage,
    groupRequest: (input) => {
      lifecycle.assertOpen();
      return nativeGroups.handle(input);
    },
    watchGroup: (roomId, listener) => nativeGroups.watch(roomId, listener),
    vaultRequest: (input) => {
      lifecycle.assertOpen();
      return nativeVault.handle(input);
    },
    experienceRequest: (input) => {
      lifecycle.assertOpen();
      return nativeExperience(input);
    },
    async searchTranscripts(botIds, query, before, readable) {
      lifecycle.assertOpen();
      const scope = new Set(botIds);
      const bots = store.managedBots
        .listRosterBots()
        .filter((bot) => scope.has(bot.id) && lifecycle.availableBot(bot));
      if (bots.length !== scope.size) throw missingBot();
      return searchNativeTranscripts(store, bots, query, before, readable);
    },
    async searchRoutineRuns(botIds, query, options) {
      lifecycle.assertOpen();
      const scope = new Set(botIds);
      const bots = store.managedBots
        .listRosterBots()
        .filter((bot) => scope.has(bot.id) && lifecycle.availableBot(bot));
      if (bots.length !== scope.size) throw missingBot();
      return store.search.routineRuns(botIds, query, options).map((run) => ({
        id: run.id,
        routineId: run.routineId,
        botId: run.botId,
        routineName: run.routineName,
        title: run.title,
        ...(run.preview !== undefined ? { preview: run.preview } : {}),
        ...(run.error !== undefined ? { error: run.error } : {}),
        startedAt: run.startedAt,
        ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
      }));
    },
    requestSecret,
    requestLogin,
    requestCode,
    integrationRequest: (input) => {
      lifecycle.assertOpen();
      return nativeIntegrations.handle(input);
    },
    ...(resolvedComputer
      ? {
          computerRequest: (input: Parameters<NativeComputerService["computerRequest"]>[0]) => {
            lifecycle.assertOpen();
            return resolvedComputer.computerRequest(input);
          },
          ...(resolvedComputer.enabled
            ? {
                connectComputerDisplay: (
                  ...args: Parameters<NativeComputerService["connectComputerDisplay"]>
                ) => resolvedComputer.connectComputerDisplay(...args),
              }
            : {}),
        }
      : {}),
    ...(voice?.realtimeSession
      ? { realtimeSession: (input: RealtimeSessionInput) => voice.realtimeSession!(input) }
      : {}),
    ...(voice?.transcribeVoice
      ? {
          transcribeVoice: (botId: string, input: { mime: string; data: Buffer }) => {
            lifecycle.requireBot(botId);
            return voice.transcribeVoice!(botId, input);
          },
        }
      : {}),
    ...(voice?.synthesizeVoice
      ? {
          synthesizeVoice: (botId: string, text: string) => {
            const bot = lifecycle.requireBot(botId);
            return voice.synthesizeVoice!(bot.id, text, store.presentations.voice(bot.id));
          },
        }
      : {}),
    get sweptQueueItems() {
      return submissions.sweptQueueItems;
    },
    computer: resolvedComputer,
    setDefaultMcpServers,
    workspaceDirFor: (botId: string) => workspaceFiles.cwdFor(lifecycle.requireBot(botId)),
    trackBotWork: lifecycle.trackBotWork,
    recordArtifact: turnEngine.recordArtifact,
    turnRunning({ botId, sessionKey }: { botId: string; sessionKey?: string }) {
      return sessionKey !== undefined && turnEngine.toolTurn(botId, sessionKey) !== undefined;
    },
    recordToolDispatch(botId: string, sessionKey: string) {
      const turn = turnEngine.toolTurn(botId, sessionKey);
      if (turn) turn.toolDispatched = true;
    },
    taskSourceMessageId: (botId: string, sessionKey: string) => {
      // A routine or group can run alongside a direct chat. Only an unambiguous member turn
      // in the calling session is evidence for the task.
      const turn = turnEngine.toolTurn(botId, sessionKey);
      if (!turn || !("messages" in turn) || turn.steering) return undefined;
      const prompts = turn.messages.filter((message) => message.role === "user");
      const first = prompts[0];
      if (prompts.length === 1 && first?.sender) return first.id;
      return undefined;
    },
    /** The hand-off the calling session's turn answers, or nothing for any other turn. */
    turnOrigin: (botId: string, sessionKey: string | undefined) => {
      const turn = turnEngine.toolTurn(botId, sessionKey);
      return turn && "handoffOrigin" in turn ? turn.handoffOrigin : undefined;
    },
    turnRequester: (botId: string, sessionKey: string) => {
      // Only a turn answering one member's own messages speaks for them.
      const turn = turnEngine.toolTurn(botId, sessionKey);
      if (!turn) return undefined;
      // A group round speaks for the member whose message started it.
      if (!("messages" in turn)) return turn.requester;
      if (turn.steering) return undefined;
      const senders = new Set(
        turn.messages.filter((message) => message.role === "user").map((m) => m.sender?.id),
      );
      if (senders.size === 1) return [...senders][0];
      return undefined;
    },
    start,
    close,
  } satisfies Runtime & {
    readonly sweptQueueItems: number;
    readonly computer?: NativeComputerService | undefined;
    harnessOptions(): Promise<HarnessOption[]>;
    warmSession(botId: string): Promise<void>;
    retireCredentialSessions(credentialId: string): Promise<void>;
    deliverBotMessage(input: {
      sourceBotId: string;
      sourceSessionKey?: string | undefined;
      targetBotId: string;
      message: string;
      mayAct?: boolean | undefined;
    }): Promise<void>;
    requestSecret(
      input: { botId: string; name: string; prompt: string },
      signal: AbortSignal,
    ): Promise<SecretInputOutcome>;
    requestLogin(
      input: { botId: string; origin: string; label: string; purpose: string },
      signal: AbortSignal,
    ): Promise<LoginInputOutcome>;
    requestCode(
      input: CodeInputRequest & { botId: string },
      signal: AbortSignal,
    ): Promise<CodeInputOutcome>;
    setDefaultMcpServers(provider: (bot: ManagedBotRecord) => HarnessMcpServerSpec[]): void;
    workspaceDirFor(botId: string): Promise<string>;
    trackBotWork<T>(botId: string, work: () => Promise<T>): Promise<T>;
    turnRunning(context: { botId: string; sessionKey?: string }): boolean;
    recordToolDispatch(botId: string, sessionKey: string): void;
    taskSourceMessageId(botId: string, sessionKey: string): string | undefined;
    turnRequester(botId: string, sessionKey: string): string | undefined;
    turnOrigin(botId: string, sessionKey: string | undefined): MessageOrigin | undefined;
    recordArtifact(input: {
      botId: string;
      sessionKey?: string;
      scheduled?: boolean;
      file: FileRef;
    }): void;
    start(): number;
  };

  if (autoStart) start();
  return runtime;
}

export type HarnessRuntime = ReturnType<typeof createHarnessRuntime>;
