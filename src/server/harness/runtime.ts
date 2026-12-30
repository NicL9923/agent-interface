import { randomUUID } from "node:crypto";
import { Conflict, InvalidInput, NotFound, assistantNotFoundMessage } from "../../shared/errors.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import {
  type Capability,
  type ConversationListener,
  type FileRef,
  type MessageOrigin,
  type HarnessOption,
  type RealtimeSessionInput,
  type Runtime,
  validBotId,
} from "../../shared/types.js";
import type { TalkSession, TalkVoice, VoiceTranscript } from "../../shared/voice.js";
import type { VoiceAudio } from "../voice.js";
import type { HarnessFallbackConfig } from "../config.js";
import type { FileSigner } from "../file-signer.js";
import type { Log } from "../logging.js";
import type { SecretInputOutcome } from "../mcp/wildbots-mcp.js";
import type { SharedSignInAdmin } from "../shared-sign-in.js";
import type { Store } from "../store.js";
import { createBotManager } from "./bot-manager.js";
import { publicMessage, readConversationHistory } from "./conversation-history.js";
import {
  HARNESS_DRIVER_IDS,
  type HarnessDriver,
  type HarnessDriverId,
  type HarnessMcpServerSpec,
} from "./driver.js";
import { createLaunchPolicy, DEFAULT_FALLBACK_COOLDOWN_MS } from "./launch-policy.js";
import { createMaintenanceScheduler } from "./maintenance.js";
import { createModelCatalog, DEFAULT_PROBE_TTL_MS } from "./model-catalog.js";
import type { NativeComputerService } from "./native-computer.js";
import { createNativeExperienceHandler, searchNativeTranscripts } from "./native-experience.js";
import { createNativeGroupAdapter } from "./native-groups.js";
import { createNativeIntegrationsHandler } from "./native-integrations.js";
import { createNativeRoutinesService } from "./native-routines.js";
import {
  createNativeVaultService,
  type CodeInputOutcome,
  type CodeInputRequest,
  type LoginInputOutcome,
} from "./native-vault.js";
import { createPromptBuilder, listOwnerPersonalBots } from "./prompt-builder.js";
import { quietLog } from "../logging.js";
import { createStageLogger } from "./runtime-log.js";
import { createTurnFailures, type TurnFailure } from "./turn-failure.js";
import {
  DEFAULT_IDLE_SESSION_TTL_MS,
  DEFAULT_MAX_IDLE_SESSIONS,
  HarnessSessionCoordinator,
} from "./session-coordinator.js";
import { createSubmissionController } from "./submission-controller.js";
import {
  createTurnEngine,
  type ActiveTurn,
  type GroupTurn,
  type HarnessTurnUsage,
} from "./turn-engine.js";
import { createWorkspaceFileStore } from "./workspace-files.js";

export { listOwnerPersonalBots, type HarnessTurnUsage };

/** The runtime ID native harness bots run under. */
export const harnessRuntimeId = "harness";

const runtimeId = harnessRuntimeId;
const eventPrefix = `${runtimeId}:`;
const missingBot = () => new NotFound(assistantNotFoundMessage, "assistant_not_found");
const unsupported = () => new Conflict("This harness does not support that action.");
const supported = (value: boolean, reason?: string): Capability =>
  reason !== undefined ? { supported: value, reason } : { supported: value };

