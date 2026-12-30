import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { request } from "../client-api";
import { useAction } from "../app/use-action";
import { useStableCallback } from "../app/use-stable-callback";
import { groupSendKey } from "../app/storage";
import { matchCombo, shortcuts } from "../app/shortcuts";
import { matchStaticRanges, shownMessages } from "../app/find-ranges";
import { localMatches } from "../app/transcript-logic";
import { FormMessage } from "./ui/form-message";
import type { Bootstrap } from "../shared/types";
import { GROUP_LIMITS, type GroupEvent } from "../shared/collaboration";
import { groupStatus, memberActivity } from "../shared/group-activity";
import { GroupSettings } from "./GroupSettings";
import { Shimmer } from "./Shimmer";
import { GROUP_SOLID_FILL } from "../app/bot-tint";
import { Icon } from "./Icon";
import { imeKey } from "../app/ime";
import { cn } from "../lib/utils";
import { GroupComposer } from "./GroupComposer";
import { GroupMessage } from "./GroupMessage";
import {
  describeEvent,
  eventAuthor,
  groupEventFiles,
  renderBotAvatar,
  type GroupComposerHandle,
  type PendingMessage,
  type TranscriptEntry,
} from "./group-chat-helpers";
import {
  clearMatchingGroupDraft,
  clearMatchingPendingGroupSend,
  readGroupDraft,
  readPendingGroupSend,
  writePendingGroupSend,
} from "./group-draft";
import { useGroupFeed } from "./use-group-feed";

export { groupEventFiles };

