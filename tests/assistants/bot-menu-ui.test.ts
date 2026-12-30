// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ComponentProps } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { defaultPreferences, type Bootstrap } from "../../src/shared/types";
import { mountRoot, waitForUi } from "../ui-harness";

// The menu code is held back to play a slow network, so these are gestures that beat it.
let release: () => void;
let fail: (error: Error) => void;
let held: Promise<void>;
let requests = 0;
const hold = () => {
  held = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
};

type SidebarProps = ComponentProps<typeof import("../../src/app/Sidebar").Sidebar>;
let root: Root;
let container: HTMLDivElement;
let props: SidebarProps;
let Sidebar: typeof import("../../src/app/Sidebar").Sidebar;

beforeEach(async () => {
  vi.useFakeTimers();
  ({ container, root } = mountRoot());
  // A fresh copy of the menu loader, which otherwise remembers having loaded.
  vi.resetModules();
  hold();
  requests = 0;
  // Registered afresh each time, because a mock factory's module is remembered once it has resolved.
  vi.doMock("../../src/app/BotMenuPopup", async () => {
    requests++;
    await held;
    return vi.importActual<typeof import("../../src/app/BotMenuPopup")>(
      "../../src/app/BotMenuPopup",
    );
  });
  ({ Sidebar } = await import("../../src/app/Sidebar"));
  props = {
    boot: {
      user: { id: "one", name: "One" },
      preferences: { ...defaultPreferences, favorites: ["ranch", "garden"] },
      bots: [
        { id: "ranch", name: "Ranch hand", activity: "idle" },
        { id: "garden", name: "Garden planner", activity: "idle" },
        { id: "barn", name: "Barn", activity: "idle" },
      ],
    } as Bootstrap,
    botId: "ranch",
    readThrough: {},
    view: "conversation",
    state: "idle",
    connectionLost: false,
    offline: false,
    mobile: false,
    open: true,
    update: null,
    onSelectBot: vi.fn(),
    onView: vi.fn(),
    onNewBot: vi.fn(),
    onSettings: vi.fn(),
    onUsage: vi.fn(),
    onSignOut: vi.fn(),
    onPin: vi.fn(),
    onBotSettings: vi.fn(),
    onMoveToSection: vi.fn(),
    onNewSection: vi.fn(),
  };
});

const render = () => act(async () => root.render(createElement(Sidebar, props)));
const rows = () => [...container.querySelectorAll<HTMLButtonElement>(".pinned-bot")];
const menus = () => [...document.body.querySelectorAll<HTMLElement>('[role="menu"]')];
const items = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const wait = (milliseconds: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
/** Lets the held menu code arrive, as the network eventually delivers it. */
const arrive = async () => {
  release();
  await act(async () => {
    await vi.dynamicImportSettled();
  });
};
const opened = (name: string) =>
  waitForUi(
    () => expect(menus().map((menu) => menu.getAttribute("aria-label"))).toEqual([name]),
    5000,
  );
const rightClick = async (row: Element, x = 100, y = 180) => {
  const event = new MouseEvent("contextmenu", {
    clientX: x,
    clientY: y,
    button: 2,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => row.dispatchEvent(event));
  return event;
};
const touch = (row: Element, type: string, x = 30, y = 40) =>
  act(async () => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", {
      value: type === "touchend" || type === "touchcancel" ? [] : [{ clientX: x, clientY: y }],
    });
    row.dispatchEvent(event);
  });

it("opens the first right click once the code arrives, without the browser's menu, on the same row element", async () => {
  await render();
  const row = rows()[1]!;
  row.focus();
  const event = await rightClick(row);
  expect(event.defaultPrevented).toBe(true);
  expect(menus()).toEqual([]);
  await arrive();
  await opened("Garden planner");
  // The row is never swapped, so a finger or keyboard on it is not orphaned when the code lands.
  expect(rows()[1]).toBe(row);
  await act(async () => items()[0]!.click());
  expect(props.onPin).toHaveBeenCalledExactlyOnceWith(props.boot.bots[1]);
  expect(props.onSelectBot).not.toHaveBeenCalled();
});

