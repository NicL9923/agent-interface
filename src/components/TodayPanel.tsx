import { routeUrl } from "../shared/api";
import { questionSummary } from "../shared/questions";
import { Fragment, useEffect, useRef, useState } from "react";
import { request } from "../client-api";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { FormMessage } from "./ui/form-message";
import { ActionConfirmationCard } from "./ActionConfirmationCard";
import { Avatar, stateLabels } from "./Avatar";
import { Icon } from "./Icon";
import { When } from "./When";
import { MessageMarkdown } from "./MessageMarkdown";
import { EmailDraftCard } from "./EmailDraftCard";
import { TodayReminders } from "./TodayReminders";
import { AttentionCard } from "../app/AttentionCard";
import { downloadIcs } from "../lib/ics";
import { Dialog } from "./ui/dialog";
import { isTimeInQuietHours } from "../shared/quiet-hours";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";
import { eventHeadline } from "../shared/event-copy";
import { mainBot } from "../shared/main-assistant";
import { eventCalendarFile, eventGoogleCalendarUrl } from "../shared/reply-cards";
import {
  TASK_STATUS_LABELS,
  type NativeTask,
  type TaskListResponse,
  type UpdateTaskInput,
} from "../shared/tasks";
import type { Bootstrap, Bot } from "../shared/types";
import type { TodayItem, TodayLearningProposal, TodayReadyDraft } from "../shared/experience";

const TODAY_SECTION_CLASS =
  "today-section mt-7 [&>h2]:mb-3 [&_h2]:m-0 [&_h2]:text-xs [&_h2]:leading-[1.5] [&_h2]:font-[650] [&_h2]:tracking-[0.07em] [&_h2]:text-muted-text [&_h2]:uppercase [&_h2>span]:ml-1 [&_h2>span]:tabular-nums";
const TODAY_HEADING_CLASS =
  "today-section-heading flex flex-wrap items-center justify-between gap-x-4 gap-y-1 [&_button]:min-h-9 [&_button]:border-0 [&_button]:px-0 [&_button]:py-2 [&_button]:text-left [&_button]:text-[0.8125rem] [&_button]:text-brand phone:[&_button]:min-h-[44px]";
const TODAY_ROW_CLASS =
  "today-row flex min-h-[72px] w-full items-center gap-3 rounded-[10px] border-0 px-3 py-3.5 text-left phone:px-2 [&>.icon]:text-muted-text [&_small]:mt-1 [&_small]:block [&_small]:text-[0.8125rem] [&_small]:leading-[1.5] [&_small]:text-muted-text [&_small]:[overflow-wrap:anywhere] [&_strong]:block [&_strong]:text-[0.9375rem] [&_strong]:leading-[1.5] [&_strong]:font-semibold [&_strong]:[overflow-wrap:anywhere]";
const TODAY_TRIAGE_CARD_CLASS =
  "today-triage-card grid min-w-0 grid-cols-1 gap-2 rounded-2xl border border-line bg-raised px-4 py-3.5 [overflow-wrap:anywhere] [&_button]:inline-flex [&_button]:min-h-9 [&_button]:items-center [&_button]:gap-1.5 [&_button]:px-3 [&_button]:py-2 [&_button]:text-sm phone:[&_button]:min-h-[44px]";
const TODAY_TRIAGE_TOP_CLASS =
  "today-triage-top flex flex-wrap items-center justify-between gap-2 text-[0.8125rem] text-muted-text";
const TODAY_PILL_CLASS =
  "today-pill inline-flex items-center rounded-full bg-accent-soft px-[9px] py-0.5 text-xs font-semibold text-brand";
const TODAY_SUMMARY_TEXT_CLASS =
  "today-triage-summary m-0 text-sm leading-[1.55] whitespace-pre-wrap [overflow-wrap:anywhere]";
const TODAY_PREVIEW_CLASS =
  "today-triage-preview preserve-lines m-0 rounded-[10px] bg-surface px-2.5 py-2 text-sm leading-[1.55] whitespace-pre-wrap text-muted-text [overflow-wrap:anywhere]";
const TODAY_EMPTY_CLASS = "today-empty my-4 text-sm leading-[1.6] text-muted-text";

function attentionCopy(item: TodayItem) {
  if (item.error)
    return {
      title: item.error,
      reason: "Disconnected",
      action: "Reconnect",
      failed: true,
      inlineClarify: false,
    };
  const question = item.attention[0];
  if (question)
    return {
      title: question.kind === "clarify" ? questionSummary(question) : question.title,
      reason:
        question.kind === "clarify"
          ? "Question"
          : question.kind === "secure"
            ? "Secure request"
            : question.kind === "computer"
              ? "Computer"
              : "Needs your help",
      action: question.kind === "clarify" ? "Answer" : "Review",
      failed: false,
      inlineClarify: question.kind === "clarify",
    };
  const failed = item.activity.state === "failed" || item.activity.state === "interrupted";
  return {
    title: item.activity.detail || stateLabels[item.activity.state],
    reason: stateLabels[item.activity.state],
    action: failed ? "View error" : "Review",
    failed,
    inlineClarify: false,
  };
}

/** How soon Today asks again while an assistant's read had not finished when the server answered. */
export const TODAY_RECHECK_MS = 2_000;

function LearningProposalCard({
  item,
  onDone,
  onOpenMemory,
  onError,
}: {
  item: TodayLearningProposal;
  onDone: () => void;
  onOpenMemory?: () => void;
  onError: (message: string) => void;
}) {
  const review = useAction();
  const busy = review.busy;
  const [expanded, setExpanded] = useState(false);
  const fullText = item.revision.next.text;
  const previousText = item.revision.previous?.text ?? "";
  const needsExpand = fullText.length > 260 || Boolean(previousText);
  function decide(action: "approve" | "reject") {
    void review.run(
      async () => {
        onError("");
        await request(
          action === "approve"
            ? "POST /bots/:id/learning/proposals/:revisionId/approve"
            : "POST /bots/:id/learning/proposals/:revisionId/reject",
          { params: { id: item.botId, revisionId: item.revision.id } },
        );
      },
      {
        onSuccess: onDone,
        onError: (err) => {
          onError(err instanceof Error ? err.message : "Could not review proposal.");
          return null;
        },
      },
    );
  }
  return (
    <article className={TODAY_TRIAGE_CARD_CLASS}>
      <div className={TODAY_TRIAGE_TOP_CLASS}>
        <span className={TODAY_PILL_CLASS}>
          {item.revision.target === "memory" ? "Memory update" : "Skill update"}
        </span>
        <small>
          {item.botName} · {item.revision.name}
        </small>
      </div>
      <strong>{item.revision.next.title || item.revision.name}</strong>
      {item.revision.reason && <p className={TODAY_SUMMARY_TEXT_CLASS}>{item.revision.reason}</p>}
      {expanded && previousText && (
        <div className="today-proposal-diff m-0 rounded-[10px] bg-surface px-2.5 py-2 text-[0.8125rem] leading-[1.5] whitespace-pre-wrap [overflow-wrap:anywhere]">
          <small className="muted">Previous:</small>
          <p className={TODAY_PREVIEW_CLASS}>{previousText}</p>
          <small className="muted">Proposed:</small>
        </div>
      )}
      <p className={TODAY_PREVIEW_CLASS}>
        {expanded ? fullText : fullText.slice(0, 260)}
        {!expanded && fullText.length > 260 ? "…" : ""}
      </p>
      <div className="today-triage-buttons flex flex-wrap items-center gap-2">
        <Button className="primary" disabled={busy} onClick={() => decide("approve")}>
          Approve
        </Button>
        <Button disabled={busy} onClick={() => decide("reject")}>
          Reject
        </Button>
        {needsExpand && (
          <Button disabled={busy} onClick={() => setExpanded((value) => !value)}>
            {expanded ? "Show less" : previousText ? "View diff" : "Read full"}
          </Button>
        )}
        {onOpenMemory && (
          <Button disabled={busy} onClick={onOpenMemory}>
            Memory settings
          </Button>
        )}
      </div>
    </article>
  );
}

