import { useEffect, useId, useInsertionEffect, useRef, useState, type SubmitEvent } from "react";
import { ApiError, queueApi } from "../client-api";
import { MAX_MESSAGE_TEXT, routeUrl } from "../shared/api";
import type { BotQueue, QueuePauseReason, QueuedMessage } from "../shared/queue";
import type { Bootstrap, Bot } from "../shared/types";
import { imeKey } from "../app/ime";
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

type QueueDraft = {
  id: string;
  text: string;
  original: string;
  baseRevision?: number | undefined;
  conflict?:
    | {
        latestText: string;
        latestRevision?: number | undefined;
      }
    | undefined;
};

type ClearTarget = {
  id: string;
  editRevision?: number | undefined;
  text: string;
};

const EDIT_CONFLICT =
  "This queued message was edited by someone else. Compare both versions before saving.";

function snapshotClearTargets(items: QueuedMessage[]): ClearTarget[] {
  return items.map((entry) => ({
    id: entry.id,
    editRevision: entry.editRevision,
    text: entry.text,
  }));
}

function sameClearTargets(a: ClearTarget[], b: ClearTarget[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        entry.id === other.id &&
        entry.editRevision === other.editRevision &&
        entry.text === other.text
      );
    })
  );
}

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
  // per keystroke (tests/chat/keystroke-delta-work.test.ts).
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
  moveProblem?: ((item: QueuedMessage) => string) | undefined;
  onMoveToDraft?: ((item: QueuedMessage, botId: string) => void) | undefined;
  canMoveToDraft: boolean;
}) {
  const [waiting, setWaiting] = useState(false);
  const live = useStreamUp(chatStream(bot.id));
  const queue = useResource<BotQueue>(routeUrl("GET /bots/:id/queue", { id: bot.id }), {
    load: (_, signal) => queueApi.read(bot.id, signal),
    // A turn that ends starts the next queued message, so the queue is read again then. So it is when
    // the stream connects, since a notice sent before that never arrives.
    deps: [active, live],
    ...(active || waiting ? { pollMs: live ? LIVE_POLL_MS : QUEUE_POLL_MS } : {}),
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
  const [drafts, setDrafts] = useState<Record<string, QueueDraft>>({});
  const [activeEditId, setActiveEditId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [confirmClearTargets, setConfirmClearTargets] = useState<ClearTarget[] | null>(null);
  const keepClearAllRef = useRef<HTMLButtonElement>(null);
  const clearAllTriggerRef = useRef<HTMLButtonElement>(null);
  const editFieldRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (activeEditId) editFieldRef.current?.focus();
  }, [activeEditId]);
  const [announcement, setAnnouncement] = useState("");
  const [prevBotId, setPrevBotId] = useState(bot.id);
  if (bot.id !== prevBotId) {
    setPrevBotId(bot.id);
    setDrafts({});
    setActiveEditId(null);
    setConfirmClearTargets(null);
    setAnnouncement("");
  }
  const controls = useRef(new Map<string, HTMLElement>());
  const focusNext = useRef<Focus | null>(null);
  const latestBotId = useRef(bot.id);
  const latestDrafts = useRef(drafts);
  useInsertionEffect(() => {
    latestBotId.current = bot.id;
    latestDrafts.current = drafts;
  });
  const headingId = useId();
  // An item that left the queue ends an unchanged edit, but preserves typed work for recovery.
  const itemIds = new Set(items.map((item) => item.id));
  const cleanRemovedIds = queue.data
    ? Object.values(drafts)
        .filter((draft) => !itemIds.has(draft.id) && draft.text === draft.original)
        .map((draft) => draft.id)
    : [];
  if (cleanRemovedIds.length > 0) {
    const removed = new Set(cleanRemovedIds);
    setDrafts((previous) => {
      const next = { ...previous };
      for (const id of removed) delete next[id];
      return next;
    });
    if (activeEditId && removed.has(activeEditId)) setActiveEditId(null);
  }
  const activeDraft =
    (activeEditId && (!queue.data || itemIds.has(activeEditId))
      ? drafts[activeEditId]
      : undefined) ?? null;
  const unsavedEdits = queue.data
    ? Object.values(drafts).filter(
        (draft) => !itemIds.has(draft.id) && draft.text !== draft.original,
      )
    : [];
  // Another member's private message stays theirs to change.
  const changeable = items.filter((item) => !item.restricted);
  const currentClearTargets = snapshotClearTargets(changeable);
  if (
    confirmClearTargets !== null &&
    (items.length <= 1 ||
      changeable.length === 0 ||
      !sameClearTargets(confirmClearTargets, currentClearTargets))
  ) {
    setConfirmClearTargets(null);
    setAnnouncement("The queue changed. Clear all was cancelled.");
  }
  const showingConfirmClearAll =
    confirmClearTargets !== null &&
    items.length > 1 &&
    changeable.length > 0 &&
    sameClearTargets(confirmClearTargets, currentClearTargets);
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
  }, [queue.data, activeDraft]);
  const loadFailed = Boolean(queue.error);
  const showLoadError = loadFailed && (active || items.length > 0);
  const showPanel =
    items.length > 0 || unsavedEdits.length > 0 || Boolean(action.error) || showLoadError;
  if (!showPanel && !announcement) return null;
  const paused = queue.data?.paused;

  const updateDraft = (
    id: string,
    updater: (current: QueueDraft | undefined) => QueueDraft | null,
  ) => {
    setDrafts((previous) => {
      const next = updater(previous[id]);
      if (next === null) {
        if (!(id in previous)) return previous;
        const copy = { ...previous };
        delete copy[id];
        return copy;
      }
      return { ...previous, [id]: next };
    });
  };
  const closeDraft = (id: string) => {
    updateDraft(id, () => null);
    setActiveEditId((current) => (current === id ? null : current));
  };
  const openEdit = (item: QueuedMessage) => {
    setDrafts((previous) =>
      previous[item.id]
        ? previous
        : {
            ...previous,
            [item.id]: {
              id: item.id,
              text: item.text,
              original: item.text,
              baseRevision: item.editRevision,
            },
          },
    );
    setActiveEditId(item.id);
  };

  const change = (
    work: () => Promise<BotQueue>,
    done: string,
    then?: {
      focus?: Focus;
      onSuccess?: (next: BotQueue) => void;
      onError?: (cause: unknown) => string | null | undefined;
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
        then?.onSuccess?.(next);
        if (then?.focus) focusNext.current = then.focus;
        setAnnouncement(done);
      },
      {
        onError: (cause) => {
          if (latestBotId.current !== targetBotId) return null;
          if (then?.onError) {
            const handled = then.onError(cause);
            if (handled !== undefined) return handled;
          }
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
  const move = (item: QueuedMessage, index: number, direction: "up" | "down") => {
    const beforeId = direction === "up" ? items[index - 1]?.id : items[index + 2]?.id;
    return change(
      () => queueApi.reorder(bot.id, item.id, beforeId ?? null),
      direction === "up" ? "Moved up." : "Moved down.",
      { focus: { id: item.id, control: direction } },
    );
  };
  const saveDraft = (item: QueuedMessage, expectedRevisionOverride?: number) => {
    const draft = drafts[item.id];
    if (!draft) return;
    const submittedText = draft.text;
    const expectedRevision = expectedRevisionOverride ?? draft.baseRevision;
    change(
      () => queueApi.edit(bot.id, item.id, submittedText, expectedRevision),
      "Saved the queued message.",
      {
        focus: { id: item.id, control: "edit" },
        onSuccess: (next) => {
          const saved = next.items.find((entry) => entry.id === item.id);
          const stillMatches = latestDrafts.current[item.id]?.text === submittedText;
          setDrafts((previous) => {
            const current = previous[item.id];
            if (!current) return previous;
            if (current.text === submittedText) {
              const copy = { ...previous };
              delete copy[item.id];
              return copy;
            }
            return {
              ...previous,
              [item.id]: {
                ...current,
                original: saved?.text ?? submittedText,
                baseRevision: saved?.editRevision ?? current.baseRevision,
                conflict: undefined,
              },
            };
          });
          if (stillMatches) {
            setActiveEditId((current) => (current === item.id ? null : current));
          }
        },
        onError: (cause) => {
          if (
            !(cause instanceof ApiError) ||
            cause.status !== 409 ||
            cause.code !== "queue_item_conflict"
          ) {
            return undefined;
          }
          const latestItem = cause.data?.item as QueuedMessage | undefined;
          const snapshotItems = cause.data?.items;
          if (Array.isArray(snapshotItems)) {
            const nextQueue: BotQueue = {
              items: snapshotItems as QueuedMessage[],
              ...(cause.data?.paused ? { paused: cause.data.paused as QueuePauseReason } : {}),
            };
            setWaiting(nextQueue.items.length > 0);
            queue.setData(nextQueue);
          } else {
            void queue.reload();
          }
          updateDraft(item.id, (current) => ({
            id: item.id,
            text: current?.text ?? submittedText,
            original: current?.original ?? item.text,
            baseRevision: current?.baseRevision ?? expectedRevision,
            conflict: {
              latestText: latestItem?.text ?? item.text,
              latestRevision: latestItem?.editRevision ?? item.editRevision,
            },
          }));
          setActiveEditId(item.id);
          return null;
        },
      },
    );
  };
  const save = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!activeDraft || activeDraft.conflict) return;
    const item = items.find((entry) => entry.id === activeDraft.id);
    if (!item) return;
    saveDraft(item);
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
    const targets = confirmClearTargets;
    setConfirmClearTargets(null);
    if (!targets || !sameClearTargets(targets, snapshotClearTargets(changeable))) {
      setAnnouncement("The queue changed. Clear all was cancelled.");
      return;
    }
    const targetBotId = bot.id;
    const ids = targets.map((entry) => entry.id).reverse();
    const all = targets.length === items.length;
    const cancelledIds = new Set<string>();
    // Clearing a message drops the edit of it. One that already started keeps its edit for recovery.
    const dropEdits = () => {
      setDrafts((previous) => {
        let changed = false;
        const next = { ...previous };
        for (const id of cancelledIds) {
          if (id in next) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : previous;
      });
      setActiveEditId((open) => (open && cancelledIds.has(open) ? null : open));
    };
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
            dropEdits();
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
      dropEdits();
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
          {items.length === 0 && showLoadError && (
            <div
              className="queue-load-error flex flex-wrap items-center justify-between gap-2 text-[0.8125rem] text-danger"
              role="alert"
            >
              <p className="m-0 min-w-0">Couldn&apos;t load queued messages.</p>
              <button
                type="button"
                className="queue-retry min-h-8 rounded-full px-2.5 py-1 text-xs coarse:min-h-[44px]"
                onClick={() => void queue.reload()}
              >
                Retry
              </button>
            </div>
          )}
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
                          Confirm clear ({confirmClearTargets?.length ?? 0})
                        </button>
                        <button
                          ref={keepClearAllRef}
                          type="button"
                          className="queue-clear-keep min-h-8 rounded-full px-2.5 py-1 text-xs coarse:min-h-[44px]"
                          disabled={action.busy}
                          onClick={() => setConfirmClearTargets(null)}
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
                        onClick={() => setConfirmClearTargets(snapshotClearTargets(changeable))}
                      >
                        Clear all
                      </button>
                    )}
                  </div>
                )}
              </div>
              {loadFailed && (
                <div
                  className="queue-stale mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[0.8125rem] text-attention"
                  role="status"
                >
                  <p className="m-0 min-w-0">
                    Couldn&apos;t refresh queue. Showing earlier messages.
                  </p>
                  <button
                    type="button"
                    className="queue-retry min-h-8 rounded-full px-2.5 py-1 text-xs coarse:min-h-[44px]"
                    onClick={() => void queue.reload()}
                  >
                    Retry
                  </button>
                </div>
              )}
              {paused && (
                <div className="queue-paused mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[0.8125rem] text-attention">
                  <p className="m-0 min-w-0">{PAUSED[paused]}</p>
                  {changeable.length > 0 && (
                    <button
                      type="button"
                      className="queue-resume min-h-11 rounded-full px-3 py-1.5"
                      disabled={disabled || action.busy}
                      onClick={() => {
                        const first = changeable[0];
                        if (first) sendNow(first);
                      }}
                    >
                      Resume queue
                    </button>
                  )}
                </div>
              )}
              <ol className="queue-list m-0 max-h-[13.5rem] list-none overflow-y-auto p-0">
                {items.map((item, index) => {
                  const rowDraft = drafts[item.id];
                  const editingDraft = activeDraft?.id === item.id ? activeDraft : null;
                  const original = editingDraft ? editingDraft.original : item.text;
                  const draft = editingDraft ? editingDraft.text : null;
                  const hasHiddenDirtyDraft =
                    !editingDraft && rowDraft !== undefined && rowDraft.text !== rowDraft.original;
                  const conflict = editingDraft ? editingDraft.conflict : undefined;
                  const attachments = [
                    ...new Map(item.attachments?.map((file) => [file.id, file])).values(),
                  ];
                  const attachmentCount = attachments.length;
                  const preview = item.text.trim() || (attachmentCount ? "Attachments only" : "");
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
                            ref={editFieldRef}
                            id={`queue-edit-${item.id}`}
                            className="w-full resize-y [font:inherit] text-sm"
                            rows={2}
                            maxLength={MAX_MESSAGE_TEXT}
                            value={draft}
                            disabled={disabled || action.busy}
                            onChange={(event) => {
                              const nextText = event.target.value;
                              updateDraft(item.id, (previous) =>
                                previous
                                  ? { ...previous, text: nextText }
                                  : {
                                      id: item.id,
                                      text: nextText,
                                      original: item.text,
                                      baseRevision: item.editRevision,
                                    },
                              );
                            }}
                            onKeyDown={(event) => {
                              if (imeKey(event.nativeEvent)) return;
                              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                                event.preventDefault();
                                if (
                                  !conflict &&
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
                              closeDraft(item.id);
                              focusNext.current = { id: item.id, control: "edit" };
                            }}
                          />
                          {conflict && (
                            <div
                              className="queue-conflict grid gap-1.5 rounded-lg border border-attention/40 bg-rail p-2 text-xs"
                              role="alert"
                            >
                              <p className="m-0 font-medium text-attention">{EDIT_CONFLICT}</p>
                              <p className="m-0 text-muted-text">
                                Latest saved version:{" "}
                                <span className="queue-conflict-latest whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                                  {conflict.latestText}
                                </span>
                              </p>
                              <div className="flex flex-wrap justify-end gap-1.5">
                                <button
                                  type="button"
                                  disabled={action.busy}
                                  onClick={() => {
                                    closeDraft(item.id);
                                    focusNext.current = { id: item.id, control: "edit" };
                                  }}
                                >
                                  Use latest
                                </button>
                                <button
                                  type="button"
                                  className="primary"
                                  disabled={
                                    disabled ||
                                    action.busy ||
                                    (!draft.trim() && attachmentCount === 0)
                                  }
                                  onClick={() => saveDraft(item, conflict.latestRevision)}
                                >
                                  Overwrite with mine
                                </button>
                              </div>
                            </div>
                          )}
                          <div className="queue-actions flex shrink-0 items-center justify-end gap-1.5">
                            <button
                              type="submit"
                              className="primary"
                              disabled={
                                disabled ||
                                action.busy ||
                                Boolean(conflict) ||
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
                                closeDraft(item.id);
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
                              {hasHiddenDirtyDraft && (
                                <span className="queue-unsaved-badge font-normal text-attention">
                                  {" "}
                                  · Unsaved edit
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
                                title={hasHiddenDirtyDraft ? "Resume editing" : "Edit"}
                                ref={ref(`${item.id}:edit`)}
                                disabled={itemControlsDisabled}
                                onClick={() => openEdit(item)}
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
          {unsavedEdits.map((unsavedEdit) => (
            <div
              key={unsavedEdit.id}
              className="queue-unsaved grid gap-2 border-t border-line pt-2 first:border-t-0 first:pt-0"
            >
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
                      closeDraft(unsavedEdit.id);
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
                    closeDraft(unsavedEdit.id);
                    setAnnouncement("Discarded unsaved edit.");
                  }}
                >
                  Discard
                </button>
              </div>
            </div>
          ))}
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
