import { memo } from "react";
import { messageActionClass, messageActionsClass } from "../app/ReplyActions";
import type { Bot } from "../shared/types";
import type { GroupEvent, GroupMember } from "../shared/collaboration";
import { assignmentText, scheduledPost } from "../shared/group-activity";
import { FileLink } from "../app/conversation/TurnDetails";
import { MessageMarkdown } from "./MessageMarkdown";
import { Icon } from "./Icon";
import { When } from "./When";
import { cn } from "../lib/utils";
import {
  describeEvent,
  eventAuthor,
  groupEventFiles,
  memberById,
  renderBotAvatar,
} from "./group-chat-helpers";

export interface GroupMessageProps {
  event: GroupEvent;
  previous?: GroupEvent | undefined;
  root?: GroupEvent | undefined;
  members: GroupMember[];
  bots: Bot[];
  userId: string;
  bubbles: boolean;
  settled: boolean;
  selected: boolean;
  found: boolean;
  copied: boolean;
  isFiltered: boolean;
  hasThreadReplies: boolean;
  composerDisabled: boolean;
  onCopy: (eventId: string, text: string) => void;
  onQuote: (text: string) => void;
  onReplyInThread: (threadId: string, eventId: string) => void;
  onOpenThread: (threadId: string) => void;
  onJumpToEvent: (eventId: string) => void;
}

export const GroupMessage = memo(function GroupMessage({
  event,
  previous,
  root,
  members,
  bots,
  userId,
  bubbles,
  settled,
  selected,
  found,
  copied,
  isFiltered,
  hasThreadReplies,
  composerDisabled,
  onCopy,
  onQuote,
  onReplyInThread,
  onOpenThread,
  onJumpToEvent,
}: GroupMessageProps) {
  if (event.kind === "room.notice") {
    const noticeText = typeof event.payload.text === "string" ? event.payload.text.trim() : "";
    return noticeText ? (
      <p className="group-assignment group-notice mx-3 my-2 text-[0.8125rem] text-message-meta">
        {noticeText}
      </p>
    ) : null;
  }
  const handoff = assignmentText(event, members);
  if (handoff !== null)
    return (
      <p className="group-assignment mx-3 my-2 text-[0.8125rem] text-message-meta">{handoff}</p>
    );
  const eventThreadId =
    typeof event.payload.thread_id === "string" ? event.payload.thread_id : undefined;
  const inThread = root && root.event_id !== event.event_id;
  const member =
    memberById(members, event.actor.id) || memberById(members, event.payload.member_id);
  const routine = scheduledPost(event);
  const own = event.kind === "message.user" && (event.sender?.id || event.actor.id) === userId;
  const text = typeof event.payload.text === "string" ? event.payload.text : "";
  const files = groupEventFiles(event.payload);
  const isAssistant = event.kind === "message.member";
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
      data-event-id={event.event_id}
      data-message-id={event.event_id}
      data-settled={settled ? "" : undefined}
      data-found={found ? "" : undefined}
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
        <div className={cn("group-message-files flex flex-col", bubbles && own && "items-end")}>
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
});
