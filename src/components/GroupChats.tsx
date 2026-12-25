import {
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { ApiError, openManagedStream, request } from "../client-api";
import { insertMention, matchMembers, mentionAt } from "../app/mentions";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { useStableCallback } from "../app/use-stable-callback";
import { groupSendKey } from "../app/storage";
import { GROUP_FALLBACK_POLL_MS, GROUPS_EVENT } from "../app/use-session";
import { matchCombo, shortcuts } from "../app/shortcuts";
import { matchStaticRanges, shownMessages } from "../app/find-ranges";
import { localMatches, quoteBlock } from "../app/transcript-logic";
import { messageActionClass, messageActionsClass } from "../app/ReplyActions";
import { FormMessage } from "./ui/form-message";
import type { Bootstrap, Bot, FileRef } from "../shared/types";
import {
  GROUP_LIMITS,
  type GroupEvent,
  type GroupMember,
  type GroupPage,
  type GroupState,
} from "../shared/collaboration";
import {
  assignmentText,
  groupStatus,
  memberActivity,
  scheduledPost,
} from "../shared/group-activity";
import { FileLink } from "../app/conversation/TurnDetails";
import { GroupSettings } from "./GroupSettings";
import { Shimmer } from "./Shimmer";
import { MessageMarkdown } from "./MessageMarkdown";
import { GROUP_SOLID_FILL } from "../app/bot-tint";
import { Icon } from "./Icon";
import { Avatar } from "./Avatar";
import { When } from "./When";
import { imeKey } from "../app/ime";
import { sendsOnKey, useEnterSends } from "../app/enter-key";
import { cn } from "../lib/utils";
type PendingMessage = { requestId: string; threadId: string; text: string };
type RoomView = { roomId: string; state: GroupState; page: GroupPage; partialError?: string };
type TranscriptEntry = { event: GroupEvent; previous?: GroupEvent };
type GroupComposerHandle = {
  focus: () => void;
  quote: (text: string) => void;
  clearDraft: () => void;
};
/** Maximum log pages read in one batch while opening a long room. */
const OPENING_PAGE_LIMIT = 5;
/** Within this distance of the bottom, the reader counts as at the latest message. */
const LATEST_DISTANCE = 48;
/** How long a jumped-to or found message stays highlighted. */
const FOUND_MS = 2400;
/** How long draft edits wait before flushing to localStorage. */
const DRAFT_SAVE_MS = 250;
const highlights = () =>
  typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined"
    ? CSS.highlights
    : undefined;
function saved<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}
function memberById(members: GroupMember[], id: unknown) {
  return members.find((member) => member.member_id === id);
}
function eventAuthor(event: GroupEvent, members: GroupMember[], userId: string) {
  const routine = scheduledPost(event);
  if (routine) return routine.name;
  if (event.kind === "message.user")
    return (event.sender?.id || event.actor.id) === userId
      ? "You"
      : event.sender?.name || "Household member";
  const member =
    memberById(members, event.actor.id) || memberById(members, event.payload.member_id);
  return member?.display_name || member?.profile || event.actor.id || "Assistant";
}
function eventSnippet(event: GroupEvent) {
  const text =
    typeof event.payload.text === "string"
      ? event.payload.text.replace(/\s+/g, " ").trim().slice(0, 100)
      : "";
  if (text) return text;
  const files = groupEventFiles(event.payload);
  if (files.length === 1) return files[0].name;
  if (files.length > 1) return `${files[0].name} (+${files.length - 1} more)`;
  return "Message";
}
function describeEvent(event: GroupEvent, members: GroupMember[], userId: string) {
  return `${eventAuthor(event, members, userId)}: ${eventSnippet(event)}`;
}
function renderBotAvatar(bots: Bot[], id: unknown) {
  const bot = bots.find((candidate) => candidate.id === id);
  return (
    bot && (
      <span aria-hidden="true">
        <Avatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={24} reducedMotion />
      </span>
    )
  );
}

/** Extracts valid `FileRef` entries from a group event payload, ignoring malformed shapes. */
export function groupEventFiles(payload: Record<string, unknown>): FileRef[] {
  const raw = payload.files;
  if (!Array.isArray(raw)) return [];
  const files: FileRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.id !== "string" ||
      !candidate.id ||
      typeof candidate.name !== "string" ||
      !candidate.name ||
      typeof candidate.mime !== "string"
    )
      continue;
    files.push({
      id: candidate.id,
      name: candidate.name,
      mime: candidate.mime,
      ...(typeof candidate.size === "number" && Number.isFinite(candidate.size)
        ? { size: candidate.size }
        : {}),
      ...(typeof candidate.url === "string" ? { url: candidate.url } : {}),
    });
  }
  return files;
}

interface GroupRoomViewProps {
  bootstrap: Bootstrap;
  roomId: string;
  canSend: boolean;
  reason?: string;
  onChanged: () => void;
  onArchived?: () => void;
}

/**
 * One group chat, open in the main pane. Home lists the rooms and creates them; this shows the
 * room chosen there: its messages, thread replies, approvals and stop control, and the composer.
 * `onChanged` tells home to refresh its preview when the room gets a message.
 */
export function GroupRoomView(props: GroupRoomViewProps) {
  const key = groupSendKey(props.bootstrap.user.id, props.roomId);
  return <GroupRoomViewInner key={key} {...props} />;
}

