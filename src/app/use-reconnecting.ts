import { useCallback, useEffect, useInsertionEffect, useRef, useState } from "react";
import { ApiError } from "../client-api";
import { isChunkFailure, useRaise } from "./chunk-failure";
import { needsConfirmation } from "../components/ConfirmIdentity";

export type Connection = "connecting" | "connected" | "reconnecting" | "ended" | "failed";

const RETRY_DELAY = 2500;
/** A connection that keeps failing backs off to this, so a long outage is not hammered every 2.5 seconds. */
const MAX_RETRY_DELAY = 30_000;
/** A hidden tab or an offline device cannot use a connection, so nothing retries until it can. */
const unavailable = () => document.visibilityState === "hidden" || navigator.onLine === false;

export function connectionFailure(cause: unknown, fallback: string) {
  // The general request helper discusses chat drafts. Computer errors need their own context.
  return cause instanceof ApiError && cause.code === "CONNECTION_UNAVAILABLE"
    ? fallback
    : cause instanceof Error
      ? cause.message
      : fallback;
}

function retryable(cause: unknown) {
  return !(cause instanceof ApiError && [401, 403].includes(cause.status));
}

/** What a connection attempt can do while it runs; everything stops when it is replaced or unmounted. */
export type Attachment = {
  signal: AbortSignal;
  connected: () => void;
  /** Shows the message, runs the teardown and tries again after a pause. */
  retry: (message: string) => void;
  /** Marks the session ended without retrying. */
  ended: () => void;
  /** Reports a non-fatal runtime error without dropping the attachment. */
  reportError: (message: string) => void;
  /** Registers teardown for this attempt. */
  onCleanup: (teardown: () => void) => void;
};

/**
 * The connection state of a desktop or terminal attachment, and the ladder for a failed attempt: a retired
 * chunk is raised, a request to confirm identity is handed to the caller, a refusal ends the attempt, and
 * anything else retries. `connect` runs again for each attempt and reports a lost stream through `retry`.
 */
export function useReconnecting(
  connect: (attachment: Attachment) => Promise<void>,
  {
    fallback,
    onReauthenticate,
    onRetry,
    canRetry,
    pauseWhileHidden,
  }: {
    /** Shown when a failed attempt has no better message. */
    fallback: string;
    /** Without it, a request to confirm identity fails the attempt like any other refusal. */
    onReauthenticate?: () => void;
    /** Runs before each retry is scheduled. */
    onRetry?: () => void;
    /** False once the caller ended the session on purpose. */
    canRetry?: () => boolean;
    /** Disconnects while the page is hidden and connects again when it shows, as a live view should. */
    pauseWhileHidden?: boolean;
  },
) {
  const [connection, setConnection] = useState<Connection>("connecting");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const raise = useRaise();
  const cancelConnection = useRef<() => void>(() => {});
  // Consecutive failed attempts, for the retry's backoff, and whether a retry waits for the page to be usable.
  const failures = useRef(0);
  const waiting = useRef(false);
  const [away, setAway] = useState(
    () => !!pauseWhileHidden && document.visibilityState === "hidden",
  );
  const [prevAway, setPrevAway] = useState(away);
  if (prevAway !== away) {
    setPrevAway(away);
    if (away) setConnection("reconnecting");
    else setConnection("connecting");
  }
  const latest = useRef({ connect, onReauthenticate, onRetry, canRetry, raise });
  useInsertionEffect(() => {
    latest.current = { connect, onReauthenticate, onRetry, canRetry, raise };
  });
  useEffect(() => {
    const changed = () => {
      if (pauseWhileHidden) setAway(document.visibilityState === "hidden");
      if (waiting.current && !unavailable()) {
        waiting.current = false;
        setAttempt((value) => value + 1);
      }
    };
    document.addEventListener("visibilitychange", changed);
    window.addEventListener("online", changed);
    return () => {
      document.removeEventListener("visibilitychange", changed);
      window.removeEventListener("online", changed);
    };
  }, [pauseWhileHidden]);
  useEffect(() => {
    // A hidden page holds no live view; the effect's cleanup already closed the one it had.
    if (away) {
      latest.current.onRetry?.();
      return;
    }
    const controller = new AbortController();
    const teardowns: Array<() => void> = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retried = false;
    cancelConnection.current = () => {
      controller.abort();
      clearTimeout(timer);
    };
    const attachment: Attachment = {
      signal: controller.signal,
      connected: () => {
        if (controller.signal.aborted) return;
        failures.current = 0;
        setConnection("connected");
        setError("");
      },
      retry: (message) => {
        if (retried || controller.signal.aborted || latest.current.canRetry?.() === false) return;
        retried = true;
        latest.current.onRetry?.();
        setError(message);
        setConnection("reconnecting");
        clearTimeout(timer);
        const delay = Math.min(RETRY_DELAY * 2 ** failures.current++, MAX_RETRY_DELAY);
        timer = setTimeout(() => {
          if (controller.signal.aborted || latest.current.canRetry?.() === false) return;
          // Hidden or offline: wait for the page to show or the network to return instead of retrying blind.
          if (unavailable()) waiting.current = true;
          else setAttempt((value) => value + 1);
        }, delay);
      },
      ended: () => {
        if (controller.signal.aborted) return;
        setConnection("ended");
        setError("");
      },
      reportError: (message) => {
        if (controller.signal.aborted) return;
        setError(message);
      },
      onCleanup: (teardown) => {
        teardowns.push(teardown);
      },
    };
    latest.current.connect(attachment).catch((cause) => {
      if (controller.signal.aborted) return;
      if (needsConfirmation(cause) && latest.current.onReauthenticate) {
        latest.current.onReauthenticate();
        return;
      }
      // A retired chunk never comes back for this page, so surface it rather than reconnect forever.
      if (isChunkFailure(cause)) {
        latest.current.raise(cause);
        return;
      }
      const message = connectionFailure(cause, fallback);
      if (retryable(cause)) attachment.retry(message);
      else {
        setConnection("failed");
        setError(message);
      }
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
      for (const teardown of teardowns) teardown();
    };
  }, [attempt, fallback, away]);
  const reconnect = useCallback(() => {
    failures.current = 0;
    waiting.current = false;
    setAttempt((value) => value + 1);
  }, []);
  const stop = useCallback(() => cancelConnection.current(), []);
  return { connection, setConnection, error, setError, reconnect, stop };
}
