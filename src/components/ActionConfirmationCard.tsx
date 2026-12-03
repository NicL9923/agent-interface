import { useState } from "react";
import { request } from "../client-api";
import { attentionAnchor } from "../app/transcript-logic";
import { rememberSettled } from "../app/waiting-input";
import { imeKey } from "../app/ime";
import { CONFIRMATION_KIND_LABELS, type ActionConfirmation } from "../shared/confirmations";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export function ActionConfirmationCard({
  item,
  disabled = false,
  showBotName = false,
  onOpen,
  onDone,
  onError,
}: {
  item: ActionConfirmation;
  disabled?: boolean;
  showBotName?: boolean;
  onOpen?: (botId: string) => void;
  onDone?: () => void;
  onError?: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [settled, setSettled] = useState<"approved" | "declined" | null>(null);

  async function decide(decision: "approved" | "declined") {
    if (busy || disabled || settled) return;
    setBusy(true);
    onError?.("");
    try {
      await request("POST /bots/:id/confirmations/:confirmationId", {
        params: { id: item.botId, confirmationId: item.id },
        body: { decision, ...(note.trim() ? { note: note.trim() } : {}) },
      });
      setSettled(decision);
      rememberSettled(
        item.botId,
        `confirm:${item.id}`,
        decision === "approved" ? `Approved: ${item.title}` : `Declined: ${item.title}`,
      );
      onDone?.();
    } catch (err) {
      onError?.(err instanceof Error ? err.message : "Could not save decision.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <article
      className="today-triage-card decision-card action-confirmation-card grid gap-3 rounded-2xl border border-line bg-raised px-4 py-3.5 text-base [&>.eyebrow]:text-[0.6875rem] [&>.eyebrow]:tracking-[0.06em] [&>h2]:m-0 [&>p]:m-0 [&_.actions]:mt-1 [&_.actions]:mb-0 [&_.actions_button]:min-h-[44px] [&_small]:text-sm [&_small]:leading-[1.5] [&_small]:text-muted-text"
      aria-label={item.title}
      {...attentionAnchor("confirmation", item.id)}
    >
      <div className="today-triage-top flex items-center justify-between gap-2 text-[0.8125rem] text-muted-text">
        <span className="today-pill attention inline-flex items-center rounded-full bg-[color-mix(in_srgb,var(--attention)_16%,transparent)] px-[9px] py-0.5 text-xs font-semibold text-attention">
          {CONFIRMATION_KIND_LABELS[item.kind]}
        </span>
        {showBotName && <small>{item.botName || item.botId}</small>}
      </div>
      <strong>{item.title}</strong>
      <p className="today-triage-summary m-0 text-sm leading-[1.55] whitespace-pre-wrap [overflow-wrap:anywhere]">
        {item.summary}
      </p>
      {(item.target || item.fields.length > 0) && (
        <dl className="today-triage-fields m-0 grid gap-1.5 rounded-[10px] bg-surface px-2.5 py-2 text-[0.8125rem] [&>div]:grid [&>div]:grid-cols-[minmax(76px,auto)_1fr] [&>div]:gap-2 [&_dd]:m-0 [&_dd]:[overflow-wrap:anywhere] [&_dt]:font-semibold [&_dt]:text-muted-text">
          {item.target && (
            <div>
              <dt>Target</dt>
              <dd>{item.target}</dd>
            </div>
          )}
          {(() => {
            const seen = new Map<string, number>();
            return item.fields.map((field) => {
              const base = `${field.label}\0${field.value}`;
              const count = (seen.get(base) ?? 0) + 1;
              seen.set(base, count);
              return (
                <div key={count === 1 ? base : `${base}#${count}`}>
                  <dt>{field.label}</dt>
                  <dd>{field.value}</dd>
                </div>
              );
            });
          })()}
        </dl>
      )}
      {settled ? (
        <p className="muted" role="status">
          {settled === "approved" ? "Approved. Continuing…" : "Declined."}
        </p>
      ) : (
        <form
          className="today-triage-controls grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void decide("approved");
          }}
        >
          <Input
            value={note}
            placeholder="Optional note…"
            disabled={busy || disabled}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || imeKey(event.nativeEvent)) return;
              event.preventDefault();
              void decide("approved");
            }}
          />
          <div className="today-triage-buttons flex flex-wrap items-center gap-2">
            <Button type="submit" className="primary" disabled={busy || disabled}>
              Approve
            </Button>
            <Button
              type="button"
              disabled={busy || disabled}
              onClick={() => void decide("declined")}
            >
              Decline
            </Button>
            {onOpen && (
              <Button type="button" disabled={busy} onClick={() => onOpen(item.botId)}>
                Open chat
              </Button>
            )}
          </div>
        </form>
      )}
    </article>
  );
}
