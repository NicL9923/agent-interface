import {
  routeParts,
  routeMediaTypes,
  routeUrl,
  type ApiBody,
  type ApiParams,
  type ApiQuery,
  type ApiResponse,
  type ApiRoute,
} from "./shared/api";
import { MAX_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES, tooLarge } from "./shared/uploads";
import type { ErrorCode } from "./shared/errors";
import type { Inflight, InflightDelta } from "./shared/types";
import {
  AccountChanged,
  accountMark,
  accountStill,
  onAccountEnd,
  type AccountMark,
} from "./app/account-epoch";
import { takeStartupRead } from "./app/startup-read";
export { AccountChanged };
let csrf = "";
export function setCsrf(value: string) {
  csrf = value;
}
/** Whether a bootstrap signed this page in. Cleared on sign-out and on a lost session. */
export function hasSession() {
  return csrf !== "";
}
// GET bodies by exact path. A 304, or a 200 with identical text, returns the same object so React can skip the update.
// `started` is the start order of the read that last vouched for the body: reads finish out of
// order, and the server saw the most when the latest-started one left.
type Cached = { etag: string | null; text: string; data: unknown; started: number };
const responses = new Map<string, Cached>();
const MAX_RESPONSES = 64,
  MAX_CACHED_CHARS = 4_000_000;
let cachedChars = 0,
  generation = 0,
  reads = 0;
/** The last body read for a GET path, to show while it is fetched again. */
export function cachedResponse<T>(path: string) {
  return responses.get(path)?.data as T | undefined;
}
/** Changes whenever cached responses stop belonging to the signed-in account. */
export function responseScope() {
  return generation;
}
export function clearResponseCache() {
  responses.clear();
  cachedChars = 0;
  generation++;
}
/** The last request got no answer from the app. */
let unreachable = false;
// Nothing read or signed for one account answers for the next.
onAccountEnd(() => {
  csrf = "";
  unreachable = false;
  clearResponseCache();
});
/** Routes that carry no account, which a tab may read while it waits for another tab's sign-in. */
const accountFree = new Set(["/auth/config"]);
export type ApiInit = RequestInit & {
  /**
   * Another path that may hold this read's body, such as a page asked for two ways. A path with no body
   * of its own yet offers that one's validator, and takes its body if the server says nothing differs.
   */
  sameBodyAs?: string;
};
/**
 * Every request belongs to the account this tab acts under (see account-epoch.ts). One made after
 * another tab signed in or out never goes, and an answer that arrives after the change is discarded
 * as an abort, whatever it says: the cookie it carried may not be the cookie in use now.
 */
