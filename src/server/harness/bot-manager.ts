import { randomUUID } from "node:crypto";
import { Conflict, InvalidInput, assistantNameMessage } from "../../shared/errors.js";
import {
  credentialSourceOf,
  type ManagedBotRecord,
  type CredentialRecord,
  type NativeHarnessKind,
} from "../../shared/harness.js";
import {
  type Activity,
  type Bot,
  type BotInput,
  type Skill,
  botIdFor,
  validBotId,
} from "../../shared/types.js";
import { assertCredentialPolicy } from "../credential-policy.js";
import { googleServicesFor } from "../google/connections.js";
import type { Store } from "../store.js";
import type { RosterBot } from "../store-bots.js";
import {
  normalizeHarnessId,
  type HarnessDriver,
  type HarnessDriverId,
  type HarnessMcpServerSpec,
} from "./driver.js";
import type { createLaunchPolicy } from "./launch-policy.js";
import type { MaintenanceScheduler } from "./maintenance.js";
import type { createModelCatalog } from "./model-catalog.js";
import type { NativeVaultService } from "./native-vault.js";
import type { StageLogger } from "./runtime-log.js";
import type { HarnessSessionCoordinator } from "./session-coordinator.js";
import type { ActiveTurn, GroupTurn, Outcome } from "./turn-engine.js";
import type { createWorkspaceFileStore } from "./workspace-files.js";

type LaunchPolicy = ReturnType<typeof createLaunchPolicy>;
type ModelCatalogService = ReturnType<typeof createModelCatalog>;
type WorkspaceFileStore = ReturnType<typeof createWorkspaceFileStore>;

export type ManagedBotInput = BotInput & {
  /** Server-owned provisioning fields. The public HTTP bot payload does not supply them. */
  credentialId?: string;
  ownerId?: string;
  ownerOsUser?: string;
};

export interface BotManagerOptions {
  store: Store;
  drivers: Partial<Record<HarnessDriverId, HarnessDriver>>;
  registered: HarnessDriver[];
  launchPolicy: LaunchPolicy;
  modelCatalog: ModelCatalogService;
  coordinator: HarnessSessionCoordinator<ActiveTurn>;
  groupCoordinator: HarnessSessionCoordinator<GroupTurn>;
  workspaceFiles: WorkspaceFileStore;
  nativeVault: NativeVaultService;
  maintenance: MaintenanceScheduler;
  stopBotRoutines: (botId: string) => Promise<void>;
  rotateBotLifetime: (botId: string) => void;
  invalidateBotLifetime: (botId: string) => void;
  mcpServersFor: (bot: ManagedBotRecord) => HarnessMcpServerSpec[];
  availableBot: (bot: Pick<ManagedBotRecord, "id" | "archivedAt">) => boolean;
  requireBot: (botId: string) => ManagedBotRecord;
  assertOpen: () => void;
  activity: (bot: RosterBot) => Activity;
  active: (botId: string) => ActiveTurn | undefined;
  finish: (turn: ActiveTurn, kind: Outcome, reason?: string, crashed?: boolean) => void;
  deleting: Set<string>;
  preparations: Map<string, Set<Promise<void>>>;
  rosterChanged: () => void;
  sharedOsUser?: string | undefined;
  logStage: StageLogger;
}

function retainedAccount(
  credential: CredentialRecord | undefined,
  harness: NativeHarnessKind,
  ownerId: string,
  shared: boolean,
) {
  if (!credential) return;
  try {
    assertCredentialPolicy(
      { harness, ownerId, ownerOsUser: credential.osUser ?? "", shared },
      credential,
    );
    return credential.id;
  } catch {
    return undefined;
  }
}

