import { safeError, type Log } from "./logging.js";
import { Cause, Effect, Exit, Fiber } from "effect";
import { TurnTimeoutError } from "./harness/turn-watchdog.js";
import { InvalidInput } from "../shared/errors.js";
import {
  fromPromise,
  makeManagedScope,
  withUnrefClock,
  type ManagedScope,
} from "./effect-support.js";
import { isInQuietHours } from "./native-routine-schedule.js";
import type {
  NativeRoutine,
  NativeTrial,
  NativeRoutineClaim,
  NativeRoutineRepository,
  NativeRoutineRun,
} from "./store-native-routines.js";

export { isInQuietHours, nextCronTime } from "./native-routine-schedule.js";

/** Punctuation and whitespace may wrap the marker. Any other text is an alert. */
export function isHeartbeatQuiet(outputText: string): boolean {
  return /^[\p{P}\s`]*HEARTBEAT_OK[\p{P}\s`]*$/u.test(outputText);
}

type MaybePromise<T> = T | Promise<T>;

export interface NativeSchedulerOptions {
  now?: (() => number) | undefined;
  tickIntervalMs?: number | undefined;
  /** Limit background work independently of interactive runs. */
  maxScheduledRuns?: number | undefined;
  retryDeliveries?: ((now: number) => void) | undefined;
  /** How late a routine that came due while the server was down may still start. Default 15 minutes. */
  startupGraceMs?: number | undefined;
  /** Maximum runtime for one routine execution before it is aborted to free the lock. Default 15 minutes. */
  maxRunMs?: number | undefined;
  /** Server-owned quiet hours for managed jobs, including schedules created before this policy. */
  managedQuietHours?: ((routine: NativeRoutine) => NativeRoutine["quietHours"]) | undefined;
  /** Returns false once a routine's assistant is closing or deleted so late admissions never start. */
  canRun?: ((routine: NativeRoutine) => boolean) | undefined;
  /** Dispatch routine.prompt or routine.scriptCommand through the configured runner. */
  executeRun(
    routine: NativeRoutine,
    run: NativeRoutineRun,
    signal: AbortSignal,
  ): MaybePromise<string>;
  /** Return false if nothing was delivered. Both chat and push go through this callback. */
  onDeliver(
    routine: NativeRoutine,
    run: NativeRoutineRun,
    outputText: string,
    signal: AbortSignal,
  ): MaybePromise<boolean | void>;
  /** Called after a run settles as completed, failed, interrupted, or missed. */
  onSettled?: (routine: NativeRoutine, run: NativeRoutineRun) => MaybePromise<void>;
  onError?: (error: unknown) => void;
  /** Where failures go without `onError`. Required, so none can bypass the redacting logger. */
  log: Log;
}

type ActiveRun = {
  botId: string;
  controller: AbortController;
  fiber: Fiber.Fiber<NativeRoutineRun | undefined, unknown>;
  finished: Promise<NativeRoutineRun | undefined>;
};

/** Thrown by `executeRun` when a run has nothing to do. The message is shown in the run history. */
export class RunSkipped extends Error {
  override readonly name = "RunSkipped";
}

/** How long a run's alert is still worth saving after it finished. */
const ANNOUNCE_WINDOW_MS = 24 * 60 * 60_000;

export class NativeScheduler {
  private readonly active = new Map<string, ActiveRun>();
  /** Writes of finished runs that failed. Left running, such a run would block its routine. */
  private readonly unsettled = new Map<string, () => Promise<unknown>>();
  private readonly announcing = new Set<string>();
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly maxScheduledRuns: number;
  lastSuccessfulPollAt?: number;
  private readonly startupGraceMs: number;
  private readonly maxRunMs: number;
  private pollScope?: ManagedScope | undefined;
  private stopped = false;