/** Within this distance of the bottom, the reader counts as at the latest message. */
const LATEST_DISTANCE = 48;
/** How long a jumped-to or found message stays highlighted. */
const FOUND_MS = 2400;
const highlights = () =>
  typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined"
    ? CSS.highlights
    : undefined;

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
  const [initialDraft] = useState(() => readGroupDraft(key));
  const [pending, setPending] = useState<PendingMessage | null>(() => readPendingGroupSend(key));
  const [threadId, setThreadId] = useState(() => initialDraft?.threadId || "");
  const [replyToId, setReplyToId] = useState(() => initialDraft?.replyToId || "");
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
  const action = useAction();
  const { busy, error, setError } = action;
  const scope = useRef(key);
  const mounted = useRef(true);
  const pendingRef = useRef(pending);
  const threadIdRef = useRef(threadId);
  const replyToIdRef = useRef(replyToId);
  const changed = useRef(onChanged);
  useInsertionEffect(() => {
    scope.current = key;
    pendingRef.current = pending;
    threadIdRef.current = threadId;
    replyToIdRef.current = replyToId;
    changed.current = onChanged;
  });
  const announce = useCallback(
    (text: string) => setStatusAnnouncement((previous) => ({ id: (previous?.id ?? 0) + 1, text })),
    [],
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(copyTimer.current);
      clearTimeout(foundTimer.current);
    };
  }, []);

  const feed = useGroupFeed(roomId, {
    onMessages: ({
      previousCursor,
      incomingMessages,
      incomingNotices,
      state: loadedState,
      hasMore,
      previousMore,
    }) => {
      // Measure before appending so a reader above the bottom stays put.
      const view = scroller.current;
      const newMessage = incomingMessages.length > 0;
      const nearEnd =
        !view || view.scrollHeight - view.clientHeight - view.scrollTop < LATEST_DISTANCE;
      if (newMessage && view && (previousCursor === 0 || (!previousMore && !hasMore && nearEnd))) {
        scrollLatest.current = true;
        setAtLatest(true);
        setUnseen(0);
      } else if (previousCursor > 0 && newMessage && view && !nearEnd) {
        setAtLatest(false);
        setUnseen((count) => count + incomingMessages.length);
      }
      if (previousCursor > 0) {
        const said = [...incomingNotices];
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
              ? (names[0] ?? "")
              : names.length === 2
                ? `${names[0]} and ${names[1]}`
                : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
          said.unshift(`${who} replied`);
        }
        if (said.length > 0) announce(said.join(". "));
      }
      if (newMessage) changed.current();
    },
    onGone: () => changed.current(),
  });
  const { room: state, events, more, loadMore, reload, error: loadError, gone, notice } = feed;

  const send = (draftText: string, draftRev: string) => {
    const activePending = pendingRef.current;
    const input: PendingMessage = activePending || {
      requestId: crypto.randomUUID(),
      // Only an explicit reply targets a thread. The view filter can stay active for a new topic.
      threadId: threadIdRef.current || crypto.randomUUID(),
      text: draftText.trim(),
      ...(draftRev ? { draftRev } : {}),
      ...(replyToIdRef.current ? { replyToId: replyToIdRef.current } : {}),
    };
    const attemptKey = key;
    const body = {
      requestId: input.requestId,
      threadId: input.threadId,
      text: input.text,
    };
    return action.run(
      async () => {
        writePendingGroupSend(attemptKey, input);
        pendingRef.current = input;
        setPending(input);
        const response = await request("POST /groups/:roomId/messages", {
          params: { roomId },
          body,
        });
        if (response.accepted !== true) throw new Error("WildBots did not confirm this message.");
        clearMatchingPendingGroupSend(attemptKey, input.requestId);
        clearMatchingGroupDraft(attemptKey, input.draftRev, input.text);
        if (mounted.current && scope.current === attemptKey) {
          if (pendingRef.current?.requestId === input.requestId) {
            pendingRef.current = null;
            setPending(null);
          }
          const cleared = composerRef.current?.clearDraft(input.draftRev, input.text) ?? false;
          if (cleared && threadIdRef.current === input.threadId) {
            threadIdRef.current = "";
            replyToIdRef.current = "";
            setThreadId("");
            setReplyToId("");
          }
          scrollLatest.current = true;
          await reload();
        }
      },
      {
        onError: (cause) =>
          mounted.current && scope.current === attemptKey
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
        await reload();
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
  const threadUnavailable = Boolean(
    state && !loadError && !more && threadId && !threadRoots.has(threadId),
  );
  const handleSend = useStableCallback((draftText: string, draftRev: string) => {
    void send(draftText, draftRev);
  });
  const handleNewTopic = useStableCallback(() => {
    threadIdRef.current = "";
    replyToIdRef.current = "";
    setThreadId("");
    setReplyToId("");
    composerRef.current?.syncTarget({});
    composerRef.current?.focus();
  });
  const handleDiscardPending = useStableCallback((): PendingMessage | null => {
    const current = pendingRef.current;
    if (current) clearMatchingPendingGroupSend(key, current.requestId);
    pendingRef.current = null;
    setPending(null);
    setError("");
    return current;
  });
  const handleRestoreTarget = useStableCallback(
    (target: { threadId: string; replyToId: string }) => {
      threadIdRef.current = target.threadId;
      replyToIdRef.current = target.replyToId;
      setThreadId(target.threadId);
      setReplyToId(target.replyToId);
    },
  );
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
    threadIdRef.current = targetThreadId;
    replyToIdRef.current = eventId;
    setThreadId(targetThreadId);
    setReplyToId(eventId);
    composerRef.current?.syncTarget({ threadId: targetThreadId, replyToId: eventId });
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
    if (!next) return;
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
    void reload();
  };
  useLayoutEffect(() => {
    const view = scroller.current;
    if (!scrollLatest.current || !view) return;
    scrollLatest.current = false;
    view.scrollTop = view.scrollHeight;
  }, [events, state]);
  const notes = (
    <div className="group-notes flow-root">
      {loadError && (
        <FormMessage tone="error">
          {loadError} <button onClick={() => void reload()}>Retry</button>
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
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape closes the find bar from any control inside it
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
              data-focus-next="#group-message"
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard-focusable (WCAG 2.1.1)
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
                    {transcript.map(({ event, previous }, index) => {
                      const eventThreadId =
                        typeof event.payload.thread_id === "string"
                          ? event.payload.thread_id
                          : undefined;
                      const root = eventThreadId ? threadRoots.get(eventThreadId) : undefined;
                      const isFiltered = !!eventThreadId && filterThreadId === eventThreadId;
                      const hasThreadReplies =
                        !!eventThreadId && (threadCounts.get(eventThreadId) ?? 0) > 1;
                      return (
                        <GroupMessage
                          key={event.event_id}
                          event={event}
                          previous={previous}
                          root={root}
                          members={members}
                          bots={bootstrap.bots}
                          userId={bootstrap.user.id}
                          bubbles={bubbles}
                          settled={index < transcript.length - 10}
                          selected={replyToId === event.event_id}
                          found={foundEventId === event.event_id}
                          copied={copiedId === event.event_id}
                          isFiltered={isFiltered}
                          hasThreadReplies={hasThreadReplies}
                          composerDisabled={composerDisabled}
                          onCopy={handleCopy}
                          onQuote={handleQuote}
                          onReplyInThread={handleReplyInThread}
                          onOpenThread={handleOpenThread}
                          onJumpToEvent={jumpToEvent}
                        />
                      );
                    })}
                    {more && (
                      <button className="group-more mt-3" onClick={() => void loadMore()}>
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
                  !loadError && (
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
              replyToId={replyToId}
              threadUnavailable={threadUnavailable}
              replyingToLabel={replyingToLabel}
              onSend={handleSend}
              onNewTopic={handleNewTopic}
              onDiscardPending={handleDiscardPending}
              onRestoreTarget={handleRestoreTarget}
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
