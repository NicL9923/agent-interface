import type { GroupRoom, RoutineOutput, RoutineResult } from "../../shared/collaboration.js";
import { NotFound } from "../../shared/errors.js";
import { excerpt } from "../../shared/event-copy.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import { isSilentAnswer } from "../../shared/main-assistant.js";
import { formatCronDeliveryPrefix, type RoutineRunStatus } from "../../shared/routine-runs.js";
import type { FileRef, Routine, RuntimeEvent } from "../../shared/types.js";
import { roomLeaks } from "../collaboration.js";
import { managedRoutinePrompt } from "../main-assistant.js";
import { formatRoutineSchedule, parseNativeSchedule } from "../native-routine-schedule.js";
import { NativeScheduler } from "../scheduler.js";
import {
  assertValidRoutineBody,
  type NativeRoutine,
  type NativeTrial,
  type NativeRoutineRun,
} from "../store-native-routines.js";
import type { Store } from "../store.js";
import { filterHarnessEnv } from "./process-spawn.js";
import { runRoutineScript } from "./routine-script.js";

export interface NativeRoutinesServiceOptions {
  store: Store;
  runtimeId: string;
  assertOpen: () => void;
  getBot: (id: string) => ManagedBotRecord | undefined;
  requireBot: (id: string) => ManagedBotRecord;
  cwdFor: (bot: ManagedBotRecord) => Promise<string>;
  effectiveOsUserFor: (bot: Pick<ManagedBotRecord, "ownerOsUser" | "shared">) => string | undefined;
  mergedEnvFor: (
    bot: ManagedBotRecord,
    baseEnv: Record<string, string> | undefined,
    unset?: readonly string[],
  ) => Record<string, string> | undefined;
  redactText: (botId: string, text: string) => string;
  runOneShotPrompt: (
    bot: ManagedBotRecord,
    sessionKeyPrefix: string,
    promptText: string,
    signal: AbortSignal,
    modelOverride?: string | null,
    providerOverride?: string | null,
    onArtifacts?: (files: FileRef[]) => void,
  ) => Promise<string>;
  deliverToGroup: (
    roomId: string,
    input: { routineId: string; routineName: string; text: string; files?: FileRef[] },
  ) => void;
  onDelivered: (botId: string) => void;
}

export interface NativeRoutinesService {
  routines: (botId?: string) => Promise<Routine[]>;
  saveRoutine: (input: Omit<Routine, "id">, id?: string) => Promise<Routine>;
  deleteRoutine: (id: string, botId: string) => Promise<void>;
  setRoutineEnabled: (botId: string, routineId: string, enabled: boolean) => Promise<void>;
  stopRoutineRun: (botId: string, routineId: string) => Promise<boolean>;
  routineResults: (botId: string, routineId: string, sinceMs?: number) => Promise<RoutineResult[]>;
  routineOutput: (botId: string, routineId: string, resultId: string) => Promise<RoutineOutput>;
  runNow: (routineId: string) => Promise<NativeRoutineRun | undefined>;
  startTrial: (routineId: string, trial: NativeTrial) => void;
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
  function toRoutine(routine: NativeRoutine): Routine {
    const roomIds = store.nativeRoutines.getRooms(routine);
    const meta = store.nativeRoutines.getMeta(routine.id);
    return {
      id: routine.id,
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
      noAgent: routine.scriptCommand !== null && !routine.prompt.trim(),
      roomIds,
      running: routine.lastStatus === "running",
      nextRunAt: routine.nextRunAt ? new Date(routine.nextRunAt).toISOString() : undefined,
      lastRunAt: routine.lastRunAt ? new Date(routine.lastRunAt).toISOString() : undefined,
      lastStatus: routine.lastStatus ? mapRoutineRunStatus(routine.lastStatus) : undefined,
    };
  }

  const runArtifacts = new Map<string, FileRef[]>();

  async function runRoutinePrompt(
    routine: NativeRoutine,
    promptText: string,
    signal: AbortSignal,
    onArtifacts?: (files: FileRef[]) => void,
  ): Promise<string> {
    const bot = requireBot(routine.botId);
    const meta = store.nativeRoutines.getMeta(routine.id);
    const sections: string[] = [];
    if (meta.skills?.length) {
      sections.push(`Use these skills for this routine if applicable: ${meta.skills.join(", ")}.`);
    }
    if (meta.contextFrom?.length) {
      const snippets: string[] = [];
      for (const ref of meta.contextFrom) {
        const targetRoutineId = ref === "self" ? routine.id : ref;
        const latest = store.nativeRoutines.contextOutput(bot.id, targetRoutineId);
        if (latest) {
          snippets.push(
            `Previous run (${ref === "self" ? routine.name : targetRoutineId}):\n${latest.slice(0, 2000)}`,
          );
        }
      }
      if (snippets.length) sections.push(snippets.join("\n\n"));
    }
    sections.push(promptText);
    return runOneShotPrompt(
      bot,
      `routine-${routine.id}`,
      sections.join("\n\n"),
      signal,
      routine.modelOverride,
      meta.provider ?? null,
      onArtifacts,
    );
  }