export async function api<T>(path: string, init: ApiInit = {}, retried = false): Promise<T> {
  const mark = accountFree.has(path) ? null : accountMark();
  try {
    const value = await send<T>(path, init, retried);
    if (mark !== null && !accountStill(mark)) throw new AccountChanged();
    reached(true);
    return value;
  } catch (error) {
    if (mark !== null && !accountStill(mark)) throw new AccountChanged();
    if (connectionLost(error)) reached(false);
    // Reads repeated for an ended sign-in would only be refused too.
    else if (error instanceof ApiError && error.status !== 401) reached(true);
    if (!retried) tellSessionLost(path, error);
    throw error;
  }
}
/** Caches a body unless the entry already holds one from a read that started later. */
function remember(path: string, entry: Cached) {
  if ((responses.get(path)?.started ?? -1) > entry.started) return;
  forget(path);
  if (entry.text.length > MAX_CACHED_CHARS) return;
  responses.set(path, entry);
  cachedChars += entry.text.length;
  for (const [oldest] of responses) {
    if (responses.size <= MAX_RESPONSES && cachedChars <= MAX_CACHED_CHARS) break;
    forget(oldest);
  }
}
function forget(path: string) {
  cachedChars -= responses.get(path)?.text.length ?? 0;
  responses.delete(path);
}
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    /** An unknown server code still arrives as its string and matches no comparison. */
    public code?: ErrorCode,
    public confirmRequired?: boolean,
    /** The error response body, such as the current draft with a draft conflict. */
    public data?: Record<string, unknown>,
  ) {
    super(message);
  }
}
/** The request got no answer from the app: nothing answered in time, or only a proxy in front of it did. */
export function connectionLost(cause: unknown) {
  if (!(cause instanceof ApiError)) return false;
  if (cause.code) return cause.code === "CONNECTION_UNAVAILABLE";
  return [502, 503, 504].includes(cause.status) && !cause.data?.error && !cause.data?.detail;
}
const appBack = new Set<() => void>();
/** Hears the app answer again after a request could not reach it, so a screen can repeat a read that failed. */
export function onAppBack(listener: () => void) {
  appBack.add(listener);
  return () => {
    appBack.delete(listener);
  };
}
function reached(answered: boolean) {
  const back = unreachable && answered;
  unreachable = !answered;
  if (back) for (const listener of appBack) listener();
}
const sessionLost = new Set<() => void>();
/** Hears each request the server refused because its sign-in ended, whichever part of the page sent it. */
export function onSessionLost(listener: () => void) {
  sessionLost.add(listener);
  return () => {
    sessionLost.delete(listener);
  };
}
/** Tells listeners about a refused sign-in. A bootstrap's own refusal tells its caller, so it is not told twice. */
function tellSessionLost(path: string, error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 401 || error.code !== "session_expired")
    return;
  if (!path.startsWith("/bootstrap")) for (const listener of sessionLost) listener();
}
async function send<T>(path: string, init: ApiInit, retried: boolean): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type"))
    headers.set("Content-Type", "application/json");
  if (init.method && init.method !== "GET") headers.set("X-CSRF-Token", csrf);
  const controller = new AbortController();
  const abort = () => controller.abort(init.signal?.reason);
  if (init.signal?.aborted) abort();
  else init.signal?.addEventListener("abort", abort, { once: true });
  const get = !init.method || init.method === "GET";
  const timer = setTimeout(() => controller.abort(), get ? 20_000 : 60_000);
  const cached = get
    ? (responses.get(path) ?? (init.sameBodyAs ? responses.get(init.sameBodyAs) : undefined))
    : undefined;
  const scope = generation,
    started = ++reads;
  if (cached?.etag) headers.set("If-None-Match", cached.etag);
  const request = () =>
    fetch(`/api${path}`, {
      ...init,
      headers,
      signal: controller.signal,
      credentials: "same-origin",
      cache: "no-store",
    });
  try {
    // The page's first bootstrap may already be on its way, started by boot.js before this code loaded.
    const early = get && !cached ? takeStartupRead(path, controller.signal, request) : undefined;
    let response = await (early ?? request());
    if (get && response.status === 304) {
      if (cached?.etag) {
        if (scope === generation) remember(path, { ...cached, started });
        return cached.data as T;
      }
      // Only a request carrying our validator can be answered from memory.
      headers.delete("If-None-Match");
      response = await request();
      if (response.status === 304)
        throw new ApiError(
          "The app returned an unreadable response. Check the connection before trying again.",
          502,
          "INVALID_RESPONSE",
        );
    }
    const body = await response.text();
    if (get && response.ok && cached?.text === body) {
      if (scope === generation)
        remember(path, { ...cached, etag: response.headers.get("ETag"), started });
      return cached.data as T;
    }
    let data: Record<string, unknown> = {};
    try {
      const parsed: unknown = body ? JSON.parse(body) : {};
      data = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      if (response.ok)
        throw new ApiError(
          "The app returned an unreadable response. Check the connection before trying again.",
          502,
          "INVALID_RESPONSE",
        );
    }
    const code = typeof data.code === "string" ? data.code : undefined;
    // An assistant turned private while this read ran; the server dropped it, so read again.
    if (get && response.status === 503 && code === "assistants_changed" && !retried)
      return api<T>(path, init, true);
    if (!response.ok) {
      const detail =
        typeof data.detail === "string"
          ? data.detail
          : typeof data.error === "string"
            ? data.error
            : `Request failed (${response.status})`;
      throw new ApiError(
        detail,
        response.status,
        code as ErrorCode | undefined,
        typeof data.confirmRequired === "boolean" ? data.confirmRequired : undefined,
        data,
      );
    }
    if (get && scope === generation)
      remember(path, { etag: response.headers.get("ETag"), text: body, data, started });
    return data as T;
  } catch (error) {
    if (error instanceof ApiError || init.signal?.aborted) throw error;
    // Only a write has a draft and a sent message to reassure about; a read just needs another try.
    throw new ApiError(
      controller.signal.aborted
        ? get
          ? "The app took too long to respond. Try again in a moment."
          : "The app took too long to respond. Your draft is kept; sent messages will be checked before retrying."
        : get
          ? "Can't reach the app. We'll reconnect automatically."
          : "Can't reach the app. Your draft is kept. We'll reconnect automatically.",
      controller.signal.aborted ? 504 : 503,
      "CONNECTION_UNAVAILABLE",
    );
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", abort);
  }
}
export function write<T>(path: string, value: unknown, method = "POST", init?: RequestInit) {
  return api<T>(path, { ...init, method, body: JSON.stringify(value) });
}
type Fields<K extends ApiRoute> = (keyof ApiParams<K> extends never
  ? { params?: undefined }
  : { params: ApiParams<K> }) &
  (ApiBody<K> extends undefined ? { body?: undefined } : { body: ApiBody<K> }) &
  (ApiQuery<K> extends undefined
    ? { query?: undefined }
    : {} extends ApiQuery<K>
      ? { query?: ApiQuery<K> }
      : { query: ApiQuery<K> });
