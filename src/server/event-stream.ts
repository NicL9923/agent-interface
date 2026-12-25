import type { FastifyReply } from "fastify";
import { httpError } from "./http-error.js";
import { markStream } from "./request-log.js";

/** Maximum concurrent SSE streams allowed per signed-in user across all stream endpoints. */
export const MAX_STREAMS_PER_USER = 32;
/** Maximum unsent buffered bytes allowed on an SSE socket before the stream is evicted. */
export const MAX_STREAM_BUFFERED_BYTES = 2 * 1024 * 1024;
// Tracks open streams per user scoped to each app's `streams` set, so independent app instances in tests do not collide.
const userStreamCounts = new WeakMap<Set<() => void>, Map<string, number>>();
// Each open stream's own access check, by the same `streams` set.
const streamChecks = new WeakMap<Set<() => void>, Set<() => void>>();

/** Ends every open stream whose viewer has just lost access, without waiting for it to send. */
export function recheckStreams(streams: Set<() => void>) {
  for (const check of [...(streamChecks.get(streams) ?? [])]) check();
}

/** How often a stream pings: the iOS app and older web bundles expect `data: ping` this often. */
export const PING_MS = 25_000;
/**
 * How often a stream opened with `?ping=10` pings, with `data: 10` naming the interval. The web client
 * and iOS app opt in so they can tell a silently dead stream within 25 seconds, and read the interval
 * from each ping, so a server that ignores the parameter is never taken for a dead one.
 */
export const FAST_PING_MS = 10_000;
/** The longest interval a stream may ask for: proxies close streams that stay silent much longer. */
export const SLOWEST_PING_S = 60;
/**
 * The ping a stream sends after it has been quiet this long. `?ping=N` for a whole number of seconds
 * from 10 to 60, written plainly, pings at once and then every N seconds, naming N; any other query
 * keeps the original 25-second `data: ping`.
 */
export function pingFor(query: unknown): { every: number; text: string; atOpen: boolean } {
  const asked = (query as Record<string, unknown> | undefined)?.ping;
  const seconds = typeof asked === "string" && /^[1-9]\d$/.test(asked) ? Number(asked) : 0;
  return seconds >= FAST_PING_MS / 1000 && seconds <= SLOWEST_PING_S
    ? { every: seconds * 1000, text: `event: ping\ndata: ${seconds}\n\n`, atOpen: true }
    : { every: PING_MS, text: "event: ping\ndata: ping\n\n", atOpen: false };
}

/**
 * An open server-sent event stream. `send` reports whether the text was written: false once the
 * stream ended or the viewer lost access.
 */
export type EventStream = {
  send: (text: string) => boolean;
  /**
   * Whether the client has taken in what was already written, past the socket's buffer. When it has not,
   * `retry` runs once it has, once however often this is asked meanwhile, and never after the stream ends.
   */
  writable: (retry: () => void) => boolean;
  end: () => void;
};

/**
 * Follows an event stream request's connection from the start of its handler, so setup that
 * awaits can tell when the client left meanwhile. Call it before the handler's first await, check
 * `closed` after each await, and reserve what teardown undoes only in `open`'s `reserve`.
 */
export function eventStreamConnection(reply: FastifyReply) {
  markStream(reply.request);
  const response = reply.raw;
  let closed = response.destroyed || response.writableEnded;
  const left = () => {
    closed = true;
  };
  response.once("close", left);
  return {
    get closed() {
      return closed;
    },
    /** Ends a request whose client left during setup, sending nothing. */
    abandon() {
      response.off("close", left);
      reply.hijack();
      response.destroy();
    },
    /**
     * Runs `reserve`, which registers everything `teardown` undoes, then opens the stream. A client
     * that already left ends it at once. `teardown` runs once however this ends: when the stream
     * ends, or when reserving or opening throws, which rethrows, even if teardown itself threw.
     */
    open(
      streams: Set<() => void>,
      options: {
        allowed: () => boolean;
        teardown: () => void;
        reserve?: () => void;
        onDenied?: () => Error;
        maxBufferedBytes?: number;
      },
    ): EventStream {
      response.off("close", left);
      if (!options.allowed()) {
        throw (
          options.onDenied?.() ?? httpError(401, "Sign in required", { code: "session_expired" })
        );
      }
      const userId = reply.request.user?.id;
      let counts: Map<string, number> | undefined;
      let counted = false;
      if (userId) {
        counts = userStreamCounts.get(streams);
        if (!counts) {
          counts = new Map<string, number>();
          userStreamCounts.set(streams, counts);
        }
        if ((counts.get(userId) ?? 0) >= MAX_STREAMS_PER_USER)
          throw httpError(429, "Too many open live update streams.");
      }
      let torn = false;
      const teardown = () => {
        if (torn) return;
        torn = true;
        if (counted && userId && counts) {
          const remaining = (counts.get(userId) ?? 1) - 1;
          if (remaining > 0) counts.set(userId, remaining);
          else counts.delete(userId);
        }
        options.teardown();
      };
      try {
        if (userId && counts) {
          counts.set(userId, (counts.get(userId) ?? 0) + 1);
          counted = true;
        }
        options.reserve?.();
        return openEventStream(
          reply,
          streams,
          {
            allowed: options.allowed,
            teardown,
            ping: pingFor(reply.request.query),
            maxBufferedBytes: options.maxBufferedBytes ?? MAX_STREAM_BUFFERED_BYTES,
          },
          closed,
        );
      } catch (error) {
        teardown();
        throw error;
      }
    },
  };
}

