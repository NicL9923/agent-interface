import { useEffect, useRef, useState } from "react";

/**
 * Delays showing a transient status (such as a loading indicator) until `active` stays true for
 * `delayMs`, and once shown keeps it visible for at least `minHoldMs` so fast local or cached
 * transitions never flash a spinner.
 */
export function useDelayedStatus(active: boolean, delayMs = 150, minHoldMs = 250): boolean {
  const [shown, setShown] = useState(active && delayMs <= 0);
  const [holding, setHolding] = useState(active && delayMs <= 0 && minHoldMs > 0);
  const [prevActive, setPrevActive] = useState(active);
  const holdTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  if (prevActive !== active) {
    setPrevActive(active);
    if (active && !shown && delayMs <= 0) {
      setShown(true);
      if (minHoldMs > 0) setHolding(true);
    } else if (!active && shown && !holding) {
      setShown(false);
    }
  }

  useEffect(
    () => () => {
      clearTimeout(holdTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (!active) return;
    if (shown) {
      if (delayMs <= 0 && holding && holdTimer.current === undefined && minHoldMs > 0) {
        holdTimer.current = setTimeout(() => {
          holdTimer.current = undefined;
          setHolding(false);
        }, minHoldMs);
      }
      return;
    }
    if (delayMs <= 0) return;
    const delayTimer = setTimeout(() => {
      setShown(true);
      if (minHoldMs > 0) {
        setHolding(true);
        clearTimeout(holdTimer.current);
        holdTimer.current = setTimeout(() => {
          holdTimer.current = undefined;
          setHolding(false);
        }, minHoldMs);
      }
    }, delayMs);
    return () => clearTimeout(delayTimer);
  }, [active, shown, holding, delayMs, minHoldMs]);

  if (!active && !holding && shown) {
    setShown(false);
  }

  return shown;
}
