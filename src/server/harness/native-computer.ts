import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { Deferred, Effect, Exit, Fiber, Option, Scope } from "effect";
import { Conflict, InvalidInput } from "../../shared/errors.js";
import type {
  ComputerAttachment,
  ComputerHandoffResult,
  ComputerRequest,
  ComputerStatus,
} from "../../shared/computer.js";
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
import {
  assertHostResolvesSafely,
  isBlockedOrPrivateHost,
  matchesAllowedPrivateHost,
  type DnsLookup,
} from "../net/safe-http.js";
import {
  buildBrowserSnapshotExpression,
  buildFillLoginExpression,
  buildFillTotpExpression,
  MAX_SNAPSHOT_TEXT,
} from "./browser-eval.js";
import { CdpClient, type CdpEventSubscribe, type CdpSend } from "./cdp-client.js";
import {
  acquireBrowserEgressProxy,
  browserEgressChromeArgs,
  type BrowserEgressProxy,
} from "./browser-egress-proxy.js";
import { acquireProcess } from "./process-spawn.js";
import { TcpRfbBridge } from "./rfb-bridge.js";

export {
  buildBrowserSnapshotExpression,
  buildFillLoginExpression,
  buildFillTotpExpression,
} from "./browser-eval.js";
export { CdpClient, type CdpEventSubscribe, type CdpSend } from "./cdp-client.js";
export { TcpRfbBridge } from "./rfb-bridge.js";

const DEFAULT_CHROME_BINS = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];
const DEFAULT_VNC_BIN = "/usr/bin/Xtigervnc";
const BLOCKED_BROWSER_HOST_MESSAGE =
  "The shared browser cannot navigate to local or private network addresses.";
export interface BrowserUrlPolicy {
  allowPrivateHosts?: boolean;
  allowedPrivateHosts?: readonly string[];
}

function resolveBrowserUrlPolicy(policy: boolean | BrowserUrlPolicy = false): {
  allowPrivateHosts: boolean;
  allowedPrivateHosts: readonly string[];
} {
  if (typeof policy === "boolean") {
    return { allowPrivateHosts: policy, allowedPrivateHosts: [] };
  }
  return {
    allowPrivateHosts: policy.allowPrivateHosts ?? false,
    allowedPrivateHosts: policy.allowedPrivateHosts ?? [],
  };
}

