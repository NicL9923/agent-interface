import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { Deferred, Effect, Exit, Fiber, Option, Scope } from "effect";
import WebSocket, { type RawData } from "ws";
import { Conflict, InvalidInput } from "../../shared/errors.js";
import type { ComputerAttachment, ComputerRequest, ComputerStatus } from "../../shared/computer.js";
import type { AttentionRequest } from "../../shared/types.js";
import type { ComputerDesktopConfig } from "../config.js";
import {
  fromPromise,
  makeManagedScope,
  runPromiseWithSignal,
  sleepUnref,
  toPromise,
  withTimeout,
} from "../effect-support.js";
import type {
  ComputerAction,
  ComputerBackend,
  ComputerHandoffOutcome,
} from "../mcp/computer-tools.js";
import type { McpToolContext } from "../mcp/mac-tools.js";
import { rawDataText } from "../raw-data-text.js";
import {
  assertHostResolvesSafely,
  isBlockedOrPrivateHost,
  type DnsLookup,
} from "../net/safe-http.js";
import { acquireProcess } from "./process-spawn.js";

const DEFAULT_CHROME_BINS = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];
const DEFAULT_VNC_BIN = "/usr/bin/Xtigervnc";
const MAX_SNAPSHOT_TEXT = 12_000;
const BLOCKED_BROWSER_HOST_MESSAGE =
  "The shared browser cannot navigate to local or private network addresses.";

export function assertSafeBrowserUrl(raw: string, allowPrivateHosts = false): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InvalidInput("Enter a valid HTTP or HTTPS URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new InvalidInput("The shared browser only opens http:// and https:// pages.");
  if (isBlockedOrPrivateHost(url.hostname, allowPrivateHosts))
    throw new InvalidInput(BLOCKED_BROWSER_HOST_MESSAGE);
  return url.href;
}

export async function assertSafeBrowserUrlAsync(
  raw: string,
  allowPrivateHosts = false,
  lookupFn?: DnsLookup,
): Promise<string> {
  const href = assertSafeBrowserUrl(raw, allowPrivateHosts);
  const url = new URL(href);
  await assertHostResolvesSafely(url.hostname, {
    allowPrivate: allowPrivateHosts,
    label: "shared browser navigation",
    blockedMessage: BLOCKED_BROWSER_HOST_MESSAGE,
    lookupFn,
  });
  return href;
}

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

/**
 * Bridges raw RFB bytes from a loopback TCP VNC server (`Xtigervnc`) to the `WebSocket` interface
 * expected by `src/server/computer.ts` (`/api/computer/desktop/ws`) — no `websockify` binary needed.
 */
export class TcpRfbBridge extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  private socket: Socket;
  private closeCode = 1000;
  private destroyTimer?: ReturnType<typeof setTimeout>;

  constructor(host: string, port: number) {
    super();
    this.socket = createConnection({ host, port });
    this.socket.setNoDelay(true);
    this.socket.on("connect", () => {
      if (this.readyState !== WebSocket.CONNECTING) return;
      this.readyState = WebSocket.OPEN;
      this.emit("open");
    });
    this.socket.on("data", (chunk: Buffer) => {
      if (this.readyState !== WebSocket.OPEN) return;
      this.emit("message", chunk, true);
    });
    this.socket.on("error", (error: Error) => {
      this.emit("error", error);
    });
    this.socket.on("close", () => {
      if (this.destroyTimer) {
        clearTimeout(this.destroyTimer);
        this.destroyTimer = undefined;
      }
      const wasClosed = this.readyState === WebSocket.CLOSED;
      this.readyState = WebSocket.CLOSED;
      if (!wasClosed) this.emit("close", this.closeCode, Buffer.alloc(0));
    });
  }

  get bufferedAmount(): number {
    return this.socket.writableLength;
  }

  pause() {
    if (this.readyState !== WebSocket.CLOSED && !this.socket.destroyed) this.socket.pause();
  }

  resume() {
    if (this.readyState !== WebSocket.CLOSED && !this.socket.destroyed) this.socket.resume();
  }

  send(data: RawData, _options?: { binary?: boolean }) {
    if (this.readyState !== WebSocket.OPEN) return;
    if (Buffer.isBuffer(data)) this.socket.write(data);
    else if (Array.isArray(data)) this.socket.write(Buffer.concat(data));
    else if (data instanceof ArrayBuffer) this.socket.write(Buffer.from(data));
    else this.socket.write(Buffer.from(data as Uint8Array));
  }

  close(code = 1000) {
    if (this.readyState === WebSocket.CLOSED || this.readyState === WebSocket.CLOSING) return;
    this.closeCode = code;
    this.readyState = WebSocket.CLOSING;
    this.socket.end();
    this.destroyTimer = setTimeout(() => {
      this.destroyTimer = undefined;
      if (!this.socket.destroyed) this.socket.destroy();
    }, 500);
    this.destroyTimer.unref?.();
  }

  terminate() {
    if (this.destroyTimer) {
      clearTimeout(this.destroyTimer);
      this.destroyTimer = undefined;
    }
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.socket.destroy();
  }
}

