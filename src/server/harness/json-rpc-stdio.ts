/*
 * Adapted from pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.
 * See the MIT license notice in codex-driver.ts.
 */
import type { SpawnOptionsWithoutStdio } from "node:child_process";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import type { ChildEnv } from "../child-env.js";
import { spawn } from "../child-process.js";
import {
  HARNESS_PROCESS_GRACE_MS,
  filterHarnessEnv,
  otherHarnessUser,
  spawnHarnessProcess,
} from "./process-spawn.js";

export type JsonRpcId = string | number;

export interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

export interface JsonRpcRequest extends JsonRpcNotification {
  id: JsonRpcId;
}

export type JsonRpcRespond = (result: unknown) => Promise<void>;

export class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly peerMessage?: string,
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

interface StdioOptions {
  command: string;
  args: readonly string[];
  cwd?: SpawnOptionsWithoutStdio["cwd"] | undefined;
  env: ChildEnv;
  osUser?: string | undefined;
  headlessFileStorage?: boolean | undefined;
  requestTimeoutMs?: number | undefined;
  exitGraceMs?: number | undefined;
  closeProcessTimeoutMs?: number | undefined;
  /** Require `"jsonrpc": "2.0"` on every incoming frame (Codex app-server elides it). */
  strictJsonRpc?: boolean | undefined;
  /** Surface peer RPC error messages and bounded stderr tail (used by ACP drivers). */
  exposeDiagnostics?: boolean | undefined;
  /** Shut down the transport when an outgoing request times out. */
  stopOnTimeout?: boolean | undefined;
  onNotification?: ((notification: JsonRpcNotification) => void) | undefined;
  onRequest?:
    | ((
        request: JsonRpcRequest,
        respond: JsonRpcRespond,
        signal: AbortSignal,
      ) => void | Promise<void>)
    | undefined;
  onClose?: ((reason: Error, unexpected: boolean) => void) | undefined;
}

interface PendingRequest {
  method: string;
  resolve(value: unknown): void;
  reject(reason: Error): void;
}

const MAX_LINE_BYTES = 128 * 1024 * 1024;
const STDERR_TAIL_BYTES = 8 * 1024;
const STDERR_EXCERPT_MAX_CHARS = 1024;
const EXIT_GRACE_MS = 250;
const CLOSE_PROCESS_TIMEOUT_MS = EXIT_GRACE_MS + HARNESS_PROCESS_GRACE_MS * 2 + 1_000;
export const MAX_CONSECUTIVE_STRAY_LINES = 100;

const ACTIONABLE_ERROR_LINE = /\b(?:[A-Za-z]*Error|fatal)(?:\[[^\]]+\])?:/i;