export function assertSafeBrowserUrl(
  raw: string,
  policy: boolean | BrowserUrlPolicy = false,
): string {
  const { allowPrivateHosts, allowedPrivateHosts } = resolveBrowserUrlPolicy(policy);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InvalidInput("Enter a valid HTTP or HTTPS URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new InvalidInput("The shared browser only opens http:// and https:// pages.");
  const allowPrivateNonLoopback =
    !allowPrivateHosts && matchesAllowedPrivateHost(url.hostname, allowedPrivateHosts);
  if (isBlockedOrPrivateHost(url.hostname, allowPrivateHosts, allowPrivateNonLoopback))
    throw new InvalidInput(BLOCKED_BROWSER_HOST_MESSAGE);
  return url.href;
}

export async function assertSafeBrowserUrlAsync(
  raw: string,
  policy: boolean | BrowserUrlPolicy = false,
  lookupFn?: DnsLookup,
): Promise<string> {
  const { allowPrivateHosts, allowedPrivateHosts } = resolveBrowserUrlPolicy(policy);
  const href = assertSafeBrowserUrl(raw, policy);
  const url = new URL(href);
  const allowPrivateNonLoopback =
    !allowPrivateHosts && matchesAllowedPrivateHost(url.hostname, allowedPrivateHosts);
  await assertHostResolvesSafely(url.hostname, {
    allowPrivate: allowPrivateHosts,
    allowPrivateNonLoopback,
    label: "shared browser navigation",
    blockedMessage: BLOCKED_BROWSER_HOST_MESSAGE,
    lookupFn,
  });
  return href;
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
  computerRequest(
    input: ComputerRequest,
  ): Promise<ComputerStatus | ComputerAttachment | ComputerHandoffResult>;
  connectComputerDisplay(attachment: ComputerAttachment): TcpRfbBridge;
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
export function createNativeComputerService(
  config: ComputerDesktopConfig | undefined,
  options: {
    allowPrivateHosts?: boolean;
    allowedPrivateHosts?: readonly string[];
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
  let chromeProc: ChildProcess | undefined;
  let chromeReady = false;
  const isManagedChromeAlive = () =>
    Boolean(
      chromeReady && chromeProc && chromeProc.exitCode === null && chromeProc.signalCode === null,
    );
  let egressProxy: BrowserEgressProxy | undefined;
  let control: ControlLease = { kind: "idle" };
  let botQueue: Promise<void> = Promise.resolve();
  const allowPrivateHosts = options.allowPrivateHosts ?? false;
  const allowedPrivateHosts = options.allowedPrivateHosts ?? config?.allowedPrivateHosts ?? [];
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
   *
   * This is the per-navigation hop policy layered on top of the browser egress proxy
   * (`browser-egress-proxy.ts`), which checks every connection Chrome makes, including
   * subresources, popups, workers, and VNC input. The proxy cannot tell hops apart, so it
   * always permits allowlisted private hosts; this guard is what stops a public first hop from
   * redirecting an agent navigation into them.
   */
  async function navigateGuarded(
    send: CdpSend,
    onEvent: CdpEventSubscribe,
    url: string,
    hopPolicy: BrowserUrlPolicy,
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
          await assertSafeBrowserUrlAsync(requestUrl, hopPolicy, options.lookup);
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
          await assertSafeBrowserUrlAsync(parsed.url, hopPolicy, options.lookup);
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

        if (!isManagedVncAlive()) {
          if (yield* fromPromise(() => isTcpPortOpen(cfg.vncPort)))
            return yield* Effect.fail(
              new Conflict(
                "The shared display port is already in use. Stop the other process before starting the shared display.",
              ),
            );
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

        if (cdp && chromeBin && !isManagedChromeAlive()) {
          if (closed)
            return yield* Effect.fail(new Conflict("The shared desktop service is closed."));
          // Never adopt or shut down another browser. Even a non-CDP listener can prevent
          // Chrome from binding its debugging port while the browser process stays alive.
          if (yield* fromPromise(() => isTcpPortOpen(cfg.cdpPort)))
            return yield* Effect.fail(
              new Conflict(
                "The shared browser's debugging port is already in use. Stop the other process before starting the shared browser.",
              ),
            );
          if (!egressProxy) {
            const proxy = yield* acquireBrowserEgressProxy({
              allowPrivateHosts,
              allowedPrivateHosts,
              ...(options.lookup ? { lookup: options.lookup } : {}),
            });
            egressProxy = proxy;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                if (egressProxy === proxy) egressProxy = undefined;
              }),
            );
          }
          const proxyPort = egressProxy.port;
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
                  ...browserEgressChromeArgs(proxyPort),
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
          chromeReady = false;
          chromeProc = proc;
          proc.once("exit", () => {
            if (chromeProc === proc) chromeProc = undefined;
          });
          const ready = yield* waitForEffect(
            () => cdp.isReady(),
            chromeReadyTimeoutMs,
            () => closed || proc.exitCode !== null || proc.signalCode !== null,
          );
          if (closed)
            return yield* Effect.fail(new Conflict("The shared desktop service is closed."));
          if (!ready || proc.exitCode !== null || proc.signalCode !== null)
            return yield* Effect.fail(new Conflict("Could not start the shared browser."));
          chromeReady = true;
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
        cdp && (options.externalProcesses || isManagedChromeAlive())
          ? cdp.isReady()
          : Promise.resolve(false),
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
  ): Promise<ComputerStatus | ComputerAttachment | ComputerHandoffResult> {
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
          return { status: "expired" };
        }
        entry.settle("declined");
        return { status: "ok" };
      }
    }
  }

  function connectComputerDisplay(attachment: ComputerAttachment): TcpRfbBridge {
    if (!config || !configured)
      throw new Conflict("The shared desktop is not configured on this host.");
    if (closed || (!options.externalProcesses && !isManagedVncAlive()))
      throw new Conflict("The shared display is no longer running.");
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
        if (closed) return;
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
    return bridge;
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
              const initialPolicy: BrowserUrlPolicy = { allowPrivateHosts, allowedPrivateHosts };
              const url = await assertSafeBrowserUrlAsync(
                action.args.url,
                initialPolicy,
                options.lookup,
              );
              const initialHost = new URL(url).hostname;
              const hopPolicy: BrowserUrlPolicy = {
                allowPrivateHosts,
                allowedPrivateHosts: matchesAllowedPrivateHost(initialHost, allowedPrivateHosts)
                  ? allowedPrivateHosts
                  : [],
              };
              await send("Page.enable");
              return await navigateGuarded(send, onEvent, url, hopPolicy);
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
    chromeProc = undefined;
    for (const timer of disconnectReleaseTimers.values()) clearTimeout(timer);
    disconnectReleaseTimers.clear();
    for (const bridges of [...activeDisplayBridges.values()]) {
      for (const bridge of [...bridges]) bridge.terminate();
    }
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
