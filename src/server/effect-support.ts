import { Cause, Clock, Duration, Effect, Exit, Fiber, Option, Schedule, Scope } from "effect";

const MAX_TIMER_MILLIS = 2_147_483_647;
const NANOS_PER_MILLI = 1_000_000n;

function sleepMillisUnref(millis: number): Effect.Effect<void> {
  if (millis <= 0) return Effect.yieldNow;
  if (!Number.isFinite(millis)) return Effect.never;
  return Effect.callback<void>((resume) => {
    const continuation =
      millis > MAX_TIMER_MILLIS ? sleepMillisUnref(millis - MAX_TIMER_MILLIS) : Effect.void;
    const handle = setTimeout(() => resume(continuation), Math.min(millis, MAX_TIMER_MILLIS));
    handle.unref?.();
    return Effect.sync(() => clearTimeout(handle));
  });
}

/**
 * Sleeps for `duration` using an unref'd timer so idle background fibers never pin the event loop,
 * while still cancelling cleanly via `clearTimeout` when the owning fiber or scope is interrupted.
 */
export function sleepUnref(duration: Duration.Input): Effect.Effect<void> {
  return sleepMillisUnref(Duration.toMillis(Duration.fromInputUnsafe(duration)));
}

/**
 * Clock service whose `sleep` uses unref'd timers so `Schedule.spaced`, `Schedule.fixed`,
 * `Schedule.exponential`, `Effect.sleep`, and `Effect.timeoutOption` never leak or pin exit.
 */
export const unrefClock: Clock.Clock = {
  currentTimeMillisUnsafe: () => Date.now(),
  currentTimeMillis: Effect.sync(() => Date.now()),
  currentTimeNanosUnsafe: () => BigInt(Date.now()) * NANOS_PER_MILLI,
  currentTimeNanos: Effect.sync(() => BigInt(Date.now()) * NANOS_PER_MILLI),
  monotonicTimeNanosUnsafe: () => process.hrtime.bigint(),
  monotonicTimeNanos: Effect.sync(() => process.hrtime.bigint()),
  sleep: (duration) => sleepMillisUnref(Duration.toMillis(duration)),
};

/** Runs an Effect with `unrefClock` so all sleeps/schedules/timeouts inside it use unref'd timers. */
export const withUnrefClock = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Clock.Clock, unrefClock);

