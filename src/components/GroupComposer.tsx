import {
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { insertMention, matchMembers, mentionAt } from "../app/mentions";
import { quoteBlock } from "../app/transcript-logic";
import { GROUP_LIMITS, type GroupMember } from "../shared/collaboration";
import { Icon } from "./Icon";
import { imeKey } from "../app/ime";
import { sendsOnKey, useEnterSends } from "../app/enter-key";
import { type GroupComposerHandle, type PendingMessage } from "./group-chat-helpers";
import { readGroupDraft, writeGroupDraft } from "./group-draft";

/** How long draft edits wait before flushing to localStorage. */
const DRAFT_SAVE_MS = 250;

export interface GroupComposerProps {
  handleRef: RefObject<GroupComposerHandle | null>;
  storageKey: string;
  members: GroupMember[];
  pending: PendingMessage | null;
  busy: boolean;
  writable: boolean;
  status: string;
  threadId: string;
  replyToId: string;
  threadUnavailable?: boolean;
  replyingToLabel: string;
  onSend: (draftText: string, draftRev: string) => void;
  onNewTopic: () => void;
  onDiscardPending: () => PendingMessage | null;
  onRestoreTarget: (target: { threadId: string; replyToId: string }) => void;
  onStorageError: (message: string) => void;
  onAnnounce: (text: string) => void;
}

export const GroupComposer = memo(function GroupComposer({
  handleRef,
  storageKey,
  members,
  pending,
  busy,
  writable,
  status,
  threadId,
  replyToId,
  threadUnavailable = false,
  replyingToLabel,
  onSend,
  onNewTopic,
  onDiscardPending,
  onRestoreTarget,
  onStorageError,
  onAnnounce,
}: GroupComposerProps) {
  const [initial] = useState(() => readGroupDraft(storageKey));
  const [draft, setDraft] = useState(() => initial?.text || "");
  // Typing @ offers the room's assistants by handle or name.
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionList = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const draftRef = useRef(draft);
  const draftRevRef = useRef(initial?.rev || "");
  const lastWrittenRevRef = useRef(initial?.rev || "");
  const targetRef = useRef<{ threadId?: string | undefined; replyToId?: string | undefined }>({
    threadId: threadId || initial?.threadId,
    replyToId: replyToId || initial?.replyToId,
  });
  const draftDirty = useRef(false);
  const draftTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mentionStart = useRef<number | undefined>(undefined);
  const keyRef = useRef(storageKey);
  useInsertionEffect(() => {
    keyRef.current = storageKey;
    targetRef.current = {
      threadId: threadId || undefined,
      replyToId: replyToId || undefined,
    };
  });
  // On a touch screen with no mouse or trackpad, Return starts a new line. Ctrl+Enter and Cmd+Enter
  // send everywhere. See enter-key.ts.
  const enterSends = useEnterSends();
  const writeDraftNow = useCallback(
    (
      targetKey: string,
      text: string,
      rev: string,
      target: { threadId?: string | undefined; replyToId?: string | undefined },
    ) => {
      clearTimeout(draftTimer.current);
      draftTimer.current = undefined;
      draftDirty.current = false;
      const ok = writeGroupDraft(targetKey, {
        text,
        rev,
        ...(text && target.threadId ? { threadId: target.threadId } : {}),
        ...(text && target.replyToId ? { replyToId: target.replyToId } : {}),
      });
      if (ok) lastWrittenRevRef.current = text || target.threadId || target.replyToId ? rev : "";
      else onStorageError("This browser cannot save your group draft.");
    },
    [onStorageError],
  );
  const scheduleDraft = useCallback(
    (text: string) => {
      const rev = crypto.randomUUID();
      draftRef.current = text;
      draftRevRef.current = rev;
      draftDirty.current = true;
      setDraft(text);
      clearTimeout(draftTimer.current);
      draftTimer.current = setTimeout(() => {
        writeDraftNow(keyRef.current, draftRef.current, draftRevRef.current, targetRef.current);
      }, DRAFT_SAVE_MS);
    },
    [writeDraftNow],
  );
  const saveDraftImmediate = useCallback(
    (text: string, target?: { threadId?: string; replyToId?: string }) => {
      const rev = crypto.randomUUID();
      draftRef.current = text;
      draftRevRef.current = rev;
      if (target) targetRef.current = target;
      setDraft(text);
      writeDraftNow(keyRef.current, text, rev, targetRef.current);
    },
    [writeDraftNow],
  );
  const clearDraft = useCallback((submittedRev?: string, submittedText?: string) => {
    if (submittedRev !== undefined) {
      if (draftRevRef.current !== submittedRev) return false;
    } else if (
      draftRef.current !== "" &&
      !(
        draftRevRef.current === "legacy" &&
        submittedText !== undefined &&
        draftRef.current.trim() === submittedText
      )
    ) {
      return false;
    }
    clearTimeout(draftTimer.current);
    draftTimer.current = undefined;
    draftDirty.current = false;
    draftRef.current = "";
    draftRevRef.current = "";
    const previousWritten = lastWrittenRevRef.current;
    lastWrittenRevRef.current = "";
    if (previousWritten) {
      const stored = readGroupDraft(keyRef.current);
      if (stored && (stored.rev === previousWritten || stored.rev === submittedRev)) {
        writeGroupDraft(keyRef.current, { text: "", rev: "" });
      }
    }
    setDraft("");
    return true;
  }, []);
  const syncTarget = useCallback(
    (target: { threadId?: string; replyToId?: string }) => {
      targetRef.current = target;
      // Persist the updated reply target alongside existing draft text (including canceling a reply).
      if (!draftRef.current) {
        if (draftDirty.current) {
          writeDraftNow(keyRef.current, "", draftRevRef.current, target);
        }
        return;
      }
      const rev = draftRevRef.current || crypto.randomUUID();
      draftRevRef.current = rev;
      writeDraftNow(keyRef.current, draftRef.current, rev, target);
    },
    [writeDraftNow],
  );
  useEffect(() => {
    const activeKey = storageKey;
    const flush = () => {
      if (!draftDirty.current) return;
      writeDraftNow(activeKey, draftRef.current, draftRevRef.current, targetRef.current);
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
      syncTarget,
      currentDraft: () => ({ text: draftRef.current, rev: draftRevRef.current }),
    }),
    [clearDraft, onAnnounce, scheduleDraft, syncTarget],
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
          if (!pending && threadUnavailable) return;
          onSend(draftRef.current, draftRevRef.current);
        }}
      >
        {threadId && (
          <div
            className="group-thread m-0 mb-2 flex items-start justify-between gap-3 border-b border-line py-2 text-[0.8125rem] text-message-meta [grid-area:thread]"
            role="status"
          >
            <span className="min-w-0">
              <strong className="block text-ink">
                {threadUnavailable && !pending
                  ? "Original thread unavailable"
                  : "Replying in thread"}
              </strong>
              <small className="mt-1 line-clamp-2 text-[inherit]">
                {threadUnavailable && !pending
                  ? "This thread is no longer in the room. Choose New topic or reply to another message."
                  : replyingToLabel || "Earlier messages in this thread"}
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
          <div
            className="mention-list absolute bottom-[calc(100%+6px)] left-0 z-5 m-0 max-h-[220px] min-w-[220px] max-w-[calc(100%-24px)] overflow-y-auto rounded-xl border border-line bg-surface p-1.5 shadow-[0_10px_30px_#0003]"
            id={mentionList}
            role="listbox"
            aria-label="Assistants in this group"
          >
            {suggestions.map((member) => (
              <div
                key={member.member_id}
                id={`${mentionList}-${member.member_id}`}
                className="flex cursor-pointer items-baseline gap-2 rounded-lg px-2.5 py-2 text-sm aria-selected:bg-accent-soft [&_small]:text-muted-text"
                role="option"
                tabIndex={-1}
                aria-selected={member === chosen}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => accept(member.handle)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    accept(member.handle);
                  }
                }}
              >
                <strong>{member.display_name || member.profile}</strong>
                <small>@{member.handle}</small>
              </div>
            ))}
          </div>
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
              if (!busy && writable && !threadUnavailable && draftRef.current.trim())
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
                  const discarded = onDiscardPending();
                  if (!discarded) return;
                  const target = discarded.replyToId
                    ? { threadId: discarded.threadId, replyToId: discarded.replyToId }
                    : {};
                  onRestoreTarget({
                    threadId: target.threadId || "",
                    replyToId: target.replyToId || "",
                  });
                  saveDraftImmediate(discarded.text, target);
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
              disabled={busy || !writable || threadUnavailable || !draft.trim()}
            >
              <Icon name="send" size={19} />
            </button>
          )}
        </div>
      </form>
    </footer>
  );
});
