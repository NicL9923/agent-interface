import { useEffect, useId, useState } from "react";
import { request } from "../client-api";
import { takesLostFocus } from "../app/keep-focus";
import { useAction } from "../app/use-action";
import { isTimeInQuietHours } from "../shared/quiet-hours";
import {
  TASK_LIMITS,
  TASK_STATUS_LABELS,
  type NativeTask,
  type TaskListResponse,
  type UpdateTaskInput,
} from "../shared/tasks";
import type { Bootstrap, Bot } from "../shared/types";
import { Icon } from "./Icon";
import { When } from "./When";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { FormMessage } from "./ui/form-message";
import { Input } from "./ui/input";

export const TODAY_TRIAGE_CARD_CLASS =
  "today-triage-card grid min-w-0 grid-cols-1 gap-2 rounded-2xl border border-line bg-raised px-4 py-3.5 [overflow-wrap:anywhere] [&_button]:inline-flex [&_button]:min-h-9 [&_button]:items-center [&_button]:gap-1.5 [&_button]:px-3 [&_button]:py-2 [&_button]:text-sm phone:[&_button]:min-h-[44px]";
export const TODAY_TRIAGE_TOP_CLASS =
  "today-triage-top flex flex-wrap items-center justify-between gap-2 text-[0.8125rem] text-muted-text";
export const TODAY_PILL_CLASS =
  "today-pill inline-flex items-center rounded-full bg-accent-soft px-[9px] py-0.5 text-xs font-semibold text-brand";
export const TODAY_SUMMARY_TEXT_CLASS =
  "today-triage-summary m-0 text-sm leading-[1.55] whitespace-pre-wrap [overflow-wrap:anywhere]";

// A datetime-local input takes a wall time. Use the offset on the chosen day, including DST.
export function localTime(date: Date) {
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function taskAudience(bot?: Bot) {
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

export function TaskCard({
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
  const followUpId = useId();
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

  // Closing a form gives focus back to the button that opened it.
  const [closedForm, setClosedForm] = useState(form);

  function openForm(next: typeof form) {
    setClosedForm(form);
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
  const cameFromReply = closedForm === "reply" && needsReply;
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
            maxLength={TASK_LIMITS.titleMax}
            disabled={busy}
            onChange={(event) => setEditTitle(event.target.value)}
          />
          <Input
            aria-label="Task notes"
            placeholder="Notes (optional)"
            maxLength={TASK_LIMITS.notesMax}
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
              <label htmlFor={followUpId} className="grid min-w-0 gap-1 text-sm">
                Follow-up date and time (local)
                <Input
                  id={followUpId}
                  ref={takesLostFocus}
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
                maxLength={TASK_LIMITS.feedbackMax}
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
                  <Button
                    ref={cameFromReply ? takesLostFocus : undefined}
                    className="primary"
                    disabled={busy}
                    onClick={() => openForm("reply")}
                  >
                    Reply
                  </Button>
                ) : (
                  !deliveryPending && complete
                )}
                {!done && !deliveryPending && (
                  <Button
                    ref={cameFromReply ? undefined : takesLostFocus}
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

export function needsTaskDecision(task: NativeTask) {
  return (
    task.status === "ready_for_review" ||
    task.status === "needs_input" ||
    (task.delivery && task.delivery !== "accepted")
  );
}

export function useTaskAgenda(tasks: NativeTask[], checkedAt: string) {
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

// Read the same number of pages on refresh so edits on later pages stay current.
export async function taskPages(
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
