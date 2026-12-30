import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import WebSocket, { type RawData } from "ws";
import type { Runtime, User } from "../shared/types.js";
import type {
  ComputerAttachment,
  ComputerHandoffResult,
  ComputerStatus,
} from "../shared/computer.js";
import { confirmationWindow, isTerminalAdmin } from "./admin-gate.js";
import { apiRoute } from "./api-route.js";
import { hash, signedIn } from "./auth.js";
import { allowedIdentity, type Config } from "./config.js";
import type { Store } from "./store.js";
import { SystemTerminal, TerminalAttachments, type TerminalSink } from "./terminal.js";
import { safeError } from "./logging.js";
import { assistantNotFoundError, visibleTo } from "./bot-access.js";
import { httpError } from "./http-error.js";
import { rawDataText } from "./raw-data-text.js";

/**
 * Narrow display transport contract satisfied by both `ws.WebSocket` and `RfbBridge`.
 */
export interface DisplayBridge {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: RawData): void;
  send(data: RawData, options: { binary?: boolean }): void;
  close(code?: number, data?: string | Buffer): void;
  terminate(): void;
  pause(): void;
  resume(): void;
  on(event: "open", listener: () => void): this;
  on(event: "message", listener: (data: RawData, isBinary: boolean) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  once(event: "open", listener: () => void): this;
  once(event: "message", listener: (data: RawData, isBinary: boolean) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "close", listener: (code: number, reason: Buffer) => void): this;
}

declare module "../shared/types.js" {
  interface Runtime {
    connectComputerDisplay?: (attachment: ComputerAttachment, actorId: string) => DisplayBridge;
  }
}

type Session = { kind: "web" | "native"; hash: string; userId: string };
type Attachment = {
  session: Session;
  expires: number;
  type: "desktop" | "terminal";
  native?: ComputerAttachment;
};
declare module "fastify" {
  interface FastifyRequest {
    computerAttachment?: Attachment;
  }
}
const viewer = z.string().regex(/^[A-Za-z0-9_-]{16,200}$/);
const ticketQuery = z
  .object({
    ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    // A terminal page that can resume asks for a `new` stream, or names the one it held and the
    // offset it reached in it. A page that sends neither is never kept waiting for.
    stream: z.union([z.literal("new"), z.string().regex(/^[a-f0-9]{32}$/)]).optional(),
    offset: z
      .string()
      .regex(/^(0|[1-9]\d{0,14})$/)
      .optional(),
  })
  .strict();
const empty = z.object({}).strict();
const maxBuffered = 4 * 1024 * 1024;
/** Full-frame RFB updates (e.g. 1280x800 raw) exceed 4 MiB; apply upstream backpressure before hitting this ceiling. */
const maxDesktopBuffered = 16 * 1024 * 1024;
const desktopHighWater = 512 * 1024;
const desktopLowWater = 256 * 1024;
const frameSize = (data: RawData) =>
  Array.isArray(data) ? data.reduce((size, item) => size + item.length, 0) : data.byteLength;
// The WebSocket plugin admits frames up to a linked Mac's 8 MiB; these sockets keep their own 256 KiB limit.
export const socketFrameLimit = 256 * 1024;
// Cap retained desktop viewer IDs per member so long-running watch previews never grow unboundedly.
const MAX_VIEWERS_PER_USER = 64;
const VIEWER_TTL_MS = 24 * 3600_000;
export type Terminals = Pick<
  SystemTerminal,
  | "isAvailable"
  | "target"
  | "getReason"
  | "sessionId"
  | "sessions"
  | "attach"
  | "end"
  | "endSession"
  | "close"