  constructor(
    private readonly repository: NativeRoutineRepository,
    private readonly options: NativeSchedulerOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.maxScheduledRuns = options.maxScheduledRuns ?? 2;
    if (!Number.isSafeInteger(this.maxScheduledRuns) || this.maxScheduledRuns < 1)
      throw new InvalidInput("Choose a positive scheduled run limit.");
    this.tickIntervalMs = options.tickIntervalMs ?? 1000;
    this.maxRunMs = options.maxRunMs ?? 15 * 60_000;
    this.startupGraceMs = options.startupGraceMs ?? 15 * 60_000;
    if (
      !Number.isInteger(this.tickIntervalMs) ||
      this.tickIntervalMs < 1 ||
      this.tickIntervalMs > 2_147_483_647
    )
      throw new InvalidInput("Choose a valid scheduler polling interval.");
    if (!Number.isInteger(this.maxRunMs) || this.maxRunMs < 1 || this.maxRunMs > 2_147_483_647)
      throw new InvalidInput("Choose a valid maximum routine runtime.");
  }

  /** Start one scheduler owner per database. Recovery runs before the first polling tick. */
  start(): void {
    if (this.pollScope && !this.pollScope.closed) return;
    if (this.active.size)
      throw new InvalidInput("Wait for active routine runs before starting the scheduler.");
    // A run a crash cut off alerts like any other failure. It may already have acted, so it never
    // runs again by itself.
    this.repository.recoverInterruptedRuns(this.now());
    // Includes any alert that could not be saved before the restart.
    void this.announcePending();
    this.stopped = false;
    const onError =
      this.options.onError ??
      ((error: unknown) => {
        this.options.log.error({ error: safeError(error) }, "Native routine scheduler tick failed");
      });
    const poll = (graceMs: number) => {
      void this.tick(graceMs).catch(onError);
    };
    const scope = makeManagedScope();
    this.pollScope = scope;
    scope.forkPeriodic(
      this.tickIntervalMs,
      Effect.sync(() => poll(this.tickIntervalMs)),
      { immediate: false, mode: "fixed", unref: true, onError },
    );
    // What came due while the server was down may still start. Later ticks allow one poll interval.
    poll(this.startupGraceMs);
  }

  async tick(graceMs = this.tickIntervalMs): Promise<void> {
    if (this.stopped) return;
    for (const retry of [...this.unsettled.values()]) await retry();
    if (this.stopped) return;
    const now = this.now();
    const { claims } = this.repository.claimDue(
      now,
      graceMs,
      (routine, at) => this.quietAt(routine, at),
      this.options.canRun,
      this.maxScheduledRuns,
    );
    this.lastSuccessfulPollAt = now;
    try {
      this.options.retryDeliveries?.(now);
    } catch (error) {
      this.report(error, "Could not retry routine deliveries");
    }
    // Missed runs, and any earlier alert that could not be saved.
    void this.announcePending();
    await Promise.all(claims.map((claim) => this.launch(claim)));
  }

  async runNow(routineId: string): Promise<NativeRoutineRun | undefined> {
    if (this.stopped) throw new InvalidInput("The native routine scheduler is stopped.");
    const existing = this.repository.get(routineId);
    if (existing && this.options.canRun && !this.options.canRun(existing))
      throw new InvalidInput("The assistant is being deleted.");
    return this.launch(this.repository.claimManual(routineId, this.now()));
  }

  /** Commit admission before returning so every retry, even during launch, sees this run. */
  startTrial(routineId: string, trial: NativeTrial): void {
    if (this.stopped) throw new InvalidInput("The native routine scheduler is stopped.");
    const existing = this.repository.get(routineId);
    if (existing && this.options.canRun && !this.options.canRun(existing))
      throw new InvalidInput("The assistant is being deleted.");
    const claim = this.repository.claimManual(routineId, this.now(), trial);
    void this.launch(claim).catch((error: unknown) => {
      void this.settle(claim.routine, claim.run.id, () =>
        this.repository.recordFailure(claim.run.id, this.now(), "Routine run did not complete."),
      );
      this.options.onError?.(error);
    });
  }

