import type { ManagedBotRecord } from "../../shared/harness.js";
import {
  pruningDue,
  runLearningReview,
  runPruningConsolidation,
  type InvokeModel,
} from "../memory-learning.js";
import type { Store } from "../store.js";
import type { HarnessDriver } from "./driver.js";
import type { StageLogger } from "./runtime-log.js";
import {
  CHECKPOINT_MIN_NEW_MESSAGES,
  countNewConversationalMessages,
  transcriptLinesSince,
  updateCheckpointSummary,
} from "./session-context.js";

export interface MaintenanceTask {
  controller: AbortController;
  promise: Promise<void>;
}

export const DEFAULT_MAINTENANCE_PASS_TIMEOUT_MS = 5 * 60_000;

export interface MaintenanceSchedulerOptions {
  store: Store;
  clock: () => number;
  isClosed: () => boolean;
  isDeleting: (botId: string) => boolean;
  getBot: (botId: string) => ManagedBotRecord | undefined;
  driverFor: (bot: ManagedBotRecord) => HarnessDriver | undefined;
  runOneShotPrompt: (
    bot: ManagedBotRecord,
    sessionKeyPrefix: string,
    promptText: string,
    signal: AbortSignal,
  ) => Promise<string>;
  logStage: StageLogger;
  /** Per-pass timeout (ms) for learning review, checkpoint summary, and pruning. Default 5 minutes. */
  passTimeoutMs?: number;
}

/**
 * Coordinates per-bot background learning review, checkpoint summarization, and memory pruning.
 * At most one maintenance pass runs per bot at a time; deleteBot and runtime close abort and await it.
 */
export function createMaintenanceScheduler({
  store,
  clock,
  isClosed,
  isDeleting,
  getBot,
  driverFor,
  runOneShotPrompt,
  logStage,
  passTimeoutMs = DEFAULT_MAINTENANCE_PASS_TIMEOUT_MS,
}: MaintenanceSchedulerOptions) {
  const tasks = new Map<string, MaintenanceTask>();

  async function runPass(
    botId: string,
    stage: string,
    label: string,
    parentSignal: AbortSignal,
    work: (invokeModel: InvokeModel) => Promise<unknown>,
  ) {
    if (parentSignal.aborted || isClosed() || isDeleting(botId)) return;
    const currentBot = getBot(botId);
    if (!currentBot) return;
    const passController = new AbortController();
    const onParentAbort = () => passController.abort(parentSignal.reason);
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
    const timer =
      Number.isFinite(passTimeoutMs) && passTimeoutMs > 0
        ? setTimeout(() => {
            passController.abort(new Error(`${label} timed out after ${passTimeoutMs}ms`));
          }, passTimeoutMs)
        : undefined;
    timer?.unref?.();
    const invokeModel: InvokeModel = (prompt) =>
      runOneShotPrompt(currentBot, "maintenance", prompt, passController.signal);
    const aborted = new Promise<never>((_, reject) => {
      const rejectAbort = () => {
        reject(
          passController.signal.reason instanceof Error
            ? passController.signal.reason
            : new Error(`${label} aborted`),
        );
      };
      if (passController.signal.aborted) {
        rejectAbort();
        return;
      }
      passController.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    aborted.catch(() => {});
    const passPromise = Promise.resolve().then(() => work(invokeModel));
    try {
      await Promise.race([passPromise, aborted]);
    } catch (error: unknown) {
      // Suppress late rejection from a pass that already timed out or aborted.
      passPromise.catch(() => {});
      if (!parentSignal.aborted) {
        logStage("warn", { botId, stage, error }, `${label} failed`);
      }
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }

  function schedule(botId: string, { forceFlush = false }: { forceFlush?: boolean } = {}) {
    if (isClosed() || isDeleting(botId) || tasks.has(botId)) return;
    const bot = getBot(botId);
    if (!bot || !driverFor(bot)) return;

    const existingSummary = store.sessions.getSummary(botId);
    const afterSeq = existingSummary?.throughSeq ?? 0;
    const newMessageCount = countNewConversationalMessages(store.transcripts, botId, afterSeq);
    const shouldCheckpointAndLearn = forceFlush
      ? newMessageCount >= 2
      : newMessageCount >= CHECKPOINT_MIN_NEW_MESSAGES;
    const memorySettings = store.memory.settings(botId);
    const activeMemoryCount =
      store.memory.listEntries(botId, "active").length +
      store.memory.listSkills(botId, "active").length;
    const shouldPrune = pruningDue(memorySettings, clock()) && activeMemoryCount > 1;
    if (!shouldCheckpointAndLearn && !shouldPrune) return;

    const controller = new AbortController();
    // Registered before the work starts, so a run that returns synchronously still deregisters.
    const task: MaintenanceTask = { controller, promise: Promise.resolve() };
    tasks.set(botId, task);
    task.promise = (async () => {
      try {
        if (!getBot(botId) || isClosed() || isDeleting(botId) || controller.signal.aborted) return;

        if (shouldCheckpointAndLearn && !controller.signal.aborted) {
          const lines = transcriptLinesSince(store.transcripts, botId, afterSeq);
          if (lines.length >= 2) {
            await runPass(
              botId,
              "maintenance.learning_review",
              "Background learning review",
              controller.signal,
              (invokeModel) =>
                runLearningReview(
                  store.memory,
                  botId,
                  forceFlush ? `pre-rotation-${clock()}` : `checkpoint-${clock()}`,
                  lines,
                  invokeModel,
                ),
            );
          }
          await runPass(
            botId,
            "maintenance.checkpoint_summary",
            "Background checkpoint summary",
            controller.signal,
            (invokeModel) =>
              updateCheckpointSummary({
                botId,
                transcripts: store.transcripts,
                sessions: store.sessions,
                invokeModel,
                minMessages: 2,
                now: clock,
              }),
          );
        }

        if (shouldPrune) {
          await runPass(
            botId,
            "maintenance.pruning_consolidation",
            "Background pruning consolidation",
            controller.signal,
            (invokeModel) =>
              runPruningConsolidation(store.memory, botId, invokeModel, { now: clock() }),
          );
        }
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          logStage(
            "warn",
            { botId, stage: "maintenance.run", error },
            "Background maintenance pass failed",
          );
        }
      } finally {
        if (tasks.get(botId) === task) tasks.delete(botId);
      }
    })();
  }

  function cancelBot(botId: string): Promise<void> | undefined {
    const task = tasks.get(botId);
    task?.controller.abort();
    return task?.promise.catch((error: unknown) => {
      logStage(
        "warn",
        { botId, stage: "maintenance.cancel", error },
        "Background maintenance failed while cancelling for bot",
      );
    });
  }

  function abortAll(): Promise<void>[] {
    for (const { controller } of tasks.values()) controller.abort();
    return [...tasks.values()].map(({ promise }) => promise);
  }

  return {
    schedule,
    cancelBot,
    abortAll,
  };
}

export type MaintenanceScheduler = ReturnType<typeof createMaintenanceScheduler>;