function draftKey(entry: TodayReadyDraft) {
  return JSON.stringify([entry.botId, entry.messageId, entry.card.id]);
}

function ReviewCard({
  entry,
  onReviewed,
  onOpen,
}: {
  entry: TodayReadyDraft;
  onReviewed: () => void;
  onOpen: () => void;
}) {
  const { botId, messageId, card } = entry;
  const review = useAction();
  return (
    <article className={TODAY_TRIAGE_CARD_CLASS} aria-label={card.title}>
      <div className={TODAY_TRIAGE_TOP_CLASS}>
        <span className={TODAY_PILL_CLASS}>
          {card.type === "email" ? "Email draft" : "Calendar proposal"}
        </span>
        <small>
          {entry.botName}
          {entry.createdAt && (
            <>
              {" "}
              · <When value={entry.createdAt} inline />
            </>
          )}
        </small>
      </div>
      <strong>{card.title}</strong>
      {card.type === "email" ? (
        <div className="grid min-w-0 gap-2 text-sm [&_.actions]:my-1 [&_.actions]:gap-2 [&_.button-link]:px-3 [&_.button-link]:py-2">
          <EmailDraftCard card={card} previous={entry.previous} />
        </div>
      ) : (
        <>
          <p className="m-0 text-sm">
            <When value={card.start} relative={false} />
            {card.end && (
              <>
                {" "}
                to <When value={card.end} from={card.start} relative={false} />
              </>
            )}
            {card.location && ` · ${card.location}`}
          </p>
          {card.description && <p className={TODAY_PREVIEW_CLASS}>{card.description}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <a
              className="primary inline-flex min-h-10 items-center gap-1.5 rounded-[10px] px-3 py-2 text-sm no-underline"
              href={eventGoogleCalendarUrl(card)}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Icon name="today" size={16} /> Open in Calendar
            </a>
            <Button onClick={() => downloadIcs(card.title, eventCalendarFile(card))}>
              <Icon name="download" size={16} /> Download ICS
            </Button>
          </div>
          <small className="muted">Save the event in your calendar to add it.</small>
        </>
      )}
      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <Button className="border-transparent text-brand" onClick={onOpen}>
          Open source
        </Button>
        <Button
          title="Remove from Today without sending or scheduling anything"
          disabled={review.busy}
          onClick={() =>
            void review.run(
              async () => {
                const receipt = await request("PUT /today/reviewed", {
                  body: { botId, messageId, cardId: card.id },
                });
                if (!receipt?.ok) throw new Error("Could not mark this item reviewed. Try again.");
              },
              { onSuccess: onReviewed },
            )
          }
        >
          <Icon name="check" size={16} /> {review.busy ? "Saving…" : "Mark reviewed"}
        </Button>
      </div>
      {review.error && <FormMessage tone="error">{review.error}</FormMessage>}
    </article>
  );
}

// A datetime-local input takes a wall time. Use the offset on the chosen day, including DST.
function localTime(date: Date) {
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function taskAudience(bot?: Bot) {
  if (!bot) return "Visible to everyone with access to this chat";
  return bot.shared || !bot.ownerId ? "Shared with your household" : "Only you can open this chat";
}

function followUpHint(date: Date, preferences: Bootstrap["preferences"]) {
  const { checkIns, notifications } = preferences;
  const lines = [];
  if (!checkIns?.enabled) lines.push("Check-ins are off.");
  else if (isTimeInQuietHours("22:00", "07:00", checkIns.timezone, date))
    lines.push("Check-ins pause during quiet hours, 10 PM to 7 AM in " + checkIns.timezone + ".");
  else
    lines.push(
      "Check-ins run about every " +
        (checkIns.everyHours === 1 ? "hour." : checkIns.everyHours + " hours."),
    );
  if (
    notifications?.quietStart &&
    notifications.quietEnd &&
    isTimeInQuietHours(
      notifications.quietStart,
      notifications.quietEnd,
      notifications.timezone,
      date,
    )
  )
    lines.push("Notifications are quiet at this time.");
  return lines.join(" ");
}

function TaskCard({
  task,
  bootstrap,
  due = false,
  onDone,
  onCompleted,
  onOpen,
}: {
  task: NativeTask;
  bootstrap: Bootstrap;
  due?: boolean;
  onDone: (saved?: NativeTask) => Promise<void>;
  /** Mark done saved: the task as it was and as the server now has it. */
  onCompleted?: (before: NativeTask, saved: NativeTask) => void;
  onOpen: (botId: string, messageId?: string) => void;
}) {
  const { busy, error, run, setError } = useAction();
  const [form, setForm] = useState<"edit" | "reply" | "followUp" | null>(null);
  const [more, setMore] = useState(false);
  const [deleting, setDeleting] = useState<NativeTask | null>(null);
  const assistant = bootstrap.bots.find((bot) => bot.id === task.botId);
  const [followUp, setFollowUp] = useState("");
  const localDate = new Date(followUp);
  const validTime = !!followUp && localTime(localDate) === followUp;
  const [editTitle, setEditTitle] = useState(task.title);
  const [editNotes, setEditNotes] = useState(task.notes);
  const [feedback, setFeedback] = useState("");

  // Today refreshes while the form is open. Save against the version the person started editing.
  const [editRevision, setEditRevision] = useState(task.revision);
  const changedWhileEditing = !!form && editRevision !== task.revision;
  const deliveryPending = task.delivery && task.delivery !== "accepted";

  function openForm(next: typeof form) {
    setError("");
    setEditRevision(task.revision);
    setForm(next);
    setMore(false);
  }

  function update(patch: Omit<UpdateTaskInput, "revision">) {
    if (changedWhileEditing) return;
    void run(async () => {
      let saved: NativeTask | undefined;
      try {
        const result = await request("PATCH /tasks/:id", {
          params: { id: task.id },
          body: { ...patch, revision: form ? editRevision : task.revision },
        });
        saved = result.task;
        setForm(null);
        setFeedback("");
        if (patch.status === "done") onCompleted?.(task, saved);
      } finally {
        await onDone(saved);
      }
    });
  }

  function remove() {
    if (!deleting || deleting.revision !== task.revision) return;
    void run(async () => {
      try {
        await request("DELETE /tasks/:id", {
          params: { id: task.id },
          query: { revision: deleting.revision },
        });
      } finally {
        setDeleting(null);
        await onDone();
      }
    });
  }

  const needsReply = task.status === "needs_input" && !deliveryPending;
  const done = task.status === "done";
  const complete = (
    <Button
      className={task.status === "ready_for_review" && !deliveryPending ? "primary" : undefined}
      disabled={busy}
      onClick={() => update({ status: "done" })}
    >
      <Icon name="check" size={15} /> Mark done
    </Button>
  );

  return (
    <article
      id={`today-task-${task.id}`}
      aria-label={task.title}
      tabIndex={-1}
      className={`${TODAY_TRIAGE_CARD_CLASS} today-task-card mb-2.5 scroll-mt-4 status-${task.status}${due ? " border-l-4 border-l-attention" : ""}`}
    >
      <div className={TODAY_TRIAGE_TOP_CLASS}>
        <span
          className={`${TODAY_PILL_CLASS} status-${task.status}${task.status === "needs_input" ? " bg-[color-mix(in_srgb,var(--attention)_16%,transparent)] text-attention" : ""}`}
        >
          {deliveryPending
            ? task.delivery === "failed"
              ? "Delivery failed"
              : "Delivery unconfirmed"
            : TASK_STATUS_LABELS[task.status]}
        </span>
        <small>
          {assistant?.name || task.botName || task.botId} · <When value={task.updatedAt} inline />
          <br />
          {taskAudience(assistant)}
        </small>
      </div>
      {error && <FormMessage tone="error">{error}</FormMessage>}
      {changedWhileEditing && (
        <p role="alert">
          This task changed. Copy your edits, then cancel to see the latest version.
        </p>
      )}
      {form === "edit" ? (
        <form
          className="today-triage-controls grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!editTitle.trim() || changedWhileEditing) return;
            update({ title: editTitle.trim(), notes: editNotes });
          }}
        >
          <p className={TODAY_SUMMARY_TEXT_CLASS}>
            Edits update the task only. Send new instructions in chat.
          </p>
          <Input
            aria-label="Task title"
            value={editTitle}
            maxLength={200}
            disabled={busy}
            onChange={(event) => setEditTitle(event.target.value)}
          />
          <Input
            aria-label="Task notes"
            placeholder="Notes (optional)"
            maxLength={10000}
            value={editNotes}
            disabled={busy}
            onChange={(event) => setEditNotes(event.target.value)}
          />
          <div className="today-triage-buttons flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              className="primary"
              disabled={busy || changedWhileEditing || !editTitle.trim()}
            >
              Save
            </Button>
            <Button
              type="button"
              disabled={busy}
              onClick={() => {
                setEditTitle(task.title);
                setEditNotes(task.notes);
                openForm(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <>
          <strong>{task.title}</strong>
          {task.followUpAt && task.status !== "done" && (
            <p
              className={`m-0 flex flex-wrap items-center gap-1.5 text-sm font-medium ${due ? "text-attention" : "text-muted-text"}`}
            >
              <Icon name="today" size={15} />
              {due ? "Follow-up due" : "Follow up"}{" "}
              <When value={task.followUpAt} relative={false} inline />
            </p>
          )}
          {task.summary && <p className={TODAY_SUMMARY_TEXT_CLASS}>{task.summary}</p>}
          {task.notes && (
            <p className={`${TODAY_SUMMARY_TEXT_CLASS} muted preserve-lines`}>{task.notes}</p>
          )}
          {form === "followUp" && (
            <form
              className="grid min-w-0 gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (validTime) update({ followUpAt: localDate.toISOString() });
              }}
            >
              <label className="grid min-w-0 gap-1 text-sm">
                Follow-up date and time (local)
                <Input
                  type="datetime-local"
                  required
                  disabled={busy}
                  value={followUp}
                  onChange={(event) => setFollowUp(event.target.value)}
                />
              </label>
              {validTime && (
                <p className={TODAY_SUMMARY_TEXT_CLASS}>
                  Appears as due in Today <When value={localDate} relative={false} inline />.{" "}
                  {followUpHint(localDate, bootstrap.preferences)} For an alert at a specific time,
                  add a reminder.
                </p>
              )}
              {followUp && !validTime && (
                <FormMessage tone="error">Choose a valid time in your time zone.</FormMessage>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  className="primary"
                  disabled={busy || changedWhileEditing || !validTime}
                >
                  Save follow-up
                </Button>
                {task.followUpAt && (
                  <Button
                    disabled={busy || changedWhileEditing}
                    onClick={() => update({ followUpAt: null })}
                  >
                    Clear follow-up
                  </Button>
                )}
                <Button disabled={busy} onClick={() => openForm(null)}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
          {form === "reply" && (
            <div className="today-triage-controls grid gap-2">
              <Input
                aria-label="Your reply"
                placeholder={
                  task.status === "needs_input" ? "Reply to continue…" : "What needs changes?"
                }
                maxLength={4000}
                value={feedback}
                disabled={busy}
                onChange={(event) => setFeedback(event.target.value)}
              />
              <div className="today-triage-buttons flex flex-wrap items-center gap-2">
                <Button
                  className="primary"
                  disabled={busy || changedWhileEditing || !feedback.trim()}
                  onClick={() =>
                    update({
                      status: "working",
                      feedback: feedback.trim(),
                      notify: true,
                    })
                  }
                >
                  {task.status === "needs_input" ? "Send reply" : "Send back"}
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => {
                    openForm(null);
                    setFeedback("");
                  }}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
          {!form && (
            <>
              {done && (
                <p className={TODAY_SUMMARY_TEXT_CLASS}>
                  Reopen only updates the task. Ask to resume also sends the current task and notes
                  to {assistant?.name || task.botName || task.botId}.
                </p>
              )}
              <div className="today-triage-buttons flex flex-wrap items-center gap-2">
                {deliveryPending &&
                  (task.deliverySender === bootstrap.user.id ? (
                    <Button
                      className="primary"
                      disabled={busy}
                      onClick={() => update({ retryDelivery: true })}
                    >
                      Retry delivery
                    </Button>
                  ) : (
                    <span>Only the sender can retry delivery.</span>
                  ))}
                {done ? (
                  <>
                    <Button disabled={busy} onClick={() => update({ reopen: true })}>
                      Reopen
                    </Button>
                    <Button disabled={busy} onClick={() => update({ resume: true })}>
                      Ask to resume
                    </Button>
                  </>
                ) : needsReply ? (
                  <Button className="primary" disabled={busy} onClick={() => openForm("reply")}>
                    Reply
                  </Button>
                ) : (
                  !deliveryPending && complete
                )}
                {!done && !deliveryPending && (
                  <Button
                    disabled={busy}
                    onClick={() => {
                      const date = task.followUpAt ? new Date(task.followUpAt) : new Date();
                      if (!task.followUpAt) date.setDate(date.getDate() + 1);
                      setFollowUp(localTime(date));
                      openForm("followUp");
                    }}
                  >
                    <Icon name="today" size={15} />{" "}
                    {needsReply || task.status === "ready_for_review"
                      ? "Later"
                      : task.followUpAt
                        ? "Reschedule"
                        : "Follow up"}
                  </Button>
                )}
                <Button
                  disabled={busy}
                  aria-expanded={more}
                  onClick={() => setMore((value) => !value)}
                >
                  More
                </Button>
              </div>
              {more && (
                <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2">
                  {task.status === "ready_for_review" && !deliveryPending && (
                    <Button disabled={busy} onClick={() => openForm("reply")}>
                      Request changes
                    </Button>
                  )}
                  <Button
                    disabled={busy}
                    onClick={() => onOpen(task.botId, task.sourceMessageId ?? undefined)}
                  >
                    Open chat
                  </Button>
                  {!done && !deliveryPending && (
                    <Button
                      disabled={busy}
                      onClick={() => {
                        setEditTitle(task.title);
                        setEditNotes(task.notes);
                        openForm("edit");
                      }}
                    >
                      Edit task
                    </Button>
                  )}
                  {(needsReply || deliveryPending) && !done && complete}
                  <Button disabled={busy} className="text-danger" onClick={() => setDeleting(task)}>
                    Delete task
                  </Button>
                </div>
              )}
              {deleting && (
                <Dialog
                  initialFocus="button"
                  aria-label={`Delete ${deleting.title}?`}
                  className="m-auto max-h-[90dvh] w-[min(420px,90vw)] overflow-auto rounded-2xl border border-line bg-raised p-5 text-ink backdrop:bg-black/50"
                  onClose={() => setDeleting(null)}
                  onCancel={(event) => {
                    if (busy) event.preventDefault();
                  }}
                >
                  <strong>Delete "{deleting.title}"?</strong>
                  <p>This permanently removes the task for everyone who can see it.</p>
                  {deleting.revision !== task.revision && (
                    <p role="alert">
                      This task changed. Keep it and review the latest version of "{task.title}"
                      before deleting.
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button disabled={busy} onClick={() => setDeleting(null)}>
                      Keep task
                    </Button>
                    <Button
                      className="text-danger"
                      disabled={busy || deleting.revision !== task.revision}
                      onClick={remove}
                    >
                      Delete task
                    </Button>
                  </div>
                </Dialog>
              )}
            </>
          )}
        </>
      )}
    </article>
  );
}

function needsTaskDecision(task: NativeTask) {
  return (
    task.status === "ready_for_review" ||
    task.status === "needs_input" ||
    (task.delivery && task.delivery !== "accepted")
  );
}

function useTaskAgenda(tasks: NativeTask[], checkedAt: string) {
  const [lastDeadline, setLastDeadline] = useState(0);
  const now = Math.max(lastDeadline, checkedAt ? Date.parse(checkedAt) : 0);
  const due: NativeTask[] = [];
  const needsDecision: NativeTask[] = [];
  const remaining: NativeTask[] = [];
  let nextDeadline = Infinity;

  for (const task of tasks) {
    const deadline = task.followUpAt ? Date.parse(task.followUpAt) : Infinity;
    if (deadline <= now) due.push(task);
    else {
      if (deadline < nextDeadline) nextDeadline = deadline;
      (needsTaskDecision(task) ? needsDecision : remaining).push(task);
    }
  }
  due.sort((a, b) => Date.parse(a.followUpAt!) - Date.parse(b.followUpAt!));
  // A deadline can pass between polls, or while an unchanged overview is cached.
  useEffect(() => {
    if (!Number.isFinite(nextDeadline)) return;
    const delay = nextDeadline - now;
    if (delay > 2_147_483_647) return; // A later poll will bring it within setTimeout's range.
    const timeout = setTimeout(() => setLastDeadline(nextDeadline), delay);
    return () => clearTimeout(timeout);
  }, [nextDeadline, now]);
  return { due, needsDecision, remaining };
}

function SummaryCount({
  count,
  label,
  target,
  icon,
}: {
  count: number;
  label: string;
  target: string;
  icon: "hand" | "today" | "check";
}) {
  return (
    <Button
      className="grid min-w-0 content-start gap-1 rounded-none border-0 px-4 py-3 text-left text-[0.8125rem] leading-snug text-muted-text disabled:cursor-default disabled:opacity-100 phone:px-2 phone:text-xs"
      disabled={!count}
      onClick={() => {
        const destination = document.getElementById(target);
        destination?.focus({ preventScroll: true });
        destination?.scrollIntoView?.({ block: "start" });
      }}
    >
      <strong
        className={`flex items-center gap-2 text-xl font-semibold tabular-nums ${count ? (icon === "today" ? "text-attention" : "text-brand") : "text-muted-text"}`}
      >
        <Icon name={icon} size={17} />
        {count}
      </strong>{" "}
      <span>{label}</span>
    </Button>
  );
}

// Read the same number of pages on refresh so edits on later pages stay current.
async function taskPages(
  status: "open" | "done",
  first: TaskListResponse,
  extraPages: number,
  signal: AbortSignal,
) {
  const tasks = new Map(first.tasks.map((task) => [task.id, task]));
  let nextOffset = first.nextOffset;
  for (let i = 0; i < extraPages && nextOffset !== undefined; i++) {
    const page = await request("GET /tasks", { query: { status, offset: nextOffset }, signal });
    for (const task of page.tasks) tasks.set(task.id, task);
    nextOffset = page.nextOffset;
  }
  return { tasks: [...tasks.values()], nextOffset };
}

export function TodayPanel({
  bootstrap,
  onOpen,
  onOpenMessage,
  onOpenBotMemory,
  onOutputs,
  onBrainDump,
  notify,
}: {
  bootstrap: Bootstrap;
  onOpen: (botId: string, routineId?: string) => void;
  onOpenMessage?: (botId: string, messageId: string) => void;
  onOpenBotMemory?: (bot: Bot) => void;
  onOutputs?: () => void;
  onBrainDump?: () => void;
  /** Shows the app's short notice, with Undo when there is something to take back. */
  notify?: (message: string, undo?: () => void) => void;
}) {
  // A 304 keeps generatedAt, so record when this client last confirmed the overview.
  const [checkedAt, setCheckedAt] = useState("");
  const [triageError, setTriageError] = useState("");
  const [expandedQuestion, setExpandedQuestion] = useState<string | null>(null);
  const [addingTask, setAddingTask] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
  const [openPages, setOpenPages] = useState(0);
  const [donePages, setDonePages] = useState(0);
  const completedTasksResource = useResource(
    showCompleted ? routeUrl("GET /tasks", {}, { status: "done" }) : null,
    {
      load: async (_, signal) =>
        taskPages(
          "done",
          await request("GET /tasks", { query: { status: "done" }, signal }),
          donePages,
          signal,
        ),
      deps: [checkedAt, donePages],
    },
  );
  const completedTasks = completedTasksResource.data?.tasks ?? [];
  const [taskTitle, setTaskTitle] = useState("");
  const [taskNotes, setTaskNotes] = useState("");
  const [taskBotId, setTaskBotId] = useState(
    () => bootstrap.preferences.mainBotId || bootstrap.bots[0]?.id || "",
  );
  const createTask = useAction();
  const creatingTask = createTask.busy;
  const [waiting, setWaiting] = useState(false);
  const openAt = (botId: string, messageId?: string) => {
    if (messageId && onOpenMessage) onOpenMessage(botId, messageId);
    else onOpen(botId);
  };
  const today = useResource(routeUrl("GET /today", {}), {
    load: async (_, signal) => {
      const snapshot = await request("GET /today", { query: { pending: "1" }, signal });
      if (!openPages || snapshot.nextTaskOffset === undefined) return snapshot;
      const page = await taskPages(
        "open",
        { tasks: snapshot.tasks ?? [], nextOffset: snapshot.nextTaskOffset },
        openPages,
        signal,
      );
      return { ...snapshot, tasks: page.tasks, nextTaskOffset: page.nextOffset };
    },
    deps: [bootstrap.user.id, openPages],
    pollMs: waiting ? TODAY_RECHECK_MS : 30_000,
    onData: (snapshot) => {
      setCheckedAt(new Date().toISOString());
      setWaiting(snapshot.items.some((item) => item.pending));
    },
  });
  const { data: overview, loading } = today;
  const seen = useAction();
  const error = triageError || seen.error || today.error;
  const items = overview?.items || [];
  const confirmations = overview?.confirmations || [];
  const learningProposals = overview?.learningProposals || [];
  const tasks = overview?.tasks?.filter((task) => task.status !== "done") ?? [];
  const readyDrafts = overview?.readyDrafts || [];
  const morningBrief = overview?.morningBrief;
  const main = mainBot(bootstrap.preferences, bootstrap.bots);
  // A failure is a problem to look at, not a decision: nothing is waiting on an answer.
  const failing = (item: TodayItem) =>
    !!item.error ||
    (!item.attention.length && ["interrupted", "failed"].includes(item.activity.state));
  const problems = items.filter(failing);
  const requests = items.filter(
    (item) => !failing(item) && (item.attention.length || item.activity.state === "blocked"),
  );
  const { due, needsDecision, remaining } = useTaskAgenda(tasks, checkedAt);
  // A task waiting on you counts once, as needing you, even when its follow-up is also due.
  const dueDecisions = due.filter(needsTaskDecision);
  const followUps = due.filter((task) => !needsTaskDecision(task));
  const decisionTasks = [...dueDecisions, ...needsDecision];
  const counts = overview?.taskCounts;
  const partial = overview?.nextTaskOffset !== undefined;
  // The server's totals leave due tasks out of decisions. Correct them for deadlines that passed
  // since it counted, while later pages are still unloaded.
  const becameDue =
    partial && overview
      ? dueDecisions.filter(
          (task) => Date.parse(task.followUpAt!) > Date.parse(overview.generatedAt),
        ).length
      : 0;
  const needCount =
    requests.length +
    confirmations.length +
    learningProposals.length +
    readyDrafts.length +
    (partial && counts
      ? Math.max(counts.decisions - becameDue + dueDecisions.length, decisionTasks.length)
      : decisionTasks.length);
  const followUpCount =
    partial && counts
      ? Math.max(counts.due - (dueDecisions.length - becameDue), followUps.length)
      : followUps.length;
  const openCount = counts?.open ?? tasks.length;
  const active = items.filter(
    (item) => !item.error && ["thinking", "working", "waiting"].includes(item.activity.state),
  );
  const working = active.filter(
    (item) => ![...requests, ...problems].some((other) => other.botId === item.botId),
  );
  const caughtUp =
    !today.error &&
    !needCount &&
    !problems.length &&
    !followUpCount &&
    !overview?.events.length &&
    !overview?.hasMore &&
    !working.length &&
    !openCount;
  // The chosen assistant can be removed or unshared while this stays mounted.
  const assigned =
    bootstrap.bots.find((bot) => bot.id === taskBotId) ??
    bootstrap.bots.find((bot) => bot.id === bootstrap.preferences.mainBotId) ??
    bootstrap.bots[0];
  const bot = (id: string) => bootstrap.bots.find((value) => value.id === id);
  const avatar = (id: string, name: string) => (
    <span className="today-avatar flex h-9 w-9 flex-[0_0_36px]" aria-hidden="true">
      <Avatar avatar={bot(id)?.avatar} name={name} state="idle" size={36} reducedMotion />
    </span>
  );
  const markCaughtUp = () =>
    overview &&
    seen.run(async () => {
      await request("PUT /today/seen", {
        body: { seenAt: overview.generatedAt, frontier: overview.frontier },
      });
      await today.reload();
    });
  const files = items.filter((item) => item.files.length);
  // The server answers without an assistant whose read is slow and lists it as unchecked; that read goes on, so Today asks again soon.
  const pending = items.filter((item) => item.pending);
  const unchecked =
    overview?.unavailableBots.filter(
      (id) => !items.some((item) => item.botId === id && (item.error || item.pending)),
    ) || [];
  const reload = today.reload;

  function refreshTasks(saved?: NativeTask) {
    // Keep the acknowledged revision usable even if the subsequent overview fails.
    if (saved) {
      today.setData(
        (current) =>
          current && {
            ...current,
            tasks: current.tasks?.map((item) =>
              item.id === saved.id && item.revision <= saved.revision ? saved : item,
            ),
          },
      );
    }
    return reload();
  }

  // The server reopens a done task as working, so Undo puts its earlier status back too. Each
  // step names the revision it saw, so a task someone else changed meanwhile is left alone.
  async function reopen(before: NativeTask, done: NativeTask) {
    try {
      const patch = async (body: UpdateTaskInput) =>
        (await request("PATCH /tasks/:id", { params: { id: done.id }, body })).task;
      let saved = await patch({ revision: done.revision, reopen: true });
      if (saved.status !== before.status)
        saved = await patch({ revision: saved.revision, status: before.status });
      await refreshTasks(saved);
    } catch (err) {
      notify?.(`Couldn't undo. ${err instanceof Error ? err.message : "Try again."}`);
      await reload();
    }
  }

  function completed(before: NativeTask, saved: NativeTask) {
    notify?.(`Marked done: ${before.title}`, () => void reopen(before, saved));
  }

  // One flat list of keyed cards preserves the editor and its opening revision
  // when a task moves between groups during a refresh.
  const taskRows = (group: NativeTask[], title?: string, count?: number) =>
    group.map((task, index) => (
      <Fragment key={`task-${task.id}`}>
        {title && index === 0 && (
          <div className={TODAY_SECTION_CLASS}>
            <h2>
              {title} <span>{count}</span>
            </h2>
          </div>
        )}
        <TaskCard
          bootstrap={bootstrap}
          task={task}
          due={due.includes(task)}
          onDone={refreshTasks}
          onCompleted={completed}
          onOpen={openAt}
        />
      </Fragment>
    ));

  function reviewed(entry: TodayReadyDraft) {
    // Drop any poll started before this receipt. Keep other cards and newer revisions.
    const key = draftKey(entry);
    today.setData(
      (current) =>
        current && {
          ...current,
          readyDrafts: current.readyDrafts?.filter((item) => draftKey(item) !== key),
        },
    );
    void reload();
  }

  const pendingTaskRequest = useRef<{ key: string; requestId: string } | null>(null);

  function submitNewTask(event: React.FormEvent) {
    event.preventDefault();
    const target = assigned?.id;
    const title = taskTitle.trim();
    const notes = taskNotes.trim();
    if (!target || !title || creatingTask) return;
    const key = JSON.stringify([target, title, notes]);
    if (pendingTaskRequest.current?.key !== key) {
      pendingTaskRequest.current = { key, requestId: crypto.randomUUID() };
    }
    const { requestId } = pendingTaskRequest.current;
    void createTask.run(
      async ({ current }) => {
        setTriageError("");
        await request("POST /tasks", {
          body: {
            requestId,
            botId: target,
            title,
            ...(notes ? { notes } : {}),
            notify: true,
          },
        });
        if (!current()) return;
        pendingTaskRequest.current = null;
        setTaskTitle("");
        setTaskNotes("");
        setAddingTask(false);
        await today.reload();
      },
      {
        onError: (err) => {
          setTriageError(err instanceof Error ? err.message : "Could not create task.");
          return null;
        },
      },
    );
  }

  const attentionRow = (item: TodayItem) => {
    const copy = attentionCopy(item);
    const clarify = copy.inlineClarify
      ? item.attention.find((req) => req.kind === "clarify")
      : undefined;
    const isExpanded = Boolean(clarify && expandedQuestion === `${item.botId}:${clarify.id}`);
    const panelId = clarify ? `today-inline-${item.botId}-${clarify.id}` : undefined;
    return (
      <div key={item.botId} className="today-attention-entry">
        <button
          className={`${TODAY_ROW_CLASS} relative rounded-none px-0 py-4 hover:enabled:bg-[color-mix(in_srgb,var(--accent-soft)_45%,var(--raised))] focus-visible:rounded-[10px] focus-visible:outline-offset-[-3px] phone:gap-3 phone:px-0`}
          type="button"
          aria-expanded={clarify ? isExpanded : undefined}
          aria-controls={panelId}
          onClick={() =>
            clarify
              ? setExpandedQuestion(isExpanded ? null : `${item.botId}:${clarify.id}`)
              : onOpen(item.botId)
          }
        >
          {avatar(item.botId, item.botName)}
          <span className="today-row-copy min-w-0 flex-1">
            <strong>{copy.title}</strong>
            <small>
              {item.botName} ·{" "}
              <span
                className={
                  copy.failed ? "today-reason failed text-danger" : "today-reason text-attention"
                }
              >
                {copy.reason}
              </span>
            </small>
          </span>
          <span className="today-row-action flex-none rounded-full bg-accent-soft px-[9px] py-[5px] text-xs leading-[1.5] font-semibold text-brand">
            {clarify ? (isExpanded ? "Hide" : "Answer inline") : copy.action}
          </span>
        </button>
        {isExpanded && clarify && (
          <div id={panelId} className="today-inline-question grid gap-2 px-1 pt-0 pb-3">
            <AttentionCard
              request={clarify}
              botId={item.botId}
              report={(message) => {
                setTriageError(message);
                if (!message) void today.reload();
              }}
            />
            <div className="today-inline-question-footer flex justify-end">
              <Button onClick={() => onOpen(item.botId)}>Open {item.botName}</Button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="today-panel min-h-0 flex-1 overflow-y-auto px-8 pt-6 pb-12 phone:px-4 phone:pt-5 phone:pb-9">
      <div className="today-content mx-auto w-full max-w-[720px] [overflow-wrap:anywhere] [&_button]:max-w-full [&_button]:whitespace-normal">
        <div className="today-status mb-5 flex flex-wrap items-center justify-between gap-3 phone:mb-4 phone:gap-1 [&>button]:inline-flex [&>button]:min-h-11 [&>button]:shrink-0 [&>button]:items-center [&>button]:gap-1.5 [&>button]:px-2.5 [&>button]:py-[7px] [&>button]:text-[0.8125rem]">
          <p
            className="muted today-timestamp m-0 text-[0.8125rem] leading-[1.5]"
            role={overview ? undefined : "status"}
            title="Updates every 30 seconds"
          >
            {overview ? (
              <>
                Checked <When value={checkedAt || overview.generatedAt} inline />
              </>
            ) : loading ? (
              "Checking your assistants..."
            ) : (
              "Today is unavailable right now."
            )}
          </p>
          <div className="today-status-actions inline-flex flex-wrap items-center gap-2 [&>button]:inline-flex [&>button]:min-h-11 [&>button]:items-center [&>button]:gap-1.5 [&>button]:px-2.5 [&>button]:py-[7px] [&>button]:text-[0.8125rem]">
            {main && onBrainDump && (
              <button type="button" onClick={onBrainDump}>
                <Icon name="sparkle" size={16} />
                Brain dump
              </button>
            )}
            {onOutputs && (
              <button type="button" onClick={onOutputs}>
                <Icon name="file-text" size={16} />
                Outputs
              </button>
            )}
            <button type="button" disabled={loading} onClick={() => void today.reload()}>
              <Icon name="refresh" size={16} />
              Refresh
            </button>
          </div>
        </div>
        {error && (
          <FormMessage tone="error">{error} Loaded results may be out of date.</FormMessage>
        )}
        {overview && (
          <>
            <div
              className="today-summary @container mb-5"
              role="group"
              aria-label="Household activity"
            >
              <div className="grid grid-cols-3 divide-x divide-line rounded-2xl border border-line bg-raised p-1 @max-[20rem]:grid-cols-1 @max-[20rem]:divide-x-0 @max-[20rem]:divide-y">
                <SummaryCount
                  icon="hand"
                  count={needCount}
                  label={needCount === 1 ? "thing needs you" : "things need you"}
                  target="today-needs-title"
                />
                <SummaryCount
                  icon="today"
                  count={followUpCount}
                  label={followUpCount === 1 ? "follow-up due" : "follow-ups due"}
                  target={followUps[0] ? `today-task-${followUps[0].id}` : "today-more-tasks"}
                />
                <SummaryCount
                  icon="check"
                  count={overview.events.length}
                  label={overview.events.length === 1 ? "new result" : "new results"}
                  target="today-recap-title"
                />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[0.8125rem] text-muted-text tabular-nums">
                {caughtUp && (
                  <span className="today-clear inline-flex items-center gap-1.5 font-semibold text-brand">
                    <Icon name="check" size={16} />
                    {overview.unavailableBots.length
                      ? "No requests in checked assistants"
                      : "All clear"}
                  </span>
                )}
                {!!problems.length && (
                  <Button
                    className="min-h-11 border-0 bg-transparent px-1 py-0 text-[0.8125rem] font-semibold text-danger underline"
                    onClick={() => {
                      const heading = document.getElementById("today-problems-title");
                      heading?.focus({ preventScroll: true });
                      heading?.scrollIntoView?.({ block: "start" });
                    }}
                  >
                    {problems.length} {problems.length === 1 ? "problem" : "problems"}
                  </Button>
                )}
                {!!working.length && <span>{working.length} working now</span>}
                {!!openCount && (
                  <span>
                    {openCount} open {openCount === 1 ? "task" : "tasks"}
                  </span>
                )}
              </div>
            </div>

            {[
              <Fragment key="needs">
                {!!needCount && (
                  <div className={`${TODAY_SECTION_CLASS} today-attention`}>
                    <h2 id="today-needs-title" tabIndex={-1} className="scroll-mt-4">
                      Needs you <span>{needCount}</span>
                    </h2>
                    {confirmations.length > 0 && (
                      <div className="today-triage-stack mb-3 grid gap-2.5">
                        {confirmations.map((item) => (
                          <ActionConfirmationCard
                            key={item.id}
                            item={item}
                            showBotName
                            onDone={() => void today.reload()}
                            onOpen={(id) => onOpen(id)}
                          />
                        ))}
                      </div>
                    )}
                    {!!requests.length && (
                      <div className="today-attention-list mb-2.5 rounded-2xl border border-line bg-raised px-[11px] phone:px-[7px] [&_.today-attention-entry+.today-attention-entry_.today-row]:before:absolute [&_.today-attention-entry+.today-attention-entry_.today-row]:before:top-0 [&_.today-attention-entry+.today-attention-entry_.today-row]:before:right-0 [&_.today-attention-entry+.today-attention-entry_.today-row]:before:left-12 [&_.today-attention-entry+.today-attention-entry_.today-row]:before:h-px [&_.today-attention-entry+.today-attention-entry_.today-row]:before:bg-line [&_.today-attention-entry+.today-attention-entry_.today-row]:before:content-['']">
                        {requests.map(attentionRow)}
                      </div>
                    )}
                  </div>
                )}
              </Fragment>,
              ...taskRows(decisionTasks),
              <Fragment key="needs-rest">
                {readyDrafts.length > 0 && (
                  <div className="today-triage-stack mb-3 grid gap-2.5">
                    {readyDrafts.map((entry) => (
                      <ReviewCard
                        key={draftKey(entry)}
                        entry={entry}
                        onOpen={() => openAt(entry.botId, entry.messageId)}
                        onReviewed={() => reviewed(entry)}
                      />
                    ))}
                  </div>
                )}
                {learningProposals.length > 0 && (
                  <div className="today-triage-stack mb-3 grid gap-2.5">
                    {learningProposals.map((item) => {
                      const targetBot = bot(item.botId);
                      return (
                        <LearningProposalCard
                          key={`${item.botId}:${item.revision.id}`}
                          item={item}
                          onDone={() => void today.reload()}
                          onOpenMemory={
                            targetBot && onOpenBotMemory
                              ? () => onOpenBotMemory(targetBot)
                              : undefined
                          }
                          onError={setTriageError}
                        />
                      );
                    })}
                  </div>
                )}
                {!!problems.length && (
                  <section
                    className={`${TODAY_SECTION_CLASS} today-problems`}
                    aria-labelledby="today-problems-title"
                  >
                    <h2 id="today-problems-title" tabIndex={-1} className="scroll-mt-4">
                      Problems <span>{problems.length}</span>
                    </h2>
                    <div className="today-problem-list rounded-2xl border border-line bg-raised px-[11px] phone:px-[7px] [&_.today-attention-entry+.today-attention-entry_.today-row]:before:absolute [&_.today-attention-entry+.today-attention-entry_.today-row]:before:top-0 [&_.today-attention-entry+.today-attention-entry_.today-row]:before:right-0 [&_.today-attention-entry+.today-attention-entry_.today-row]:before:left-12 [&_.today-attention-entry+.today-attention-entry_.today-row]:before:h-px [&_.today-attention-entry+.today-attention-entry_.today-row]:before:bg-line [&_.today-attention-entry+.today-attention-entry_.today-row]:before:content-['']">
                      {problems.map(attentionRow)}
                    </div>
                  </section>
                )}
              </Fragment>,
              <TodayReminders key="reminders" />,
              ...taskRows(followUps, "Follow-ups due", followUpCount),
              (tasks.length > 0 || addingTask || bootstrap.bots.length > 0) && (
                <div key="tasks" className={TODAY_SECTION_CLASS}>
                  <div className={TODAY_HEADING_CLASS}>
                    {(remaining.length > 0 || !openCount || addingTask) && (
                      <h2 id="today-tasks-title">
                        {decisionTasks.length || followUps.length ? "Other open tasks" : "Tasks"}
                      </h2>
                    )}
                    <div className="today-status-actions inline-flex flex-wrap items-center gap-2 [&>button]:inline-flex [&>button]:min-h-11 [&>button]:items-center [&>button]:gap-1.5 [&>button]:px-2.5 [&>button]:py-[7px] [&>button]:text-[0.8125rem]">
                      <button type="button" onClick={() => setShowCompleted((visible) => !visible)}>
                        {showCompleted ? "Hide completed tasks" : "Completed tasks"}
                        {counts && ` (${counts.completed})`}
                      </button>
                      {bootstrap.bots.length > 0 && (
                        <button type="button" onClick={() => setAddingTask((open) => !open)}>
                          {addingTask ? "Cancel" : "+ New task"}
                        </button>
                      )}
                    </div>
                  </div>
                  {addingTask && (
                    <form
                      className="today-task-form mb-3 grid gap-2 rounded-[14px] border border-line bg-raised px-3.5 py-3"
                      onSubmit={submitNewTask}
                    >
                      <Input
                        aria-label="Task title"
                        placeholder="Task title"
                        value={taskTitle}
                        maxLength={200}
                        onChange={(event) => setTaskTitle(event.target.value)}
                      />
                      <div className="today-task-form-row grid items-center gap-2 [grid-template-columns:minmax(120px,180px)_1fr] max-[720px]:grid-cols-1">
                        <NativeSelect
                          aria-label="Assign assistant"
                          value={assigned?.id ?? ""}
                          onChange={(event) => setTaskBotId(event.target.value)}
                        >
                          {bootstrap.bots.map((entry) => (
                            <option key={entry.id} value={entry.id}>
                              {entry.name}
                            </option>
                          ))}
                        </NativeSelect>
                        <Input
                          aria-label="Task notes"
                          placeholder="Notes (optional)"
                          maxLength={10000}
                          value={taskNotes}
                          onChange={(event) => setTaskNotes(event.target.value)}
                        />
                      </div>
                      <p className={TODAY_SUMMARY_TEXT_CLASS}>
                        Sends the task and notes in chat. {taskAudience(assigned)}.
                      </p>
                      <div>
                        <Button
                          type="submit"
                          className="primary"
                          disabled={creatingTask || !taskTitle.trim() || !assigned}
                        >
                          Assign to {assigned?.name ?? "assistant"}
                        </Button>
                      </div>
                    </form>
                  )}
                  {!tasks.length && !addingTask && (
                    <p className={TODAY_EMPTY_CLASS}>
                      No open tasks. Assistants add background tasks here for your sign-off.
                    </p>
                  )}
                </div>
              ),
              ...taskRows(remaining),
            ]}
            {partial && (
              <Button
                id="today-more-tasks"
                disabled={loading}
                onClick={() => setOpenPages((n) => n + 1)}
              >
                Show more open tasks
              </Button>
            )}
            {showCompleted && (
              <div className="today-triage-stack mb-3">
                {completedTasksResource.error ? (
                  <p role="alert">{completedTasksResource.error}</p>
                ) : completedTasksResource.loading && !completedTasks.length ? (
                  <p role="status">Loading completed tasks…</p>
                ) : completedTasks.length ? (
                  completedTasks.map((task) => (
                    <TaskCard
                      key={task.id}
                      bootstrap={bootstrap}
                      task={task}
                      onDone={reload}
                      onOpen={openAt}
                    />
                  ))
                ) : (
                  <p className={TODAY_EMPTY_CLASS}>No completed tasks yet.</p>
                )}
                {completedTasksResource.data?.nextOffset !== undefined && (
                  <Button
                    disabled={completedTasksResource.loading}
                    onClick={() => setDonePages((n) => n + 1)}
                  >
                    Show more completed tasks
                  </Button>
                )}
              </div>
            )}

            {morningBrief && (
              <section
                className={`${TODAY_SECTION_CLASS} today-brief`}
                aria-labelledby="today-brief-title"
              >
                <div className={TODAY_HEADING_CLASS}>
                  <h2 id="today-brief-title">Morning brief</h2>
                  <button
                    type="button"
                    onClick={() => openAt(morningBrief.botId, morningBrief.messageId)}
                  >
                    Open {morningBrief.botName}
                  </button>
                </div>
                <article className={TODAY_TRIAGE_CARD_CLASS}>
                  <div className={TODAY_TRIAGE_TOP_CLASS}>
                    <span className={TODAY_PILL_CLASS}>{morningBrief.botName}</span>
                    <small>
                      <When value={morningBrief.createdAt} inline />
                    </small>
                  </div>
                  <div className="today-brief-body m-0 text-sm leading-[1.55] [overflow-wrap:anywhere]">
                    <MessageMarkdown text={morningBrief.text} hideInteractive />
                  </div>
                </article>
              </section>
            )}

            <section className={TODAY_SECTION_CLASS} aria-labelledby="today-recap-title">
              <div className={TODAY_HEADING_CLASS}>
                <h2 id="today-recap-title" tabIndex={-1} className="scroll-mt-4">
                  Since you were away
                </h2>
                {(overview.events.length > 0 || overview.hasMore) && (
                  <button type="button" disabled={seen.busy} onClick={() => void markCaughtUp()}>
                    {overview.hasMore ? "Mark this page caught up" : "Mark caught up"}
                  </button>
                )}
              </div>
              <p className="today-section-note mt-1 mb-3 text-xs leading-[1.5] text-muted-text">
                Since <When value={overview.since} inline />
              </p>
              {!overview.events.length && !overview.hasMore && (
                <p className={TODAY_EMPTY_CLASS}>
                  {caughtUp && !overview.unavailableBots.length
                    ? "You're caught up. New results will appear here."
                    : "No new recap results."}
                </p>
              )}
              {overview.events.map((event) => {
                const name = bot(event.botId)?.name || "Assistant";
                return (
                  <button
                    className={TODAY_ROW_CLASS}
                    type="button"
                    key={event.id}
                    onClick={() =>
                      event.routineId ? onOpen(event.botId, event.routineId) : onOpen(event.botId)
                    }
                  >
                    {avatar(event.botId, name)}
                    <span className="today-row-copy min-w-0 flex-1">
                      <strong>{eventHeadline(event)}</strong>
                      <small>
                        {name} · <When value={event.occurredAt} />
                      </small>
                    </span>
                    <Icon name="chevron" size={16} />
                  </button>
                );
              })}
              {overview.hasMore && (
                <p className="today-section-note today-more mt-2 mr-3 mb-0 ml-[60px] text-xs leading-[1.5] text-muted-text phone:ml-14">
                  More results are waiting. Mark this page caught up to see them.
                </p>
              )}
            </section>
            {(!!working.length || !!overview.upcoming?.length) && (
              <section className={TODAY_SECTION_CLASS} aria-labelledby="today-next-title">
                <h2 id="today-next-title">Up next</h2>
                {working.map((item) => (
                  <button
                    className={TODAY_ROW_CLASS}
                    type="button"
                    key={item.botId}
                    onClick={() => onOpen(item.botId)}
                  >
                    {avatar(item.botId, item.botName)}
                    <span className="today-row-copy min-w-0 flex-1">
                      <strong>{item.activity.detail || item.botName}</strong>
                      <small>
                        {item.activity.detail && <>{item.botName} · </>}
                        {stateLabels[item.activity.state]}
                      </small>
                    </span>
                    <Icon name="chevron" size={16} />
                  </button>
                ))}
                {overview.upcoming?.map((row) => {
                  const name = bot(row.botId)?.name || "Assistant";
                  return (
                    <button
                      className={TODAY_ROW_CLASS}
                      type="button"
                      key={row.id}
                      onClick={() => onOpen(row.botId, row.id)}
                    >
                      {avatar(row.botId, name)}
                      <span className="today-row-copy min-w-0 flex-1">
                        <strong>{row.name}</strong>
                        <small>
                          {name} · Scheduled
                          {row.nextRunAt && (
                            <>
                              {" "}
                              · <When value={row.nextRunAt} />
                            </>
                          )}
                        </small>
                      </span>
                      <Icon name="chevron" size={16} />
                    </button>
                  );
                })}
              </section>
            )}
            {!!files.length && (
              <section className={TODAY_SECTION_CLASS} aria-labelledby="today-files-title">
                <div className={TODAY_HEADING_CLASS}>
                  <h2 id="today-files-title">Recent files</h2>
                  {onOutputs && (
                    <button type="button" onClick={onOutputs}>
                      Browse all outputs
                    </button>
                  )}
                </div>
                {files.map((item) => (
                  <button
                    className={TODAY_ROW_CLASS}
                    type="button"
                    key={item.botId}
                    onClick={() => onOpen(item.botId)}
                  >
                    {avatar(item.botId, item.botName)}
                    <span className="today-row-copy min-w-0 flex-1">
                      <span className="today-file-list flex flex-wrap gap-1.5">
                        {item.files.slice(-3).map((file) => (
                          <span
                            className="today-file inline-flex max-w-full items-center gap-[5px] rounded-md border border-line px-[7px] py-1 text-[0.8125rem] [overflow-wrap:anywhere] [&_.icon]:shrink-0 [&_.icon]:text-muted-text"
                            key={file.id}
                          >
                            <Icon name="file" size={14} />
                            {file.name}
                          </span>
                        ))}
                      </span>
                      <small>{item.botName}</small>
                    </span>
                    <Icon name="chevron" size={16} />
                  </button>
                ))}
              </section>
            )}
            {pending.length > 0 && (
              <p role="status" className="capability-note">
                Still checking {pending.map((item) => item.botName).join(", ")}.
              </p>
            )}
            {unchecked.length > 0 && (
              <p role="status" className="capability-note">
                Couldn't check {unchecked.length} assistant{unchecked.length === 1 ? "" : "s"}.
                Their current activity is unknown.
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