function isTcpPortOpen(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(500);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

function waitForEffect(
  check: () => Promise<boolean>,
  timeoutMs: number,
  shouldStop?: () => boolean,
): Effect.Effect<boolean> {
  const poll = Effect.gen(function* () {
    while (true) {
      if (shouldStop?.()) return false;
      const ready = yield* Effect.promise(check);
      if (ready) return true;
      if (shouldStop?.()) return false;
      yield* sleepUnref(150);
    }
  });
  return withTimeout(poll, timeoutMs, { unref: true }).pipe(
    Effect.map((result) => Option.getOrElse(result, () => false)),
  );
}

function findChromeBinary(configured?: string): string | undefined {
  if (configured && existsSync(configured)) return configured;
  for (const candidate of DEFAULT_CHROME_BINS) if (existsSync(candidate)) return candidate;
  return undefined;
}

function parseKeySpec(keySpec: string): {
  key: string;
  code: string;
  modifiers: number;
  text?: string;
} {
  const parts = keySpec
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  let modifiers = 0;
  let mainKey = parts.at(-1) ?? keySpec;
  for (const mod of parts.slice(0, -1)) {
    const lower = mod.toLowerCase();
    if (lower === "alt" || lower === "option") modifiers |= 1;
    else if (lower === "ctrl" || lower === "control") modifiers |= 2;
    else if (lower === "meta" || lower === "cmd" || lower === "command" || lower === "super")
      modifiers |= 4;
    else if (lower === "shift") modifiers |= 8;
  }
  const named: Record<string, { key: string; code: string; text?: string }> = {
    enter: { key: "Enter", code: "Enter", text: "\r" },
    return: { key: "Enter", code: "Enter", text: "\r" },
    tab: { key: "Tab", code: "Tab" },
    escape: { key: "Escape", code: "Escape" },
    esc: { key: "Escape", code: "Escape" },
    backspace: { key: "Backspace", code: "Backspace" },
    delete: { key: "Delete", code: "Delete" },
    space: { key: " ", code: "Space", text: " " },
    arrowup: { key: "ArrowUp", code: "ArrowUp" },
    up: { key: "ArrowUp", code: "ArrowUp" },
    arrowdown: { key: "ArrowDown", code: "ArrowDown" },
    down: { key: "ArrowDown", code: "ArrowDown" },
    arrowleft: { key: "ArrowLeft", code: "ArrowLeft" },
    left: { key: "ArrowLeft", code: "ArrowLeft" },
    arrowright: { key: "ArrowRight", code: "ArrowRight" },
    right: { key: "ArrowRight", code: "ArrowRight" },
    home: { key: "Home", code: "Home" },
    end: { key: "End", code: "End" },
    pageup: { key: "PageUp", code: "PageUp" },
    pagedown: { key: "PageDown", code: "PageDown" },
  };
  const mapped = named[mainKey.toLowerCase()];
  if (mapped) return { ...mapped, modifiers };
  if (mainKey.length === 1) {
    const upper = mainKey.toUpperCase();
    const code = /^[A-Z]$/.test(upper)
      ? `Key${upper}`
      : /^[0-9]$/.test(upper)
        ? `Digit${upper}`
        : mainKey;
    return {
      key: mainKey,
      code,
      modifiers,
      ...(modifiers === 0 || modifiers === 8 ? { text: mainKey } : {}),
    };
  }
  return { key: mainKey, code: mainKey, modifiers };
}

export interface BrowserPageBridge {
  currentOrigin(signal?: AbortSignal, botId?: string): Promise<{ origin: string; url: string }>;
  fillLoginFields(
    input: {
      expectedOrigins: readonly string[];
      identifier: string;
      password: string;
      submit?: boolean;
      botId?: string;
    },
    signal?: AbortSignal,
  ): Promise<{
    origin: string;
    filledUsername: boolean;
    filledPassword: boolean;
    submitted: boolean;
  }>;
  fillTotpField(
    input: {
      expectedOrigins: readonly string[];
      code: string;
      submit?: boolean;
      botId?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ origin: string; filledCode: boolean; submitted: boolean }>;
}

export interface NativeComputerService {
  readonly enabled: boolean;
  computerRequest(input: ComputerRequest): Promise<ComputerStatus | ComputerAttachment>;
  connectComputerDisplay(attachment: ComputerAttachment): WebSocket;
  requestHandoff(
    input: { botId: string; sessionId: string; reason: string; whatToDo: string },
    signal: AbortSignal,
  ): Promise<ComputerHandoffOutcome>;
  listHandoffs(botId: string): AttentionRequest[];
  cancelHandoffs(botId: string, outcome?: ComputerHandoffOutcome): void;
  backend: ComputerBackend;
  browserBridge: BrowserPageBridge;
  close(): Promise<void>;
}

type ControlLease =
  | { kind: "idle" }
  | { kind: "human"; actorId: string; actorName: string; viewerId: string }
  | { kind: "bot"; leaseId: string; botId?: string };

type HandoffState =
  | { kind: "waiting" }
  | { kind: "taken"; viewerId: string; actorId: string }
  | { kind: "settled" };

/**
 * Native Shared Computer service: supervises `Xtigervnc` + Chrome/Chromium CDP on loopback,
 * bridges raw RFB directly into `/api/computer/desktop/ws`, enforces human vs. bot control,
 * and powers the `wildbots` MCP computer & vault browser tools.
 */
const SHADOW_DOM_HELPERS = `
  const MAX_SHADOW_DEPTH = 16;
  const MAX_SHADOW_NODES = 2000;
  const deepQueryAll = (root, selector) => {
    const results = [];
    const seenRoots = new Set();
    const seenEls = new Set();
    const stack = [{ node: root, depth: 0 }];
    let visitedNodes = 0;
    while (stack.length > 0 && visitedNodes < MAX_SHADOW_NODES) {
      const item = stack.pop();
      const node = item.node;
      if (!node || seenRoots.has(node) || item.depth > MAX_SHADOW_DEPTH) continue;
      seenRoots.add(node);
      if (typeof node.querySelectorAll !== "function") continue;
      for (const match of node.querySelectorAll(selector)) {
        if (!seenEls.has(match)) { seenEls.add(match); results.push(match); }
      }
      const descendants = node.querySelectorAll("*");
      const childRoots = [];
      for (let i = 0; i < descendants.length && visitedNodes < MAX_SHADOW_NODES; i++) {
        visitedNodes++;
        const el = descendants[i];
        if (el.shadowRoot && !seenRoots.has(el.shadowRoot)) {
          childRoots.push(el.shadowRoot);
        }
      }
      for (let i = childRoots.length - 1; i >= 0; i--) {
        stack.push({ node: childRoots[i], depth: item.depth + 1 });
      }
    }
    return results;
  };
  const deepActiveElement = (root) => {
    let active = root && root.activeElement ? root.activeElement : null;
    const seen = new Set();
    let depth = 0;
    while (
      active &&
      active.shadowRoot &&
      active.shadowRoot.activeElement &&
      !seen.has(active) &&
      depth < MAX_SHADOW_DEPTH
    ) {
      seen.add(active);
      active = active.shadowRoot.activeElement;
      depth++;
    }
    return active;
  };
  const deepVisibleText = (root, maxLen) => {
    const parts = [];
    let total = 0;
    let visited = 0;
    const seen = new Set();
    const stack = [{ node: root, depth: 0 }];
    while (stack.length > 0 && total < maxLen && visited < MAX_SHADOW_NODES) {
      const item = stack.pop();
      const node = item.node;
      if (!node || seen.has(node) || item.depth > MAX_SHADOW_DEPTH) continue;
      seen.add(node);
      visited++;
      if (node.nodeType === 3) {
        const text = (node.textContent || "").trim();
        if (text) { parts.push(text); total += text.length + 1; }
        continue;
      }
      if (node.nodeType === 1) {
        const tag = node.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") continue;
      }
      const children = node.childNodes || [];
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ node: children[i], depth: item.depth });
      }
      if (node.nodeType === 1 && node.shadowRoot) {
        stack.push({ node: node.shadowRoot, depth: item.depth + 1 });
      }
    }
    return parts.join(" ").slice(0, maxLen);
  };
  const isUsableInput = (el) => {
    if (!el || el.disabled) return false;
    const type = (el.getAttribute && el.getAttribute("type") || "").toLowerCase();
    if (type === "hidden") return false;
    const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
    if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    return true;
  };
  const hasLayoutBox = (el) => {
    if (!isUsableInput(el)) return false;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    return r.width > 0 && r.height > 0;
  };
  const pickBest = (elements) => {
    const usable = elements.filter(isUsableInput);
    return usable.find(hasLayoutBox) || usable[0] || null;
  };
  const setInputValue = (el, value) => {
    if (typeof el.focus === "function") el.focus();
    const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    if (proto && proto.set) proto.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  };
  const enclosingSubmitScopes = (target) => {
    const scopes = [];
    if (!target) return scopes;
    if (target.form) scopes.push(target.form);
    let root = typeof target.getRootNode === "function" ? target.getRootNode() : null;
    for (let level = 0; level < 4 && root && root !== document; level++) {
      scopes.push(root);
      const host = root.host;
      if (!host) break;
      root = typeof host.getRootNode === "function" ? host.getRootNode() : null;
    }
    return scopes;
  };
  const clickSubmitControl = (target) => {
    const form = target && target.form ? target.form : null;
    if (form) {
      const formBtn = deepQueryAll(form, 'button[type="submit"],input[type="submit"]').find(isUsableInput);
      if (formBtn) { formBtn.click(); return true; }
      if (typeof form.requestSubmit === "function") { form.requestSubmit(); return true; }
      if (typeof form.submit === "function") { form.submit(); return true; }
    }
    const submitLabel = /^(log\\s*in|sign\\s*in|submit|continue|next|verify|confirm)$/i;
    for (const scope of enclosingSubmitScopes(target)) {
      const directSubmit = deepQueryAll(scope, 'button[type="submit"],input[type="submit"]').find(isUsableInput);
      if (directSubmit) { directSubmit.click(); return true; }
      const buttons = deepQueryAll(scope, 'button,[role="button"],mwc-button,ha-button,input[type="button"]');
      const matched = buttons.find((btn) => {
        if (!isUsableInput(btn)) return false;
        const label = (btn.textContent || btn.getAttribute("value") || btn.getAttribute("aria-label") || "").trim();
        return submitLabel.test(label);
      });
      if (matched) {
        const innerBtn = matched.shadowRoot ? deepQueryAll(matched.shadowRoot, "button")[0] : null;
        (innerBtn || matched).click();
        return true;
      }
    }
    return false;
  };
`;

/** Builds the CDP page-evaluation script for `browser_snapshot` (traversing open shadow roots). */
export function buildBrowserSnapshotExpression(maxText = MAX_SNAPSHOT_TEXT): string {
  return `(() => {
    ${SHADOW_DOM_HELPERS}
    const bodyText = (document.body?.innerText || "").trim();
    const shadowText = deepVisibleText(document.body || document.documentElement, ${maxText});
    const text = (bodyText.length >= shadowText.length ? bodyText : shadowText).slice(0, ${maxText});
    const links = deepQueryAll(document, "a[href]").slice(0, 40).map((a) => ({
      text: (a.textContent || "").trim().slice(0, 120),
      href: a.href,
    }));
    const inputs = deepQueryAll(document, "input,textarea,select").slice(0, 40).map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type") || "",
        name: el.getAttribute("name") || "",
        placeholder: el.getAttribute("placeholder") || "",
        ariaLabel: el.getAttribute("aria-label") || "",
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
      };
    });
    const buttons = deepQueryAll(document, "button,[role=button],input[type=submit],mwc-button,ha-button").slice(0, 40).map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        text: (el.textContent || el.getAttribute("value") || el.getAttribute("aria-label") || "").trim().slice(0, 120),
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
      };
    });
    return JSON.stringify({ url: location.href, title: document.title, text, links, inputs, buttons });
  })()`;
}

/** Builds the CDP page-evaluation script for `vault_login_fill` (origin-verified, Shadow DOM aware). */
export function buildFillLoginExpression(input: {
  expectedOrigins: readonly string[];
  identifier: string;
  password: string;
  submit: boolean;
}): string {
  return `((allowed, idVal, pwVal, doSubmit) => {
    const origin = window.location.origin;
    if (!allowed.includes(origin)) {
      return JSON.stringify({ error: "origin_mismatch", origin });
    }
    ${SHADOW_DOM_HELPERS}
    const pwInput = pickBest(deepQueryAll(document, 'input[type="password"]'));
    const userSelectors = [
      'input[autocomplete="username"]',
      'input[autocomplete="email"]',
      'input[type="email"]',
      'input[type="tel"]',
      'input[name*="user" i]',
      'input[name*="email" i]',
      'input[name*="login" i]',
      'input[type="text"]',
      'input:not([type])',
    ];
    let userInput = null;
    const searchScopes = pwInput && pwInput.form ? [pwInput.form, document] : [document];
    for (const scope of searchScopes) {
      for (const sel of userSelectors) {
        const candidates = deepQueryAll(scope, sel).filter((el) => el !== pwInput);
        const picked = pickBest(candidates);
        if (picked) { userInput = picked; break; }
      }
      if (userInput) break;
    }
    let filledUsername = false;
    let filledPassword = false;
    if (userInput) { setInputValue(userInput, idVal); filledUsername = true; }
    if (pwInput) { setInputValue(pwInput, pwVal); filledPassword = true; }
    let submitted = false;
    if (doSubmit && (pwInput || userInput)) {
      submitted = clickSubmitControl(pwInput || userInput);
    }
    return JSON.stringify({ origin, filledUsername, filledPassword, submitted });
  })(${JSON.stringify(input.expectedOrigins)}, ${JSON.stringify(input.identifier)}, ${JSON.stringify(input.password)}, ${JSON.stringify(input.submit)})`;
}

/** Builds the CDP page-evaluation script for `vault_totp_fill` (origin-verified, Shadow DOM aware). */
export function buildFillTotpExpression(input: {
  expectedOrigins: readonly string[];
  code: string;
  submit: boolean;
}): string {
  return `((allowed, codeVal, doSubmit) => {
    const origin = window.location.origin;
    if (!allowed.includes(origin)) {
      return JSON.stringify({ error: "origin_mismatch", origin });
    }
    ${SHADOW_DOM_HELPERS}
    const selectors = [
      'input[autocomplete="one-time-code"]',
      'input[name*="otp" i]',
      'input[name*="totp" i]',
      'input[name*="code" i]',
      'input[name*="token" i]',
      'input[inputmode="numeric"]',
    ];
    let target = null;
    for (const sel of selectors) {
      const picked = pickBest(deepQueryAll(document, sel));
      if (picked) { target = picked; break; }
    }
    if (!target) {
      const active = deepActiveElement(document);
      if (active && active.tagName === "INPUT" && isUsableInput(active)) {
        target = active;
      }
    }
    let filledCode = false;
    if (target) { setInputValue(target, codeVal); filledCode = true; }
    let submitted = false;
    if (doSubmit && target) {
      submitted = clickSubmitControl(target);
    }
    return JSON.stringify({ origin, filledCode, submitted });
  })(${JSON.stringify(input.expectedOrigins)}, ${JSON.stringify(input.code)}, ${JSON.stringify(input.submit)})`;
}

export function createNativeComputerService(
  config: ComputerDesktopConfig | undefined,
  options: {
    allowPrivateHosts?: boolean;
    /** Tests can inject an external VNC/CDP pair without spawning Xtigervnc or Chrome. */
    externalProcesses?: boolean;
    /** Resolves an internal bot ID to its display name for status banners. */
    botName?: (botId: string) => string | undefined;
    /** Called when a handoff is created or settled so live streams refresh. */
    onHandoffChanged?: (botId: string) => void;
    /** Handoff timeout in ms (defaults to 15 minutes). */
    handoffTimeoutMs?: number;
    /** Optional DNS resolver override for tests. */
    lookup?: DnsLookup;
    /** Startup wait timeout for Xtigervnc in ms (defaults to 8s). */
    vncReadyTimeoutMs?: number;
    /** Startup wait timeout for Chrome CDP in ms (defaults to 10s). */
    chromeReadyTimeoutMs?: number;
    /** SIGTERM -> SIGKILL grace timeout during close() in ms (defaults to 2s). */
    shutdownGraceMs?: number;
    /** Grace window in ms before releasing human control after an abnormal display WS close (defaults to 30s). */
    disconnectGraceMs?: number;
  } = {},
): NativeComputerService {
  const cdp = config ? new CdpClient(config.cdpPort) : undefined;
  const serviceScope = makeManagedScope("sequential");
  let starting: Promise<void> | undefined;
  let closed = false;
  let vncProc: ChildProcess | undefined;
  let vncReady = false;
  const isManagedVncAlive = () =>
    Boolean(vncReady && vncProc && vncProc.exitCode === null && vncProc.signalCode === null);
  let control: ControlLease = { kind: "idle" };
  let botQueue: Promise<void> = Promise.resolve();
  const allowPrivateHosts = options.allowPrivateHosts ?? false;
  const vncReadyTimeoutMs = options.vncReadyTimeoutMs ?? 8_000;
  const chromeReadyTimeoutMs = options.chromeReadyTimeoutMs ?? 10_000;
  const shutdownGraceMs = options.shutdownGraceMs ?? 2_000;
  const disconnectGraceMs = options.disconnectGraceMs ?? 30_000;
  const activeDisplayBridges = new Map<string, Set<TcpRfbBridge>>();
  const disconnectReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearDisconnectTimer = (viewerId: string) => {
    const timer = disconnectReleaseTimers.get(viewerId);
    if (timer) {
      clearTimeout(timer);
      disconnectReleaseTimers.delete(viewerId);
    }
  };
  type PendingHandoff = {
    id: string;
    botId: string;
    epoch: string;
    sessionId: string;
    state: HandoffState;
    attention: AttentionRequest;
    settle: (outcome: ComputerHandoffOutcome) => void;
  };
  const handoffs = new Map<string, PendingHandoff>();
  const handoffTimeoutMs = options.handoffTimeoutMs ?? 15 * 60_000;

  const vncBin = config?.vncBin ?? DEFAULT_VNC_BIN;
  const chromeBin = findChromeBinary(config?.chromeBin);
  const configured = Boolean(
    config && (options.externalProcesses || (existsSync(vncBin) && chromeBin)),
  );

  /**
   * Navigates with every document request (the first hop and each redirect) paused through CDP
   * Fetch so its host is checked, DNS answers included, before Chrome connects. A blocked
   * document fails the navigation; the page is left on about:blank if it still lands somewhere
   * private (for example through a script redirect after load).
   */
  async function navigateGuarded(
    send: CdpSend,
    onEvent: CdpEventSubscribe,
    url: string,
  ): Promise<{ url: string; title: string }> {
    let blocked: Error | undefined;
    const intercepts = new Set<Promise<void>>();
    const settleIntercepts = async () => {
      while (intercepts.size > 0) await Promise.allSettled([...intercepts]);
      if (blocked) throw blocked;
    };
    const unsubscribe = onEvent("Fetch.requestPaused", (params) => {
      const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
      if (!requestId) return;
      const request = params.request as { url?: unknown } | undefined;
      const requestUrl = typeof request?.url === "string" ? request.url : "";
      const task = (async () => {
        try {
          await assertSafeBrowserUrlAsync(requestUrl, allowPrivateHosts, options.lookup);
        } catch (error) {
          blocked ??=
            error instanceof Error ? error : new InvalidInput(BLOCKED_BROWSER_HOST_MESSAGE);
          await send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(
            () => undefined,
          );
          return;
        }
        await send("Fetch.continueRequest", { requestId }).catch(() => undefined);
      })().finally(() => intercepts.delete(task));
      intercepts.add(task);
    });
    let fetchEnabled = false;
    try {
      await send("Fetch.enable", {
        patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
      });
      fetchEnabled = true;
      const nav = await send("Page.navigate", { url });
      await settleIntercepts();
      if (typeof nav.errorText === "string" && nav.errorText)
        throw new Error(`Navigation failed: ${nav.errorText}`);
      await new Promise((resolve) => setTimeout(resolve, 600));
      await settleIntercepts();
      const info = await send("Runtime.evaluate", {
        expression: "JSON.stringify({ url: location.href, title: document.title })",
        returnByValue: true,
      });
      const parsed = JSON.parse(
        String((info.result as { value?: string } | undefined)?.value || "{}"),
      ) as { url?: string; title?: string };
      if (parsed.url && /^https?:/i.test(parsed.url)) {
        try {
          await assertSafeBrowserUrlAsync(parsed.url, allowPrivateHosts, options.lookup);
        } catch (error) {
          await send("Page.navigate", { url: "about:blank" }).catch(() => undefined);
          throw error;
        }
      }
      return { url: parsed.url ?? url, title: parsed.title ?? "" };
    } finally {
      unsubscribe();
      if (fetchEnabled) await send("Fetch.disable").catch(() => undefined);
    }
  }

  async function ensureRunning(): Promise<void> {
    if (!config || !configured)
      throw new Conflict("The shared desktop is not configured on this host.");
    if (closed) throw new Conflict("The shared desktop service is closed.");
    if (options.externalProcesses) return;
    if (starting) return starting;
    const cfg = config;
    const startupEffect = Effect.gen(function* () {
      const startupScope = Scope.makeUnsafe("sequential");
      let committed = false;
      const runInStartup = Effect.gen(function* () {
        mkdirSync(cfg.stateDirectory, { recursive: true, mode: 0o700 });
        const profileDir = join(cfg.stateDirectory, "browser-profile");
        mkdirSync(profileDir, { recursive: true, mode: 0o700 });

        if (!isManagedVncAlive() && !(yield* fromPromise(() => isTcpPortOpen(cfg.vncPort)))) {
          if (closed)
            return yield* Effect.fail(new Conflict("The shared desktop service is closed."));
          const proc = yield* acquireProcess(
            () =>
              spawn(
                vncBin,
                [
                  cfg.display,
                  "-rfbport",
                  String(cfg.vncPort),
                  "-localhost",
                  "yes",
                  "-SecurityTypes",
                  "None",
                  // Loopback-only display with no password; disable TigerVNC's IP blacklist so
                  // short TCP readiness probes or client reconnects can never lock out 127.0.0.1.
                  "-BlacklistThreshold",
                  "0",
                  "-BlacklistTimeout",
                  "0",
                  "-geometry",
                  cfg.geometry,
                  "-depth",
                  "24",
                  "-AlwaysShared",
                ],
                {
                  stdio: "ignore",
                  env: { ...process.env, HOME: cfg.stateDirectory },
                },
              ),
            { graceMs: shutdownGraceMs },
          );
          vncProc = proc;
          vncReady = false;
          proc.on("error", () => {});
          proc.once("exit", () => {
            if (vncProc === proc) {
              vncProc = undefined;
              vncReady = false;
            }
          });
          const ready = yield* waitForEffect(
            () => isTcpPortOpen(cfg.vncPort),
            vncReadyTimeoutMs,
            () => closed || proc.exitCode !== null || proc.signalCode !== null,
          );
          if (closed)
            return yield* Effect.fail(new Conflict("The shared desktop service is closed."));
          if (!ready)
            return yield* Effect.fail(
              new Conflict("Could not start the shared desktop display server."),
            );
          vncReady = true;
        }

        if (cdp && !(yield* fromPromise(() => cdp.isReady())) && chromeBin) {
          if (closed)
            return yield* Effect.fail(new Conflict("The shared desktop service is closed."));
          const [width, height] = cfg.geometry.split("x");
          const xdgConfig = join(cfg.stateDirectory, "xdg", "config");
          const xdgCache = join(cfg.stateDirectory, "xdg", "cache");
          mkdirSync(xdgConfig, { recursive: true, mode: 0o700 });
          mkdirSync(xdgCache, { recursive: true, mode: 0o700 });
          const proc = yield* acquireProcess(
            () =>
              spawn(
                chromeBin,
                [
                  `--remote-debugging-port=${cfg.cdpPort}`,
                  `--user-data-dir=${profileDir}`,
                  "--no-first-run",
                  "--no-default-browser-check",
                  "--no-sandbox",
                  "--disable-gpu",
                  "--disable-dev-shm-usage",
                  "--window-position=0,0",
                  `--window-size=${width},${height}`,
                  "about:blank",
                ],
                {
                  stdio: "ignore",
                  env: {
                    ...process.env,
                    DISPLAY: cfg.display,
                    HOME: cfg.stateDirectory,
                    XDG_CONFIG_HOME: xdgConfig,
                    XDG_CACHE_HOME: xdgCache,
                  },
                },
              ),
            { graceMs: shutdownGraceMs },
          );
          proc.on("error", () => {});
          const ready = yield* waitForEffect(
            () => cdp.isReady(),
            chromeReadyTimeoutMs,
            () => closed || proc.exitCode !== null || proc.signalCode !== null,
          );
          if (closed)
            return yield* Effect.fail(new Conflict("The shared desktop service is closed."));
          if (!ready)
            return yield* Effect.fail(new Conflict("Could not start the shared browser."));
        }

        if (closed)
          return yield* Effect.fail(new Conflict("The shared desktop service is closed."));
        committed = true;
        serviceScope.addFinalizer(Scope.close(startupScope, Exit.void));
      });

      return yield* Scope.provide(runInStartup, startupScope).pipe(
        Effect.onExit((exit) =>
          committed && Exit.isSuccess(exit) ? Effect.void : Scope.close(startupScope, Exit.void),
        ),
      );
    });

    const fiber = serviceScope.fork(startupEffect);
    starting = toPromise(
      Fiber.join(fiber),
      () => new Conflict("The shared desktop service is closed."),
    ).finally(() => {
      starting = undefined;
    });
    return starting;
  }

  function statusFor(actorId?: string): Promise<ComputerStatus> {
    return (async () => {
      if (!config || !configured) {
        return {
          available: false,
          running: false,
          browserReady: false,
          label: "Household computer",
          reason: "The shared desktop is not configured yet.",
          control: { kind: "idle" },
          terminal: { available: false, target: "" },
        };
      }
      const [running, browserReady] = await Promise.all([
        // Avoid opening raw TCP probe sockets against our managed Xtigervnc on every status poll.
        options.externalProcesses
          ? isTcpPortOpen(config.vncPort)
          : Promise.resolve(isManagedVncAlive()),
        cdp ? cdp.isReady() : Promise.resolve(false),
      ]);
      const reportedControl: ComputerStatus["control"] =
        control.kind === "human"
          ? { kind: "human", name: control.actorName, mine: control.actorId === actorId }
          : control.kind === "bot"
            ? control.botId
              ? {
                  kind: "bot",
                  botId: control.botId,
                  name: options.botName?.(control.botId) || control.botId,
                }
              : { kind: "bot", name: "Assistant" }
            : { kind: "idle" };
      return {
        available: true,
        running,
        browserReady,
        label: "Household computer",
        control: reportedControl,
        terminal: { available: false, target: "" },
      };
    })();
  }

  function releaseHumanControl(matcher: { viewerId?: string; actorId?: string }): void {
    if (control.kind !== "human") return;
    if (
      (matcher.viewerId !== undefined && control.viewerId === matcher.viewerId) ||
      (matcher.actorId !== undefined && control.actorId === matcher.actorId)
    ) {
      const { viewerId, actorId } = control;
      clearDisconnectTimer(viewerId);
      control = { kind: "idle" };
      for (const pending of [...handoffs.values()]) {
        if (
          pending.state.kind === "taken" &&
          (pending.state.viewerId === viewerId || pending.state.actorId === actorId)
        ) {
          pending.settle("handed_back");
        }
      }
    }
  }

  async function computerRequest(
    input: ComputerRequest,
  ): Promise<ComputerStatus | ComputerAttachment> {
    switch (input.action) {
      case "status":
        return statusFor(input.actorId);
      case "observe": {
        await ensureRunning();
        const viewerId =
          input.viewerId && /^[A-Za-z0-9_-]{16,200}$/.test(input.viewerId)
            ? input.viewerId
            : `viewer_${randomBytes(16).toString("base64url")}`;
        return {
          ticket: randomBytes(24).toString("base64url"),
          path: "/api/display/ws",
          viewerId,
        } satisfies ComputerAttachment;
      }
      case "take": {
        if (!config || !configured)
          throw new Conflict("The shared desktop is not configured on this host.");
        if (control.kind === "human") clearDisconnectTimer(control.viewerId);
        clearDisconnectTimer(input.viewerId);
        control = {
          kind: "human",
          actorId: input.actorId,
          actorName: input.actorName,
          viewerId: input.viewerId,
        };
        let hasTaken = false;
        for (const pending of handoffs.values()) {
          if (pending.state.kind === "taken") {
            pending.state = { kind: "taken", viewerId: input.viewerId, actorId: input.actorId };
            hasTaken = true;
          }
        }
        if (!hasTaken) {
          for (const pending of handoffs.values()) {
            if (pending.state.kind === "waiting") {
              pending.state = { kind: "taken", viewerId: input.viewerId, actorId: input.actorId };
              break;
            }
          }
        }
        return statusFor(input.actorId);
      }
      case "release": {
        releaseHumanControl({ viewerId: input.viewerId, actorId: input.actorId });
        return statusFor(input.actorId);
      }
      case "handoff": {
        const entry = handoffs.get(input.requestId);
        if (
          !entry ||
          entry.botId !== input.profile ||
          entry.epoch !== input.epoch ||
          entry.sessionId !== input.sessionId
        ) {
          return { status: "expired" } as unknown as ComputerStatus;
        }
        entry.settle("declined");
        return { status: "ok" } as unknown as ComputerStatus;
      }
    }
  }

  function connectComputerDisplay(attachment: ComputerAttachment): WebSocket {
    if (!config || !configured)
      throw new Conflict("The shared desktop is not configured on this host.");
    const bridge = new TcpRfbBridge("127.0.0.1", config.vncPort);
    const viewerId = attachment.viewerId;
    if (viewerId) {
      clearDisconnectTimer(viewerId);
      let bridges = activeDisplayBridges.get(viewerId);
      if (!bridges) {
        bridges = new Set();
        activeDisplayBridges.set(viewerId, bridges);
      }
      bridges.add(bridge);
      bridge.once("close", (code: number) => {
        const current = activeDisplayBridges.get(viewerId);
        current?.delete(bridge);
        if (current && current.size === 0) activeDisplayBridges.delete(viewerId);
        if (activeDisplayBridges.has(viewerId)) return;
        if (control.kind !== "human" || control.viewerId !== viewerId) return;
        if (code === 1000 || code === 1001) {
          releaseHumanControl({ viewerId });
          return;
        }
        clearDisconnectTimer(viewerId);
        const timer = setTimeout(() => {
          disconnectReleaseTimers.delete(viewerId);
          if (!activeDisplayBridges.has(viewerId)) {
            releaseHumanControl({ viewerId });
          }
        }, disconnectGraceMs);
        timer.unref();
        disconnectReleaseTimers.set(viewerId, timer);
      });
    }
    return bridge as unknown as WebSocket;
  }

  function assertBotControlAllowed() {
    if (control.kind === "human")
      throw new Conflict(
        `${control.actorName} currently has control of the household computer. Wait until they hand control back.`,
      );
  }

  /**
   * Defense-in-depth serialization beneath `ComputerLeaseLock`, also enforcing the
   * post-`ensureRunning()` human-control check and lease-scoped cleanup for direct callers.
   */
  async function runWithBotLease<T>(
    botId: string | undefined,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw new Error("Aborted");
    if (closed) throw new Conflict("The shared desktop service is closed.");
    assertBotControlAllowed();

    const previous = botQueue;
    const run = previous.then(async () => {
      if (signal?.aborted) throw new Error("Aborted");
      if (closed) throw new Conflict("The shared desktop service is closed.");
      assertBotControlAllowed();
      await ensureRunning();
      if (signal?.aborted) throw new Error("Aborted");
      if (closed) throw new Conflict("The shared desktop service is closed.");
      assertBotControlAllowed();
      const leaseId = `lease_${randomBytes(8).toString("hex")}`;
      control = { kind: "bot", leaseId, ...(botId ? { botId } : {}) };
      try {
        return await fn();
      } finally {
        if (control.kind === "bot" && control.leaseId === leaseId) {
          control = { kind: "idle" };
        }
      }
    });
    botQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  const backend: ComputerBackend = {
    async execute(action: ComputerAction, ctx: McpToolContext, signal: AbortSignal) {
      if (!config || !configured || !cdp)
        throw new Error("The household computer is not configured on this host.");
      if (action.name === "computer_status") {
        const current = await statusFor();
        let url: string | undefined;
        let title: string | undefined;
        if (current.browserReady && control.kind !== "human") {
          try {
            const info = await cdp.withPage(async (send) => {
              const res = await send("Runtime.evaluate", {
                expression: "JSON.stringify({ url: location.href, title: document.title })",
                returnByValue: true,
              });
              const value = (res.result as { value?: string } | undefined)?.value;
              return value ? (JSON.parse(value) as { url?: string; title?: string }) : {};
            }, signal);
            url = info.url;
            title = info.title;
          } catch {
            /* Browser may still be initializing. */
          }
        }
        return { ...current, ...(url ? { url } : {}), ...(title ? { title } : {}) };
      }
      return runWithBotLease(ctx.botId, signal, () =>
        cdp.withPage(async (send, onEvent) => {
          switch (action.name) {
            case "computer_screenshot": {
              const shot = await send("Page.captureScreenshot", { format: "png" });
              const pngBase64 = typeof shot.data === "string" ? shot.data : "";
              const [width, height] = config.geometry.split("x").map(Number);
              return { pngBase64, width, height };
            }
            case "computer_click": {
              const button = action.args.button ?? "left";
              const buttons = button === "left" ? 1 : button === "right" ? 2 : 4;
              await send("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: action.args.x,
                y: action.args.y,
              });
              await send("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x: action.args.x,
                y: action.args.y,
                button,
                buttons,
                clickCount: 1,
              });
              await send("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x: action.args.x,
                y: action.args.y,
                button,
                buttons: 0,
                clickCount: 1,
              });
              return { clicked: { x: action.args.x, y: action.args.y, button } };
            }
            case "computer_type": {
              await send("Input.insertText", { text: action.args.text });
              return { typed: action.args.text.length };
            }
            case "computer_key": {
              const parsed = parseKeySpec(action.args.key);
              await send("Input.dispatchKeyEvent", {
                type: parsed.text ? "keyDown" : "rawKeyDown",
                key: parsed.key,
                code: parsed.code,
                modifiers: parsed.modifiers,
                ...(parsed.text ? { text: parsed.text, unmodifiedText: parsed.text } : {}),
              });
              await send("Input.dispatchKeyEvent", {
                type: "keyUp",
                key: parsed.key,
                code: parsed.code,
                modifiers: parsed.modifiers,
              });
              return { pressed: action.args.key };
            }
            case "computer_scroll": {
              const [w, h] = config.geometry.split("x").map(Number);
              await send("Input.dispatchMouseEvent", {
                type: "mouseWheel",
                x: Math.floor((w || 1280) / 2),
                y: Math.floor((h || 800) / 2),
                deltaX: action.args.deltaX ?? 0,
                deltaY: action.args.deltaY,
              });
              return { scrolled: { deltaX: action.args.deltaX ?? 0, deltaY: action.args.deltaY } };
            }
            case "browser_navigate": {
              const url = await assertSafeBrowserUrlAsync(
                action.args.url,
                allowPrivateHosts,
                options.lookup,
              );
              await send("Page.enable");
              return await navigateGuarded(send, onEvent, url);
            }
            case "browser_snapshot": {
              const evalResult = await send("Runtime.evaluate", {
                expression: buildBrowserSnapshotExpression(MAX_SNAPSHOT_TEXT),
                returnByValue: true,
              });
              const value = (evalResult.result as { value?: string } | undefined)?.value;
              return value
                ? (JSON.parse(value) as Record<string, unknown>)
                : { url: "", title: "", text: "" };
            }
          }
        }, signal),
      );
    },
  };

  async function evaluateInIsolatedWorld(
    send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>,
    expression: string,
  ): Promise<Record<string, unknown>> {
    // Evaluate credential origin checks and fills in an isolated CDP execution world so page JS
    // cannot monkey-patch window.location.origin, Array.prototype, or HTMLInputElement.prototype.
    const tree = await send("Page.getFrameTree");
    const frameId = (tree.frameTree as { frame?: { id?: string } } | undefined)?.frame?.id;
    if (!frameId) {
      throw new Conflict("Could not locate the active browser frame for isolated credential fill.");
    }
    const world = await send("Page.createIsolatedWorld", {
      frameId,
      worldName: "wildbots_vault",
      grantUniveralAccess: false,
    });
    const contextId =
      typeof world.executionContextId === "number" ? world.executionContextId : undefined;
    if (contextId === undefined) {
      throw new Conflict("Could not create an isolated execution world for credential fill.");
    }
    return send("Runtime.evaluate", {
      expression,
      contextId,
      returnByValue: true,
    });
  }

  const browserBridge: BrowserPageBridge = {
    async currentOrigin(signal, botId) {
      if (!config || !configured || !cdp)
        throw new Conflict("The shared browser is not configured on this host.");
      return runWithBotLease(botId, signal, () =>
        cdp.withPage(async (send) => {
          const res = await evaluateInIsolatedWorld(
            send,
            "JSON.stringify({ url: location.href, origin: location.origin })",
          );
          const value = (res.result as { value?: string } | undefined)?.value;
          const parsed = value ? (JSON.parse(value) as { url?: string; origin?: string }) : {};
          return { url: parsed.url ?? "", origin: parsed.origin ?? "" };
        }, signal),
      );
    },
    async fillLoginFields(
      { expectedOrigins, identifier, password, submit = false, botId },
      signal,
    ) {
      if (!config || !configured || !cdp)
        throw new Conflict("The shared browser is not configured on this host.");
      return runWithBotLease(botId, signal, () =>
        cdp.withPage(async (send) => {
          // Re-check origin atomically inside an isolated world before injecting the password so a
          // race/redirect or tampered page prototype can NEVER leak a credential to another origin!
          const res = await evaluateInIsolatedWorld(
            send,
            buildFillLoginExpression({
              expectedOrigins,
              identifier,
              password,
              submit,
            }),
          );
          const raw = (res.result as { value?: string } | undefined)?.value;
          const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          const origin = typeof parsed.origin === "string" ? parsed.origin : "";
          if (parsed.error === "origin_mismatch") {
            throw new Conflict(
              `The browser is on ${origin || "an unknown origin"}, not ${expectedOrigins[0]}. Navigate to the saved login's site first.`,
            );
          }
          return {
            origin,
            filledUsername: Boolean(parsed.filledUsername),
            filledPassword: Boolean(parsed.filledPassword),
            submitted: Boolean(parsed.submitted),
          };
        }, signal),
      );
    },
    async fillTotpField({ expectedOrigins, code, submit = false, botId }, signal) {
      if (!config || !configured || !cdp)
        throw new Conflict("The shared browser is not configured on this host.");
      return runWithBotLease(botId, signal, () =>
        cdp.withPage(async (send) => {
          const res = await evaluateInIsolatedWorld(
            send,
            buildFillTotpExpression({
              expectedOrigins,
              code,
              submit,
            }),
          );
          const raw = (res.result as { value?: string } | undefined)?.value;
          const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          const origin = typeof parsed.origin === "string" ? parsed.origin : "";
          if (parsed.error === "origin_mismatch") {
            throw new Conflict(
              `The browser is on ${origin || "an unknown origin"}, not ${expectedOrigins[0]}. Navigate to the saved login's site first.`,
            );
          }
          return {
            origin,
            filledCode: Boolean(parsed.filledCode),
            submitted: Boolean(parsed.submitted),
          };
        }, signal),
      );
    },
  };

  function requestHandoff(
    input: { botId: string; sessionId: string; reason: string; whatToDo: string },
    signal: AbortSignal,
  ): Promise<ComputerHandoffOutcome> {
    if (!config || !configured) return Promise.resolve("computer_unavailable");
    if (closed || signal.aborted) return Promise.resolve("cancelled");
    const id = `handoff_${randomBytes(8).toString("hex")}`;
    const epoch = `ep_${randomBytes(6).toString("hex")}`;
    const deferred = Deferred.makeUnsafe<ComputerHandoffOutcome>();
    const hasTakenHandoff = [...handoffs.values()].some(
      (pending) => pending.state.kind === "taken",
    );
    const initialState: HandoffState =
      control.kind === "human" && !hasTakenHandoff
        ? { kind: "taken", viewerId: control.viewerId, actorId: control.actorId }
        : { kind: "waiting" };
    const entry: PendingHandoff = {
      id,
      botId: input.botId,
      epoch,
      sessionId: input.sessionId,
      state: initialState,
      attention: {
        id,
        kind: "computer",
        title: input.reason,
        detail: input.whatToDo,
        computer: {
          epoch,
          sessionId: input.sessionId,
          reason: input.reason,
          whatToDo: input.whatToDo,
        },
      },
      settle: (outcome: ComputerHandoffOutcome) => {
        if (entry.state.kind === "settled") return;
        entry.state = { kind: "settled" };
        if (Deferred.doneUnsafe(deferred, Exit.succeed(outcome))) {
          handoffs.delete(id);
          options.onHandoffChanged?.(input.botId);
        }
      },
    };
    handoffs.set(id, entry);
    options.onHandoffChanged?.(input.botId);
    const waitEffect = withTimeout(Deferred.await(deferred), handoffTimeoutMs, {
      unref: true,
    }).pipe(
      Effect.map((outcome) => Option.getOrElse(outcome, () => "timed_out" as const)),
      Effect.ensuring(
        Effect.sync(() => {
          entry.state = { kind: "settled" };
          if (handoffs.delete(id)) options.onHandoffChanged?.(input.botId);
        }),
      ),
    );
    return runPromiseWithSignal(waitEffect, signal).catch(() => "cancelled" as const);
  }

  function listHandoffs(botId: string): AttentionRequest[] {
    const result: AttentionRequest[] = [];
    for (const entry of handoffs.values()) {
      if (entry.botId === botId) result.push(entry.attention);
    }
    return result;
  }

  function cancelHandoffs(botId: string, outcome: ComputerHandoffOutcome = "cancelled"): void {
    for (const entry of [...handoffs.values()]) {
      if (entry.botId === botId) entry.settle(outcome);
    }
  }

  async function close(): Promise<void> {
    closed = true;
    vncProc = undefined;
    vncReady = false;
    for (const timer of disconnectReleaseTimers.values()) clearTimeout(timer);
    disconnectReleaseTimers.clear();
    activeDisplayBridges.clear();
    for (const entry of [...handoffs.values()]) entry.settle("cancelled");
    await serviceScope.close();
    if (starting) {
      await starting.catch(() => undefined);
    }
    control = { kind: "idle" };
  }

  return {
    enabled: configured,
    computerRequest,
    connectComputerDisplay,
    requestHandoff,
    listHandoffs,
    cancelHandoffs,
    backend,
    browserBridge,
    close,
  };
}
