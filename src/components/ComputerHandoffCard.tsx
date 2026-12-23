import { useEffect, useRef, useState } from "react";
import { ApiError, request } from "../client-api";
import type { ComputerHandoff, ComputerStatus } from "../shared/computer";
import { rememberSettled } from "../app/waiting-input";
import { attentionAnchor } from "../app/transcript-logic";
import { Icon } from "./Icon";
import { FormMessage } from "./ui/form-message";
import { SettledReceipt } from "./SecureRequestCard";

/** Opens the computer view, taking control in the same step when `take` is set. App.tsx listens. */
export function openComputer(take = false) {
  window.dispatchEvent(new CustomEvent("wildbots:computer", { detail: { take } }));
}

/** Tools that act on the household computer (native MCP `computer_*`/`browser_*` or legacy `computer_use`). */
export const usesComputer = (name?: string) =>
  !!name && /(?:^|[:/._-])(?:computer|browser)_/i.test(name);

/**
 * An assistant asks a person to take over the household computer. Take over opens the computer
 * and takes control; handing it back answers the request. Not now declines it, and a chat
 * message closes it so the assistant reads that message instead.
 */
export function ComputerHandoffCard({
  handoff,
  requestId,
  botId,
  assistantName,
  disconnected,
}: {
  handoff: ComputerHandoff;
  requestId: string;
  botId: string;
  assistantName?: string;
  disconnected: boolean;
}) {
  const name = assistantName || "The assistant";
  const [status, setStatus] = useState<ComputerStatus | null>(null);
  const [declining, setDeclining] = useState(false);
  const [accepted, setAccepted] = useState<string | null>(null);
  const [error, setError] = useState("");
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  useEffect(() => {
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const next = await request("GET /computer", { signal: controller.signal });
        if (!controller.signal.aborted) setStatus(next);
      } catch {
        /* The card keeps its last known status; Take over still opens the computer view. */
      }
    };
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void refresh();
    }, 4000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, []);
  const control = status?.control;
  const mine = control?.kind === "human" && !!control.mine;
  const elsewhere = control?.kind === "human" && !control.mine;
  const unavailable = status && (!status.available || !status.running);
  async function decline() {
    if (declining || accepted) return;
    setDeclining(true);
    setError("");
    try {
      const result = await request("POST /bots/:id/computer-handoffs/:requestId", {
        params: { id: botId, requestId },
        body: { decision: "decline", epoch: handoff.epoch, sessionId: handoff.sessionId },
      });
      if (!live.current) return;
      if (result.status === "expired")
        setError("This request had already closed. Refresh the conversation to see what happened.");
      else {
        const text = `You chose Not now. ${name} will continue without it.`;
        setAccepted(text);
        rememberSettled(botId, requestId, text);
      }
    } catch (cause) {
      if (live.current)
        setError(
          cause instanceof ApiError && cause.status < 500
            ? cause.message
            : "Couldn't reach WildBots. Try Not now again.",
        );
    } finally {
      if (live.current) setDeclining(false);
    }
  }
  if (accepted) return <SettledReceipt requestId={requestId} text={accepted} />;
  const stateClass =
    "handoff-state mt-3 mb-0 rounded-[10px] bg-rail px-3 py-2.5 text-sm leading-normal";
  return (
    <article
      className="approval-card computer-handoff mb-6 rounded-xl border border-line border-l-4 border-l-attention bg-raised p-[22px] phone:p-4 phone:[&_button]:min-h-[44px] [&_.actions_button]:inline-flex [&_.actions_button]:items-center [&_.actions_button]:justify-center [&_.actions_button]:gap-[7px] [&_h2]:text-lg [&_small]:text-[0.6875rem] [&_small]:leading-[1.5] [&_small]:text-muted-text"
      data-request-id={requestId}
      {...attentionAnchor("computer", requestId)}
    >
      <p className="eyebrow flex items-center gap-1.5">
        <Icon name="computer" size={16} />
        Household computer
      </p>
      <h2>{name} needs you on the computer</h2>
      <dl className="handoff-ask mt-3 mb-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-[0.35rem] coarse:grid-cols-1 phone:grid-cols-1">
        <dt className="text-muted-text">Why</dt>
        <dd className="m-0 [overflow-wrap:anywhere] coarse:mb-[0.4rem] phone:mb-[0.4rem]">
          {handoff.reason}
        </dd>
        <dt className="text-muted-text">What to do</dt>
        <dd className="m-0 [overflow-wrap:anywhere] coarse:mb-[0.4rem] phone:mb-[0.4rem]">
          {handoff.whatToDo}
        </dd>
      </dl>
      <p className="muted handoff-source mt-2.5 mb-0 text-sm leading-normal">
        In {name}'s words. {name} pauses its computer actions while you have control.
      </p>
      {mine ? (
        <p className={stateClass} role="status">
          You have control. Press Hand back in the computer view when you're done, and {name} will
          continue.
        </p>
      ) : elsewhere ? (
        <p className={stateClass} role="status">
          {control?.name || "Another household member"} has control right now. Open the computer to
          watch, or to take over from them.
        </p>
      ) : unavailable ? (
        <p className={stateClass} role="status">
          {status?.reason || "The household computer isn't running right now."}
        </p>
      ) : null}
      <div className="actions mt-4 flex flex-wrap gap-2.5 [&_button]:min-h-[44px]">
        <button
          type="button"
          className="primary with-progress"
          disabled={disconnected || declining || !!unavailable}
          // Someone else's control is only ever taken from inside the computer view.
          onClick={() => openComputer(!mine && !elsewhere)}
        >
          <Icon name="computer" size={16} />
          {mine || elsewhere ? "Open computer" : "Take over"}
        </button>
        {!mine && (
          <button
            type="button"
            className="with-progress"
            disabled={disconnected || declining}
            onClick={() => void decline()}
          >
            {declining && <Icon name="spinner" className="spin" size={16} />}
            {declining ? "Sending…" : "Not now"}
          </button>
        )}
      </div>
      <p className="muted secure-reply-hint mt-2.5 mb-0 text-sm leading-normal">
        Or send a message instead. That cancels this request so {name} can read it.
      </p>
      {error && <FormMessage tone="error">{error}</FormMessage>}
    </article>
  );
}
