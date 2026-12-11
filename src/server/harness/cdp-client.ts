import WebSocket from "ws";
import { rawDataText } from "../raw-data-text.js";

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  title?: string;
  webSocketDebuggerUrl?: string;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

export type CdpSend = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export type CdpEventSubscribe = (
  method: string,
  handler: (params: Record<string, unknown>) => void,
) => () => void;

/**
 * Lightweight single-command Chrome DevTools Protocol client over a loopback WebSocket.
 */
export class CdpClient {
  constructor(private readonly port: number) {}

  async isReady(): Promise<boolean> {
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/json/version`, {
        signal: AbortSignal.timeout(1500),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * Asks the browser answering on this port to quit with the browser-level `Browser.close`
   * command. Always dials this client's loopback port, whatever host the endpoint advertises.
   * Best effort: callers confirm the port actually went quiet with `isReady()`.
   */
  async closeBrowser(timeoutMs = 3_000): Promise<void> {
    let path: string;
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/json/version`, {
        signal: AbortSignal.timeout(1500),
      });
      if (!response.ok) return;
      const info = (await response.json()) as { webSocketDebuggerUrl?: unknown };
      if (typeof info.webSocketDebuggerUrl !== "string") return;
      path = new URL(info.webSocketDebuggerUrl).pathname;
    } catch {
      return;
    }
    if (!path.startsWith("/devtools/browser/")) return;
    const socket = new WebSocket(`ws://127.0.0.1:${this.port}${path}`, {
      handshakeTimeout: timeoutMs,
    });
    socket.on("error", () => {});
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        socket.terminate();
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref();
      socket.once("open", () => socket.send(JSON.stringify({ id: 1, method: "Browser.close" })));
      // Chrome may drop the socket while quitting instead of answering.
      socket.on("message", finish);
      socket.once("close", finish);
      socket.once("error", finish);
    });
  }

  private async pageTargetUrl(signal?: AbortSignal): Promise<string> {
    const response = await fetch(`http://127.0.0.1:${this.port}/json/list`, {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
        : AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Browser debugging endpoint is unavailable.");
    const targets = (await response.json()) as CdpTarget[];
    const page = targets.find(
      (target) =>
        target.type === "page" &&
        typeof target.webSocketDebuggerUrl === "string" &&
        !target.url.startsWith("devtools://"),
    );
    if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    const created = await fetch(`http://127.0.0.1:${this.port}/json/new?about:blank`, {
      method: "PUT",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
        : AbortSignal.timeout(5000),
    });
    if (!created.ok) throw new Error("No browser tab is open on the shared desktop.");
    const next = (await created.json()) as CdpTarget;
    if (!next.webSocketDebuggerUrl) throw new Error("No browser debugging socket is available.");
    return next.webSocketDebuggerUrl;
  }

  async withPage<T>(
    fn: (send: CdpSend, onEvent: CdpEventSubscribe) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) throw new Error("The browser action was cancelled.");
    const wsUrl = await this.pageTargetUrl(signal);
    if (signal?.aborted) throw new Error("The browser action was cancelled.");
    // A bounded handshake keeps a wedged DevTools endpoint from holding the computer lease forever.
    const socket = new WebSocket(wsUrl, { handshakeTimeout: 10_000 });
    // Keep a no-op error listener attached for the socket's entire lifetime so ws.terminate()
    // during CONNECTING can never raise an uncaught 'error' event on the Node event loop.
    socket.on("error", () => {});
    let nextId = 1;
    const pending = new Map<
      number,
      { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
    >();
    const eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
    let cleanedUp = false;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      for (const entry of pending.values()) entry.reject(new Error("Browser connection closed."));
      pending.clear();
      eventListeners.clear();
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
        socket.terminate();
    };

    const onAbort = () => cleanup();

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const done = (finish: () => void) => {
          if (settled) return;
          settled = true;
          socket.off("open", onOpen);
          socket.off("error", onError);
          socket.off("close", onClose);
          signal?.removeEventListener("abort", onHandshakeAbort);
          finish();
        };
        const onOpen = () => done(resolve);
        const onError = (err: Error) => done(() => reject(err));
        const onClose = () => done(() => reject(new Error("Browser connection closed.")));
        const onHandshakeAbort = () => {
          done(() => reject(new Error("The browser action was cancelled.")));
          cleanup();
        };
        if (signal?.aborted) {
          onHandshakeAbort();
          return;
        }
        socket.once("open", onOpen);
        socket.once("error", onError);
        socket.once("close", onClose);
        signal?.addEventListener("abort", onHandshakeAbort, { once: true });
      });
      if (signal?.aborted) throw new Error("The browser action was cancelled.");
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.on("error", cleanup);
      socket.on("message", (raw) => {
        try {
          const message = JSON.parse(rawDataText(raw)) as CdpMessage;
          if (typeof message.id === "number") {
            const entry = pending.get(message.id);
            if (!entry) return;
            pending.delete(message.id);
            if (message.error)
              entry.reject(new Error(message.error.message || "CDP command failed."));
            else entry.resolve(message.result ?? {});
          } else if (typeof message.method === "string") {
            const handlers = eventListeners.get(message.method);
            if (!handlers) return;
            const params = message.params ?? {};
            for (const handler of [...handlers]) handler(params);
          }
        } catch {
          /* Ignore malformed CDP frames. */
        }
      });
      socket.on("close", cleanup);

      const onEvent: CdpEventSubscribe = (method, handler) => {
        let handlers = eventListeners.get(method);
        if (!handlers) {
          handlers = new Set();
          eventListeners.set(method, handlers);
        }
        handlers.add(handler);
        return () => {
          handlers?.delete(handler);
          if (handlers?.size === 0) eventListeners.delete(method);
        };
      };

      const send: CdpSend = (method, params = {}) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error("The browser action was cancelled."));
            return;
          }
          if (socket.readyState !== WebSocket.OPEN) {
            reject(new Error("Browser socket is not open."));
            return;
          }
          const id = nextId++;
          pending.set(id, { resolve, reject });
          socket.send(JSON.stringify({ id, method, params }), (error) => {
            if (error) {
              pending.delete(id);
              reject(error);
            }
          });
        });

      return await fn(send, onEvent);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      cleanup();
    }
  }
}