export type RequestOptions<K extends ApiRoute> = Fields<K> & {
  signal?: AbortSignal;
  keepalive?: boolean;
  sameBodyAs?: ApiInit["sameBodyAs"];
};
/**
 * Calls a route from the shared map, typed by its method and path: `request("GET /bots/:id/draft",
 * { params: { id } })` answers a SavedDraft or null. It reads and caches like api().
 */
export function request<K extends ApiRoute>(
  route: K,
  ...[options]: {} extends RequestOptions<K> ? [RequestOptions<K>?] : [RequestOptions<K>]
) {
  const { params, body, query, signal, keepalive, sameBodyAs } = (options ?? {}) as {
    params?: ApiParams<K>;
    body?: unknown;
    query?: ApiQuery<K>;
    signal?: AbortSignal;
    keepalive?: boolean;
    sameBodyAs?: string;
  };
  const { method } = routeParts(route);
  const mediaType = routeMediaTypes[route];
  return api<ApiResponse<K>>(routeUrl(route, params ?? ({} as ApiParams<K>), query), {
    ...(method === "GET" ? {} : { method }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(mediaType ? { headers: { "Content-Type": mediaType } } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(keepalive !== undefined ? { keepalive } : {}),
    ...(sameBodyAs !== undefined ? { sameBodyAs } : {}),
  });
}
/**
 * Runs refresh every intervalMs while the page is visible. A hidden page pauses it,
 * and showing the page again refreshes at once. Returns a function that stops it.
 */
export function pollWhileVisible(refresh: () => void, intervalMs: number) {
  let timer: ReturnType<typeof setInterval> | undefined;
  const start = () => {
    timer ??= setInterval(refresh, intervalMs);
  };
  const changed = () => {
    if (document.visibilityState === "hidden") {
      clearInterval(timer);
      timer = undefined;
    } else if (!timer) {
      refresh();
      start();
    }
  };
  if (document.visibilityState !== "hidden") start();
  document.addEventListener("visibilitychange", changed);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", changed);
  };
}
/** The server pings every 10 seconds when opened with `?ping=10`. */
const PING_MS = 10_000;
/**
 * How long a stream may stay silent before it counts as dead: two pings and five seconds more, so one
 * lost or late ping never replaces a live stream.
 */
export function streamSilence(pingMs = PING_MS) {
  return 2 * pingMs + 5_000;
}
/** The first retry after a failure waits between 1 and 2 seconds, faster than EventSource's own 3. */
export const RETRY_BASE_MS = 2_000;
/** No retry waits longer than this, however many failed before it. */
export const MAX_RETRY_MS = 5 * 60_000;
/**
 * How long to wait after a stream's `failures`th failure in a row before the next attempt: a ceiling
 * that doubles from RETRY_BASE_MS to MAX_RETRY_MS, of which a random half or more is waited ("equal
 * jitter"). The floor keeps a first retry from landing at once; the spread keeps a household's tabs from
 * reconnecting in step after a restart. `random` returns a number in [0, 1), as Math.random does.
 */
export function retryDelay(failures: number, random: () => number) {
  const ceiling = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), MAX_RETRY_MS);
  return ceiling / 2 + (ceiling / 2) * random();
}
/**
 * The least time between two forced attempts in one outage. A signal that the failures are stale, the
 * network returning or a manual retry, connects at once the first time; later ones wait until a random
 * half or more of this has passed since the last forced attempt, unless the ordinary retry comes sooner.
 * Four seconds is twice the first retry's ceiling: a second press of Retry is answered within 4 seconds,
 * and a flapping network interface forces at most one attempt every 2 to 4 seconds.
 */
export const FORCED_GAP_MS = 4_000;
/**
 * A watchdog timer this late was held by a sleeping device or a page frozen far longer than a busy main
 * thread holds one, so the silence it measured says nothing about the stream.
 */
