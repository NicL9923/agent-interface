import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Deferred, Effect, Exit, Option } from "effect";
import WebSocket, { type RawData } from "ws";
import { z } from "zod";
import macVersion from "../../mac/version.json" with { type: "json" };
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { allowedIdentity, type Config } from "./config.js";
import { makeManagedScope, withTimeout, type ManagedScope } from "./effect-support.js";
import { httpError } from "./http-error.js";
import type { Store } from "./store.js";
import type { MacDevice } from "./store-macs.js";
import type { LinkedMacs } from "../shared/mac.js";
import { MAX_MACS } from "./store-macs.js";
import { rawDataText } from "./raw-data-text.js";

/**
 * WildBots for Mac: linked Macs that personal assistants can ask to act, unattended when the
 * Mac allows it. The Mac decides what each assistant may do; this server routes requests from
 * the WildBots MCP tools to the right Mac, refuses early what the Mac's last reported grants would
 * refuse, and never allows more than they do. See docs/MacLink.md for the protocol.
 */
export const PROTOCOL = 1;
export const MAX_IN_FLIGHT = 4;
export const HEARTBEAT_MS = 20_000;
export const STALE_MS = 60_000;
/** How long past an action's own timeout the server waits for the Mac to report, including a reconnect. */
export const GRACE_MS = 15_000;
const CONFIRMATION_WINDOW = 2 * 3600_000;
/** The largest link frame: a 1 MiB file read or a screenshot, base64 encoded, with room to spare. */
export const MAX_FRAME = 8 * 1024 * 1024;
const SEEN_EVERY = 60_000;
const QUICK_ACTION_MS = 60_000;
/** The most assistants a Mac can hold grants for, so the most it is offered. */
export const STATE_LIMITS = {
  maxFolders: 64,
  maxFolderNameLength: 200,
  maxFolderPathLength: 4096,
  maxGrants: 200,
  maxAssistantIdLength: 200,
} as const;
const MAX_OFFERED_ASSISTANTS = STATE_LIMITS.maxGrants;

export const LINK_CLOSE_CODES = {
  unsupportedProtocol: 4400,
  unauthorized: 4401,
  notMember: 4403,
  unavailable: 4404,
  replaced: 4409,
} as const;

const versionNumbers = (version: string) =>
  /^\d+(\.\d+){0,3}$/.test(version) ? version.split(".").map(Number) : undefined;
