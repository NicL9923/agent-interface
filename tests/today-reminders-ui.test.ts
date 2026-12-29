// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api, write } from "../src/client-api";
import { TodayReminders } from "../src/components/TodayReminders";
import type { Reminder, ReminderList } from "../src/shared/reminders";
import { advance, mountRoot } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).strictClientApi(
    await original<typeof import("../src/client-api")>(),
  ),
);

const me = { id: "one", name: "One" };
const other = { id: "two", name: "Two" };
const reminder = (id: string, text: string, extra: Partial<Reminder> = {}): Reminder => ({
  id,
  text,
  at: "2026-11-07T22:00:00Z",
  state: "scheduled",
  recipient: me,
  creator: me,
  ...extra,
});
let list: ReminderList;
let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  const { clearReminderDrafts } = await import("../src/app/storage");
  clearReminderDrafts();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-07T18:00:00Z"));
  list = {
    you: "one",
    members: [me, other],
    reminders: [
      reminder("a", "Move the sprinkler", { state: "due" }),
      reminder("b", "Call Grandma", { creator: other }),
      reminder("c", "Bring in the mail", { recipient: other }),
    ],
  };
  vi.mocked(api)
    .mockReset()
    .mockImplementation(async () => list as never);
  vi.mocked(write).mockReset().mockResolvedValue({});
  ({ container, root } = mountRoot());
});

async function render() {
  await act(async () => root.render(createElement(TodayReminders)));
  await advance(10);
}
const row = (id: string) => container.querySelector<HTMLElement>(`[data-reminder-id="${id}"]`)!;
const buttons = (scope: ParentNode) =>
  [...scope.querySelectorAll("button")].map((node) => node.textContent);
async function click(scope: ParentNode, label: string) {
  const found = [...scope.querySelectorAll("button")].find((node) => node.textContent === label);
  expect(found, label).toBeDefined();
  await act(async () => found!.click());
  await advance(10);
}
const writes = () => vi.mocked(write).mock.calls.map(([path, body]) => [path, body]);

it("says who each reminder is for or from, and offers only what the viewer may do", async () => {
  await render();
  expect(row("a").textContent).toContain("Due ");
  expect(row("b").textContent).toContain("from Two");
  expect(row("c").textContent).toContain("for Two");
  expect(buttons(row("a"))).toEqual(["Done", "Snooze", "Cancel"]);
  expect(buttons(row("c"))).toEqual(["Cancel"]);
});

it("finishes and cancels with Undo, and snoozes to the chosen time", async () => {
  await render();
  await click(row("a"), "Done");
  expect(writes().at(-1)).toEqual(["/reminders/a/done", {}]);
  expect(container.querySelector('[role="status"]')!.textContent).toContain(
    "Done: Move the sprinkler",
  );
  await click(container, "Undo");
  expect(writes().at(-1)).toEqual(["/reminders/a/restore", {}]);
  expect(container.querySelector('[role="status"]')).toBeNull();

  await click(row("c"), "Cancel");
  expect(writes().at(-1)).toEqual(["/reminders/c/cancel", {}]);

  await click(row("b"), "Snooze");
  await click(row("b"), "1 hour");
  expect(writes().at(-1)).toEqual([
    "/reminders/b/snooze",
    { at: expect.stringMatching(/^2026-11-07T19:00:00/) },
  ]);
});

it("adds a reminder for another member and refuses a past time", async () => {
  await render();
  await click(container, "New reminder");
  const form = container.querySelector("form")!;
  const [text, when] = form.querySelectorAll("input");
  const type = async (input: HTMLInputElement | HTMLSelectElement, value: string) => {
    const prototype = Object.getPrototypeOf(input) as object;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(
        new Event(input.tagName === "SELECT" ? "change" : "input", {
          bubbles: true,
        }),
      );
    });
  };
  const local = (at: Date) =>
    new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  await type(text!, "  Water the plants ");
  await type(when!, local(new Date("2026-11-07T17:00:00Z")));
  expect(form.textContent).toContain("Choose a time in the future.");
  const add = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(add.disabled).toBe(true);
  await type(when!, local(new Date("2026-11-08T17:00:00Z")));
  await type(form.querySelector("select")!, "two");
  await act(async () => add.click());
  await advance(10);
  expect(writes()).toEqual([
    [
      "/reminders",
      { text: "Water the plants", at: "2026-11-08T17:00:00.000Z", recipientId: "two" },
    ],
  ]);
  expect(container.querySelector("form")).toBeNull();
});