export const LATE_TIMER_MS = 10_000;
/** How long a speculative warm-resume/network-switch challenger waits for headers before giving up. */
export const SPECULATIVE_TIMEOUT_MS = 8_000;
/** Adds `ping=10`, which asks the server to ping every 10 seconds and say so. */
const withPing = (path: string) => `${path}${path.includes("?") ? "&" : "?"}ping=10`;
export type StreamOptions = {
  /** The jitter's random source, in [0, 1). Tests pin it; the app uses Math.random. */
  random?: () => number;
  /**
   * Hears whether the stream is live: true once a connection proves itself with data well after its
   * headers, as for resetting the backoff, false from each connect or failure until then and while a
   * resumed stream waits for its retry, and undefined once closed or suspended. Opening alone never counts: a replacement that sends its headers and then nothing is down.
   */
  onHealth?: (up: boolean | undefined) => void;
  /**
   * Called when a connection opens instead of `onChange`, receiving whether this open follows an
   * earlier connection (`reconnected`). Callers with an in-flight initial read can skip a redundant
   * duplicate read on the first connect while still catching up on reconnects.
   */
  onOpen?: (reconnected: boolean) => void;
  /**
   * Called the first time in an outage that the server answers and turns the stream away, as it does
   * once a sign-in ends. EventSource hides the status, so the caller asks another way.
   */
  onRefused?: () => void;
};
/**
 * Calls onChange for each change notice on a server event stream, and each time it
 * connects, since notices sent before the subscription are lost. `named` handles other named events
 * by their data, such as group chat notices.
 *
 * One retry deadline governs every new connection after a failure. A refusal, a dropped connection
 * (which EventSource would retry itself every 3 seconds) and a stream silent past `streamSilence` all
 * close the stream and wait `retryDelay` before the next attempt, and `open` never starts one sooner,
 * however often its owner calls it. The count of failures resets only once a connection has stayed
 * healthy for longer than its greeting: data at least half a ping interval after it opened, which only a
 * ping after the greeting can be, allowing for delivery jitter. A server that
 * greets and then stalls keeps backing off. `reconnect` is for a sign the failures are stale, such as the
 * network returning or a manual retry that reached the server: the first in an outage drops the backoff
 * and connects at once, and later ones are coalesced, starting the next attempt no sooner than
 * `FORCED_GAP_MS` (jittered) after the last forced one and never later than the ordinary retry. A
 * connection that proves itself, by the rule that resets the backoff, ends the outage.
 *
 * `suspend` is for a pause, such as a hidden page or an offline device: it closes the connection and
 * its timer and keeps the outage's budget, so the next `open` connects at once if the retry deadline
 * passed meanwhile, or when it does. A stream with no failures connects at once. A `reconnect` during a
 * pause suspends the stream and is answered by the next `open`. `close` is for an owner that is done
 * with the stream, and also forgets the budget.
 *
 * The watchdog judges silence only after the stream's queued events have run, and a timer that fires
 * far later than it was set for, as on waking from sleep, restarts the deadline once instead of
 * replacing the stream. A hidden page's watchdog replaces nothing; its owners suspend the stream anyway.
 */
