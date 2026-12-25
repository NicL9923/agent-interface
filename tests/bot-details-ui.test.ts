// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { BotDetails } from "../src/app/BotDetails";
import { defaultPreferences, type Bootstrap, type Preferences } from "../src/shared/types";
import type { ComponentProps } from "react";
import { mountRoot, stubMatchMedia, typeInto } from "./ui-harness";

let root: Root;
let container: HTMLDivElement;
let props: ComponentProps<typeof BotDetails>;
let saved: Preferences[];
beforeEach(() => {
  // A minute tick renders every timestamp again, on a real timer here, and a render outside act() fails the test, so a minute that
  // turned mid-test failed correct code. A stopped Date never reaches the next minute, so a tick has nothing to render, and at the top
  // of a minute the timer waits a full real minute between ticks. Timers stay real; tests/setup-ui.ts restores Date after each test.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 9, 25, 12) });
  // This file looks at a live avatar, so motion is on.
  stubMatchMedia(() => false);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = false;
    },
  });
  ({ container, root } = mountRoot());
  saved = [];
  const bot = {
    id: "ranch",
    name: "Ranch hand",
    activity: "idle" as const,
    shared: true,
    model: "m",
    provider: "p",
  };
  props = {
    boot: {
      user: { id: "one", name: "One", email: "one@example.test" },
      preferences: {
        ...defaultPreferences,
        sections: [{ id: "house", name: "Around the house", botIds: ["ranch"] }],
      },
      bots: [bot],
    } as Bootstrap,
    bot,
    avatarState: "working",
    conversation: null,
    connectionLost: false,
    // Like the session: each edit runs on the preferences on screen, and its result goes on screen at once.
    editPreferences: vi.fn(async (edit: (value: Preferences) => Preferences) => {
      const before = props.boot.preferences;
      const next = edit(before);
      if (next === before) return "unchanged" as const;
      saved.push(next);
      props = { ...props, boot: { ...props.boot, preferences: next } };
      root.render(createElement(BotDetails, props));
      return "saved" as const;
    }),
    onSettings: vi.fn(),
    onFind: vi.fn(),
    onClose: vi.fn(),
  };
});
const render = () => act(async () => root.render(createElement(BotDetails, props)));
const facts = () =>
  Object.fromEntries(
    [...container.querySelectorAll(".bot-details-facts .settings-row")].map((row) => [
      row.querySelector("dt")!.textContent,
      row.querySelector("dd")!.textContent,
    ]),
  );
const select = () => container.querySelector<HTMLSelectElement>(".bot-details select")!;
const pick = (value: string) =>
  act(async () => {
    select().value = value;
    select().dispatchEvent(new Event("change", { bubbles: true }));
  });

it("shows a live avatar, who it is, and the per-assistant choices", async () => {
  await render();
  expect(
    container
      .querySelector(".avatar-wrap[style*='--avatar-size: 88px']")
      ?.getAttribute("data-reduced-motion"),
  ).toBe("false");
  expect(container.querySelector("h2")?.textContent).toBe("Ranch hand");
  expect(container.querySelector(".bot-details-hero")?.textContent).toContain(
    "Shared with your household",
  );
  expect(facts()).toEqual({ Model: "p / m", Now: "Working", "Last message": "No messages yet" });
  // Artifacts come from this assistant's open conversation, so another one's sheet leaves them out.
  expect(container.textContent).not.toContain("Outputs");
  await act(async () => container.querySelector<HTMLInputElement>('[role="switch"]')!.click());
  expect(saved.at(-1)!.followBots).toEqual(["ranch"]);
  await act(async () =>
    Array.from(container.querySelectorAll("button"))
      .find((item) => item.textContent === "Settings")!
      .click(),
  );
  expect(props.onSettings).toHaveBeenCalledWith(props.bot);
});

it("moves the assistant between sections, and into a new one named here", async () => {
  await render();
  expect(select().value).toBe("house");
  await pick("");
  expect(saved.at(-1)!.sections).toEqual([{ id: "house", name: "Around the house", botIds: [] }]);
  await pick(
    Array.from(select().options).find((option) => option.textContent === "New section…")!.value,
  );
  const name = container.querySelector<HTMLInputElement>('[aria-label="New section name"]')!;
  expect(document.activeElement).toBe(name);
  await typeInto(name, "Outdoors");
  await act(async () => container.querySelector<HTMLFormElement>(".section-add")!.requestSubmit());
  const sections = saved.at(-1)!.sections;
  expect(sections.map((section) => [section.name, section.botIds])).toEqual([
    ["Around the house", []],
    ["Outdoors", ["ranch"]],
  ]);
});

it("opens ready to name a new section when the home menu asks for one", async () => {
  props.startNewSection = true;
  await render();
  expect(document.activeElement).toBe(container.querySelector('[aria-label="New section name"]'));
  await act(async () => container.querySelector<HTMLFormElement>(".section-add")!.requestSubmit());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Enter a section name.");
  expect(props.editPreferences).not.toHaveBeenCalled();
});

it("counts messages without a word and character estimate unless Advanced details is on", async () => {
  props.conversation = {
    botId: "ranch",
    sessionId: "sess-abc-123",
    messages: [{ id: "u1", role: "user", text: "Check the barn door" }],
    files: [],
    activity: { state: "idle" },
    draft: null,
    readPosition: null,
  };
  await render();
  expect(facts()["This conversation"]).toBe("1 message");
});

