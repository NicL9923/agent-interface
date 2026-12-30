import { routeUrl } from "../shared/api";
import { REPLY_CARD_LIMITS } from "../shared/limits";
import { SaveToList } from "./SaveToList";
import { Dialog } from "./ui/dialog";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { useContext, useId, useRef, useState } from "react";
import { request } from "../client-api";
import { TranscriptTools } from "../app/ReplyActions";
import { useAction, useEditRevision } from "../app/use-action";
import { useResource } from "../app/use-resource";
import {
  eventCalendarFile,
  eventGoogleCalendarUrl,
  hasReplyCardProgress,
  mergeReplyCardState,
  replyCardProgressText,
  savesState,
} from "../shared/reply-cards";
import { Icon } from "./Icon";
import type {
  ChecklistCard,
  EventCard,
  ItineraryCard,
  ReplyCard,
  ReplyCardState,
  ReplyDocument,
} from "../shared/reply-cards";
import { EmailDraftCard, useRevisedDraft } from "./EmailDraftCard";
import { FormReplyCard } from "./FormReplyCard";
import { When } from "./When";
import { downloadIcs } from "../lib/ics";

const REPLY_CARD_CLASS =
  "reply-card rounded-[14px] border border-line bg-raised p-[18px] phone:p-3.5 [&_h3]:mt-[7px] [&_h3]:mb-3.5 [&_h3]:text-[1.1875rem] [&_h4]:my-[5px] [&_small]:block [&_small]:leading-[1.5] [&_.actions]:my-3.5 [&_.actions]:mb-2.5 [&_.actions]:flex [&_.actions]:flex-wrap [&_.actions]:gap-2.5 [&_.actions_button]:inline-flex [&_.actions_button]:min-h-10 [&_.actions_button]:items-center [&_.actions_button]:gap-[7px] [&_.button-link]:inline-flex [&_.button-link]:min-h-10 [&_.button-link]:items-center [&_.button-link]:gap-[7px]";