export function changeStream(
  path: string,
  onChange: () => void,
  onInflight?: (value: Inflight) => void,
  named: Record<string, (data: string) => void> = {},
  onInflightDelta?: (value: InflightDelta) => boolean,
  options: StreamOptions = {},
) {
  const random = options.random ?? Math.random;
  let health: boolean | undefined;
  const report = (up: boolean | undefined) => {
    if (health === up) return;
    health = up;
    options.onHealth?.(up);
  };
  let source: EventSource | undefined;
  let challenger: EventSource | undefined;
  let challengerTimer: ReturnType<typeof setTimeout> | undefined;
  let probeNext = 0;
  let openedOnce = false;
  // When this connection opened (was created, until its headers arrive), the moment its silence counts
  // from, and the interval its pings name.
  let openedAt = 0,
    since = 0,
    pingMs = PING_MS;
  // Whether this connection has proved itself, and whether its watchdog already forgave one late timer.
  let recovered = false,
    graced = false;
  let failures = 0,
    retryAt = 0;
  let refused = false;
  // The earliest moment another forced attempt may start in this outage; 0 until the first one.
  let forcedNext = 0;
  // Whether a revival signal arrived while the stream was paused, to be answered when it opens again.
  let revived = false;
  // One timer per stream: the watchdog while a stream is open, the retry while none is.
  let timer: ReturnType<typeof setTimeout> | undefined,
    due = 0;
  const deadline = () => since + streamSilence(pingMs);
  const arm = (at: number, run: () => void) => {
    clearTimeout(timer);
    due = Math.max(at, Date.now());
    timer = setTimeout(run, due - Date.now());
  };
  const dropChallenger = () => {
    clearTimeout(challengerTimer);
    challengerTimer = undefined;
    challenger?.close();
    challenger = undefined;
  };
  /**
   * Any event proves the connection. The timer moves only when that brings the deadline closer, so a
   * stream of growth events sets no timers.
   */
  const alive = () => {
    // The existing stream just spoke, so any racing speculative challenger is no longer needed.
    if (challenger) dropChallenger();
    since = Date.now();
    graced = false;
    if (!recovered && since - openedAt >= pingMs / 2) {
      recovered = true;
      failures = 0;
      // A forced attempt can prove itself before the retry it beat was due.
      retryAt = 0;
      forcedNext = 0;
      report(true);
    }
    if (deadline() < due) arm(deadline(), check);
  };
  const check = () => {
    timer = undefined;
    if (!source) return;
    if (document.visibilityState === "hidden") {
      arm(Date.now() + streamSilence(pingMs), check);
      return;
    }
    if (!graced && Date.now() - due > LATE_TIMER_MS) {
      graced = true;
      since = Date.now();
      arm(deadline(), check);
      return;
    }
    // A busy page, or a proxy that delivers pings in a burst, can queue a ping behind this timer.
    timer = setTimeout(judge, 0);
  };
  // Silent unless an event moved the deadline past the moment this check was set for.
  const judge = () => {
    timer = undefined;
    if (!source) return;
    if (deadline() <= due) fail();
    else arm(deadline(), check);
  };
  /** Closes the connection and its timer. */
  const drop = () => {
    dropChallenger();
    clearTimeout(timer);
    timer = undefined;
    source?.close();
    source = undefined;
  };
  /** Pauses the stream, as `drop` does, keeping the retry budget. A paused stream reports no health. */
  const suspend = () => {
    drop();
    report(undefined);
  };
  const fail = () => {
    drop();
    report(false);
    failures++;
    retryAt = Date.now() + retryDelay(failures, random);
    arm(retryAt, connect);
  };
  const close = () => {
    suspend();
    failures = 0;
    retryAt = 0;
    forcedNext = 0;
    probeNext = 0;
    openedOnce = false;
  };
  /**
   * Starts a connection unless one is open or a retry is already set, never before the retry deadline.
   * A revival signal that arrived while the stream was paused is answered now, as `reconnect` would have.
   */
  const open = () => {
    if (typeof EventSource === "undefined" || source || timer) return;
    if (revived) {
      reconnect();
      return;
    }
    if (Date.now() >= retryAt) {
      connect();
      return;
    }
    // Resumed mid-outage: down while it waits, as it would be had it connected and failed again.
    arm(retryAt, connect);
    report(false);
  };
  const force = () => {
    forcedNext = Date.now() + FORCED_GAP_MS / 2 + (FORCED_GAP_MS / 2) * random();
    connect();
  };
  const reconnect = () => {
    if (typeof EventSource === "undefined") return;
    // A hidden page or an offline device holds no stream. The signal waits for the next `open`.
    if (document.visibilityState === "hidden" || navigator.onLine === false) {
      suspend();
      revived = true;
      return;
    }
    revived = false;
    // A connection that proved itself stays, and so does an unproven one younger than the forced gap, so
    // repeated signals coalesce. An older unproven one may be a zombie from a network handoff or a
    // half-open socket a manual retry found, so it is torn down and replaced.
    if (source) {
      if (recovered || Date.now() - openedAt < FORCED_GAP_MS) return;
      drop();
    }
    if (!forcedNext) {
      failures = 0;
      retryAt = 0;
      force();
      return;
    }
    // Later in the same outage: once the gap has passed it connects at once, and before then an attempt
    // set at least as soon answers it. A suspension cleared the retry's timer, so it is set again first.
    if (Date.now() >= forcedNext) {
      force();
      return;
    }
    open();
    if (!source && due > forcedNext) arm(forcedNext, force);
  };
  const wire = (current: EventSource, mark: AccountMark) => {
    // Only the stream this one opened last speaks for it: a replaced one's late events change nothing,
    // and neither do events that arrive after this browser changed accounts.
    const speaks = () => {
      if (current !== source) return false;
      if (accountStill(mark)) return true;
      drop();
      return false;
    };
    const on = (name: string, handle: (data: string) => void) =>
      current.addEventListener(name, (event) => {
        if (speaks() && typeof event.data === "string") handle(event.data);
      });
    if (onInflight)
      on("inflight", (data) => {
        alive();
        try {
          onInflight(JSON.parse(data) as Inflight);
        } catch {
          onChange();
        }
      });
    // A growth notice the caller cannot apply means this stream and the caller disagree about the
    // live reply. Reload, and reconnect so the server starts again from a whole `inflight` event.
    if (onInflightDelta)
      on("inflight-delta", (data) => {
        alive();
        let applied = false;
        try {
          applied = onInflightDelta(JSON.parse(data) as InflightDelta);
        } catch {
          /* Reloads below. */
        }
        if (applied) return;
        onChange();
        // Counts as a failure, so a server that keeps sending growth this caller cannot apply is
        // retried with backoff instead of in a tight reload loop.
        fail();
      });
    on("roster", () => {
      alive();
      onChange();
    });
    for (const [name, handle] of Object.entries(named))
      on(name, (data) => {
        alive();
        handle(data);
      });
    on("ping", (data) => {
      const seconds = Number(data);
      if (Number.isFinite(seconds) && seconds >= 1 && seconds <= 60) pingMs = seconds * 1000;
      alive();
    });
    on("message", () => {
      alive();
      onChange();
    });
    return speaks;
  };
  const notifyOpen = () => {
    const reconnected = openedOnce;
    openedOnce = true;
    refused = false;
    if (options.onOpen) options.onOpen(reconnected);
    else onChange();
  };
  /** The stream in use failed. Its caller hears once per outage when the server turned it away. */
  const lost = (turnedAway: boolean) => {
    fail();
    if (!turnedAway || refused) return;
    refused = true;
    options.onRefused?.();
  };
  /**
   * Speculatively races a fresh connection against an already-open stream that may have gone
   * half-open during sleep or a network switch, without tearing down the existing stream or
   * flashing disconnected UI while the race settles.
   */
  const probe = (immediate = false) => {
    if (typeof EventSource === "undefined") return;
    if (document.visibilityState === "hidden" || navigator.onLine === false) return;
    if (!source || challenger) return;
    const now = Date.now();
    if (now < probeNext) return;
    if (immediate) {
      if (now - openedAt < 1_000) return;
    } else if (now - since < pingMs) {
      return;
    }
    let mark: AccountMark;
    try {
      mark = accountMark();
    } catch {
      return;
    }
    probeNext = now + FORCED_GAP_MS;
    const candidate = (challenger = new EventSource(`/api${withPing(path)}`));
    challengerTimer = setTimeout(() => {
      if (candidate === challenger) dropChallenger();
    }, SPECULATIVE_TIMEOUT_MS);
    wire(candidate, mark);
    candidate.onopen = () => {
      if (candidate !== challenger) return;
      if (!accountStill(mark)) {
        dropChallenger();
        drop();
        return;
      }
      clearTimeout(challengerTimer);
      challengerTimer = undefined;
      challenger = undefined;
      const previous = source;
      source = candidate;
      previous?.close();
      openedAt = since = Date.now();
      pingMs = PING_MS;
      graced = false;
      arm(deadline(), check);
      notifyOpen();
    };
    candidate.onerror = () => {
      const turnedAway = candidate.readyState === EventSource.CLOSED;
      if (candidate === challenger) {
        dropChallenger();
        // The stream it raced may stay half open for a while. Probes are spaced out, so this cannot repeat quickly.
        if (turnedAway && !refused && accountStill(mark)) options.onRefused?.();
        return;
      }
      if (candidate === source) lost(turnedAway);
    };
  };
  const connect = () => {
    dropChallenger();
    clearTimeout(timer);
    timer = undefined;
    let mark: AccountMark;
    try {
      mark = accountMark();
    } catch {
      return;
    }
    const current = (source = new EventSource(`/api${withPing(path)}`));
    openedAt = since = Date.now();
    pingMs = PING_MS;
    recovered = graced = false;
    report(false);
    arm(deadline(), check);
    const speaks = wire(current, mark);
    current.onopen = () => {
      if (!speaks()) return;
      // A connection that took long to open has not proved itself by the time its greeting arrives.
      openedAt = since = Date.now();
      notifyOpen();
    };
    // A refusal, which EventSource never retries, or a drop, which it would retry on the server's 3 seconds.
    current.onerror = () => {
      if (current !== source) return;
      lost(current.readyState === EventSource.CLOSED);
    };
  };
  return { open, suspend, close, reconnect, probe };
}