function trimLoneSurrogates(text: string): string {
  return text.replace(/^[\uDC00-\uDFFF]/, "").replace(/[\uD800-\uDBFF]$/, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function safeHomeDir(): string | undefined {
  try {
    return homedir();
  } catch {
    return undefined;
  }
}

/** Redacts credentials, Google sign-in URLs, ANSI control sequences, and home paths from stderr diagnostics. */
export function sanitizeStderrExcerpt(text: string, homeDir?: string): string {
  let out = stripVTControlCharacters(text);
  out = out.replace(/https:\/\/accounts\.google\.com[^\s'")\]>]*/gi, "[REDACTED]");
  out = out.replace(
    /\b(Authorization["']?\s*[:=]\s*["']?Basic)\s+[^\s'",;)}\]]+/gi,
    "$1 [REDACTED]",
  );
  out = out.replace(/\b(Bearer)\s+[^\s'",;)}\]]+/gi, "$1 [REDACTED]");
  out = out.replace(/\b(x-api-key["']?\s*[:=]\s*["']?)[^\s'",;)}\]]+/gi, "$1[REDACTED]");
  out = out.replace(/\b(api[_-]?key["']?\s*[:=]\s*["']?)[^\s'",;)}\]]+/gi, "$1[REDACTED]");
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[A-Za-z0-9-]{8,})/g,
    "[REDACTED]",
  );
  const homes = [
    ...new Set(
      [homeDir, process.env.HOME, safeHomeDir()]
        .filter((value): value is string => Boolean(value))
        .map((value) => value.replace(/[/\\]+$/, ""))
        .filter((value) => value.length > 0 && value !== "/"),
    ),
  ].sort((a, b) => b.length - a.length);
  for (const home of homes) {
    const pattern = new RegExp(`${escapeRegExp(home)}(?=$|[/\\\\\\s:'"),;\\]>])`, "g");
    out = out.replace(pattern, "~");
  }
  return trimLoneSurrogates(out);
}

/** Extracts the most actionable sanitized stderr line(s), safely clipped without splitting surrogate pairs. */
export function stderrExcerpt(
  raw: string | Buffer,
  maxChars = STDERR_EXCERPT_MAX_CHARS,
  homeDir?: string,
): string {
  if (maxChars <= 0) return "";
  const decoded = typeof raw === "string" ? raw : raw.toString("utf8");
  const lines = stripVTControlCharacters(decoded)
    .split(/\r?\n/)
    .map((line) => trimLoneSurrogates(line.trim()))
    .filter(Boolean);
  if (lines.length === 0) return "";

  let end = lines.length;
  let hasRustBacktraceNote = false;
  while (end > 0) {
    const line = lines[end - 1];
    if (line === undefined || !/^note:\s*/i.test(line)) break;
    if (/RUST_BACKTRACE/i.test(line)) hasRustBacktraceNote = true;
    end -= 1;
  }
  const activeLines = hasRustBacktraceNote && end > 0 ? lines.slice(0, end) : lines;

  let selected: string | undefined;
  const last = activeLines[activeLines.length - 1] ?? "";
  const prev = activeLines.length >= 2 ? activeLines[activeLines.length - 2] : undefined;
  if (prev && /\bpanicked at\b/i.test(prev)) {
    selected = `${prev} ${last}`;
  } else if (/\bpanicked at\b/i.test(last)) {
    selected = last;
  } else {
    for (let i = activeLines.length - 1; i >= 0; i -= 1) {
      const candidate = activeLines[i];
      if (candidate !== undefined && ACTIONABLE_ERROR_LINE.test(candidate)) {
        selected = candidate;
        break;
      }
    }
    selected ??= last;
  }

  const sanitized = sanitizeStderrExcerpt(selected, homeDir);
  if (sanitized.length <= maxChars) return sanitized;
  return trimLoneSurrogates(sanitized.slice(0, maxChars));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isInteger(value));
}

export function openJsonRpcStdio(options: StdioOptions) {
  const exitGraceMs = options.exitGraceMs ?? EXIT_GRACE_MS;
  const closeProcessTimeoutMs = options.closeProcessTimeoutMs ?? CLOSE_PROCESS_TIMEOUT_MS;
  const otherUser = otherHarnessUser(options.osUser);
  const ownProcessGroup = !otherUser && process.platform !== "win32";
  let closeProcess: (() => Promise<void>) | undefined;
  const child = (() => {
    if (otherUser) {
      const launched = spawnHarnessProcess(options.command, options.args, {
        cwd: typeof options.cwd === "string" ? options.cwd : process.cwd(),
        osUser: otherUser,
        env: filterHarnessEnv(options.env.variables),
        headlessFileStorage: options.headlessFileStorage,
      });
      closeProcess = launched.close;
      return launched.child;
    }
    return spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      detached: ownProcessGroup,
      stdio: "pipe",
      windowsHide: true,
    });
  })();
  const pending = new Map<number, PendingRequest>();
  const incoming = new Map<JsonRpcId, AbortController>();
  const lineParts: Buffer[] = [];
  let lineBytes = 0;
  let stderrTail: Buffer = Buffer.alloc(0);
  let nextId = 0;
  let writeQueue = Promise.resolve();
  let stopping: Error | undefined;
  let intentional = false;
  let consecutiveStrayLines = 0;
  const stopListeners = new Set<(reason: Error) => void>();
  let exitGrace: NodeJS.Timeout | undefined;
  let terminateTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let finishTimer: NodeJS.Timeout | undefined;
  let finished = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  function diagnostics(message: string) {
    if (!stderrTail.length) return new Error(message);
    if (options.exposeDiagnostics) {
      const tail = stderrExcerpt(stderrTail);
      return new Error(tail ? `${message}: ${tail}` : message);
    }
    // A peer can echo arbitrary inputs on stderr or in RPC errors. Only expose the byte count.
    return new Error(`${message} (captured ${stderrTail.length} stderr bytes)`);
  }

  function signalProcess(signal: NodeJS.Signals) {
    try {
      const pid = child.pid;
      if (ownProcessGroup && typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1) {
        process.kill(-pid, signal);
      } else {
        child.kill(signal);
      }
    } catch {
      // The process group may already be gone.
    }
  }

  function shutdown(reason: Error, expected = false) {
    if (stopping) return;
    stopping = reason;
    intentional = expected;
    for (const listener of stopListeners) listener(reason);
    stopListeners.clear();
    for (const request of pending.values()) request.reject(reason);
    for (const controller of incoming.values()) controller.abort();
    incoming.clear();

    // EOF lets the peer flush its state. Escalate if it or a descendant keeps the pipes open.
    child.stdin.end();
    if (closeProcess) {
      const close = closeProcess;
      terminateTimer = setTimeout(() => {
        void close()
          .catch(() => undefined)
          .finally(() => finish());
      }, exitGraceMs);
      terminateTimer.unref?.();
      finishTimer = setTimeout(finish, closeProcessTimeoutMs);
      finishTimer.unref?.();
      return;
    }
    terminateTimer = setTimeout(() => signalProcess("SIGTERM"), exitGraceMs);
    terminateTimer.unref?.();
    killTimer = setTimeout(() => signalProcess("SIGKILL"), 2 * exitGraceMs);
    killTimer.unref?.();
    finishTimer = setTimeout(finish, 3 * exitGraceMs);
    finishTimer.unref?.();
  }

  function finish() {
    if (finished) return;
    finished = true;
    clearTimeout(exitGrace);
    clearTimeout(terminateTimer);
    clearTimeout(killTimer);
    clearTimeout(finishTimer);
    const reason = stopping ?? diagnostics("JSON-RPC process closed");
    if (ownProcessGroup) signalProcess("SIGKILL");
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    lineParts.length = 0;
    stderrTail = Buffer.alloc(0);
    resolveClosed();
    options.onClose?.(reason, !intentional);
  }

  function preferProcessExit(fallback: () => Error): Promise<Error> {
    if (stopping) return Promise.resolve(stopping);
    return new Promise<Error>((resolve) => {
      const finishWait = (reason: Error) => {
        clearTimeout(timer);
        stopListeners.delete(onStop);
        child.off("close", onClose);
        resolve(reason);
      };
      const onStop = (reason: Error) => finishWait(reason);
      const onClose = () => finishWait(stopping ?? exitReason());
      const timer = setTimeout(() => {
        finishWait(
          stopping ??
            (child.exitCode !== null || child.signalCode !== null ? exitReason() : fallback()),
        );
      }, exitGraceMs);
      timer.unref?.();
      stopListeners.add(onStop);
      child.once("close", onClose);
    });
  }

  function send(message: object, shouldSend = () => true): Promise<boolean> {
    // Only one write may be buffered by the stream. A canceled queued RPC never sends its frame.
    const write = writeQueue.then(
      () =>
        new Promise<boolean>((resolve, reject) => {
          if (stopping) return reject(stopping);
          if (!shouldSend()) return resolve(false);
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, (error) => {
            if (error) {
              void preferProcessExit(() => diagnostics("Could not write to JSON-RPC process")).then(
                reject,
              );
            } else {
              resolve(true);
            }
          });
        }),
    );
    writeQueue = write.then(
      () => {},
      () => {},
    );
    return write;
  }

  function request(
    method: string,
    params?: unknown,
    {
      signal,
      timeoutMs = options.requestTimeoutMs ?? 15_000,
    }: {
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<unknown> {
    if (stopping) return Promise.reject(stopping);
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const abort = () => fail(new Error(`JSON-RPC ${method} canceled`));
      const clear = () => {
        pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const fail = (reason: Error) => {
        clear();
        reject(reason);
      };
      const timer = setTimeout(() => {
        const timeoutError = new Error(
          options.strictJsonRpc
            ? `ACP request timed out after ${timeoutMs} ms: ${method}`
            : `JSON-RPC ${method} timed out`,
        );
        fail(timeoutError);
        if (options.stopOnTimeout) shutdown(timeoutError);
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, {
        method,
        resolve(value) {
          clear();
          resolve(value);
        },
        reject: fail,
      });
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      void send({ id, method, params }, () => pending.has(id)).catch(fail);
    });
  }

  async function handleRequest(request: JsonRpcRequest) {
    if (incoming.has(request.id) || stopping) return;
    const controller = new AbortController();
    incoming.set(request.id, controller);
    let responding = false;
    const respond = async (response: object) => {
      if (responding || controller.signal.aborted) throw new Error("JSON-RPC request is resolved");
      responding = true;
      try {
        const sent = await send({ id: request.id, ...response }, () => !controller.signal.aborted);
        if (!sent) throw new Error("JSON-RPC request was canceled");
      } finally {
        if (incoming.get(request.id) === controller) incoming.delete(request.id);
      }
    };
    try {
      if (!options.onRequest) throw new JsonRpcError(-32601, "Method not found");
      await options.onRequest(
        request,
        (result) => respond({ result: result ?? null }),
        controller.signal,
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      if (responding) throw error;
      await respond({
        error:
          error instanceof JsonRpcError
            ? { code: error.code, message: error.message }
            : { code: -32603, message: "Request handler failed" },
      });
    }
  }

  function cancelServerRequest(id: JsonRpcId) {
    const controller = incoming.get(id);
    incoming.delete(id);
    controller?.abort();
  }

  function noteStrayLine(strictMessage: string) {
    if (options.strictJsonRpc) {
      shutdown(diagnostics(strictMessage));
      return;
    }
    consecutiveStrayLines += 1;
    if (consecutiveStrayLines > MAX_CONSECUTIVE_STRAY_LINES) {
      shutdown(diagnostics("Invalid JSON-RPC message from process"));
    }
  }

  function dispatch(line: string) {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      noteStrayLine("ACP agent sent malformed JSON on stdout");
      return;
    }
    // Codex app-server elides the version field. Accept that framing alongside JSON-RPC 2.0 unless strict.
    if (
      !isObject(message) ||
      (options.strictJsonRpc
        ? message.jsonrpc !== "2.0"
        : message.jsonrpc !== undefined && message.jsonrpc !== "2.0")
    ) {
      noteStrayLine("Invalid JSON-RPC message from process");
      return;
    }
    const { id, method, params } = message;
    if (typeof method === "string") {
      if (isId(id)) {
        consecutiveStrayLines = 0;
        void handleRequest({ id, method, params }).catch(() => {
          if (!stopping) shutdown(diagnostics("Could not respond to JSON-RPC server request"));
        });
        return;
      }
      if (id === undefined) {
        consecutiveStrayLines = 0;
        try {
          options.onNotification?.({ method, params });
        } catch {
          shutdown(diagnostics("Invalid JSON-RPC message from process"));
        }
        return;
      }
      noteStrayLine("Invalid JSON-RPC message from process");
      return;
    }
    if (typeof id === "number") {
      const hasValidError = isObject(message.error) && typeof message.error.code === "number";
      const hasValidResult =
        Object.hasOwn(message, "result") &&
        (!options.strictJsonRpc || !Object.hasOwn(message, "error"));
      if (!hasValidError && !hasValidResult) {
        noteStrayLine("Invalid JSON-RPC message from process");
        return;
      }
      consecutiveStrayLines = 0;
      const request = pending.get(id);
      if (!request) return;
      if (hasValidError) {
        const errorObj = message.error as Record<string, unknown>;
        const code = errorObj.code as number;
        const peerMessage = typeof errorObj.message === "string" ? errorObj.message : undefined;
        request.reject(
          new JsonRpcError(
            code,
            options.exposeDiagnostics && peerMessage !== undefined
              ? peerMessage
              : `JSON-RPC ${request.method} failed (${code})`,
            peerMessage,
          ),
        );
      } else {
        request.resolve(message.result);
      }
      return;
    }
    noteStrayLine("Invalid JSON-RPC message from process");
  }

  child.stdout.on("data", (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length && !stopping) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      lineBytes += end - start;
      if (lineBytes > MAX_LINE_BYTES) {
        shutdown(diagnostics("JSON-RPC message exceeds the line size limit"));
        return;
      }
      if (end > start) lineParts.push(chunk.subarray(start, end));
      if (newline === -1) return;
      // Decode only after all bytes arrive, including any split UTF-8 code point.
      const line = Buffer.concat(lineParts, lineBytes).toString("utf8");
      lineParts.length = 0;
      lineBytes = 0;
      dispatch(line);
      start = end + 1;
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    const head = Math.max(0, stderrTail.length + chunk.length - STDERR_TAIL_BYTES);
    stderrTail = Buffer.concat([
      stderrTail.subarray(head),
      chunk.subarray(Math.max(0, head - stderrTail.length)),
    ]);
  });

  function exitReason() {
    if (child.signalCode) return diagnostics(`JSON-RPC process exited on ${child.signalCode}`);
    if (child.exitCode !== null)
      return diagnostics(`JSON-RPC process exited with code ${child.exitCode}`);
    return diagnostics("JSON-RPC process closed its pipes");
  }

  function scheduleExit() {
    // Drain stdout/stderr before reporting exit. Descendants can inherit the pipes.
    if (!exitGrace) {
      exitGrace = setTimeout(() => shutdown(exitReason()), EXIT_GRACE_MS);
      exitGrace.unref?.();
    }
  }

  child.once("error", (error: NodeJS.ErrnoException) => {
    const reason =
      error.code === "ENOENT"
        ? "JSON-RPC executable or cwd was not found"
        : "Could not start JSON-RPC process";
    shutdown(diagnostics(reason));
  });
  child.stdout.once("error", scheduleExit);
  child.stderr.once("error", scheduleExit);
  child.stdin.on("error", scheduleExit);
  child.stdout.once("end", scheduleExit);
  child.once("exit", scheduleExit);
  child.once("close", () => {
    shutdown(exitReason());
    finish();
  });

  return {
    request,
    async notify(method: string, params?: unknown): Promise<void> {
      await send({ method, params });
    },
    cancelServerRequest,
    close(): Promise<void> {
      shutdown(new Error("JSON-RPC process closed by client"), true);
      return closed;
    },
    terminate(reason: Error): Promise<void> {
      shutdown(reason);
      return closed;
    },
  };
}

export function acpRecord(value: unknown): Record<string, unknown> | undefined {
  return isObject(value) ? value : undefined;
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

export { JsonRpcError as AcpRpcError };

interface AcpStdioOptions {
  command: string;
  args: readonly string[];
  cwd?: string | undefined;
  env: ChildEnv;
  osUser?: string | undefined;
  headlessFileStorage?: boolean | undefined;
  requestTimeoutMs?: number | undefined;
  exitGraceMs?: number | undefined;
  closeProcessTimeoutMs?: number | undefined;
  onNotification?: ((method: string, params: unknown) => unknown) | undefined;
  onRequest?: ((method: string, params: unknown) => unknown) | undefined;
}

/** ACP peer built on the shared NDJSON JSON-RPC stdio transport. */
export class AcpStdio {
  private readonly rpc: ReturnType<typeof openJsonRpcStdio>;
  readonly closed: Promise<{ reason: Error; unexpected: boolean }>;

  constructor(options: AcpStdioOptions) {
    const exit = deferred<{ reason: Error; unexpected: boolean }>();
    this.closed = exit.promise;
    this.rpc = openJsonRpcStdio({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      osUser: options.osUser,
      headlessFileStorage: options.headlessFileStorage,
      requestTimeoutMs: options.requestTimeoutMs ?? 20_000,
      exitGraceMs: options.exitGraceMs,
      closeProcessTimeoutMs: options.closeProcessTimeoutMs,
      strictJsonRpc: true,
      exposeDiagnostics: true,
      stopOnTimeout: true,
      onNotification: options.onNotification
        ? ({ method, params }) => {
            options.onNotification!(method, params);
          }
        : undefined,
      onRequest: options.onRequest
        ? async ({ method, params }, respond) => {
            const result = await options.onRequest!(method, params);
            if (result === undefined) throw new JsonRpcError(-32601, "Method not found");
            await respond(result);
          }
        : undefined,
      onClose: (reason, unexpected) => exit.resolve({ reason, unexpected }),
    });
  }

  request(
    method: string,
    params: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<unknown> {
    return this.rpc.request(method, params, options);
  }

  notify(method: string, params: Record<string, unknown>): Promise<void> {
    return this.rpc.notify(method, params);
  }

  async close(): Promise<void> {
    await this.rpc.close();
  }
}
