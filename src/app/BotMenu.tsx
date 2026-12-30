import { cloneElement, useEffect, useState } from "react";
import type { ComponentProps, DOMAttributes, ReactElement } from "react";
import type { BotMenuPopup, BotMenuPopupProps } from "./BotMenuPopup";

/*
 * The popup library stays out of the startup bundle. The row is the same element throughout and
 * catches the right click, menu key and long press itself. The menu is a sibling that opens at
 * that point once its code is here, which is normally soon after the page first goes idle.
 */
let loading: Promise<typeof BotMenuPopup> | undefined;
/** Fetches the menu code once. A failed fetch is tried again by the next gesture. */
export function loadBotMenu() {
  return (loading ??= import("./BotMenuPopup").then(
    (module) => module.BotMenuPopup,
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  ));
}

/** Counts gestures across rows, so rows pressed while the code loads open one menu, the latest. */
let gestures = 0;

const LONG_PRESS_MS = 500;
const MOVE_TOLERANCE = 10;

function preloadWhenIdle() {
  const run = () => {
    // A request made offline can only fail, and WebKit reports that failure as an uncaught error.
    if (!navigator.onLine) window.addEventListener("online", run, { once: true });
    else loadBotMenu().catch(() => {});
  };
  const idle = typeof requestIdleCallback === "function";
  const id = idle ? requestIdleCallback(run, { timeout: 5000 }) : window.setTimeout(run, 2000);
  return () => {
    if (idle) cancelIdleCallback(id);
    else clearTimeout(id);
    window.removeEventListener("online", run);
  };
}

/** What a row hears. A plain closure, so a press in progress survives the row drawing again. */
function rowGestures(open: (row: HTMLElement, x: number, y: number) => void) {
  let press: { x: number; y: number; timer: number } | undefined;
  let touching = false;
  // The lift that ends a long press must not also select the row.
  let openedByTouch = false;
  const cancelPress = () => {
    clearTimeout(press?.timer);
    press = undefined;
  };
  const openFromTouch = (row: HTMLElement, x: number, y: number) => {
    cancelPress();
    // Android also sends a context menu event for a long press the timer may have answered.
    if (openedByTouch) return;
    openedByTouch = true;
    open(row, x, y);
  };
  const lift = () => {
    touching = false;
    cancelPress();
  };
  const handlers: DOMAttributes<HTMLElement> = {
    // The browser's own menu must never win, even while this one is still loading.
    onContextMenu: (event) => {
      event.preventDefault();
      const { currentTarget, clientX, clientY } = event;
      if (touching) openFromTouch(currentTarget, clientX, clientY);
      else open(currentTarget, clientX, clientY);
    },
    onKeyDown: (event) => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      event.preventDefault();
      open(event.currentTarget, 0, 0);
    },
    onTouchStart: (event) => {
      event.stopPropagation();
      cancelPress();
      touching = true;
      openedByTouch = false;
      loadBotMenu().catch(() => {});
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (!touch) return;
      const { clientX: x, clientY: y } = touch;
      const row = event.currentTarget;
      press = { x, y, timer: window.setTimeout(() => openFromTouch(row, x, y), LONG_PRESS_MS) };
    },
    onTouchMove: (event) => {
      const touch = event.touches[0];
      if (
        press &&
        (!touch ||
          event.touches.length !== 1 ||
          Math.abs(touch.clientX - press.x) > MOVE_TOLERANCE ||
          Math.abs(touch.clientY - press.y) > MOVE_TOLERANCE)
      )
        cancelPress();
    },
    onTouchEnd: lift,
    onTouchCancel: lift,
    onClickCapture: (event) => {
      if (!openedByTouch) return;
      event.preventDefault();
      event.stopPropagation();
      openedByTouch = false;
    },
  };
  return { handlers, cancelPress };
}

export type BotMenuProps = Omit<BotMenuPopupProps, "request"> & {
  /** The assistant's row, a button. */
  children: ReactElement;
};

export function BotMenu({ children, ...menu }: BotMenuProps) {
  const [shown, setShown] = useState<{
    Popup: typeof BotMenuPopup;
    request: BotMenuPopupProps["request"];
    gesture: number;
  }>();
  const [{ handlers, cancelPress }] = useState(() =>
    rowGestures((row, x, y) => {
      const gesture = ++gestures;
      loadBotMenu().then(
        (Popup) => {
          if (gesture === gestures && row.isConnected)
            setShown({ Popup, request: { row, x, y }, gesture });
        },
        () => {},
      );
    }),
  );
  useEffect(preloadWhenIdle, []);
  useEffect(() => cancelPress, [cancelPress]);

  const row = children as ReactElement<ComponentProps<"button">>;
  return (
    <>
      {cloneElement(row, {
        ...handlers,
        style: { WebkitTouchCallout: "none", ...row.props.style },
      })}
      {shown && <shown.Popup key={shown.gesture} {...menu} request={shown.request} />}
    </>
  );
}