export const fromPromise = <A>(
  run: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, unknown> => Effect.tryPromise({ try: run, catch: (error) => error });

function defaultAbortError(signal?: AbortSignal): Error {
  if (signal?.aborted) {
    return signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted.", "AbortError");
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

export async function toPromise<A, E>(
  effect: Effect.Effect<A, E>,
  onInterrupt: () => Error,
  options?: { signal?: AbortSignal },
): Promise<A> {
  const exit = await Effect.runPromiseExit(
    effect,
    options?.signal ? { signal: options.signal } : undefined,
  );
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.hasInterruptsOnly(exit.cause) ? onInterrupt() : Cause.squash(exit.cause);
}

/**
 * Bridges an Effect to a Promise while linking an optional `AbortSignal` to Effect fiber
 * interruption (which aborts child `fromPromise` signals and runs all scope finalizers).
 */
export async function runPromiseWithSignal<A, E>(
  effect: Effect.Effect<A, E>,
  signal?: AbortSignal,
  onInterrupt?: () => Error,
): Promise<A> {
  if (signal?.aborted) throw (onInterrupt ?? (() => defaultAbortError(signal)))();
  return toPromise(effect, onInterrupt ?? (() => defaultAbortError(signal)), { signal });
}

/**
 * Runs a scoped Effect, guaranteeing every `Effect.acquireRelease` and `Effect.addFinalizer`
 * registered inside it executes in reverse acquisition order on completion, failure, or abort.
 */
export function runScoped<A, E>(
  effect: Effect.Effect<A, E, Scope.Scope>,
  options?: { signal?: AbortSignal; onInterrupt?: () => Error },
): Promise<A> {
  return runPromiseWithSignal(Effect.scoped(effect), options?.signal, options?.onInterrupt);
}

export interface ForkPeriodicOptions {
  /** Whether to run `work` immediately before waiting the first interval. Defaults to `true`. */
  immediate?: boolean;
  /** `"spaced"` waits `interval` after each run finishes; `"fixed"` ticks on a fixed cadence. Defaults to `"spaced"`. */
  mode?: "spaced" | "fixed";
  /** Handles typed failures from `work` without stopping the loop. Interruption still stops the loop. */
  onError?: (error: unknown) => void;
  /** Use unref'd timers so background loops do not pin process exit. Defaults to `true`. */
  unref?: boolean;
  /** Start the fiber synchronously up to its first async boundary. Defaults to `true`. */
  startImmediately?: boolean;
}

/**
 * Forks a repeating background Effect inside the current `Scope` using `Effect.repeat` and
 * `Schedule.spaced` / `Schedule.fixed`. Closing the scope interrupts the fiber and cancels timers.
 */
export function forkPeriodic(
  interval: Duration.Input,
  work: Effect.Effect<void, unknown>,
  options: ForkPeriodicOptions = {},
): Effect.Effect<Fiber.Fiber<void, never>, never, Scope.Scope> {
  const {
    immediate = true,
    mode = "spaced",
    onError,
    unref = true,
    startImmediately = true,
  } = options;
  const duration = Duration.fromInputUnsafe(interval);
  const schedule = mode === "fixed" ? Schedule.fixed(duration) : Schedule.spaced(duration);
  const safeWork = work.pipe(Effect.catch((error) => Effect.sync(() => onError?.(error))));
  const loop = immediate
    ? safeWork.pipe(Effect.repeat(schedule), Effect.asVoid)
    : Effect.sleep(duration).pipe(
        Effect.andThen(safeWork.pipe(Effect.repeat(schedule))),
        Effect.asVoid,
      );
  return Effect.forkScoped(unref ? withUnrefClock(loop) : loop, { startImmediately });
}

/**
 * Runs `effect` with a bounded duration, returning `Option.none()` (and interrupting `effect`)
 * when the timeout expires before `effect` settles.
 */
export function withTimeout<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  duration: Duration.Input,
  options?: { unref?: boolean },
): Effect.Effect<Option.Option<A>, E, R> {
  const timed = Effect.timeoutOption(effect, duration);
  return options?.unref === false ? timed : withUnrefClock(timed);
}

export interface RetryBackoffOptions<E> {
  /** Maximum number of retry attempts after the initial try. Defaults to `3`. */
  times?: number;
  /** Initial backoff delay. Defaults to `"200 millis"`. */
  base?: Duration.Input;
  /** Exponential multiplier per attempt. Defaults to `2`. */
  factor?: number;
  /** Maximum delay between retries. Defaults to `"30 seconds"`. */
  cap?: Duration.Input;
  /** Optional predicate to stop retrying immediately on non-transient errors. */
  while?: (error: E) => boolean;
  /** Use unref'd timers for backoff sleeps. Defaults to `true`. */
  unref?: boolean;
}

/**
 * Retries a failing Effect with capped exponential backoff using `Effect.retry`,
 * `Schedule.exponential`, and `Schedule.modifyDelay`.
 */
export function retryBackoff<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: RetryBackoffOptions<E> = {},
): Effect.Effect<A, E, R> {
  const {
    times = 3,
    base = "200 millis",
    factor = 2,
    cap = "30 seconds",
    while: shouldRetry,
    unref = true,
  } = options;
  const capDuration = Duration.fromInputUnsafe(cap);
  const schedule = Schedule.exponential(base, factor).pipe(
    Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, capDuration))),
  );
  const retried = Effect.retry(effect, {
    schedule,
    times,
    ...(shouldRetry ? { while: shouldRetry } : {}),
  });
  return unref ? withUnrefClock(retried) : retried;
}

export interface ManagedScope {
  readonly scope: Scope.Closeable;
  readonly closed: boolean;
  /** Registers a LIFO finalizer (Effect or sync/async callback) to run when this scope closes. */
  addFinalizer(finalizer: Effect.Effect<unknown, unknown> | (() => unknown)): void;
  /** Forks an Effect inside this scope so closing the scope interrupts it cleanly. */
  fork<A, E>(
    effect: Effect.Effect<A, E, Scope.Scope>,
    options?: { startImmediately?: boolean; unref?: boolean },
  ): Fiber.Fiber<A, E>;
  /** Forks a repeating scheduled loop inside this scope. */
  forkPeriodic(
    interval: Duration.Input,
    work: Effect.Effect<void, unknown>,
    options?: ForkPeriodicOptions,
  ): Fiber.Fiber<void, never>;
  /** Forks a one-shot delayed Effect inside this scope; interrupted automatically on close. */
  delay(
    delayDuration: Duration.Input,
    work: Effect.Effect<void, unknown>,
    options?: { unref?: boolean; onError?: (error: unknown) => void },
  ): Fiber.Fiber<void, never>;
  /** Idempotently closes the scope, interrupting forked fibers and running finalizers in LIFO order. */
  close(): Promise<void>;
}