export interface ManagedStreamConfig {
  path: string;
  onChange: () => void;
  onInflight?: (value: Inflight) => void;
  named?: Record<string, (data: string) => void>;
  onInflightDelta?: (value: InflightDelta) => boolean;
  options?: StreamOptions;
  /** Runs immediately before suspending the stream when the page hides or goes offline. */
  onBeforeSuspend?: () => void;
  /** Runs after reviving the stream on `online` or `agent-interface:reconnect` when visible and online. */
  onRevive?: () => void;
  /** Periodic wake timer interval in ms. Defaults to 45_000; pass 0 to disable. */
  wakeIntervalMs?: number;
}

export interface ManagedStream {
  /** Suspends and reopens (when visible and online) while keeping the outage retry budget. */
  rebind(): void;
  /** Closes the underlying stream, clears any wake timer, and unregisters all browser listeners. */
  close(): void;
}

const DEFAULT_MANAGED_STREAM_WAKE_MS = 45_000;

/**
 * Opens an SSE change stream and binds it to the browser's visibility, focus, online/offline,
 * and `agent-interface:reconnect` lifecycle events so every owner shares one suspension,
 * speculative probe, and revival policy.
 */
export function openManagedStream(config: ManagedStreamConfig): ManagedStream {
  const stream = changeStream(
    config.path,
    config.onChange,
    config.onInflight,
    config.named,
    config.onInflightDelta,
    config.options,
  );
  let closed = false;
  const active = () => document.visibilityState !== "hidden" && navigator.onLine !== false;

  const pause = () => {
    if (closed) return;
    config.onBeforeSuspend?.();
    stream.suspend();
  };

  const wake = () => {
    if (closed) return;
    if (active()) {
      stream.open();
      stream.probe();
    } else {
      pause();
    }
  };

  const focusWake = () => {
    if (closed || !active()) return;
    stream.open();
    stream.probe();
  };

  const revive = () => {
    if (closed) return;
    stream.reconnect();
    stream.probe(true);
    if (active()) config.onRevive?.();
  };

  if (active()) stream.open();
  const intervalMs = config.wakeIntervalMs ?? DEFAULT_MANAGED_STREAM_WAKE_MS;
  const timer =
    intervalMs > 0
      ? setInterval(() => {
          if (closed) return;
          if (active()) {
            stream.open();
            stream.probe();
          } else {
            stream.suspend();
          }
        }, intervalMs)
      : undefined;

  window.addEventListener("online", revive);
  window.addEventListener("offline", pause);
  window.addEventListener("focus", focusWake);
  window.addEventListener("agent-interface:reconnect", revive);
  document.addEventListener("visibilitychange", wake);

  return {
    rebind() {
      if (closed) return;
      stream.suspend();
      if (active()) stream.open();
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      stream.close();
      window.removeEventListener("online", revive);
      window.removeEventListener("offline", pause);
      window.removeEventListener("focus", focusWake);
      window.removeEventListener("agent-interface:reconnect", revive);
      document.removeEventListener("visibilitychange", wake);
    },
  };
}
interface UploadOptions {
  uploadId?: string;
  onProgress?: (sent: number) => void;
  signal?: AbortSignal;
}

