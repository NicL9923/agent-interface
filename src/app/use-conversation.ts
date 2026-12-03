import { matchRanges } from "./find-ranges";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, cachedResponse, changeStream, pollWhileVisible, request } from "../client-api";
import { isActivityMessage } from "../shared/message-origin";
import { HISTORY_PAGE_TURNS } from "../shared/history";
import { applyInflightDelta, compareVersions, versionBoot, withTurn } from "../shared/inflight";
import type { Inflight, Message, TurnEvent } from "../shared/types";
import { replySnippet, watchReplies } from "./reply-announcement";
import type { ReplyWatch } from "./reply-announcement";
import type { SavedConversation } from "./storage";
import { DRAFT_EVENT, type DraftNotice } from "./use-draft";
import { chatStream, LIVE_POLL_MS, reportStream, streamUp } from "./stream-health";
import {
  firstPage,
  firstQuery,
  prefetchedFirstPage,
  prependPage,
  type PageQuery,
} from "./conversation-page";
import {
  ANCHOR_GAP,
  afterIntent,
  atTrueEnd,
  distanceToEnd,
  endReserve,
  keyScroll,
  scrollIntent,
} from "./scroll-follow";
import type { Intent, ScrollMode } from "./scroll-follow";
import { clearMessageParam, initialMessage } from "./view";

/** Dispatched on `window` when the chat SSE stream receives a queue change notice for `botId`. */
export const QUEUE_EVENT = "wildbots:queue";
/** Within this distance of the end, the reader counts as at the latest message and the jump control hides. */
const LATEST_DISTANCE = 100;
/** How long a message opened from find or a link stays highlighted. */
const FOUND_MS = 2400;
/**
 * The first transcript message whose bottom is below `y`. Messages are laid out in document
 * order, so a binary search measures a handful of them instead of every one on each scroll.
 */
export function firstMessageBelow(
  container: HTMLElement,
  y: number,
  selector = "[data-message-id]",
) {
  const items = container.querySelectorAll<HTMLElement>(
    `:is(${selector}):not(details:not([open]) *)`,
  );
  let low = 0,
    high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (items[middle].getBoundingClientRect().bottom > y) high = middle;
    else low = middle + 1;
  }
  return items[low];
}
const messageElement = (container: HTMLElement, id: string) =>
  [...container.querySelectorAll<HTMLElement>("[data-message-id]")].find(
    (item) => item.dataset.messageId === id,
  );
// Rows that hold the reader's place without being messages, such as routine run cards, so one
// opened at the top of the view stays put. Read positions still name only messages.
const placeRows = "[data-message-id], [data-place-id]";
const placeId = (item: HTMLElement) => item.dataset.messageId ?? `place:${item.dataset.placeId}`;
const placeElement = (container: HTMLElement, id: string) =>
  [...container.querySelectorAll<HTMLElement>(placeRows)].find((item) => placeId(item) === id);
/**
 * How long after each failed read in a row the chat reads again: the read that failed was asked for a
 * reason, such as a new message, and with the stream live the poll would not ask again for two minutes.
 * The last wait repeats while reads keep failing. A hidden page or an offline device skips the retry; being
 * shown or back online reads anyway.
 */
export const READ_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
/**
 * Why an action that needs the connection is refused. While a loss may still be a blip the chat looks
 * connected (see `useOutage`), so the refused control says it here; once the chat shows the loss, the
 * connection notice says more and the control only names what it waits for.
 */
export const CHECKING_CONNECTION = "Checking the connection. Try again in a moment.";
export const WAITING_FOR_CONNECTION = "Waiting for the connection.";
/** The same, on Send, when there are words or files to reassure about. */
export const WAITING_WITH_DRAFT = `${WAITING_FOR_CONNECTION} Your draft is kept.`;
/** The composer's status line after a send it refused while the loss was not yet shown. */
export const NOT_SENT_CHECKING = `Not sent. ${CHECKING_CONNECTION}`;
// A progress line arrives mid-task and is not something to catch up on, so it never counts.
const countsAsNew = (message: Message) =>
  !isActivityMessage(message) &&
  message.interim !== true &&
  (message.role === "user" ||
    (message.role === "assistant" && (!!message.text.trim() || !!message.files?.length)));
/** onMissing hears that this person may no longer see the assistant, so polling stops. */
/** How often the open chat is read while its stream is down, as `main` always did. */
export const CHAT_POLL_MS = 30_000;
/**
 * `sessionId` is the open assistant's canonical session as bootstrap names it. Hermes announces a new
 * one on the household roster only, so a change reloads the chat and reconnects its stream.
 */