  stopRun(routineId: string): boolean {
    const active = this.active.get(routineId);
    if (!active || active.controller.signal.aborted) return false;
    active.controller.abort();
    return true;
  }

  /** Aborts and waits for all active or opening routine runs belonging to one assistant. */
  async stopBotRuns(botId: string): Promise<void> {
    const runs = [...this.active.values()].filter((run) => run.botId === botId);
    for (const run of runs) run.controller.abort();
    if (!runs.length) return;
    await Promise.allSettled(runs.map((run) => run.finished));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const scope = this.pollScope;
    this.pollScope = undefined;
    if (scope) await scope.close();
    const runs = [...this.active.values()];
    for (const { controller } of runs) controller.abort();
    if (!runs.length) return;
    const exits = await Effect.runPromise(Fiber.awaitAll(runs.map(({ fiber }) => fiber)));
    const failure = exits.find((exit) => Exit.isFailure(exit));
    if (failure && Exit.isFailure(failure)) throw Cause.squash(failure.cause);
  }

  private launch(claim: NativeRoutineClaim): Promise<NativeRoutineRun | undefined> {
    const controller = new AbortController();
    const work = Effect.scoped(this.executeEffect(claim, controller)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (this.active.get(claim.routine.id)?.controller === controller)
            this.active.delete(claim.routine.id);
        }),
      ),
    );
    // Defer execution by one microtask so callers holding the returned promise can observe
    // active state synchronously before fast synchronous executors settle.
    const fiber = Effect.runFork(
      Effect.promise(() => Promise.resolve()).pipe(Effect.andThen(work)),
    );
    const finished = Effect.runPromise(Fiber.join(fiber));
    this.active.set(claim.routine.id, { botId: claim.routine.botId, controller, fiber, finished });
    return finished;
  }

  private quietAt(routine: NativeRoutine, at: number): boolean {
    const hours = this.options.managedQuietHours?.(routine) ?? routine.quietHours;
    return hours !== null && isInQuietHours(hours, routine.timezone, at);
  }

  private report(error: unknown, message: string) {
    if (this.options.onError) this.options.onError(error);
    else this.options.log.error({ error: safeError(error) }, message);
  }

  /** Saves how a run ended, and tries again on a later tick if that cannot be written. */
  private async settle(
    routine: NativeRoutine,
    runId: string,
    write: () => NativeRoutineRun | undefined,
    announce = true,
  ): Promise<NativeRoutineRun | undefined> {
    let settled: NativeRoutineRun | undefined;
    try {
      settled = write();
    } catch (error) {
      this.unsettled.set(runId, () => this.settle(routine, runId, write, announce));
      this.report(error, "Could not save how a routine run ended");
      return undefined;
    }
    this.unsettled.delete(runId);
    if (announce) await this.notifySettled(routine, settled);
    return settled;
  }

  private async announcePending(): Promise<void> {
    try {
      for (const { routine, run } of this.repository.unannounced(this.now() - ANNOUNCE_WINDOW_MS))
        await this.notifySettled(routine, run);
    } catch (error) {
      this.report(error, "Could not read unsent routine alerts");
    }
  }

  private async notifySettled(
    routine: NativeRoutine,
    run: NativeRoutineRun | undefined,
  ): Promise<void> {
    if (!run || !this.options.onSettled || this.announcing.has(run.id)) return;
    this.announcing.add(run.id);
    try {
      await this.options.onSettled(routine, run);
      this.repository.announced(run.id);
    } catch (error) {
      this.report(error, "Native routine onSettled listener failed");
    } finally {
      this.announcing.delete(run.id);
    }
  }

  private executeEffect(
    { routine, run, dueAt, deferred }: NativeRoutineClaim,
    stopController: AbortController,
  ) {
    const stopSignal = stopController.signal;
    const { maxRunMs, now, options, repository, tickIntervalMs } = this;
    const quietAt = this.quietAt.bind(this);
    const settle = (write: () => NativeRoutineRun | undefined, announce?: boolean) =>
      Effect.promise(() => this.settle(routine, run.id, write, announce));
    return Effect.gen(function* () {
      let output: string | null = null;
      const timeoutController = new AbortController();
      yield* Effect.forkScoped(
        withUnrefClock(
          Effect.sleep(maxRunMs).pipe(
            Effect.andThen(
              Effect.sync(() => timeoutController.abort(new TurnTimeoutError("total", maxRunMs))),
            ),
          ),
        ),
        { startImmediately: true },
      );
      const signal = AbortSignal.any([stopSignal, timeoutController.signal]);
      const isQuietAt = (at: number) => quietAt(routine, at);
      const isQuietNow = () => isQuietAt(now());
      // Late only because the server was down, and quiet hours began meanwhile.
      const lostToQuiet = () =>
        !deferred && dueAt !== undefined && now() - dueAt > tickIntervalMs && !isQuietAt(dueAt);

      const outcome = yield* Effect.exit(
        fromPromise<
          | { kind: "deleted" }
          | { kind: "missed" }
          | { kind: "suppressed"; output: string | null; reason: string }
          | { kind: "completed"; output: string; delivered: boolean }
        >(async () => {
          signal.throwIfAborted();
          if (options.canRun && !options.canRun(routine)) {
            stopController.abort();
            signal.throwIfAborted();
          }
          if (!repository.isRunRunning(run.id)) return { kind: "deleted" };
          repository.assertRoutineGroupDeliveryAllowed(routine);
          if (isQuietNow())
            return lostToQuiet()
              ? { kind: "missed" }
              : { kind: "suppressed", output, reason: "Quiet hours prevented this run." };
          try {
            output = await options.executeRun(routine, run, signal);
          } catch (error) {
            if (error instanceof RunSkipped)
              return { kind: "suppressed", output, reason: error.message };
            throw error;
          }
          signal.throwIfAborted();
          if (isQuietNow())
            return { kind: "suppressed", output, reason: "Quiet hours started before delivery." };
          if (routine.kind === "heartbeat" && isHeartbeatQuiet(output))
            return { kind: "suppressed", output, reason: "The heartbeat found nothing to report." };
          // A bot deleted during execution no longer owns a running row or a delivery destination.
          if (!repository.isRunRunning(run.id)) return { kind: "deleted" };
          repository.assertRoutineGroupDeliveryAllowed(routine);
          const delivered = (await options.onDeliver(routine, run, output, signal)) !== false;
          if (!delivered) signal.throwIfAborted();
          return { kind: "completed", output, delivered };
        }),
      );

      if (Exit.isFailure(outcome)) {
        const error = Cause.squash(outcome.cause);
        return yield* settle(() =>
          stopSignal.aborted
            ? repository.recordInterrupted(run.id, now(), "Routine stopped.")
            : timeoutController.signal.aborted
              ? repository.recordFailure(run.id, now(), "Routine run timed out.", output)
              : repository.recordFailure(
                  run.id,
                  now(),
                  error instanceof Error ? error.message : String(error),
                  output,
                ),
        );
      }

      const { value } = outcome;
      if (value.kind === "deleted") return undefined;
      if (value.kind === "missed")
        return yield* settle(() =>
          repository.recordMissed(
            run.id,
            now(),
            "WildBots was not running when it was due, and quiet hours had started when it came back, so it did not run.",
          ),
        );
      if (value.kind === "suppressed")
        return yield* settle(
          () => repository.recordSuppressed(run.id, now(), value.output, value.reason),
          false,
        );
      return yield* settle(() =>
        repository.recordCompletion(run.id, now(), value.output, value.delivered),
      );
    });
  }
}
