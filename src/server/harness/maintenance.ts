import type { ManagedBotRecord } from "../../shared/harness.js";
import {
  pruningDue,
  REVIEW_TRANSCRIPT_CHARS,
  reviewLine,
  runLearningReview,
  runPruningConsolidation,
  type InvokeModel,
} from "../memory-learning.js";
import type { MaintenanceCursors } from "../store-sessions.js";
import type { Store } from "../store.js";
import type { HarnessDriver } from "./driver.js";
import type { StageLogger } from "./runtime-log.js";
import {
  CHECKPOINT_INPUT_CHARS,
  CHECKPOINT_MIN_NEW_MESSAGES,
  checkpointLineLength,
  cleanCheckpoint,
  nextBatch,
  toTranscriptLines,
  updateCheckpointSummary,
} from "./session-context.js";

export interface MaintenanceTask {
  controller: AbortController;
  promise: Promise<void>;
}

export const DEFAULT_MAINTENANCE_PASS_TIMEOUT_MS = 5 * 60_000;
/** Unreadable answers in a row before a batch is given up on, so it cannot block the rest. */
const REVIEW_ATTEMPTS = 3;
/** Batches one pass works through, so a backlog clears without one pass running for ever. */
const BATCHES_PER_PASS = 3;
/** An assistant first reviewed with a long history starts this far behind its newest message. */
const FIRST_REVIEW_MESSAGES = 40;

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
    if (parentSignal.aborted || isClosed() || isDeleting(botId)) return false;
    // Asked before every call: the call before this one may have used up the month.
    if (store.usage.backgroundPaused(clock())) return false;
    const currentBot = getBot(botId);
    if (!currentBot) return false;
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
    const invokeModel: InvokeModel = async (prompt) => {
      const answer = await runOneShotPrompt(
        currentBot,
        "maintenance",
        prompt,
        passController.signal,
      );
      // An answer that arrives after the pass gave up must not move a cursor or save anything.
      passController.signal.throwIfAborted();
      return answer;
    };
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
      return true;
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
    return false;
  }

  /** Where each review has got to. The first look at an assistant records a starting place. */
  function cursorsFor(botId: string): MaintenanceCursors {
    const saved = store.sessions.maintenanceCursors(botId);
    const summarized = store.sessions.getSummary(botId)?.throughSeq ?? 0;
    if (saved) return { ...saved, checkpointSeq: Math.max(saved.checkpointSeq, summarized) };
    const start = Math.max(
      summarized,
      store.transcripts.seqBeforeNewest(botId, FIRST_REVIEW_MESSAGES),
    );
    const seeded = {
      learnedSeq: start,
      checkpointSeq: start,
      learningFailures: 0,
      checkpointFailures: 0,
    };
    store.sessions.saveMaintenanceCursors(botId, seeded);
    return seeded;
  }

  function dueReviews(botId: string, minimum: number) {
    const cursors = cursorsFor(botId);
    const due = (seq: number) => store.transcripts.countConversationAfter(botId, seq) >= minimum;
    const learning = due(cursors.learnedSeq);
    const checkpoint = due(cursors.checkpointSeq);
    return { cursors, learning, checkpoint };
  }

  /**
   * Reviews the oldest unreviewed batch. Both reviews read it in one call when they are at the same
   * place; one that fell behind catches up on its own first. Returns whether to go on.
   */
  async function reviewBatch(
    botId: string,
    minimum: number,
    forceFlush: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { cursors, learning, checkpoint } = dueReviews(botId, minimum);
    if (!learning && !checkpoint) return false;
    const { learnedSeq, checkpointSeq } = cursors;
    const from = Math.min(learning ? learnedSeq : Infinity, checkpoint ? checkpointSeq : Infinity);
    const learn = learning && learnedSeq === from;
    const summarize = checkpoint && checkpointSeq === from;
    const ahead = learn ? (summarize ? undefined : checkpointSeq) : learnedSeq;
    // Everyone who sees the assistant reads what is learned and summarized.
    const history = store.transcripts.forPrompt(botId);
    const batch = nextBatch(store.transcripts, botId, from, {
      ...(ahead !== undefined && ahead > from ? { upToSeq: ahead } : {}),
      budget: learn ? REVIEW_TRANSCRIPT_CHARS : CHECKPOINT_INPUT_CHARS,
      lineLength: learn
        ? (message) =>
            toTranscriptLines(history.readable([message])).reduce(
              (length, line) => length + reviewLine(line).length,
              0,
            )
        : checkpointLineLength,
    });
    const end = batch.at(-1)?.seq;
    if (end === undefined) return false;
    const lines = history.readable(batch);

    let learningError: string | undefined;
    let summarized = false;
    const answered = await runPass(
      botId,
      !learn
        ? "maintenance.checkpoint_summary"
        : summarize
          ? "maintenance.review"
          : "maintenance.learning_review",
      !learn
        ? "Background checkpoint summary"
        : summarize
          ? "Background review"
          : "Background learning review",
      signal,
      async (invokeModel) => {
        // A batch with nothing everyone may read is passed over without asking the model.
        if (!lines.length) {
          summarized = summarize;
          return;
        }
        if (!learn) {
          summarized = Boolean(
            await updateCheckpointSummary({
              botId,
              transcripts: store.transcripts,
              sessions: store.sessions,
              invokeModel,
              batch: lines,
              minMessages: 1,
              now: clock,
            }),
          );
          return;
        }
        const report = await runLearningReview(
          store.memory,
          botId,
          forceFlush ? `pre-rotation-${clock()}` : `checkpoint-${clock()}`,
          toTranscriptLines(lines),
          invokeModel,
          summarize ? { previous: store.sessions.getSummary(botId)?.summaryMarkdown } : undefined,
        );
        learningError = report.error;
        const summary = cleanCheckpoint(report.summary ?? "");
        if (summarize && summary) {
          store.sessions.saveSummary(botId, end, summary, clock());
          summarized = true;
        }
      },
    );
    // A call that failed or timed out leaves both cursors where they were.
    if (!answered || signal.aborted || isDeleting(botId)) return false;

    const next = { ...cursorsFor(botId) };
    let complete = true;
    const settle = (
      review: "learning" | "checkpoint",
      failure: string | undefined,
      stage: string,
    ) => {
      const seq = review === "learning" ? "learnedSeq" : "checkpointSeq";
      const failures = review === "learning" ? "learningFailures" : "checkpointFailures";
      if (failure === undefined) {
        next[seq] = end;
        next[failures] = 0;
        return;
      }
      complete = false;
      next[failures] += 1;
      const skip = next[failures] >= REVIEW_ATTEMPTS;
      if (skip) {
        next[seq] = end;
        next[failures] = 0;
      }
      logStage(
        "warn",
        { botId, stage, error: new Error(failure) },
        skip
          ? `The ${review} answer could not be read ${REVIEW_ATTEMPTS} times; those messages are skipped`
          : `The ${review} answer could not be read; it will be tried again`,
      );
    };
    if (learn) settle("learning", learningError, "maintenance.learning_review");
    if (summarize)
      settle(
        "checkpoint",
        summarized ? undefined : "The answer held no checkpoint.",
        "maintenance.checkpoint_summary",
      );
    store.sessions.saveMaintenanceCursors(botId, next);
    return complete;
  }

  function schedule(botId: string, { forceFlush = false }: { forceFlush?: boolean } = {}) {
    if (isClosed() || isDeleting(botId) || tasks.has(botId)) return;
    const bot = getBot(botId);
    if (!bot || !driverFor(bot)) return;
    // Nothing is lost: each review keeps its place and catches up when the limit resets.
    if (store.usage.backgroundPaused(clock())) return;

    const minimum = forceFlush ? 2 : CHECKPOINT_MIN_NEW_MESSAGES;
    const { learning, checkpoint } = dueReviews(botId, minimum);
    const shouldReview = learning || checkpoint;
    const memorySettings = store.memory.settings(botId);
    const activeMemoryCount =
      store.memory.listEntries(botId, "active").length +
      store.memory.listSkills(botId, "active").length;
    const shouldPrune = pruningDue(memorySettings, clock()) && activeMemoryCount > 1;
    if (!shouldReview && !shouldPrune) return;

    const controller = new AbortController();
    // Registered before the work starts, so a run that returns synchronously still deregisters.
    const task: MaintenanceTask = { controller, promise: Promise.resolve() };
    tasks.set(botId, task);
    task.promise = (async () => {
      try {
        if (!getBot(botId) || isClosed() || isDeleting(botId) || controller.signal.aborted) return;

        for (let batch = 0; shouldReview && batch < BATCHES_PER_PASS; batch++)
          if (!(await reviewBatch(botId, minimum, forceFlush, controller.signal))) break;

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
    /** Resolves when the bot's current pass, if any, has ended. */
    settled: (botId: string) => tasks.get(botId)?.promise ?? Promise.resolve(),
    cancelBot,
    abortAll,
  };
}

export type MaintenanceScheduler = ReturnType<typeof createMaintenanceScheduler>;