export function useConversation(
  botId: string,
  userId?: string,
  onMissing?: (botId: string) => void,
  sessionId?: string,
) {
  const missing = useRef(onMissing);
  missing.current = onMissing;
  const [conversation, setConversation] = useState<SavedConversation | null>(null);
  // The chat whose latest read failed: a fact at once, so actions that need the connection are refused.
  // It belongs to the chat it was read for, so a failure gates nothing once its chat closes or leaves
  // the roster, where no read would ever clear it. When the chat shows it is `useOutage`'s business.
  const [readFailedFor, setReadFailedFor] = useState("");
  const readFailed = !!botId && readFailedFor === botId;
  const [reviewed, setReviewed] = useState(false);
  useEffect(() => setReviewed(false), [conversation?.activity.state, conversation?.activity.runId]);
  const [atLatest, setAtLatest] = useState(true);
  const [atAttention, setAtAttention] = useState<string | null>(null);
  const [unseen, setUnseen] = useState(0);
  const [earlier, setEarlier] = useState({ loading: false, failed: false });
  // The latest settled reply, worded for a screen reader's live region.
  const [reply, setReply] = useState<{ botId: string; id: string; text: string } | null>(null);
  const positionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (positionTimer.current) clearTimeout(positionTimer.current);
    },
    [userId],
  );
  const scroll = useRef<HTMLDivElement>(null);
  // Empty space after the transcript, so a message sent last can sit near the top of the view.
  const endSpace = useRef<HTMLDivElement>(null);
  // Following keeps the latest message in view as replies, images and cards grow. See scroll-follow.ts.
  const mode = useRef<ScrollMode>("follow");
  /**
   * The message a send anchored, null when none is. It is followed from its echo, named by the
   * request ID, to Hermes's copy: by that ID or the ID its receipt names, which `id` then holds, so
   * later rows, such as another member's guidance, never take its place. Until a receipt names one,
   * this person's first message after those `known` when they sent stands in as `guess`, which a
   * named copy replaces. Once a receipt names the copy, nothing else stands in for it.
   */
  const sendAnchor = useRef<{
    known: Set<string>;
    requestId?: string;
    messageId?: string;
    id?: string;
    guess?: string;
    filled?: Element;
    content?: number;
  } | null>(null);
  // Where a scroll event last left the transcript, so reading upward can be told from growth.
  const lastTop = useRef(0);
  // A smooth jump reports positions short of the end until it lands.
  const jumping = useRef(0);
  // Scroll events count only after the opened conversation is first placed.
  const restored = useRef(false);
  // The message at the top of the view, held in place while history above it changes.
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const reveal = useRef<string | null>(null);
  // A message to open, from a link or find, and the assistant it belongs to. `generation` names the
  // load that opens it; only once that load's page arrives is it `ready` to scroll to.
  const [linked] = useState(initialMessage);
  const target = useRef<{
    botId: string;
    messageId: string;
    generation?: number;
    ready?: boolean;
  } | null>(linked);
  const found = useRef<{ element: HTMLElement; timer: ReturnType<typeof setTimeout> } | null>(null);
  const seen = useRef(new Set<string>());
  const current = useRef(conversation);
  current.current = conversation;
  const requestEarlier = useRef<() => void>(() => {});
  const requestStart = useRef<(messageId: string) => void>(() => {});
  const requestRefresh = useRef<() => void>(() => {});
  const rebind = useRef<() => void>(() => {});
  const botIdRef = useRef(botId);
  botIdRef.current = botId;
  useEffect(() => {
    if (!botId || !userId) return;
    let live = true;
    // Each request to open a message starts a new navigation. A load begun before it cannot place
    // the window or consume the target.
    let navigation = 0;
    const opening = target.current?.botId === botId ? target.current.messageId : undefined;
    target.current = opening ? { botId, messageId: opening, generation: ++navigation } : null;
    clearMessageParam();
    restored.current = false;
    mode.current = opening ? "free" : "follow";
    sendAnchor.current = null;
    if (endSpace.current) endSpace.current.style.height = "";
    anchor.current = null;
    reveal.current = null;
    seen.current = new Set();
    setAtLatest(!opening);
    setAtAttention(null);
    setUnseen(0);
    setEarlier({ loading: false, failed: false });
    setReply(null);
    // A conversation opened before shows at once while it is checked again, unless it opens at a message.
    const cached = opening ? undefined : cachedResponse<SavedConversation>(firstPage(botId));
    setConversation(cached?.botId === botId ? cached : null);
    setReadFailedFor("");
    setReviewed(false);
    // The window starts at its oldest loaded message so new turns never push it along.
    // A reader already scrolling the cached page keeps it; otherwise the latest page refreshes it.
    let start: string | undefined = opening;
    const cachedStart = cached?.botId === botId ? cached.messages[0]?.id : undefined;
    // The live reply growth applies to, and, from a turn event, the read it leaves saved text to.
    let latestInflight: (Inflight & { version?: string }) | undefined;
    // The latest turn event, until a conversation read as new as it arrives. A read that is older, as one
    // that set out before the turn changed, gets the turn's saved messages put back on top of it.
    let heldTurn: TurnEvent | undefined;
    const patch = (
      value: SavedConversation,
      live?: Inflight & { version?: string },
    ): SavedConversation => {
      if (
        !live ||
        live.botId !== value.botId ||
        !["thinking", "working", "waiting", "blocked"].includes(value.activity.state) ||
        value.activity.runId !== live.activity.runId ||
        // A live reply leaves out exactly what its own read saved, so it shows only beside that read's messages.
        (live.version !== undefined && compareVersions(live.version, value.version) !== 0)
      )
        return value;
      const messages = value.messages.filter((message) => !message.id.endsWith("-inflight"));
      if (live.message.text || live.message.reasoning) messages.push(live.message);
      return { ...value, messages, activity: live.activity, toolCalls: live.toolCalls };
    };
    // Which server process's state the view shows. Versions from two processes never compare, so the view shows one at a
    // time, and only a read the view asked for decides which: the newest read asked wins, whichever process answers it.
    // - A read answered after a newer one was asked, by another process than the current one, is dropped. The newer read
    //   is already asked, so dropping it asks nothing. Before any read is taken there is no current process, so the first
    //   answer shows at once and the newer read follows it. Opening a chat attaches Hermes's socket to its session, whose
    //   frames ask that newer read on every open, so dropping the first answer made each open wait for two reads in a row.
    // - A turn event from another process never decides it. It waits as `pending` and asks one read, which any later
    //   such turns share. The first read taken that set out after it settles it: the turn goes on top only when that read
    //   is from the turn's process and older than the turn, and is dropped otherwise. A turn already held from the read's
    //   process stays when it is as new. A read that fails leaves it waiting. A read older than the turn that cannot place
    //   it, as one joined to a prefetch that set out before, asks one more read.
    // Reads are bounded: a response never asks for a read because of the process that answered it, so two processes that
    // disagree cost one read per change. Every read answers an input, such as the opening, a change notice, a reconnect, a
    // wake or poll, the retry a failed read sets, the person's navigation, growth that does not continue the reply held, a turn that cannot be placed, or
    // a pending turn, and once more when the read that settles it cannot place it. Asks made while a read is on its way become one read. A response asks for another read itself only
    // when the latest page slid past the cached message a reader is on, once, since that read starts from the message.
    let boot: string | undefined,
      asks = 0;
    const inflightOf = (turn: TurnEvent): Inflight & { version?: string } => ({
      botId: turn.botId,
      message: turn.message,
      activity: turn.activity,
      toolCalls: turn.toolCalls,
      version: turn.version,
    });
    let pending: { turn: TurnEvent; ask: number } | undefined;
    // Growth continues the turn whose live reply it extends, wherever that turn is kept, held or waiting, so a turn
    // settling or restored later brings back the grown reply, not the one its event first carried. The live reply held
    // is that turn's own message object (`inflightOf`), so identity names the turn growth extends.
    const grown = (
      turn: TurnEvent | undefined,
      before: Message,
      after: Inflight,
    ): TurnEvent | undefined =>
      turn?.message === before
        ? { ...turn, message: after.message, activity: after.activity, toolCalls: after.toolCalls }
        : turn;
    const compose = (value: SavedConversation): SavedConversation => {
      let shown = value;
      if (
        heldTurn?.botId === value.botId &&
        (compareVersions(heldTurn.version, value.version) ?? 0) > 0
      )
        shown = withTurn(value, heldTurn) ?? value;
      else heldTurn = undefined;
      return patch(shown, latestInflight);
    };
    // Failed reads in a row, and the read the latest failure set for later.
    let failures = 0,
      retry: ReturnType<typeof setTimeout> | undefined;
    const stopRetrying = () => {
      clearTimeout(retry);
      retry = undefined;
    };
    // The read that succeeded dropped the pending retry when it set out, as every read does.
    const readOk = () => {
      failures = 0;
      setReadFailedFor("");
    };
    const readFailedNow = () => {
      failures++;
      setReadFailedFor(botId);
      stopRetrying();
      retry = setTimeout(
        () => {
          retry = undefined;
          if (!live || document.visibilityState === "hidden" || navigator.onLine === false) return;
          void load();
        },
        READ_RETRY_MS[Math.min(failures, READ_RETRY_MS.length) - 1],
      );
    };
    let loading = false,
      again = false,
      more = false,
      gone = false,
      lastRead = 0,
      loadStartedAt = 0;
    // An earlier page that could not go in front of what the view holds is read again with everything after it.
    let wholeEarlier = false;
    let firstConversation = true;
    let watch: ReplyWatch = {};
    let announced = 0;
    let secureRequestIds = new Set<string>();
    const load = async () => {
      if (gone) return;
      asks++;
      if (loading) {
        again = true;
        return;
      }
      loading = true;
      loadStartedAt = Date.now();
      // This read is the retry a failed one was waiting for: its own outcome sets the next, if any.
      stopRetrying();
      const generation = navigation,
        asked = asks;
      const earlierPage = more,
        whole = wholeEarlier;
      more = false;
      wholeEarlier = false;
      if (!start && mode.current !== "follow") start = cachedStart;
      const fromStart = !!start;
      // An earlier page reads only the turns before the oldest message held, which go in front of it.
      const query: PageQuery = start
        ? earlierPage && !whole
          ? { before: start, turns: HISTORY_PAGE_TURNS }
          : { start, turns: earlierPage ? HISTORY_PAGE_TURNS : undefined }
        : earlierPage
          ? { turns: HISTORY_PAGE_TURNS * 2 }
          : firstQuery;
      try {
        // Every load asks, even for another window, so the first one uses up a link's startup read.
        // Only the latest page can take what it answers; if that read fails, read again.
        const prefetched = prefetchedFirstPage(botId);
        const joined = query === firstQuery ? prefetched : undefined;
        const result =
          (await joined?.catch(() => undefined)) ??
          (await request("GET /bots/:id/conversation", { params: { id: botId }, query }));
        if (!live) return;
        const from = versionBoot(result.version);
        // Another process than the one shown answered, and a newer read is already asked: that one decides.
        if (from && boot !== undefined && from !== boot && asked < asks) {
          if (earlierPage) more = true;
          return;
        }
        // A message was asked for meanwhile: this page is from before, and the load for it follows.
        if (generation !== navigation) {
          again = true;
          if (earlierPage) more = true;
          return;
        }
        if (query.before !== undefined && result.before === query.before) {
          const before = query.before;
          const prepend = (held: SavedConversation | null) =>
            held?.botId === botId ? prependPage(held, result, before) : undefined;
          // What the view holds no longer starts at that message, as after a turn that replaced everything: read the page whole.
          if (!prepend(current.current)) {
            wholeEarlier = more = again = true;
            return;
          }
          start = result.messages[0]?.id ?? start;
          holdPlace();
          setConversation((previous) => prepend(previous) ?? previous);
          readOk();
          setEarlier({ loading: false, failed: false });
          return;
        }
        // The latest page can slide past the cached message a reader scrolled to meanwhile.
        if (
          !fromStart &&
          mode.current !== "follow" &&
          cachedStart &&
          !result.messages.some((message) => message.id === cachedStart)
        ) {
          start = cachedStart;
          again = true;
          return;
        }
        start = result.messages[0]?.id;
        const secureRequests = (result.attention ?? []).filter(
          (request) => request.kind === "secure",
        );
        const newSecureRequest = secureRequests.find(
          (request) => !secureRequestIds.has(request.id),
        );
        secureRequestIds = new Set(secureRequests.map((request) => request.id));
        if (newSecureRequest && (firstConversation || mode.current === "follow"))
          reveal.current = newSecureRequest.id;
        const heard = watchReplies(watch, result, firstConversation);
        watch = heard.watch;
        // An unsaved reply keeps one ID across turns, so each announcement is numbered instead.
        if (heard.reply)
          setReply({ botId, id: String(++announced), text: replySnippet(heard.reply.text) });
        firstConversation = false;
        if (result !== current.current) holdPlace();
        if (target.current?.botId === botId && target.current.generation === generation)
          target.current.ready = true;
        if (from) boot = from;
        if (pending && asked >= pending.ask) {
          const waiting = pending.turn;
          pending = undefined;
          // From another process than this read's, the waiting turn is dropped. From this read's, it is held unless a turn
          // already held from this process is as new; `compose` then puts the held turn on top only when it is newer.
          const order = compareVersions(heldTurn?.version, waiting.version);
          if (versionBoot(waiting.version) === from && (order === undefined || order < 0)) {
            heldTurn = waiting;
            // Newer than this read, which holds neither its first message nor `after`: one more read, asked after it, is as new.
            if (
              (compareVersions(waiting.version, result.version) ?? 0) > 0 &&
              !withTurn(result, waiting)
            )
              again = true;
          }
          // The live reply is the last turn heard, which can be from the other process. Growth continues the held turn's.
          if (
            heldTurn &&
            versionBoot(heldTurn.version) === from &&
            versionBoot(latestInflight?.version) !== from
          )
            latestInflight = inflightOf(heldTurn);
        }
        cancelDelta();
        setConversation(compose(result));
        lastRead = Date.now();
        // Every read carries this person's draft. A reconnect's read is how a draft changed while the
        // stream was down shows at once; the draft hook applies it only if it is newer than its copy.
        if ("draft" in result)
          window.dispatchEvent(
            new CustomEvent<DraftNotice>(DRAFT_EVENT, {
              detail: { botId, revision: result.draft?.revision ?? 0, draft: result.draft },
            }),
          );
        readOk();
        if (earlierPage) setEarlier({ loading: false, failed: false });
      } catch (error) {
        if (live && error instanceof ApiError && error.code === "assistant_not_found") {
          gone = true;
          missing.current?.(botId);
        } else if (live) {
          readFailedNow();
          if (earlierPage) setEarlier({ loading: false, failed: true });
        }
      } finally {
        loading = false;
        if (again && live) {
          again = false;
          void load();
        }
      }
    };
    requestEarlier.current = () => {
      if (!live || more) return;
      more = true;
      setEarlier({ loading: true, failed: false });
      void load();
    };
    // Opens the window at a message that is not loaded, such as an older find match.
    requestStart.current = (messageId) => {
      if (!live) return;
      target.current = { botId, messageId, generation: ++navigation };
      mode.current = "free";
      start = messageId;
      void load();
    };
    requestRefresh.current = () => {
      if (!live) return;
      void load();
    };
    void load();
    // Rapid inflight-delta events in one animation frame coalesce into a single commit: the first
    // delta when no frame is pending commits immediately (0ms latency), and any subsequent deltas
    // arriving in the same frame flush together on the next frame (or synchronously on hide/turn/load).
    let deltaFrame = 0;
    let pendingDelta: Inflight | undefined;
    const cancelDelta = () => {
      if (deltaFrame) {
        cancelAnimationFrame(deltaFrame);
        deltaFrame = 0;
      }
      pendingDelta = undefined;
    };
    const flushDelta = () => {
      if (deltaFrame) {
        cancelAnimationFrame(deltaFrame);
        deltaFrame = 0;
      }
      const queued = pendingDelta;
      pendingDelta = undefined;
      if (queued && live) showInflight(queued);
    };
    const showInflight = (value: Inflight) => {
      latestInflight = value;
      holdPlace();
      setConversation((previous) =>
        previous?.botId === botId ? patch(previous, value) : previous,
      );
    };
    const showTurn = (turn: TurnEvent) => {
      cancelDelta();
      const from = versionBoot(turn.version);
      // Growth on the stream continues this reply. It shows only beside a read of its own version (`patch`).
      latestInflight = inflightOf(turn);
      // From another process than the view's, or before any read: it waits for a read asked after it. See `boot`.
      if (from && from !== boot) {
        if (pending) {
          pending.turn = turn;
          return;
        }
        void load();
        pending = { turn, ask: asks };
        return;
      }
      const held = current.current?.botId === botId ? current.current : null;
      if (!held) {
        heldTurn = turn;
        return;
      }
      if (!withTurn(held, turn)) {
        heldTurn = undefined;
        void load();
        return;
      }
      heldTurn = turn;
      holdPlace();
      setConversation((previous) => {
        if (previous?.botId !== botId) return previous;
        const placed = withTurn(previous, turn);
        return placed ? patch(placed, latestInflight) : previous;
      });
    };
    // A turn stream: the server sends each whole live reply with its turn's saved messages, versioned, so a
    // change notice's read no longer gates the reply. A server that predates it sends change notices only.
    const stream = changeStream(
      `/bots/${encodeURIComponent(botId)}/events?inflight=3&drafts=1&queue=1`,
      () => void load(),
      (value) => {
        if (!live || value.botId !== botId) return;
        cancelDelta();
        showInflight(value);
      },
      {
        // The person's own draft for this assistant has a new revision, from this or another device.
        draft: (data) =>
          window.dispatchEvent(
            new CustomEvent(DRAFT_EVENT, { detail: { botId, revision: Number(data) } }),
          ),
        queue: () => {
          if (!live) return;
          window.dispatchEvent(new CustomEvent(QUEUE_EVENT, { detail: { botId } }));
        },
        turn: (data) => {
          if (!live) return;
          let turn: TurnEvent;
          try {
            turn = JSON.parse(data) as TurnEvent;
          } catch {
            void load();
            return;
          }
          if (turn.botId === botId) showTurn(turn);
        },
      },
      (delta) => {
        if (!live || delta.botId !== botId) return true;
        // Growth that does not continue the held reply is dropped for a reload, never guessed at.
        const value = applyInflightDelta(latestInflight, delta);
        if (!value) {
          cancelDelta();
          return false;
        }
        const before = latestInflight!.message;
        latestInflight = value;
        heldTurn = grown(heldTurn, before, value);
        if (pending) pending.turn = grown(pending.turn, before, value)!;
        if (!deltaFrame) {
          showInflight(value);
          if (typeof requestAnimationFrame === "function") {
            deltaFrame = requestAnimationFrame(() => {
              deltaFrame = 0;
              const queued = pendingDelta;
              pendingDelta = undefined;
              if (queued && live) showInflight(queued);
            });
          }
        } else {
          pendingDelta = value;
        }
        return true;
      },
      {
        onHealth: (up) => reportStream(chatStream(botId), up),
        onOpen: () => {
          // Skip queuing a duplicate read when a fresh read is already in flight right alongside
          // this connect; if an earlier/prefetched read already finished before subscribing, still
          // read fresh so changes before the subscription are never missed.
          if (loading && Date.now() - loadStartedAt < 1_500) return;
          void load();
        },
      },
    );
    if (document.visibilityState !== "hidden") stream.open();
    const wake = () => {
      if (navigator.onLine === false || document.visibilityState === "hidden") return;
      stream.open();
      stream.probe?.();
      void load();
    };
    // Focus after laptop sleep without a visibility transition races a speculative challenger if
    // the open stream has already been silent for at least a ping interval.
    const focusWake = () => {
      if (navigator.onLine === false || document.visibilityState === "hidden") return;
      stream.open();
      stream.probe?.();
    };
    // The network returning, or a manual retry that reached the server, makes the stream's earlier failures
    // stale. The stream holds a signal that arrives while the page is hidden until it is shown.
    const revive = () => {
      stream.reconnect();
      stream.probe?.(true);
      if (navigator.onLine === false || document.visibilityState === "hidden") return;
      void load();
    };
    // Change notices drive updates, and this poll is their safety net: every 30 seconds while the stream is
    // down, as from a cut until its watchdog reconnects it, and every LIVE_POLL_MS while it is live. Showing
    // the page reads too: a hidden page suspended the stream, so it is not up then.
    const stopPolling = pollWhileVisible(() => {
      if (!streamUp(chatStream(botId)) || Date.now() - lastRead >= LIVE_POLL_MS) wake();
    }, CHAT_POLL_MS);
    // A new canonical session: the server's stream state for this chat followed the old one. The stream is
    // suspended, not closed, so it keeps its retry budget: the bootstrap read that named the session says
    // nothing about whether this stream's endpoint recovered. A stream that never failed reopens at once.
    rebind.current = () => {
      stream.suspend();
      if (document.visibilityState !== "hidden") stream.open();
      void load();
    };
    // A hidden page holds no stream; showing it again reloads and reopens one when its retry budget allows.
    const hide = () => {
      if (document.visibilityState === "hidden") {
        flushDelta();
        stream.suspend();
      } else {
        stream.probe?.();
      }
    };
    // An offline device holds no stream, so no zombie socket waits out its watchdog.
    const offline = () => {
      flushDelta();
      stream.suspend();
    };
    window.addEventListener("online", revive);
    window.addEventListener("offline", offline);
    window.addEventListener("focus", focusWake);
    window.addEventListener("agent-interface:reconnect", revive);
    document.addEventListener("visibilitychange", hide);
    return () => {
      live = false;
      cancelDelta();
      stopRetrying();
      requestEarlier.current = () => {};
      requestStart.current = () => {};
      requestRefresh.current = () => {};
      rebind.current = () => {};
      stopPolling();
      stream.close();
      window.removeEventListener("online", revive);
      window.removeEventListener("offline", offline);
      window.removeEventListener("focus", focusWake);
      window.removeEventListener("agent-interface:reconnect", revive);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [botId, userId]);
  // Only a change from one known session to another rebinds: a first value, or none, is not a new session.
  const bound = useRef<{ botId: string; sessionId?: string }>(undefined);
  useEffect(() => {
    const previous = bound.current;
    bound.current = { botId, sessionId };
    if (
      previous?.botId === botId &&
      previous.sessionId &&
      sessionId &&
      previous.sessionId !== sessionId
    )
      rebind.current();
  }, [botId, sessionId]);
  // Only messages with something to read count as seen, so a reply that was still
  // reasoning when the reader looked away is new once its text arrives.
  const markSeen = (messages: Message[]) => {
    seen.current = new Set(messages.filter(countsAsNew).map((message) => message.id));
  };
  const returnToPlace = () => {
    const element = scroll.current,
      held = anchor.current;
    const target = held && element ? placeElement(element, held.id) : undefined;
    if (!element || !held || !target) return;
    const shift =
      target.getBoundingClientRect().top - element.getBoundingClientRect().top - held.offset;
    if (shift) element.scrollTop += shift;
  };
  const holdPlace = () => {
    const element = scroll.current;
    anchor.current = null;
    if (!element || mode.current !== "free") return;
    const top = element.getBoundingClientRect().top;
    const target = firstMessageBelow(element, top, placeRows);
    if (target)
      anchor.current = { id: placeId(target), offset: target.getBoundingClientRect().top - top };
  };
  // The person's message a send anchored. See sendAnchor for how it is followed.
  const sentMessage = () => {
    const element = scroll.current,
      sent = sendAnchor.current;
    if (!element || !sent) return undefined;
    if (sent.id) return messageElement(element, sent.id);
    const lock = (id: string) => {
      sent.id = id;
      return messageElement(element, id);
    };
    const named = [sent.requestId, sent.messageId].filter((id): id is string => !!id);
    const own = current.current?.botId === botId ? current.current.messages : [];
    const canonical = own.find((message) => named.includes(message.id));
    if (canonical) return lock(canonical.id);
    // The echo stands in, named by the request ID, until Hermes's copy replaces it.
    const echo = sent.requestId ? messageElement(element, sent.requestId) : undefined;
    if (echo) return echo;
    // A named copy that has not arrived yet is waited for, even when another of this person's
    // messages, such as one from another device, arrives first.
    if (sent.messageId) return undefined;
    if (sent.guess && own.some((message) => message.id === sent.guess))
      return messageElement(element, sent.guess);
    // Only after the newest message known at the send, so an earlier page loaded since never counts.
    const mine = own
      .slice(own.findLastIndex((message) => sent.known.has(message.id)) + 1)
      .find(
        (message) =>
          message.role === "user" &&
          !isActivityMessage(message) &&
          !message.id.endsWith("-inflight") &&
          (message.sender ? message.sender.id === userId : true),
      );
    sent.guess = mine?.id;
    return mine ? messageElement(element, mine.id) : undefined;
  };
  // Keeps enough space at the end for the sent message to reach the top of the view. It never moves
  // what is above it, and it shrinks as the reply grows into it. Once what follows the message has
  // filled the view, the space is never reserved again for it: a request card or tool rows that
  // later fold or leave must not turn into a blank screen below the finished reply. Only content
  // growing into the space fills it. A view that shrinks, as when a phone's keyboard opens, needs
  // less space for now, and gets it back when it grows again.
  const reserveEnd = () => {
    const element = scroll.current,
      space = endSpace.current,
      sent = sentMessage(),
      anchor = sendAnchor.current;
    if (!element || !space) return;
    // What sits above the space is the content. The padding below it is not: on a phone it grows with the
    // floating composer (styles.css), and a draft growing there must not count as the reply filling the space.
    const reserve = space.offsetHeight,
      content = space.offsetTop;
    const next =
      sent && anchor?.filled !== sent
        ? endReserve({
            offset:
              sent.getBoundingClientRect().top -
              element.getBoundingClientRect().top +
              element.scrollTop,
            scrollHeight: element.scrollHeight,
            clientHeight: element.clientHeight,
            reserve,
          })
        : 0;
    if (sent && anchor && next === 0 && content > (anchor.content ?? Infinity))
      anchor.filled = sent;
    if (anchor) anchor.content = content;
    if (next !== reserve) space.style.height = next ? `${next}px` : "";
  };
  // Brings the opened message into view, a little below the top, and marks it briefly. The message
  // rail asks for a send's gap instead, and a glide when the trip is short.
  const showFound = (
    item: HTMLElement,
    mark = true,
    needle?: string,
    spot?: { gap: number; glide: boolean },
  ) => {
    const element = scroll.current!;
    // Search and saved links can point inside a collapsed run of bot messages.
    for (
      let parent = item.parentElement;
      parent && parent !== element;
      parent = parent.parentElement
    ) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    const range = needle ? matchRanges(item, needle)[0] : undefined;
    const top = range?.getBoundingClientRect?.().top ?? item.getBoundingClientRect().top;
    const shift =
      top -
      element.getBoundingClientRect().top -
      (spot?.gap ?? Math.min(120, element.clientHeight / 4));
    // As with the jump to the latest message, a long trip jumps rather than scrolling through pages.
    const glide =
      !!spot?.glide &&
      Math.abs(shift) < element.clientHeight * 3 &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (glide) element.scrollTo({ top: element.scrollTop + shift, behavior: "smooth" });
    else element.scrollTop += shift;
    mode.current = "free";
    holdPlace();
    // Until the glide's first scroll event, a layout pass holds the destination, not the starting place.
    if (glide && spot) anchor.current = { id: placeId(item), offset: spot.gap };
    if (!mark) return;
    if (found.current) {
      clearTimeout(found.current.timer);
      delete found.current.element.dataset.found;
    }
    item.dataset.found = "";
    found.current = {
      element: item,
      timer: setTimeout(() => {
        delete item.dataset.found;
        found.current = null;
      }, FOUND_MS),
    };
  };
  useEffect(
    () => () => {
      if (found.current) clearTimeout(found.current.timer);
    },
    [],
  );
  // Every layout pass places the transcript by its mode: pinned to the end, the sent message near the
  // top, or the reader's message where it was.
  const place = () => {
    const element = scroll.current;
    if (!element) return;
    reserveEnd();
    if (mode.current === "follow") element.scrollTop = element.scrollHeight;
    else if (mode.current === "anchored") {
      const sent = sentMessage();
      if (sent)
        element.scrollTop +=
          sent.getBoundingClientRect().top - element.getBoundingClientRect().top - ANCHOR_GAP;
      else element.scrollTop = element.scrollHeight;
    } else returnToPlace();
  };
  const placeLatest = useRef(place);
  placeLatest.current = place;
  const atAttentionRef = useRef(atAttention);
  atAttentionRef.current = atAttention;
  // Placement runs before paint, so an opened, grown or extended transcript never flickers.
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element || !conversation || conversation.botId !== botId) return;
    if (
      atAttentionRef.current &&
      ![
        ...element.querySelectorAll<HTMLElement>(
          '[data-attention-kind="clarify"], [data-attention-kind="approval"]',
        ),
      ].some((card) => card.id === atAttentionRef.current)
    ) {
      setAtAttention(null);
      mode.current = "follow";
    }
    const request = reveal.current;
    reveal.current = null;
    const card = request
      ? [...element.querySelectorAll<HTMLElement>(".secure-request")].find(
          (item) => item.dataset.requestId === request,
        )
      : !restored.current && !target.current
        ? element.querySelector<HTMLElement>(
            '[data-attention-kind="clarify"], [data-attention-kind="approval"]',
          )
        : undefined;
    // The message asked for opens once its own page arrived, not on a render of an older one.
    const opening =
      target.current?.botId === botId && target.current.ready
        ? target.current.messageId
        : undefined;
    const opened = opening ? messageElement(element, opening) : undefined;
    if (opening) target.current = null;
    if (opened) showFound(opened);
    else if (card) {
      element.scrollTop += card.getBoundingClientRect().top - element.getBoundingClientRect().top;
      mode.current = "free";
      holdPlace();
      setAtAttention(
        card.dataset.attentionKind === "approval" || card.dataset.attentionKind === "clarify"
          ? card.id
          : null,
      );
    } else {
      // A message that could not be found leaves the reader at the latest one.
      if (opening) mode.current = "follow";
      placeLatest.current();
    }
    restored.current = true;
    lastTop.current = element.scrollTop;
    setAtLatest(mode.current === "follow" || distanceToEnd(element) < LATEST_DISTANCE);
    if (mode.current !== "free") {
      markSeen(conversation.messages);
      setUnseen(0);
    } else {
      const last = conversation.messages.findLastIndex((message) => seen.current.has(message.id));
      setUnseen(last < 0 ? 0 : conversation.messages.slice(last + 1).filter(countsAsNew).length);
    }
  }, [conversation, botId]);
  // A reader's own input ends following or an anchor at once. Scroll events alone cannot tell the
  // reader from growth, so wheel, touch, keys and the scroll bar are heard directly.
  const intend = (intent: Intent) => {
    setAtAttention(null);
    const next = afterIntent(mode.current, intent);
    if (next === mode.current) return;
    mode.current = next;
    jumping.current = 0;
    holdPlace();
  };
  const listen = (element: HTMLElement) => {
    const input = (event: Event) => {
      const intent = scrollIntent(event as WheelEvent);
      if (intent) intend(intent);
    };
    // Keys are heard on the document, after React's handlers on the root, so a control inside the
    // transcript that took a key has already said so.
    const key = (event: KeyboardEvent) => {
      if (!(event.target instanceof Node) || !element.contains(event.target)) return;
      const intent = scrollIntent(event);
      if (!intent) return;
      const scrolls = keyScroll(event, element, intent);
      // Where the engines differ, the answer that never moves the reader back wins. A send's anchor would
      // pull a reader WebKit scrolled back to the sent message, and nothing else would notice the move, so
      // the key ends it. Following goes on: Chromium scrolled nothing, and measurePosition hears WebKit's
      // move up within a frame.
      if (scrolls === "scrolls" || (scrolls === "unknown" && mode.current === "anchored"))
        intend(intent);
    };
    // A press on the scroll bar lands on the container itself, beyond its content box.
    const press = (event: PointerEvent) => {
      if (
        event.target === element &&
        (event.offsetX > element.clientWidth || event.offsetY > element.clientHeight)
      )
        intend("drag");
    };
    const options = { passive: true };
    for (const type of ["wheel", "touchmove"]) element.addEventListener(type, input, options);
    element.ownerDocument.addEventListener("keydown", key, options);
    element.addEventListener("pointerdown", press, options);
    return () => {
      for (const type of ["wheel", "touchmove"]) element.removeEventListener(type, input);
      element.ownerDocument.removeEventListener("keydown", key);
      element.removeEventListener("pointerdown", press);
    };
  };
  const listenLatest = useRef(listen);
  listenLatest.current = listen;
  // The transcript body, observed so late images and cards keep a follower at the end.
  // A freshly shown transcript, such as on return from Today, opens at the latest message.
  const content = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const element = node.parentElement;
    if (!target.current) {
      mode.current = "follow";
      setAtLatest(true);
    }
    if (element && mode.current === "follow") element.scrollTop = element.scrollHeight;
    const stop = element ? listenLatest.current(element) : undefined;
    // Browser scroll anchoring is off, so late images above the reader are offset here too.
    const onResize = () => placeLatest.current();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(onResize);
      observer.observe(node);
      if (element) observer.observe(element);
    }
    return () => {
      observer?.disconnect();
      stop?.();
    };
  }, []);
  const jumpToLatest = useCallback(() => {
    setAtAttention(null);
    const element = scroll.current;
    mode.current = "follow";
    setAtLatest(true);
    setUnseen(0);
    if (current.current) markSeen(current.current.messages);
    if (!element) return;
    // A short trip glides; a long one jumps rather than scrolling through pages of history.
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (
      distance < element.clientHeight * 3 &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      jumping.current = Date.now() + 1000;
      element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
    } else element.scrollTop = element.scrollHeight;
  }, []);
  /**
   * Called as the person sends, with the request's ID: their new message moves near the top of
   * the view and the reply grows below it, instead of the view chasing the end.
   */
  const anchorSend = useCallback((requestId?: string) => {
    setAtAttention(null);
    jumping.current = 0;
    sendAnchor.current = {
      requestId,
      known: new Set(current.current?.messages.map((message) => message.id)),
    };
    mode.current = "anchored";
    setAtLatest(true);
    setUnseen(0);
    if (current.current) markSeen(current.current.messages);
    placeLatest.current();
  }, []);
  /** The ID Hermes gave an anchored send, from its receipt, so the anchor follows its echo there. */
  const sentAs = useCallback((requestId: string, messageId: string) => {
    if (sendAnchor.current?.requestId === requestId && !sendAnchor.current.id)
      sendAnchor.current.messageId = messageId;
  }, []);
  /** Shows a message of this conversation, loading the history window from it when it is not loaded. */
  const openMessage = useCallback((messageId: string, mark = true, needle?: string) => {
    setAtAttention(null);
    const element = scroll.current;
    const item = element ? messageElement(element, messageId) : undefined;
    if (item) {
      showFound(item, mark, needle);
      setAtLatest(distanceToEnd(element!) < LATEST_DISTANCE);
    } else requestStart.current(messageId);
  }, []);
  /**
   * Brings a loaded message to the top of the view, with the gap a send leaves, and marks it briefly,
   * as the message rail does. The reader is left there, free of the end. False when it is not on the page.
   */
  const jumpTo = useCallback((messageId: string) => {
    const element = scroll.current;
    const item = element ? messageElement(element, messageId) : undefined;
    if (!element || !item) return false;
    setAtAttention(null);
    jumping.current = 0;
    showFound(item, true, undefined, { gap: ANCHOR_GAP, glide: true });
    setAtLatest(distanceToEnd(element) < LATEST_DISTANCE);
    return true;
  }, []);
  /**
   * Opens an assistant's live conversation at a message, as a search result does. Call it with
   * the selection change; a different assistant opens there once it loads.
   */
  const openAt = useCallback(
    (id: string, messageId: string) => {
      if (id === botIdRef.current) openMessage(messageId);
      else target.current = { botId: id, messageId };
    },
    [openMessage],
  );
  const loadEarlier = useCallback(() => requestEarlier.current(), []);
  const measurePosition = () => {
    // Switching assistants empties the shared transcript, and the browser reports that
    // clamp to the top as a scroll. Only the loaded conversation's own scrolling counts.
    if (!userId || !botId || !scroll.current || !restored.current || conversation?.botId !== botId)
      return;
    const element = scroll.current;
    const top = element.scrollTop;
    const end = atTrueEnd(element);
    const latest = distanceToEnd(element) < LATEST_DISTANCE;
    if (end) jumping.current = 0;
    // Following comes back only at the true end. Moving up away from it while following,
    // as with a scroll bar the app could not hear, ends following too.
    if (mode.current !== "anchored") {
      if (end) mode.current = "follow";
      else if (
        mode.current === "follow" &&
        top < lastTop.current - 1 &&
        jumping.current < Date.now()
      )
        mode.current = "free";
    }
    lastTop.current = top;
    setAtLatest(mode.current === "follow" || latest);
    if (mode.current !== "free" || latest) {
      markSeen(conversation.messages);
      setUnseen(0);
    }
    holdPlace();
    if (positionTimer.current) clearTimeout(positionTimer.current);
    const positionBot = botId;
    const visibleMessage = latest
      ? undefined
      : firstMessageBelow(element, element.getBoundingClientRect().top + 8);
    const messageId = latest
      ? conversation.messages.at(-1)?.id
      : (visibleMessage?.dataset.sourceMessageId ?? visibleMessage?.dataset.messageId);
    // Saving the scroll position is best effort; a failure leaves the previous position in place.
    positionTimer.current = setTimeout(
      () =>
        void request("PUT /bots/:id/read-position", {
          params: { id: positionBot },
          body: { scrollTop: top, messageId },
        }).catch(() => {}),
      300,
    );
  };
  // Scrolling reports many events per frame. Placement is measured once per frame, with the
  // latest render's state, and at once before switching assistants.
  const measure = useRef(measurePosition);
  measure.current = measurePosition;
  const frame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  const persistPosition = useCallback((immediately = false) => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    if (immediately) measure.current();
    else
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        measure.current();
      });
  }, []);
  // One object while nothing in it changes, so the memoized transcript skips a keystroke in the composer.
  const hasEarlier = (conversation?.earlier ?? 0) > 0;
  const complete = conversation?.earlier === 0;
  const refresh = useCallback(() => requestRefresh.current(), []);
  const history = useMemo(
    () => ({
      earlier: hasEarlier,
      complete,
      ...earlier,
      atLatest,
      atAttention,
      unseen,
      loadEarlier,
      jumpToLatest,
      anchorSend,
      sentAs,
      openMessage,
      openAt,
      jumpTo,
      refresh,
    }),
    [
      hasEarlier,
      complete,
      earlier,
      atLatest,
      atAttention,
      unseen,
      loadEarlier,
      jumpToLatest,
      anchorSend,
      sentAs,
      openMessage,
      openAt,
      jumpTo,
      refresh,
    ],
  );
  return {
    conversation,
    setConversation,
    readFailed,
    reply,
    reviewed,
    setReviewed,
    scroll,
    endSpace,
    content,
    history,
    persistPosition,
  };
}
