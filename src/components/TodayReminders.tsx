import { useState } from "react";
import { request } from "../client-api";
import { takesLostFocus } from "../app/keep-focus";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { routeUrl } from "../shared/api";
import {
  REMINDER_LIMITS,
  SNOOZE_CHOICES,
  snoozedUntil,
  type Reminder,
  type ReminderList,
} from "../shared/reminders";
import { Button } from "./ui/button";
import { FormMessage } from "./ui/form-message";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";
import { useMinute, When } from "./When";

const buttonRow = "flex flex-wrap items-center gap-2 [&>button]:min-h-[44px] [&>button]:px-3";
const field = "grid min-w-0 gap-1 text-sm";

/** Upcoming and due reminders, with Done, Snooze, Cancel and Undo, and a short form to add one. */
export function TodayReminders() {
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
  const [adding, setAdding] = useState(false);
  const [snoozing, setSnoozing] = useState("");
  const [undo, setUndo] = useState<{ id: string; message: string }>();
  const data = list.data;

  const change = (work: () => Promise<unknown>, after?: () => void) =>
    action.run(async () => {
      await work();
      after?.();
      await list.reload();
    });
  const finish = (reminder: Reminder, how: "done" | "cancel") =>
    change(
      () => request(`POST /reminders/:id/${how}`, { params: { id: reminder.id } }),
      () =>
        setUndo({
          id: reminder.id,
          message: `${how === "done" ? "Done" : "Cancelled"}: ${reminder.text}`,
        }),
    );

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
          onClick={() => setAdding((value) => !value)}
        >
          New reminder
        </Button>
      </div>
      {/* A failed refresh keeps the list it already has, without an alert over it. */}
      {(action.error || (!data && list.error)) && (
        <FormMessage tone="error">{action.error || list.error}</FormMessage>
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
              )
            }
          >
            Undo
          </Button>
        </div>
      )}
      {adding && data && (
        <NewReminder
          list={data}
          busy={action.busy}
          onCancel={() => setAdding(false)}
          onAdd={(input) =>
            void change(
              () => request("POST /reminders", { body: input }),
              () => setAdding(false),
            )
          }
        />
      )}
      {data && !data.reminders.length && !adding && (
        <p className="m-0 text-sm leading-[1.6] text-muted-text">No upcoming reminders.</p>
      )}
      <ul className="m-0 grid list-none gap-2 p-0">
        {data?.reminders.map((reminder) => {
          const mine = reminder.recipient.id === data.you;
          const due = reminder.state === "due";
          return (
            <li
              key={reminder.id}
              data-reminder-id={reminder.id}
              className="grid min-w-0 gap-2 rounded-2xl border border-line bg-raised px-4 py-3.5"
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
                      onClick={() =>
                        void change(
                          () =>
                            request("POST /reminders/:id/snooze", {
                              params: { id: reminder.id },
                              body: { at: snoozedUntil(choice.id) },
                            }),
                          () => setSnoozing(""),
                        )
                      }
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
  list,
  busy,
  onAdd,
  onCancel,
}: {
  list: ReminderList;
  busy: boolean;
  onAdd: (input: { text: string; at: string; recipientId?: string }) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const [when, setWhen] = useState("");
  const [recipient, setRecipient] = useState(list.you);
  const at = new Date(when);
  // The picker has minute precision, so the minute now running has already started.
  const startOfMinute = useMinute() * 60_000;
  const past = !!when && !(at.getTime() > startOfMinute);
  return (
    <form
      className="mb-3 grid min-w-0 gap-3 rounded-2xl border border-line bg-raised px-4 py-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && when && !past)
          onAdd({
            text: text.trim(),
            at: at.toISOString(),
            ...(recipient === list.you ? {} : { recipientId: recipient }),
          });
      }}
    >
      <label className={field}>
        Remind about
        <Input
          required
          maxLength={REMINDER_LIMITS.textMax}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <label className={field}>
        Date and time (local)
        <Input
          type="datetime-local"
          required
          value={when}
          onChange={(event) => setWhen(event.target.value)}
        />
      </label>
      {list.members.length > 1 && (
        <label className={field}>
          For
          <NativeSelect value={recipient} onChange={(event) => setRecipient(event.target.value)}>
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
        <Button type="submit" className="primary" disabled={busy || !text.trim() || !when || past}>
          Add reminder
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
