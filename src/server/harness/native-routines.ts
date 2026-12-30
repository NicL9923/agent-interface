import type { GroupRoom, RoutineOutput, RoutineResult } from "../../shared/collaboration.js";
import { NotFound, RuntimeRefusal } from "../../shared/errors.js";
import { excerpt } from "../../shared/event-copy.js";
import type { UsageSource } from "../../shared/discovery.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import { isSilentAnswer } from "../../shared/main-assistant.js";
import { formatCronDeliveryPrefix, type RoutineRunStatus } from "../../shared/routine-runs.js";
import type { FileRef, Routine, RoutineSaveContext, RuntimeEvent } from "../../shared/types.js";
import { isMainAssistant, roomLeaks } from "../collaboration.js";
import { googleServicesFor } from "../google/connections.js";
import { safeError, type Log } from "../logging.js";
import { managedRoutineKind, managedRoutinePrompt, managedRunContext } from "../main-assistant.js";
import { formatRoutineSchedule, parseNativeSchedule } from "../native-routine-schedule.js";
import { NativeScheduler, RunSkipped, isInQuietHours } from "../scheduler.js";
import {
  assertValidRoutineBody,
  type NativeRoutine,
  type NativeTrial,
  type NativeRoutineRun,
  type RoutineRoomDelivery,
} from "../store-native-routines.js";
import type { Store } from "../store.js";
import { filterHarnessEnv } from "./process-spawn.js";
import { runRoutineScript } from "./routine-script.js";
import type { WorkAccess } from "./turn-engine.js";

export interface NativeRoutinesServiceOptions {
  maxScheduledRuns?: number | undefined;
  log: Log;
  store: Store;
  runtimeId: string;
  assertOpen: () => void;
  getBot: (id: string) => ManagedBotRecord | undefined;
  requireBot: (id: string) => ManagedBotRecord;
  cwdFor: (bot: ManagedBotRecord) => Promise<string>;
  effectiveOsUserFor: (
    bot: Pick<ManagedBotRecord, "ownerOsUser" | "shared" | "ownerId">,
  ) => string | undefined;
  mergedEnvFor: (
    bot: ManagedBotRecord,
    baseEnv: Record<string, string> | undefined,
    unset?: readonly string[],
  ) => Record<string, string> | undefined;
  redactText: (botId: string, text: string) => string;
  runOneShotPrompt: (
    bot: ManagedBotRecord,
    source: UsageSource,
    sessionKeyPrefix: string,
    promptText: string,
    signal: AbortSignal,
    modelOverride?: string | null,
    providerOverride?: string | null,
    onArtifacts?: (files: FileRef[]) => void,
    access?: WorkAccess,
  ) => Promise<string>;
  deliverToGroup: (
    roomId: string,
    input: {
      messageId: string;
      routineId: string;
      routineName: string;
      text: string;
      files?: FileRef[];
      mayAct: boolean;
    },
  ) => void;
  onDelivered: (botId: string) => void;
}

/** What a run reads once, as it starts. */
type RunStart = {
  meta: ReturnType<Store["nativeRoutines"]["getMeta"]>;
  rooms: string[];
};

export interface NativeRoutinesService {
  routines: (botId?: string) => Promise<Routine[]>;
  saveRoutine: (
    input: Omit<Routine, "id">,
    id?: string,
    context?: RoutineSaveContext,
  ) => Promise<Routine>;
  deleteRoutine: (id: string, botId: string) => Promise<void>;
  setRoutineEnabled: (botId: string, routineId: string, enabled: boolean) => Promise<void>;
  stopRoutineRun: (botId: string, routineId: string) => Promise<boolean>;
  stopBotRuns: (botId: string) => Promise<void>;
  routineResults: (botId: string, routineId: string, sinceMs?: number) => Promise<RoutineResult[]>;
  routineOutput: (botId: string, routineId: string, resultId: string) => Promise<RoutineOutput>;
  runNow: (routineId: string) => Promise<NativeRoutineRun | undefined>;
  startTrial: (routineId: string, trial: NativeTrial) => void;
  lastSuccessfulPollAt: () => number | undefined;
  start: () => void;
  stop: () => Promise<void>;
}

