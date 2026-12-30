import type { Readable, Writable } from "node:stream";

interface CdpTarget {
  targetId: string;
  type: string;
  url: string;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
  sessionId?: string;
}

export type CdpSend = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export type CdpEventSubscribe = (
  method: string,
  handler: (params: Record<string, unknown>) => void,
) => () => void;

type CdpListener = (method: string, params: Record<string, unknown>, sessionId?: string) => void;

const unavailable = "Browser debugging endpoint is unavailable.";
const connectionClosed = "Browser connection closed.";
const cancelled = "The browser action was cancelled.";
// A screenshot is a few MB. Anything this large is not a DevTools reply.
const maxMessageBytes = 64 * 1024 * 1024;

/**
 * The DevTools connection to the Chrome this server launched with `--remote-debugging-pipe`:
 * NUL-delimited JSON written to the browser's fd 3 and read from its fd 4. Only the process that
 * spawned Chrome holds those pipes, so no other local process can reach the browser this way.
 */
export class CdpPipe {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      sessionId?: string;
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    }
  >();
  private readonly listeners = new Set<CdpListener>();
  private partial: Buffer[] = [];
  private partialBytes = 0;
  private ended = false;

  constructor(
    private readonly toBrowser: Writable,
    private readonly fromBrowser: Readable,
  ) {
    fromBrowser.on("data", (chunk: Buffer) => this.receive(chunk));
    // Error listeners stay attached for the streams' lifetime: a write to a dead browser raises
    // EPIPE asynchronously, and it must never reach the process as an uncaught 'error'.
    fromBrowser.on("error", () => this.close());
    toBrowser.on("error", () => this.close());
    fromBrowser.once("end", () => this.close());
    fromBrowser.once("close", () => this.close());
  }

  get closed(): boolean {
    return this.ended;
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    { sessionId, signal }: { sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error(cancelled));
      if (this.ended) return reject(new Error(connectionClosed));
      const id = this.nextId++;
      const onAbort = () => {
        this.pending.delete(id);
        reject(new Error(cancelled));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        ...(sessionId !== undefined ? { sessionId } : {}),
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      this.toBrowser.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  subscribe(listener: CdpListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    for (const entry of this.pending.values()) entry.reject(new Error(connectionClosed));
    this.pending.clear();
    this.listeners.clear();
    this.partial = [];
    this.toBrowser.destroy();
    this.fromBrowser.destroy();
  }

  private receive(chunk: Buffer) {
    let start = 0;
    for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
      this.partial.push(chunk.subarray(start, end));
      const frame = Buffer.concat(this.partial).toString("utf8");
      this.partial = [];
      this.partialBytes = 0;
      start = end + 1;
      this.dispatch(frame);
    }
    if (start === chunk.length) return;
    this.partial.push(chunk.subarray(start));
    this.partialBytes += chunk.length - start;
    if (this.partialBytes > maxMessageBytes) this.close();
  }

  private dispatch(frame: string) {
    try {
      const message = JSON.parse(frame) as CdpMessage;
      if (typeof message.id === "number") {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message || "CDP command failed."));
        else entry.resolve(message.result ?? {});
      } else if (typeof message.method === "string") {
        const params = message.params ?? {};
        // A tab that closes or crashes takes its session with it; its commands never answer.
        if (message.method === "Target.detachedFromTarget") {
          for (const [id, entry] of this.pending) {
            if (entry.sessionId !== params.sessionId) continue;
            this.pending.delete(id);
            entry.reject(new Error(connectionClosed));
          }
        }
        for (const listener of [...this.listeners])
          listener(message.method, params, message.sessionId);
      }
    } catch {
      /* Ignore malformed CDP frames. */
    }
  }
}

/** The signal, or a deadline of its own, whichever fires first. */
const bounded = (signal: AbortSignal | undefined, ms: number) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

/**
 * Lightweight single-tab Chrome DevTools Protocol client over the managed browser's pipe.
 */
export class CdpClient {
  constructor(private readonly browser: () => CdpPipe | undefined) {}

  async isReady(): Promise<boolean> {
    const pipe = this.browser();
    if (!pipe || pipe.closed) return false;
    try {
      await pipe.send("Browser.getVersion", {}, { signal: AbortSignal.timeout(1500) });
      return true;
    } catch {
      return false;
    }
  }