export interface HarnessVoiceDelegate {
  liveVoice(): Promise<Capability>;
  realtimeSession?(input: RealtimeSessionInput): Promise<TalkSession>;
  transcribeVoice?(botId: string, input: { mime: string; data: Buffer }): Promise<VoiceTranscript>;
  synthesizeVoice?(botId: string, text: string, voice?: TalkVoice): Promise<VoiceAudio>;
}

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
  let defaultMcpServerProvider = defaultMcpServers;
  const logStage = createStageLogger(log, clock);

  const watching = new Map<string, Set<ConversationListener>>();
  const turnFollowers = new Map<string, Set<() => void>>();
  const rosterWatchers = new Set<() => void>();
  const deleting = new Set<string>();
  const preparations = new Map<string, Set<Promise<void>>>();
  const botLifetimes = new Map<string, string>();
  const pendingCleanupRuns = new Set<Promise<void>>();
  const bootId = randomUUID();
  let closed = false;
  let closing: Promise<void> | undefined;

  function rotateBotLifetime(botId: string) {
    botLifetimes.set(botId, randomUUID());
  }

  function invalidateBotLifetime(botId: string) {
    botLifetimes.delete(botId);
  }

  function botLifetime(botId: string): string | undefined {
    const bot = getBot(botId);
    if (!bot) return undefined;
    let token = botLifetimes.get(botId);
    if (!token) {
      token = randomUUID();
      botLifetimes.set(botId, token);
    }
    return token;
  }

  function trackPreparation<T>(botId: string, work: Promise<T>): Promise<T> {
    const pending = preparations.get(botId) ?? new Set<Promise<void>>();
    preparations.set(botId, pending);
    const settled = work.then(
      () => {},
      () => {},
    );
    pending.add(settled);
    void settled.then(() => {
      pending.delete(settled);
      if (!pending.size) preparations.delete(botId);
    });
    return work;
  }

  const version = (botId: string) => `${bootId}:0:${store.queue.version(botId)}`;
  const registered = HARNESS_DRIVER_IDS.flatMap((id) => (drivers[id] ? [drivers[id]] : []));
  const availableBot = ({ id, archivedAt }: Pick<ManagedBotRecord, "id" | "archivedAt">) =>
    validBotId(id) &&
    archivedAt == null &&
    !deleting.has(id) &&
    !store.managedBots.hasPendingDeletion(id);
  const getBot = (id: string) => {
    const bot = store.managedBots.getManagedBot(id);
    return bot && availableBot(bot) ? bot : undefined;
  };
  const requireBot = (id: string) => {
    const bot = getBot(id);
    if (!bot) throw missingBot();
    return bot;
  };
  const assertOpen = () => {
    if (closed) throw new Conflict("The harness runtime is closed.", "closed");
  };

  function changed(botId: string, ...args: Parameters<ConversationListener>) {
    for (const listener of watching.get(botId) ?? []) listener(...args);
  }

  function rosterChanged() {
    for (const listener of rosterWatchers) listener();
  }

  function notifyTurnFollowers(botId: string) {
    for (const restored of turnFollowers.get(botId) ?? []) restored();
  }

  function structural(botId: string, turn?: ActiveTurn, urgent = false) {
    const generation = store.queue.bumpVersion(botId);
    changed(botId, urgent ? "urgent" : undefined, turn ? `${bootId}:0:${generation}` : undefined);
    if (turn) notifyTurnFollowers(botId);
  }

  function notifyHandoffChanged(botId: string) {
    if (!closed) {
      structural(botId);
      rosterChanged();
    }
  }

  const coordinator = new HarnessSessionCoordinator<ActiveTurn>(
    store.transcripts,
    contextFraction,
    {
      idleTtlMs: idleSessionTtlMs,
      maxIdleSessions,
      now: clock,
      sessions: store.sessions,
      onPreRotationFlush: (botId) => {
        if (backgroundMaintenance) maintenance.schedule(botId, { forceFlush: true });
      },
    },
  );
  const groupCoordinator = new HarnessSessionCoordinator<GroupTurn>(
    store.transcripts,
    contextFraction,
    { idleTtlMs: groupSessionIdleTtlMs, maxIdleSessions, now: clock },
  );

  const nativeIntegrations = createNativeIntegrationsHandler({
    store,
    requireBot,
    getBot,
    botLifetime,
  });

  const workspaceFiles = createWorkspaceFileStore({
    workspaceRoot,
    files,
    grantAcl,
    getBot,
    requireBot,
    effectiveOsUserFor: (bot) => launchPolicy.effectiveOsUserFor(bot),
    isDeleting: (botId) => deleting.has(botId),
    isClosed: () => closed,
    assertOpen,
    trackPreparation,
  });

  const launchPolicy = createLaunchPolicy({
    store,
    drivers,
    authRoot: workspaceFiles.authRoot,
    sharedOsUser,
    memberOsUsers,
    fallback,
    fallbackCooldownMs,
    clock,
    extraEnvForBot: (botId) => nativeIntegrations.envForBot(botId),
  });

  const resolvedComputer =
    typeof computer === "function" ? computer(notifyHandoffChanged) : computer;

  const modelCatalog = createModelCatalog({
    store,
    drivers,
    registered,
    probeTtlMs,
    now: clock,
    isClosed: () => closed,
    assertOpen,
    requireBot,
    requireDriver: launchPolicy.requireDriver,
    pickCredential: launchPolicy.pickCredential,
    resolveCredentialEnv: launchPolicy.resolveCredentialEnv,
    rosterChanged,
    administersSharedSignIn,
  });

  const promptBuilder = createPromptBuilder({
    store,
    drivers,
    resolvedComputer,
    imageGenerationAvailable,
    isDeleting: (botId) => deleting.has(botId),
  });

  function dedupeMcpServers(combined: HarnessMcpServerSpec[]): HarnessMcpServerSpec[] {
    const seen = new Set<string>();
    return combined.filter((spec) => {
      if (seen.has(spec.name)) return false;
      seen.add(spec.name);
      return true;
    });
  }

  function mcpServersFor(bot: ManagedBotRecord): HarnessMcpServerSpec[] {
    return dedupeMcpServers([
      ...defaultMcpServerProvider(bot),
      ...nativeIntegrations.mcpServersForBot(bot.id),
    ]);
  }

  async function prepareMcpServersFor(
    bot: ManagedBotRecord,
    { mayAct }: { mayAct: boolean },
  ): Promise<HarnessMcpServerSpec[]> {
    const allowed = new Set(bot.enabledMcpServers);
    const enabled = await nativeIntegrations.prepareMcpServersForBot(bot.id, bot.enabledMcpServers);
    const custom = mayAct ? enabled : await nativeIntegrations.readOnlyServers(enabled);
    return dedupeMcpServers([
      ...defaultMcpServerProvider(bot).filter(({ name }) => allowed.has(name)),
      ...custom,
    ]);
  }

  const nativeVault = createNativeVaultService({
    store,
    requireBot,
    onChanged: (botId) => {
      const current = coordinator.active(botId);
      if (current && !current.stopping) turnEngine.showWhoItWaitsFor(current);
      if (!closed) {
        structural(botId);
        rosterChanged();
      }
    },
  });

  const maintenance = createMaintenanceScheduler({
    store,
    clock,
    isClosed: () => closed,
    isDeleting: (botId) => deleting.has(botId),
    getBot,
    driverFor: launchPolicy.driverFor,
    // Maintenance runs with nobody present, so it keeps the default: it may not act.
    runOneShotPrompt: (bot, prefix, promptText, signal) =>
      turnEngine.runOneShotPrompt(bot, "learning", prefix, promptText, signal),
    logStage,
  });

  const turnEngine = createTurnEngine({
    store,
    runtimeId,
    eventPrefix,
    coordinator,
    groupCoordinator,
    launchPolicy,
    workspaceFiles,
    promptBuilder,
    nativeVault,
    prepareMcpServersFor,
    getBot,
    isClosed: () => closed,
    isDeleting: (botId) => deleting.has(botId),
    backgroundMaintenance,
    scheduleMaintenance: (botId, opts) => maintenance.schedule(botId, opts),
    trackPreparation,
    version,
    changed,
    structural,
    notifyTurnFollowers,
    rosterChanged,
    onTurnUsage,
    logStage,
    failures: createTurnFailures({
      log: log ?? quietLog,
      redact: (botId, text) => store.secrets.redactForBot(botId, text),
      onAuthFailure,
    }),
  });

  const nativeGroups = createNativeGroupAdapter({
    store,
    executeTurn: (bot, prompt, signal, roomId, mayAct, observe, runId, continuation) =>
      turnEngine.runGroupPrompt(roomId, bot, prompt, signal, mayAct, observe, runId, continuation),
  });

  const nativeRoutines = createNativeRoutinesService({
    maxScheduledRuns,
    log: log ?? quietLog,
    store,
    runtimeId,
    assertOpen,
    getBot,
    requireBot,
    cwdFor: workspaceFiles.cwdFor,
    effectiveOsUserFor: launchPolicy.effectiveOsUserFor,
    mergedEnvFor: launchPolicy.mergedEnvFor,
    redactText: turnEngine.redactText,
    runOneShotPrompt: turnEngine.runOneShotPrompt,
    deliverToGroup: (roomId, input) => nativeGroups.deliverRoutine(roomId, input),
    onDelivered: (botId) => structural(botId),
  });

  const botManager = createBotManager({
    store,
    drivers,
    registered,
    launchPolicy,
    modelCatalog,
    coordinator,
    groupCoordinator,
    workspaceFiles,
    nativeVault,
    maintenance,
    stopBotRoutines: (botId) => nativeRoutines.stopBotRuns(botId),
    rotateBotLifetime,
    invalidateBotLifetime,
    mcpServersFor,
    availableBot,
    requireBot,
    assertOpen,
    activity: turnEngine.activity,
    active: turnEngine.active,
    finish: turnEngine.finish,
    deleting,
    preparations,
    rosterChanged,
    sharedOsUser,
    logStage,
  });

  const submissions = createSubmissionController({
    store,
    coordinator,
    launchPolicy,
    workspaceFiles,
    promptBuilder,
    turnEngine,
    nativeVault,
    nativeRoutines,
    resolvedComputer,
    startScheduler,
    assertOpen,
    getBot,
    requireBot,
    version,
    changed,
    structural,
    rosterChanged,
  });

  function secureSessionContext(botId: string) {
    const current = turnEngine.active(botId);
    const sessionId =
      current?.sessionId ?? coordinator.session(botId)?.id ?? current?.runId ?? "session";
    const requestedBy =
      current && !current.item.senderId.startsWith("bot:") ? current.item.senderId : undefined;
    return { epoch: bootId, sessionId, requestedBy };
  }

  function requestSecret(
    input: { botId: string; name: string; prompt: string },
    signal: AbortSignal,
  ): Promise<SecretInputOutcome> {
    assertOpen();
    const { epoch, sessionId, requestedBy } = secureSessionContext(input.botId);
    return nativeVault.requestSecret({ ...input, epoch, sessionId, requestedBy }, signal);
  }

  function requestLogin(
    input: { botId: string; origin: string; label: string; purpose: string },
    signal: AbortSignal,
  ): Promise<LoginInputOutcome> {
    assertOpen();
    const { epoch, sessionId, requestedBy } = secureSessionContext(input.botId);
    return nativeVault.requestLogin({ ...input, epoch, sessionId, requestedBy }, signal);
  }

  function requestCode(
    input: CodeInputRequest & { botId: string },
    signal: AbortSignal,
  ): Promise<CodeInputOutcome> {
    assertOpen();
    const { epoch, sessionId, requestedBy } = secureSessionContext(input.botId);
    return nativeVault.requestCode({ ...input, epoch, sessionId, requestedBy }, signal);
  }

  function setDefaultMcpServers(provider: (bot: ManagedBotRecord) => HarnessMcpServerSpec[]) {
    assertOpen();
    defaultMcpServerProvider = provider;
  }

  async function currentStatus(probes = modelCatalog.probeAll) {
    if (closed) return { connected: false, code: "closed" as const };
    if (!registered.length) return { connected: false, code: "not_configured" as const };
    const results = await probes();
    return closed
      ? { connected: false, code: "closed" as const }
      : {
          connected: true,
          code: "ready" as const,
          ...(!results.some(({ available }) => available) && {
            detail: "No registered harness passed its availability probe.",
          }),
        };
  }

  const runtime = {
    status: () => currentStatus(),
    reconnect: () => currentStatus(modelCatalog.reprobe),
    harnessOptions(): Promise<HarnessOption[]> {
      return modelCatalog.probeAll();
    },
    async canonicalSubmit(botId?: string) {
      if (closed || botId === undefined) return false;
      const bot = getBot(botId);
      if (!bot) return false;
      const driver = launchPolicy.driverFor(bot);
      // Only steering-capable harnesses pass `conversation-routes`'s `if (steering || fast)`
      // steering capability check, and only idle bots should bypass the busy-state check so active
      // turns on steering harnesses still route through `runtime.steer`.
      return Boolean(driver?.capabilities.nativeSteering && !turnEngine.active(botId));
    },
    async capabilities(botId) {
      const driver =
        botId === undefined ? registered[0] : launchPolicy.driverFor(requireBot(botId));
      const configured = !!driver && !closed;
      return {
        chat: supported(configured),
        steering: supported(configured && driver.capabilities.nativeSteering),
        queueManagement: supported(true),
        uploads: supported(configured),
        // `download` serves every file this runtime signed, so a chat can open its attachments.
        generatedFiles: supported(!closed),
        botConfiguration: supported(registered.length > 0 && !closed),
        skills: supported(!closed),
        routines: supported(!closed),
        durableEvents: supported(true),
        idempotency: supported(true),
        imageGeneration: supported(
          !closed && imageGenerationAvailable,
          !closed && !imageGenerationAvailable
            ? "Configure OPENAI_API_KEY to enable image generation."
            : undefined,
        ),
        stop: supported(configured),
        avatarMetadata: supported(false),
        liveVoice: !closed && voice ? await voice.liveVoice() : supported(false),
      };
    },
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
    botLifetime,
    deleteBot: botManager.deleteBot,
    async conversation(botId, options = {}) {
      const bot = requireBot(botId);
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
        version: version(botId),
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
      requireBot(botId);
      const message = store.transcripts.toolCallMessage(botId, callId, messageId);
      return message && publicMessage(message);
    },
    submit: submissions.submit,
    lookupSubmission: submissions.lookupSubmission,
    steer: submissions.steer,
    answerRequest: submissions.answerRequest,
    sendQueued: submissions.sendQueued,
    stop: submissions.stop,
    watch(botId, listener) {
      const listeners = watching.get(botId) ?? new Set<ConversationListener>();
      const entry: ConversationListener = (...args) => listener(...args);
      watching.set(botId, listeners);
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
        if (!listeners.size && watching.get(botId) === listeners) watching.delete(botId);
      };
    },
    inflight: turnEngine.inflight,
    turn: turnEngine.turn,
    followTurns(botId, restored) {
      const followers = turnFollowers.get(botId) ?? new Set<() => void>();
      const entry = () => restored();
      turnFollowers.set(botId, followers);
      followers.add(entry);
      return () => {
        followers.delete(entry);
        if (!followers.size && turnFollowers.get(botId) === followers) turnFollowers.delete(botId);
      };
    },
    retireCredentialSessions: botManager.retireCredentialSessions,
    warmSession: turnEngine.warmSession,
    watchRoster(listener) {
      rosterWatchers.add(listener);
      return () => {
        rosterWatchers.delete(listener);
      };
    },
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
      assertOpen();
      return nativeGroups.handle(input);
    },
    watchGroup: (roomId, listener) => nativeGroups.watch(roomId, listener),
    vaultRequest: (input) => {
      assertOpen();
      return nativeVault.handle(input);
    },
    experienceRequest: (input) => {
      assertOpen();
      return nativeExperience(input);
    },
    async searchTranscripts(botIds, query, before, readable) {
      assertOpen();
      const scope = new Set(botIds);
      const bots = store.managedBots
        .listRosterBots()
        .filter((bot) => scope.has(bot.id) && availableBot(bot));
      if (bots.length !== scope.size) throw missingBot();
      return searchNativeTranscripts(store, bots, query, before, readable);
    },
    async searchRoutineRuns(botIds, query, options) {
      assertOpen();
      const scope = new Set(botIds);
      const bots = store.managedBots
        .listRosterBots()
        .filter((bot) => scope.has(bot.id) && availableBot(bot));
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
      assertOpen();
      return nativeIntegrations.handle(input);
    },
    ...(resolvedComputer
      ? {
          computerRequest: (input: Parameters<NativeComputerService["computerRequest"]>[0]) => {
            assertOpen();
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
            requireBot(botId);
            return voice.transcribeVoice!(botId, input);
          },
        }
      : {}),
    ...(voice?.synthesizeVoice
      ? {
          synthesizeVoice: (botId: string, text: string) => {
            const bot = requireBot(botId);
            return voice.synthesizeVoice!(bot.id, text, store.presentations.voice(bot.id));
          },
        }
      : {}),
    get sweptQueueItems() {
      return submissions.sweptQueueItems;
    },
    computer: resolvedComputer,
    setDefaultMcpServers,
    workspaceDirFor: (botId: string) => workspaceFiles.cwdFor(requireBot(botId)),
    trackBotWork<T>(botId: string, work: () => Promise<T>): Promise<T> {
      assertOpen();
      if (deleting.has(botId) || !getBot(botId)) throw missingBot();
      return trackPreparation(botId, work());
    },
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
    close() {
      return (closing ??= (async () => {
        closed = true;
        turnEngine.unwatchApprovals();
        const maintenancePromises = maintenance.abortAll();
        modelCatalog.clearProbeCache();
        nativeVault.close();
        nativeGroups.close();
        for (const bot of store.managedBots.listManagedBots()) {
          const turn = turnEngine.active(bot.id);
          if (turn) turnEngine.finish(turn, "interrupted", "The harness runtime closed.");
          // A turn still waiting to be saved gets one last try.
          else if (getBot(bot.id)) turnEngine.saveOutcome(bot.id);
        }
        const results = await Promise.allSettled([
          nativeRoutines.stop(),
          coordinator.close(),
          groupCoordinator.close(),
          ...maintenancePromises,
          ...[...preparations.values()].flatMap((pending) => [...pending]),
          ...[...pendingCleanupRuns],
        ]);
        const driverResults = await Promise.allSettled(
          registered.map(async (driver) => driver.close?.()),
        );
        watching.clear();
        turnFollowers.clear();
        rosterWatchers.clear();
        workspaceFiles.clearAclCache();
        const failures = [...results, ...driverResults].flatMap((result): unknown[] =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (failures.length) throw new AggregateError(failures, "Harness runtime teardown failed.");
      })());
    },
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

  const nativeExperience = createNativeExperienceHandler({
    store,
    requireBot,
    isBusy: (botId) => turnEngine.active(botId) !== undefined,
    runRoutineNow: nativeRoutines.startTrial,
    routineResults: nativeRoutines.routineResults,
    routineOutput: nativeRoutines.routineOutput,
    modelProviders: async (botId) => (await runtime.modelOptions(botId)).providers,
    now: clock,
  });

  /** Recovers what the last exit cut off, then lets queued work and routines run. */
  function start() {
    nativeGroups.reportInterrupted();
    const cleanup = botManager.finishPendingDeletions();
    pendingCleanupRuns.add(cleanup);
    void cleanup.finally(() => pendingCleanupRuns.delete(cleanup));
    return submissions.start();
  }

  if (autoStart) start();
  return runtime;
}

export type HarnessRuntime = ReturnType<typeof createHarnessRuntime>;