/**
 * Imperative lifecycle owner backed by an Effect `Scope.Closeable`. Server subsystems use it
 * to own periodic fibers, delayed timers, acquired resources, and LIFO teardown finalizers.
 */
export function makeManagedScope(
  finalizerStrategy: "sequential" | "parallel" = "sequential",
): ManagedScope {
  const scope = Scope.makeUnsafe(finalizerStrategy);
  let closed = false;
  let closing: Promise<void> | undefined;

  const toFinalizerEffect = (
    finalizer: Effect.Effect<unknown, unknown> | (() => unknown),
  ): Effect.Effect<unknown> => {
    if (typeof finalizer === "function") {
      return Effect.tryPromise({
        try: () => Promise.resolve(finalizer()),
        catch: (error) => error,
      }).pipe(Effect.orDie);
    }
    return finalizer.pipe(Effect.orDie);
  };

  return {
    scope,
    get closed() {
      return closed;
    },
    addFinalizer(finalizer) {
      Effect.runSync(Scope.addFinalizer(scope, toFinalizerEffect(finalizer)));
    },
    fork(effect, options) {
      const provided = Scope.provide(effect, scope);
      const clocked = options?.unref === false ? provided : withUnrefClock(provided);
      return Effect.runSync(
        Effect.forkIn(clocked, scope, {
          startImmediately: options?.startImmediately ?? true,
        }),
      );
    },
    forkPeriodic(interval, work, options) {
      return Effect.runSync(Scope.provide(forkPeriodic(interval, work, options), scope));
    },
    delay(delayDuration, work, options) {
      const unref = options?.unref ?? true;
      const safeWork = work.pipe(
        Effect.catch((error) => Effect.sync(() => options?.onError?.(error))),
      );
      const delayed = Effect.sleep(delayDuration).pipe(Effect.andThen(safeWork), Effect.asVoid);
      return Effect.runSync(
        Effect.forkIn(unref ? withUnrefClock(delayed) : delayed, scope, {
          startImmediately: true,
        }),
      );
    },
    close() {
      closed = true;
      return (closing ??= Effect.runPromise(Scope.close(scope, Exit.void)));
    },
  };
}

export const cappedBackoff = (failures: number, base = 1000, cap = 30000): number =>
  Math.min(cap, base * 2 ** Math.min(Math.max(0, failures - 1), 30));

export interface Jobs<K extends string> {
  run(key: K, work: Effect.Effect<void, unknown>, rerun?: () => boolean): Promise<void>;
  interrupt(key: K): Promise<void>;
  interruptAll(): Promise<void>;
  drain(): Promise<void>;
  readonly size: number;
}

export function makeJobs<K extends string>(onFailure: (error: unknown) => void): Jobs<K> {
  const jobs = new Map<K, { fiber: Promise<Fiber.Fiber<void, unknown>>; done: Promise<void> }>();
  return {
    run(key, work, rerun) {
      const existing = jobs.get(key);
      if (existing) return existing.done;
      let started!: (fiber: Fiber.Fiber<void, unknown>) => void;
      let finished!: () => void;
      const entry = {
        fiber: new Promise<Fiber.Fiber<void, unknown>>((resolve) => {
          started = resolve;
        }),
        done: new Promise<void>((resolve) => {
          finished = resolve;
        }),
      };
      jobs.set(key, entry);
      const loop = Effect.gen(function* () {
        do {
          yield* work;
        } while (rerun?.());
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            // Remove the job before its exit is observed, so a new request cannot
            // join a finished fiber and lose a requested outbox pass.
            if (jobs.get(key) === entry) jobs.delete(key);
          }),
        ),
      );
      const fiber = Effect.runFork(loop);
      started(fiber);
      fiber.addObserver((exit) =>
        queueMicrotask(() => {
          try {
            if (!Exit.isSuccess(exit) && !Cause.hasInterruptsOnly(exit.cause))
              onFailure(Cause.squash(exit.cause));
          } finally {
            finished();
          }
        }),
      );
      return entry.done;
    },
    async interrupt(key) {
      const job = jobs.get(key);
      if (job) {
        await Effect.runPromise(Fiber.interrupt(await job.fiber));
        await job.done;
      }
    },
    async interruptAll() {
      const current = [...jobs.values()];
      if (!current.length) return;
      const fibers = await Promise.all(current.map((job) => job.fiber));
      await Effect.runPromise(Fiber.interruptAll(fibers));
      await Promise.all(current.map((job) => job.done));
    },
    async drain() {
      while (jobs.size) await Promise.all([...jobs.values()].map((job) => job.done));
    },
    get size() {
      return jobs.size;
    },
  };
}
