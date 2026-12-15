import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Option } from "effect";
import {
  cappedBackoff,
  forkPeriodic,
  fromPromise,
  makeJobs,
  makeManagedScope,
  retryBackoff,
  runPromiseWithSignal,
  runScoped,
  toPromise,
  withTimeout,
} from "../src/server/effect-support.js";
import { acquireProcess } from "../src/server/harness/process-spawn.js";

afterEach(() => {
  vi.useRealTimers();
});

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("effect support", () => {
  it("preserves promise failures and maps interruption", async () => {
    const error = new Error("original");
    await expect(
      toPromise(
        fromPromise(() => Promise.reject(error)),
        () => new Error("interrupted"),
      ),
    ).rejects.toBe(error);
    const interrupted = new Error("interrupted");
    await expect(toPromise(Effect.interrupt, () => interrupted)).rejects.toBe(interrupted);
  });

  it("caps the deterministic backoff", () => {
    expect([1, 2, 3, 6, 20].map((n) => cappedBackoff(n))).toEqual([1000, 2000, 4000, 30000, 30000]);
  });

  it("coalesces work, reruns, and drains jobs started during drain", async () => {
    const jobs = makeJobs<string>(() => {
      throw new Error("unexpected");
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const work = fromPromise(async () => {
      calls++;
      if (calls === 1) await gate;
    });
    const first = jobs.run("a", work, () => calls < 2);
    expect(jobs.run("a", work)).toBe(first);
    const drain = jobs.drain();
    void jobs.run("b", Effect.void);
    release();
    await drain;
    expect(calls).toBe(2);
    expect(jobs.size).toBe(0);
  });

  it("interrupts one or all jobs without reporting interruption as failure", async () => {
    const failures: unknown[] = [];
    const jobs = makeJobs<string>((error) => failures.push(error));
    void jobs.run("a", Effect.never);
    await jobs.interrupt("a");
    expect(jobs.size).toBe(0);

    void jobs.run("b", Effect.never);
    void jobs.run("c", Effect.never);
    expect(jobs.size).toBe(2);
    await jobs.interruptAll();
    expect(jobs.size).toBe(0);
    expect(failures).toEqual([]);
  });

  it("runs a pass requested between completion and promise observation", async () => {
    const jobs = makeJobs<"outbox">(() => {});
    let requested = false;
    let runs = 0;
    let release!: () => void;
    const flush = () => {
      requested = true;
      return jobs.run(
        "outbox",
        fromPromise(() => {
          requested = false;
          runs++;
          return runs === 1
            ? new Promise<void>((resolve) => {
                release = resolve;
              })
            : Promise.resolve();
        }),
        () => requested,
      );
    };
    const first = flush();
    await vi.waitFor(() => expect(runs).toBe(1));
    release();
    queueMicrotask(() => {
      void flush();
    });
    await first;
    await jobs.drain();
    expect(runs).toBe(2);
    expect(requested).toBe(false);
  });

  describe("ManagedScope and runScoped", () => {
    it("runs finalizers in reverse acquisition (LIFO) order and makes close idempotent", async () => {
      const order: string[] = [];
      const scope = makeManagedScope();
      scope.addFinalizer(() => {
        order.push("first");
      });
      scope.addFinalizer(async () => {
        await Promise.resolve();
        order.push("second");
      });
      scope.addFinalizer(
        Effect.sync(() => {
          order.push("third");
        }),
      );

      expect(scope.closed).toBe(false);
      await Promise.all([scope.close(), scope.close()]);
      expect(scope.closed).toBe(true);
      expect(order).toEqual(["third", "second", "first"]);
    });

    it("still runs remaining finalizers when one finalizer fails and propagates the error", async () => {
      const order: string[] = [];
      const scope = makeManagedScope();
      const failure = new Error("middle finalizer failed");
      scope.addFinalizer(() => {
        order.push("store");
      });
      scope.addFinalizer(async () => {
        order.push("runtime");
        throw failure;
      });
      scope.addFinalizer(() => {
        order.push("worker");
      });

      await expect(scope.close()).rejects.toBe(failure);
      expect(order).toEqual(["worker", "runtime", "store"]);
    });

    it("releases acquired resources on normal completion, failure, and abort in runScoped", async () => {
      const released: string[] = [];
      const value = await runScoped(
        Effect.gen(function* () {
          const resource = yield* Effect.acquireRelease(Effect.succeed("db-handle"), (r) =>
            Effect.sync(() => {
              released.push(`release:${r}`);
            }),
          );
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              released.push("finalizer");
            }),
          );
          return resource;
        }),
      );
      expect(value).toBe("db-handle");
      expect(released).toEqual(["finalizer", "release:db-handle"]);

      released.length = 0;
      const boom = new Error("scoped failure");
      await expect(
        runScoped(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(Effect.succeed("session"), (r) =>
              Effect.sync(() => {
                released.push(`release:${r}`);
              }),
            );
            return yield* Effect.fail(boom);
          }),
        ),
      ).rejects.toBe(boom);
      expect(released).toEqual(["release:session"]);

      released.length = 0;
      const controller = new AbortController();
      const pending = runScoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.succeed("stream"), (r) =>
            Effect.sync(() => {
              released.push(`release:${r}`);
            }),
          );
          return yield* Effect.never;
        }),
        { signal: controller.signal },
      );
      controller.abort(new Error("caller cancelled"));
      await expect(pending).rejects.toThrow("caller cancelled");
      expect(released).toEqual(["release:stream"]);
    });
  });

  describe("scheduled periodic loops and delayed fibers", () => {
    it("runs forkPeriodic immediately by default, recovers from errors, and clears timers on close", async () => {
      vi.useFakeTimers();
      const scope = makeManagedScope();
      const errors: unknown[] = [];
      let ticks = 0;

      scope.forkPeriodic(
        "100 millis",
        Effect.suspend(() => {
          ticks++;
          if (ticks === 2) return Effect.fail(new Error("transient tick failure"));
          return Effect.void;
        }),
        {
          immediate: true,
          mode: "spaced",
          onError: (err) => errors.push(err),
        },
      );

      expect(ticks).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(ticks).toBe(2);
      expect(errors).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(ticks).toBe(3);

      await scope.close();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(ticks).toBe(3);
    });

    it("supports immediate: false for setInterval-style delayed start and standalone forkPeriodic", async () => {
      vi.useFakeTimers();
      let runs = 0;
      const controller = new AbortController();
      const running = runScoped(
        Effect.gen(function* () {
          yield* forkPeriodic(
            50,
            Effect.sync(() => {
              runs++;
            }),
            { immediate: false, mode: "fixed" },
          );
          return yield* Effect.never;
        }),
        { signal: controller.signal },
      );

      expect(runs).toBe(0);
      await vi.advanceTimersByTimeAsync(49);
      expect(runs).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(runs).toBe(3);

      controller.abort();
      await expect(running).rejects.toThrow(/operation was aborted/i);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("cancels a pending ManagedScope.delay fiber cleanly on close", async () => {
      vi.useFakeTimers();
      const scope = makeManagedScope();
      let fired = false;
      scope.delay(
        250,
        Effect.sync(() => {
          fired = true;
        }),
      );
      await vi.advanceTimersByTimeAsync(249);
      expect(fired).toBe(false);
      await scope.close();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(fired).toBe(false);
    });
  });

  describe("withTimeout, retryBackoff, and AbortSignal bridging", () => {
    it("returns Option.some before deadline and Option.none (interrupting child) on timeout", async () => {
      vi.useFakeTimers();
      const fast = await Effect.runPromise(withTimeout(Effect.succeed(42), "100 millis"));
      expect(Option.isSome(fast) && fast.value).toBe(42);
      expect(vi.getTimerCount()).toBe(0);

      let childAborted = false;
      const slowPromise = Effect.runPromise(
        withTimeout(
          fromPromise(
            (signal) =>
              new Promise<string>(() => {
                signal.addEventListener("abort", () => {
                  childAborted = true;
                });
              }),
          ),
          "200 millis",
        ),
      );
      await vi.advanceTimersByTimeAsync(199);
      expect(childAborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const timedOut = await slowPromise;
      expect(Option.isNone(timedOut)).toBe(true);
      expect(childAborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("retries with capped exponential backoff and respects the while predicate", async () => {
      vi.useFakeTimers();
      let attempts = 0;
      const retryPromise = Effect.runPromise(
        retryBackoff(
          Effect.suspend(() => {
            attempts++;
            if (attempts < 4) return Effect.fail(`transient-${attempts}`);
            return Effect.succeed("recovered");
          }),
          { times: 3, base: "50 millis", factor: 2, cap: "120 millis" },
        ),
      );

      // Attempt 1 runs immediately; delays are 50ms, 100ms, 120ms (capped from 200ms).
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(49);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(attempts).toBe(3);
      await vi.advanceTimersByTimeAsync(119);
      expect(attempts).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(await retryPromise).toBe("recovered");
      expect(attempts).toBe(4);
      expect(vi.getTimerCount()).toBe(0);

      // Stops immediately on non-retryable error.
      let fatalAttempts = 0;
      await expect(
        Effect.runPromise(
          retryBackoff(
            Effect.suspend(() => {
              fatalAttempts++;
              return Effect.fail(new Error("fatal"));
            }),
            { times: 5, base: "10 millis", while: (err) => err.message !== "fatal" },
          ),
        ),
      ).rejects.toThrow("fatal");
      expect(fatalAttempts).toBe(1);
    });

    it("bridges AbortSignal cancellation into Effect fiber interruption and short-circuits already-aborted signals", async () => {
      const preAborted = new AbortController();
      preAborted.abort(new Error("already stopped"));
      let started = false;
      await expect(
        runPromiseWithSignal(
          Effect.sync(() => {
            started = true;
          }),
          preAborted.signal,
        ),
      ).rejects.toThrow("already stopped");
      expect(started).toBe(false);

      const live = new AbortController();
      let childSignalAborted = false;
      let ensured = false;
      const promise = runPromiseWithSignal(
        fromPromise(
          (signal) =>
            new Promise<void>((_resolve, reject) => {
              signal.addEventListener("abort", () => {
                childSignalAborted = true;
                reject(signal.reason);
              });
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              ensured = true;
            }),
          ),
        ),
        live.signal,
      );
      live.abort(new Error("user cancelled"));
      await expect(promise).rejects.toThrow("user cancelled");
      expect(childSignalAborted).toBe(true);
      expect(ensured).toBe(true);
    });
  });

  describe("acquireProcess supervision", () => {
    it("tears down a child process (escalating SIGTERM -> SIGKILL) when its Effect Scope closes", async () => {
      let childPid = 0;
      await runScoped(
        Effect.gen(function* () {
          const proc = yield* acquireProcess(
            () =>
              spawn(
                process.execPath,
                ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
                { stdio: "ignore" },
              ),
            { graceMs: 80 },
          );
          childPid = proc.pid ?? 0;
          expect(childPid).toBeGreaterThan(0);
          expect(isProcessAlive(childPid)).toBe(true);
          // Let Node install its SIGTERM trap before scope exit triggers teardown.
          yield* Effect.sleep("50 millis");
        }),
      );
      expect(isProcessAlive(childPid)).toBe(false);
    });
  });
});
