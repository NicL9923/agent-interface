import { joinable } from "./turn-privacy.js";
import type { FastifyInstance } from "fastify";
import { Readable } from "node:stream";
import { z } from "zod";
import { SAFE_INLINE_MIME_TYPES } from "../shared/artifacts.js";
import {
  assistantNotFoundMessage,
  interruptionPendingMessage,
  RuntimeRefusal,
  submissionConflictMessage,
} from "../shared/errors.js";
import {
  filesBefore,
  HISTORY_PAGE_TURNS,
  historyWindow,
  MAX_HISTORY_TURNS,
  windowFiles,
} from "../shared/history.js";
import { QUESTION_LIMITS } from "../shared/limits.js";
import { messageOrigin } from "../shared/message-origin.js";
import { isRetryRequestId, retryRequestId } from "../shared/retry-id.js";
import {
  ACTIVE_ACTIVITY_STATES,
  type ConversationListener,
  type InflightDelta,
  type RequireCapability,
  type Runtime,
  type Submission,
  type SubmissionReceipt,
  type Message,
  type ToolCall,
  type TurnEvent,
} from "../shared/types.js";
import { MAX_MESSAGE_TEXT } from "../shared/api.js";
import {
  formatBytes,
  MAX_ATTACHMENTS,
  MAX_DOWNLOAD_BYTES,
  MAX_UPLOAD_BYTES,
  normalizeMime,
  UPLOAD_KINDS,
  UPLOAD_MIME_TYPES,
} from "../shared/uploads.js";
import { accountMarker } from "./apns.js";
import { apiRoute, type ApiRequest } from "./api-route.js";
import { signedIn, stillSignedIn } from "./auth.js";
import { redactAgents, visibleTo, type Roster } from "./bot-access.js";
import type { Config } from "./config.js";
import { compareVersions } from "../shared/inflight.js";
import { eventStreamConnection, type EventStream } from "./event-stream.js";
import { httpError } from "./http-error.js";
import { isToolSnapshot } from "./live-tools.js";
import { routePattern } from "./route-path.js";
import { fileRef, id } from "./schemas.js";
import type { Store } from "./store.js";
import { withAdmission } from "./store-submissions.js";
import { nameRequesters } from "./vault.js";
import { earlierFileIndex } from "./context-files.js";
import { shownMessages } from "./conversation-view.js";
import { compactToolCalls, compactToolMessage } from "./tool-preview.js";

/**
 * The least time between two live updates on a legacy `?inflight=1` or `?inflight=2` stream.
 * `?inflight=1` sends the whole reply each time, so 250 ms keeps per-stream bandwidth bounded.
 */
export const LIVE_TICK_MS = 250;
/**
 * Time between ordinary growth updates on web and iOS. Structural reads and the first visible
 * reply text can go sooner.
 */
export const TURN_TICK_MS = 50;
/**
 * How long a `?inflight=3` stream holds its change notice for a change its turn event will carry, such as a tool
 * finishing, before sending it anyway.
 */
export const TURN_HOLD_MS = 1500;

/**
 * A client's multi-select answers normalized for the runtime.
 */
export function multiSelectAnswers(
  questions: { id: string; options?: string[]; multiple?: boolean }[],
  answers: Record<string, string>,
  format?: "json",
): Record<string, string> {
  const result = { ...answers };
  for (const question of questions) {
    const answer = answers[question.id],
      options = question.options ?? [];
    if (!question.multiple || answer === undefined) continue;
    if (format === "json") {
      let picks: unknown;
      try {
        picks = JSON.parse(answer);
      } catch {
        picks = undefined;
      }
      if (
        !Array.isArray(picks) ||
        !picks.length ||
        picks.some((pick) => typeof pick !== "string" || !pick.trim())
      )
        throw httpError(400, `Send the answer to "${question.id}" as a JSON array of strings.`);
      continue;
    }
    if (!answer || options.some((option) => option.includes(", "))) continue;
    const pieces = answer.split(", ");
    if (pieces.every((piece) => options.includes(piece)))
      result[question.id] = JSON.stringify(pieces);
  }
  return result;
}

/**
 * One conversation: its history and files, change notices, sending and steering messages,
 * answering requests, and each person's draft, read position and presence.
 */