it("shows a failed action and keeps the list", async () => {
  await render();
  vi.mocked(write).mockRejectedValueOnce(new Error("Only the person being reminded can do that."));
  await click(row("a"), "Done");
  expect(container.querySelector('[role="alert"]')!.textContent).toContain("Only the person");
  expect(row("a")).not.toBeNull();
  expect(container.textContent).not.toContain("Undo");
});

it("WEB-15 & X05: rejects nonexistent DST local times and shows a wrapping formatted preview for valid times", async () => {
  await render();
  await click(container, "New reminder");
  const form = container.querySelector("form")!;
  const [text, when] = form.querySelectorAll("input");
  const set = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  await set(text!, "Morning check");
  const add = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;

  // Probe the exact local spring-forward gap in this runtime's timezone, if any.
  const gap = (() => {
    const start = new Date("2027-01-01T00:00:00Z").getTime();
    for (let hours = 0; hours < 24 * 365; hours++) {
      const candidate = new Date(start + hours * 3_600_000);
      const localStr = new Date(candidate.getTime() - candidate.getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16);
      const probe = new Date(localStr);
      const roundTrip = new Date(probe.getTime() - probe.getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16);
      if (roundTrip !== localStr) return localStr;
    }
    // Check 02:30 explicitly on spring-forward dates as well.
    for (const value of ["2027-03-14T02:30", "2027-03-28T01:30"]) {
      const probe = new Date(value);
      const roundTrip = new Date(probe.getTime() - probe.getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16);
      if (roundTrip !== value) return value;
    }
    return null;
  })();

  if (gap) {
    await set(when!, gap);
    expect(form.textContent).toContain("Choose a valid time in your time zone.");
    expect(add.disabled).toBe(true);
    expect(form.textContent).not.toContain("Selected time");
  }

  const valid = new Date(Date.now() + 86_400_000);
  const validStr = new Date(valid.getTime() - valid.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
  await set(when!, validStr);
  expect(add.disabled).toBe(false);
  expect(form.textContent).toContain("Selected time");
  expect(form.querySelector("time")).not.toBeNull();
});

it("WEB-16: applies confirmed Done locally and shows Retry when the follow-up refresh fails", async () => {
  await render();
  vi.mocked(write).mockResolvedValueOnce({});
  vi.mocked(api).mockRejectedValueOnce(new Error("Refresh failed"));
  await click(row("a"), "Done");
  expect(container.querySelector('[data-reminder-id="a"]')).toBeNull();
  expect(container.querySelector('[role="status"]')!.textContent).toContain(
    "Done: Move the sprinkler",
  );
  expect(container.querySelector('[role="alert"]')!.textContent).toContain(
    "Couldn't refresh reminders.",
  );

  // Clicking Retry succeeds and clears the warning.
  vi.mocked(api).mockResolvedValueOnce({ ...list, reminders: list.reminders.slice(1) } as never);
  await click(container.querySelector('[role="alert"]')!, "Retry");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("WEB-09c: keeps newer reminder input typed while a save is in flight", async () => {
  let resolveAdd!: (value: unknown) => void;
  vi.mocked(write).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveAdd = resolve;
      }),
  );
  await render();
  await click(container, "New reminder");
  const form = container.querySelector("form")!;
  const [text, when] = form.querySelectorAll("input");
  const set = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const future = new Date("2026-11-08T17:00:00Z");
  const localStr = new Date(future.getTime() - future.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
  await set(text!, "First reminder");
  await set(when!, localStr);
  await act(async () => form.requestSubmit());

  await set(text!, "Feed the dogs");
  await act(async () => resolveAdd({}));
  await advance(10);
  expect(container.querySelector("form")).not.toBeNull();
  expect(container.querySelector<HTMLInputElement>("form input")!.value).toBe("Feed the dogs");
});

it("X06: preserves unfinished reminder draft across unmount and clears on Cancel or sign-out", async () => {
  const { forgetAccountContent } = await import("../src/app/storage");
  const mount = async () => {
    await act(async () => root.render(createElement(TodayReminders, { userId: "one" })));
    await advance(10);
  };
  await mount();
  await click(container, "New reminder");
  const text = container.querySelector<HTMLInputElement>("form input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      text,
      "Call vet",
    );
    text.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Leaving Today (unmounting) and returning preserves the draft.
  await act(async () => root.render(createElement("div")));
  await mount();
  expect(container.querySelector("form")).not.toBeNull();
  expect(container.querySelector<HTMLInputElement>("form input")!.value).toBe("Call vet");

  // Explicit Cancel clears it.
  await click(container.querySelector("form")!, "Cancel");
  await act(async () => root.render(createElement("div")));
  await mount();
  expect(container.querySelector("form")).toBeNull();

  // Sign-out clears it as well.
  await click(container, "New reminder");
  const again = container.querySelector<HTMLInputElement>("form input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      again,
      "Buy hay",
    );
    again.dispatchEvent(new Event("input", { bubbles: true }));
  });
  forgetAccountContent("one");
  await act(async () => root.render(createElement("div")));
  await mount();
  expect(container.querySelector("form")).toBeNull();
});