>;
const closeCode = (code: number) =>
  (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
  (code >= 3000 && code <= 4999)
    ? code
    : 1011;

export async function installComputerRoutes(
  app: FastifyInstance,
  config: Config,
  store: Store,
  runtime: Runtime,
  terminals: Terminals = new SystemTerminal(config.computerTerminal),
) {
  const tickets = new Map<string, Attachment>();
  const viewers = new Map<string, Map<string, number>>();
  const sockets = new Set<WebSocket>();
  const desktopViewers = new Map<string, number>();
  const timers = new Set<NodeJS.Timeout>();
  const attachments = new TerminalAttachments();
  let closing = false;
  function rememberViewer(userId: string, viewerId: string) {
    const now = Date.now();
    const owned = viewers.get(userId) ?? new Map<string, number>();
    for (const [id, seenAt] of owned) {
      if (now - seenAt > VIEWER_TTL_MS && !desktopViewers.has(id)) owned.delete(id);
    }
    owned.delete(viewerId);
    owned.set(viewerId, now);
    while (owned.size > MAX_VIEWERS_PER_USER) {
      const oldest = [...owned.keys()].find((id) => !desktopViewers.has(id));
      if (!oldest) break;
      owned.delete(oldest);
    }
    viewers.set(userId, owned);
  }
  function hasViewer(userId: string, viewerId: string) {
    const owned = viewers.get(userId);
    const seenAt = owned?.get(viewerId);
    if (seenAt === undefined) return false;
    const now = Date.now();
    if (now - seenAt > VIEWER_TTL_MS && !desktopViewers.has(viewerId)) {
      owned!.delete(viewerId);
      return false;
    }
    owned!.delete(viewerId);
    owned!.set(viewerId, now);
    return true;
  }
  function source(req: FastifyRequest): Session {
    const userId = signedIn(req).id;
    if (req.nativeSessionHash) return { kind: "native", hash: req.nativeSessionHash, userId };
    if (!req.cookies.session) throw httpError(401, "Sign in required");
    return { kind: "web", hash: hash(req.cookies.session), userId };
  }
  function valid(session: Session) {
    if (closing) return false;
    const record =
      session.kind === "web"
        ? store.accounts.getSession(session.hash)
        : store.accounts.getNativeSession(session.hash);
    const user = record && store.accounts.getUser(record.userId);
    return Boolean(user && user.id === session.userId && allowedIdentity(config, user));
  }
  const actor = (req: FastifyRequest) => ({
    actorId: signedIn(req).id,
    actorName: signedIn(req).name,
  });
  const admins = () => config.computerTerminalAdmins ?? [];
  const terminalAdmin = (user: User) => isTerminalAdmin(config, user);
  // The desktop is for every household member; the shell is for terminal administrators, in a
  // browser or in the iOS app.
  function shellDenial(req: FastifyRequest): string | undefined {
    if (!admins().length) return "The system terminal is turned off for this household.";
    if (!terminalAdmin(signedIn(req)))
      return "The system terminal is limited to household administrators.";
    return undefined;
  }
  // When the person behind this session last proved who they are: the web's confirmation for a
  // browser, the iOS app's own for a native session.
  const confirmedAt = (session: Session) =>
    session.kind === "web"
      ? store.accounts.sessionConfirmedAt(session.hash)
      : store.accounts.nativeSessionConfirmedAt(session.hash);
  function confirmed(req: FastifyRequest) {
    const at = confirmedAt(source(req));
    return at !== undefined && Date.now() - at <= confirmationWindow;
  }
  async function requireShell(req: FastifyRequest, fresh: boolean) {
    const denied = shellDenial(req);
    if (denied) throw httpError(403, denied);
    if (!(await terminals.isAvailable()))
      throw httpError(
        409,
        (await terminals.getReason()) ?? "The system terminal service is not running on this host.",
      );
    // Open shells continue past the window; only new attachments need a recent sign-in.
    if (fresh && !confirmed(req))
      throw httpError(401, "Confirm it's you to open the terminal.", {
        code: "reauthentication_required",
      });
  }
  // The iOS terminal page has no signed-in request of its own, so the user comes from the ticket's session.
  function audit(
    req: FastifyRequest,
    action: string,
    session: Session,
    user = signedIn(req),
    extra?: Record<string, unknown>,
  ) {
    req.log.info(
      {
        ...extra,
        audit: "terminal",
        action,
        userId: user.id,
        email: user.email,
        session: session.hash.slice(0, 16),
        forwardedFor: req.headers["x-forwarded-for"],
        userAgent: req.headers["user-agent"],
      },
      `System terminal ${action}`,
    );
  }
  function alertAdmins(user: User, session: Session) {
    // One alert per confirmed sign-in, however often that session reconnects.
    const eventId = `terminal-open:${session.hash.slice(0, 16)}:${confirmedAt(session) ?? 0}`;
    for (const admin of store.accounts.users())
      if (terminalAdmin(admin) && allowedIdentity(config, admin))
        store.notifications.queueNotification(eventId, admin.id, {
          title: "System terminal opened",
          body: `${user.name} opened the system terminal.`,
          url: "/?computer=1",
          tag: eventId,
          kind: "security",
          queuedAt: Date.now(),
        });
  }
  async function status(req: FastifyRequest): Promise<ComputerStatus> {
    let native: ComputerStatus = {
      available: false,
      running: false,
      browserReady: false,
      label: "Household computer",
      reason: "The shared desktop is not configured yet.",
      control: { kind: "idle" },
      terminal: { available: false, target: "" },
    };
    if (runtime.computerRequest) {
      try {
        native = (await runtime.computerRequest({
          action: "status",
          ...actor(req),
        })) as ComputerStatus;
      } catch {
        native.reason =
          "The shared desktop is disconnected. The system terminal is independent of that connection.";
      }
    }
    // The desktop itself is one household screen, so a private assistant at work can still be
    // watched there. `control.name` is a display name, so access is checked by `botId`; a missing
    // ID fails closed, and a hidden assistant's ID and name never reach other members.
    if (native.control?.kind === "bot") {
      const { botId } = native.control;
      if (!botId || !visibleTo(store, botId, signedIn(req).id))
        native = { ...native, control: { kind: "bot" } };
    }
    const denied = shellDenial(req);
    if (denied) return { ...native, terminal: { available: false, target: "", reason: denied } };
    const available = await terminals.isAvailable();
    const reason = available ? undefined : await terminals.getReason();
    return {
      ...native,
      terminal: {
        available,
        target: terminals.target,
        ...(reason !== undefined ? { reason } : {}),
        ...(available && !confirmed(req) ? { confirmationRequired: true } : {}),
      },
    };
  }
  function issue(req: FastifyRequest, type: Attachment["type"], native?: ComputerAttachment) {
    for (const [key, value] of tickets) if (value.expires <= Date.now()) tickets.delete(key);
    if (tickets.size >= 1000)
      throw httpError(429, "Too many computer attachment requests. Try again shortly.");
    const token = randomBytes(32).toString("base64url"),
      expires = Date.now() + 30_000;
    tickets.set(hash(token), {
      session: source(req),
      type,
      ...(native !== undefined ? { native } : {}),
      expires,
    });
    return {
      path: `/api/computer/${type}/ws?ticket=${token}`,
      expiresAt: new Date(expires).toISOString(),
      ...(native
        ? { viewerId: native.viewerId }
        : { sessionId: terminals.sessionId(signedIn(req).id), target: terminals.target }),
    };
  }
  function requireDesktop() {
    if (!runtime.computerRequest || !runtime.connectComputerDisplay)
      throw httpError(409, "The shared desktop integration is unavailable.");
  }
  apiRoute(app, "GET /computer", {}, async (req) => status(req));
  apiRoute(
    app,
    "POST /computer/desktop",
    { body: z.object({ viewerId: viewer.optional() }).strict() },
    async (req, input) => {
      requireDesktop();
      const native = (await runtime.computerRequest!({
        action: "observe",
        ...actor(req),
        ...(input.viewerId !== undefined ? { viewerId: input.viewerId } : {}),
      })) as ComputerAttachment;
      if (native.path !== "/api/display/ws" || !viewer.safeParse(native.viewerId).success)
        throw httpError(502, "The desktop service returned an invalid attachment");
      rememberViewer(signedIn(req).id, native.viewerId);
      return issue(req, "desktop", native);
    },
  );
  apiRoute(
    app,
    "POST /computer/control",
    {
      body: z
        .object({
          action: z.enum(["take", "release"]),
          viewerId: viewer,
          override: z.boolean().optional(),
        })
        .strict(),
    },
    async (req, input) => {
      requireDesktop();
      if (!hasViewer(signedIn(req).id, input.viewerId))
        throw httpError(403, "Open the desktop before changing its control.");
      await runtime.computerRequest!({
        action: input.action,
        viewerId: input.viewerId,
        ...(input.override !== undefined ? { override: input.override } : {}),
        ...actor(req),
      });
      return status(req);
    },
  );
  // Not now on an assistant's request to take over. Take over itself is the ordinary control route.
  const handoffParams = z
    .object({
      id: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
      requestId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
    })
    .strict();
  const handoffBody = z
    .object({
      decision: z.literal("decline"),
      epoch: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
      sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
    })
    .strict();
  apiRoute(
    app,
    "POST /bots/:id/computer-handoffs/:requestId",
    { body: handoffBody },
    async (req, body): Promise<ComputerHandoffResult> => {
      const params = handoffParams.parse(req.params);
      if (!visibleTo(store, params.id, signedIn(req).id)) throw assistantNotFoundError();
      requireDesktop();
      const result = await runtime.computerRequest!({
        action: "handoff",
        decision: body.decision,
        profile: params.id,
        requestId: params.requestId,
        epoch: body.epoch,
        sessionId: body.sessionId,
        ...actor(req),
      });
      if (
        !result ||
        !("status" in result) ||
        (result.status !== "ok" && result.status !== "expired")
      )
        throw httpError(502, "The desktop service returned an invalid answer for this request");
      return { status: result.status };
    },
  );
  apiRoute(app, "POST /computer/terminal", { body: empty }, async (req) => {
    await requireShell(req, true);
    const ticket = issue(req, "terminal");
    audit(req, "ticket", source(req));
    return ticket;
  });
  apiRoute(
    app,
    "POST /computer/terminal/end",
    { body: z.object({ sessionId: z.string() }).strict() },
    async (req, input) => {
      await requireShell(req, false);
      if (input.sessionId !== terminals.sessionId(signedIn(req).id))
        throw httpError(403, "This terminal belongs to another household member.");
      await terminals.end(signedIn(req).id);
      audit(req, "end", source(req));
      return { ok: true };
    },
  );

  function guard(type: Attachment["type"]) {
    return async (req: FastifyRequest) => {
      if (!req.nativeSessionHash && req.headers.origin !== config.origin)
        throw httpError(403, "The computer connection must come from this application.");
      const query = ticketQuery.parse(req.query),
        key = hash(query.ticket),
        ticket = tickets.get(key);
      // The iOS app's desktop and terminal pages cannot put the app's bearer token on a WebSocket. A
      // ticket of this type issued to that native session moments ago stands in for it, still once
      // and from this Origin.
      const nativePage = ticket?.session.kind === "native" && !req.nativeSessionHash;
      if (!nativePage && !req.user) throw httpError(401, "Sign in required");
      const current = nativePage ? ticket.session : source(req);
      if (
        !ticket ||
        ticket.expires <= Date.now() ||
        ticket.type !== type ||
        ticket.session.kind !== current.kind ||
        ticket.session.hash !== current.hash ||
        !valid(ticket.session)
      )
        throw httpError(
          401,
          "This computer attachment expired. Reconnect to get a fresh connection.",
        );
      tickets.delete(key);
      req.computerAttachment = ticket;
    };
  }
  function monitor(socket: WebSocket, session: Session) {
    sockets.add(socket);
    const check = () => {
      if (!valid(session)) {
        socket.close(4401, "Sign in again");
        return false;
      }
      return true;
    };
    const timer = setInterval(check, 1000);
    timer.unref();
    timers.add(timer);
    // Signing this device out closes its socket at once; the timer covers expiry.
    const unwatch = store.accounts.onSessionEnded(check);
    socket.once("close", () => {
      unwatch();
      clearInterval(timer);
      timers.delete(timer);
      sockets.delete(socket);
    });
    return check;
  }
  app.get(
    "/api/computer/desktop/ws",
    { websocket: true, preValidation: guard("desktop") },
    (socket, req) => {
      const ticket = req.computerAttachment!,
        check = monitor(socket, ticket.session);
      let upstream: DisplayBridge;
      try {
        upstream = runtime.connectComputerDisplay!(ticket.native!, ticket.session.userId);
      } catch {
        socket.close(1011, "Desktop disconnected");
        return;
      }
      const viewerKey = ticket.native!.viewerId;
      desktopViewers.set(viewerKey, (desktopViewers.get(viewerKey) ?? 0) + 1);
      let pending: { data: RawData; binary: boolean }[] = [],
        bytes = 0;
      let upstreamPaused = false;
      let drainTimer: ReturnType<typeof setInterval> | undefined;
      const clearDrain = () => {
        if (drainTimer) {
          clearInterval(drainTimer);
          drainTimer = undefined;
        }
        if (upstreamPaused) {
          upstreamPaused = false;
          upstream.resume();
        }
      };
      function stop(code = 1011, reason = "Desktop disconnected") {
        clearDrain();
        if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
        if (upstream.readyState === WebSocket.OPEN)
          upstream.close(code === 1000 || code === 1001 ? code : 1011);
        else if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
        pending = [];
        bytes = 0;
      }
      // Install synchronously so noVNC's first handshake frame cannot be dropped.
      socket.on("message", (data, binary) => {
        if (frameSize(data) > socketFrameLimit) {
          stop(1009, "Message too large");
          return;
        }
        if (!check()) return;
        if (!binary) {
          stop(1003, "Desktop requires binary frames");
          return;
        }
        if (upstream.readyState === WebSocket.OPEN) {
          if (upstream.bufferedAmount > maxBuffered) {
            stop(1013, "Desktop connection is too slow");
            return;
          }
          upstream.send(data, { binary });
        } else if (upstream.readyState === WebSocket.CONNECTING) {
          bytes += frameSize(data);
          if (bytes > 256 * 1024) {
            stop(1013, "Desktop connection is too slow");
            return;
          }
          pending.push({ data, binary });
        }
      });
      upstream.on("open", () => {
        for (const frame of pending) upstream.send(frame.data, { binary: frame.binary });
        pending = [];
        bytes = 0;
      });
      upstream.on("message", (data, binary) => {
        if (!check() || socket.readyState !== WebSocket.OPEN) return;
        if (socket.bufferedAmount > maxDesktopBuffered) {
          stop(1013, "Desktop connection is too slow");
          return;
        }
        socket.send(data, { binary });
        if (socket.bufferedAmount > desktopHighWater && !upstreamPaused) {
          upstreamPaused = true;
          upstream.pause();
          drainTimer ??= setInterval(() => {
            if (socket.readyState !== WebSocket.OPEN) {
              clearDrain();
              return;
            }
            if (socket.bufferedAmount <= desktopLowWater) clearDrain();
          }, 25);
          drainTimer.unref?.();
        }
      });
      upstream.on("error", () => stop());
      upstream.on("close", (code, reason) => {
        clearDrain();
        if (socket.readyState === WebSocket.OPEN)
          socket.close(closeCode(code), reason.toString().slice(0, 80));
      });
      socket.on("error", () => stop());
      socket.on("close", (code) => {
        const remaining = (desktopViewers.get(viewerKey) ?? 1) - 1;
        if (remaining) desktopViewers.set(viewerKey, remaining);
        else desktopViewers.delete(viewerKey);
        // A watch-only tab shares the member's reconnect identity. Closing it must
        // not surrender control while another desktop attachment is still open.
        stop(
          remaining ? 1011 : code === 1005 ? 1000 : code === 1000 || code === 1001 ? code : 1011,
        );
      });
    },
  );
  app.get(
    "/api/computer/terminal/ws",
    { websocket: true, preValidation: guard("terminal") },
    (socket, req) => {
      const ticket = req.computerAttachment!,
        check = monitor(socket, ticket.session);
      // The guard just checked that this session's user exists. A native page's request has no user.
      const user = store.accounts.getUser(ticket.session.userId)!;
      const owner = { userId: ticket.session.userId, session: ticket.session.hash };
      const { stream, offset } = ticketQuery.parse(req.query);
      const resumed =
        stream && stream !== "new"
          ? attachments.resume(owner, stream, Number(offset ?? 0))
          : undefined;
      if (!resumed && !attachments.admit(ticket.session.userId)) {
        socket.close(1013, "Too many active terminal connections");
        return;
      }
      const attachment =
        resumed?.attachment ??
        attachments.start(owner, terminals.attach(ticket.session.userId), stream !== undefined);
      audit(req, "attach", ticket.session, user, resumed ? { resumed: true } : undefined);
      alertAdmins(user, ticket.session);
      let inputPaused = false;
      // False once this page's connection closes for a reason a reconnect would not fix.
      let keep = true;
      const close = (code: number, reason: string) => {
        keep = false;
        socket.close(code, reason);
      };
      const send = (data: Record<string, unknown>) => {
        if (!check() || socket.readyState !== WebSocket.OPEN) return;
        if (socket.bufferedAmount > maxBuffered) {
          // What this page missed waits in the attachment's history, so a reconnect catches up.
          socket.close(1013, "Terminal connection is too slow");
          return;
        }
        socket.send(JSON.stringify(data));
      };
      let exitTerminate: ReturnType<typeof setTimeout> | undefined;
      const sink: TerminalSink = {
        output: (data) => send({ type: "output", data }),
        error: (message) => send({ type: "error", message }),
        exit: () => {
          send({ type: "exit" });
          close(1000, "Terminal ended");
          exitTerminate = setTimeout(() => {
            exitTerminate = undefined;
            if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
          }, 1_000);
          exitTerminate.unref?.();
        },
        fail: (code, reason) => close(code, reason),
        replaced: () => close(4000, "Terminal opened elsewhere"),
      };
      if (attachment.resumable)
        // Where this page's output starts. A fresh attachment's page clears what it showed before.
        send({
          type: "attached",
          stream: attachment.id,
          offset: resumed ? Number(offset ?? 0) : attachment.history.end,
          resumed: Boolean(resumed),
        });
      if (resumed?.missed) send({ type: "output", data: resumed.missed });
      attachment.attach(sink);
      socket.on("message", (data, binary) => {
        if (frameSize(data) > socketFrameLimit) {
          close(1009, "Message too large");
          return;
        }
        if (!check()) return;
        try {
          if (binary) throw new Error();
          const message = z
            .discriminatedUnion("type", [
              z
                .object({
                  type: z.literal("input"),
                  data: z
                    .string()
                    .max(16384)
                    .refine((value) => Buffer.byteLength(value) <= 16384),
                })
                .strict(),
              z
                .object({
                  type: z.literal("resize"),
                  columns: z.number().int().min(2).max(500),
                  rows: z.number().int().min(2).max(300),
                })
                .strict(),
            ])
            .parse(JSON.parse(rawDataText(data)));
          if (attachment.child.stdin.writableLength > 128 * 1024) {
            close(1013, "Terminal input is too fast");
            return;
          }
          if (!attachment.write(sink, JSON.stringify(message) + "\n") && !inputPaused) {
            inputPaused = true;
            socket.pause();
            attachment.child.stdin.once("drain", () => {
              inputPaused = false;
              if (socket.readyState === WebSocket.OPEN) socket.resume();
            });
          }
        } catch {
          close(1008, "Invalid terminal input");
        }
      });
      socket.on("close", () => {
        if (exitTerminate) {
          clearTimeout(exitTerminate);
          exitTerminate = undefined;
        }
        // A page that dropped may come back for what it missed; anything else detaches now.
        attachment.detach(
          sink,
          keep && !closing && valid(ticket.session) ? attachments.wait : undefined,
        );
        audit(req, "detach", ticket.session, user);
      });
      socket.on("error", () => {
        keep = false;
        attachment.detach(sink);
      });
    },
  );
  // Removed members and non-administrators keep no shell across restarts. Without a known
  // administrator (fresh database or mistyped list), pruning could end the owner's shell.
  if (admins().length && (await terminals.isAvailable())) {
    const keep = new Set(
      store.accounts
        .users()
        .filter(terminalAdmin)
        .map((user) => terminals.sessionId(user.id)),
    );
    if (!keep.size)
      app.log.warn("Skipped terminal pruning: no terminal administrator has signed in yet");
    else
      for (const sessionId of await terminals.sessions()) {
        if (keep.has(sessionId)) continue;
        try {
          await terminals.endSession(sessionId);
          app.log.info(
            { audit: "terminal", action: "prune", session: sessionId },
            "Ended a shell that no longer belongs to a terminal administrator",
          );
        } catch (error) {
          app.log.warn(
            { error: safeError(error), session: sessionId },
            "Could not end a non-administrator shell",
          );
        }
      }
  }
  const beginClose = () => {
    closing = true;
    for (const timer of timers) clearInterval(timer);
    timers.clear();
    tickets.clear();
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN) socket.close(1001, "Application restarting");
    }
    attachments.close();
  };
  app.addHook("onClose", async () => {
    beginClose();
    viewers.clear();
    terminals.close();
  });
  return { beginClose };
}
