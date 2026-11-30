import { useEffect } from "react";

const INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

export type ActiveWindowState = {
  active: boolean;
  wasActive: boolean;
  attended: boolean;
  /** Evaluates whether the window is still actively used right now and its current idle time. */
  sample: () => { active: boolean; idleMs: number };
};

/**
 * Shared window-activity heartbeat hook. Tracks focus, visibility, and user input within
 * `idleMs`, invoking `onUpdate` on every transition or heartbeat while active, and `onLeave`
 * if unmounted while active.
 */
export function useActiveWindow({
  enabled,
  heartbeatMs,
  idleMs,
  onUpdate,
  onLeave,
  deps,
}: {
  enabled: boolean;
  heartbeatMs: number;
  idleMs: number;
  onUpdate: (state: ActiveWindowState) => void;
  onLeave: () => void;
  deps: readonly unknown[];
}) {
  useEffect(() => {
    if (!enabled) return;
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, heartbeatMs, idleMs, ...deps]);
}