it("WEB-24: focuses the targeted reminder row or reports when it is no longer upcoming", async () => {
  const onFocused = vi.fn();
  await act(async () =>
    root.render(
      createElement(TodayReminders, {
        userId: "one",
        focusReminderId: "b",
        onReminderFocused: onFocused,
      }),
    ),
  );
  await advance(10);
  expect(row("b").hasAttribute("data-focused")).toBe(true);
  expect(onFocused).toHaveBeenCalledTimes(1);

  const onMissingFocused = vi.fn();
  await act(async () =>
    root.render(
      createElement(TodayReminders, {
        userId: "one",
        focusReminderId: "gone",
        onReminderFocused: onMissingFocused,
      }),
    ),
  );
  await advance(10);
  expect(container.textContent).toContain("no longer upcoming");
  expect(onMissingFocused).toHaveBeenCalledTimes(1);
});

it("unwraps { reminder } from add, restore, and snooze when the follow-up refresh fails", async () => {
  await render();
  const future = new Date("2026-11-08T17:00:00Z");
  const localStr = new Date(future.getTime() - future.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);

  // Add succeeds with { reminder }, follow-up GET fails.
  const added = reminder("d", "Fix pasture gate", { at: "2026-11-08T17:00:00.000Z" });
  await click(container, "New reminder");
  const form = container.querySelector("form")!;
  const [text, when] = form.querySelectorAll("input");
  const set = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  await set(text!, "Fix pasture gate");
  await set(when!, localStr);
  vi.mocked(write).mockResolvedValueOnce({ reminder: added });
  vi.mocked(api).mockRejectedValueOnce(new Error("Refresh failed"));
  await act(async () => form.requestSubmit());
  await advance(10);
  expect(row("d").textContent).toContain("Fix pasture gate");
  expect(container.querySelector('[role="alert"]')!.textContent).toContain(
    "Couldn't refresh reminders.",
  );
  vi.mocked(api).mockResolvedValueOnce({ ...list, reminders: [...list.reminders, added] } as never);
  await click(container.querySelector('[role="alert"]')!, "Retry");
  expect(container.querySelector('[role="alert"]')).toBeNull();

  // Done + Undo (restore) succeeds with { reminder }, follow-up GET fails.
  const restored = reminder("a", "Move the sprinkler", {
    at: "2026-11-07T20:00:00.000Z",
    state: "scheduled",
  });
  vi.mocked(write).mockResolvedValueOnce({ reminder: reminder("a", "Move the sprinkler") });
  await click(row("a"), "Done");
  vi.mocked(write).mockResolvedValueOnce({ reminder: restored });
  vi.mocked(api).mockRejectedValueOnce(new Error("Refresh failed"));
  await click(container, "Undo");
  expect(row("a").textContent).toContain("Move the sprinkler");
  expect(row("a").textContent).not.toContain("Due ");
  expect(container.querySelector('[role="alert"]')!.textContent).toContain(
    "Couldn't refresh reminders.",
  );
  vi.mocked(api).mockResolvedValueOnce({
    ...list,
    reminders: [restored, ...list.reminders.slice(1)],
  } as never);
  await click(container.querySelector('[role="alert"]')!, "Retry");
  expect(container.querySelector('[role="alert"]')).toBeNull();

  // Snooze succeeds with { reminder } carrying a distinct server-adjusted time and text, follow-up GET fails.
  const snoozed = reminder("b", "Call Grandma (server)", {
    at: "2026-11-07T23:30:00.000Z",
    state: "scheduled",
    creator: other,
  });
  await click(row("b"), "Snooze");
  vi.mocked(write).mockResolvedValueOnce({ reminder: snoozed });
  vi.mocked(api).mockRejectedValueOnce(new Error("Refresh failed"));
  await click(row("b"), "1 hour");
  expect(row("b").textContent).toContain("Call Grandma (server)");
  expect(container.querySelector('[role="alert"]')!.textContent).toContain(
    "Couldn't refresh reminders.",
  );
});