const emptyState = (): ReplyCardState => ({ checkedIds: [], notes: {} });
function CalendarProposal({ card }: { card: EventCard }) {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  function download() {
    downloadIcs(card.title, eventCalendarFile(card), `${card.id}.ics`);
  }
  return (
    <>
      <p>
        <When value={card.start} relative={false} />
        {card.end && (
          <>
            {" "}
            to <When value={card.end} relative={false} from={card.start} />
          </>
        )}
      </p>
      {card.location && <p>{card.location}</p>}
      <Button type="button" onClick={() => setOpen(true)}>
        Review calendar event
      </Button>
      <Dialog
        open={open}
        className="event-proposal-dialog w-[calc(100vw-32px)] max-w-[540px] rounded-[18px] border border-line bg-raised p-6 text-ink backdrop:bg-[#0007] [&_.actions]:flex [&_.actions]:flex-wrap [&_.actions]:gap-2.5 [&_dd]:mt-1 [&_dd]:mb-4 [&_dt]:text-[0.8125rem] [&_dt]:text-muted-text [&_h2]:m-0 [&_header]:flex [&_header]:items-start [&_header]:justify-between [&_header]:gap-4 [&_header_button]:shrink-0 [&_header_button]:whitespace-nowrap"
        aria-labelledby={titleId}
        onCancel={() => setOpen(false)}
        onClose={() => setOpen(false)}
      >
        <header>
          <h2 id={titleId}>{card.title}</h2>
          <Button type="button" onClick={() => setOpen(false)}>
            Close
          </Button>
        </header>
        <dl>
          <dt>Starts</dt>
          <dd>
            <When value={card.start} relative={false} />
          </dd>
          {card.end && (
            <>
              <dt>Ends</dt>
              <dd>
                <When value={card.end} relative={false} />
              </dd>
            </>
          )}
          {card.location && (
            <>
              <dt>Location</dt>
              <dd>{card.location}</dd>
            </>
          )}
        </dl>
        {card.description && (
          <p className="preserve-lines whitespace-pre-wrap [overflow-wrap:anywhere]">
            {card.description}
          </p>
        )}
        <p className="muted">
          Review the details before saving. This proposal has not added anything to your calendar.
        </p>
        <div className="actions">
          <a
            className="button-link inline-flex items-center rounded-[10px] border border-line px-3.5 py-2.5 text-ink no-underline"
            href={eventGoogleCalendarUrl(card)}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open in Google Calendar
          </a>
          <Button type="button" onClick={download}>
            Download calendar file
          </Button>
        </div>
      </Dialog>
    </>
  );
}
type CardProps<T extends ReplyCard = ReplyCard> = {
  card: T;
  botId?: string | undefined;
  messageId?: string | undefined;
  userId?: string | undefined;
  unavailable?: boolean | undefined;
};
const eyebrows: Record<ReplyCard["type"], string> = {
  checklist: "Checklist",
  itinerary: "Itinerary",
  event: "Calendar proposal",
  email: "Email draft",
  form: "Questions",
};
/** Cards that save nothing for the person: a calendar proposal, an email draft and a form. */
function PlainCard({ card, botId, messageId, userId, unavailable }: CardProps) {
  const previous = useRevisedDraft(messageId, card.id);
  return (
    <section className={`${REPLY_CARD_CLASS} reply-card-${card.type}`} aria-label={card.title}>
      <div className="reply-card-heading flex items-center justify-between gap-3.5">
        <span className="eyebrow">{eyebrows[card.type]}</span>
      </div>
      <h3>{card.title}</h3>
      {card.type === "event" && <CalendarProposal card={card} />}
      {card.type === "email" && <EmailDraftCard card={card} previous={previous} />}
      {card.type === "form" && (
        <FormReplyCard
          card={card}
          botId={botId ?? ""}
          messageId={messageId ?? ""}
          userId={userId ?? ""}
          unavailable={unavailable || !botId || !messageId || !userId}
        />
      )}
    </section>
  );
}
function InteractiveCard(props: CardProps) {
  return savesState(props.card) ? (
    <SavedCard {...props} card={props.card} />
  ) : (
    <PlainCard {...props} />
  );
}
function SavedCard({
  card,
  botId,
  messageId,
  userId,
  unavailable,
}: CardProps<ChecklistCard | ItineraryCard>) {
  const tools = useContext(TranscriptTools);
  const [saved, setSaved] = useState<ReplyCardState>(emptyState);
  const savedRef = useRef<ReplyCardState>(emptyState());
  const [draft, setDraft] = useState<ReplyCardState>(emptyState);
  const [editing, setEditing] = useState<string | null>(null);
  const params = { id: botId ?? "", messageId: messageId ?? "", cardId: card.id };
  const path =
    botId && messageId && userId
      ? routeUrl("GET /bots/:id/messages/:messageId/cards/:cardId/state", params)
      : undefined;
  const accept = (state: ReplyCardState) => {
    savedRef.current = state;
    setSaved(state);
    setDraft(state);
  };
  const stored = useResource<ReplyCardState>(path ?? null, {
    load: (_, signal) =>
      request("GET /bots/:id/messages/:messageId/cards/:cardId/state", { params, signal }),
    onData: accept,
  });
  const saving = useAction();
  const draftEdits = useEditRevision();
  const queued = useRef<{ state: ReplyCardState; rev: number } | null>(null);
  function save(next: ReplyCardState) {
    if (!path) return;
    const rev = draftEdits.bump();
    setDraft(next);
    // Send the last server-confirmed state as `base` so another device's untouched edits survive.
    queued.current = { state: next, rev };
    void saving.run(async ({ current }) => {
      while (queued.current) {
        const { state, rev: submittedRev } = queued.current;
        const base = savedRef.current;
        queued.current = null;
        const result = await request("PUT /bots/:id/messages/:messageId/cards/:cardId/state", {
          params,
          body: { ...state, base },
        });
        if (!current()) return;
        savedRef.current = result;
        setSaved(result);
        const pendingNext = queued.current as { state: ReplyCardState; rev: number } | null;
        if (pendingNext) {
          const merged = {
            state: mergeReplyCardState(result, state, pendingNext.state),
            rev: pendingNext.rev,
          };
          queued.current = merged;
          setDraft(merged.state);
        } else if (draftEdits.isCurrent(submittedRev)) {
          setDraft(result);
          setEditing(null);
        }
      }
    });
  }
  const reload = () => {
    saving.setError("");
    void stored.reload();
  };
  const error = saving.error || stored.error;
  const busy = stored.loading || saving.busy || unavailable || !path;
  const checklistDisabled = stored.loading || unavailable || !path || !!stored.error;
  const failedSave = !!saving.error;
  return (
    <section className={`${REPLY_CARD_CLASS} reply-card-${card.type}`} aria-label={card.title}>
      <div className="reply-card-heading flex items-center justify-between gap-3.5">
        <span className="eyebrow">{eyebrows[card.type]}</span>
        {card.type === "checklist" && (
          <span className="muted">
            {draft.checkedIds.length} / {card.items.length}
          </span>
        )}
      </div>
      <h3>{card.title}</h3>
      {card.type === "checklist" && (
        <ul className="reply-checklist m-0 mb-4 list-none p-0">
          {card.items.map((item) => (
            <li key={item.id} className="m-0">
              <label className="flex flex-row items-start gap-2.5 py-[9px] has-[input:checked]:[&_span]:text-muted-text has-[input:checked]:[&_span]:line-through">
                <Input
                  type="checkbox"
                  className="mt-0.5 h-5 w-5 shrink-0 accent-brand"
                  checked={draft.checkedIds.includes(item.id)}
                  disabled={checklistDisabled}
                  onChange={(e) =>
                    save({
                      ...draft,
                      checkedIds: e.target.checked
                        ? [...draft.checkedIds, item.id]
                        : draft.checkedIds.filter((id) => id !== item.id),
                    })
                  }
                />
                <span>{item.text}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {card.type === "checklist" && !unavailable && (
        <SaveToList
          disabled={checklistDisabled || stored.data === undefined}
          items={card.items
            .filter((item) => !draft.checkedIds.includes(item.id))
            .map((item) => ({ key: item.id, text: item.text }))}
        />
      )}
      {card.type === "itinerary" && (
        <ol className="reply-itinerary mb-[18px] pl-5 [&_a]:my-[5px] [&_a]:mr-3 [&_a]:ml-0 [&_a]:inline-block [&_li]:pt-2 [&_li]:pr-0 [&_li]:pb-3.5 [&_li]:pl-1 [&_li+li]:border-t [&_li+li]:border-line [&_p]:my-2">
          {card.items.map((item) => (
            <li key={item.id}>
              {item.time && <span className="eyebrow">{item.time}</span>}
              <h4>{item.title}</h4>
              {item.detail && <p>{item.detail}</p>}
              {draft.notes[item.id] && editing !== item.id && (
                <p className="preserve-lines whitespace-pre-wrap [overflow-wrap:anywhere]">
                  Your note: {draft.notes[item.id]}
                </p>
              )}
              {item.url && (
                <a href={item.url} target="_blank" rel="noopener noreferrer">
                  Open details
                </a>
              )}
              {editing === item.id ? (
                <div className="itinerary-edit [&_.actions]:mt-2 [&_label]:flex [&_label]:flex-col [&_label]:gap-[7px] [&_textarea]:w-full">
                  <label htmlFor={`itinerary-note-${item.id}`}>
                    Your itinerary note
                    <Textarea
                      id={`itinerary-note-${item.id}`}
                      maxLength={REPLY_CARD_LIMITS.note}
                      rows={3}
                      value={draft.notes[item.id] || ""}
                      onChange={(e) => {
                        draftEdits.bump();
                        setDraft({
                          ...draft,
                          notes: { ...draft.notes, [item.id]: e.target.value },
                        });
                      }}
                    />
                  </label>
                  <div className="actions">
                    <Button type="button" disabled={busy} onClick={() => save(draft)}>
                      Save note
                    </Button>
                    <Button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        saving.setError("");
                        setDraft(saved);
                        setEditing(null);
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  type="button"
                  className="itinerary-note-button px-[9px] py-[5px] text-[0.8125rem]"
                  disabled={busy || !!error}
                  onClick={() => setEditing(item.id)}
                >
                  {draft.notes[item.id] ? "Edit note" : "Add note"}
                </Button>
              )}
            </li>
          ))}
        </ol>
      )}
      {hasReplyCardProgress(card, draft) && tools?.draftUpdate && (
        <div className="actions">
          <Button
            type="button"
            onClick={() =>
              tools.draftUpdate!(
                replyCardProgressText(card, draft),
                "Added your update to your message.",
              )
            }
          >
            <Icon name="send" size={16} /> Share update with assistant
          </Button>
        </div>
      )}
      <small className="muted">
        Checks and notes are saved for your account. The assistant's proposal stays in the
        conversation.
      </small>
      {error && (
        <div role="alert" className="form-error">
          <p>
            {failedSave && "Changes not saved. "}
            {error}
          </p>
          {failedSave ? (
            <Button type="button" disabled={unavailable} onClick={() => save(draft)}>
              Retry saving
            </Button>
          ) : (
            <Button type="button" disabled={unavailable} onClick={reload}>
              Reload saved state
            </Button>
          )}
        </div>
      )}
      {saving.busy && <span role="status">Saving...</span>}
    </section>
  );
}
export function ReplyCards({
  document,
  botId,
  messageId,
  userId,
  unavailable,
}: {
  document: ReplyDocument;
  botId?: string | undefined;
  messageId?: string | undefined;
  userId?: string | undefined;
  unavailable?: boolean | undefined;
}) {
  return (
    <div className="reply-cards my-3.5 grid gap-4">
      {document.cards.map((card) => (
        <InteractiveCard
          key={`${userId}:${botId}:${messageId}:${card.id}`}
          card={card}
          botId={botId}
          messageId={messageId}
          userId={userId}
          unavailable={unavailable}
        />
      ))}
    </div>
  );
}