export async function uploadFile(
  path: string,
  file: File,
  options: UploadOptions = {},
): Promise<ApiResponse<"POST /bots/:id/uploads">> {
  const { uploadId, signal, onProgress } = options;
  const mark = accountMark();
  if (file.size > MAX_UPLOAD_BYTES) throw new ApiError(tooLarge(file), 413, "file_too_large");
  if (!uploadId || file.size <= UPLOAD_CHUNK_BYTES) return uploadPart(path, file, options);

  // Hash one slice at a time. A retry can safely skip parts only when the entire manifest matches.
  const checksums: string[] = [];
  for (let start = 0; start < file.size; start += UPLOAD_CHUNK_BYTES) {
    signal?.throwIfAborted();
    const bytes = await file.slice(start, start + UPLOAD_CHUNK_BYTES).arrayBuffer();
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    checksums.push(
      Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join(""),
    );
  }
  let offset = 0;
  while (true) {
    if (!accountStill(mark)) throw new AccountChanged();
    const end = Math.min(offset + UPLOAD_CHUNK_BYTES, file.size);
    const part = new File([file.slice(offset, end)], file.name, { type: file.type });
    let receipt: ApiResponse<"PUT /bots/:id/uploads">;
    try {
      receipt = await uploadPart(
        path,
        part,
        {
          uploadId,
          ...(signal !== undefined ? { signal } : {}),
          onProgress: (sent) => onProgress?.((offset + sent * part.size) / file.size),
        },
        {
          "Upload-Offset": String(offset),
          "Upload-Length": String(file.size),
          "Upload-Checksums": checksums.join(","),
        },
      );
    } catch (error) {
      // A server predating chunk support only accepts a whole multipart POST.
      if (
        !offset &&
        error instanceof ApiError &&
        [404, 405].includes(error.status) &&
        accountStill(mark)
      )
        return uploadPart(path, file, options);
      throw error;
    }
    if (receipt?.offset === file.size && receipt.file?.id) return receipt.file;
    if (
      !receipt ||
      receipt.file ||
      !Number.isSafeInteger(receipt.offset) ||
      receipt.offset < end ||
      receipt.offset >= file.size ||
      receipt.offset % UPLOAD_CHUNK_BYTES !== 0
    )
      throw new ApiError("The server returned an invalid upload offset.", 502, "INVALID_RESPONSE");
    offset = receipt.offset;
    onProgress?.(offset / file.size);
  }
}