it("refocuses the same reminder when notified a second time after focus clears", async () => {
  const onFocused = vi.fn();
  await act(async () =>
    root.render(
      createElement(TodayReminders, {
        userId: "one",
        focusReminderId: "b",
        onReminderFocused: onFocused,
      }),
    ),
  );
  await advance(10);
  expect(onFocused).toHaveBeenCalledTimes(1);
  expect(row("b").hasAttribute("data-focused")).toBe(true);

  const focusSpy = vi.spyOn(row("b"), "focus");
  // Parent clears focusReminderId after handling the notification.
  await act(async () =>
    root.render(
      createElement(TodayReminders, {
        userId: "one",
        focusReminderId: undefined,
        onReminderFocused: onFocused,
      }),
    ),
  );
  await advance(10);
  expect(row("b").hasAttribute("data-focused")).toBe(true);

  // Same notification arrives again.
  await act(async () =>
    root.render(
      createElement(TodayReminders, {
        userId: "one",
        focusReminderId: "b",
        onReminderFocused: onFocused,
      }),
    ),
  );
  await advance(10);
  expect(onFocused).toHaveBeenCalledTimes(2);
  expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

  // Clear again, drop reminder b from the server response, then notify for b once more.
  list = { ...list, reminders: list.reminders.filter((item) => item.id !== "b") };
  await act(async () =>
    root.render(
      createElement(TodayReminders, {
        userId: "one",
        focusReminderId: undefined,
        onReminderFocused: onFocused,
      }),
    ),
  );
  await advance(30_000);
  await act(async () =>
    root.render(
      createElement(TodayReminders, {
        userId: "one",
        focusReminderId: "b",
        onReminderFocused: onFocused,
      }),
    ),
  );
  await advance(10);
  expect(onFocused).toHaveBeenCalledTimes(3);
  expect(container.textContent).toContain("no longer upcoming");
});

it("clears the reminder draft when toggling New reminder closed", async () => {
  await act(async () => root.render(createElement(TodayReminders, { userId: "one" })));
  await advance(10);
  await click(container, "New reminder");
  const text = container.querySelector<HTMLInputElement>("form input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      text,
      "Check troughs",
    );
    text.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(container, "New reminder");
  await act(async () => root.render(createElement("div")));
  await act(async () => root.render(createElement(TodayReminders, { userId: "one" })));
  await advance(10);
  expect(container.querySelector("form")).toBeNull();
  await click(container, "New reminder");
  expect(container.querySelector<HTMLInputElement>("form input")!.value).toBe("");
});
