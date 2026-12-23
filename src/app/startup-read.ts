import { accountRecordIs, onAccountEnd } from "./account-epoch";

/**
 * The read public/boot.js starts from the page's <head>, before this bundle has downloaded: the app's
 * first bootstrap. The first api() read of the same path takes it, once, instead of asking again. A
 * read that does not match this shape or path is never taken: the app reads for itself, as it does
 * without boot.js.
 *
 * A read started before the bundle can only hand over its Response, which then goes through every check
 * api() makes of its own.
 */
type StartupRead = {
  /** The account record's text when boot.js started the read, "" for none. */
  epoch: string;
  path: string;
  response: PromiseLike<Response>;
  abort(): void;
};
declare global {
  interface Window {
    __wildbotsStartup?: unknown;
  }
}

const isRead = (value: unknown): value is StartupRead => {
  const read = value as Partial<StartupRead> | null;
  return (
    !!read &&
    typeof read === "object" &&
    typeof read.epoch === "string" &&
    typeof read.path === "string" &&
    typeof read.abort === "function" &&
    typeof read.response?.then === "function"
  );
};

/** Lets the read go unused. */
function dropStartupRead() {
  if (typeof window === "undefined") return;
  const held = window.__wildbotsStartup;
  window.__wildbotsStartup = undefined;
  if (isRead(held)) held.abort();
}
// A sign-in, sign-out or switched account, in this tab or another: the read carried the old cookie.
onAccountEnd(dropStartupRead);

/**
 * The startup read of `path`, if boot.js made one and nothing has taken it. `signal` is the caller's
 * request deadline and cancellation, which abort it too. A read that failed on its own hands over to
 * `fallback`, the caller's own request, so a failure costs only the head start.
 */
export function takeStartupRead(
  path: string,
  signal: AbortSignal,
  fallback: () => Promise<Response>,
): Promise<Response> | undefined {
  if (typeof window === "undefined") return undefined;
  const read = window.__wildbotsStartup;
  if (!isRead(read) || read.path !== path) return undefined;
  // Made under another account record: the cookie it carried may be another account's.
  if (!accountRecordIs(read.epoch)) {
    dropStartupRead();
    return undefined;
  }
  window.__wildbotsStartup = undefined;
  const abort = () => read.abort();
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  // An answer that arrives after the record changed is discarded by api(), as any answer is.
  return Promise.resolve(read.response).then(
    (response) => response,
    (error: unknown) => {
      if (signal.aborted) throw error;
      return fallback();
    },
  );
}