/** Whether `latest` is a later release than `installed`. Unreadable versions are never called old. */
export function isNewerVersion(latest: string, installed: string | undefined) {
  const to = versionNumbers(latest);
  const from = installed === undefined ? undefined : versionNumbers(installed);
  if (!to || !from) return false;
  for (let index = 0; index < Math.max(to.length, from.length); index++) {
    const difference = (to[index] ?? 0) - (from[index] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

export const abilities = ["files_read", "files_write", "run", "screenshot"] as const;
export type Ability = (typeof abilities)[number];
export const actionAbility = {
  run: "run",
  read_file: "files_read",
  write_file: "files_write",
  list_dir: "files_read",
  screenshot: "screenshot",
} as const;
type Action = keyof typeof actionAbility;
/** Actions that can change the Mac. A run that may not act gets none of them. */
const changesMac = {
  run: true,
  read_file: false,
  write_file: true,
  list_dir: false,
  screenshot: false,
} satisfies Record<Action, boolean>;

const text = (max: number) => z.string().min(1).max(max);
export const stateSchema = z
  .object({
    paused: z.boolean(),
    screenLocked: z.boolean(),
    screenPermission: z.enum(["granted", "denied", "unknown"]),
    folders: z
      .array(
        z
          .object({
            name: text(STATE_LIMITS.maxFolderNameLength),
            path: text(STATE_LIMITS.maxFolderPathLength),
          })
          .strict(),
      )
      .max(STATE_LIMITS.maxFolders),
    grants: z
      .array(
        z
          .object({
            assistantId: text(STATE_LIMITS.maxAssistantIdLength),
            abilities: z.array(z.enum(abilities)).max(abilities.length),
            unattended: z.boolean(),
          })
          .strict(),
      )
      .max(STATE_LIMITS.maxGrants),
  })
  .strict();
export type MacState = z.infer<typeof stateSchema>;
// A long message, such as one quoting a long path, is shortened rather than refused.
const MAX_MESSAGE = 4000;
const errorSchema = z
  .object({
    code: z.string().regex(/^[a-z_]{1,64}$/),
    message: z
      .string()
      .transform((message) =>
        message.length > MAX_MESSAGE ? message.slice(0, MAX_MESSAGE - 1) + "…" : message,
      ),
  })
  .loose();
const resultSchema = z.union([
  z
    .object({
      type: z.literal("result"),
      id: z.string().min(1).max(100),
      ok: z.literal(true),
      value: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal("result"),
      id: z.string().min(1).max(100),
      ok: z.literal(false),
      error: errorSchema,
    })
    .strict(),
]);
const incoming = z.union([
  z
    .object({
      type: z.literal("hello"),
      protocol: z.number().int(),
      appVersion: z.string().max(64).optional(),
      state: stateSchema,
    })
    .strict(),
  z.object({ type: z.literal("state"), state: stateSchema }).strict(),
  resultSchema,
]);

export type LinkError = { code: string; message: string; [detail: string]: unknown };
export type LinkOutcome = { ok: true; value: unknown } | { ok: false; error: LinkError };
const failure = (
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): LinkOutcome => ({ ok: false, error: { code, message, ...details } });

interface Link {
  device: MacDevice;
  socket: WebSocket;
  generation: number;
  state?: MacState;
  heard: number;
  seenAt: number;
  /** The assistant list this Mac was last sent, to send it again only when it changes. */
  offered?: string;
}
interface Pending {
  deviceId: string;
  deferred: Deferred.Deferred<LinkOutcome>;
}

const enrollment = z
  .object({
    name: text(64),
    model: z.string().max(64).optional(),
    osVersion: z.string().max(64).optional(),
    appVersion: z.string().max(64).optional(),
  })
  .strict();
interface Invocation {
  invocationId: string;
  assistantId: string;
  assistantName?: string;
  scheduled: boolean;
  /** Whether the session may change things. Required, so no caller can leave it out. */
  mayAct: boolean;
  device?: string;
  action: "list" | Action;
  args: Record<string, unknown>;
  signal?: AbortSignal;
}

/** How long the Mac may take, from the action's own arguments; the Mac validates them again. */
export function actionTimeout(action: Action, args: Record<string, unknown>) {
  if (action !== "run") return QUICK_ACTION_MS;
  const seconds = args.timeoutSeconds ?? 120;
  return typeof seconds === "number" && Number.isInteger(seconds) && seconds >= 1 && seconds <= 600
    ? seconds * 1000
    : undefined;
}

/** The live links and the invocations waiting on them. One instance per app. */
export class MacBroker {
  private readonly links = new Map<string, Link>();
  private readonly pending = new Map<string, Pending>();
  /** Cancellations that could not be sent while the Mac was offline, keyed by device then invocation ID. */
  private readonly undelivered = new Map<string, Map<string, number>>();
  /** Access notices already sent, one per Mac, assistant and ability until that is allowed. */
  private readonly requested = new Set<string>();
  private generation = 0;
  private closed = false;
  private readonly scope: ManagedScope = makeManagedScope();
  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly log: FastifyBaseLogger,
    private readonly now: () => number = Date.now,
  ) {
    this.scope.forkPeriodic(
      HEARTBEAT_MS,
      Effect.sync(() => this.heartbeat()),
      { immediate: false, mode: "fixed", unref: true },
    );
  }

  online(deviceId: string) {
    return this.links.get(deviceId)?.state !== undefined;
  }
  state(deviceId: string) {
    return this.links.get(deviceId)?.state;
  }

  /** Attaches an authenticated Mac. A newer socket replaces the older one, whose late events are ignored. */
  attach(device: MacDevice, socket: WebSocket) {
    if (this.closed) {
      if (socket.readyState === WebSocket.OPEN) socket.close(1001, "Server is shutting down");
      return;
    }
    const previous = this.links.get(device.id);
    const link: Link = {
      device,
      socket,
      generation: ++this.generation,
      heard: this.now(),
      seenAt: 0,
    };
    this.links.set(device.id, link);
    if (previous)
      previous.socket.close(LINK_CLOSE_CODES.replaced, "Replaced by a newer connection");
    const current = () => this.links.get(device.id) === link;
    // The app pings on its own schedule too; either direction proves the link is alive.
    socket.on("pong", () => {
      if (current()) link.heard = this.now();
    });
    socket.on("ping", () => {
      if (current()) link.heard = this.now();
    });
    socket.on("message", (data: RawData, binary: boolean) => {
      if (!current()) return;
      link.heard = this.now();
      this.receive(link, data, binary);
    });
    socket.on("close", () => {
      if (!current()) return;
      this.links.delete(device.id);
      this.store.macs.seen(device.id, this.now());
      // Pending invocations keep waiting: the Mac resends results it finished after it reconnects.
    });
    socket.on("error", () => socket.terminate());
  }

  private send(link: Link, message: Record<string, unknown>): "sent" | "closed" | "too_large" {
    if (link.socket.readyState !== WebSocket.OPEN) return "closed";
    const payload = JSON.stringify(message);
    if (Buffer.byteLength(payload) > MAX_FRAME) return "too_large";
    link.socket.send(payload);
    return "sent";
  }

  private receive(link: Link, data: RawData, binary: boolean) {
    let message: z.infer<typeof incoming>;
    let raw: unknown;
    try {
      if (binary) throw new Error("binary");
      raw = JSON.parse(rawDataText(data));
      message = incoming.parse(raw);
    } catch {
      // A result this server cannot read is acknowledged and fails its call. Closing instead would
      // make the Mac resend it after every reconnect, and the link would never stay up.
      const id =
        link.state &&
        typeof raw === "object" &&
        raw !== null &&
        (raw as { type?: unknown }).type === "result"
          ? (raw as { id?: unknown }).id
          : undefined;
      if (typeof id === "string" && id.length >= 1 && id.length <= 100) {
        this.dropUndeliveredCancel(link.device.id, id);
        this.send(link, { type: "ack", id });
        if (this.pending.get(id)?.deviceId === link.device.id)
          this.settle(
            id,
            failure(
              "failed",
              "The Mac sent a result this server could not read. Whether the action finished is unknown.",
            ),
          );
        return;
      }
      link.socket.close(1007, "Invalid message");
      return;
    }
    if (message.type === "hello") {
      if (message.protocol !== PROTOCOL) {
        link.socket.close(LINK_CLOSE_CODES.unsupportedProtocol, "Unsupported protocol version");
        return;
      }
      this.learn(link, message.state);
      if (message.appVersion) this.store.macs.reported(link.device.id, message.appVersion);
      const assistants = this.assistantsFor(link.device.userId);
      const welcome = {
        type: "welcome",
        protocol: PROTOCOL,
        latestVersion: macVersion.MARKETING_VERSION,
        assistants,
      };
      if (this.send(link, welcome) === "sent") {
        link.offered = JSON.stringify(assistants);
        this.flushUndeliveredCancels(link);
      }
      this.touch(link, true);
      return;
    }
    if (!link.state) {
      link.socket.close(1008, "Send hello first");
      return;
    }
    if (message.type === "state") {
      this.learn(link, message.state);
      this.touch(link);
      return;
    }
    // Acknowledge every result, even one nobody waits for any more, so the Mac stops resending it.
    this.dropUndeliveredCancel(link.device.id, message.id);
    this.send(link, { type: "ack", id: message.id });
    const pending = this.pending.get(message.id);
    if (!pending || pending.deviceId !== link.device.id) return;
    this.settle(
      message.id,
      message.ok ? { ok: true, value: message.value } : { ok: false, error: message.error },
    );
  }

  private learn(link: Link, state: MacState) {
    link.state = state;
    // Once allowed, a later removal makes the same question worth asking again.
    for (const grant of state.grants)
      for (const ability of grant.abilities)
        this.requested.delete(requestKey(link.device.id, grant.assistantId, ability));
  }

  /** The owner's personal assistants, which their Mac offers when they add one. */
  private assistantsFor(userId: string) {
    const bots = this.store.managedBots.listRosterBots();
    const presentations = this.store.presentations.rosterPresentations(bots.map((bot) => bot.id));
    return bots
      .filter((bot) => {
        const presentation = presentations.get(bot.id);
        return presentation?.shared === false && presentation.ownerId === userId;
      })
      .slice(0, MAX_OFFERED_ASSISTANTS)
      .map((bot) => ({ id: bot.id, name: bot.name }));
  }

  private offerAssistants(link: Link) {
    const assistants = this.assistantsFor(link.device.userId);
    const offered = JSON.stringify(assistants);
    if (offered === link.offered) return;
    if (this.send(link, { type: "assistants", assistants }) === "sent") link.offered = offered;
  }

  /**
   * Tells the Mac an assistant was refused for want of a grant, so its Activity list can offer
   * to allow it. It carries no arguments, grants nothing and is sent once.
   */
  private requestAccess(link: Link, request: Invocation, action: Action) {
    const key = requestKey(link.device.id, request.assistantId, actionAbility[action]);
    if (this.requested.has(key)) return;
    this.offerAssistants(link);
    const notice = {
      type: "access_requested",
      assistantId: request.assistantId,
      assistantName: this.assistantName(request),
      action,
      scheduled: request.scheduled,
    };
    if (this.send(link, notice) === "sent") this.requested.add(key);
  }

  private assistantName(request: Invocation) {
    return (
      request.assistantName?.trim() ||
      this.store.managedBots.getManagedBot(request.assistantId)?.name?.trim() ||
      request.assistantId
    );
  }

  private touch(link: Link, force = false) {
    const now = this.now();
    if (force || now - link.seenAt >= SEEN_EVERY) {
      link.seenAt = now;
      this.store.macs.seen(link.device.id, now);
    }
  }

  private settle(id: string, outcome: LinkOutcome) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    Deferred.doneUnsafe(pending.deferred, Exit.succeed(outcome));
  }

  private recordUndeliveredCancel(deviceId: string, invocationId: string, expiresAt: number) {
    let entries = this.undelivered.get(deviceId);
    if (!entries) {
      entries = new Map();
      this.undelivered.set(deviceId, entries);
    }
    const now = this.now();
    for (const [id, expiry] of entries) {
      if (expiry <= now) entries.delete(id);
    }
    entries.delete(invocationId);
    while (entries.size >= 128) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    entries.set(invocationId, expiresAt);
  }

  private dropUndeliveredCancel(deviceId: string, invocationId: string) {
    const entries = this.undelivered.get(deviceId);
    if (!entries) return;
    entries.delete(invocationId);
    if (entries.size === 0) this.undelivered.delete(deviceId);
  }

  private flushUndeliveredCancels(link: Link) {
    const entries = this.undelivered.get(link.device.id);
    if (!entries) return;
    const now = this.now();
    // Reissue each unexpired cancel once per new connection until a matching result arrives,
    // the device is removed, or the record expires: a successful socket enqueue does not prove delivery.
    for (const [id, expiresAt] of [...entries]) {
      if (expiresAt <= now) {
        entries.delete(id);
        continue;
      }
      this.send(link, { type: "cancel", id });
    }
    if (entries.size === 0) this.undelivered.delete(link.device.id);
  }

  private pruneUndeliveredCancels() {
    const now = this.now();
    for (const [deviceId, entries] of this.undelivered) {
      for (const [id, expiresAt] of entries) {
        if (expiresAt <= now) entries.delete(id);
      }
      if (entries.size === 0) this.undelivered.delete(deviceId);
    }
  }

  /** Drops links that went quiet, links whose person left the household, and pings the rest. */
  heartbeat() {
    this.pruneUndeliveredCancels();
    for (const link of [...this.links.values()]) {
      const user = this.store.accounts.getUser(link.device.userId);
      if (
        !user ||
        !allowedIdentity(this.config, user) ||
        !this.store.macs.linked(link.device.userId).some((mac) => mac.id === link.device.id)
      ) {
        this.undelivered.delete(link.device.id);
        this.disconnect(
          link,
          LINK_CLOSE_CODES.notMember,
          "This Mac is no longer linked to a household member",
        );
        continue;
      }
      if (this.now() - link.heard > STALE_MS) {
        link.socket.terminate();
        continue;
      }
      if (link.socket.readyState === WebSocket.OPEN) link.socket.ping();
      // Checked here rather than at each place an assistant is created, renamed, shared or deleted.
      if (link.state) this.offerAssistants(link);
    }
  }

  private disconnect(link: Link, code: number, reason: string) {
    if (this.links.get(link.device.id) === link) {
      this.links.delete(link.device.id);
      this.store.macs.seen(link.device.id, this.now());
    }
    link.socket.close(code, reason);
  }

  /** Tells a revoked Mac to delete its credential, disconnects it and closes what waited on it. */
  revoked(deviceId: string) {
    this.undelivered.delete(deviceId);
    const link = this.links.get(deviceId);
    if (link) {
      this.send(link, { type: "revoked" });
      this.disconnect(link, LINK_CLOSE_CODES.unauthorized, "This Mac was unlinked");
    }
    for (const [id, pending] of this.pending)
      if (pending.deviceId === deviceId)
        this.settle(
          id,
          failure(
            "uncertain",
            "The Mac was unlinked while this action was running. It may or may not have finished; the Mac stopped what was still running.",
          ),
        );
  }

  private inFlight(deviceId: string) {
    let count = 0;
    for (const pending of this.pending.values()) if (pending.deviceId === deviceId) count++;
    return count;
  }

  /** Answers one request from the WildBots MCP relay. Never throws for a refusal; refusals are outcomes. */
  async invoke(request: Invocation): Promise<LinkOutcome> {
    const presentation = this.store.presentations.presentation(request.assistantId);
    const owner =
      presentation.shared === false && presentation.ownerId
        ? this.store.accounts.getUser(presentation.ownerId)
        : undefined;
    if (!owner || !allowedIdentity(this.config, owner))
      return failure(
        "assistant_not_personal",
        "Only a household member's own personal assistant can use their Mac. " +
          "This assistant is shared or has no recorded owner. Tell the user; they can make it personal in its settings.",
      );
    const macs = this.store.macs.linked(owner.id);
    if (request.action === "list")
      return {
        ok: true,
        value: { macs: macs.map((mac) => this.describe(mac, request.assistantId)) },
      };
    // Before the Mac is considered: its "Also when unattended" switch covers every routine of the
    // assistant, and this one may be reading a stranger's mail.
    if (changesMac[request.action] && !request.mayAct)
      return failure(
        "changes_not_allowed",
        "Nobody is present in this unattended run, and it is not allowed to make changes, so nothing ran on the Mac. Reading files still works. The assistant's owner can turn on Let this routine sign in and make changes in the routine's settings.",
      );
    if (!macs.length)
      return failure("no_mac", "No Mac is linked. The user can link one with WildBots for Mac.");
    const choices = (candidates: MacDevice[]) =>
      candidates.map((candidate) => ({
        id: candidate.id,
        name: candidate.name,
        online: this.online(candidate.id),
      }));
    let mac: MacDevice | undefined;
    if (request.device) {
      const exact = macs.find((candidate) => candidate.id === request.device);
      if (exact) {
        mac = exact;
      } else {
        const wanted = request.device.toLowerCase();
        const matches = macs.filter((candidate) => candidate.name.toLowerCase() === wanted);
        if (matches.length > 1)
          return failure(
            "choose_mac",
            `More than one linked Mac is called "${request.device}". Pass device with one of these IDs.`,
            { macs: choices(matches) },
          );
        mac = matches[0];
        if (!mac)
          return failure(
            "choose_mac",
            `No linked Mac is called "${request.device}". Choose one of these.`,
            { macs: choices(macs) },
          );
      }
    } else if (macs.length === 1) mac = macs[0];
    if (!mac)
      return failure(
        "choose_mac",
        "More than one Mac is linked. Pass device with one of these IDs or unique names.",
        { macs: choices(macs) },
      );
    const link = this.links.get(mac.id);
    if (!link?.state)
      return failure(
        "mac_offline",
        `${mac.name} is offline: asleep, shut down, logged out or without a network. Try again later or tell the user.`,
        { lastSeenAt: mac.lastSeenAt ? new Date(mac.lastSeenAt).toISOString() : null },
      );
    const action = request.action;
    const ability = actionAbility[action];
    const grant = link.state.grants.find(
      (candidate) => candidate.assistantId === request.assistantId,
    );
    if (link.state.paused)
      return failure(
        "paused",
        `The user paused assistants on ${mac.name}. Try again later or ask them to resume.`,
      );
    if (!grant?.abilities.includes(ability)) {
      this.requestAccess(link, request, action);
      return failure(
        "not_allowed",
        `${mac.name} does not allow this assistant to ${describeAbility(ability)}. The user can allow it in WildBots for Mac under Assistants.`,
      );
    }
    if (request.scheduled && !grant.unattended)
      return failure(
        "unattended_not_allowed",
        `${mac.name} allows this only while someone is in a WildBots chat with this assistant, not in scheduled or messaging runs. The user can turn on Also when unattended in WildBots for Mac.`,
      );
    const timeout = actionTimeout(action, request.args);
    if (timeout === undefined)
      return failure("invalid_arguments", "timeoutSeconds must be a whole number from 1 to 600.");
    if (this.inFlight(mac.id) >= MAX_IN_FLIGHT)
      return failure(
        "mac_busy",
        `${mac.name} is already running ${MAX_IN_FLIGHT} actions. Wait for one to finish.`,
      );
    if (this.pending.has(request.invocationId))
      return failure("invalid_arguments", "This invocation ID is already in use.");
    if (request.signal?.aborted)
      return failure("cancelled", "The Mac action was cancelled before dispatch.");
    const assistantName = this.assistantName(request);
    const deferred = Deferred.makeUnsafe<LinkOutcome>();
    this.pending.set(request.invocationId, { deviceId: mac.id, deferred });
    const sent = this.send(link, {
      type: "invoke",
      id: request.invocationId,
      assistantId: request.assistantId,
      assistantName,
      scheduled: request.scheduled,
      action,
      args: request.args,
      timeoutMs: timeout,
    });
    if (sent === "too_large")
      this.settle(
        request.invocationId,
        failure("too_large", "The request exceeds the maximum link message size. Nothing ran."),
      );
    else if (sent === "closed")
      this.settle(
        request.invocationId,
        failure(
          "mac_offline",
          `${mac.name} disconnected before the action was sent. Nothing ran.`,
          { lastSeenAt: new Date(this.now()).toISOString() },
        ),
      );
    const onAbort = () => {
      if (this.pending.get(request.invocationId)?.deferred !== deferred) return;
      this.recordUndeliveredCancel(mac.id, request.invocationId, this.now() + timeout + GRACE_MS);
      const currentLink = this.links.get(mac.id);
      if (currentLink?.state) {
        this.send(currentLink, { type: "cancel", id: request.invocationId });
      }
      this.settle(
        request.invocationId,
        failure("cancelled", `The action on ${mac.name} was cancelled.`),
      );
    };
    if (sent === "sent" && request.signal) {
      if (request.signal.aborted) onAbort();
      else request.signal.addEventListener("abort", onAbort, { once: true });
    }
    const waitEffect = withTimeout(Deferred.await(deferred), timeout + GRACE_MS, {
      unref: true,
    }).pipe(
      Effect.map((outcome) =>
        Option.getOrElse(outcome, () =>
          failure(
            "uncertain",
            `${mac.name} did not report back in time. The action may or may not have run; check before repeating anything that changes files.`,
          ),
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (request.signal) request.signal.removeEventListener("abort", onAbort);
          if (this.pending.get(request.invocationId)?.deferred === deferred) {
            this.pending.delete(request.invocationId);
          }
        }),
      ),
    );
    const result = await Effect.runPromise(waitEffect);
    this.log.info(
      {
        deviceId: mac.id,
        assistantId: request.assistantId,
        action,
        scheduled: request.scheduled,
        outcome: result.ok ? "ok" : result.error.code,
      },
      "Mac action",
    );
    return result;
  }

  /** What one Mac offers this assistant, for the list action. */
  describe(mac: MacDevice, assistantId: string) {
    const state = this.links.get(mac.id)?.state;
    const grant = state?.grants.find((candidate) => candidate.assistantId === assistantId);
    return {
      id: mac.id,
      name: mac.name,
      online: Boolean(state),
      lastSeenAt: mac.lastSeenAt ? new Date(mac.lastSeenAt).toISOString() : null,
      // Folder paths only for an assistant the Mac lets do something there.
      ...(state
        ? {
            paused: state.paused,
            screenLocked: state.screenLocked,
            folders: grant?.abilities.length ? state.folders : [],
            allowed: grant?.abilities ?? [],
            unattended: grant?.unattended ?? false,
          }
        : {}),
    };
  }

  close() {
    this.closed = true;
    this.undelivered.clear();
    void this.scope.close();
    const links = [...this.links.values()];
    this.links.clear();
    for (const link of links) {
      if (link.socket.readyState === WebSocket.OPEN)
        link.socket.close(1001, "Server is shutting down");
    }
    for (const id of [...this.pending.keys()])
      this.settle(
        id,
        failure(
          "uncertain",
          "The app server restarted while this action was running. It may or may not have finished.",
        ),
      );
  }
}

