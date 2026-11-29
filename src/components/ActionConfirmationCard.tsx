import { useState } from "react";
import { request } from "../client-api";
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
      onDone?.();
    } catch (err) {
      onError?.(err instanceof Error ? err.message : "Could not save decision.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <article
      className="today-triage-card decision-card action-confirmation-card"
      aria-label={item.title}
    >
      <div className="today-triage-top">
        <span className="today-pill attention">{CONFIRMATION_KIND_LABELS[item.kind]}</span>
        {showBotName && <small>{item.botName || item.botId}</small>}
      </div>
      <strong>{item.title}</strong>
      <p className="today-triage-summary">{item.summary}</p>
      {(item.target || item.fields.length > 0) && (
        <dl className="today-triage-fields">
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
        <div className="today-triage-controls">
          <Input
            value={note}
            placeholder="Optional note…"
            disabled={busy || disabled}
            onChange={(event) => setNote(event.target.value)}
          />
          <div className="today-triage-buttons">
            <Button
              className="primary"
              disabled={busy || disabled}
              onClick={() => void decide("approved")}
            >
              Approve
            </Button>
            <Button disabled={busy || disabled} onClick={() => void decide("declined")}>
              Decline
            </Button>
            {onOpen && (
              <Button disabled={busy} onClick={() => onOpen(item.botId)}>
                Open chat
              </Button>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