function GroupRoomViewInner({
  bootstrap,
  roomId,
  canSend,
  reason,
  onChanged,
  onArchived,
}: GroupRoomViewProps) {
  const key = groupSendKey(bootstrap.user.id, roomId);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const bubbles = bootstrap.preferences.chatStyle !== "classic";
  const [events, setEvents] = useState<GroupEvent[]>([]);
  const [more, setMore] = useState(false);
  const [pending, setPending] = useState<PendingMessage | null>(() => saved<PendingMessage>(key));
  const [threadId, setThreadId] = useState("");
  const [replyToId, setReplyToId] = useState("");
  const [filterThreadId, setFilterThreadId] = useState("");
  const [atLatest, setAtLatest] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [statusAnnouncement, setStatusAnnouncement] = useState<{ id: number; text: string } | null>(
    null,
  );
  const [foundEventId, setFoundEventId] = useState<string | null>(null);
  const [finding, setFinding] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findSelectedId, setFindSelectedId] = useState<string | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const findReturn = useRef<HTMLElement | null>(null);
  const composerRef = useRef<GroupComposerHandle | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const foundTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const scrollLatest = useRef(false);
  const pendingJumpId = useRef<string | null>(null);
  const [notice, setNotice] = useState("");
  const [partialLoadError, setPartialLoadError] = useState("");
  // Another member made one of its assistants personal, so the group left this person's list.
  const [gone, setGone] = useState(false);
  const action = useAction();
  const { busy, error, setError } = action;
  const scope = useRef(key);
  const changed = useRef(onChanged);
  useInsertionEffect(() => {
    scope.current = key;
    changed.current = onChanged;
  });
  // The room log is read from a cursor, so each check adds only newer events to what is shown.
  const cursor = useRef(0);
  const announce = useCallback(
    (text: string) => setStatusAnnouncement((previous) => ({ id: (previous?.id ?? 0) + 1, text })),
    [],
  );
  useEffect(
    () => () => {
      clearTimeout(copyTimer.current);
      clearTimeout(foundTimer.current);
    },
    [],
  );
  // The event stream announces new room events and reloads on reconnect; this slow poll only covers a missed notice.
  const room = useResource<RoomView>(
    roomId && !gone ? `/groups/${encodeURIComponent(roomId)}` : null,
    {
      pollMs: GROUP_FALLBACK_POLL_MS,
      load: async (_path, signal) => {
        const targetRoomId = roomId;
        const startCursor = cursor.current;
        const first = await request("GET /groups/:roomId/log", {
          params: { roomId: targetRoomId },
          query: { since: startCursor, state: "1" },
          signal,
        });
        let latestState = first.state;
        if (!latestState) throw new Error("Missing room state.");
        let combinedEvents = first.events;
        let latestCursor = first.cursor;
        let latestSeq = first.latest_seq;
        let hasMore = first.has_more;
        let partialError = "";
        if (startCursor === 0 && hasMore) {
          for (let pageCount = 1; pageCount < OPENING_PAGE_LIMIT && hasMore; pageCount++) {
            if (signal.aborted) break;
            try {
              const next = await request("GET /groups/:roomId/log", {
                params: { roomId: targetRoomId },
                query: { since: latestCursor, state: "1" },
                signal,
              });
              if (signal.aborted) break;
              if (next.state) latestState = next.state;
              combinedEvents = [...combinedEvents, ...next.events];
              const advanced = next.cursor > latestCursor;
              latestCursor = next.cursor;
              latestSeq = next.latest_seq;
              hasMore = next.has_more;
              if (!advanced) break;
            } catch (cause) {
              if (signal.aborted) throw cause;
              partialError =
                cause instanceof Error ? cause.message : "Could not load more messages.";
              hasMore = true;
              break;
            }
          }
        }
        return {
          roomId: targetRoomId,
          state: latestState,
          page: {
            events: combinedEvents,
            cursor: latestCursor,
            latest_seq: latestSeq,
            has_more: hasMore,
          },
          partialError,
        };
      },
      onData: ({ roomId: loadedRoomId, state: loadedState, page, partialError }) => {
        if (loadedRoomId !== roomId) return;
        setPartialLoadError(partialError ?? "");
        // Measure before appending so a reader above the bottom stays put.
        const view = scroller.current;
        const previousCursor = cursor.current;
        const incomingMessages = page.events.filter(
          (event) =>
            event.seq > previousCursor && ["message.user", "message.member"].includes(event.kind),
        );
        const newMessage = incomingMessages.length > 0;
        const nearEnd =
          !view || view.scrollHeight - view.clientHeight - view.scrollTop < LATEST_DISTANCE;
        if (newMessage && view && (previousCursor === 0 || (!more && !page.has_more && nearEnd))) {
          scrollLatest.current = true;
          setAtLatest(true);
          setUnseen(0);
        } else if (previousCursor > 0 && newMessage && view && !nearEnd) {
          setAtLatest(false);
          setUnseen((count) => count + incomingMessages.length);
        }
        if (previousCursor > 0 && incomingMessages.length > 0) {
          const replies = incomingMessages.filter(
            (event) =>
              !(
                event.kind === "message.user" &&
                (event.sender?.id || event.actor.id) === bootstrap.user.id
              ),
          );
          if (replies.length > 0) {
            const names = [
              ...new Set(
                replies.map((event) =>
                  eventAuthor(event, loadedState.room.members, bootstrap.user.id),
                ),
              ),
            ];
            const who =
              names.length === 1
                ? names[0]!
                : names.length === 2
                  ? `${names[0]} and ${names[1]}`
                  : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
            announce(`${who} replied`);
          }
        }
        cursor.current = page.cursor;
        if (newMessage) changed.current();
        setEvents((current) =>
          [
            ...new Map(
              [...current, ...page.events].map((event) => [event.event_id, event]),
            ).values(),
          ].sort((a, b) => a.seq - b.seq),
        );
        setMore(page.has_more);
      },
      errorMessage: (cause) => {
        if (!(cause instanceof ApiError && cause.status === 404)) return (cause as Error).message;
        // Its name, members and transcript go at once, whether or not home's list refreshes.
        setGone(true);
        setEvents([]);
        setNotice("That group chat is no longer available to you.");
        changed.current();
        return "";
      },
    },
  );
  const state = room.data?.state ?? null;
  // While a room is open, its stream asks the server to watch it, and a `group` notice names new events.
  const reloadRoom = useRef(room.reload);
  useInsertionEffect(() => {
    reloadRoom.current = room.reload;
  });
  useEffect(() => {
    if (!roomId) return;
    // Notices that arrive while the room loads share one more load after it, instead of each
    // restarting it. This room's own reload does nothing once another room is open.
    const reload = reloadRoom.current;
    const controller = new AbortController();
    let loading = false,
      again = false;
    const refresh = () => {
      if (controller.signal.aborted) return;
      if (loading) {
        again = true;
        return;
      }
      loading = true;
      void reload().finally(() => {
        loading = false;
        if (!controller.signal.aborted && again) {
          again = false;
          refresh();
        }
      });
    };
    const stream = openManagedStream({
      path: `/events?group=${encodeURIComponent(roomId)}`,
      onChange: refresh,
      named: {
        // Every notice counts, even one at the cursor: the server also announces driver status
        // changes, such as a new pending approval, that add no event.
        group: (data) => {
          try {
            if ((JSON.parse(data) as { roomId?: string }).roomId === roomId) refresh();
          } catch {
            refresh();
          }
        },
      },
    });
    // The household stream's catalog notice also covers this room leaving the person's list, which ends
    // this stream without a notice of its own.
    window.addEventListener(GROUPS_EVENT, refresh);
    return () => {
      controller.abort();
      stream.close();
      window.removeEventListener(GROUPS_EVENT, refresh);
    };
  }, [roomId]);
  const send = (draftText: string) => {
    const input = pending || {
      requestId: crypto.randomUUID(),
      threadId: threadId || filterThreadId || crypto.randomUUID(),
      text: draftText.trim(),
    };
    const attemptKey = key;
    return action.run(
      async () => {
        try {
          localStorage.setItem(attemptKey, JSON.stringify(input));
        } catch {
          /* Restricted or full storage must not block sending with the in-memory id. */
        }
        setPending(input);
        const response = await request("POST /groups/:roomId/messages", {
          params: { roomId },
          body: input,
        });
        if (response.accepted !== true) throw new Error("WildBots did not confirm this message.");
        try {
          localStorage.removeItem(attemptKey);
          localStorage.removeItem(`${attemptKey}:draft`);
        } catch {
          /* Ignore storage errors after delivery succeeded. */
        }
        if (scope.current === attemptKey) {
          setPending(null);
          composerRef.current?.clearDraft();
          setThreadId("");
          setReplyToId("");
          scrollLatest.current = true;
          await room.reload();
        }
      },
      {
        onError: (cause) =>
          scope.current === attemptKey
            ? `${(cause as Error).message} The message may have arrived. Retry the same saved message to check, without sending a duplicate.`
            : null,
      },
    );
  };
  // The room may change or leave the list while this runs. Its reload is then inert, and its error is not shown on another room.
  const act = (runAction: () => Promise<unknown>) => {
    const attemptKey = key;
    return action.run(
      async () => {
        await runAction();
        await room.reload();
      },
      { onError: (cause) => (scope.current === attemptKey ? (cause as Error).message : null) },
    );
  };
  const writable = canSend && bootstrap.connection.connected;
  const members = useMemo(() => state?.room.members ?? [], [state?.room.members]);
  const messages = useMemo(
    () =>
      events.filter((event) => event.kind === "message.user" || event.kind === "message.member"),
    [events],
  );
  // The first loaded message is context for the thread, not a claimed parent ID.
  const threadRoots = useMemo(() => {
    const roots = new Map<string, GroupEvent>();
    for (const event of messages)
      if (typeof event.payload.thread_id === "string" && !roots.has(event.payload.thread_id))
        roots.set(event.payload.thread_id, event);
    return roots;
  }, [messages]);
  const threadCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const event of messages)
      if (typeof event.payload.thread_id === "string")
        counts.set(event.payload.thread_id, (counts.get(event.payload.thread_id) ?? 0) + 1);
    return counts;
  }, [messages]);
  // Messages, with the lead's hand-offs and system notices between them. Each message knows the one before it, for thread runs.
  const transcript = useMemo<TranscriptEntry[]>(() => {
    const entries: TranscriptEntry[] = [];
    let previousMessage: GroupEvent | undefined;
    for (const event of events) {
      if (filterThreadId && event.payload.thread_id !== filterThreadId) continue;
      if (event.kind === "room.assignment" || event.kind === "room.notice") entries.push({ event });
      else if (event.kind === "message.user" || event.kind === "message.member") {
        entries.push({ event, previous: previousMessage });
        previousMessage = event;
      }
    }
    return entries;
  }, [events, filterThreadId]);
  const replyingTo =
    messages.find((event) => event.event_id === replyToId) || threadRoots.get(threadId);
  const filterRoot = filterThreadId ? threadRoots.get(filterThreadId) : undefined;
  const replyingToLabel = replyingTo ? describeEvent(replyingTo, members, bootstrap.user.id) : "";
  const handleSend = useStableCallback((draftText: string) => {
    void send(draftText);
  });
  const handleNewTopic = useStableCallback(() => {
    setThreadId("");
    setReplyToId("");
    composerRef.current?.focus();
  });
  const handleDiscardPending = useStableCallback(() => {
    try {
      localStorage.removeItem(key);
    } catch {
      /* Ignore unavailable storage. */
    }
    setPending(null);
    setError("");
  });
  const handleStorageError = useStableCallback((message: string) => {
    setError(message);
  });
  const scrollEventIntoView = useCallback((eventId: string, highlight = true) => {
    const view = scroller.current;
    if (!view) return false;
    const target = [...view.querySelectorAll<HTMLElement>("[data-event-id]")].find(
      (element) => element.dataset.eventId === eventId,
    );
    if (!target) return false;
    const reduced =
      typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView?.({ block: "center", behavior: reduced ? "auto" : "smooth" });
    if (highlight) {
      setFoundEventId(null);
      // Force re-trigger if highlighting the same element twice in a row.
      requestAnimationFrame(() => setFoundEventId(eventId));
      clearTimeout(foundTimer.current);
      foundTimer.current = setTimeout(() => setFoundEventId(null), FOUND_MS);
    }
    return true;
  }, []);
  const jumpToEvent = useCallback(
    (eventId: string, highlight = true) => {
      if (!scrollEventIntoView(eventId, highlight)) {
        // Target might be hidden by an active thread filter; clear filter and scroll once rendered.
        pendingJumpId.current = eventId;
        setFilterThreadId("");
      }
    },
    [scrollEventIntoView],
  );
  useLayoutEffect(() => {
    const id = pendingJumpId.current;
    if (!id) return;
    pendingJumpId.current = null;
    scrollEventIntoView(id, true);
  }, [filterThreadId, events, scrollEventIntoView]);
  const jumpToLatest = useCallback(() => {
    const view = scroller.current;
    setAtLatest(true);
    setUnseen(0);
    if (!view) return;
    const distance = view.scrollHeight - view.scrollTop - view.clientHeight;
    const reduced =
      typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (distance < view.clientHeight * 3 && !reduced && typeof view.scrollTo === "function") {
      view.scrollTo({ top: view.scrollHeight, behavior: "smooth" });
    } else {
      view.scrollTop = view.scrollHeight;
    }
    view.focus({ preventScroll: true });
  }, []);
  const handleScroll = useCallback(() => {
    const view = scroller.current;
    if (!view) return;
    const distance = view.scrollHeight - view.clientHeight - view.scrollTop;
    const latest = distance < LATEST_DISTANCE;
    setAtLatest(latest);
    if (latest) setUnseen(0);
  }, []);
  const copyMessage = useCallback(
    async (eventId: string, text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        setCopiedId(eventId);
        announce("Copied");
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopiedId(null), 2000);
      } catch {
        announce("Couldn't copy. Select the message and copy it manually.");
      }
    },
    [announce],
  );
  const handleCopy = useStableCallback((eventId: string, text: string) => {
    void copyMessage(eventId, text);
  });
  const handleQuote = useStableCallback((text: string) => {
    if (busy || !!pending || !writable) return;
    composerRef.current?.quote(text);
  });
  const handleReplyInThread = useStableCallback((targetThreadId: string, eventId: string) => {
    setThreadId(targetThreadId);
    setReplyToId(eventId);
    composerRef.current?.focus();
  });
  const handleOpenThread = useStableCallback((eventThreadId: string) => {
    setFilterThreadId((current) => (current === eventThreadId ? "" : eventThreadId));
  });
  const composerDisabled = busy || !!pending || !writable;
  const openFind = useCallback(() => {
    const existing = findInput.current;
    if (existing) {
      existing.focus();
      existing.select();
      return;
    }
    findReturn.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFinding(true);
  }, []);
  const closeFind = useCallback(() => {
    setFinding(false);
    setFindQuery("");
    setFindSelectedId(null);
    const back = findReturn.current;
    findReturn.current = null;
    (back?.isConnected ? back : scroller.current)?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!finding) return;
    findInput.current?.focus();
    findInput.current?.select();
  }, [finding]);
  // Cmd/Ctrl+F opens in-group Find; wildbots:jump-latest jumps to latest from keyboard shortcut.
  useEffect(() => {
    if (!state || gone) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !matchCombo(event, shortcuts.find)) return;
      const view = scroller.current;
      if (!view || view.closest("[inert]") || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      openFind();
    };
    const onFindRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ roomId?: string }>).detail;
      if (detail?.roomId && detail.roomId !== roomId) return;
      openFind();
    };
    const onJumpLatest = (event: Event) => {
      const detail = (event as CustomEvent<{ roomId?: string }>).detail;
      if (detail?.roomId && detail.roomId !== roomId) return;
      jumpToLatest();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("wildbots:find", onFindRequest);
    window.addEventListener("wildbots:jump-latest", onJumpLatest);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("wildbots:find", onFindRequest);
      window.removeEventListener("wildbots:jump-latest", onJumpLatest);
    };
  }, [state, gone, roomId, openFind, jumpToLatest]);
  const findNeedle = findQuery.trim().toLocaleLowerCase();
  const [findResult, setFindResult] = useState<{ needle: string; ids: string[] }>({
    needle: "",
    ids: [],
  });
  // Matches the words as they read on screen, as Find in a direct chat does, plus file names.
  useEffect(() => {
    if (!findNeedle) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      const view = scroller.current;
      if (controller.signal.aborted || !view) return;
      const rendered = new Map(shownMessages(view).map((message) => [message.id, message.text]));
      const shown = messages.map((event) => ({
        id: event.event_id,
        text: [
          rendered.get(event.event_id) ?? "",
          ...groupEventFiles(event.payload).map((file) => file.name),
        ].join("\n"),
      }));
      setFindResult({
        needle: findNeedle,
        ids: localMatches(shown, findNeedle).map((match) => match.messageId),
      });
    });
    return () => {
      controller.abort();
    };
  }, [messages, transcript, findNeedle]);
  const findMatches = useMemo(() => {
    if (findResult.needle !== findNeedle) return [];
    const found = new Set(findResult.ids);
    return messages.filter((event) => found.has(event.event_id));
  }, [messages, findResult, findNeedle]);
  const findChosenIndex = findSelectedId
    ? findMatches.findIndex((event) => event.event_id === findSelectedId)
    : -1;
  const findIndex = findChosenIndex >= 0 ? findChosenIndex : findMatches.length - 1;
  const currentFindMatch = findMatches[findIndex];
  if (finding && currentFindMatch && findChosenIndex < 0) {
    setFindSelectedId(currentFindMatch.event_id);
  }
  useEffect(() => {
    if (!finding || !currentFindMatch || !findNeedle) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) jumpToEvent(currentFindMatch.event_id, true);
    });
    return () => {
      controller.abort();
    };
  }, [finding, currentFindMatch, findNeedle, jumpToEvent]);
  useEffect(() => {
    const registry = highlights(),
      container = scroller.current;
    if (!finding || !registry || !container || !findNeedle) return;
    const ranges = (id: string) => {
      const item = container.querySelector<HTMLElement>(`[data-event-id="${CSS.escape(id)}"]`);
      return item ? matchStaticRanges(item, findNeedle) : [];
    };
    registry.set("find-match", new Highlight(...findMatches.flatMap((m) => ranges(m.event_id))));
    if (currentFindMatch)
      registry.set("find-current", new Highlight(...ranges(currentFindMatch.event_id)));
    return () => {
      registry.delete("find-match");
      registry.delete("find-current");
    };
  }, [finding, findMatches, currentFindMatch, findNeedle]);
  const stepFind = (delta: number) => {
    if (!findMatches.length) return;
    const next = findMatches[(findIndex + delta + findMatches.length) % findMatches.length];
    setFindSelectedId(next.event_id);
    jumpToEvent(next.event_id, true);
  };
  const findStatus =
    !findNeedle || findResult.needle !== findNeedle
      ? ""
      : findMatches.length
        ? `${findIndex + 1} of ${findMatches.length}`
        : "No matches";

  const status = groupStatus(state?.driver_status, state?.context, members);
  // Who is working right now. Advanced adds each one's tool and round.
  const working = memberActivity(
    state?.driver_status,
    members,
    bootstrap.preferences.presentation === "advanced",
  );
  const context = state?.context;
  const settingsSaved = () => {
    setSettingsOpen(false);
    void room.reload();
  };
  useLayoutEffect(() => {
    const view = scroller.current;
    if (!scrollLatest.current || !view) return;
    scrollLatest.current = false;
    view.scrollTop = view.scrollHeight;
  }, [events, state]);
  const loadError = room.error || partialLoadError;
  const notes = (
    <div className="group-notes flow-root">
      {loadError && (
        <FormMessage tone="error">
          {loadError} <button onClick={() => void room.reload()}>Retry</button>
        </FormMessage>
      )}
      {error && <FormMessage tone="error">{error}</FormMessage>}
      {notice && (
        <p className="capability-note" role="status">
          {notice}
        </p>
      )}
      {reason && !canSend && !gone && <p className="capability-note">{reason}</p>}
    </div>
  );
  return (
    <div
      className={cn(
        "group-panel relative flex min-h-0 flex-1 flex-col overflow-hidden",
        bubbles && "group-bubbles",
      )}
      style={bubbles ? { ["--solid-fill" as string]: GROUP_SOLID_FILL } : undefined}
    >
      <span className="sr-only" role="status">
        {statusAnnouncement && <span key={statusAnnouncement.id}>{statusAnnouncement.text}</span>}
      </span>
      {gone && <div className="p-6 phone:p-4">{notes}</div>}
      {!gone && (
        <>
          <div className="transcript-frame relative flex min-h-0 flex-1 flex-col" ref={frame}>
            {finding && state && (
              <div
                className="find-bar group-find-bar absolute top-2.5 right-[max(16px,calc((100%-860px)/2))] z-[3] flex w-[min(420px,calc(100%-32px))] items-center gap-1 rounded-xl border border-line bg-raised py-1 pr-1 pl-3 text-muted-text shadow-[0_8px_26px_rgb(0_0_0/12%)] focus-within:border-brand phone:right-2 phone:left-2 phone:z-[5] phone:w-auto"
                role="search"
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !imeKey(event.nativeEvent)) {
                    event.preventDefault();
                    closeFind();
                  }
                }}
              >
                <Icon name="search" size={16} />
                <input
                  ref={findInput}
                  type="search"
                  className="min-w-0 flex-1 border-0 bg-transparent px-1 py-2 text-ink focus-visible:outline-none [&::-webkit-search-cancel-button]:appearance-none"
                  aria-label="Find in group chat"
                  placeholder="Find in group chat"
                  value={findQuery}
                  enterKeyHint="search"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setFindQuery(event.target.value);
                    setFindSelectedId(null);
                    // Find searches what is shown, so show every thread.
                    if (event.target.value.trim()) setFilterThreadId("");
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || imeKey(event.nativeEvent)) return;
                    event.preventDefault();
                    stepFind(event.shiftKey ? 1 : -1);
                  }}
                />
                <span
                  className="find-count shrink-0 text-xs whitespace-nowrap tabular-nums"
                  role="status"
                >
                  {findStatus}
                </span>
                <button
                  type="button"
                  className="icon-button h-[34px] w-[34px] rounded-lg coarse:h-[44px] coarse:w-[44px]"
                  aria-label="Older match"
                  title="Older match (Enter)"
                  disabled={!findMatches.length}
                  onClick={() => stepFind(-1)}
                >
                  <Icon name="up" size={16} />
                </button>
                <button
                  type="button"
                  className="icon-button h-[34px] w-[34px] rounded-lg coarse:h-[44px] coarse:w-[44px]"
                  aria-label="Newer match"
                  title="Newer match (Shift+Enter)"
                  disabled={!findMatches.length}
                  onClick={() => stepFind(1)}
                >
                  <Icon name="down" size={16} />
                </button>
                <button
                  type="button"
                  className="icon-button h-[34px] w-[34px] rounded-lg coarse:h-[44px] coarse:w-[44px]"
                  aria-label="Close find"
                  title="Close (Escape)"
                  onClick={closeFind}
                >
                  <Icon name="close" size={16} />
                </button>
              </div>
            )}
            <div
              className="group-transcript transcript relative min-h-0 flex-1 overflow-auto overscroll-contain [padding:24px_clamp(16px,4vw,48px)] phone:p-[16px] [&_.approval-card_.actions]:mb-0"
              ref={scroller}
              onScroll={handleScroll}
              role="region"
              aria-label="Group conversation"
              tabIndex={0}
              data-find-highlights={finding && state ? "" : undefined}
            >
              <div className="mx-auto w-full max-w-[860px] [&_button:not(.send-button):not(.icon-button):not(.group-action-button)]:px-3 [&_button:not(.send-button):not(.icon-button):not(.group-action-button)]:py-[7px] [&_button:not(.send-button):not(.icon-button):not(.group-action-button)]:text-[0.8125rem]">
                {notes}
                {state ? (
                  <>
                    <div className="group-heading flex items-start justify-between gap-3 border-b border-line pb-3 phone:flex-col [&_button]:flex [&_button]:shrink-0 [&_button]:items-center [&_button]:gap-1.5 [&_h3]:m-0 [&_h3]:mb-1 [&_p]:m-0 [&_p]:text-[0.8125rem]">
                      <div>
                        <p className="muted">
                          {state.room.members
                            .map(
                              (member) =>
                                `${member.display_name || member.profile} (@${member.handle})`,
                            )
                            .join(" · ")}
                        </p>
                        {context?.purpose && (
                          <p className="group-purpose mt-1.5 text-ink [overflow-wrap:anywhere]">
                            {context.purpose}
                          </p>
                        )}
                      </div>
                      <div className="group-heading-actions flex flex-wrap justify-end gap-2 phone:justify-start phone:[&_button]:min-h-[44px]">
                        <button type="button" onClick={openFind} aria-label="Find in group chat">
                          <Icon name="search" size={14} /> Find
                        </button>
                        {context && (
                          <button type="button" onClick={() => setSettingsOpen(true)}>
                            <Icon name="gear" size={14} /> Group settings
                          </button>
                        )}
                        {state.driver_status?.working && (
                          <button
                            type="button"
                            disabled={busy || !writable}
                            onClick={() =>
                              void act(() =>
                                request("POST /groups/:roomId/stop", {
                                  params: { roomId },
                                  body: { requestId: crypto.randomUUID() },
                                }),
                              )
                            }
                          >
                            <Icon name="stop" size={14} /> Stop discussion
                          </button>
                        )}
                      </div>
                    </div>
                    {filterThreadId && (
                      <div
                        className="group-thread-filter my-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand/30 bg-accent-soft px-3.5 py-2 text-[0.8125rem] text-ink"
                        role="status"
                      >
                        <span className="min-w-0 flex-1 truncate">
                          <strong>Showing thread</strong>
                          {filterRoot
                            ? ` · ${describeEvent(filterRoot, members, bootstrap.user.id)}`
                            : ""}
                        </span>
                        <button
                          type="button"
                          className="shrink-0 whitespace-nowrap !border-0 !px-2 !py-1 text-[0.8125rem] font-semibold text-brand"
                          onClick={() => setFilterThreadId("")}
                        >
                          Show all messages
                        </button>
                      </div>
                    )}
                    <GroupTranscript
                      transcript={transcript}
                      members={members}
                      bots={bootstrap.bots}
                      userId={bootstrap.user.id}
                      bubbles={bubbles}
                      threadRoots={threadRoots}
                      threadCounts={threadCounts}
                      replyToId={replyToId}
                      filterThreadId={filterThreadId}
                      foundEventId={foundEventId}
                      copiedId={copiedId}
                      composerDisabled={composerDisabled}
                      onCopy={handleCopy}
                      onQuote={handleQuote}
                      onReplyInThread={handleReplyInThread}
                      onOpenThread={handleOpenThread}
                      onJumpToEvent={jumpToEvent}
                    />
                    {more && (
                      <button className="group-more mt-3" onClick={() => void room.reload()}>
                        Load more messages
                      </button>
                    )}
                    {!messages.length && (
                      <p className="muted">
                        Start a discussion. Use @handle to address an assistant.
                      </p>
                    )}
                    {working.length > 0 && (
                      <div role="status" className="state-working">
                        <ul
                          className="group-activity mt-4 mb-0 flex list-none flex-col gap-2 p-0 [&_li]:flex [&_li]:items-center [&_li]:gap-2.5 [&_li>span:last-child]:flex [&_li>span:last-child]:min-w-0 [&_li>span:last-child]:flex-col [&_small]:text-xs [&_small]:text-muted-text"
                          aria-label="Who is working"
                        >
                          {working.map((line) => (
                            <li key={line.memberId}>
                              {renderBotAvatar(bootstrap.bots, line.memberId)}
                              <span>
                                <Shimmer text={line.sentence} />
                                {line.round && <small>{line.round}</small>}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                ) : (
                  !room.error && (
                    <p role="status" className="muted">
                      Opening group conversation…
                    </p>
                  )
                )}
              </div>
            </div>
            {state && !atLatest && (
              <button
                type="button"
                className={cn(
                  "jump-latest absolute bottom-3.5 left-1/2 z-[2] inline-flex min-h-10 -translate-x-1/2 items-center gap-[7px] rounded-full py-2 pr-4 pl-[13px] text-[0.8125rem] font-semibold active:enabled:translate-y-px",
                  unseen
                    ? "has-new border-brand bg-brand text-surface hover:enabled:bg-brand"
                    : "bg-raised text-ink hover:enabled:bg-accent-soft",
                )}
                onClick={jumpToLatest}
              >
                <Icon name="latest" size={16} />
                {unseen
                  ? `${unseen} new ${unseen === 1 ? "message" : "messages"}`
                  : "Jump to latest"}
              </button>
            )}
          </div>
          {state && (
            <GroupComposer
              handleRef={composerRef}
              storageKey={key}
              members={members}
              pending={pending}
              busy={busy}
              writable={writable}
              status={status}
              threadId={threadId}
              replyingToLabel={replyingToLabel}
              onSend={handleSend}
              onNewTopic={handleNewTopic}
              onDiscardPending={handleDiscardPending}
              onStorageError={handleStorageError}
              onAnnounce={announce}
            />
          )}
        </>
      )}
      {settingsOpen && state && context && (
        <GroupSettings
          roomId={roomId}
          name={state.room.name}
          members={members}
          availableBots={bootstrap.bots}
          maxRounds={state.driver_status?.max_rounds ?? GROUP_LIMITS.defaultMaxRounds}
          context={context}
          writable={bootstrap.connection.connected}
          onClose={() => setSettingsOpen(false)}
          onSaved={settingsSaved}
          onArchived={() => {
            setSettingsOpen(false);
            onArchived?.();
          }}
        />
      )}
    </div>
  );
}

interface GroupTranscriptProps {
  transcript: TranscriptEntry[];
  members: GroupMember[];
  bots: Bot[];
  userId: string;
  bubbles: boolean;
  threadRoots: Map<string, GroupEvent>;
  threadCounts: Map<string, number>;
  replyToId: string;
  filterThreadId: string;
  foundEventId: string | null;
  copiedId: string | null;
  composerDisabled: boolean;
  onCopy: (eventId: string, text: string) => void;
  onQuote: (text: string) => void;
  onReplyInThread: (threadId: string, eventId: string) => void;
  onOpenThread: (threadId: string) => void;
  onJumpToEvent: (eventId: string) => void;
}

const GroupTranscript = memo(function GroupTranscript({
  transcript,
  members,
  bots,
  userId,
  bubbles,
  threadRoots,
  threadCounts,
  replyToId,
  filterThreadId,
  foundEventId,
  copiedId,
  composerDisabled,
  onCopy,
  onQuote,
  onReplyInThread,
  onOpenThread,
  onJumpToEvent,
}: GroupTranscriptProps) {
  return (
    <>
      {transcript.map(({ event, previous }, index) => {
        if (event.kind === "room.notice") {
          const noticeText =
            typeof event.payload.text === "string" ? event.payload.text.trim() : "";
          return noticeText ? (
            <p
              className="group-assignment group-notice mx-3 my-2 text-[0.8125rem] text-message-meta"
              key={event.event_id}
            >
              {noticeText}
            </p>
          ) : null;
        }
        const handoff = assignmentText(event, members);
        if (handoff !== null)
          return (
            <p
              className="group-assignment mx-3 my-2 text-[0.8125rem] text-message-meta"
              key={event.event_id}
            >
              {handoff}
            </p>
          );
        const eventThreadId =
          typeof event.payload.thread_id === "string" ? event.payload.thread_id : undefined;
        const root = eventThreadId ? threadRoots.get(eventThreadId) : undefined;
        const inThread = root && root.event_id !== event.event_id;
        const member =
          memberById(members, event.actor.id) || memberById(members, event.payload.member_id);
        const routine = scheduledPost(event);
        const own =
          event.kind === "message.user" && (event.sender?.id || event.actor.id) === userId;
        const text = typeof event.payload.text === "string" ? event.payload.text : "";
        const files = groupEventFiles(event.payload);
        const selected = replyToId === event.event_id;
        const isFiltered = !!eventThreadId && filterThreadId === eventThreadId;
        const hasThreadReplies = !!eventThreadId && (threadCounts.get(eventThreadId) ?? 0) > 1;
        const isAssistant = event.kind === "message.member";
        const copied = copiedId === event.event_id;
        const label = describeEvent(event, members, userId);
        return (
          <article
            className={cn(
              "group-message rounded-lg border-b border-line px-[12px] py-[16px] data-[found]:rounded-xl data-[found]:motion-safe:animate-[message-found_2.4s_ease-out] data-[found]:motion-reduce:outline-3 data-[found]:motion-reduce:outline-brand data-[found]:motion-reduce:outline-offset-4",
              bubbles && "border-b-0 py-[10px]",
              own && "own",
              own && (!bubbles || selected) && "bg-user",
              own && bubbles && !selected && "bg-none",
              selected &&
                "selected bg-accent-soft shadow-[inset_3px_0_var(--accent)] outline-1 outline-brand",
              own &&
                bubbles &&
                "[&_.reply-bubbles]:items-end [&_.reply-bubbles>.reply-bubble]:rounded-[18px] [&_.reply-bubbles>.reply-bubble]:bg-user [&_.reply-bubbles>.reply-bubble:not(:first-child)]:rounded-se-lg [&_.reply-bubbles>.reply-bubble:not(:last-child)]:rounded-ee-lg [&_.reply-bubbles>.reply-bubble:last-child]:rounded-ee-[4px] [.conversation-panel[data-own-bubble='solid']_&_.reply-bubble]:[--accent:#fff] [.conversation-panel[data-own-bubble='solid']_&_.reply-bubble]:bg-[var(--solid-fill)] [.conversation-panel[data-own-bubble='solid']_&_.reply-bubble]:text-white [.conversation-panel[data-own-bubble='solid']_&_.reply-bubble_:not(pre)>code]:bg-black/22 [.conversation-panel[data-own-bubble='solid']_&_.reply-bubble_blockquote]:border-l-[color-mix(in_srgb,#fff_75%,transparent)] [.conversation-panel[data-own-bubble='solid']_&_.reply-bubble_blockquote]:text-inherit",
            )}
            key={event.event_id}
            data-event-id={event.event_id}
            data-message-id={event.event_id}
            data-settled={index < transcript.length - 10 ? "" : undefined}
            data-found={foundEventId === event.event_id ? "" : undefined}
          >
            <div
              className={cn(
                "message-attribution flex justify-between gap-3 text-sm text-ink [&_time]:text-xs [&_time]:font-normal [&_time]:text-muted-text",
                bubbles && "mb-1.5 justify-start",
                bubbles && own && "justify-end",
              )}
            >
              <span className="group-speaker flex min-w-0 items-center gap-2">
                {isAssistant && renderBotAvatar(bots, member?.member_id)}
                <strong>{eventAuthor(event, members, userId)}</strong>
                {routine && (
                  <span className="group-routine-tag rounded-full border border-line px-2 py-0 text-xs font-semibold text-muted-text">
                    {routine.failed ? "Routine failed" : "Routine"}
                  </span>
                )}
              </span>
              <When value={event.created_at * 1000} />
            </div>
            {inThread && previous?.payload.thread_id !== event.payload.thread_id && (
              <div
                className={cn(
                  "group-thread-header mb-1.5 flex flex-wrap items-center gap-2",
                  bubbles && own && "justify-end",
                )}
              >
                <button
                  type="button"
                  className="group-thread-context group-action-button cursor-pointer !border-0 !border-l-2 !border-l-brand !bg-transparent !py-0.5 !pr-1 !pl-2.5 text-left text-[0.8125rem] text-message-meta hover:enabled:text-ink coarse:min-h-[44px]"
                  onClick={() => onJumpToEvent(root.event_id)}
                >
                  In thread with {describeEvent(root, members, userId)}
                </button>
                {eventThreadId && (
                  <button
                    type="button"
                    className="group-thread-filter-pill group-action-button rounded-full border border-line bg-raised px-2.5 py-0.5 text-xs text-muted-text hover:enabled:border-brand hover:enabled:text-ink coarse:min-h-[44px]"
                    aria-pressed={isFiltered}
                    onClick={() => onOpenThread(eventThreadId)}
                  >
                    {isFiltered ? "Show all" : "Filter to thread"}
                  </button>
                )}
              </div>
            )}
            {/* In Bubbles each run of prose sits in a bubble and every other block keeps the column's
                width, as in a chat with one assistant. The person's own bubbles sit at the trailing edge. */}
            {text.trim() ? (
              <MessageMarkdown
                text={text}
                bubbles={bubbles}
                messageId={event.event_id}
                inlineUi={isAssistant}
                readOnlyCards={isAssistant}
              />
            ) : null}
            {files.length > 0 && (
              <div
                className={cn("group-message-files flex flex-col", bubbles && own && "items-end")}
              >
                {files.map((file) => (
                  <FileLink key={file.id} file={file} />
                ))}
              </div>
            )}
            <div
              className={cn(
                messageActionsClass,
                "group-message-actions mt-1 min-h-8 flex-wrap items-center",
                bubbles && own ? "justify-end" : "-ml-[7px]",
                // The way out of a filtered thread stays on screen.
                isFiltered && "fine:opacity-100",
              )}
              role="group"
              aria-label="Message actions"
            >
              {text.trim() && (
                <>
                  <button
                    type="button"
                    className={cn("group-copy group-action-button", messageActionClass)}
                    aria-label={copied ? "Copied" : "Copy message"}
                    title="Copy message"
                    onClick={() => onCopy(event.event_id, text)}
                  >
                    <Icon name={copied ? "check" : "copy"} size={16} />
                  </button>
                  <button
                    type="button"
                    className={cn("group-quote group-action-button", messageActionClass)}
                    aria-label={`Quote ${label}`}
                    title="Quote in reply"
                    disabled={composerDisabled}
                    onClick={() => onQuote(text)}
                  >
                    <Icon name="quote" size={16} />
                  </button>
                </>
              )}
              {eventThreadId && (
                <button
                  type="button"
                  className={cn("group-reply group-action-button", messageActionClass)}
                  aria-label={`Reply in thread to ${label}`}
                  title="Reply in thread"
                  disabled={composerDisabled}
                  onClick={() => onReplyInThread(eventThreadId, event.event_id)}
                >
                  <Icon name="reply" size={16} />
                </button>
              )}
              {eventThreadId && (hasThreadReplies || isFiltered) && (
                <button
                  type="button"
                  className="group-view-thread group-action-button h-8 rounded-lg border-0 !px-2 !py-0 text-xs whitespace-nowrap text-muted-text hover:enabled:bg-rail hover:enabled:text-ink coarse:h-[44px]"
                  aria-pressed={isFiltered}
                  onClick={() => onOpenThread(eventThreadId)}
                >
                  {isFiltered ? "Show all messages" : "View thread"}
                </button>
              )}
            </div>
          </article>
        );
      })}
    </>
  );
});

interface GroupComposerProps {
  handleRef: RefObject<GroupComposerHandle | null>;
  storageKey: string;
  members: GroupMember[];
  pending: PendingMessage | null;
  busy: boolean;
  writable: boolean;
  status: string;
  threadId: string;
  replyingToLabel: string;
  onSend: (draftText: string) => void;
  onNewTopic: () => void;
  onDiscardPending: () => void;
  onStorageError: (message: string) => void;
  onAnnounce: (text: string) => void;
}

const GroupComposer = memo(function GroupComposer({
  handleRef,
  storageKey,
  members,
  pending,
  busy,
  writable,
  status,
  threadId,
  replyingToLabel,
  onSend,
  onNewTopic,
  onDiscardPending,
  onStorageError,
  onAnnounce,
}: GroupComposerProps) {
  const [draft, setDraft] = useState(() => saved<string>(`${storageKey}:draft`) || "");
  // Typing @ offers the room's assistants by handle or name.
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionList = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const draftRef = useRef(draft);
  const draftDirty = useRef(false);
  const draftTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mentionStart = useRef<number | undefined>(undefined);
  const keyRef = useRef(storageKey);
  useInsertionEffect(() => {
    keyRef.current = storageKey;
  });
  // On a touch screen with no mouse or trackpad, Return starts a new line. Ctrl+Enter and Cmd+Enter
  // send everywhere. See enter-key.ts.
  const enterSends = useEnterSends();
  const writeDraftNow = useCallback(
    (targetKey: string, text: string) => {
      clearTimeout(draftTimer.current);
      draftTimer.current = undefined;
      draftDirty.current = false;
      try {
        if (text) {
          localStorage.setItem(`${targetKey}:draft`, JSON.stringify(text));
        } else {
          localStorage.removeItem(`${targetKey}:draft`);
        }
      } catch {
        onStorageError("This browser cannot save your group draft.");
      }
    },
    [onStorageError],
  );
  const scheduleDraft = useCallback(
    (text: string) => {
      draftRef.current = text;
      draftDirty.current = true;
      setDraft(text);
      clearTimeout(draftTimer.current);
      draftTimer.current = setTimeout(() => {
        writeDraftNow(keyRef.current, draftRef.current);
      }, DRAFT_SAVE_MS);
    },
    [writeDraftNow],
  );
  const saveDraftImmediate = useCallback(
    (text: string) => {
      draftRef.current = text;
      setDraft(text);
      writeDraftNow(keyRef.current, text);
    },
    [writeDraftNow],
  );
  const clearDraft = useCallback(() => {
    clearTimeout(draftTimer.current);
    draftTimer.current = undefined;
    draftDirty.current = false;
    draftRef.current = "";
    setDraft("");
    try {
      localStorage.removeItem(`${keyRef.current}:draft`);
    } catch {
      // Nothing to clear when browser storage is unavailable.
    }
  }, []);
  useEffect(() => {
    const activeKey = storageKey;
    const flush = () => {
      if (!draftDirty.current) return;
      writeDraftNow(activeKey, draftRef.current);
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [storageKey, writeDraftNow]);
  useImperativeHandle(
    handleRef,
    () => ({
      focus: () => field.current?.focus(),
      quote: (text: string) => {
        const quoted = `${quoteBlock(text)}\n\n`;
        const current = draftRef.current;
        const next = current.trim() ? `${current.trimEnd()}\n\n${quoted}` : quoted;
        caret.current = next.length;
        scheduleDraft(next);
        onAnnounce("Quoted in your message.");
        requestAnimationFrame(() => {
          const input = field.current ?? document.getElementById("group-message");
          if (input instanceof HTMLTextAreaElement) {
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
          }
        });
      },
      clearDraft,
    }),
    [clearDraft, onAnnounce, scheduleDraft],
  );
  const suggestions = mention ? matchMembers(members, mention.query) : [];
  const suggesting = suggestions.length > 0;
  const chosen = suggestions[Math.min(mentionIndex, suggestions.length - 1)];
  const closeMention = () => {
    mentionStart.current = undefined;
    setMention(null);
  };
  const findMention = (input: HTMLTextAreaElement) => {
    const found =
      input.selectionStart === input.selectionEnd
        ? mentionAt(input.value, input.selectionStart)
        : null;
    if (found?.start !== mentionStart.current) {
      mentionStart.current = found?.start;
      setMentionIndex(0);
    }
    setMention((current) =>
      current?.start === found?.start && current?.query === found?.query ? current : found,
    );
  };
  const accept = (handle: string) => {
    if (!mention) return;
    const next = insertMention(draftRef.current, mention, handle);
    caret.current = next.caret;
    scheduleDraft(next.text);
    closeMention();
  };
  useLayoutEffect(() => {
    if (caret.current === null || !field.current) return;
    field.current.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [draft]);
  return (
    <footer className="composer-area group-composer-area shrink-0">
      <form
        className="composer group-composer mx-auto w-full max-w-[860px] !grid-cols-[minmax(0,1fr)] ![grid-template-areas:'thread'_'input'_'lead'] [&_.composer-tools]:ml-0 [&_.composer-tools]:justify-between [&_.composer-tools]:justify-self-stretch [&_.composer-tools]:pt-0 [&_.composer-tools]:pr-1 [&_.composer-tools]:pb-0.5 [&_.composer-tools]:pl-2.5 [&_textarea]:max-h-[min(200px,30vh)]"
        onSubmit={(event) => {
          event.preventDefault();
          onSend(draftRef.current);
        }}
      >
        {threadId && (
          <div
            className="group-thread m-0 mb-2 flex items-start justify-between gap-3 border-b border-line py-2 text-[0.8125rem] text-message-meta [grid-area:thread]"
            role="status"
          >
            <span className="min-w-0">
              <strong className="block text-ink">Replying in thread</strong>
              <small className="mt-1 line-clamp-2 text-[inherit]">
                {replyingToLabel || "Earlier messages in this thread"}
              </small>
            </span>
            <button
              type="button"
              className="shrink-0 whitespace-nowrap !border-0 !px-1.5 !py-0.5 text-[0.8125rem] text-brand phone:min-h-[44px]"
              onClick={onNewTopic}
            >
              New topic
            </button>
          </div>
        )}
        <label className="sr-only" htmlFor="group-message">
          Message the group
        </label>
        {suggesting && (
          <ul
            className="mention-list absolute bottom-[calc(100%+6px)] left-0 z-5 m-0 max-h-[220px] min-w-[220px] max-w-[calc(100%-24px)] list-none overflow-y-auto rounded-xl border border-line bg-surface p-1.5 shadow-[0_10px_30px_#0003]"
            id={mentionList}
            role="listbox"
            aria-label="Assistants in this group"
          >
            {suggestions.map((member) => (
              <li
                key={member.member_id}
                id={`${mentionList}-${member.member_id}`}
                className="flex cursor-pointer items-baseline gap-2 rounded-lg px-2.5 py-2 text-sm aria-selected:bg-accent-soft [&_small]:text-muted-text"
                role="option"
                aria-selected={member === chosen}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => accept(member.handle)}
              >
                <strong>{member.display_name || member.profile}</strong>
                <small>@{member.handle}</small>
              </li>
            ))}
          </ul>
        )}
        <textarea
          ref={field}
          id="group-message"
          rows={2}
          placeholder="Message the group"
          aria-describedby="group-status"
          value={pending?.text || draft}
          disabled={busy || !!pending || !writable}
          maxLength={GROUP_LIMITS.maxMessage}
          aria-autocomplete="list"
          aria-controls={suggesting ? mentionList : undefined}
          aria-activedescendant={
            suggesting && chosen ? `${mentionList}-${chosen.member_id}` : undefined
          }
          onChange={(event) => {
            scheduleDraft(event.target.value);
            findMention(event.target);
          }}
          onSelect={(event) => findMention(event.currentTarget)}
          onBlur={closeMention}
          onKeyDown={(event) => {
            if (imeKey(event.nativeEvent)) return;
            if (suggesting) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setMentionIndex(
                  (index) =>
                    (Math.min(index, suggestions.length - 1) +
                      (event.key === "ArrowDown" ? 1 : -1) +
                      suggestions.length) %
                    suggestions.length,
                );
                return;
              }
              // Plain Enter picks the member. Ctrl+Enter and Cmd+Enter are left to send, as they do everywhere.
              if (
                (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey) ||
                event.key === "Tab"
              ) {
                event.preventDefault();
                if (chosen) accept(chosen.handle);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeMention();
                return;
              }
            }
            if (sendsOnKey(event.nativeEvent, enterSends)) {
              event.preventDefault();
              if (!busy && writable && draftRef.current.trim())
                event.currentTarget.form?.requestSubmit();
            }
          }}
          enterKeyHint={enterSends ? "send" : "enter"}
        />
        <div className="composer-tools flex items-center gap-1 justify-self-start [grid-area:lead]">
          <span
            id="group-status"
            role="status"
            className="group-status text-[0.8125rem] text-muted-text"
          >
            {status}
          </span>
          {pending ? (
            <div className="group-retry-actions flex flex-wrap gap-2">
              <button type="submit" className="primary" disabled={busy || !writable}>
                Retry same saved message
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const restored = pending.text;
                  onDiscardPending();
                  saveDraftImmediate(restored);
                }}
              >
                Discard & edit
              </button>
            </div>
          ) : (
            <button
              type="submit"
              className="send-button grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full border-0 bg-brand p-0 text-surface hover:enabled:bg-brand hover:enabled:brightness-110 disabled:bg-line disabled:text-muted-text disabled:opacity-100"
              aria-label={busy ? "Sending…" : "Send to group"}
              disabled={busy || !writable || !draft.trim()}
            >
              <Icon name="send" size={19} />
            </button>
          )}
        </div>
      </form>
    </footer>
  );
});