// Fetch cannot report request progress, so attachments use XHR. A stall, not a slow link, times out.
function uploadPart<T>(
  path: string,
  file: File,
  { uploadId, onProgress, signal }: UploadOptions,
  chunk?: Record<string, string>,
) {
  return new Promise<T>((resolve, reject) => {
    const mark = accountMark();
    const request = new XMLHttpRequest();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stalled = false;
    const watch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        request.abort();
      }, 60_000);
    };
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      settle();
    };
    const cancel = () => request.abort();
    request.open(chunk ? "PUT" : "POST", `/api${path}`);
    if (uploadId) request.setRequestHeader("Upload-Id", uploadId);
    if (chunk)
      for (const [key, value] of Object.entries(chunk)) request.setRequestHeader(key, value);
    request.setRequestHeader("X-CSRF-Token", csrf);
    request.upload.onprogress = (event) => {
      watch();
      if (event.lengthComputable) onProgress?.(event.loaded / event.total);
    };
    request.onload = () =>
      finish(() => {
        // A file uploaded for an account this browser no longer acts for joins no draft.
        if (!accountStill(mark)) return reject(new AccountChanged());
        let data: Record<string, unknown> = {};
        try {
          data = request.responseText
            ? (JSON.parse(request.responseText) as Record<string, unknown>)
            : {};
        } catch {
          if (request.status < 300)
            return reject(
              new ApiError(
                "The app returned an unreadable response. Try attaching the file again.",
                502,
                "INVALID_RESPONSE",
              ),
            );
        }
        if (request.status >= 200 && request.status < 300) resolve(data as T);
        else {
          const detail = typeof data?.detail === "string" ? data.detail : undefined;
          const err = typeof data?.error === "string" ? data.error : undefined;
          const code = typeof data?.code === "string" ? data.code : undefined;
          const error = new ApiError(
            detail || err || `Upload failed (${request.status})`,
            request.status,
            code as ErrorCode | undefined,
          );
          tellSessionLost(path, error);
          reject(error);
        }
      });
    request.onerror = () =>
      finish(() =>
        reject(
          new ApiError(
            "Can't reach the app. Check the connection and try again.",
            503,
            "CONNECTION_UNAVAILABLE",
          ),
        ),
      );
    request.onabort = () =>
      finish(() =>
        reject(
          stalled
            ? new ApiError(
                "The upload stopped making progress. Try again.",
                504,
                "CONNECTION_UNAVAILABLE",
              )
            : new DOMException("Upload canceled", "AbortError"),
        ),
      );
    if (signal?.aborted) return reject(new DOMException("Upload canceled", "AbortError"));
    signal?.addEventListener("abort", cancel, { once: true });
    const form = new FormData();
    form.append("file", file);
    watch();
    request.send(form);
  });
}
/**
 * A bot's message queue, for harnesses that hold messages sent during a turn until the next one.
 * Each change answers with the queue as it now stands. A 409 means the message already started.
 */
export const queueApi = {
  read: (botId: string, signal?: AbortSignal) =>
    request("GET /bots/:id/queue", {
      params: { id: botId },
      ...(signal !== undefined ? { signal } : {}),
    }),
  edit: (botId: string, itemId: string, text: string, expectedRevision?: number) =>
    request("PATCH /bots/:id/queue/:itemId", {
      params: { id: botId, itemId },
      body: expectedRevision === undefined ? { text } : { text, expectedRevision },
    }),
  /** Moves the message in front of `beforeItemId`, or to the end for null. */
  reorder: (botId: string, itemId: string, beforeItemId: string | null) =>
    request("POST /bots/:id/queue/:itemId/reorder", {
      params: { id: botId, itemId },
      body: { beforeItemId },
    }),
  sendNow: (botId: string, itemId: string) =>
    request("POST /bots/:id/queue/:itemId/send-now", { params: { id: botId, itemId } }),
  cancel: (botId: string, itemId: string) =>
    request("DELETE /bots/:id/queue/:itemId", { params: { id: botId, itemId } }),
};
