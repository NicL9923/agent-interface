import { afterAll, vi } from "vitest";

// Files install different I/O mocks for the same client API. Re-evaluate app modules
// between files so an earlier import cannot retain the preceding file's mock.
// Process globals still share a worker, which the shuffled run exercises.
vi.resetModules();

// Vitest defaults vi.waitFor to 50ms polls and a 1s limit, which wastes time asleep and flakes
// under load. Wrap once per worker so isolate: false does not nest wrappers across files.
const WAIT_FOR_DEFAULTS = Symbol.for("wildbots.waitForDefaults");
const DEFAULT_WAIT_FOR = { interval: 5, timeout: 10_000 } as const;
type WaitForFn = typeof vi.waitFor & { [WAIT_FOR_DEFAULTS]?: boolean };
if (!(vi.waitFor as WaitForFn)[WAIT_FOR_DEFAULTS]) {
  const originalWaitFor = vi.waitFor.bind(vi);
  const wrappedWaitFor: WaitForFn = (callback, options) =>
    originalWaitFor(
      callback,
      typeof options === "number"
        ? { ...DEFAULT_WAIT_FOR, timeout: options }
        : { ...DEFAULT_WAIT_FOR, ...options },
    );
  wrappedWaitFor[WAIT_FOR_DEFAULTS] = true;
  vi.waitFor = wrappedWaitFor;
}

// File-scoped stubs from beforeAll must survive every test in that file.
afterAll(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
