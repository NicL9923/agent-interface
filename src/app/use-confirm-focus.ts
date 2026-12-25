import { useEffect, useInsertionEffect, useRef, type RefObject } from "react";

export type FocusTarget = RefObject<HTMLElement | null> | (() => HTMLElement | null);

function resolve(target: FocusTarget): HTMLElement | null {
  return typeof target === "function" ? target() : target.current;
}

/**
 * Focuses the safe control when an inline prompt or form opens, and returns focus
 * to the trigger that opened it when it closes. Does nothing on mount while closed.
 */
export function useConfirmFocus(open: boolean, safeRef: FocusTarget, triggerRef: FocusTarget) {
  const wasOpen = useRef(false);
  const latestSafe = useRef(safeRef);
  const latestTrigger = useRef(triggerRef);
  useInsertionEffect(() => {
    latestSafe.current = safeRef;
    latestTrigger.current = triggerRef;
  });
  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      resolve(latestSafe.current)?.focus();
    } else if (wasOpen.current) {
      wasOpen.current = false;
      const target = resolve(latestTrigger.current);
      if (target?.isConnected) target.focus();
    }
  }, [open]);
}
