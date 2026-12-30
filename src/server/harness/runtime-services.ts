import type { ManagedBotRecord } from "../../shared/harness.js";
import type { HarnessFallbackConfig } from "../config.js";
import type { FileSigner } from "../file-signer.js";
import { quietLog, type Log } from "../logging.js";
import type { SharedSignInAdmin } from "../shared-sign-in.js";
import type { Store } from "../store.js";
import { createBotManager } from "./bot-manager.js";
import type { HarnessDriver, HarnessDriverId, HarnessMcpServerSpec } from "./driver.js";
import { createLaunchPolicy } from "./launch-policy.js";
import { createMaintenanceScheduler } from "./maintenance.js";
import { createModelCatalog } from "./model-catalog.js";
import type { NativeComputerService } from "./native-computer.js";
import { createNativeExperienceHandler } from "./native-experience.js";
import { createNativeGroupAdapter } from "./native-groups.js";
import { createNativeIntegrationsHandler } from "./native-integrations.js";
import { createNativeRoutinesService } from "./native-routines.js";
import { createNativeVaultService } from "./native-vault.js";
import { createPromptBuilder } from "./prompt-builder.js";
import type {
  HarnessRuntimeCloseTargets,
  HarnessRuntimeLifecycle,
  HarnessRuntimeStartTargets,
} from "./runtime-lifecycle.js";
import type { StageLogger } from "./runtime-log.js";
import { HarnessSessionCoordinator } from "./session-coordinator.js";
import { createSubmissionController } from "./submission-controller.js";
import {
  createTurnEngine,
  type ActiveTurn,
  type GroupTurn,
  type HarnessTurnUsage,
} from "./turn-engine.js";
import { createTurnFailures, type TurnFailure } from "./turn-failure.js";
import { createWorkspaceFileStore } from "./workspace-files.js";

/** Configuration and lifecycle inputs needed to wire native harness sub-services. */
export interface HarnessRuntimeServicesOptions {
  store: Store;
  runtimeId: string;
  eventPrefix: string;
  drivers: Partial<Record<HarnessDriverId, HarnessDriver>>;
  registered: HarnessDriver[];
  lifecycle: HarnessRuntimeLifecycle;
  logStage: StageLogger;
  log?: Log | undefined;
  workspaceRoot: string;
  files: FileSigner;
  defaultMcpServers: (bot: ManagedBotRecord) => HarnessMcpServerSpec[];
  contextFraction?: number | undefined;
  probeTtlMs: number;
  clock: () => number;
  idleSessionTtlMs: number;
  maxIdleSessions: number;
  groupSessionIdleTtlMs: number;
  grantAcl?: ((path: string, user: string, permissions: string) => Promise<void>) | undefined;
  startScheduler: boolean;
  maxScheduledRuns?: number | undefined;
  backgroundMaintenance: boolean;
  fallback?: HarnessFallbackConfig | undefined;
  fallbackCooldownMs: number;
  computer?:
    | NativeComputerService
    | ((onHandoffChanged: (botId: string) => void) => NativeComputerService)
    | undefined;
  sharedOsUser?: string | undefined;
  memberOsUsers?: Readonly<Record<string, string>> | undefined;
  administersSharedSignIn?: SharedSignInAdmin | undefined;
  imageGenerationAvailable: boolean;
  onTurnUsage?: ((entry: HarnessTurnUsage) => void) | undefined;
  onAuthFailure?: ((failure: TurnFailure) => void) | undefined;
}

function dedupeMcpServers(combined: HarnessMcpServerSpec[]): HarnessMcpServerSpec[] {
  const seen = new Set<string>();
  return combined.filter((spec) => {
    if (seen.has(spec.name)) return false;
    seen.add(spec.name);
    return true;
  });
}