  const scheduler = new NativeScheduler(store.nativeRoutines, {
    tickIntervalMs: 15_000,
    managedQuietHours: (routine) =>
      store.checkIns.isCheckIn(routine.botId, routine.id) ? { start: "22:00", end: "07:00" } : null,
    executeRun: async (routine, run, signal) => {
      const bot = requireBot(routine.botId);
      const cwd = await cwdFor(bot);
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
      const prompt = managedRoutinePrompt(store, routine) ?? routine.prompt;
      const promptText = scriptOutput
        ? `[Script output for routine "${routine.name}"]\n${scriptOutput}\n\n${prompt}`
        : prompt;
      try {
        return await runRoutinePrompt(routine, promptText, signal, (files) => {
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
      onDelivered(routine.botId);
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
      const sourcePresentation = presentationFor(routine.botId);
      const roomIds = store.nativeRoutines.getRooms(routine);
      for (const roomId of roomIds) {
        const room = store.nativeGroups.getRoom(roomId);
        if (!room || room.archivedAt !== undefined) continue;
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
        if (roomLeaks(sourcePresentation, groupRoom, presentationFor)) continue;
        deliverToGroup(roomId, {
          routineId: routine.id,
          routineName: routine.name,
          text: visibleText,
          ...(files?.length ? { files } : {}),
        });
      }
      return true;
    },
    onSettled: (routine, run) => {
      if (run.status === "completed" && !run.delivered) return;
      if (run.status !== "completed" && run.status !== "failed" && run.status !== "interrupted")
        return;
      const body =
        run.status === "completed"
          ? run.outputText
            ? excerpt(redactText(routine.botId, run.outputText), 240)
            : undefined
          : run.error
            ? redactText(routine.botId, run.error)
            : undefined;
      const event: RuntimeEvent = {
        id: `${runtimeId}:routine:${run.id}`,
        botId: routine.botId,
        routineId: routine.id,
        runId: run.id,
        kind: run.status,
        title: routine.name,
        body,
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

    async saveRoutine(input, id) {
      assertOpen();
      const bot = requireBot(input.botId);
      const schedule = parseNativeSchedule(input.schedule);
      const prompt = input.noAgent ? "" : (input.prompt ?? "");
      const scriptCommand = input.script?.trim() || null;
      assertValidRoutineBody({
        prompt,
        scriptCommand,
        skills: input.skills,
        noAgent: input.noAgent,
      });
      const defaultTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const timestamp = Date.now();
      if (id === undefined) {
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
          },
          timestamp,
          {
            rooms: roomIds,
            meta: {
              provider: input.provider ?? null,
              skills: input.skills,
              contextFrom: input.contextFrom ?? null,
            },
          },
        );
        return toRoutine(created);
      }
      const existing = store.nativeRoutines.get(id);
      if (!existing || existing.botId !== bot.id) throw new NotFound("Routine not found.");
      const prevMeta = store.nativeRoutines.getMeta(id);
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
        },
        timestamp,
        {
          rooms: roomIds,
          meta: {
            provider: input.provider !== undefined ? input.provider : prevMeta.provider,
            skills: input.skills !== undefined ? input.skills : prevMeta.skills,
            contextFrom: input.contextFrom !== undefined ? input.contextFrom : prevMeta.contextFrom,
          },
        },
      );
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

    async routineResults(botId, routineId, sinceMs) {
      const bot = requireBot(botId);
      const existing = store.nativeRoutines.get(routineId);
      if (!existing || existing.botId !== bot.id) throw new NotFound("Routine not found.");
      return store.nativeRoutines.listRuns(routineId, sinceMs).map((run) => ({
        id: run.id,
        title: existing.name,
        startedAt: new Date(run.startedAt).toISOString(),
        finishedAt: run.finishedAt ? new Date(run.finishedAt).toISOString() : undefined,
        status: mapRoutineRunStatus(run.status),
        ...(run.status === "suppressed" && {
          skipReason: run.skipReason ?? "Delivery was suppressed.",
          nextRunAt:
            existing.nextRunAt !== null ? new Date(existing.nextRunAt).toISOString() : undefined,
        }),
        preview: run.outputText ? excerpt(run.outputText) : undefined,
        previewOnly: false,
        error: run.error ?? undefined,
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

    start() {
      scheduler.start();
    },

    stop() {
      runArtifacts.clear();
      return scheduler.stop();
    },
  };
}
