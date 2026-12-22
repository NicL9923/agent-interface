import { Cause, Effect, Exit, Fiber } from "effect";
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
  now?: () => number;
  tickIntervalMs?: number;
  /** Maximum runtime for one routine execution before it is aborted to free the lock. Default 15 minutes. */
  maxRunMs?: number;
  /** Server-owned quiet hours for managed jobs, including schedules created before this policy. */
  managedQuietHours?: (routine: NativeRoutine) => NativeRoutine["quietHours"];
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
  /** Called after a run settles as completed, failed, or interrupted (not deleted or suppressed). */
  onSettled?: (routine: NativeRoutine, run: NativeRoutineRun) => MaybePromise<void>;
  onError?: (error: unknown) => void;
}

type ActiveRun = {
  controller: AbortController;
  fiber: Fiber.Fiber<NativeRoutineRun | undefined, unknown>;
  finished: Promise<NativeRoutineRun | undefined>;
};

export class NativeScheduler {
  private readonly active = new Map<string, ActiveRun>();
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly maxRunMs: number;
  private pollScope?: ManagedScope;
  private stopped = false;

  constructor(
    private readonly repository: NativeRoutineRepository,
    private readonly options: NativeSchedulerOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.tickIntervalMs = options.tickIntervalMs ?? 1000;
    this.maxRunMs = options.maxRunMs ?? 15 * 60_000;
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
    this.repository.recoverInterruptedRuns(this.now());
    this.stopped = false;
    const onError =
      this.options.onError ??
      ((error: unknown) => {
        console.error("Native routine scheduler tick failed", error);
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
    // At startup, only an occurrence due now is on time. Later ticks allow one poll interval.
    poll(0);
  }

  async tick(graceMs = this.tickIntervalMs): Promise<void> {
    if (this.stopped) return;
    const claims = this.repository.claimDue(this.now(), graceMs);
    await Promise.all(claims.map((claim) => this.launch(claim)));
  }

  async runNow(routineId: string): Promise<NativeRoutineRun | undefined> {
    if (this.stopped) throw new InvalidInput("The native routine scheduler is stopped.");
    return this.launch(this.repository.claimManual(routineId, this.now()));
  }

  /** Commit admission before returning so every retry, even during launch, sees this run. */
  startTrial(routineId: string, trial: NativeTrial): void {
    if (this.stopped) throw new InvalidInput("The native routine scheduler is stopped.");
    const claim = this.repository.claimManual(routineId, this.now(), trial);
    void this.launch(claim).catch((error: unknown) => {
      const settled = this.repository.recordFailure(
        claim.run.id,
        this.now(),
        "Routine run did not complete.",
      );
      void this.notifySettled(claim.routine, settled);
      this.options.onError?.(error);
    });
  }

  stopRun(routineId: string): boolean {
    const active = this.active.get(routineId);
    if (!active || active.controller.signal.aborted) return false;
    active.controller.abort();
    return true;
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
    const work = Effect.scoped(this.executeEffect(claim, controller.signal)).pipe(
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
    this.active.set(claim.routine.id, { controller, fiber, finished });
    return finished;
  }

  private async notifySettled(
    routine: NativeRoutine,
    run: NativeRoutineRun | undefined,
  ): Promise<void> {
    if (!run || !this.options.onSettled) return;
    try {
      await this.options.onSettled(routine, run);
    } catch (error) {
      if (this.options.onError) this.options.onError(error);
      else console.error("Native routine onSettled listener failed", error);
    }
  }

  private executeEffect({ routine, run }: NativeRoutineClaim, stopSignal: AbortSignal) {
    const { maxRunMs, now, options, repository } = this;
    const notifySettled = (settled: NativeRoutineRun | undefined) =>
      this.notifySettled(routine, settled);
    return Effect.gen(function* () {
      let output: string | null = null;
      const timeoutController = new AbortController();
      yield* Effect.forkScoped(
        withUnrefClock(
          Effect.sleep(maxRunMs).pipe(Effect.andThen(Effect.sync(() => timeoutController.abort()))),
        ),
        { startImmediately: true },
      );
      const signal = AbortSignal.any([stopSignal, timeoutController.signal]);
      const hours = options.managedQuietHours?.(routine) ?? routine.quietHours;
      const isQuietNow = () => hours !== null && isInQuietHours(hours, routine.timezone, now());

      const outcome = yield* Effect.exit(
        fromPromise<
          | { kind: "deleted" }
          | { kind: "suppressed"; output: string | null; reason: string }
          | { kind: "completed"; output: string; delivered: boolean }
        >(async () => {
          signal.throwIfAborted();
          if (!repository.isRunRunning(run.id)) return { kind: "deleted" };
          repository.assertRoutineGroupDeliveryAllowed(routine);
          if (isQuietNow())
            return { kind: "suppressed", output, reason: "Quiet hours prevented this run." };
          output = await options.executeRun(routine, run, signal);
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
        const settled = stopSignal.aborted
          ? repository.recordInterrupted(run.id, now(), "Routine stopped.")
          : timeoutController.signal.aborted
            ? repository.recordFailure(run.id, now(), "Routine run timed out.", output)
            : repository.recordFailure(
                run.id,
                now(),
                error instanceof Error ? error.message : String(error),
                output,
              );
        yield* Effect.promise(() => notifySettled(settled));
        return settled;
      }

      if (outcome.value.kind === "deleted") return undefined;
      if (outcome.value.kind === "suppressed")
        return repository.recordSuppressed(
          run.id,
          now(),
          outcome.value.output,
          outcome.value.reason,
        );
      const settled = repository.recordCompletion(
        run.id,
        now(),
        outcome.value.output,
        outcome.value.delivered,
      );
      yield* Effect.promise(() => notifySettled(settled));
      return settled;
    });
  }
}