/** Instantiates and wires the native harness sub-services against one lifecycle instance. */
export function createHarnessRuntimeServices({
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
}: HarnessRuntimeServicesOptions) {
  let defaultMcpServerProvider = defaultMcpServers;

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
    requireBot: lifecycle.requireBot,
    getBot: lifecycle.getBot,
    botLifetime: lifecycle.botLifetime,
  });

  const workspaceFiles = createWorkspaceFileStore({
    workspaceRoot,
    files,
    grantAcl,
    getBot: lifecycle.getBot,
    requireBot: lifecycle.requireBot,
    effectiveOsUserFor: (bot) => launchPolicy.effectiveOsUserFor(bot),
    isDeleting: (botId) => lifecycle.deleting.has(botId),
    isClosed: lifecycle.isClosed,
    assertOpen: lifecycle.assertOpen,
    trackPreparation: lifecycle.trackPreparation,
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
    typeof computer === "function" ? computer(lifecycle.notifyHandoffChanged) : computer;

  const modelCatalog = createModelCatalog({
    store,
    drivers,
    registered,
    probeTtlMs,
    now: clock,
    isClosed: lifecycle.isClosed,
    assertOpen: lifecycle.assertOpen,
    requireBot: lifecycle.requireBot,
    requireDriver: launchPolicy.requireDriver,
    pickCredential: launchPolicy.pickCredential,
    resolveCredentialEnv: launchPolicy.resolveCredentialEnv,
    rosterChanged: lifecycle.rosterChanged,
    administersSharedSignIn,
  });

  const promptBuilder = createPromptBuilder({
    store,
    drivers,
    resolvedComputer,
    imageGenerationAvailable,
    isDeleting: (botId) => lifecycle.deleting.has(botId),
  });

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

  function setDefaultMcpServers(provider: (bot: ManagedBotRecord) => HarnessMcpServerSpec[]) {
    lifecycle.assertOpen();
    defaultMcpServerProvider = provider;
  }

  const nativeVault = createNativeVaultService({
    store,
    requireBot: lifecycle.requireBot,
    onChanged: (botId) => {
      const current = coordinator.active(botId);
      if (current && !current.stopping) turnEngine.showWhoItWaitsFor(current);
      if (!lifecycle.isClosed()) {
        lifecycle.structural(botId);
        lifecycle.rosterChanged();
      }
    },
  });

  const maintenance = createMaintenanceScheduler({
    store,
    clock,
    isClosed: lifecycle.isClosed,
    isDeleting: (botId) => lifecycle.deleting.has(botId),
    getBot: lifecycle.getBot,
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
    getBot: lifecycle.getBot,
    isClosed: lifecycle.isClosed,
    isDeleting: (botId) => lifecycle.deleting.has(botId),
    backgroundMaintenance,
    scheduleMaintenance: (botId, opts) => maintenance.schedule(botId, opts),
    trackPreparation: lifecycle.trackPreparation,
    version: lifecycle.version,
    changed: lifecycle.changed,
    structural: lifecycle.structural,
    notifyTurnFollowers: lifecycle.notifyTurnFollowers,
    rosterChanged: lifecycle.rosterChanged,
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
    assertOpen: lifecycle.assertOpen,
    getBot: lifecycle.getBot,
    requireBot: lifecycle.requireBot,
    cwdFor: workspaceFiles.cwdFor,
    effectiveOsUserFor: launchPolicy.effectiveOsUserFor,
    mergedEnvFor: launchPolicy.mergedEnvFor,
    redactText: turnEngine.redactText,
    runOneShotPrompt: turnEngine.runOneShotPrompt,
    deliverToGroup: (roomId, input) => nativeGroups.deliverRoutine(roomId, input),
    onDelivered: (botId) => lifecycle.structural(botId),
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
    rotateBotLifetime: lifecycle.rotateBotLifetime,
    invalidateBotLifetime: lifecycle.invalidateBotLifetime,
    mcpServersFor,
    availableBot: lifecycle.availableBot,
    requireBot: lifecycle.requireBot,
    assertOpen: lifecycle.assertOpen,
    activity: turnEngine.activity,
    active: turnEngine.active,
    finish: turnEngine.finish,
    deleting: lifecycle.deleting,
    preparations: lifecycle.preparations,
    rosterChanged: lifecycle.rosterChanged,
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
    assertOpen: lifecycle.assertOpen,
    getBot: lifecycle.getBot,
    requireBot: lifecycle.requireBot,
    version: lifecycle.version,
    changed: lifecycle.changed,
    structural: lifecycle.structural,
    rosterChanged: lifecycle.rosterChanged,
  });

  const nativeExperience = createNativeExperienceHandler({
    store,
    requireBot: lifecycle.requireBot,
    isBusy: (botId) => turnEngine.active(botId) !== undefined,
    runRoutineNow: nativeRoutines.startTrial,
    routineResults: nativeRoutines.routineResults,
    routineOutput: nativeRoutines.routineOutput,
    modelProviders: async (botId) => (await modelCatalog.modelOptions(botId)).providers,
    now: clock,
  });

  const startTargets: HarnessRuntimeStartTargets = {
    reportInterruptedGroups: () => nativeGroups.reportInterrupted(),
    finishPendingDeletions: () => botManager.finishPendingDeletions(),
    startSubmissions: () => submissions.start(),
  };

  const closeTargets: HarnessRuntimeCloseTargets = {
    unwatchApprovals: () => turnEngine.unwatchApprovals(),
    abortMaintenance: () => maintenance.abortAll(),
    clearProbeCache: () => modelCatalog.clearProbeCache(),
    closeVault: () => nativeVault.close(),
    closeGroups: () => nativeGroups.close(),
    stopActiveTurns: () => {
      for (const bot of store.managedBots.listManagedBots()) {
        const turn = turnEngine.active(bot.id);
        if (turn) turnEngine.finish(turn, "interrupted", "The harness runtime closed.");
        // A turn still waiting to be saved gets one last try.
        else if (lifecycle.getBot(bot.id)) turnEngine.saveOutcome(bot.id);
      }
    },
    stopRoutines: () => nativeRoutines.stop(),
    closeCoordinator: () => coordinator.close(),
    closeGroupCoordinator: () => groupCoordinator.close(),
    drivers: registered,
    clearAclCache: () => workspaceFiles.clearAclCache(),
  };

  return {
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
  };
}