const requestKey = (deviceId: string, assistantId: string, ability: Ability) =>
  JSON.stringify([deviceId, assistantId, ability]);

const describeAbility = (ability: Ability) =>
  ({
    files_read: "read its files",
    files_write: "write files",
    run: "run commands",
    screenshot: "take screenshots",
  })[ability];

/** The routes for linking Macs, the Macs' own socket, and the MCP relay broker. */
export function installMacLink(app: FastifyInstance, config: Config, store: Store) {
  const broker = new MacBroker(store, config, app.log);
  const available = () => config.macLinkKey !== undefined;
  const unavailable =
    "This household's server has not turned on Mac links. The installer adds MAC_LINK_KEY to enable them.";

  app.post("/api/mac/devices", async (req, reply) => {
    const user = signedIn(req);
    if (!req.nativeSessionHash)
      throw httpError(403, "Link a Mac from WildBots for Mac.", { code: "native_required" });
    if (!available()) throw httpError(409, unavailable, { code: "link_unavailable" });
    const confirmed = store.accounts.nativeSessionConfirmedAt(req.nativeSessionHash);
    if (!confirmed || Date.now() - confirmed > CONFIRMATION_WINDOW)
      throw httpError(403, "Sign in again to link this Mac.", { code: "confirmation_required" });
    const body = enrollment.parse(req.body);
    const enrolled = store.macs.enroll(user.id, {
      name: body.name,
      ...(body.model !== undefined ? { model: body.model } : {}),
      ...(body.osVersion !== undefined ? { osVersion: body.osVersion } : {}),
      ...(body.appVersion !== undefined ? { appVersion: body.appVersion } : {}),
    });
    if (!enrolled)
      throw httpError(409, `You already have ${MAX_MACS} linked Macs. Unlink one first.`, {
        code: "mac_limit",
      });
    app.log.info({ deviceId: enrolled.device.id, userId: user.id }, "Mac linked");
    return reply.code(201).send({
      deviceId: enrolled.device.id,
      credential: enrolled.credential,
      name: enrolled.device.name,
    });
  });

  apiRoute(app, "GET /mac/devices", {}, async (req): Promise<LinkedMacs> => {
    const user = signedIn(req);
    if (!available()) return { available: false, reason: unavailable, devices: [] };
    return {
      available: true,
      devices: store.macs.linked(user.id).map((mac) => {
        const state = broker.state(mac.id);
        const grantedBots = state
          ? [
              ...new Set(
                state.grants
                  .map(
                    (grant) =>
                      store.managedBots.getManagedBot(grant.assistantId)?.name || grant.assistantId,
                  )
                  .filter(Boolean),
              ),
            ]
          : [];
        return {
          id: mac.id,
          name: mac.name,
          ...(isNewerVersion(macVersion.MARKETING_VERSION, mac.appVersion)
            ? { availableVersion: macVersion.MARKETING_VERSION }
            : {}),
          model: mac.model ?? null,
          osVersion: mac.osVersion ?? null,
          appVersion: mac.appVersion ?? null,
          createdAt: new Date(mac.createdAt).toISOString(),
          lastSeenAt: mac.lastSeenAt ? new Date(mac.lastSeenAt).toISOString() : null,
          online: Boolean(state),
          state: state ? { paused: state.paused, screenLocked: state.screenLocked } : null,
          ...(state
            ? {
                permissions: {
                  folderCount: state.folders.length,
                  grantedBots,
                  screenPermission: state.screenPermission,
                },
              }
            : {}),
        };
      }),
    };
  });

  apiRoute(app, "DELETE /mac/devices/:id", {}, async (req) => {
    const user = signedIn(req);
    if (!store.macs.revoke(req.params.id, user.id))
      throw httpError(404, "Mac not found", { code: "mac_not_found" });
    broker.revoked(req.params.id);
    app.log.info({ deviceId: req.params.id, userId: user.id }, "Mac unlinked");
    return { ok: true };
  });

  const deviceCredential = /^Device (mac_[A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
  // A request without a well-formed device credential, or from a browser, never upgrades. A well-formed
  // one is checked after the upgrade, so each refusal is a close code the app can act on.
  const linkRequest = async (req: FastifyRequest, reply: FastifyReply) => {
    if (
      !deviceCredential.test(req.headers.authorization ?? "") ||
      req.headers.origin !== undefined ||
      req.headers.cookie !== undefined
    )
      return reply
        .code(401)
        .send({ error: "Mac link authentication required", code: "link_auth_required" });
  };
  app.get("/api/mac/link", { websocket: true, preValidation: linkRequest }, (socket, req) => {
    if (!available()) {
      socket.close(LINK_CLOSE_CODES.unavailable, "Mac links are not turned on");
      return;
    }
    const match = deviceCredential.exec(req.headers.authorization ?? "");
    const device = match?.[1] && match[2] ? store.macs.authenticate(match[1], match[2]) : undefined;
    if (!device) {
      socket.close(LINK_CLOSE_CODES.unauthorized, "This Mac is not linked");
      return;
    }
    const user = store.accounts.getUser(device.userId);
    if (!user || !allowedIdentity(config, user)) {
      socket.close(LINK_CLOSE_CODES.notMember, "This Mac's owner is not a household member");
      return;
    }
    broker.attach(device, socket);
  });

  // The Mac's own Unlink: its device credential revokes itself, so it leaves the owner's list at once.
  app.delete("/api/mac/link", async (req, reply) => {
    const match = deviceCredential.exec(req.headers.authorization ?? "");
    const device =
      match?.[1] && match[2] && req.headers.origin === undefined && req.headers.cookie === undefined
        ? store.macs.authenticate(match[1], match[2])
        : undefined;
    if (!device)
      return reply
        .code(401)
        .send({ error: "Mac link authentication required", code: "link_auth_required" });
    store.macs.revoke(device.id, device.userId);
    broker.revoked(device.id);
    app.log.info({ deviceId: device.id, userId: device.userId }, "Mac unlinked itself");
    return { ok: true };
  });

  app.addHook("onClose", async () => broker.close());
  return broker;
}
