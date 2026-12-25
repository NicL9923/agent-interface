import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { api, connectionLost, onAppBack, pollWhileVisible } from "../client-api";

export type ResourceOptions<T> = {
  /** Extra values that restart the load. The data stays while the new load runs. */
  deps?: readonly unknown[];
  /** False pauses loading, polling and wake refreshes and keeps the data. A function sees the data so far. */
  enabled?: boolean | ((data: T | null) => boolean);
  /** Refreshes quietly every pollMs while the page is visible. */
  pollMs?: number;
  /** Refreshes quietly when the window regains focus, the network returns, or the page is shown. */
  wake?: boolean;
  /** Turns a failure into the text shown. Defaults to the error's message. It runs only for a current load. */
  errorMessage?: (cause: unknown) => string;
  /** Returns text to show instead of making the request, such as while offline. */
  skip?: () => string | undefined;
  /** Throws to reject a response that cannot be used. */
  validate?: (value: T) => void;
  /** Runs for each accepted response, before it is stored. */
  onData?: (value: T) => void;
  /** Loads the value for path instead of a JSON GET of it. It must stop when signal aborts. */
  load?: (path: string, signal: AbortSignal) => Promise<T>;
};

export type Resource<T> = {
  data: T | null;
  error: string;
  /** True from the start of a load a person asked for, such as the first one, until it settles. */
  loading: boolean;
  /** Loads again now and resolves when that load settles. It never rejects: failures land in `error`. */
  reload: () => Promise<void>;
  /**
   * Replaces the data with a fresher copy, as a load would: it clears the load error and drops any
   * load still running, so that load cannot overwrite this.
   */
  setData: Dispatch<SetStateAction<T | null>>;
  /** Drops any load still running and ignores its result. */
  invalidate: () => void;
};

/**
 * Loads a GET path and keeps its result, error and loading state. Each load aborts the one
 * before it, and nothing from an old path, an unmounted component or a dropped load is stored.
 * A null path has nothing to load and no data, and a reload kept from an older path does nothing.
 * Quiet refreshes (poll, wake) never stack and never raise `loading`. A load that could not reach the
 * app runs again, quietly, once the app answers anything.
 */
const EMPTY_DEPS: readonly unknown[] = [];

export function useResource<T>(path: string | null, options: ResourceOptions<T> = {}): Resource<T> {
  const { deps = EMPTY_DEPS, enabled = true, pollMs, wake } = options;
  const [depsTracker, setDepsTracker] = useState<{ deps: readonly unknown[]; version: number }>(
    () => ({
      deps,
      version: 0,
    }),
  );
  const depsChanged =
    deps.length !== depsTracker.deps.length ||
    deps.some((value, index) => !Object.is(value, depsTracker.deps[index]));
  const depsVersion = depsChanged ? depsTracker.version + 1 : depsTracker.version;
  if (depsChanged) {
    setDepsTracker({ deps, version: depsVersion });
  }
  const [shownPathState, setShownPathState] = useState(path);
  const [data, setData] = useState<T | null>(null);
  const effectiveData = shownPathState === path ? data : null;
  const active =
    path !== null && (typeof enabled === "function" ? enabled(effectiveData) : enabled);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(active);
  if (shownPathState !== path) {
    setShownPathState(path);
    setData(null);
    setError("");
    setLoading(active);
  } else if (depsChanged && active && !loading) {
    setLoading(true);
    setError("");
  } else if (!active && loading) {
    setLoading(false);
  }
  const latest = useRef(options);
  const inflight = useRef<AbortController | undefined>(undefined);
  const mounted = useRef(true);
  const unreached = useRef(false);
  // The path whose data this hook holds. A reload kept from a render for another path does nothing.
  const shownPath = useRef(path);
  useInsertionEffect(() => {
    latest.current = options;
    shownPath.current = path;
  });

  const invalidate = useCallback(() => {
    inflight.current?.abort();
    inflight.current = undefined;
    setLoading(false);
  }, []);
  const load = useCallback(
    async (quiet: boolean, markLoading = !quiet) => {
      if (
        path === null ||
        path !== shownPath.current ||
        !mounted.current ||
        (quiet && inflight.current)
      )
        return;
      const skipped = latest.current.skip?.();
      // A skipped load settles at once, unless a load already running still owns `loading`.
      if (skipped) {
        if (!markLoading) await Promise.resolve();
        if (!mounted.current || path !== shownPath.current) return;
        setError(skipped);
        if (!inflight.current) setLoading(false);
        return;
      }
      inflight.current?.abort();
      const controller = (inflight.current = new AbortController());
      unreached.current = false;
      if (markLoading) {
        setLoading(true);
        setError("");
      }
      try {
        const custom = latest.current.load;
        const value = await (custom
          ? custom(path, controller.signal)
          : api<T>(path, { signal: controller.signal }));
        if (controller.signal.aborted) return;
        latest.current.validate?.(value);
        latest.current.onData?.(value);
        setData(value);
        setError("");
      } catch (cause) {
        if (controller.signal.aborted) return;
        unreached.current = connectionLost(cause);
        setError(latest.current.errorMessage?.(cause) ?? (cause as Error).message);
      } finally {
        if (inflight.current === controller) {
          inflight.current = undefined;
          setLoading(false);
        }
      }
    },
    [path],
  );
  const reload = useCallback(() => load(false, true), [load]);
  const replace: Dispatch<SetStateAction<T | null>> = useCallback(
    (value) => {
      invalidate();
      setData(value);
      setError("");
    },
    [invalidate],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    shownPath.current = path;
    if (!active) return;
    void load(false, false);
    const quiet = () => void load(true, false);
    const stops = [
      onAppBack(() => {
        if (unreached.current) quiet();
      }),
    ];
    if (wake) {
      const woken = () => {
        if (document.visibilityState !== "hidden") quiet();
      };
      window.addEventListener("focus", woken);
      window.addEventListener("online", woken);
      document.addEventListener("visibilitychange", woken);
      stops.push(() => {
        window.removeEventListener("focus", woken);
        window.removeEventListener("online", woken);
        document.removeEventListener("visibilitychange", woken);
      });
    }
    return () => {
      inflight.current?.abort();
      inflight.current = undefined;
      for (const stop of stops) stop();
    };
  }, [path, load, active, wake, depsVersion]);
  // Its own effect, so a new interval restarts only the timer: the poll's first read comes one
  // interval later, never at once, and the load above does not run again.
  useEffect(() => {
    if (!active || !pollMs) return;
    return pollWhileVisible(() => void load(true), pollMs);
  }, [load, active, pollMs, depsVersion]);
  return { data, error, loading, reload, setData: replace, invalidate };
}