export function installConversationRoutes(
  app: FastifyInstance,
  collaborators: {
    config: Config;
    runtime: Runtime;
    store: Store;
    roster: Roster;
    /** Open event streams, which the app ends on shutdown. */
    streams: Set<() => void>;
    requireCapability: RequireCapability;
  },
) {
  const { config, runtime, store, roster, streams, requireCapability } = collaborators;
  const earlierFiles = earlierFileIndex(store);
  apiRoute(app, "GET /bots/:id/conversation", {}, async (req) => {
    // Without a window, as for the native app, the whole history is returned. `before` asks for an earlier page only.
    const query = z
      .object({
        start: z.string().min(1).max(512).optional(),
        turns: z.coerce.number().int().min(0).max(MAX_HISTORY_TURNS).optional(),
        before: z.string().min(1).max(512).optional(),
        compactTools: z.literal("1").optional(),
        // With compactTools, also previews the running turn's settled calls. A separate opt-in: installed
        // apps that send compactTools alone expect `toolCalls` whole.
        livePreviews: z.literal("1").optional(),
      })
      .refine((value) => value.start === undefined || value.before === undefined, {
        message: "Ask for a window from a start or before a message, not both.",
      })
      // An earlier page without a size is a page, not an empty window.
      .transform((value) =>
        value.before !== undefined && value.turns === undefined
          ? { ...value, turns: HISTORY_PAGE_TURNS }
          : value,
      )
      .parse(req.query);
    const { compactTools, livePreviews, ...window } = query;
    const windowed =
      window.start !== undefined || window.turns !== undefined || window.before !== undefined;
    const { window: cut, ...result } = await runtime.conversation(
      req.params.id,
      windowed ? { window } : undefined,
    );
    const redact = await redactAgents(store, roster, signedIn(req).id);
    if (result.toolCalls) result.toolCalls = result.toolCalls.map(redact.call);
    result.attention = redact.attention(result.attention);
    // A runtime that already cut the window adds only the earlier messages still needed for files, or
    // says where the window starts in the saved history, so their files are counted without them.
    const indexed =
      cut?.beforeSeq === undefined ? undefined : earlierFiles(req.params.id, cut.beforeSeq, redact);
    const context = indexed ? [] : (cut?.context ?? []);
    const rows = [...context, ...result.messages];
    const originalFileIds = new Set([
      ...(indexed?.all ?? []),
      ...rows.flatMap((message) => message.files ?? []).map((file) => file.id),
    ]);
    const shown = shownMessages(store, req.params.id, redact, rows);
    result.attention = nameRequesters(
      result.attention,
      (userId) => store.accounts.getUser(userId)?.name,
    );
    const visibleFileIds = new Set([
      ...(indexed?.visible ?? []),
      ...shown.flatMap((message) => message.files ?? []).map((file) => file.id),
    ]);
    result.files = result.files?.filter(
      (file) => !originalFileIds.has(file.id) || visibleFileIds.has(file.id),
    );
    let earlier: number | undefined,
      earlierFileCount: number | undefined,
      before: string | undefined;
    // Where the window starts among the shown messages, and the messages its files are counted over.
    let from = context.length,
      counted = shown;
    result.messages = shown.slice(context.length);
    if (cut) earlier = cut.earlier;
    else if (windowed) {
      ({ messages: result.messages, earlier } = historyWindow(shown, {
        start: window.before ?? window.start,
        turns: window.turns,
      }));
      from = earlier;
    }
    // An earlier page ends just before the message the client holds: where it is, or where the runtime already ended it.
    // A message the history no longer has leaves the latest page, as for an unknown start.
    if (window.before !== undefined) {
      const end = result.messages.findIndex((message) => message.id === window.before);
      if (end >= 0 || cut?.before === window.before) {
        before = window.before;
        if (end >= 0) {
          result.messages = result.messages.slice(0, end);
          counted = shown.slice(0, from + end);
        }
      }
    }
    // Signed file references scale with the window too. The rest load on demand.
    if (cut || windowed)
      ({ files: result.files, earlierFiles: earlierFileCount } = windowFiles(
        counted,
        from,
        result.files,
        indexed?.visible,
      ));
    // A page's own files, each once: the client holds those of everything after it.
    if (before !== undefined) {
      const own = new Set(
        result.messages.flatMap((message) => message.files ?? []).map((file) => file.id),
      );
      result.files = result.files?.filter((file) => own.delete(file.id));
    }
    // Retry stays settled on every device once anyone retried this failure.
    const claims =
      result.activity.state === "failed"
        ? store.submissions.retryClaims(req.params.id, result.activity.runId ?? "")
        : [];
    const retried = result.messages.findLast((message) =>
      claims.some((claim) => claim.retryOf === message.id),
    );
    const retry = claims.find((claim) => claim.retryOf === retried?.id);
    const confirmations = redact.confirmations(
      store.confirmations.listPendingForBots([req.params.id], 20),
    );
    // Previews only after redaction, which reads each call whole.
    if (compactTools && livePreviews && result.toolCalls)
      result.toolCalls = compactToolCalls(result.toolCalls, result.messages);
    if (compactTools) result.messages = result.messages.map(compactToolMessage);
    return {
      ...result,
      ...(confirmations.length ? { confirmations } : {}),
      ...(retry ? { retry: { ...retry.receipt, retryOf: retry.retryOf } } : {}),
      ...(earlier !== undefined ? { earlier, earlierFiles: earlierFileCount } : {}),
      ...(before !== undefined ? { before } : {}),
      draft: store.drafts.draft(signedIn(req).id, req.params.id),
      readPosition: store.personalState.personal("read_positions", signedIn(req).id, req.params.id),
    };
  });
  // One saved tool call whole, for a client that read a preview of it. Shown exactly as a whole read would show it.
  apiRoute(app, "GET /bots/:id/tool-calls/:callId", {}, async (req) => {
    const { messageId } = z
      .object({ messageId: z.string().min(1).max(512).optional() })
      .parse(req.query);
    const { id: botId, callId } = req.params;
    const holds = (message: Message) => message.toolCall?.id === callId;
    const saved = runtime.toolCallMessage
      ? await runtime.toolCallMessage(botId, callId, messageId)
      : (await runtime.conversation(botId)).messages.findLast(
          (message) => holds(message) && (messageId === undefined || message.id === messageId),
        );
    const redact = await redactAgents(store, roster, signedIn(req).id);
    const call = saved && holds(saved) && shownMessages(store, botId, redact, [saved])[0]?.toolCall;
    if (!call)
      throw httpError(404, "That tool call is no longer in this conversation.", {
        code: "tool_call_not_found",
      });
    return call;
  });
  // Files of the history before a window, for the artifacts list.
  apiRoute(app, "GET /bots/:id/files", {}, async (req) => {
    const { before } = z.object({ before: z.string().min(1).max(512).optional() }).parse(req.query);
    const redact = await redactAgents(store, roster, signedIn(req).id);
    // A window that starts at `before` holds, as its context, every earlier message with files; without `before`, the
    // latest page's context and messages hold all of them. A runtime that does not cut answers the whole history.
    const read = await runtime.conversation(req.params.id, {
      window: before ? { start: before } : { turns: HISTORY_PAGE_TURNS },
    });
    return filesBefore(
      [...(read.window?.context ?? []), ...read.messages].map(redact.message),
      before,
    );
  });
  // Change notices for one conversation, so open chats refetch instead of polling. Sign-in
  // and assistant access are the conversation read's own hooks; each notice rechecks the session.
  const watchers = new Map<string, Set<(immediate?: boolean) => void>>();
  // The app's own conversation writes notify at once, before the runtime reports their effect.
  const urgentConversationWrites = new Set(
    [
      "requests/:approvalId",
      "confirmations/:confirmationId",
      "secure-requests/:requestId",
      "computer-handoffs/:requestId",
    ].map((path) => `POST /api/bots/:id/${path}`),
  );
  const conversationWrites = new Set([
    ...["messages", "steer", "talk/ask", "stop"].map((path) => `POST /api/bots/:id/${path}`),
    ...urgentConversationWrites,
  ]);
  app.addHook("onResponse", async (req, reply) => {
    const key = `${req.method} ${routePattern(req)}`;
    if (reply.statusCode >= 400 || !conversationWrites.has(key)) return;
    const botId = (req.params as { id?: string }).id;
    if (!botId) return;
    const immediate = urgentConversationWrites.has(key);
    for (const changed of watchers.get(botId) ?? []) changed(immediate);
  });
  const unwatchConfirmations = store.confirmations.onChange((confirmation) => {
    for (const changed of watchers.get(confirmation.botId) ?? []) changed(true);
  });
  // Opt-in queue notices (`?queue=1`) per assistant, notified only on committed `bot_queue`
  // mutations so unrelated conversation writes and tool-call version bumps stay silent.
  const queueStreams = new Map<string, Set<() => void>>();
  const pendingQueueNotices = new Set<string>();
  const unwatchQueue = store.queue.watch((botId) => {
    if (!queueStreams.get(botId)?.size || pendingQueueNotices.has(botId)) return;
    pendingQueueNotices.add(botId);
    // After the writing transaction commits, so a client that reloads at once reads the new queue.
    queueMicrotask(() => {
      pendingQueueNotices.delete(botId);
      for (const listener of queueStreams.get(botId) ?? []) listener();
    });
  });
  // Each person's open streams per assistant hear their own draft's new revisions, so a chat open
  // on another device reloads the draft at once instead of polling for it. Only the revision is
  // sent: the stream carries no draft text, and a client that already holds it skips the read.
  const draftStreams = new Map<string, Set<(revision: number) => void>>();
  const draftKey = (userId: string, botId: string) => `${userId}\0${botId}`;
  const unwatchDrafts = store.drafts.watch((userId, botId, revision) => {
    const listeners = draftStreams.get(draftKey(userId, botId));
    // After the writing transaction commits, so a client that reloads at once reads the new draft.
    if (listeners)
      queueMicrotask(() => {
        for (const listener of listeners) listener(revision);
      });
  });
  app.addHook("onClose", async () => {
    unwatchConfirmations();
    unwatchDrafts();
    unwatchQueue();
  });
  app.get("/api/bots/:id/events", { exposeHeadRoute: false }, async (req, reply) => {
    // Followed before the first await, so a client that leaves during setup leaves no watcher.
    const connection = eventStreamConnection(reply);
    const botId = id.parse((req.params as { id: string }).id);
    // ?inflight=1 sends each live reply whole, as older installed iOS builds and cached web bundles read it.
    // ?inflight=2 sends only what a reply grew by since the last event this stream sent. The iOS app
    // and web bundles from before turn events read this one.
    // ?inflight=3 sends growth too, and the running turn's saved messages with each whole reply, as one
    // `turn` event, whenever the read the reply is built on changes. The server then reads the turn
    // itself after each change to its structure, so live text never waits for a client's refetch. The
    // web app reads this one.
    const mode = (req.query as { inflight?: string }).inflight;
    const optedIn = mode === "1" || mode === "2" || mode === "3",
      deltas = mode === "2" || mode === "3",
      turns = mode === "3";
    const tick = turns ? TURN_TICK_MS : LIVE_TICK_MS;
    // ?drafts=1 adds `event: draft` notices. Without it none are sent: the iOS app reads any
    // unnamed or unknown data line as a conversation change and would refetch on every draft save.
    const draftNotices = (req.query as { drafts?: string }).drafts === "1";
    // ?queue=1 adds `event: queue` notices, opt-in for the same reason as ?drafts=1.
    const queueNotices = (req.query as { queue?: string }).queue === "1";
    // ?state=1 pipelines any active live turn/reply immediately on connect so reopening or
    // warm-resuming an active chat renders live progress without waiting for the next token.
    const sendState = (req.query as { state?: string }).state === "1";
    // ?livePreviews=1 sends settled tool calls as previews, read whole through `tool-calls/:callId`.
    // Without it, a long turn's events grow with the square of its calls.
    const previews = (req.query as { livePreviews?: string }).livePreviews === "1";
    // The privacy version the redaction below was built for. Every change to who owns or shares an
    // assistant advances it, so comparing versions replaces re-reading and comparing the private list.
    let seen = store.privacyVersion;
    let redact = optedIn ? await redactAgents(store, roster, signedIn(req).id) : undefined;
    if (connection.closed) return connection.abandon();
    let closed = false;
    let last = 0,
      pending: ReturnType<typeof setTimeout> | undefined;
    let livePending: ReturnType<typeof setTimeout> | undefined,
      liveLast = 0;
    let stream: EventStream | undefined;
    const queueChanged = () => {
      if (closed) return;
      stream?.send("event: queue\ndata: queue\n\n");
    };
    // Each viewer has their own projection. Let it go with the turn's immutable snapshot.
    const toolViews = new WeakMap<
      ToolCall[],
      { privacy: number; calls: ToolCall[]; json: string }
    >();
    const visibleTools = (
      calls: ToolCall[],
      project: (call: ToolCall) => ToolCall,
      rows: readonly Message[],
    ) => {
      const cached = toolViews.get(calls);
      if (cached?.privacy === seen) return cached;
      // Previews only after redaction, which reads each call whole.
      const redacted = calls.map(project);
      const visible = previews ? compactToolCalls(redacted, rows) : redacted;
      const view = { privacy: seen, calls: visible, json: deltas ? JSON.stringify(visible) : "" };
      if (isToolSnapshot(calls)) toolViews.set(calls, view);
      return view;
    };
    // What this stream last sent of the live reply, after redaction, so growth is measured on what
    // the viewer may see and never on the raw reply.
    // A turn stream's growth is based on the version its last whole event carried.
    let sent:
      | {
          id: string;
          text: string;
          reasoning: string;
          rest: string;
          tools: string;
          activity: string;
          version?: string;
        }
      | undefined;
    const sendChange = () => {
      pending = undefined;
      if (closed) return;
      last = Date.now();
      // A client drops the live reply it holds on this notice, so the next one goes whole. A turn
      // stream's client keeps it: versions, not this notice, say which read it belongs with.
      if (!turns) sent = undefined;
      stream?.send("data: change\n\n");
    };
    // A streamed reply changes on every token. Ordinary notices go at most once a second;
    // interactive approvals, confirmations, and questions bypass the throttle so cards appear
    // and settle immediately.
    const changed = (immediate = false) => {
      if (closed) return;
      if (immediate) {
        clearTimeout(pending);
        pending = undefined;
        clearTimeout(held?.timer);
        held = undefined;
        sendChange();
        return;
      }
      pending ??= setTimeout(sendChange, Math.max(0, last + 1000 - Date.now()));
    };
    // A turn stream's notice for a change its turn event carries whole waits here for that event: the newest such change,
    // and the notice sent after TURN_HOLD_MS if no turn event has reached it. The event makes a reread for the
    // same messages, tools and activity needless; approvals and requests come in frames that are never held.
    let held: { version: string; timer: ReturnType<typeof setTimeout> } | undefined;
    const sendHeld = () => {
      clearTimeout(held?.timer);
      held = undefined;
      if (closed) return;
      changed();
    };
    const hold = (version: string) => {
      if (closed) return;
      if (!held) held = { version, timer: setTimeout(sendHeld, TURN_HOLD_MS) };
      else if ((compareVersions(version, held.version) ?? 0) > 0) held.version = version;
    };
    /** A turn event at `version` went out: it covers the held change when it reaches it. */
    const covered = (version: string) => {
      if (held && (compareVersions(version, held.version) ?? -1) >= 0) {
        clearTimeout(held.timer);
        held = undefined;
      }
    };
    const emitLive = (
      currentRedact: Awaited<ReturnType<typeof redactAgents>>,
    ): { hasValue: boolean; turnVersion?: string } => {
      // A turn stream's reply carries the read it is built on, so a runtime without turns sends it nothing live.
      const turn = turns ? runtime.turn?.(botId) : undefined;
      const value = turns ? turn : runtime.inflight?.(botId);
      // A structural read is already pending when its snapshot was invalidated. On a turn stream that read is
      // the server's own, and the reply it restores goes at once.
      if (!value) return { hasValue: false };
      const message = currentRedact.message(value.message);
      const { calls: toolCalls, json } = visibleTools(
        value.toolCalls,
        currentRedact.call,
        turn?.turn.messages ?? [],
      );
      if (deltas) {
        const reasoning = message.reasoning ?? "";
        const next = {
          id: message.id,
          text: message.text,
          reasoning,
          tools: json,
          // Everything else about the message, which a growth notice cannot carry.
          rest: JSON.stringify({ ...message, text: "", reasoning: undefined }),
          activity: JSON.stringify(value.activity),
          ...(turn ? { version: turn.version } : {}),
        };
        const base = sent;
        sent = next;
        if (
          base &&
          base.id === next.id &&
          base.rest === next.rest &&
          base.version === next.version &&
          next.text.startsWith(base.text) &&
          reasoning.startsWith(base.reasoning)
        ) {
          const appendText = next.text.slice(base.text.length),
            appendReasoning = reasoning.slice(base.reasoning.length);
          const toolsChanged = base.tools !== next.tools;
          if (!appendText && !appendReasoning && !toolsChanged && base.activity === next.activity)
            return { hasValue: true };
          const delta: InflightDelta = {
            botId: value.botId,
            messageId: message.id,
            baseTextLength: base.text.length,
            baseReasoningLength: base.reasoning.length,
            ...(appendText ? { appendText } : {}),
            ...(appendReasoning ? { appendReasoning } : {}),
            activity: value.activity,
            ...(toolsChanged ? { toolCalls } : {}),
          };
          stream?.send(`event: inflight-delta\ndata: ${JSON.stringify(delta)}\n\n`);
          return { hasValue: true };
        }
      }
      if (turn) {
        const rows = shownMessages(store, botId, currentRedact, turn.turn.messages);
        const event: TurnEvent = {
          botId: turn.botId,
          version: turn.version,
          messages: previews ? rows.map(compactToolMessage) : rows,
          ...(turn.turn.after !== undefined ? { after: turn.turn.after } : {}),
          message,
          activity: turn.activity,
          toolCalls,
        };
        if (stream?.send(`event: turn\ndata: ${JSON.stringify(event)}\n\n`)) {
          covered(turn.version);
          return { hasValue: true, turnVersion: turn.version };
        }
        return { hasValue: true };
      }
      stream?.send(
        `event: inflight\ndata: ${JSON.stringify({ ...value, message, toolCalls })}\n\n`,
      );
      return { hasValue: true };
    };
    const holds = turns && !!runtime.turn && !!runtime.followTurns;
    // The server's own turn read has landed, and the next tick answers it.
    let restoredRead = false;
    const notice: ConversationListener = (kind, turnVersion, firstText) => {
      if (closed) return;
      if (!optedIn || kind !== "inflight") {
        const hadPendingLive = livePending !== undefined;
        clearTimeout(livePending);
        livePending = undefined;
        let flushedVersion: string | undefined;
        if (optedIn) {
          // Flush any coalesced live growth synchronously before the structural control barrier
          // (such as tool.started or question.asked) so buffered tokens are not dropped while
          // keeping frame order strict (live frame before change/hold) and respecting backpressure
          // and privacy updates.
          if (
            hadPendingLive &&
            redact &&
            store.privacyVersion === seen &&
            stream &&
            !reply.raw.writableNeedDrain
          ) {
            try {
              const result = emitLive(redact);
              if (result.hasValue) liveLast = Date.now();
              flushedVersion = result.turnVersion;
            } catch {
              // Fall through to the structural notice below so the client refetches.
            }
          }
          if (store.privacyVersion !== seen) {
            redact = undefined;
            seen = -1;
          }
        }
        if (kind === "urgent") {
          changed(true);
        } else if (holds && turnVersion) {
          if (!flushedVersion || (compareVersions(flushedVersion, turnVersion) ?? -1) < 0)
            hold(turnVersion);
        } else changed();
        return;
      }
      if (turns && firstText) {
        // Replace a pending reasoning tick. Keep the usual drain, privacy and delta checks below.
        clearTimeout(livePending);
        livePending = undefined;
        liveLast = 0;
      }
      livePending ??= setTimeout(
        () => {
          livePending = undefined;
          if (closed) return;
          // A client that has not read what this stream already wrote gets nothing more until it has, so a slow
          // one never has the server hold more than one update past the socket's buffer. `sent` stays what the
          // client last got, so the update after the drain carries all the growth it missed.
          if (stream && !stream.writable(() => notice("inflight"))) return;
          // On a turn stream, a tick that finds no reply to send leaves the window open, so the reply restored next goes at once.
          const previous = liveLast;
          liveLast = Date.now();
          const afterRead = restoredRead;
          restoredRead = false;
          let delivered = false;
          void (async () => {
            // Privacy can change through another assistant's settings while this stream stays open.
            if (store.privacyVersion !== seen) {
              const version = store.privacyVersion;
              const refreshed = await redactAgents(store, roster, signedIn(req).id);
              if (closed) return;
              // Changed again while rebuilding: leave it stale for the next tick and have the client refetch.
              if (store.privacyVersion !== version) {
                sendHeld();
                return;
              }
              redact = refreshed;
              seen = version;
            }
            if (closed) return;
            const result = redact ? emitLive(redact) : { hasValue: false };
            if (!result.hasValue) {
              if (turns) liveLast = previous;
              return;
            }
            if (result.turnVersion !== undefined) delivered = true;
          })()
            .catch(() => {
              if (!closed) changed();
            })
            .finally(() => {
              // The read landed and no turn event went out for it, as when the turn just ended: nothing carries the change, so
              // the client's own read does.
              if (!closed && afterRead && !delivered && held) sendHeld();
            });
        },
        Math.max(0, liveLast + tick - Date.now()),
      );
    };
    const listeners = watchers.get(botId) ?? new Set();
    const queues = queueStreams.get(botId) ?? new Set();
    const ownDraft = draftKey(signedIn(req).id, botId);
    const drafts = draftStreams.get(ownDraft) ?? new Set();
    const draftChanged = (revision: number) => {
      if (closed) return;
      stream?.send(`event: draft\ndata: ${revision}\n\n`);
    };
    let unwatch: (() => void) | undefined, unfollow: (() => void) | undefined;
    const teardown = () => {
      closed = true;
      unwatch?.();
      unfollow?.();
      listeners.delete(changed);
      if (!listeners.size && watchers.get(botId) === listeners) watchers.delete(botId);
      queues.delete(queueChanged);
      if (!queues.size && queueStreams.get(botId) === queues) queueStreams.delete(botId);
      drafts.delete(draftChanged);
      if (!drafts.size && draftStreams.get(ownDraft) === drafts) draftStreams.delete(ownDraft);
      clearTimeout(pending);
      pending = undefined;
      clearTimeout(livePending);
      livePending = undefined;
      clearTimeout(held?.timer);
      held = undefined;
    };
    stream = connection.open(streams, {
      reserve: () => {
        watchers.set(botId, listeners.add(changed));
        if (queueNotices) queueStreams.set(botId, queues.add(queueChanged));
        if (draftNotices) draftStreams.set(ownDraft, drafts.add(draftChanged));
        unwatch = runtime.watch?.(botId, notice);
        // Only turn streams hear the server's own turn reads; ?inflight=1 and ?inflight=2 wait for a client's read.
        // A restored turn goes at once, without waiting out the tick: it carries a new structure, such as the
        // saved reply of a turn that just ended, and comes at most once per server read.
        if (turns)
          unfollow = runtime.followTurns?.(botId, () => {
            if (closed) return;
            clearTimeout(livePending);
            livePending = undefined;
            liveLast = 0;
            restoredRead = true;
            notice("inflight");
          });
      },
      // Ends, sending nothing more, once the person signs out or the assistant becomes someone else's.
      allowed: () => stillSignedIn(store, config, req) && visibleTo(store, botId, req.user?.id),
      onDenied: () =>
        stillSignedIn(store, config, req)
          ? httpError(404, assistantNotFoundMessage, { code: "assistant_not_found" })
          : httpError(401, "Sign in required", { code: "session_expired" }),
      teardown,
    });
    if (sendState && optedIn && redact && !closed) {
      // Privacy changed while opening. Rebuild before sending the initial view.
      if (store.privacyVersion !== seen) return notice("inflight");
      try {
        const initial = emitLive(redact);
        if (initial.hasValue) liveLast = Date.now();
      } catch {
        // Fall through; the client's conversation read remains authoritative.
      }
    }
  });
  const message = z
    .object({
      requestId: z.string().uuid(),
      text: z.string().max(MAX_MESSAGE_TEXT),
      attachments: z.array(fileRef).max(MAX_ATTACHMENTS).default([]),
      reviewedInterruption: z.boolean().default(false),
      reviewedUncertain: z.boolean().default(false),
      draftBaseRevision: z.number().int().min(0).optional(),
      retryOf: z.string().min(1).max(512).optional(),
    })
    .refine((v) => !!v.text.trim() || !!v.attachments.length, {
      message: "Message cannot be empty",
    })
    // A retry resends an earlier message and must never be matched to, or clear, a draft.
    .refine((v) => v.retryOf === undefined || v.draftBaseRevision === undefined, {
      message: "A retry is not written on a draft",
    });
  // Shared with live Talk, whose spoken requests are ordinary messages from the person speaking.
  const submit = async (
    target: { botId: string; requesterId: string },
    body: z.output<typeof message>,
    explicitSteering = false,
    voice = false,
  ): Promise<SubmissionReceipt> => {
    const { reviewedInterruption, reviewedUncertain, ...message } = body;
    if (message.retryOf !== undefined && explicitSteering)
      throw httpError(400, "Retry a message by sending it, not by steering");
    const { requesterId } = target;
    let input: Submission = {
      ...message,
      botId: target.botId,
      senderId: requesterId,
    };
    // Retry IDs are derived from their failed turn, so nobody can take one with another message.
    if (input.retryOf === undefined && isRetryRequestId(input.requestId))
      throw httpError(
        400,
        "This request ID is kept for retrying a failed turn. Send the message with a new ID.",
      );
    const previous = store.submissions.submission(input.requestId);
    const interruptionRejected = previous?.reason === "interruption_pending";
    const retryInterruption = interruptionRejected && reviewedInterruption;
    if (previous) {
      // Every device derives one ID for retrying a failed turn, so another person, or a client
      // that copied the text differently, follows the request already recorded. Reviewing an
      // uncertain one sends the recorded request again, as its original sender: the runtime's
      // idempotency check covers the sender, so anyone else's copy would be a second message.
      if (
        input.retryOf !== undefined &&
        previous.input.retryOf === input.retryOf &&
        previous.input.botId === input.botId &&
        JSON.stringify(previous.input) !== JSON.stringify(input)
      ) {
        if (!reviewedUncertain || previous.receipt.status !== "uncertain") return previous.receipt;
        input = previous.input;
      }
      if (JSON.stringify(previous.input) !== JSON.stringify(input))
        throw httpError(409, submissionConflictMessage, { code: "submission_conflict" });
      if (interruptionRejected && !reviewedInterruption)
        throw httpError(409, interruptionPendingMessage);
      if (!retryInterruption && (!reviewedUncertain || previous.receipt.status !== "uncertain"))
        return previous.receipt;
      await requireCapability("idempotency", input.botId);
      const known = await runtime.lookupSubmission(input.requestId, input.botId);
      if (known) {
        store.submissions.receipt(known, undefined, retryInterruption);
        return known;
      }
    } else if (reviewedUncertain) {
      await requireCapability("idempotency", input.botId);
    }
    await requireCapability("chat", input.botId);
    const fast = (await runtime.canonicalSubmit?.(input.botId)) === true;
    // A retry reads the window that starts at its message, which also proves the message is still there.
    const conversation =
      input.retryOf !== undefined
        ? await runtime.conversation(input.botId, { window: { start: input.retryOf } })
        : fast
          ? undefined
          : await runtime.conversation(input.botId, { history: false });
    if (conversation?.activity.state === "interrupted" && !reviewedInterruption)
      throw httpError(409, interruptionPendingMessage);
    if (input.retryOf !== undefined) {
      const redact = await redactAgents(store, roster, input.senderId);
      const target = conversation!.messages.find((message) => message.id === input.retryOf);
      // Only a person's own words are retried, never a scheduled delivery or another assistant's message.
      const origin = target && messageOrigin(redact.message(target));
      if (!target || target.role !== "user" || (origin && origin.kind !== "human"))
        throw httpError(400, "That message is no longer in this conversation");
      // Steering the retried text into a running turn would answer a different question.
      if (ACTIVE_ACTIVITY_STATES.has(conversation!.activity.state))
        throw httpError(409, "Wait for the current reply to finish before retrying");
      // A retry carries exactly its failed turn's ID, so one turn has one request everywhere.
      if (
        input.requestId !==
        (await retryRequestId(input.botId, input.retryOf, conversation!.activity.runId ?? ""))
      )
        throw httpError(
          400,
          "This retry doesn't match the failed turn. Reload the conversation and retry again.",
        );
    }
    let steering =
      explicitSteering || ACTIVE_ACTIVITY_STATES.has(conversation?.activity.state ?? "idle");
    // A busy send to a runtime that cannot steer but keeps a queue waits there for the next turn. Asking to steer
    // still needs steering, and so does a runtime that admits sends itself (`canonicalSubmit`).
    // A send never joins a private turn in a shared chat: it waits for its own.
    const runId = conversation?.activity.runId;
    if (
      steering &&
      !explicitSteering &&
      runId &&
      !joinable(
        store.transcripts.runOrigin(input.botId, runId),
        input.botId,
        (id) => store.presentations.privateOwner(id),
        input.senderId,
      )
    )
      steering = false;
    if (steering && !explicitSteering && !fast) {
      const capabilities = await runtime.capabilities(input.botId);
      if (!capabilities.steering.supported && capabilities.queueManagement.supported)
        steering = false;
    }
    // Steering is the assistant's runtime's to support: one that queues messages for the next turn refuses it.
    if (steering || fast) await requireCapability("steering", input.botId);
    // The first retry of a failed turn claims it; any later one, from anyone, follows that request.
    const intent =
      input.retryOf !== undefined
        ? store.submissions.claimRetry(
            conversation!.activity.runId ?? "",
            input as Submission & { retryOf: string },
          )
        : store.submissions.intent(input);
    if ("claimed" in intent) return intent.claimed;
    if (!intent.created && !reviewedUncertain && !retryInterruption) return intent.receipt;
    if (conversation?.activity.runId)
      for (const userId of new Set([input.senderId, requesterId]))
        store.submissions.participate(conversation.activity.runId, userId);
    try {
      const receipt = await (steering
        ? runtime.steer({
            ...input,
            reviewedInterruption,
            ...(reviewedUncertain ? { reviewedUncertain: true } : {}),
          })
        : runtime.submit({
            ...input,
            reviewedInterruption,
            ...(reviewedUncertain ? { reviewedUncertain: true } : {}),
            ...(voice ? { voice: true } : {}),
          }));
      store.submissions.receipt(receipt, undefined, retryInterruption);
      if (receipt.runId)
        for (const userId of new Set([input.senderId, requesterId]))
          store.submissions.participate(receipt.runId, userId);
      return receipt;
    } catch (error) {
      if ((error as { code?: string }).code === "interruption_pending") {
        store.submissions.receipt(
          { requestId: input.requestId, status: "rejected", message: interruptionPendingMessage },
          "interruption_pending",
        );
        throw httpError(409, interruptionPendingMessage);
      }
      if (error instanceof RuntimeRefusal) {
        store.submissions.receipt(
          { requestId: input.requestId, status: "rejected", message: error.message },
          error.code,
        );
        throw error;
      }
      return store.submissions.submission(input.requestId)!.receipt;
    }
  };
  const sender = (req: ApiRequest<"POST /bots/:id/messages" | "POST /bots/:id/steer">) => ({
    botId: req.params.id,
    requesterId: signedIn(req).id,
  });
  apiRoute(app, "POST /bots/:id/messages", { body: message }, (req, body) =>
    submit(sender(req), body, false),
  );
  apiRoute(app, "POST /bots/:id/steer", { body: message }, (req, body) =>
    submit(sender(req), body, true),
  );
  apiRoute(app, "GET /submissions/:id", {}, async (req) => {
    const requestId = z.string().uuid().parse(req.params.id);
    const recorded = store.submissions.submission(requestId);
    // Only its sender, while they can still see the assistant, learns anything about a recorded
    // submission. An unrecorded ID is a client's own unguessable pending ID, kept checkable,
    // which lets a former sender check their own message after its assistant is deleted.
    // A retry's receipt belongs to its failed turn, which anyone who sees the assistant can retry and follow.
    const previous =
      recorded &&
      (recorded.input.senderId === signedIn(req).id || recorded.input.retryOf !== undefined) &&
      visibleTo(store, recorded.input.botId, signedIn(req).id)
        ? recorded
        : undefined;
    if (recorded && !previous)
      return {
        requestId,
        status: "uncertain",
        message:
          "No admission receipt was found yet. A delayed original request may still arrive. Preserve this request ID and review before retrying the same message.",
      };
    // The sender also learns what text the request carried; anyone else following a retry does not.
    const own =
      previous && previous.input.senderId === signedIn(req).id ? previous.input.text : undefined;
    const told = (receipt: SubmissionReceipt): SubmissionReceipt =>
      own === undefined ? receipt : { ...receipt, text: own };
    try {
      // A recorded submission names its assistant. An unrecorded ID is asked of every runtime.
      const botId = recorded?.input.botId;
      if ((await runtime.capabilities(botId)).idempotency.supported) {
        const receipt = await runtime.lookupSubmission(requestId, botId);
        if (receipt) {
          if (previous) store.submissions.receipt(receipt);
          // A client whose answer was lost learns the turn here.
          return told(withAdmission(receipt, previous?.receipt));
        }
        if (!previous)
          return {
            requestId,
            status: "uncertain",
            message:
              "No admission receipt was found yet. A delayed original request may still arrive. Preserve this request ID and review before retrying the same message.",
          };
      }
    } catch {
      /* Missing transport evidence stays uncertain, never replay. */
    }
    return (
      (previous && told(previous.receipt)) ?? {
        requestId,
        status: "uncertain",
        message:
          "Admission cannot be verified while the assistant runtime is unavailable. This message will not be automatically resent.",
      }
    );
  });
  const answers = z.object({
    answers: z.record(z.string().max(QUESTION_LIMITS.id), z.string().max(QUESTION_LIMITS.answer)),
    answerFormat: z.literal("json").optional(),
  });
  apiRoute(
    app,
    "POST /bots/:id/requests/:approvalId",
    { body: answers },
    async (req, { answers, answerFormat }) => {
      const p = req.params;
      const conversation = await runtime.conversation(p.id, { history: false });
      // Nobody answers a question they may not read.
      const redact = await redactAgents(store, roster, signedIn(req).id);
      const attention = redact
        .attention(conversation.attention)
        ?.find((x) => x.id === p.approvalId);
      if (!attention || attention.kind !== "clarify")
        throw httpError(409, "This request cannot be answered here or is no longer pending.");
      await runtime.answerRequest(
        p.id,
        p.approvalId,
        multiSelectAnswers(attention.questions ?? [], answers, answerFormat),
      );
      if (conversation.activity.runId)
        store.submissions.participate(conversation.activity.runId, signedIn(req).id);
      return { ok: true };
    },
  );
  // The web names the run it showed, so a Stop never interrupts another run or an idle session. The iOS Live Activity's
  // Stop names the account it was started for, as a notification's Decline does. The iOS chat's Stop, and a web client
  // from before runId, send an empty or no body: they stop whatever runs now, and are refused when nothing does.
  const stopBody = z
    .object({
      runId: z.string().min(1).max(200).optional(),
      account: z.string().max(64).optional(),
    })
    .strict()
    .optional();
  apiRoute(app, "POST /bots/:id/stop", { body: stopBody }, async (req, body) => {
    if (body?.account !== undefined && body.account !== accountMarker(signedIn(req).id))
      throw httpError(409, "This activity belongs to a different account");
    await requireCapability("stop", req.params.id);
    await runtime.stop(req.params.id, body?.runId);
    return { ok: true };
  });
  apiRoute(app, "GET /bots/:id/draft", {}, async (req) =>
    store.drafts.draft(signedIn(req).id, req.params.id),
  );
  const draft = z.object({
    text: z.string().max(MAX_MESSAGE_TEXT),
    attachments: z.array(fileRef).max(MAX_ATTACHMENTS).default([]),
    baseRevision: z.number().int().min(0).optional(),
  });
  apiRoute(
    app,
    "PUT /bots/:id/draft",
    { body: draft },
    async (req, { baseRevision, ...value }, reply) => {
      const result = store.drafts.saveDraft(signedIn(req).id, req.params.id, value, baseRevision);
      if (!result.saved)
        return reply.code(409).send({
          error: "This draft changed on another device.",
          code: "draft_conflict",
          draft: result.draft,
        });
      return result.draft;
    },
  );
  apiRoute(app, "GET /bots/:id/read-position", {}, async (req) =>
    store.personalState.personal("read_positions", signedIn(req).id, req.params.id),
  );
  const readPosition = z.object({
    messageId: z.string().min(1).max(200).optional(),
    scrollTop: z.number().min(0).optional(),
  });
  apiRoute(app, "PUT /bots/:id/read-position", { body: readPosition }, async (req, value) => {
    store.personalState.savePersonal("read_positions", signedIn(req).id, req.params.id, value);
    return value;
  });
  // Heartbeats from the chat on screen. Notifications skip chats the person is reading or has read.
  const presence = z.object({
    client: z.string().min(1).max(100),
    state: z.enum(["active", "left", "idle"]),
  });
  apiRoute(app, "PUT /bots/:id/presence", { body: presence }, async (req, { client, state }) => {
    store.notifications.chatPresence(signedIn(req).id, req.params.id, client, state);
    return { ok: true };
  });
  apiRoute(app, "POST /bots/:id/uploads", {}, async (req) => {
    await requireCapability("uploads", req.params.id);
    const file = await req.file();
    if (!file) throw httpError(400, "No file provided");
    const mime = normalizeMime(file.mimetype);
    if (!(UPLOAD_MIME_TYPES as readonly string[]).includes(mime))
      throw httpError(415, `Use ${UPLOAD_KINDS}.`);
    const data = await file.toBuffer();
    if (file.file.truncated)
      throw httpError(
        413,
        `${file.filename || "This file"} is larger than ${formatBytes(MAX_UPLOAD_BYTES)}.`,
      );
    return runtime.upload(req.params.id, {
      name: file.filename,
      mime,
      data,
    });
  });
  // Stays no-store like every API response. An id is signed over a path, not a version, so an
  // overwritten artifact keeps its URL, and a browser cache is shared by whoever signs in next.
  app.get("/api/files/:id", async (req, reply) => {
    // The ID's signature names its assistant, which the access hook already read into req.assistantId.
    // A runtime that serves either its uploads or its generated files serves this download.
    const capabilities = await runtime.capabilities(req.assistantId);
    if (!capabilities.uploads.supported && !capabilities.generatedFiles.supported)
      await requireCapability("generatedFiles", req.assistantId);
    const file = await runtime.download(
      (req.params as { id: string }).id,
      MAX_DOWNLOAD_BYTES,
      req.assistantId,
    );
    if (file.size !== undefined) reply.header("Content-Length", file.size);
    const baseMime = normalizeMime(file.mime);
    const safeInline = SAFE_INLINE_MIME_TYPES.has(baseMime);
    // Serve plain text, Markdown, and CSV as UTF-8 plain text inline so opening a link in a
    // browser tab renders directly instead of garbling non-ASCII or forcing a download; clients
    // still read the real MIME type from FileRef.
    const servedMime =
      baseMime === "text/plain" || baseMime === "text/markdown" || baseMime === "text/csv"
        ? "text/plain; charset=utf-8"
        : safeInline
          ? baseMime
          : "application/octet-stream";
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header(
        "Content-Disposition",
        `${safeInline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      )
      .type(servedMime);
    // Fastify drains a HEAD response's stream, so a stalled file stream read would outlive it.
    if (req.method === "HEAD") {
      await file.body.cancel();
      // An empty stream keeps the file's length; an empty payload would report zero.
      return reply.send(Readable.from([]));
    }
    // Stream so one large artifact never sits in this process's memory.
    // Fastify destroys this when the person disconnects, which cancels the file read.
    return reply.send(
      Readable.fromWeb(file.body as import("node:stream/web").ReadableStream<Uint8Array>),
    );
  });
  return {
    /**
     * Sends a spoken Talk request as this person, with the same idempotency, admission and steering as
     * the chat. A new turn marks the submission as spoken (`voice: true`).
     */
    send: (botId: string, requesterId: string, requestId: string, text: string) =>
      submit({ botId, requesterId }, message.parse({ requestId, text }), false, true),
  };
}
