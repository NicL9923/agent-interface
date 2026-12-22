// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

beforeEach(() => {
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
afterEach(() => {
  vi.useRealTimers();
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
