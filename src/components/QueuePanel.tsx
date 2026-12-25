import { useEffect, useId, useInsertionEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, queueApi } from "../client-api";
import { MAX_MESSAGE_TEXT, routeUrl } from "../shared/api";
import type { BotQueue, QueuePauseReason, QueuedMessage } from "../shared/queue";
import type { Bootstrap, Bot } from "../shared/types";
import { botCapability } from "../app/harness";
import { chatStream, LIVE_POLL_MS, useStreamUp } from "../app/stream-health";
import { useAction } from "../app/use-action";
import { useConfirmFocus } from "../app/use-confirm-focus";
import { useResource } from "../app/use-resource";
import { QUEUE_EVENT } from "../app/use-conversation";
import { Icon, type IconName } from "./Icon";

/**
 * How often the queue is read while a turn runs or messages wait and the chat's stream is down. While it is
 * up, the stream says when the queue changes, so a read every LIVE_POLL_MS is only the safety net.
 */
export const QUEUE_POLL_MS = 3000;
const STARTED =
  "That message already started, so it can't be changed. The queue now shows what is still waiting.";
const PAUSED: Record<QueuePauseReason, string> = {
  failures: "Paused because the last two replies failed.",
  interrupted: "Paused because the last reply was interrupted.",
};
/** Character threshold above which a queued message offers Show more / Show less. */
export const LONG_QUEUED_TEXT_CHARS = 140;

export function isLongQueuedText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > LONG_QUEUED_TEXT_CHARS || trimmed.split("\n").length > 2;
}

export function queuedAttachmentIcon(mime: string): IconName {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf" || mime.startsWith("text/")) return "file-text";
  return "file";
}

export function queuedAttachmentKind(mime: string): string {
  if (mime.startsWith("image/")) return "Image";
  if (mime.startsWith("video/")) return "Video";
  if (mime.startsWith("audio/")) return "Audio";
  if (mime === "application/pdf") return "PDF";
  if (mime.startsWith("text/")) return "Text";
  return "File";
}

type Focus = { id: string; control: "edit" | "up" | "down" };

/**
 * Messages sent during a turn on a harness without native steering wait here for the next turn. The
 * panel appears above the message box only while at least one waits, and only for a bot with queue management.
 */
export function QueuePanel({
  boot,
  bot,
  active,
  disabled = false,
  onMoveToDraft,
  moveProblem,
  canMoveToDraft = true,
}: {
  boot: Bootstrap;
  bot: Bot;
  active: boolean;
  disabled?: boolean;
  /** Called after cancelling a queued item to restore its text and attachments into the target bot's draft. */
  moveProblem?: (item: QueuedMessage) => string;
  onMoveToDraft?: (item: QueuedMessage, botId: string) => void;
  /** False while the composer cannot accept restored draft content (e.g. a send is in flight). */
  canMoveToDraft?: boolean;
}) {
  // Most bots have no queue, so they mount none of its state: typing in their chat stays one commit
  // per keystroke (tests/keystroke-delta-work.test.ts).
  const supported = !!botCapability(boot, bot, "queueManagement")?.supported;
  return supported ? (
    <LiveQueue
      bot={bot}
      active={active}
      disabled={disabled}
      onMoveToDraft={onMoveToDraft}
      moveProblem={moveProblem}
      canMoveToDraft={canMoveToDraft}
    />
  ) : null;
}

