import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ApiError, changeStream, request } from "../client-api";
import { insertMention, matchMembers, mentionAt } from "../app/mentions";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { groupSendKey } from "../app/storage";
import { GROUP_FALLBACK_POLL_MS, GROUPS_EVENT } from "../app/use-session";
import { FormMessage } from "./ui/form-message";
import type { Bootstrap } from "../shared/types";
import type { GroupEvent, GroupPage, GroupState } from "../shared/collaboration";
import {
  assignmentText,
  groupStatus,
  memberActivity,
  scheduledPost,
} from "../shared/group-activity";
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
type RoomView = { state: GroupState; page: GroupPage };
function saved<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}

/**
 * One group chat, open in the main pane. Home lists the rooms and creates them; this shows the
 * room chosen there: its messages, thread replies, approvals and stop control, and the composer.
 * `onChanged` tells home to refresh its preview when the room gets a message.
 */
export function GroupRoomView({
  bootstrap,
  roomId,
  canSend,
  reason,
  onChanged,
  onArchived,
}: {
  bootstrap: Bootstrap;
  roomId: string;
  canSend: boolean;
  reason?: string;
  onChanged: () => void;
  onArchived?: () => void;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const bubbles = bootstrap.preferences.chatStyle !== "classic";
  const [events, setEvents] = useState<GroupEvent[]>([]);
  const [more, setMore] = useState(false);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<PendingMessage | null>(null);
  const [threadId, setThreadId] = useState("");
  const [replyToId, setReplyToId] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const notesBox = useRef<HTMLDivElement>(null);
  const scrollLatest = useRef(false);
  const [notice, setNotice] = useState("");
  // Another member made one of its assistants personal, so the group left this person's list.
  const [gone, setGone] = useState(false);
  const action = useAction();
  const { busy, error, setError } = action;
  const key = groupSendKey(bootstrap.user.id, roomId);
  const scope = useRef(key);
  scope.current = key;
  const changed = useRef(onChanged);
  changed.current = onChanged;
  // The room log is read from a cursor, so each check adds only newer events to what is shown.
  const cursor = useRef(0);
  // The event stream announces new room events and reloads on reconnect; this slow poll only covers a missed notice.
  const room = useResource<RoomView>(
    roomId && !gone ? `/groups/${encodeURIComponent(roomId)}` : null,
    {
      pollMs: GROUP_FALLBACK_POLL_MS,
      load: async (_path, signal) => {
        const state = await request("GET /groups/:roomId", { params: { roomId }, signal });
        // Read after the first request, once a room change has reset the cursor and the events.
        return {
          state,
          page: await request("GET /groups/:roomId/log", {
            params: { roomId },
            query: { since: cursor.current },
            signal,
          }),
        };
      },
      onData: ({ page }) => {
        // Measure before appending so a reader above the bottom stays put.
        const view = panel.current;
        const newMessage = page.events.some(
          (event) =>
            event.seq > cursor.current && ["message.user", "message.member"].includes(event.kind),
        );
        if (
          !more &&
          !page.has_more &&
          newMessage &&
          view &&
          (cursor.current === 0 || view.scrollHeight - view.clientHeight - view.scrollTop < 48)
        )
          scrollLatest.current = true;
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
  reloadRoom.current = room.reload;
  useEffect(() => {
    if (!roomId) return;
    // Notices that arrive while the room loads share one more load after it, instead of each
    // restarting it. This room's own reload does nothing once another room is open.
    const reload = reloadRoom.current;
    let loading = false,
      again = false;
    const refresh = () => {
      if (loading) {
        again = true;
        return;
      }
      loading = true;
      void reload().finally(() => {
        loading = false;
        if (again) {
          again = false;
          refresh();
        }
      });
    };
    const stream = changeStream(`/events?group=${encodeURIComponent(roomId)}`, refresh, undefined, {
      // Every notice counts, even one at the cursor: the server also announces driver status
      // changes, such as a new pending approval, that add no event.
      group: (data) => {
        try {
          if ((JSON.parse(data) as { roomId?: string }).roomId === roomId) refresh();
        } catch {
          refresh();
        }
      },
    });
    // A hidden page or an offline device pauses the stream, keeping its retry budget for when it wakes.
    const wake = () => {
      if (document.visibilityState !== "hidden" && navigator.onLine !== false) {
        stream.open();
        stream.probe?.();
      } else stream.suspend();
    };
    // The network returning makes the stream's earlier failures stale, so it connects without its backoff,
    // or, on a hidden page, when the page is shown.
    const revive = () => {
      stream.reconnect();
      stream.probe?.(true);
    };
    wake();
    const retry = setInterval(wake, 45_000);
    const offline = () => stream.suspend();
    window.addEventListener("online", revive);
    window.addEventListener("offline", offline);
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    // The household stream's catalog notice also covers this room leaving the person's list, which ends
    // this stream without a notice of its own.
    window.addEventListener(GROUPS_EVENT, refresh);
    return () => {
      clearInterval(retry);
      stream.close();
      window.removeEventListener("online", revive);
      window.removeEventListener("offline", offline);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener(GROUPS_EVENT, refresh);
    };
  }, [roomId]);
  // Typing @ offers the room's assistants by handle or name.
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionList = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  // On a touch screen with no mouse or trackpad, Return starts a new line. Ctrl+Enter and Cmd+Enter
  // send everywhere. See enter-key.ts.
  const enterSends = useEnterSends();
  const caret = useRef<number | null>(null);
  const suggestions = mention && state ? matchMembers(state.room.members, mention.query) : [];
  const suggesting = suggestions.length > 0;
  const chosen = suggestions[Math.min(mentionIndex, suggestions.length - 1)];
  const findMention = (input: HTMLTextAreaElement) => {
    const found =
      input.selectionStart === input.selectionEnd
        ? mentionAt(input.value, input.selectionStart)
        : null;
    setMention((current) =>
      current?.start === found?.start && current?.query === found?.query ? current : found,
    );
    if (found?.start !== mention?.start) setMentionIndex(0);
  };
  const saveDraft = (text: string) => {
    setDraft(text);
    try {
      localStorage.setItem(`${key}:draft`, JSON.stringify(text));
    } catch {
      setError("This browser cannot save your group draft.");
    }
  };
  const accept = (handle: string) => {
    if (!mention) return;
    const next = insertMention(draft, mention, handle);
    caret.current = next.caret;
    saveDraft(next.text);
    setMention(null);
  };
  useLayoutEffect(() => {
    if (caret.current === null || !field.current) return;
    field.current.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [draft]);
  useEffect(() => {
    cursor.current = 0;
    scrollLatest.current = false;
    setEvents([]);
    setMore(false);
    setError("");
    setThreadId("");
    setReplyToId("");
    setGone(false);
    setNotice("");
    setSettingsOpen(false);
    setDraft(saved<string>(`${key}:draft`) || "");
    setPending(saved<PendingMessage>(key));
  }, [roomId, key, setError]);
  const send = () => {
    const input = pending || {
      requestId: crypto.randomUUID(),
      threadId: threadId || crypto.randomUUID(),
      text: draft.trim(),
    };
    const attemptKey = key;
    return action.run(
      async () => {
        localStorage.setItem(attemptKey, JSON.stringify(input));
        setPending(input);
        const response = await request("POST /groups/:roomId/messages", {
          params: { roomId },
          body: input,
        });
        if (response.accepted !== true) throw new Error("WildBots did not confirm this message.");
        localStorage.removeItem(attemptKey);
        localStorage.removeItem(`${attemptKey}:draft`);
        if (scope.current === attemptKey) {
          setPending(null);
          setDraft("");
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
  const act = (send: () => Promise<unknown>) => {
    const attemptKey = key;
    return action.run(
      async () => {
        await send();
        await room.reload();
      },
      { onError: (cause) => (scope.current === attemptKey ? (cause as Error).message : null) },
    );
  };
  const writable = canSend && bootstrap.connection.connected;
  const messages = events.filter(
    (event) => event.kind === "message.user" || event.kind === "message.member",
  );
  const memberFor = (id: unknown) => state?.room.members.find((member) => member.member_id === id);
  const author = (event: GroupEvent) => {
    const routine = scheduledPost(event);
    if (routine) return routine.name;
    if (event.kind === "message.user")
      return (event.sender?.id || event.actor.id) === bootstrap.user.id
        ? "You"
        : event.sender?.name || "Household member";
    const member = memberFor(event.actor.id) || memberFor(event.payload.member_id);
    return member?.display_name || member?.profile || event.actor.id || "Assistant";
  };
  const snippet = (event: GroupEvent) =>
    typeof event.payload.text === "string"
      ? event.payload.text.replace(/\s+/g, " ").trim().slice(0, 100)
      : "Message";
  const describe = (event: GroupEvent) => `${author(event)}: ${snippet(event)}`;
  // Messages, with the lead's hand-offs and system notices between them. Each message knows the one before it, for thread runs.
  const transcript: { event: GroupEvent; previous?: GroupEvent }[] = [];
  let previousMessage: GroupEvent | undefined;
  for (const event of events) {
    if (event.kind === "room.assignment" || event.kind === "room.notice")
      transcript.push({ event });
    else if (event.kind === "message.user" || event.kind === "message.member") {
      transcript.push({ event, previous: previousMessage });
      previousMessage = event;
    }
  }
  // The first loaded message is context for the thread, not a claimed parent ID.
  const threadRoots = new Map<string, GroupEvent>();
  for (const event of messages)
    if (typeof event.payload.thread_id === "string" && !threadRoots.has(event.payload.thread_id))
      threadRoots.set(event.payload.thread_id, event);
  const replyingTo =
    messages.find((event) => event.event_id === replyToId) || threadRoots.get(threadId);
  const avatar = (id: unknown) => {
    const bot = bootstrap.bots.find((bot) => bot.id === id);
    return (
      bot && (
        <span aria-hidden="true">
          <Avatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={24} reducedMotion />
        </span>
      )
    );
  };
  const newTopic = () => {
    setThreadId("");
    setReplyToId("");
    field.current?.focus();
  };

  const members = state?.room.members ?? [];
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
    const view = panel.current;
    if (!scrollLatest.current || !view) return;
    scrollLatest.current = false;
    view.scrollTop = view.scrollHeight;
  }, [events, state]);
  // The draft gives up the height the notes take, so the composer never lies over an error it caused.
  useLayoutEffect(() => {
    const box = notesBox.current,
      view = panel.current;
    if (!box || !view) return;
    const reserve = () => view.style.setProperty("--group-notes", `${box.offsetHeight}px`);
    reserve();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reserve);
    observer.observe(box);
    return () => observer.disconnect();
  }, [gone]);
  // Errors and notes sit inside the conversation's section. The composer sticks to the bottom of the panel only
  // within that section, so a note above the section would push the section down and the composer's buttons with
  // it, off a short screen.
  const notes = (
    <div className="group-notes flow-root" ref={notesBox}>
      {room.error && (
        <FormMessage tone="error">
          {room.error} <button onClick={() => void room.reload()}>Retry</button>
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
        "group-panel min-h-[calc(44px+var(--group-chrome)+48px+var(--group-notes,0px))] flex-1 overflow-auto [container-type:size] [--group-chrome:76px] [padding:24px_clamp(16px,4vw,48px)] has-[.group-composer>.group-thread]:[--group-chrome:150px] phone:p-[16px] [&_.approval-card_.actions]:mb-0 [&_button:not(.send-button)]:px-3 [&_button:not(.send-button)]:py-[7px] [&_button:not(.send-button)]:text-[0.8125rem] [&>section]:max-w-[860px]",
        bubbles && "group-bubbles",
      )}
      ref={panel}
      style={bubbles ? { ["--solid-fill" as string]: GROUP_SOLID_FILL } : undefined}
    >
      {gone && notes}
      {!gone && (
        <section aria-label="Group conversation">
          {notes}
          {state ? (
            <>
              <div className="group-heading flex items-start justify-between gap-3 border-b border-line pb-3 phone:flex-col [&_button]:flex [&_button]:shrink-0 [&_button]:items-center [&_button]:gap-1.5 [&_h3]:m-0 [&_h3]:mb-1 [&_p]:m-0 [&_p]:text-[0.8125rem]">
                <div>
                  <p className="muted">
                    {state.room.members
                      .map(
                        (member) => `${member.display_name || member.profile} (@${member.handle})`,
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
                  {context && (
                    <button onClick={() => setSettingsOpen(true)}>
                      <Icon name="gear" size={14} /> Group settings
                    </button>
                  )}
                  {state.driver_status?.working && (
                    <button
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
              {transcript.map(({ event, previous }) => {
                if (event.kind === "room.notice") {
                  const noticeText =
                    typeof event.payload.text === "string" ? event.payload.text.trim() : "";
                  return noticeText ? (
                    <p
                      className="group-assignment group-notice mx-3 my-2 text-[0.8125rem] text-message-meta"
                      key={event.event_id}
                      role="status"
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
                const root =
                  typeof event.payload.thread_id === "string"
                    ? threadRoots.get(event.payload.thread_id)
                    : undefined;
                const inThread = root && root.event_id !== event.event_id;
                const member = memberFor(event.actor.id) || memberFor(event.payload.member_id);
                const routine = scheduledPost(event);
                const own =
                  event.kind === "message.user" &&
                  (event.sender?.id || event.actor.id) === bootstrap.user.id;
                const text = typeof event.payload.text === "string" ? event.payload.text : "";
                const selected = replyToId === event.event_id;
                return (
                  <article
                    className={cn(
                      "group-message rounded-lg border-b border-line px-[12px] py-[16px]",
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
                  >
                    <div
                      className={cn(
                        "message-attribution flex justify-between gap-3 text-sm text-ink [&_time]:text-xs [&_time]:font-normal [&_time]:text-muted-text",
                        bubbles && "mb-1.5 justify-start",
                        bubbles && own && "justify-end",
                      )}
                    >
                      <span className="group-speaker flex min-w-0 items-center gap-2">
                        {event.kind === "message.member" && avatar(member?.member_id)}
                        <strong>{author(event)}</strong>
                        {routine && (
                          <span className="group-routine-tag rounded-full border border-line px-2 py-0 text-xs font-semibold text-muted-text">
                            {routine.failed ? "Routine failed" : "Routine"}
                          </span>
                        )}
                      </span>
                      <When value={event.created_at * 1000} />
                    </div>
                    {inThread && previous?.payload.thread_id !== event.payload.thread_id && (
                      <p
                        className={cn(
                          "group-thread-context border-l-2 border-l-brand pl-2.5 text-[0.8125rem] text-message-meta",
                          bubbles && own && "ms-auto block w-fit",
                        )}
                      >
                        In thread with {describe(root)}
                      </p>
                    )}
                    {/* In Bubbles each run of prose sits in a bubble and every other block keeps the column's
                        width, as in a chat with one assistant. The person's own bubbles sit at the trailing edge. */}
                    <MessageMarkdown text={text} bubbles={bubbles} />
                    {typeof event.payload.thread_id === "string" && (
                      <button
                        className={cn(
                          "group-reply !border-0 !px-0 !py-0.5 text-[0.8125rem] text-brand hover:enabled:bg-transparent hover:enabled:text-brand phone:min-h-[44px]",
                          bubbles && "mt-1",
                          bubbles && own && "ms-auto block w-fit",
                        )}
                        aria-label={`Reply in thread to ${describe(event)}`}
                        disabled={busy || !!pending || !writable}
                        onClick={() => {
                          setThreadId(event.payload.thread_id as string);
                          setReplyToId(event.event_id);
                          field.current?.focus();
                        }}
                      >
                        Reply in thread
                      </button>
                    )}
                  </article>
                );
              })}
              {more && (
                <button className="group-more mt-3" onClick={() => void room.reload()}>
                  Load more messages
                </button>
              )}
              {!messages.length && (
                <p className="muted">Start a discussion. Use @handle to address an assistant.</p>
              )}
              {working.length > 0 && (
                <div role="status" className="state-working">
                  <ul
                    className="group-activity mt-4 mb-0 flex list-none flex-col gap-2 p-0 [&_li]:flex [&_li]:items-center [&_li]:gap-2.5 [&_li>span:last-child]:flex [&_li>span:last-child]:min-w-0 [&_li>span:last-child]:flex-col [&_small]:text-xs [&_small]:text-muted-text"
                    aria-label="Who is working"
                  >
                    {working.map((line) => (
                      <li key={line.memberId}>
                        {avatar(line.memberId)}
                        <span>
                          <Shimmer text={line.sentence} />
                          {line.round && <small>{line.round}</small>}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <form
                className="composer group-composer !sticky bottom-0 mt-5 !grid-cols-[minmax(0,1fr)] ![grid-template-areas:'thread'_'input'_'lead'] [&_.composer-tools]:ml-0 [&_.composer-tools]:justify-between [&_.composer-tools]:justify-self-stretch [&_.composer-tools]:pt-0 [&_.composer-tools]:pr-1 [&_.composer-tools]:pb-0.5 [&_.composer-tools]:pl-2.5 [&_textarea]:max-h-[min(200px,30vh,max(44px,calc(100cqh-var(--group-chrome)-var(--group-notes,0px))))]"
                onSubmit={(event) => {
                  event.preventDefault();
                  void send();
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
                        {replyingTo ? describe(replyingTo) : "Earlier messages in this thread"}
                      </small>
                    </span>
                    <button
                      type="button"
                      className="shrink-0 whitespace-nowrap !border-0 !px-1.5 !py-0.5 text-[0.8125rem] text-brand phone:min-h-[44px]"
                      onClick={newTopic}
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
                  maxLength={16000}
                  aria-autocomplete="list"
                  aria-controls={suggesting ? mentionList : undefined}
                  aria-activedescendant={
                    suggesting && chosen ? `${mentionList}-${chosen.member_id}` : undefined
                  }
                  onChange={(event) => {
                    saveDraft(event.target.value);
                    findMention(event.target);
                  }}
                  onSelect={(event) => findMention(event.currentTarget)}
                  onBlur={() => setMention(null)}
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
                        (event.key === "Enter" &&
                          !event.shiftKey &&
                          !event.ctrlKey &&
                          !event.metaKey) ||
                        event.key === "Tab"
                      ) {
                        event.preventDefault();
                        if (chosen) accept(chosen.handle);
                        return;
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        setMention(null);
                        return;
                      }
                    }
                    if (sendsOnKey(event.nativeEvent, enterSends)) {
                      event.preventDefault();
                      if (!busy && writable && draft.trim())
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
                          localStorage.removeItem(key);
                          const restored = pending.text;
                          setPending(null);
                          setError("");
                          saveDraft(restored);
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
            </>
          ) : (
            !room.error && (
              <p role="status" className="muted">
                Opening group conversation…
              </p>
            )
          )}
        </section>
      )}
      {settingsOpen && state && context && (
        <GroupSettings
          roomId={roomId}
          name={state.room.name}
          members={members}
          availableBots={bootstrap.bots}
          maxRounds={state.driver_status?.max_rounds ?? 4}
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
