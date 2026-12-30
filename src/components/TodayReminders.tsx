import { useEffect, useId, useRef, useState } from "react";
import { request } from "../client-api";
import { takesLostFocus } from "../app/keep-focus";
import { readReminderDraft, setReminderDraft, type ReminderDraft } from "../app/storage";
import { useAction, useEditRevision } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { routeUrl } from "../shared/api";
import {
  REMINDER_LIMITS,
  SNOOZE_CHOICES,
  snoozedUntil,
  type Reminder,
  type ReminderList,
} from "../shared/reminders";
import { localTime } from "./TodayTasks";
import { Button } from "./ui/button";
import { FormMessage } from "./ui/form-message";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";
import { useMinute, When } from "./When";

const buttonRow = "flex flex-wrap items-center gap-2 [&>button]:min-h-[44px] [&>button]:px-3";
const field = "grid min-w-0 gap-1 text-sm";

function isReminder(value: unknown): value is Reminder {
  return Boolean(
    value &&
    typeof value === "object" &&
    typeof (value as Reminder).id === "string" &&
    typeof (value as Reminder).text === "string" &&
    typeof (value as Reminder).at === "string",
  );
}

function sortReminders(items: Reminder[]): Reminder[] {
  return [...items].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Upcoming and due reminders, with Done, Snooze, Cancel and Undo, and a short form to add one. */
export function TodayReminders({
  userId = "",
  focusReminderId,
  onReminderFocused,
}: {
  userId?: string | undefined;
  focusReminderId?: string | undefined;
  onReminderFocused?: (() => void) | undefined;
}) {
  const list = useResource<ReminderList>(routeUrl("GET /reminders", {}), {
    load: (_, signal) => request("GET /reminders", { signal }),
    validate: (value) => {
      if (!Array.isArray(value?.reminders)) throw new Error("Couldn't load reminders.");
    },
    errorMessage: () => "Couldn't load reminders.",
    pollMs: 30_000,
    wake: true,
  });
  const action = useAction();
  const [adding, setAdding] = useState(() => Boolean(userId && readReminderDraft(userId)?.adding));
  const [snoozing, setSnoozing] = useState("");
  const [undo, setUndo] = useState<{ id: string; message: string }>();
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [missingNotice, setMissingNotice] = useState("");
  const [handledFocus, setHandledFocus] = useState<string | undefined>(undefined);
  const listRef = useRef<HTMLUListElement>(null);
  const data = list.data;
  const activeUser = userId || data?.you || "";

  if (!focusReminderId && handledFocus !== undefined) {
    setHandledFocus(undefined);
  } else if (focusReminderId && data && handledFocus !== focusReminderId) {
    setHandledFocus(focusReminderId);
    const found = data.reminders.some((reminder) => reminder.id === focusReminderId);
    setMissingNotice(found ? "" : "That reminder is no longer upcoming.");
    setHighlightedId(found ? focusReminderId : null);
  }

  useEffect(() => {
    if (!focusReminderId || !data || handledFocus !== focusReminderId) return;
    if (highlightedId === focusReminderId) {
      const target = listRef.current?.querySelector<HTMLElement>(
        `[data-reminder-id="${CSS.escape(focusReminderId)}"]`,
      );
      target?.scrollIntoView?.({ block: "center" });
      target?.focus({ preventScroll: true });
    }
    onReminderFocused?.();
  }, [focusReminderId, data, handledFocus, highlightedId, onReminderFocused]);

  const reloadAfterMutation = async () => {
    try {
      const next = await request("GET /reminders", {});
      if (!Array.isArray(next?.reminders)) throw new Error("Couldn't load reminders.");
      list.setData(next);
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    }
  };

  const change = <T,>(
    work: () => Promise<T>,
    after?: (result: T) => void,
    applyLocal?: (current: ReminderList, result: T) => ReminderList,
  ) =>
    action.run(async () => {
      const result = await work();
      if (applyLocal) {
        list.setData((current) => (current ? applyLocal(current, result) : current));
      }
      after?.(result);
      await reloadAfterMutation();
    });

  const finish = (reminder: Reminder, how: "done" | "cancel") =>
    change(
      () => request(`POST /reminders/:id/${how}`, { params: { id: reminder.id } }),
      () =>
        setUndo({
          id: reminder.id,
          message: `${how === "done" ? "Done" : "Cancelled"}: ${reminder.text}`,
        }),
      (current) => ({
        ...current,
        reminders: current.reminders.filter((item) => item.id !== reminder.id),
      }),
    );

  const retryRefresh = async () => {
    await reloadAfterMutation();
  };

  return (
    <section className="today-reminders mt-7" aria-labelledby="today-reminders-title">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2
          id="today-reminders-title"
          className="m-0 text-xs leading-[1.5] font-[650] tracking-[0.07em] text-muted-text uppercase"
        >
          Reminders
        </h2>
        <Button
          className="min-h-[44px] border-0 px-0 text-[0.8125rem] text-brand"
          aria-expanded={adding}
          disabled={!data}
          onClick={() => {
            const next = !adding;
            if (!next && activeUser) setReminderDraft(activeUser, null);
            setAdding(next);
          }}
        >
          New reminder
        </Button>
      </div>
      {/* Background polls keep existing rows quietly; mutation refresh failures show an explicit Retry. */}
      {(action.error || (!data && list.error)) && (
        <FormMessage tone="error">{action.error || list.error}</FormMessage>
      )}
      {refreshFailed && data && (
        <FormMessage tone="error">
          Couldn't refresh reminders.{" "}
          <Button type="button" onClick={() => void retryRefresh()}>
            Retry
          </Button>
        </FormMessage>
      )}
      {missingNotice && (
        <p role="status" className="m-0 mb-2 text-sm text-muted-text">
          {missingNotice}
        </p>
      )}
      {undo && (
        <div
          role="status"
          className="mb-2 flex flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]"
        >
          <span>{undo.message}</span>
          <Button
            className="min-h-[44px] px-3"
            disabled={action.busy}
            onClick={() =>
              void change(
                () => request("POST /reminders/:id/restore", { params: { id: undo.id } }),
                () => setUndo(undefined),
                (current, result) => {
                  const saved = result?.reminder;
                  return isReminder(saved)
                    ? {
                        ...current,
                        reminders: sortReminders([
                          ...current.reminders.filter((item) => item.id !== saved.id),
                          saved,
                        ]),
                      }
                    : current;
                },
              )
            }
          >
            Undo
          </Button>
        </div>
      )}
      {adding && data && (
        <NewReminder
          userId={activeUser}
          initial={activeUser ? readReminderDraft(activeUser) : undefined}
          list={data}
          busy={action.busy}
          onCancel={() => {
            setReminderDraft(activeUser, null);
            setAdding(false);
          }}
          onAdd={(input, shouldReset) =>
            void change(
              () => request("POST /reminders", { body: input }),
              () => {
                if (shouldReset()) {
                  setReminderDraft(activeUser, null);
                  setAdding(false);
                }
              },
              (current, result) => {
                const saved = result?.reminder;
                return isReminder(saved)
                  ? {
                      ...current,
                      reminders: sortReminders([
                        ...current.reminders.filter((item) => item.id !== saved.id),
                        saved,
                      ]),
                    }
                  : current;
              },
            )
          }
        />
      )}
      {data && !data.reminders.length && !adding && (
        <p className="m-0 text-sm leading-[1.6] text-muted-text">No upcoming reminders.</p>
      )}
      <ul ref={listRef} className="m-0 grid list-none gap-2 p-0">
        {data?.reminders.map((reminder) => {
          const mine = reminder.recipient.id === data.you;
          const due = reminder.state === "due";
          const focused = highlightedId === reminder.id;
          return (
            <li
              key={reminder.id}
              data-reminder-id={reminder.id}
              data-focused={focused ? "" : undefined}
              tabIndex={focused ? -1 : undefined}
              className={`grid min-w-0 gap-2 rounded-2xl border bg-raised px-4 py-3.5 ${focused ? "border-brand ring-2 ring-brand/30" : "border-line"}`}
            >
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <strong className="block text-[0.9375rem] leading-[1.5]">{reminder.text}</strong>
                <span className={`text-sm ${due ? "text-attention" : "text-muted-text"}`}>
                  {due && "Due "}
                  <When value={reminder.at} relative={false} inline />
                  {!mine && ` · for ${reminder.recipient.name}`}
                  {mine && reminder.creator.id !== data.you && ` · from ${reminder.creator.name}`}
                </span>
              </div>
              {/* Keyed apart, or React turns the focused Back button into Cancel reminder. */}
              {snoozing === reminder.id ? (
                <div
                  key="snooze"
                  className={buttonRow}
                  role="group"
                  aria-label={`Snooze ${reminder.text}`}
                >
                  {SNOOZE_CHOICES.map((choice) => (
                    <Button
                      key={choice.id}
                      disabled={action.busy}
                      onClick={() => {
                        const nextAt = snoozedUntil(choice.id);
                        void change(
                          () =>
                            request("POST /reminders/:id/snooze", {
                              params: { id: reminder.id },
                              body: { at: nextAt },
                            }),
                          () => setSnoozing(""),
                          (current, result) => {
                            const saved = result?.reminder;
                            return {
                              ...current,
                              reminders: sortReminders(
                                current.reminders.map((item) =>
                                  item.id === reminder.id
                                    ? isReminder(saved)
                                      ? saved
                                      : { ...item, at: nextAt, state: "scheduled" }
                                    : item,
                                ),
                              ),
                            };
                          },
                        );
                      }}
                    >
                      {choice.label}
                    </Button>
                  ))}
                  <Button ref={takesLostFocus} onClick={() => setSnoozing("")}>
                    Back
                  </Button>
                </div>
              ) : (
                <div key="actions" className={buttonRow}>
                  {mine && (
                    <>
                      <Button
                        className="primary"
                        disabled={action.busy}
                        aria-label={`Done: ${reminder.text}`}
                        onClick={() => void finish(reminder, "done")}
                      >
                        Done
                      </Button>
                      <Button
                        ref={takesLostFocus}
                        disabled={action.busy}
                        aria-label={`Snooze: ${reminder.text}`}
                        onClick={() => setSnoozing(reminder.id)}
                      >
                        Snooze
                      </Button>
                    </>
                  )}
                  <Button
                    disabled={action.busy}
                    aria-label={`Cancel reminder: ${reminder.text}`}
                    onClick={() => void finish(reminder, "cancel")}
                  >
                    Cancel
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function NewReminder({
  userId,
  initial,
  list,
  busy,
  onAdd,
  onCancel,
}: {
  userId: string;
  initial?: ReminderDraft | undefined;
  list: ReminderList;
  busy: boolean;
  onAdd: (
    input: { text: string; at: string; recipientId?: string },
    shouldReset: () => boolean,
  ) => void;
  onCancel: () => void;
}) {
  const textId = useId();
  const whenId = useId();
  const [text, setText] = useState(() => initial?.text ?? "");
  const [when, setWhen] = useState(() => initial?.when ?? "");
  const [recipient, setRecipient] = useState(() =>
    initial?.recipient && list.members.some((member) => member.id === initial.recipient)
      ? initial.recipient
      : list.you,
  );
  const edits = useEditRevision();
  const at = new Date(when);
  const validTime = !!when && localTime(at) === when;
  // The picker has minute precision, so the minute now running has already started.
  const startOfMinute = useMinute() * 60_000;
  const past = validTime && !(at.getTime() > startOfMinute);

  useEffect(() => {
    setReminderDraft(userId, { adding: true, text, when, recipient });
  }, [userId, text, when, recipient]);

  return (
    <form
      className="mb-3 grid min-w-0 gap-3 rounded-2xl border border-line bg-raised px-4 py-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && validTime && !past) {
          const submittedRev = edits.capture();
          onAdd(
            {
              text: text.trim(),
              at: at.toISOString(),
              ...(recipient === list.you ? {} : { recipientId: recipient }),
            },
            () => edits.isCurrent(submittedRev),
          );
        }
      }}
    >
      <label htmlFor={textId} className={field}>
        Remind about
        <Input
          id={textId}
          required
          maxLength={REMINDER_LIMITS.textMax}
          value={text}
          onChange={(event) => {
            edits.bump();
            setText(event.target.value);
          }}
        />
      </label>
      <label htmlFor={whenId} className={field}>
        Date and time (local)
        <Input
          id={whenId}
          type="datetime-local"
          required
          value={when}
          onChange={(event) => {
            edits.bump();
            setWhen(event.target.value);
          }}
        />
      </label>
      {validTime && (
        <p className="m-0 text-sm leading-[1.55] whitespace-pre-wrap [overflow-wrap:anywhere]">
          Selected time <When value={at} relative={false} inline />.
        </p>
      )}
      {when && !validTime && (
        <FormMessage tone="error">Choose a valid time in your time zone.</FormMessage>
      )}
      {list.members.length > 1 && (
        <label className={field}>
          For
          <NativeSelect
            value={recipient}
            onChange={(event) => {
              edits.bump();
              setRecipient(event.target.value);
            }}
          >
            {list.members.map((member) => (
              <option key={member.id} value={member.id}>
                {member.id === list.you ? "Me" : member.name}
              </option>
            ))}
          </NativeSelect>
        </label>
      )}
      {past && <FormMessage tone="error">Choose a time in the future.</FormMessage>}
      <div className={buttonRow}>
        <Button
          type="submit"
          className="primary"
          disabled={busy || !text.trim() || !validTime || past}
        >
          Add reminder
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