function mapRoutineRunStatus(status: NativeRoutineRun["status"]): RoutineRunStatus {
  if (status === "completed") return "succeeded";
  if (status === "suppressed") return "skipped";
  if (status === "interrupted") return "stopped";
  return status;
}

/**
 * Native routine management, execution, scheduling, and delivery backed by `store.nativeRoutines`
 * and `NativeScheduler`.
 */
export function createNativeRoutinesService({
  maxScheduledRuns,
  log,
  store,
  runtimeId,
  assertOpen,
  getBot,
  requireBot,
  cwdFor,
  effectiveOsUserFor,
  mergedEnvFor,
  redactText,
  runOneShotPrompt,
  deliverToGroup,
  onDelivered,
}: NativeRoutinesServiceOptions): NativeRoutinesService {
  /** The script runs on the server, so its routine always says who answers for it. */
  function scriptOwner(botId: string, authorId: string | undefined): string {
    const author = authorId ? store.accounts.getUser(authorId) : undefined;
    if (author) return `Last saved by ${author.name}.`;
    const bot = store.managedBots.getManagedBot(botId);
    const owner = bot && !bot.shared ? store.accounts.getUser(bot.ownerId) : undefined;
    return `${owner ? `${owner.name}'s` : "Shared"} assistant. Who added this script was not recorded.`;
  }

  function toRoutine(routine: NativeRoutine): Routine {
    const roomIds = store.nativeRoutines.getRooms(routine);
    const meta = store.nativeRoutines.getMeta(routine.id);
    return {
      id: routine.id,
      revision: routine.revision,
      botId: routine.botId,
      name: routine.name,
      prompt: routine.prompt,
      schedule: formatRoutineSchedule(routine),
      enabled: routine.enabled,
      model: routine.modelOverride,
      provider: meta.provider ?? null,
      ...(meta.skills?.length ? { skills: meta.skills } : {}),
      ...(meta.contextFrom?.length ? { contextFrom: meta.contextFrom } : {}),
      timezone: routine.timezone,
      quietHours: routine.quietHours,
      missedPolicy: routine.missedPolicy,
      script: routine.scriptCommand,
      ...(routine.scriptCommand
        ? { scriptOwner: scriptOwner(routine.botId, meta.scriptAuthorId) }
        : {}),
      noAgent: routine.scriptCommand !== null && !routine.prompt.trim(),
      roomIds,
      running: routine.lastStatus === "running",
      allowUnattendedActions: routine.allowUnattendedActions,
      ...(routine.nextRunAt ? { nextRunAt: new Date(routine.nextRunAt).toISOString() } : {}),
      ...(routine.lastRunAt ? { lastRunAt: new Date(routine.lastRunAt).toISOString() } : {}),
      ...(routine.lastStatus
        ? {
            lastStatus: mapRoutineRunStatus(
              routine.lastStatus === "suppressed" && store.nativeRoutines.lastRunMissed(routine)
                ? "missed"
                : routine.lastStatus,
            ),
          }
        : {}),
    };
  }

  const runArtifacts = new Map<string, FileRef[]>();
  /** Where each running run posts, decided when it started: what it may read depends on it. */
  const runRooms = new Map<string, string[]>();

  function failedRoomsOf(runId: string) {
    const failedRooms = store.nativeRoutines.roomFailures(runId);
    return failedRooms.length ? { failedRooms } : {};
  }

  async function runRoutinePrompt(
    routine: NativeRoutine,
    { meta, rooms }: RunStart,
    runId: string,
    promptText: string,
    signal: AbortSignal,
    onArtifacts?: (files: FileRef[]) => void,
  ): Promise<string> {
    const bot = requireBot(routine.botId);
    // A group chat reads what it is sent, so those runs never see the owner's Google account.
    const ownerOnly = bot.shared === false && Boolean(bot.ownerId) && !rooms.length;
    const markIfReading = () => {
      if (ownerOnly && googleServicesFor(store, bot.ownerId).length)
        store.nativeRoutines.markOwnerOnly(runId);
    };
    const sections: string[] = [];
    if (meta.skills?.length) {
      sections.push(`Use these skills for this routine if applicable: ${meta.skills.join(", ")}.`);
    }
    if (meta.contextFrom?.length) {
      const snippets: string[] = [];
      for (const ref of meta.contextFrom) {
        const targetRoutineId = ref === "self" ? routine.id : ref;
        const latest = store.nativeRoutines.contextOutput(bot.id, targetRoutineId);
        if (!latest) continue;
        // Nor what a run that could see it wrote. Building on that makes this run's output the same.
        if (latest.ownerOnly && !ownerOnly) continue;
        if (latest.ownerOnly) store.nativeRoutines.markOwnerOnly(runId);
        snippets.push(
          `Previous run (${ref === "self" ? routine.name : targetRoutineId}):\n${latest.text.slice(0, 2000)}`,
        );
      }
      if (snippets.length) sections.push(snippets.join("\n\n"));
    }
    sections.push(promptText);
    const kind = managedRoutineKind(store, routine);
    // Before the output is saved, and again after, since the owner may connect Google meanwhile.
    markIfReading();
    const output = await runOneShotPrompt(
      bot,
      kind === "morning-brief" ? "brief" : (kind ?? "routine"),
      `routine-${routine.id}`,
      sections.join("\n\n"),
      signal,
      routine.modelOverride,
      meta.provider ?? null,
      onArtifacts,
      {
        // What the run was claimed with, like its prompt. A change applies to the next run.
        mayAct: routine.allowUnattendedActions,
        ownerOnly,
      },
    );
    markIfReading();
    return output;
  }

  const presentationFor = (botId: string) => {
    const managed = getBot(botId);
    if (!managed) return undefined;
    const stored = store.presentations.presentation(botId);
    return {
      ...stored,
      shared: stored.shared ?? managed.shared,
      ownerId: stored.ownerId ?? (managed.ownerId || undefined),
    };
  };

  function postToRoom(delivery: RoutineRoomDelivery, now: number) {
    const roomPostTtlMs = 24 * 60 * 60_000;
    const { post, roomId, messageId, createdAt } = delivery;
    const { botId, routineId, privateOwner, ...message } = post;
    const room = store.nativeGroups.getRoom(roomId);
    const failed = (retry = false) =>
      store.nativeRoutines.settleRoomPost(delivery, now, {
        name: room?.name ?? "a deleted chat",
        retry,
      });
    const live = store.nativeRoutines.get(routineId);
    const source = presentationFor(botId);
    if (
      !live ||
      live.botId !== botId ||
      !store.nativeRoutines.getRooms(live).includes(roomId) ||
      !room ||
      room.archivedAt !== undefined ||
      !source ||
      isMainAssistant(store, botId) ||
      now - createdAt > roomPostTtlMs ||
      (privateOwner && (source.shared || source.ownerId !== privateOwner)) ||
      room.memberBotIds.some((id) => !presentationFor(id))
    )
      return failed();
    const groupRoom: GroupRoom = {
      room_id: room.id,
      name: room.name,
      members: room.memberBotIds.map((profile) => ({
        member_id: profile,
        profile,
        handle: profile,
        display_name: profile,
      })),
    };
    const leakCheck = {
      ...(source.shared !== undefined ? { shared: source.shared } : {}),
      ...(source.ownerId !== undefined ? { ownerId: source.ownerId } : {}),
    };
    const asPresentation = (id: string) => {
      const p = presentationFor(id);
      if (!p) return undefined;
      return {
        ...(p.shared !== undefined ? { shared: p.shared } : {}),
        ...(p.ownerId !== undefined ? { ownerId: p.ownerId } : {}),
      };
    };
    if (roomLeaks(leakCheck, groupRoom, asPresentation)) return failed();
    if (live.quietHours && isInQuietHours(live.quietHours, live.timezone, now)) {
      store.nativeRoutines.deferRoomPost(
        delivery,
        Math.min(now + 60_000, createdAt + roomPostTtlMs + 1),
      );
      return;
    }
    try {
      store.nativeRoutines.assertRoutineGroupDeliveryAllowed(live);
      deliverToGroup(roomId, {
        ...message,
        messageId,
        routineId,
        mayAct: message.mayAct && live.allowUnattendedActions,
      });
    } catch (error) {
      log.warn(
        { routineId, error: safeError(error) },
        "Could not post a routine result to a group chat",
      );
      return failed(!(error instanceof RuntimeRefusal));
    }
    store.nativeRoutines.settleRoomPost(delivery, now);
  }

  function deliverRoomPosts(deliveries: RoutineRoomDelivery[], now: number) {
    for (const delivery of deliveries) {
      try {
        postToRoom(delivery, now);
      } catch (error) {
        // Even saving the outcome can fail. The outbox still owns this message ID.
        log.warn({ error: safeError(error) }, "Could not settle a routine group chat post");
      }
    }
  }

  const scheduler = new NativeScheduler(store.nativeRoutines, {
    log,
    tickIntervalMs: 15_000,
    maxScheduledRuns,
    retryDeliveries: (now) => deliverRoomPosts(store.nativeRoutines.dueRoomPosts(now), now),
    canRun: (routine) => getBot(routine.botId) !== undefined,
    managedQuietHours: (routine) =>
      store.checkIns.isCheckIn(routine.botId, routine.id) ? { start: "22:00", end: "07:00" } : null,
    executeRun: async (routine, run, signal) => {
      signal.throwIfAborted();
      const bot = requireBot(routine.botId);
      // Read before anything is awaited, so a save during the run cannot change it.
      const start = {
        meta: store.nativeRoutines.getMeta(routine.id),
        rooms: store.nativeRoutines.getRooms(routine),
      };
      for (const id of runRooms.keys())
        if (!store.nativeRoutines.isRunRunning(id)) runRooms.delete(id);
      runRooms.set(run.id, start.rooms);
      const cwd = await cwdFor(bot);
      signal.throwIfAborted();
      requireBot(routine.botId);
      // Run now is a person asking, so only unattended runs stop at the monthly limit. Asked before
      // the script, which would otherwise act for a reply that never comes. A script on its own
      // uses no model.
      const paused =
        run.trigger !== "manual" &&
        (!routine.scriptCommand || routine.prompt.trim()) &&
        store.usage.backgroundPaused(Date.now());
      if (paused) throw new RunSkipped(paused);
      let scriptOutput = "";
      if (routine.scriptCommand) {
        // The script runs as the assistant's Unix account with only its integration environment.
        const output = await runRoutineScript({
          command: routine.scriptCommand,
          cwd,
          osUser: effectiveOsUserFor(bot),
          env: filterHarnessEnv(mergedEnvFor(bot, undefined)),
          signal,
          redact: (text) => redactText(bot.id, text),
        });
        scriptOutput = redactText(bot.id, output);
        if (!routine.prompt.trim()) return scriptOutput;
      }
      const managed = managedRoutinePrompt(store, routine);
      const prompt = managed
        ? `${managed}\n\n${managedRunContext(store, routine, {
            scheduled: run.trigger !== "manual",
            now: Date.now(),
          })}`
        : routine.prompt;
      const promptText = scriptOutput
        ? `[Script output for routine "${routine.name}"]\n${scriptOutput}\n\n${prompt}`
        : prompt;
      try {
        return await runRoutinePrompt(routine, start, run.id, promptText, signal, (files) => {
          if (files.length) {
            if (runArtifacts.size > 32) {
              for (const id of runArtifacts.keys()) {
                if (!store.nativeRoutines.isRunRunning(id)) runArtifacts.delete(id);
              }
            }
            runArtifacts.set(run.id, files);
          }
        });
      } catch (error) {
        runArtifacts.delete(run.id);
        throw error;
      }
    },
    onDeliver: async (routine, run, outputText) => {
      const files = runArtifacts.get(run.id);
      runArtifacts.delete(run.id);
      const trimmed = redactText(routine.botId, outputText).trim();
      const visibleText = !trimmed || isSilentAnswer(trimmed) ? "" : trimmed;
      if (!visibleText && !files?.length) return false;
      const at = new Date().toISOString();
      const prefix = formatCronDeliveryPrefix(routine.name);
      const text = visibleText ? `${prefix}\n\n${visibleText}` : prefix;
      // Save the assistant message and its original destinations together. A room
      // added since the run started must never receive output meant for a private chat.
      const live = store.nativeRoutines.get(routine.id);
      const stillChosen = new Set(live ? store.nativeRoutines.getRooms(live) : []);
      const roomIds = (runRooms.get(run.id) ?? []).filter((id) => stillChosen.has(id));
      runRooms.delete(run.id);
      const deliveries = store.transaction(() => {
        store.transcripts.appendMessages(
          routine.botId,
          [
            {
              id: `routine-run-${run.id}`,
              role: "assistant",
              text,
              ...(files?.length ? { files } : {}),
              createdAt: at,
              origin: {
                kind: "scheduled",
                visibility: "conversation",
                name: routine.name,
                title: routine.name,
                routineId: routine.id,
                runId: run.id,
              },
            },
          ],
          runtimeId,
        );
        const source = presentationFor(routine.botId);
        return store.nativeRoutines.queueRoomPosts(
          run.id,
          roomIds,
          {
            routineId: routine.id,
            botId: routine.botId,
            mayAct: routine.allowUnattendedActions,
            routineName: routine.name,
            text: visibleText,
            ...(source?.shared === false && source.ownerId !== undefined
              ? { privateOwner: source.ownerId }
              : {}),
            ...(files?.length ? { files } : {}),
          },
          Date.now(),
        );
      });
      onDelivered(routine.botId);
      deliverRoomPosts(deliveries, Date.now());
      return true;
    },
    onSettled: (routine, run) => {
      if (run.status === "completed" && !run.delivered) return;
      if (run.status === "running" || run.status === "suppressed") return;
      const failedRooms = store.nativeRoutines.roomFailures(run.id).length;
      const said =
        run.status === "completed"
          ? run.outputText
          : run.status === "missed"
            ? run.skipReason
            : run.error;
      // The count only: a recipient may not be able to open the room.
      const body = [
        failedRooms
          ? `Couldn't post to ${failedRooms === 1 ? "a group chat" : `${failedRooms} group chats`}.`
          : "",
        said ? redactText(routine.botId, said) : "",
      ]
        .filter(Boolean)
        .join(" ");
      const event: RuntimeEvent = {
        id: `${runtimeId}:routine:${run.id}`,
        botId: routine.botId,
        routineId: routine.id,
        runId: run.id,
        kind: run.status === "completed" || run.status === "failed" ? run.status : "interrupted",
        ...(run.status === "missed" && { missed: true }),
        title: routine.name,
        ...(body ? { body: excerpt(body, 240) } : {}),
        occurredAt: new Date(run.finishedAt ?? Date.now()).toISOString(),
      };
      store.events.recordEvents([event], store.events.cursor(runtimeId), runtimeId);
    },
  });

  return {
    async routines(botId) {
      if (botId !== undefined) {
        const bot = requireBot(botId);
        return store.nativeRoutines.list(bot.id).map(toRoutine);
      }
      return store.managedBots
        .listManagedBots()
        .filter(({ id }) => getBot(id))
        .flatMap(({ id }) => store.nativeRoutines.list(id).map(toRoutine));
    },

    async saveRoutine(input, id, context) {
      assertOpen();
      const bot = requireBot(input.botId);
      const schedule = parseNativeSchedule(input.schedule);
      const prompt = input.noAgent ? "" : (input.prompt ?? "");
      const existing = id === undefined ? undefined : store.nativeRoutines.get(id);
      if (id !== undefined && existing?.botId !== bot.id) throw new NotFound("Routine not found.");
      // Omitted means unchanged; null or an empty string removes the script.
      const scriptCommand =
        input.script === undefined
          ? (existing?.scriptCommand ?? null)
          : input.script?.trim() || null;
      const prevMeta = existing ? store.nativeRoutines.getMeta(existing.id) : {};
      const effectiveSkills = input.skills !== undefined ? input.skills : prevMeta.skills;
      assertValidRoutineBody({
        prompt,
        scriptCommand,
        ...(effectiveSkills !== undefined ? { skills: effectiveSkills } : {}),
        ...(input.noAgent !== undefined ? { noAgent: input.noAgent } : {}),
      });
      const defaultTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const timestamp = Date.now();
      if (id === undefined || !existing) {
        const roomIds = [...new Set(input.roomIds ?? [])];
        const created = store.nativeRoutines.create(
          {
            botId: bot.id,
            name: input.name.trim(),
            kind: schedule.kind,
            scheduleExpr: schedule.expression,
            timezone: input.timezone?.trim() || defaultTimezone,
            prompt,
            scriptCommand,
            modelOverride: input.model ?? null,
            enabled: input.enabled,
            missedPolicy: input.missedPolicy ?? "skip",
            quietHours: input.quietHours ?? null,
            deliverToGroupId: roomIds[0] ?? null,
            allowUnattendedActions: input.allowUnattendedActions ?? false,
          },
          timestamp,
          {
            rooms: roomIds,
            meta: {
              provider: input.provider ?? null,
              ...(effectiveSkills !== undefined ? { skills: effectiveSkills } : {}),
              contextFrom: input.contextFrom ?? null,
              ...(context?.scriptAuthorId !== undefined
                ? { scriptAuthorId: context.scriptAuthorId }
                : {}),
            },
            ...(context?.recipientIds !== undefined ? { recipientIds: context.recipientIds } : {}),
            ...(context?.createReceipt ? { createReceipt: context.createReceipt } : {}),
          },
        );
        if (context?.recipientIds !== undefined || context?.createReceipt)
          context.onAtomicCommit?.();
        return toRoutine(created);
      }
      const roomIds =
        input.roomIds !== undefined
          ? [...new Set(input.roomIds)]
          : store.nativeRoutines.getRooms(existing);
      const deliverToGroupId = roomIds[0] ?? null;
      const updated = store.nativeRoutines.update(
        id,
        bot.id,
        {
          name: input.name.trim(),
          kind: schedule.kind,
          scheduleExpr: schedule.expression,
          timezone:
            input.timezone === undefined
              ? existing.timezone
              : input.timezone?.trim() || defaultTimezone,
          prompt,
          scriptCommand,
          modelOverride: input.model !== undefined ? input.model : existing.modelOverride,
          enabled: input.enabled,
          missedPolicy:
            input.missedPolicy !== undefined && input.missedPolicy !== null
              ? input.missedPolicy
              : existing.missedPolicy,
          quietHours: input.quietHours !== undefined ? input.quietHours : existing.quietHours,
          deliverToGroupId,
          ...(input.allowUnattendedActions !== undefined
            ? { allowUnattendedActions: input.allowUnattendedActions }
            : {}),
        },
        timestamp,
        {
          rooms: roomIds,
          ...(input.revision !== undefined ? { expectedRevision: input.revision } : {}),
          ...(context?.revokeReaders !== undefined ? { revokeReaders: context.revokeReaders } : {}),
          meta: {
            provider: input.provider !== undefined ? input.provider : (prevMeta.provider ?? null),
            ...(effectiveSkills !== undefined ? { skills: effectiveSkills } : {}),
            ...(input.contextFrom !== undefined
              ? { contextFrom: input.contextFrom }
              : prevMeta.contextFrom !== undefined
                ? { contextFrom: prevMeta.contextFrom }
                : {}),
            ...((context?.scriptAuthorId ?? prevMeta.scriptAuthorId) !== undefined
              ? { scriptAuthorId: context?.scriptAuthorId ?? prevMeta.scriptAuthorId }
              : {}),
          },
          ...(context?.recipientIds !== undefined ? { recipientIds: context.recipientIds } : {}),
        },
      );
      if (context?.recipientIds !== undefined) context.onAtomicCommit?.();
      return toRoutine(updated);
    },

    async deleteRoutine(id, botId) {
      assertOpen();
      const bot = requireBot(botId);
      const existing = store.nativeRoutines.get(id);
      if (!existing || existing.botId !== bot.id) throw new NotFound("Routine not found.");
      scheduler.stopRun(id);
      store.nativeRoutines.delete(id, bot.id);
    },

    async setRoutineEnabled(botId, routineId, enabled) {
      assertOpen();
      const bot = requireBot(botId);
      store.nativeRoutines.setEnabled(routineId, bot.id, enabled, Date.now());
    },

    async stopRoutineRun(botId, routineId) {
      requireBot(botId);
      return scheduler.stopRun(routineId);
    },

    stopBotRuns(botId) {
      return scheduler.stopBotRuns(botId);
    },

    async routineResults(botId, routineId, sinceMs) {
      const bot = requireBot(botId);
      const existing = store.nativeRoutines.get(routineId);
      if (!existing || existing.botId !== bot.id) throw new NotFound("Routine not found.");
      return store.nativeRoutines.listRuns(routineId, sinceMs).map((run) => ({
        id: run.id,
        title: existing.name,
        startedAt: new Date(run.startedAt).toISOString(),
        ...(run.finishedAt ? { finishedAt: new Date(run.finishedAt).toISOString() } : {}),
        status: mapRoutineRunStatus(run.status),
        ...((run.status === "suppressed" || run.status === "missed") && {
          skipReason: run.skipReason ?? "Delivery was suppressed.",
          ...(existing.nextRunAt !== null
            ? { nextRunAt: new Date(existing.nextRunAt).toISOString() }
            : {}),
        }),
        ...(run.outputHead ? { preview: excerpt(run.outputHead) } : {}),
        previewOnly: false,
        ...failedRoomsOf(run.id),
        ...(run.error !== null ? { error: run.error } : {}),
      }));
    },

    async routineOutput(botId, routineId, resultId) {
      const bot = requireBot(botId);
      const existing = store.nativeRoutines.get(routineId);
      if (!existing || existing.botId !== bot.id) throw new NotFound("Routine not found.");
      const run = store.nativeRoutines.getRun(bot.id, routineId, resultId);
      if (!run) throw new NotFound("Routine output not found.");
      const text = run.outputText ?? run.error ?? "";
      const files = store.transcripts.getMessageFiles(bot.id, `routine-run-${run.id}`);
      return {
        messages:
          text || files?.length
            ? [
                {
                  id: `routine-output-${run.id}`,
                  role: "assistant",
                  text,
                  ...(files?.length ? { files } : {}),
                  createdAt: new Date(run.finishedAt ?? run.startedAt).toISOString(),
                },
              ]
            : [],
        previewOnly: false,
      };
    },

    runNow(routineId) {
      return scheduler.runNow(routineId);
    },
    startTrial(routineId, trial) {
      scheduler.startTrial(routineId, trial);
    },

    lastSuccessfulPollAt: () => scheduler.lastSuccessfulPollAt,
    start() {
      scheduler.start();
    },

    stop() {
      runArtifacts.clear();
      return scheduler.stop();
    },
  };
}
