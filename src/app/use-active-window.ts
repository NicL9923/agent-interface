import { useEffect, useEffectEvent } from "react";

const INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

export type ActiveWindowState = {
  active: boolean;
  wasActive: boolean;
  attended: boolean;
  /** Evaluates whether the window is still actively used right now and its current idle time. */
  sample: () => { active: boolean; idleMs: number };
};

export type ActiveWindowSession = {
  onUpdate: (state: ActiveWindowState) => void;
  onLeave: () => void;
};

/**
 * Shared window-activity heartbeat hook. Tracks focus, visibility, and user input within
 * `idleMs`, starting a fresh session whenever `resetKey` changes. `session` runs when the
 * effect starts so `onLeave` keeps the subject captured for that session during cleanup.
 */
export function useActiveWindow({
  enabled,
  heartbeatMs,
  idleMs,
  resetKey,
  session,
}: {
  enabled: boolean;
  heartbeatMs: number;
  idleMs: number;
  resetKey: string | undefined;
  session: () => ActiveWindowSession;
}) {
  const startSession = useEffectEvent(session);
  useEffect(() => {
    if (!enabled) return;
    const { onUpdate, onLeave } = startSession();
    const controller = new AbortController();
    let engaged = false;
    let lastInput = Date.now();
    const attended = () => document.visibilityState === "visible" && document.hasFocus();
    const sample = () => {
      const idle = Date.now() - lastInput;
      return { active: !controller.signal.aborted && attended() && idle < idleMs, idleMs: idle };
    };
    const update = () => {
      const { active: now } = sample();
      if (now || engaged) {
        onUpdate({ active: now, wasActive: engaged, attended: attended(), sample });
      }
      engaged = now;
    };
    const input = () => {
      lastInput = Date.now();
      if (!engaged) update();
    };
    update();
    const timer = setInterval(update, heartbeatMs);
    for (const name of INPUT_EVENTS) window.addEventListener(name, input, { passive: true });
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(timer);
      for (const name of INPUT_EVENTS) window.removeEventListener(name, input);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
      controller.abort();
      if (engaged) onLeave();
    };
  }, [enabled, heartbeatMs, idleMs, resetKey]);
}
