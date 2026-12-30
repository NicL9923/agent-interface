import { useCallback, useEffect, useInsertionEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { formatCombo, shortcuts } from "./shortcuts";

export const TOAST_MS = 5000;
export type ToastValue = { id: number; message: string; undo?: (() => void) | undefined };

/**
 * One short-lived notice at a time, with an optional Undo, belonging to the signed-in person who
 * caused it. Another person signing in, or signing out, hides it, and its Undo never runs for
 * them. The timer pauses while the pointer or keyboard focus is on the toast, so nobody loses it
 * while reaching for the button.
 */
export function useToast(owner: string | undefined) {
  const [toast, setToast] = useState<(ToastValue & { owner: string }) | null>(null);
  const next = useRef(0);
  const ownerRef = useRef(owner);
  useInsertionEffect(() => {
    ownerRef.current = owner;
  });
  const show = useCallback((message: string, undo?: () => void) => {
    const shownFor = ownerRef.current;
    if (shownFor) setToast({ id: ++next.current, message, undo, owner: shownFor });
  }, []);
  const dismiss = useCallback(() => setToast(null), []);
  // A change of person drops the toast outright, so it cannot come back if they return.
  if (toast && toast.owner !== owner) {
    setToast(null);
  }
  const shown = toast && toast.owner === owner ? toast : null;
  /** Runs the shown toast's undo once. False when nothing can be undone. */
  const undo = useCallback(() => {
    if (!shown?.undo || shown.owner !== ownerRef.current) return false;
    shown.undo();
    setToast(null);
    return true;
  }, [shown]);
  return { toast: shown as ToastValue | null, show, dismiss, undo };
}

export function Toast({
  toast,
  onDismiss,
  onUndo,
}: {
  toast: ToastValue | null;
  onDismiss: () => void;
  onUndo: () => void;
}) {
  const [pausedId, setPausedId] = useState<number | null>(null);
  const paused = toast !== null && pausedId === toast.id;
  const hovered = useRef(false),
    focused = useRef(false);
  const settle = () => setPausedId(toast && (hovered.current || focused.current) ? toast.id : null);
  useEffect(() => {
    if (!toast || paused) return;
    const timer = setTimeout(onDismiss, TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast, paused, onDismiss]);
  useEffect(() => {
    hovered.current = focused.current = false;
  }, [toast?.id]);
  // The region stays mounted, so screen readers already watch it when a message arrives.
  return (
    <div
      className="toast-region pointer-events-none fixed bottom-5 left-5 z-40 w-max max-w-[min(420px,calc(100vw-40px))] phone:bottom-[max(20px,calc(env(safe-area-inset-bottom)+8px))] phone:left-1/2 phone:max-w-[calc(100vw-24px)] phone:-translate-x-1/2"
      role="status"
      aria-live="polite"
    >
      {toast && (
        <div
          key={toast.id}
          className="toast pointer-events-auto flex items-center gap-2 rounded-[14px] bg-ink py-1.5 pr-1.5 pl-4 text-sm text-surface shadow-[0_10px_30px_#0004] [&_button]:border-0 [&_button]:text-inherit [&_button:hover:enabled]:bg-[#fff2]"
          onPointerEnter={() => {
            hovered.current = true;
            settle();
          }}
          onPointerLeave={() => {
            hovered.current = false;
            settle();
          }}
          onFocus={() => {
            focused.current = true;
            settle();
          }}
          onBlur={() => {
            focused.current = false;
            settle();
          }}
        >
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{toast.message}</span>
          {toast.undo && (
            <button
              type="button"
              className="toast-undo inline-flex items-center gap-1.5 px-3 py-[7px] font-semibold !text-accent-soft"
              title={`Undo (${formatCombo(shortcuts.undo)})`}
              onClick={onUndo}
            >
              <Icon name="undo" size={15} />
              Undo
            </button>
          )}
          <button
            type="button"
            className="icon-button toast-close p-2 opacity-70"
            aria-label="Dismiss"
            onClick={onDismiss}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
