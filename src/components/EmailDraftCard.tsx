import { createContext, useContext, useMemo, useState } from "react";
import { emailGmailUrl, emailMailtoUrl, emailText } from "../shared/reply-cards";
import type { EmailCard } from "../shared/reply-cards";
import { draftChanges, draftKey, type AddressPart, type DiffPart } from "../shared/draft-diff";
import { Button } from "./ui/button";
import { Icon } from "./Icon";

/** The earlier draft each email card in the conversation revises, by draftKey; see draftRevisions. */
export const DraftRevisions = createContext<Map<string, EmailCard>>(new Map());
/** The draft this card revises, when the conversation holds it. */
export const useRevisedDraft = (messageId: string | undefined, cardId: string) => {
  const revisions = useContext(DraftRevisions);
  return messageId ? revisions.get(draftKey(messageId, cardId)) : undefined;
};

const DRAFT_ADDED_CLASS =
  "draft-added rounded-[3px] bg-[color-mix(in_srgb,var(--accent)_22%,transparent)] text-ink no-underline shadow-[inset_0_-2px_0_var(--accent)] forced-colors:underline [.draft-removed+&]:ml-[0.2em]";
const DRAFT_REMOVED_CLASS =
  "draft-removed rounded-[3px] bg-[color-mix(in_srgb,var(--danger)_14%,transparent)] text-muted-text line-through decoration-danger";
const BUTTON_LINK_CLASS =
  "button-link inline-flex min-h-10 items-center gap-[7px] rounded-[10px] border border-line px-3.5 py-2.5 text-ink no-underline";

const blank = (text: string) => !/[^ \t\r\n]/.test(text);
/** Changed words marked in place. Screen readers hear "added" and "removed" before each change. */
function DiffText({ parts }: { parts: DiffPart[] }) {
  let offset = 0;
  return (
    <>
      {parts.map((part) => {
        const start = offset;
        offset += part.text.length;
        const key = `${part.kind}:${start}`;
        return part.kind === "same" ? (
          <span key={key}>{part.text}</span>
        ) : part.kind === "added" ? (
          <ins
            key={key}
            className={`${DRAFT_ADDED_CLASS}${blank(part.text) ? " draft-space px-[0.2em]" : ""}`}
          >
            <span className="sr-only">Added: </span>
            {part.text}
          </ins>
        ) : (
          <del
            key={key}
            className={`${DRAFT_REMOVED_CLASS}${blank(part.text) ? " draft-space px-[0.2em]" : ""}`}
          >
            <span className="sr-only">Removed: </span>
            {part.text}
          </del>
        );
      })}
    </>
  );
}
function Addresses({ parts }: { parts: AddressPart[] }) {
  const counts = new Map<string, number>();
  return (
    <>
      {parts.map((part, index) => {
        const base = `${part.kind}:${part.address}`;
        const seen = counts.get(base) ?? 0;
        counts.set(base, seen + 1);
        return (
          <span key={`${base}:${seen}`}>
            {index > 0 && ", "}
            {part.kind === "same" ? (
              part.address
            ) : part.kind === "added" ? (
              <ins className={DRAFT_ADDED_CLASS}>
                <span className="sr-only">Added: </span>
                {part.address}
              </ins>
            ) : (
              <del className={DRAFT_REMOVED_CLASS}>
                <span className="sr-only">Removed: </span>
                {part.address}
              </del>
            )}
          </span>
        );
      })}
    </>
  );
}

/**
 * An email the assistant drafted. It only ever leaves through the person's own mail app or Gmail's
 * compose window, where they review it and press Send themselves. A draft that revises an earlier
 * one in the conversation marks what changed, until the person hides the changes.
 */
export function EmailDraftCard({ card, previous }: { card: EmailCard; previous?: EmailCard }) {
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const changes = useMemo(() => previous && draftChanges(previous, card), [previous, card]);
  const [hidden, setHidden] = useState(false);
  const marked = !!changes?.changed && !hidden;
  async function copyDraft() {
    try {
      await navigator.clipboard.writeText(emailText(card));
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  }
  return (
    <>
      {changes && (
        <div className="email-draft-revision mb-3 flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="muted min-w-0 flex-[1_1_12rem] [overflow-wrap:anywhere]">
            {changes.changed ? `Revises “${previous!.title}”` : `Same as “${previous!.title}”`}
          </span>
          {changes.changed && (
            <Button
              type="button"
              className="inline-flex min-h-9 shrink-0 items-center gap-[7px] py-1.5 whitespace-nowrap"
              onClick={() => setHidden((value) => !value)}
            >
              <Icon name={hidden ? "pencil" : "check"} size={16} />{" "}
              {hidden ? "Show changes" : "Hide changes"}
            </Button>
          )}
        </div>
      )}
      <dl className="email-draft-headers mb-3 grid gap-1.5 [&>div]:grid [&>div]:grid-cols-[4.5rem_1fr] [&>div]:gap-2.5 [&_dd]:m-0 [&_dd]:[overflow-wrap:anywhere] [&_dt]:pt-px [&_dt]:text-[0.8125rem] [&_dt]:text-muted-text">
        {(marked ? changes.to.length > 0 : card.to) && (
          <div>
            <dt>To</dt>
            <dd>{marked ? <Addresses parts={changes.to} /> : card.to!.join(", ")}</dd>
          </div>
        )}
        {(marked ? changes.cc.length > 0 : card.cc) && (
          <div>
            <dt>Cc</dt>
            <dd>{marked ? <Addresses parts={changes.cc} /> : card.cc!.join(", ")}</dd>
          </div>
        )}
        <div>
          <dt>Subject</dt>
          <dd>
            {marked && changes.subject.length ? (
              <DiffText parts={changes.subject} />
            ) : (
              (card.subject ?? <span className="muted">No subject</span>)
            )}
          </dd>
        </div>
      </dl>
      <div
        className="email-draft-body preserve-lines max-h-[22rem] overflow-auto rounded-[10px] border border-line bg-surface px-3.5 py-3 leading-[1.55] whitespace-pre-wrap [overflow-wrap:anywhere]"
        role="region"
        tabIndex={0}
        aria-label={`Body of ${card.title}${marked ? ", with changes marked" : ""}`}
      >
        {marked ? <DiffText parts={changes.body} /> : card.body}
      </div>
      <div className="actions">
        <a className={`${BUTTON_LINK_CLASS} primary text-surface`} href={emailMailtoUrl(card)}>
          <Icon name="mail" size={16} /> Open in Mail
        </a>
        <a
          className={BUTTON_LINK_CLASS}
          href={emailGmailUrl(card)}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Icon name="external" size={16} /> Open in Gmail
        </a>
        <Button type="button" onClick={() => void copyDraft()}>
          <Icon name={copy === "copied" ? "check" : "copy"} size={16} />{" "}
          {copy === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      {copy === "failed" && (
        <p role="alert" className="form-error">
          This browser didn't allow copying. Select the text to copy it instead.
        </p>
      )}
      <small className="muted">
        Nothing has been sent. Your mail app opens with this draft so you can review it first.
      </small>
    </>
  );
}
