import { useEffect, useRef, useState } from "react";
import type RFB from "@novnc/novnc";
import { request } from "../client-api";
import { computerSocketUrl } from "../lib/socket-url";
import { openComputer } from "./ComputerHandoffCard";
import { Icon } from "./Icon";

/**
 * A small live view of the shared desktop, docked in the transcript's corner while an assistant
 * uses the computer. It watches only, with its own attachment that never takes control, and
 * opening it shows the full computer view. Hidden, failed or dismissed, it holds no connection.
 */
export function ComputerPeek({ name }: { name: string }) {
  const screen = useRef<HTMLSpanElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ attempt: number; state: "live" | "gone" } | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [hidden, setHidden] = useState(
    () => typeof document !== "undefined" && document.visibilityState === "hidden",
  );
  useEffect(() => {
    const sync = () => {
      const nextHidden = document.visibilityState === "hidden";
      setHidden(nextHidden);
      if (nextHidden) setSettled((current) => (current?.state === "live" ? null : current));
    };
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  const state: "connecting" | "live" | "gone" =
    settled?.attempt === attempt ? settled.state : "connecting";
  const gone = state === "gone";
  useEffect(() => {
    if (dismissed || hidden || gone) return;
    const controller = new AbortController();
    let client: RFB | null = null;
    void (async () => {
      try {
        const [{ default: RemoteFrameBuffer }, ticket] = await Promise.all([
          import("@novnc/novnc"),
          request("POST /computer/desktop", {
            body: {},
            signal: controller.signal,
          }),
        ]);
        if (controller.signal.aborted || !screen.current) return;
        client = new RemoteFrameBuffer(screen.current, computerSocketUrl(ticket.path));
        client.viewOnly = true;
        client.scaleViewport = true;
        client.resizeSession = false;
        client.addEventListener("connect", () => {
          if (!controller.signal.aborted) setSettled({ attempt, state: "live" });
        });
        client.addEventListener("disconnect", () => {
          if (!controller.signal.aborted) setSettled({ attempt, state: "gone" });
        });
        client.addEventListener("securityfailure", () => {
          if (!controller.signal.aborted) setSettled({ attempt, state: "gone" });
        });
      } catch {
        if (!controller.signal.aborted) setSettled({ attempt, state: "gone" });
      }
    })();
    return () => {
      controller.abort();
      client?.disconnect();
    };
  }, [dismissed, hidden, attempt, gone]);
  if (dismissed || state === "gone") {
    const label = dismissed ? "Show live desktop" : "Reconnect desktop preview";
    return (
      <div className="computer-peek-pill" data-state={dismissed ? "dismissed" : "gone"}>
        <button
          type="button"
          className="computer-peek-restore inline-flex min-h-10 items-center gap-1.5 rounded-full border border-line bg-raised px-3.5 py-2 text-[0.8125rem] font-semibold text-ink shadow-[0_8px_22px_#0003] hover:enabled:border-brand hover:enabled:bg-accent-soft"
          aria-label={label}
          onClick={() => {
            setDismissed(false);
            setAttempt((value) => value + 1);
          }}
        >
          <Icon name={dismissed ? "computer" : "refresh"} size={14} />
          <span>{label}</span>
        </button>
      </div>
    );
  }
  return (
    <div className="computer-peek" data-state={state}>
      <button
        type="button"
        className="computer-peek-screen"
        aria-label={`Watch ${name} on the computer`}
        title="Open the computer"
        onClick={() => openComputer()}
      >
        <span ref={screen} className="computer-peek-canvas" aria-hidden="true" />
        {state === "connecting" && (
          <span className="computer-peek-wait" aria-hidden="true">
            <Icon name="spinner" className="spin" size={16} />
          </span>
        )}
        <span className="computer-peek-label" aria-hidden="true">
          <Icon name="computer" size={12} />
          Live
        </span>
      </button>
      <button
        type="button"
        className="computer-peek-close"
        aria-label="Hide the computer preview"
        onClick={() => setDismissed(true)}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}