/**
 * Opens a server-sent event stream on a hijacked reply. Every send first checks `allowed`
 * and ends the stream instead once it fails. Ending runs `teardown` once, and `streams`
 * holds each open stream's end so shutdown can close them.
 */
function openEventStream(
  reply: FastifyReply,
  streams: Set<() => void>,
  options: {
    allowed: () => boolean;
    teardown: () => void;
    ping: ReturnType<typeof pingFor>;
    maxBufferedBytes: number;
  },
  closed: boolean,
): EventStream {
  reply.hijack();
  const response = reply.raw;
  let ended = false,
    draining = false,
    needDrainObserved = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let onRetryDrain: (() => void) | undefined;
  const onDrain = () => {
    needDrainObserved = false;
  };
  const send = (text: string) => {
    if (!options.allowed()) {
      close();
      return false;
    }
    if (ended) return false;
    if (response.destroyed) {
      close();
      return false;
    }
    if (response.writableLength > options.maxBufferedBytes) {
      evict();
      return false;
    }
    const ok = response.write(text);
    if (ok === false || response.writableNeedDrain) needDrainObserved = true;
    // Clients count any event as a sign of life, so a busy stream needs no ping: the next one is due a
    // whole interval after this write. `refresh` moves the existing timer without allocating another.
    heartbeat?.refresh();
    return true;
  };
  const writable = (retry: () => void) => {
    if (ended) return false;
    if (!response.writableNeedDrain) return true;
    if (!draining) {
      draining = true;
      onRetryDrain = () => {
        draining = false;
        onRetryDrain = undefined;
        if (!ended) retry();
      };
      response.once("drain", onRetryDrain);
    }
    return false;
  };
  function end(destroy = false) {
    if (ended) return;
    ended = true;
    clearInterval(heartbeat);
    streams.delete(close);
    streamChecks.get(streams)?.delete(recheck);
    response.off("close", close);
    response.off("error", close);
    response.off("drain", onDrain);
    if (onRetryDrain) {
      response.off("drain", onRetryDrain);
      onRetryDrain = undefined;
    }
    try {
      options.teardown();
    } finally {
      if (destroy) response.destroy();
      else response.end();
    }
  }
  const close = () => end(false);
  const evict = () => end(true);
  const recheck = () => {
    if (!options.allowed()) close();
  };
  // The close event already fired for a client that left during setup.
  if (closed || response.destroyed || !options.allowed()) {
    close();
    return { send, writable, end: close };
  }
  // A hijacked reply writes its own headers, so the hooks' security headers are copied over.
  response.writeHead(200, {
    ...(reply.getHeaders() as Record<string, string | number | string[]>),
    "Content-Type": "text/event-stream; charset=utf-8",
    // Caddy's encode handler would hold notices in its compressor; it skips an encoded body.
    "Content-Encoding": "identity",
    "X-Accel-Buffering": "no",
    // An ended stream's connection is never reused, so shutdown need not wait for it.
    Connection: "close",
  });
  // Pings keep proxies from closing a quiet stream and let the client notice a dead one. Only a stream
  // that has been quiet for a whole interval pings; each real event restarts the wait.
  heartbeat = setInterval(() => {
    if (!options.allowed() || ended) {
      close();
      return;
    }
    if (response.writableLength > options.maxBufferedBytes) {
      evict();
      return;
    }
    if (response.writableNeedDrain) {
      if (needDrainObserved) {
        evict();
        return;
      }
      needDrainObserved = true;
      return;
    }
    needDrainObserved = false;
    if (response.write(options.ping.text) === false || response.writableNeedDrain) {
      needDrainObserved = true;
    }
  }, options.ping.every);
  heartbeat.unref?.();
  streams.add(close);
  let checks = streamChecks.get(streams);
  if (!checks) streamChecks.set(streams, (checks = new Set()));
  checks.add(recheck);
  response.on("close", close);
  response.on("error", close);
  response.on("drain", onDrain);
  // Clients refetch on open; an initial notice would duplicate that read. A fast-ping stream pings at
  // once, so its client learns the interval before it could mistake silence for a dead stream.
  const opened = response.write(`retry: 3000\n\n${options.ping.atOpen ? options.ping.text : ""}`);
  if (opened === false || response.writableNeedDrain) needDrainObserved = true;
  return { send, writable, end: close };
}