  private async attach(pipe: CdpPipe, targetId: string, signal: AbortSignal): Promise<string> {
    const attaching = pipe.send(
      "Target.attachToTarget",
      { targetId, flatten: true },
      { signal: AbortSignal.timeout(10_000) },
    );
    attaching.catch(() => {});
    let onAbort = () => {};
    try {
      const result = await Promise.race([
        attaching,
        new Promise<never>((_, reject) => {
          if (signal.aborted) return reject(new Error(cancelled));
          onAbort = () => reject(new Error(cancelled));
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      return String(result.sessionId);
    } catch (error) {
      // A session that arrives after the caller gave up is still ours to close.
      void attaching.then(
        (result) => this.detach(pipe, String(result.sessionId)),
        () => {},
      );
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private detach(pipe: CdpPipe, sessionId: string) {
    pipe.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }

  /** 2 for the focused tab, 1 for a visible one, 0 for the rest or a tab that does not answer. */
  private async attention(pipe: CdpPipe, targetId: string, signal: AbortSignal) {
    let sessionId: string | undefined;
    try {
      sessionId = await this.attach(pipe, targetId, signal);
      const answer = await pipe.send(
        "Runtime.evaluate",
        {
          expression: 'document.hasFocus() ? 2 : document.visibilityState === "visible" ? 1 : 0',
          returnByValue: true,
        },
        { sessionId, signal: bounded(signal, 1000) },
      );
      return Number((answer.result as { value?: number } | undefined)?.value ?? 0);
    } catch {
      return 0;
    } finally {
      if (sessionId) this.detach(pipe, sessionId);
    }
  }

  /** The tab the person is looking at, opening one when there is none. */
  private async pageTarget(pipe: CdpPipe, signal: AbortSignal): Promise<string> {
    const listed = await pipe.send("Target.getTargets", {}, { signal: bounded(signal, 5000) });
    const pages = (listed.targetInfos as CdpTarget[]).filter(
      (target) => target.type === "page" && !target.url.startsWith("devtools://"),
    );
    if (!pages.length) {
      const created = await pipe.send(
        "Target.createTarget",
        { url: "about:blank" },
        { signal: bounded(signal, 5000) },
      );
      if (typeof created.targetId !== "string")
        throw new Error("No browser tab is open on the shared desktop.");
      return created.targetId;
    }
    const [first] = pages;
    if (!first) throw new Error("No browser tab is open on the shared desktop.");
    if (pages.length === 1) return first.targetId;
    // Chrome does not list tabs by recent use, so each one is asked.
    const scores = await Promise.all(
      pages.map((page) => this.attention(pipe, page.targetId, signal)),
    );
    return (pages[scores.indexOf(Math.max(...scores))] ?? first).targetId;
  }

  async withPage<T>(
    fn: (send: CdpSend, onEvent: CdpEventSubscribe) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) throw new Error(cancelled);
    const pipe = this.browser();
    if (!pipe || pipe.closed) throw new Error(unavailable);
    // Bounds the handshake even without a caller's signal, so a wedged browser cannot hold the
    // computer lease forever.
    const active = signal ?? new AbortController().signal;
    let sessionId: string;
    try {
      sessionId = await this.attach(pipe, await this.pageTarget(pipe, active), active);
    } catch (error) {
      throw signal?.aborted ? new Error(cancelled) : error;
    }

    const eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
    const unsubscribe = pipe.subscribe((method, params, from) => {
      if (from !== sessionId) return;
      for (const handler of [...(eventListeners.get(method) ?? [])]) handler(params);
    });
    let detached = false;
    // Detaching drops this session's interception and listeners, as closing a socket did.
    const release = () => {
      if (detached) return;
      detached = true;
      unsubscribe();
      eventListeners.clear();
      this.detach(pipe, sessionId);
    };
    signal?.addEventListener("abort", release, { once: true });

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
      pipe.send(method, params, {
        sessionId,
        ...(signal !== undefined ? { signal } : {}),
      });

    try {
      if (signal?.aborted) throw new Error(cancelled);
      return await fn(send, onEvent);
    } finally {
      signal?.removeEventListener("abort", release);
      release();
    }
  }
}
