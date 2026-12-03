import { useEffect, useLayoutEffect, useRef } from "react";
import type { Talk } from "../app/use-talk";
import { cn } from "../lib/utils";
import { Icon } from "./Icon";

const statusText = (talk: Talk, name: string) =>
  ({
    idle: "",
    connecting: "Connecting…",
    listening: "Listening",
    thinking: `${name} is thinking`,
    working: `${name} is working on it`,
    speaking: `${name} is speaking`,
  })[talk.status];

const panelShell =
  "talk-panel m-0 mb-2.5 min-w-0 rounded-[18px] border border-line bg-raised py-2 pr-2 pl-3.5 shadow-[0_5px_18px_#1b251a05] max-[420px]:pl-2.5";

/** The live conversation above the composer: what is happening, the latest words from each side, mute and end. */
export function TalkPanel({ talk, name }: { talk: Talk; name: string }) {
  const captionsRef = useRef<HTMLDivElement>(null);
  const followCaptions = useRef(true);
  const { you, assistant } = talk.captions;
  useEffect(() => {
    if (talk.status === "idle" || (!you && !assistant)) {
      followCaptions.current = true;
    }
  }, [talk.status, you, assistant]);
  useLayoutEffect(() => {
    const box = captionsRef.current;
    if (!box || !followCaptions.current) return;
    box.scrollTop = box.scrollHeight;
  }, [you, assistant]);
  if (talk.status === "idle") {
    const message = talk.error || talk.notice;
    if (!message) return null;
    return (
      <div
        className={cn(
          panelShell,
          "talk-message flex items-center gap-2 text-muted-text",
          talk.error && "talk-error text-danger",
        )}
        role={talk.error ? "alert" : "status"}
      >
        <Icon name={talk.error ? "alert" : "talk"} size={16} />
        <p className="m-0 min-w-0 flex-1 text-[0.8125rem] leading-[1.45] [overflow-wrap:anywhere]">
          {message}
        </p>
        <button
          type="button"
          className="icon-button grid min-h-[44px] min-w-[44px] place-items-center border-0 p-0 text-muted-text hover:enabled:text-ink"
          aria-label="Dismiss"
          onClick={talk.dismiss}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
    );
  }
  const activeVoice = talk.status === "listening" || talk.status === "speaking";
  const waiting = talk.status === "thinking" || talk.status === "working";
  const barDelays = [
    { id: "bar-1", cls: "" },
    { id: "bar-2", cls: "[animation-delay:-0.25s]" },
    { id: "bar-3", cls: "[animation-delay:-0.5s]", tall: true },
    { id: "bar-4", cls: "[animation-delay:-0.15s]" },
    { id: "bar-5", cls: "[animation-delay:-0.4s]" },
  ];
  return (
    <section
      className={cn(panelShell, "border-[color-mix(in_srgb,var(--accent)_45%,var(--line))]")}
      data-talk-status={talk.status}
      aria-label={`Live talk with ${name}`}
    >
      <div className="talk-head flex min-w-0 items-center gap-2.5">
        <span
          className="talk-meter flex h-[22px] shrink-0 items-center gap-[3px] text-brand"
          aria-hidden="true"
        >
          {barDelays.map((bar) => (
            <i
              key={bar.id}
              className={cn(
                "block h-1.5 w-[3px] rounded-[2px] bg-current opacity-45",
                bar.cls,
                activeVoice &&
                  "opacity-100 motion-safe:animate-[talk-level_1.1s_ease-in-out_infinite]",
                talk.status === "speaking" && "motion-safe:[animation-duration:0.7s]",
                waiting && "opacity-80 motion-safe:animate-[talk-wait_1.4s_ease-in-out_infinite]",
                activeVoice && bar.tall && "motion-reduce:h-4",
              )}
            />
          ))}
        </span>
        <p
          className="talk-status m-0 min-w-0 flex-1 text-sm font-semibold [overflow-wrap:anywhere]"
          role="status"
        >
          {statusText(talk, name)}
          {talk.muted ? " · muted" : ""}
        </p>
        <div className="talk-actions flex shrink-0 gap-1.5">
          <button
            type="button"
            className="flex min-h-[44px] items-center gap-1.5 rounded-[22px] px-3 py-2 text-[0.8125rem] aria-pressed:border-brand aria-pressed:bg-accent-soft max-[420px]:min-w-[44px] max-[420px]:justify-center max-[420px]:[&_span]:hidden"
            aria-label="Mute microphone"
            aria-pressed={talk.muted}
            disabled={talk.status === "connecting"}
            onClick={talk.toggleMute}
          >
            <Icon name={talk.muted ? "micOff" : "mic"} size={16} />
            <span>{talk.muted ? "Unmute" : "Mute"}</span>
          </button>
          <button
            type="button"
            className="talk-end flex min-h-[44px] items-center gap-1.5 rounded-[22px] border-[color-mix(in_srgb,var(--danger)_45%,var(--line))] px-3 py-2 text-[0.8125rem] text-danger hover:enabled:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] max-[420px]:min-w-[44px] max-[420px]:justify-center max-[420px]:[&_span]:hidden"
            aria-label="End talk"
            onClick={talk.end}
          >
            <Icon name="stop" size={14} />
            <span>End</span>
          </button>
        </div>
      </div>
      {(you || assistant) && (
        <div
          ref={captionsRef}
          className="talk-captions mt-1.5 mr-1.5 mb-0.5 grid max-h-[7.5em] gap-1 overflow-y-auto"
          onScroll={() => {
            const box = captionsRef.current;
            if (!box) return;
            followCaptions.current = box.scrollHeight - box.clientHeight - box.scrollTop < 16;
          }}
        >
          {you && (
            <p className="m-0 text-sm leading-[1.45] text-ink [overflow-wrap:anywhere]">
              <span className="talk-who mr-1.5 text-xs font-semibold text-muted-text">You</span>
              {you}
            </p>
          )}
          {assistant && (
            <p className="m-0 text-sm leading-[1.45] text-ink [overflow-wrap:anywhere]">
              <span className="talk-who mr-1.5 text-xs font-semibold text-muted-text">{name}</span>
              {assistant}
            </p>
          )}
        </div>
      )}
      {talk.error && (
        <div className="talk-inline-error mt-1.5 text-[0.8125rem] text-danger" role="alert">
          <span>{talk.error}</span>
          <button
            type="button"
            className="icon-button"
            aria-label="Dismiss talk error"
            onClick={talk.dismiss}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
    </section>
  );
}