it("opens one menu, for the last row asked, when several are right-clicked while the code loads", async () => {
  await render();
  await rightClick(rows()[0]!, 50, 60);
  await rightClick(rows()[1]!);
  await arrive();
  await opened("Garden planner");
});

it("opens the first menu key press once the code arrives", async () => {
  await render();
  rows()[0]!.focus();
  const event = new KeyboardEvent("keydown", {
    key: "ContextMenu",
    bubbles: true,
    cancelable: true,
  });
  await act(async () => rows()[0]!.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
  await arrive();
  await opened("Ranch hand");
});

it("opens the first long press, even one that ends before the code arrives, without selecting the row", async () => {
  await render();
  const row = container.querySelector<HTMLButtonElement>(".bot-row")!;
  await touch(row, "touchstart");
  await wait(520);
  await touch(row, "touchend");
  await act(async () => row.click());
  expect(props.onSelectBot).not.toHaveBeenCalled();
  await arrive();
  await opened("Barn");
  expect(props.onSelectBot).not.toHaveBeenCalled();
});

it("opens one menu for a long press that also sends a context menu event, as on Android", async () => {
  await arrive();
  await render();
  const row = rows()[0]!;
  await touch(row, "touchstart");
  // Android's own event arrives before the timer, and must not be answered a second time by it.
  await rightClick(row, 30, 40);
  await opened("Ranch hand");
  const first = menus()[0];
  await wait(520);
  await rightClick(row, 30, 40);
  expect(menus()).toEqual([first]);
  await touch(row, "touchend");
  await act(async () => row.click());
  expect(props.onSelectBot).not.toHaveBeenCalled();
});

it("treats a quick tap or a scroll as a tap or a scroll, never as a long press", async () => {
  await arrive();
  await render();
  const row = rows()[0]!;
  await touch(row, "touchstart");
  await touch(row, "touchmove", 30, 70);
  await wait(520);
  await touch(row, "touchend");
  await touch(row, "touchstart");
  await touch(row, "touchcancel");
  await wait(520);
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(menus()).toEqual([]);
  await touch(row, "touchstart");
  await touch(row, "touchend");
  await act(async () => row.click());
  expect(props.onSelectBot).toHaveBeenCalledExactlyOnceWith("ranch");
});

it("does not pick the item under the pointer when the opening right click is released", async () => {
  await arrive();
  await render();
  await rightClick(rows()[1]!);
  await opened("Garden planner");
  const release = (x: number, y: number) =>
    act(async () =>
      items()[0]!.dispatchEvent(
        new MouseEvent("mouseup", { button: 2, clientX: x, clientY: y, bubbles: true }),
      ),
    );
  await release(100, 180);
  expect(props.onPin).not.toHaveBeenCalled();
  // Dragging from the press to an item still picks it.
  await release(130, 220);
  expect(props.onPin).toHaveBeenCalledOnce();
});

it("keeps the browser's menu away from the page behind the open menu", async () => {
  await arrive();
  await render();
  await rightClick(rows()[0]!);
  await opened("Ranch hand");
  const behind = document.body.querySelector('[role="presentation"][data-base-ui-inert]')!;
  const event = await (async () => {
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    await act(async () => behind.dispatchEvent(event));
    return event;
  })();
  expect(event.defaultPrevented).toBe(true);
});

it("leaves the menu code alone while offline and fetches it when the connection returns", async () => {
  // Idle time comes at once here, so the test does not wait out the fallback timer.
  vi.stubGlobal("requestIdleCallback", (run: () => void) => {
    run();
    return 0;
  });
  vi.stubGlobal("cancelIdleCallback", () => {});
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    await render();
    expect(requests).toBe(0);
    online.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("online")));
    await arrive();
    expect(requests).toBe(1);
  } finally {
    online.mockRestore();
  }
});

it("asks for the code again on the next gesture after a failed fetch", async () => {
  await render();
  await rightClick(rows()[0]!);
  fail(new Error("Failed to fetch dynamically imported module"));
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(menus()).toEqual([]);
  hold();
  await rightClick(rows()[0]!);
  await arrive();
  await opened("Ranch hand");
});