it("says when the assistant last spoke and opens Find in its chat", async () => {
  // The server sends a preview as plain words.
  props.bot = {
    ...props.bot,
    lastMessage: {
      text: "Gate battery replaced Check next month.",
      at: new Date(Date.now() - 5 * 60_000).toISOString(),
    },
  };
  props.avatarState = "idle";
  await render();
  const last = facts()["Last message"]!;
  expect(last).toContain("Gate battery replaced Check next month.");
  expect(last).not.toContain("**");
  expect(container.querySelector(".bot-details-facts time")).not.toBeNull();
  expect(facts().Now).toBeUndefined();
  await act(async () =>
    Array.from(container.querySelectorAll("button"))
      .find((item) => item.textContent === "Find")!
      .click(),
  );
  expect(props.onFind).toHaveBeenCalledWith("ranch");
});

it("shows conversation message count, approximate size, and Advanced session ID copy", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  props.boot = {
    ...props.boot,
    preferences: { ...props.boot.preferences, presentation: "advanced" },
  };
  props.conversation = {
    botId: "ranch",
    sessionId: "sess-abc-123",
    earlier: 8,
    messages: [
      { id: "u1", role: "user", text: "Check the barn door" },
      { id: "t1", role: "tool", text: "ignored tool payload" },
      { id: "a1", role: "assistant", text: "Barn door is locked." },
    ],
    files: [],
    activity: { state: "idle" },
    draft: null,
    readPosition: null,
  };
  await render();
  const summary = facts()["This conversation"]!;
  expect(summary).toContain("2 of 10 messages loaded");
  expect(summary).toContain("~8 words");
  expect(summary).toContain("sess-abc-123");
  const copyButton = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Copy session ID"]',
  )!;
  await act(async () => copyButton.click());
  expect(writeText).toHaveBeenCalledWith("sess-abc-123");
});

it("waits until blur or Enter to save Morning brief time, restores on Escape or failure, and saves on close", async () => {
  const onMorningBrief = vi.fn(async () => props.boot.preferences);
  const bot = { ...props.bot, shared: false, ownerId: "one" };
  props = {
    ...props,
    bot,
    boot: {
      ...props.boot,
      bots: [bot],
      capabilities: { routines: { supported: true } } as Bootstrap["capabilities"],
      preferences: {
        ...props.boot.preferences,
        mainBotId: "ranch",
        morningBrief: {
          enabled: true,
          timeOfDay: "07:00",
          timezone: "America/Chicago",
          allowUnattendedActions: false,
        },
      },
    },
    applyPreferences: vi.fn(),
    onCheckIns: vi.fn(),
    onMorningBrief,
  };
  await render();
  const field = container.querySelector<HTMLInputElement>('input[type="time"]')!;
  expect(field.value).toBe("07:00");

  // Changing hour then minute before blur sends only one save with the settled value.
  field.focus();
  await typeInto(field, "08:00");
  await typeInto(field, "08:30");
  expect(onMorningBrief).not.toHaveBeenCalled();
  await act(async () => field.blur());
  expect(onMorningBrief).toHaveBeenCalledTimes(1);
  expect(onMorningBrief).toHaveBeenCalledWith({ enabled: true, timeOfDay: "08:30" });

  // Escape restores the saved value without saving.
  await typeInto(field, "09:15");
  await act(async () =>
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(field.value).toBe("07:00");
  expect(onMorningBrief).toHaveBeenCalledTimes(1);

  // Failed save shows the saved value again beside the error and never disables the field.
  let rejectSave!: (reason: Error) => void;
  onMorningBrief.mockImplementationOnce(
    () =>
      new Promise<Preferences>((_res, rej) => {
        rejectSave = rej;
      }),
  );
  await typeInto(field, "10:45");
  await act(async () =>
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  expect(field.disabled).toBe(false);
  await act(async () => rejectSave(new Error("Brief save failed")));
  expect(field.value).toBe("07:00");
  expect(container.textContent).toContain("Brief save failed");

  // Unmounting with an unsaved valid time saves it.
  onMorningBrief.mockClear();
  await typeInto(field, "06:15");
  expect(onMorningBrief).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  expect(onMorningBrief).toHaveBeenCalledTimes(1);
  expect(onMorningBrief).toHaveBeenCalledWith({ enabled: true, timeOfDay: "06:15" });
});

it("toggles Morning brief on and off", async () => {
  const onMorningBrief = vi.fn(async () => props.boot.preferences);
  const bot = { ...props.bot, shared: false, ownerId: "one" };
  const withBrief = (enabled: boolean) => {
    props = {
      ...props,
      bot,
      boot: {
        ...props.boot,
        bots: [bot],
        capabilities: { routines: { supported: true } } as Bootstrap["capabilities"],
        preferences: {
          ...props.boot.preferences,
          mainBotId: "ranch",
          morningBrief: {
            enabled,
            timeOfDay: "07:00",
            timezone: "America/Chicago",
            allowUnattendedActions: false,
          },
        },
      },
      applyPreferences: vi.fn(),
      onCheckIns: vi.fn(),
      onMorningBrief,
    };
  };
  const briefSwitch = () =>
    Array.from(container.querySelectorAll("label"))
      .find((label) => label.textContent?.includes("Morning brief"))!
      .querySelector<HTMLInputElement>('[role="switch"]')!;

  withBrief(false);
  await render();
  expect(briefSwitch().checked).toBe(false);
  await act(async () => briefSwitch().click());
  expect(onMorningBrief).toHaveBeenLastCalledWith({ enabled: true });

  withBrief(true);
  await render();
  expect(briefSwitch().checked).toBe(true);
  await act(async () => briefSwitch().click());
  expect(onMorningBrief).toHaveBeenLastCalledWith({ enabled: false });
});