export function createBotManager({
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
  stopBotRoutines,
  rotateBotLifetime,
  invalidateBotLifetime,
  mcpServersFor,
  availableBot,
  requireBot,
  assertOpen,
  activity,
  active,
  finish,
  deleting,
  preparations,
  rosterChanged,
  sharedOsUser,
  logStage,
}: BotManagerOptions) {
  function credentialSummary(bot: ManagedBotRecord): Pick<Bot, "credential"> {
    const credential = bot.credentialId && store.managedBots.getCredential(bot.credentialId);
    if (!credential) return {};
    return {
      credential: {
        id: credential.id,
        label: credential.label,
        source: credentialSourceOf(credential),
        state: credential.lastState ?? "connected",
      },
    };
  }

  function rosterRow(bot: RosterBot): Bot {
    const preview = store.transcripts.latestPreview(bot.id);
    const harness = normalizeHarnessId(bot.harness);
    return {
      id: bot.id,
      name: bot.name,
      ...(harness !== undefined ? { harness } : {}),
      description: bot.description,
      model: bot.model,
      modelName: modelCatalog.modelNameFor(bot),
      ...(bot.provider ? { provider: bot.provider } : {}),
      shared: bot.shared,
      ...(bot.ownerId ? { ownerId: bot.ownerId } : {}),
      activity: activity(bot).state,
      sessionId: bot.id,
      ...(preview !== undefined
        ? {
            lastMessage: {
              text: preview.text,
              ...(preview.at !== undefined ? { at: preview.at } : {}),
            },
          }
        : {}),
    };
  }

  function configuredBot(bot: ManagedBotRecord, enabledSkills: string[]): Bot {
    return {
      ...rosterRow(bot),
      instructions: bot.instructions,
      enabledMcpServers: bot.enabledMcpServers,
      enabledSkills,
      enabledTools: bot.enabledTools,
    };
  }

  function detailRow(bot: ManagedBotRecord): Bot {
    return {
      ...configuredBot(bot, store.memory.activeSkillSlugs(bot.id)),
      availableMcpServers: mcpServersFor(bot).map(({ name }) => name),
      ...credentialSummary(bot),
      fallbacks: bot.fallbacks ?? null,
      ...launchPolicy.fallbackSummary(),
    };
  }

  async function listBots({ lean = false } = {}): Promise<Bot[]> {
    if (lean) return store.managedBots.listRosterBots().filter(availableBot).map(rosterRow);
    const bots = store.managedBots.listManagedBots().filter(availableBot);
    const skills = store.memory.activeSkillSlugsByBot(bots.map((bot) => bot.id));
    return bots.map((bot) => configuredBot(bot, skills.get(bot.id) ?? []));
  }

  async function botDetail(botId: string): Promise<Bot> {
    return detailRow(requireBot(botId));
  }

  async function saveBot(input: ManagedBotInput, id?: string): Promise<Bot> {
    assertOpen();
    const botId = id ?? botIdFor(input.name);
    if (!validBotId(botId)) throw new InvalidInput(assistantNameMessage, "assistant_name_invalid");
    const previous = id === undefined ? undefined : requireBot(id);
    if (
      id === undefined &&
      (store.managedBots.getManagedBot(botId) ||
        store.managedBots.hasPendingDeletion(botId) ||
        deleting.has(botId))
    )
      throw new Conflict("An assistant with this name already exists. Choose another name.");
    const driverId = normalizeHarnessId(input.harness ?? previous?.harness ?? registered[0]?.id);
    if (!driverId || !drivers[driverId])
      throw new InvalidInput("Choose a registered native harness.");
    const harness: NativeHarnessKind = driverId;
    const ownerId = input.shared
      ? ""
      : (input.ownerId ??
        store.presentations.presentation(botId).ownerId ??
        previous?.ownerId ??
        "");
    if (!input.shared && !ownerId)
      throw new InvalidInput("Choose an owner for this personal assistant.");
    // An existing assistant keeps its account while that account still serves the harness and
    // policy, so a save never moves its billing silently. Otherwise the best usable account is picked.
    const previousCredential = previous?.credentialId
      ? store.managedBots.getCredential(previous.credentialId)
      : undefined;
    const keptCredentialId = retainedAccount(previousCredential, harness, ownerId, input.shared);
    const credentialId =
      input.credentialId ??
      keptCredentialId ??
      launchPolicy.pickCredential({ harness, ownerId, shared: input.shared })?.id;
    const credential =
      credentialId === undefined ? undefined : store.managedBots.getCredential(credentialId);
    if (!credential)
      throw input.credentialId === undefined
        ? new Conflict(
            `Connect a ${drivers[driverId]?.displayName ?? driverId} account to use this harness.`,
            "credential_required",
          )
        : new InvalidInput("Choose a provider account that still exists.");
    const modelChanged = previous?.harness !== harness || previous?.model !== input.model;
    const inference = modelCatalog.clampInference(
      { harness, model: input.model },
      {
        reasoning: previous?.reasoning ?? "none",
        speed: previous?.speed ?? "normal",
      },
      modelChanged,
    );
    const allCredentials = store.managedBots.listCredentials();
    const sharingOrOwnerChanged =
      previous !== undefined && (input.shared !== previous.shared || ownerId !== previous.ownerId);
    const uniqueOwnerOsUsers = ownerId
      ? [
          ...new Set(
            allCredentials
              .filter((entry) => entry.ownerId === ownerId && entry.osUser)
              .map((entry) => entry.osUser!),
          ),
        ]
      : [];
    const inferredOwnerOsUser =
      !input.shared && uniqueOwnerOsUsers.length === 1 ? uniqueOwnerOsUsers[0] : "";
    const carryPreviousOsUser =
      !sharingOrOwnerChanged &&
      (credential.source === undefined || Boolean(sharedOsUser)) &&
      previous?.ownerOsUser &&
      previous.ownerOsUser !== sharedOsUser
        ? previous.ownerOsUser
        : "";
    const explicitOsUser = input.ownerOsUser?.trim() || "";
    // Only an account someone chose is stored. The configured shared and member accounts are
    // applied at launch, so turning isolation off leaves no assistant pointing at them.
    const resolvedOwnerOsUser = input.shared
      ? explicitOsUser || credential.osUser || carryPreviousOsUser || ""
      : explicitOsUser ||
        credential.osUser ||
        carryPreviousOsUser ||
        (credential.source === undefined || Boolean(sharedOsUser) ? inferredOwnerOsUser : "") ||
        "";
    if (!input.shared && sharedOsUser) {
      if (resolvedOwnerOsUser === sharedOsUser) {
        throw new InvalidInput(
          "Personal assistants cannot run under the shared household Unix account.",
        );
      }
      if (!resolvedOwnerOsUser && !launchPolicy.memberOsUser(ownerId)) {
        throw new InvalidInput(
          "This person has no Unix account of their own on the WildBots host yet. An administrator can add one.",
        );
      }
    }
    const fallbacks = input.fallbacks === undefined ? previous?.fallbacks : input.fallbacks;
    const next: ManagedBotRecord = {
      ...(fallbacks ? { fallbacks } : {}),
      id: botId,
      name: input.name,
      description: input.description ?? "",
      instructions: input.instructions,
      harness,
      model: input.model,
      provider:
        input.provider ??
        (harness !== previous?.harness ? credential.vendor : previous?.provider) ??
        credential.vendor ??
        "",
      reasoning: inference.reasoning,
      speed: inference.speed,
      ownerId,
      ownerOsUser: resolvedOwnerOsUser,
      shared: input.shared,
      credentialId: credential.id,
      enabledTools: input.enabledTools ?? previous?.enabledTools ?? [],
      enabledSkills: store.memory.activeSkillSlugs(botId),
      enabledMcpServers: input.enabledMcpServers ?? previous?.enabledMcpServers ?? [],
      createdAt: previous?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    };
    if (!previous && input.enabledMcpServers === undefined)
      next.enabledMcpServers = mcpServersFor(next).map(({ name }) => name);
    launchPolicy.credentialFor(next);
    if (
      harness === "opencode" &&
      (next.provider !== "openrouter" || credential.vendor !== "openrouter")
    )
      throw new InvalidInput("Choose OpenRouter for OpenCode.");
    if (input.fallbacks !== undefined || sharingOrOwnerChanged)
      launchPolicy.validateFallbacks(next);
    const audienceChanges =
      previous &&
      (next.ownerId !== previous.ownerId ||
        next.ownerOsUser !== previous.ownerOsUser ||
        next.shared !== previous.shared);
    if (audienceChanges && active(botId))
      throw new Conflict(
        "Wait for the current reply to finish before changing its owner or sharing.",
      );
    // A routine's result lands in this assistant's chat, and it may hold the owner's mail.
    if (
      audienceChanges &&
      !previous.shared &&
      googleServicesFor(store, previous.ownerId).length &&
      store.nativeRoutines.list(botId).some((routine) => routine.lastStatus === "running")
    )
      throw new Conflict(
        "Wait for the routine that is running to finish before changing its owner or sharing.",
      );
    const saved = store.transaction(() => {
      const persisted = store.managedBots.upsertManagedBot(next);
      if (input.enabledSkills !== undefined) {
        store.memory.setActiveSkills(persisted.id, input.enabledSkills, "human");
      }
      return store.managedBots.getManagedBot(persisted.id) ?? persisted;
    });
    if (!previous) rotateBotLifetime(saved.id);
    if (audienceChanges) {
      await coordinator.retireSession(botId).catch((error: unknown) => {
        logStage(
          "warn",
          { botId, stage: "session.retire", error },
          "Failed to retire session after sharing or owner change",
        );
      });
    } else if (
      previous &&
      !active(botId) &&
      (previous.credentialId !== saved.credentialId ||
        previous.harness !== saved.harness ||
        previous.model !== saved.model)
    ) {
      // A warm idle session still runs the old account or model. Retire it now rather than hold
      // the old process until the next turn notices its fingerprint changed.
      void coordinator.retireSession(botId).catch((error: unknown) => {
        logStage(
          "warn",
          { botId, stage: "session.retire", error },
          "Failed to retire idle session after assistant config change",
        );
      });
    }
    rosterChanged();
    return detailRow(saved);
  }

  const pendingCleanup = new Map<string, Promise<void>>();

  async function finishPendingDeletions(): Promise<void> {
    for (const entry of store.managedBots.listPendingDeletions()) {
      if (deleting.has(entry.id)) continue;
      deleting.add(entry.id);
      const task = (async () => {
        try {
          await workspaceFiles.removeBotFiles(entry.id);
          store.managedBots.clearPendingDeletion(entry.id);
          rosterChanged();
        } catch (error) {
          logStage(
            "warn",
            { botId: entry.id, stage: "bot.delete.files", error },
            "Pending assistant file cleanup failed; ID remains reserved for retry",
          );
        }
      })();
      pendingCleanup.set(entry.id, task);
      try {
        await task;
      } finally {
        if (pendingCleanup.get(entry.id) === task) pendingCleanup.delete(entry.id);
        deleting.delete(entry.id);
      }
    }
  }

  async function deleteBot(id: string): Promise<void> {
    assertOpen();
    if (store.managedBots.hasPendingDeletion(id)) {
      const inflight = pendingCleanup.get(id);
      if (inflight) {
        await inflight.catch(() => undefined);
        if (!store.managedBots.hasPendingDeletion(id)) {
          rosterChanged();
          return;
        }
      }
      if (deleting.has(id)) {
        throw new Conflict("This assistant is still being deleted. Try again shortly.");
      }
      deleting.add(id);
      const task = (async () => {
        await workspaceFiles.removeBotFiles(id);
        store.managedBots.clearPendingDeletion(id);
        rosterChanged();
      })();
      pendingCleanup.set(id, task);
      try {
        await task;
      } finally {
        if (pendingCleanup.get(id) === task) pendingCleanup.delete(id);
        deleting.delete(id);
      }
      return;
    }
    requireBot(id);
    deleting.add(id);
    let committed = false;
    try {
      nativeVault.cancelPending(id);
      const current = active(id);
      if (current) {
        current.stopping = true;
        finish(current, "interrupted");
      }
      // Maintenance writes memory and checkpoint rows. Stop it and any routine runs before deletion commits.
      await Promise.all([
        coordinator.closeBot(id),
        groupCoordinator.closeMatching((key) => key.endsWith(`:${id}`)),
        maintenance.cancelBot(id),
        stopBotRoutines(id),
      ]);
      const pending = preparations.get(id);
      if (pending) await Promise.all([...pending]);
      // Commit DB removal and the ID reservation atomically before touching workspace files so a DB
      // failure leaves the assistant, its records, and its uploads intact.
      const generation = randomUUID();
      committed = store.deleteBotAtomically(id, generation);
      if (committed) {
        invalidateBotLifetime(id);
        await workspaceFiles.removeBotFiles(id);
        store.managedBots.clearPendingDeletion(id);
      }
    } finally {
      deleting.delete(id);
      if (committed) rosterChanged();
    }
  }

  async function skills(botId: string): Promise<Skill[]> {
    const bot = requireBot(botId);
    return store.memory
      .listSkills(bot.id)
      .filter((skill) => skill.status !== "pending_review")
      .map((skill) => ({
        id: skill.slug,
        name: skill.title || skill.slug,
        description: skill.description,
        enabled: skill.status === "active",
      }));
  }

  async function setSkills(botId: string, ids: string[]): Promise<void> {
    assertOpen();
    const bot = requireBot(botId);
    store.memory.setActiveSkills(bot.id, ids, "human");
    rosterChanged();
  }

  /**
   * After a provider account signs out, changes key, or is deleted: retires the idle warm direct
   * and group sessions that still run on it, and bumps its revision so active sessions rotate on
   * their next turn instead of reusing pre-revocation auth.
   */
  async function retireCredentialSessions(credentialId: string): Promise<void> {
    launchPolicy.bumpCredentialRevision(credentialId);
    const bots = store.managedBots.botsUsingCredential(credentialId);
    const botIds = new Set(bots.map((bot) => bot.id));
    await Promise.allSettled([
      ...bots.filter((bot) => !active(bot.id)).map((bot) => coordinator.retireSession(bot.id)),
      ...(botIds.size
        ? [
            groupCoordinator.retireIdleMatching((key) => {
              const suffix = key.slice(key.lastIndexOf(":") + 1);
              return botIds.has(suffix);
            }),
          ]
        : []),
    ]);
  }

  return {
    listBots,
    botDetail,
    saveBot,
    deleteBot,
    finishPendingDeletions,
    skills,
    setSkills,
    retireCredentialSessions,
  };
}