function LiveQueue({
  bot,
  active,
  disabled,
  onMoveToDraft,
  moveProblem,
  canMoveToDraft,
}: {
  bot: Bot;
  active: boolean;
  disabled: boolean;
  moveProblem?: (item: QueuedMessage) => string;
  onMoveToDraft?: (item: QueuedMessage, botId: string) => void;
  canMoveToDraft: boolean;
}) {
  const [waiting, setWaiting] = useState(false);
  const live = useStreamUp(chatStream(bot.id));
  const queue = useResource<BotQueue>(routeUrl("GET /bots/:id/queue", { id: bot.id }), {
    load: (_, signal) => queueApi.read(bot.id, signal),
    // A turn that ends starts the next queued message, so the queue is read again then. So it is when
    // the stream connects, since a notice sent before that never arrives.
    deps: [active, live],
    pollMs: active || waiting ? (live ? LIVE_POLL_MS : QUEUE_POLL_MS) : undefined,
    wake: true,
    onData: (value) => setWaiting(value.items.length > 0),
  });
  const reloadQueue = queue.reload;
  useEffect(() => {
    const onQueue = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string }>).detail;
      if (detail?.botId === bot.id) void reloadQueue();
    };
    window.addEventListener(QUEUE_EVENT, onQueue);
    return () => window.removeEventListener(QUEUE_EVENT, onQueue);
  }, [bot.id, reloadQueue]);
  const items = queue.data?.items ?? [];
  const action = useAction();
  const [editing, setEditing] = useState<{ id: string; text: string; original: string } | null>(
    null,
  );
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const keepClearAllRef = useRef<HTMLButtonElement>(null);
  const clearAllTriggerRef = useRef<HTMLButtonElement>(null);
  const [announcement, setAnnouncement] = useState("");
  const [prevBotId, setPrevBotId] = useState(bot.id);
  if (bot.id !== prevBotId) {
    setPrevBotId(bot.id);
    setEditing(null);
    setConfirmClearAll(false);
    setAnnouncement("");
  }
  const controls = useRef(new Map<string, HTMLElement>());
  const focusNext = useRef<Focus | null>(null);
  const latestBotId = useRef(bot.id);
  useInsertionEffect(() => {
    latestBotId.current = bot.id;
  });
  const headingId = useId();
  // An item that left the queue ends an unchanged edit, but preserves typed work for recovery.
  const editingItem = editing ? items.find((item) => item.id === editing.id) : undefined;
  const activeEditing = editing && (!queue.data || editingItem) ? editing : null;
  const unsavedEdit =
    editing && queue.data && !editingItem && editing.text !== editing.original ? editing : null;
  if (editing && queue.data && !editingItem && editing.text === editing.original) {
    setEditing(null);
  }
  // Another member's private message stays theirs to change.
  const changeable = items.filter((item) => !item.restricted);
  const showingConfirmClearAll = confirmClearAll && items.length > 1 && changeable.length > 0;
  useConfirmFocus(showingConfirmClearAll, keepClearAllRef, clearAllTriggerRef);
  // Moving an item moves its row, which can drop focus; it lands back on the same control,
  // or the other move button once that one stops applying.
  useEffect(() => {
    const next = focusNext.current;
    if (!next) return;
    focusNext.current = null;
    const control = (name: Focus["control"]) =>
      controls.current.get(`${next.id}:${name}`) as HTMLButtonElement | undefined;
    const target = control(next.control);
    const fallback = next.control === "up" ? control("down") : control("up");
    (target && !target.disabled
      ? target
      : fallback && !fallback.disabled
        ? fallback
        : target
    )?.focus();
  }, [queue.data, activeEditing]);
  const showPanel = items.length > 0 || unsavedEdit !== null || Boolean(action.error);
  if (!showPanel && !announcement) return null;
  const paused = queue.data?.paused;

  const change = (
    work: () => Promise<BotQueue>,
    done: string,
    then?: {
      focus?: Focus;
      finishEdit?: boolean;
      /** Runs unconditionally as soon as `work()` succeeds, even if this panel unmounted or switched bots. */
      onDurableSuccess?: () => void;
    },
  ) => {
    const targetBotId = bot.id;
    void action.run(
      async ({ current }) => {
        const next = await work();
        then?.onDurableSuccess?.();
        if (!current() || latestBotId.current !== targetBotId) return;
        setWaiting(next.items.length > 0);
        queue.setData(next);
        if (then?.finishEdit) setEditing(null);
        if (then?.focus) focusNext.current = then.focus;
        setAnnouncement(done);
      },
      {
        onError: (cause) => {
          if (latestBotId.current !== targetBotId) return null;
          if (!(cause instanceof ApiError) || cause.status !== 409) return;
          void queue.reload();
          return STARTED;
        },
      },
    );
  };
  // An idle assistant sends at once; a running reply only lets the message jump the line.
  const sendNow = (item: QueuedMessage) =>
    change(
      () => queueApi.sendNow(bot.id, item.id),
      active ? "Moved to the front of the queue." : "Sending the message now.",
    );
  const move = (item: QueuedMessage, index: number, direction: "up" | "down") =>
    change(
      () =>
        queueApi.reorder(
          bot.id,
          item.id,
          direction === "up" ? items[index - 1]!.id : (items[index + 2]?.id ?? null),
        ),
      direction === "up" ? "Moved up." : "Moved down.",
      { focus: { id: item.id, control: direction } },
    );
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!activeEditing) return;
    const { id, text } = activeEditing;
    change(() => queueApi.edit(bot.id, id, text), "Saved the queued message.", {
      finishEdit: true,
      focus: { id, control: "edit" },
    });
  };
  const toggleExpanded = (id: string) =>
    setExpandedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const clearAll = () => {
    // Cancel from back to front so later messages do not race ahead while earlier ones are cleared.
    const targetBotId = bot.id;
    const ids = changeable.map((entry) => entry.id).reverse();
    const all = changeable.length === items.length;
    setConfirmClearAll(false);
    const cancelledIds = new Set<string>();
    // Clearing a message drops the edit of it. One that already started keeps its edit for recovery.
    const dropEdit = () => setEditing((open) => (open && cancelledIds.has(open.id) ? null : open));
    void action.run(async ({ current }) => {
      let latest: BotQueue | null = null;
      let skippedStarted = 0;
      for (const id of ids) {
        try {
          latest = await queueApi.cancel(targetBotId, id);
          cancelledIds.add(id);
        } catch (cause) {
          if (cause instanceof ApiError && cause.status === 409) {
            skippedStarted++;
            continue;
          }
          if (current() && latestBotId.current === targetBotId) {
            dropEdit();
            if (latest) {
              setWaiting(latest.items.length > 0);
              queue.setData(latest);
            } else {
              void queue.reload();
            }
          }
          throw cause;
        }
      }
      if (!current() || latestBotId.current !== targetBotId) return;
      if (latest) {
        setWaiting(latest.items.length > 0);
        queue.setData(latest);
      } else {
        void queue.reload();
      }
      dropEdit();
      const cancelled = cancelledIds.size;
      setAnnouncement(
        skippedStarted > 0
          ? `Cleared ${cancelled} queued ${cancelled === 1 ? "message" : "messages"}. ${skippedStarted} already started.`
          : `Cleared ${all ? "all " : ""}${cancelled} queued ${all || cancelled !== 1 ? "messages" : "message"}.`,
      );
    });
  };
  const ref = (key: string) => (element: HTMLElement | null) => {
    if (element) controls.current.set(key, element);
    else controls.current.delete(key);
  };
  return (
    <>
      {showPanel && (
        <section
          className="queue-panel m-0 mb-2.5 min-w-0 rounded-[18px] border border-line bg-raised py-2 pr-2 pl-3.5 shadow-[0_5px_18px_#1b251a05]"
          aria-labelledby={items.length > 0 ? headingId : undefined}
          aria-label={items.length > 0 ? undefined : "Queued messages"}
        >
          {items.length > 0 && (
            <>
              <div className="queue-header mt-0.5 mb-1 flex flex-wrap items-center justify-between gap-2">
                <h2
                  className="queue-heading m-0 flex min-w-0 items-center gap-1.5 text-[0.8125rem] font-semibold text-ink [&_svg]:shrink-0 [&_svg]:text-brand"
                  id={headingId}
                >
                  <Icon name="scroll" size={15} />
                  {items.length === 1 ? "1 message queued" : `${items.length} messages queued`}
                  {!paused && (
                    <span className="queue-hint truncate font-normal text-muted-text">
                      · sends after the current reply
                    </span>
                  )}
                </h2>
                {items.length > 1 && changeable.length > 0 && (
                  <div className="queue-header-actions flex shrink-0 items-center gap-1">
                    {showingConfirmClearAll ? (
                      <>
                        <button
                          type="button"
                          className="queue-clear-confirm danger min-h-8 rounded-full px-2.5 py-1 text-xs coarse:min-h-[44px]"
                          disabled={disabled || action.busy}
                          onClick={clearAll}
                        >
                          Confirm clear ({changeable.length})
                        </button>
                        <button
                          ref={keepClearAllRef}
                          type="button"
                          className="queue-clear-keep min-h-8 rounded-full px-2.5 py-1 text-xs coarse:min-h-[44px]"
                          disabled={action.busy}
                          onClick={() => setConfirmClearAll(false)}
                        >
                          Keep
                        </button>
                      </>
                    ) : (
                      <button
                        ref={clearAllTriggerRef}
                        type="button"
                        className="queue-clear-all min-h-8 border-0 px-2 py-1 text-xs text-muted-text hover:enabled:text-danger coarse:min-h-[44px]"
                        disabled={disabled || action.busy}
                        onClick={() => setConfirmClearAll(true)}
                      >
                        Clear all
                      </button>
                    )}
                  </div>
                )}
              </div>
              {paused && (
                <div className="queue-paused mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[0.8125rem] text-attention">
                  <p className="m-0 min-w-0">{PAUSED[paused]}</p>
                  {changeable.length > 0 && (
                    <button
                      type="button"
                      className="queue-resume min-h-11 rounded-full px-3 py-1.5"
                      disabled={disabled || action.busy}
                      onClick={() => sendNow(changeable[0]!)}
                    >
                      Resume queue
                    </button>
                  )}
                </div>
              )}
              <ol className="queue-list m-0 max-h-[13.5rem] list-none overflow-y-auto p-0">
                {items.map((item, index) => {
                  const original = item.text;
                  const draft = activeEditing?.id === item.id ? activeEditing.text : null;
                  const attachments = [
                    ...new Map(item.attachments?.map((file) => [file.id, file])).values(),
                  ];
                  const attachmentCount = attachments.length;
                  const preview = original.trim() || (attachmentCount ? "Attachments only" : "");
                  const alreadyNext = active && index === 0 && item.priority === "send_now";
                  // Editing one item never locks move/send/cancel controls on other queued items.
                  const itemControlsDisabled = disabled || action.busy || draft !== null;
                  const expanded = expandedIds.has(item.id);
                  const longText = isLongQueuedText(preview);
                  return (
                    <li
                      className="queue-item flex min-w-0 items-start gap-2 border-t border-line py-1.5 first:border-t-0 phone:flex-wrap"
                      key={item.id}
                    >
                      {draft !== null ? (
                        <form className="queue-edit grid min-w-0 flex-1 gap-1.5" onSubmit={save}>
                          <label className="sr-only" htmlFor={`queue-edit-${item.id}`}>
                            Edit queued message {index + 1}
                          </label>
                          <textarea
                            id={`queue-edit-${item.id}`}
                            className="w-full resize-y [font:inherit] text-sm"
                            rows={2}
                            autoFocus
                            maxLength={MAX_MESSAGE_TEXT}
                            value={draft}
                            disabled={disabled || action.busy}
                            onChange={(event) =>
                              setEditing((previous) =>
                                previous && previous.id === item.id
                                  ? { ...previous, text: event.target.value }
                                  : previous,
                              )
                            }
                            onKeyDown={(event) => {
                              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                                event.preventDefault();
                                if (
                                  !disabled &&
                                  !action.busy &&
                                  draft !== original &&
                                  (draft.trim() || attachmentCount > 0)
                                )
                                  event.currentTarget.form?.requestSubmit();
                                return;
                              }
                              if (event.key !== "Escape") return;
                              event.preventDefault();
                              event.stopPropagation();
                              setEditing(null);
                              focusNext.current = { id: item.id, control: "edit" };
                            }}
                          />
                          <div className="queue-actions flex shrink-0 items-center justify-end gap-1.5">
                            <button
                              type="submit"
                              className="primary"
                              disabled={
                                disabled ||
                                action.busy ||
                                (!draft.trim() && attachmentCount === 0) ||
                                draft === original
                              }
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              disabled={action.busy}
                              onClick={() => {
                                setEditing(null);
                                focusNext.current = { id: item.id, control: "edit" };
                              }}
                            >
                              Keep original
                            </button>
                          </div>
                        </form>
                      ) : (
                        <>
                          <div className="queue-body min-w-0 flex-1">
                            <p
                              className={`queue-text m-0 min-w-0 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]${expanded ? "" : " line-clamp-2"}`}
                            >
                              {preview}
                              {item.priority === "send_now" && (
                                <span className="queue-hint truncate font-normal text-muted-text">
                                  {" "}
                                  · Next up
                                </span>
                              )}
                            </p>
                            {longText && (
                              <button
                                type="button"
                                className="queue-expand mt-0.5 inline-flex items-center border-0 bg-transparent p-0 text-xs font-medium text-brand hover:enabled:bg-transparent hover:enabled:underline coarse:min-h-[44px]"
                                aria-expanded={expanded}
                                onClick={() => toggleExpanded(item.id)}
                              >
                                {expanded ? "Show less" : "Show more"}
                              </button>
                            )}
                            {attachmentCount > 0 && (
                              <ul
                                className="queue-attachments m-0 mt-1 flex list-none flex-wrap gap-1 p-0"
                                aria-label={`${attachmentCount} ${attachmentCount === 1 ? "attachment" : "attachments"}`}
                              >
                                {attachments.map((file) => {
                                  const kind = queuedAttachmentKind(file.mime);
                                  return (
                                    <li
                                      key={file.id}
                                      className="queue-attachment-pill inline-flex max-w-[14rem] items-center gap-1 rounded-full border border-line bg-rail px-2 py-0.5 text-xs text-muted-text"
                                      title={`${file.name} (${kind})`}
                                    >
                                      <Icon name={queuedAttachmentIcon(file.mime)} size={12} />
                                      <span className="truncate">{file.name}</span>
                                    </li>
                                  );
                                })}
                              </ul>
                            )}
                          </div>
                          {!item.restricted && (
                            <div className="queue-actions flex shrink-0 items-center gap-0.5 phone:w-full phone:justify-end">
                              <button
                                type="button"
                                className="icon-button h-9 w-9 coarse:h-[44px] coarse:w-[44px]"
                                aria-label={`Edit queued message ${index + 1}`}
                                title="Edit"
                                ref={ref(`${item.id}:edit`)}
                                disabled={itemControlsDisabled}
                                onClick={() =>
                                  setEditing({ id: item.id, text: original, original })
                                }
                              >
                                <Icon name="pencil" size={16} />
                              </button>
                              <button
                                type="button"
                                className="icon-button h-9 w-9 coarse:h-[44px] coarse:w-[44px]"
                                aria-label={`Move queued message ${index + 1} up`}
                                title="Move up"
                                ref={ref(`${item.id}:up`)}
                                disabled={itemControlsDisabled || index === 0}
                                onClick={() => move(item, index, "up")}
                              >
                                <Icon name="chevron-up" size={16} />
                              </button>
                              <button
                                type="button"
                                className="icon-button h-9 w-9 coarse:h-[44px] coarse:w-[44px]"
                                aria-label={`Move queued message ${index + 1} down`}
                                title="Move down"
                                ref={ref(`${item.id}:down`)}
                                disabled={itemControlsDisabled || index === items.length - 1}
                                onClick={() => move(item, index, "down")}
                              >
                                <Icon name="chevron-down" size={16} />
                              </button>
                              <button
                                type="button"
                                className="queue-send flex min-h-9 items-center gap-1.5 rounded-[18px] px-3 py-1.5 text-[0.8125rem] coarse:min-h-[44px]"
                                aria-label={`Send queued message ${index + 1} now`}
                                disabled={itemControlsDisabled || alreadyNext}
                                onClick={() => sendNow(item)}
                              >
                                <Icon name="send" size={14} />
                                <span>
                                  {alreadyNext ? "Next up" : active ? "Send next" : "Send now"}
                                </span>
                              </button>
                              {onMoveToDraft && (
                                <button
                                  type="button"
                                  className="icon-button queue-to-draft h-9 w-9 coarse:h-[44px] coarse:w-[44px]"
                                  aria-label={`Move queued message ${index + 1} to draft`}
                                  title="Move to draft"
                                  disabled={itemControlsDisabled || !canMoveToDraft}
                                  onClick={() => {
                                    const problem = moveProblem?.(item);
                                    if (problem) {
                                      action.setError(problem);
                                      return;
                                    }
                                    const targetBotId = bot.id;
                                    change(
                                      () => queueApi.cancel(targetBotId, item.id),
                                      "Saved the queued message for your draft.",
                                      { onDurableSuccess: () => onMoveToDraft(item, targetBotId) },
                                    );
                                  }}
                                >
                                  <Icon name="undo" size={16} />
                                </button>
                              )}
                              <button
                                type="button"
                                className="icon-button queue-cancel h-9 w-9 hover:enabled:text-danger coarse:h-[44px] coarse:w-[44px]"
                                aria-label={`Cancel queued message ${index + 1}`}
                                title="Cancel"
                                disabled={itemControlsDisabled}
                                onClick={() =>
                                  change(
                                    () => queueApi.cancel(bot.id, item.id),
                                    "Cancelled the message.",
                                  )
                                }
                              >
                                <Icon name="close" size={16} />
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </li>
                  );
                })}
              </ol>
            </>
          )}
          {unsavedEdit && (
            <div className="queue-unsaved grid gap-2 border-t border-line pt-2 first:border-t-0 first:pt-0">
              <p className="m-0 text-[0.8125rem] font-medium text-attention">
                That message already started. Your edit was not sent.
              </p>
              <p className="queue-unsaved-text m-0 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
                {unsavedEdit.text}
              </p>
              <div className="queue-actions flex flex-wrap items-center justify-end gap-1.5">
                {onMoveToDraft && (
                  <button
                    type="button"
                    className="primary min-h-9 rounded-full px-3 py-1 text-xs coarse:min-h-[44px]"
                    disabled={disabled || !canMoveToDraft}
                    onClick={() => {
                      onMoveToDraft({ id: unsavedEdit.id, text: unsavedEdit.text }, bot.id);
                      setEditing(null);
                      setAnnouncement("Moved your edit to the message box.");
                    }}
                  >
                    Move to message box
                  </button>
                )}
                <button
                  type="button"
                  className="min-h-9 rounded-full px-3 py-1 text-xs coarse:min-h-[44px]"
                  onClick={() => {
                    setEditing(null);
                    setAnnouncement("Discarded unsaved edit.");
                  }}
                >
                  Discard
                </button>
              </div>
            </div>
          )}
          {action.error && (
            <p className="queue-error mt-1.5 mb-0.5 text-[0.8125rem] text-danger" role="alert">
              {action.error}
            </p>
          )}
        </section>
      )}
      <p className="sr-only" role="status">
        {announcement}
      </p>
    </>
  );
}
