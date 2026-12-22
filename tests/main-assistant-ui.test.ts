// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, write } from "../src/client-api";
import { BotDetails } from "../src/app/BotDetails";
import { Sidebar } from "../src/app/Sidebar";
import { MainAssistantPicker } from "../src/app/MainAssistantPicker";
import { CommandPalette } from "../src/app/CommandPalette";
import { PreferencesDialog } from "../src/app/PreferencesDialog";
import { AgentExchange, ExchangeBots, OPEN_CHAT_EVENT } from "../src/components/AgentExchange";
import { saveCheckIns } from "../src/app/main-assistant";
import { pinnedBots } from "../src/shared/main-assistant";
import {
  defaultPreferences,
  type Bootstrap,
  type Bot,
  type Message,
  type Preferences,
} from "../src/shared/types";
import { mountRoot, typeInto } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);

let root: Root, container: HTMLDivElement, boot: Bootstrap;
const sage: Bot = {
  id: "sage",
  name: "Sage",
  model: "m",
  shared: false,
  ownerId: "mom",
  activity: "idle",
  lastMessage: { text: "Dentist moved to 4 PM" },
};
const notes: Bot = {
  id: "notes",
  name: "Notes",
  model: "m",
  shared: false,
  ownerId: "mom",
  activity: "idle",
};
const ranch: Bot = { id: "ranch", name: "Ranch Hand", model: "m", shared: true, activity: "idle" };
const legacy: Bot = { id: "legacy", name: "Legacy", model: "m", shared: false, activity: "idle" };
beforeEach(() => {
  vi.clearAllMocks();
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
  boot = {
    user: { id: "mom", name: "Mom", email: "m@example.test" },
    preferences: { ...defaultPreferences, favorites: ["ranch", "sage"] },
    bots: [ranch, sage, notes, legacy],
    capabilities: { routines: { supported: true } },
  } as unknown as Bootstrap;
  vi.mocked(write).mockImplementation(async (path: string, body: unknown) => {
    if (path === "/preferences/main")
      return {
        ...boot.preferences,
        mainBotId: (body as { botId: string | null }).botId ?? undefined,
      };
    if (path === "/preferences/check-ins") return { ...boot.preferences, checkIns: body };
    if (path === "/preferences/morning-brief") return { ...boot.preferences, morningBrief: body };
    throw new Error(`Unexpected write ${path}`);
  });
});
const buttons = () => [...container.querySelectorAll("button")];
const button = (text: string) => buttons().find((item) => item.textContent === text)!;
const sidebar = async (preferences: Partial<Preferences>, more: object = {}) => {
  const props = {
    boot: { ...boot, preferences: { ...boot.preferences, ...preferences } },
    botId: "",
    readThrough: {},
    view: "today" as const,
    state: "idle" as const,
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
    onChooseMain: vi.fn(),
    onDismissMainSuggestion: vi.fn(),
    ...more,
  };
  await act(async () => root.render(createElement(Sidebar, props)));
  return props;
};

it("renders the main assistant first in the pinned grid with only the MAIN badge difference and nowhere else", async () => {
  const props = await sidebar({ mainBotId: "sage" });
  expect(container.querySelector(".home-main")).toBeNull();
  expect(container.querySelector(".main-bot")).toBeNull();
  const pinnedButtons = [
    ...container.querySelectorAll<HTMLButtonElement>(".home-pinned .pinned-bot"),
  ];
  expect(pinnedButtons).toHaveLength(2);
  expect(pinnedButtons[0]!.querySelector(".pinned-name")?.textContent).toBe("Sage");
  const chip = pinnedButtons[0]!.querySelector(".main-chip")!;
  expect(chip.textContent).toBe("MAIN");
  expect(chip.getAttribute("aria-hidden")).toBe("true");
  expect(chip.className).toContain("bg-accent-soft");
  expect(pinnedButtons[0]!.textContent).toContain(", main assistant");
  expect(pinnedButtons[1]!.querySelector(".pinned-name")?.textContent).toBe("Ranch Hand");
  expect(pinnedButtons[1]!.querySelector(".main-chip")).toBeNull();
  // Not repeated in the unpinned list.
  expect(
    [...container.querySelectorAll(".bot-row")].map((row) => row.textContent),
  ).not.toContainEqual(expect.stringContaining("Sage"));
  await act(async () => pinnedButtons[0]!.click());
  expect(props.onSelectBot).toHaveBeenCalledWith("sage");
  expect(container.querySelector(".home-main-suggestion")).toBeNull();
  // Selected main tile switches the MAIN badge fill to high-contrast bg-brand text-surface.
  await sidebar({ mainBotId: "sage" }, { botId: "sage", view: "conversation" });
  const selectedChip = container.querySelector(".home-pinned .pinned-bot.selected .main-chip")!;
  expect(selectedChip.className).toContain("bg-brand");
  expect(selectedChip.className).toContain("text-surface");
});

it("renders the main assistant alone in the pinned grid and restores prior favorite or section on clear", async () => {
  // Main alone with 0 favorites still renders in .home-pinned.
  await sidebar({
    mainBotId: "sage",
    favorites: [],
    sections: [{ id: "home", name: "Daily", botIds: ["sage", "notes"] }],
  });
  expect(
    [...container.querySelectorAll(".home-pinned .pinned-name")].map((node) => node.textContent),
  ).toEqual(["Sage"]);
  expect(
    [...container.querySelectorAll('[aria-label="Daily"] .bot-row strong')].map(
      (node) => node.textContent,
    ),
  ).toEqual(["Notes"]);

  // Clearing main restores Sage to its saved section automatically.
  await sidebar({
    mainBotId: undefined,
    favorites: [],
    sections: [{ id: "home", name: "Daily", botIds: ["sage", "notes"] }],
  });
  expect(container.querySelector(".home-pinned")).toBeNull();
  expect(
    [...container.querySelectorAll('[aria-label="Daily"] .bot-row strong')].map(
      (node) => node.textContent,
    ),
  ).toEqual(["Sage", "Notes"]);

  // When Sage was also in favorites, clearing main restores its prior favorite order.
  expect(
    pinnedBots({ mainBotId: "sage", favorites: ["ranch", "sage", "notes"] }, boot.bots).map(
      (b) => b.id,
    ),
  ).toEqual(["sage", "ranch", "notes"]);
  expect(
    pinnedBots({ mainBotId: undefined, favorites: ["ranch", "sage", "notes"] }, boot.bots).map(
      (b) => b.id,
    ),
  ).toEqual(["ranch", "sage", "notes"]);
});

it("places the household pages above the pinned grid, then main actions and a flush Channels section", async () => {
  const trip: Bot = {
    id: "trip",
    name: "#Trip",
    model: "m",
    shared: false,
    ownerId: "mom",
    activity: "idle",
  };
  await sidebar(
    { mainBotId: "sage", favorites: ["trip", "ranch"] },
    {
      boot: {
        ...boot,
        preferences: { ...boot.preferences, mainBotId: "sage", favorites: ["trip", "ranch"] },
        bots: [...boot.bots, trip],
        channels: [
          {
            botId: "trip",
            parentBotId: "sage",
            ownerId: "mom",
            topic: "Trip",
            name: "#Trip",
            description: "",
            createdAt: "2026-12-01T12:00:00Z",
          },
        ],
      },
      onBrainDump: vi.fn(),
      onNewChannel: vi.fn(),
    },
  );
  const pinned = container.querySelector(".home-pinned")!;
  const actions = container.querySelector(".home-main-actions")!;
  const channelsSection = container.querySelector('[aria-label="Sage channels"]')!;
  const channelsList = container.querySelector(".home-channels")!;
  const links = container.querySelector(".home-links")!;
  expect(pinned.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(
    actions.compareDocumentPosition(channelsSection) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  // The household pages keep one place at the top, however many pins and channels there are.
  expect(links.compareDocumentPosition(pinned) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(channelsSection.querySelector("h2")?.textContent).toBe("Channels");
  expect(channelsList.className).not.toContain("border-l");
  expect(channelsList.className).not.toContain("ml-3");
  // Nested channel does not appear in the pinned grid even if present in favorites.
  expect(
    [...container.querySelectorAll(".home-pinned .pinned-name")].map((node) => node.textContent),
  ).toEqual(["Sage", "Ranch Hand"]);
});

it("notes the main assistant as pinned in Home sections settings", async () => {
  vi.mocked(api).mockResolvedValue({ devices: [] } as never);
  const withSection: Bootstrap = {
    ...boot,
    preferences: {
      ...boot.preferences,
      mainBotId: "sage",
      favorites: [],
      sections: [{ id: "daily", name: "Daily", botIds: ["sage", "notes"] }],
    },
  };
  await act(async () =>
    root.render(
      createElement(PreferencesDialog, {
        boot: withSection,
        editPreferences: vi.fn(),
        notifications: {
          supported: false,
          permission: "default",
          subscribed: false,
          busy: false,
          error: "",
          enable: vi.fn(),
          disable: vi.fn(),
          test: vi.fn(),
        } as never,
        installEvent: null,
        notice: "",
        onClose: vi.fn(),
        onSignOut: vi.fn(),
        onComputer: vi.fn(),
        onShortcuts: vi.fn(),
      }),
    ),
  );
  expect(container.querySelector('[data-opens="section:daily"]')?.textContent).toContain(
    "1 pinned",
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-opens="section:daily"]')!.click(),
  );
  const sageRow = [...container.querySelectorAll(".bot-choice")].find((node) =>
    node.textContent?.includes("Sage"),
  )!;
  expect(sageRow.textContent).toContain("Main assistant · Pinned on home");
});

it("suggests choosing a main assistant until it is dismissed", async () => {
  const props = await sidebar({});
  expect(container.querySelector(".home-main-suggestion")!.textContent).toContain(
    "Choose a main assistant: it checks in on what's coming up and hands work to your other assistants.",
  );
  await act(async () => button("Choose").click());
  expect(props.onChooseMain).toHaveBeenCalled();
  await act(async () => button("Not now").click());
  expect(props.onDismissMainSuggestion).toHaveBeenCalled();
  await sidebar({ mainSuggestionDismissed: true });
  expect(container.querySelector(".home-main-suggestion")).toBeNull();
  // A main assistant this person can no longer see is not shown, and the suggestion returns.
  await sidebar({ mainBotId: "gone" });
  expect(container.querySelector(".main-chip")).toBeNull();
  expect(container.querySelector(".home-main-suggestion")).not.toBeNull();
});

it("picks only the member's own personal assistants and explains the others", async () => {
  const onMakePersonal = vi.fn(),
    onClose = vi.fn();
  await act(async () =>
    root.render(
      createElement(MainAssistantPicker, {
        onCreate: vi.fn(),
        boot,
        applyPreferences: vi.fn(),
        onMakePersonal,
        onClose,
      }),
    ),
  );
  const own = container.querySelector('[aria-label="Your personal assistants"]')!;
  expect([...own.querySelectorAll("strong")].map((node) => node.textContent)).toEqual([
    "Sage",
    "Notes",
  ]);
  const others = container.querySelector('[aria-label="Other assistants"]')!.textContent!;
  expect(others).toContain(
    "Shared with the household. Check-ins stay private only on your own personal assistant.",
  );
  expect(others).toContain("Visible to the whole household because it has no recorded owner.");
  await act(async () => own.querySelector("button")!.click());
  expect(write).toHaveBeenCalledWith("/preferences/main", { botId: "sage" }, "PUT");
  expect(onClose).toHaveBeenCalled();
  await act(async () =>
    buttons()
      .filter((item) => item.textContent === "Make it personal")[0]
      .click(),
  );
  expect(onMakePersonal).toHaveBeenCalledWith(ranch);
});

it("says why choosing failed and stays open", async () => {
  vi.mocked(write).mockRejectedValueOnce(
    new ApiError(
      "Sage can't be your main assistant. Shared with the household.",
      409,
      "main_not_personal",
    ),
  );
  const onClose = vi.fn();
  await act(async () =>
    root.render(
      createElement(MainAssistantPicker, {
        onCreate: vi.fn(),
        boot,
        applyPreferences: vi.fn(),
        onMakePersonal: vi.fn(),
        onClose,
      }),
    ),
  );
  await act(async () => button("Make main").click());
  expect(container.textContent).toContain("Sage can't be your main assistant.");
  expect(onClose).not.toHaveBeenCalled();
});

describe("in the main assistant's details", () => {
  let apply = vi.fn();
  beforeEach(() => {
    apply = vi.fn();
  });
  const details = async (preferences: Partial<Preferences>, bot = sage) => {
    const current = { ...boot, preferences: { ...boot.preferences, ...preferences } };
    await act(async () =>
      root.render(
        createElement(BotDetails, {
          boot: current,
          bot,
          avatarState: "idle",
          conversation: null,
          connectionLost: false,
          editPreferences: vi.fn(),
          onSettings: vi.fn(),
          onFind: vi.fn(),
          onClose: vi.fn(),
          applyPreferences: apply,
          onCheckIns: (change) => saveCheckIns(current.preferences.checkIns, change, apply),
        }),
      ),
    );
  };
  it("shows the server's refusal and changes nothing on screen", async () => {
    await details({
      mainBotId: "sage",
      checkIns: { enabled: true, everyHours: 2, timezone: "America/Chicago" },
    });
    vi.mocked(write).mockRejectedValueOnce(
      new ApiError("The operation could not be completed", 502),
    );
    await act(async () =>
      container.querySelector<HTMLInputElement>('.main-check-ins [role="switch"]')!.click(),
    );
    expect(container.textContent).toContain("The operation could not be completed");
    expect(apply).not.toHaveBeenCalled();
    vi.mocked(write).mockRejectedValueOnce(
      new ApiError("Sage can't be your main assistant.", 409, "main_not_personal"),
    );
    await details({});
    await act(async () => button("Make main").click());
    expect(container.textContent).toContain("Sage can't be your main assistant.");
    expect(apply).not.toHaveBeenCalled();
  });
  it("makes or clears the main assistant in one action, and only offers it on the member's own", async () => {
    await details({});
    expect(container.textContent).not.toContain("Check in with me");
    await act(async () => button("Make main").click());
    expect(write).toHaveBeenLastCalledWith("/preferences/main", { botId: "sage" }, "PUT");
    await details({ mainBotId: "sage" });
    expect(button("Main").getAttribute("aria-pressed")).toBe("true");
    await act(async () => button("Main").click());
    expect(write).toHaveBeenLastCalledWith("/preferences/main", { botId: null }, "PUT");
    await details({}, ranch);
    expect(buttons().some((item) => item.textContent === "Make main")).toBe(false);
  });
  it("asks before clearing turns anything off", async () => {
    await details({
      mainBotId: "sage",
      checkIns: { enabled: true, everyHours: 2, timezone: "America/Chicago" },
    });
    await act(async () => button("Main").click());
    expect(write).not.toHaveBeenCalled();
    const asked = () => container.querySelector(".main-change")!;
    expect(asked().textContent).toContain("Stop using Sage as your main assistant?");
    expect(asked().textContent).toContain("Check-ins from Sage");
    expect(asked().textContent).not.toContain("morning brief");
    expect(asked().querySelector('input[type="checkbox"]')).toBeNull();
    await act(async () => button("Cancel").click());
    expect(write).not.toHaveBeenCalled();
    expect(container.querySelector(".main-change")).toBeNull();
    await act(async () => button("Main").click());
    await act(async () => button("Stop using").click());
    expect(vi.mocked(write).mock.calls).toEqual([["/preferences/main", { botId: null }, "PUT"]]);
  });
  it("doesn't offer a topic channel, and lets a channel that is already main stop", async () => {
    const trip: Bot = { ...notes, id: "trip", name: "#Trip", topicChannel: true };
    await details({}, trip);
    expect(buttons().some((item) => item.textContent === "Make main")).toBe(false);
    await details({ mainBotId: "trip" }, trip);
    await act(async () => button("Main").click());
    expect(write).toHaveBeenLastCalledWith("/preferences/main", { botId: null }, "PUT");
  });
  it("turns check-ins on, off by default, with the device's timezone, and changes how often", async () => {
    await details({ mainBotId: "sage" });
    const toggle = () =>
      container.querySelector<HTMLInputElement>('.main-check-ins [role="switch"]')!;
    expect(toggle().checked).toBe(false);
    expect(container.querySelector(".main-check-ins select")).toBeNull();
    await act(async () => toggle().click());
    expect(write).toHaveBeenLastCalledWith(
      "/preferences/check-ins",
      { enabled: true, everyHours: 2, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
      "PUT",
    );
    await details({
      mainBotId: "sage",
      checkIns: { enabled: true, everyHours: 2, timezone: "America/Chicago" },
    });
    const often = container.querySelector<HTMLSelectElement>(".main-check-ins select")!;
    expect([...often.options].map((option) => option.textContent)).toEqual([
      "Every hour",
      "Every 2 hours",
      "Every 3 hours",
      "Every 4 hours",
    ]);
    await act(async () => {
      often.value = "4";
      often.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(vi.mocked(write).mock.calls.at(-1)![1]).toMatchObject({ enabled: true, everyHours: 4 });
  });
  it("shows server refusal under the switch", async () => {
    vi.mocked(write).mockRejectedValueOnce(
      new ApiError("Couldn't set up check-ins. Try again.", 502),
    );
    await details({ mainBotId: "sage" });
    await act(async () =>
      container.querySelector<HTMLInputElement>('.main-check-ins [role="switch"]')!.click(),
    );
    expect(
      container.querySelector(".form-message, [role='alert'], .settings-footnote")!.textContent,
    ).toContain("Couldn't set up check-ins.");
  });
});

it("asks the main assistant from the palette with the typed words", async () => {
  const onAsk = vi.fn();
  const props = {
    boot: { ...boot, preferences: { ...boot.preferences, mainBotId: "sage" } },
    botId: "",
    readThrough: {},
    connectionLost: false,
    onClose: vi.fn(),
    onSelectBot: vi.fn(),
    onView: vi.fn(),
    onSearch: vi.fn(),
    onSettings: vi.fn(),
    onUsage: vi.fn(),
    onNewBot: vi.fn(),
    onTheme: vi.fn(),
    onShortcuts: vi.fn(),
    onAsk,
  };
  await act(async () => root.render(createElement(CommandPalette, props)));
  // The main assistant leads the assistants, ahead of pinned ones, and gets shortcut slot 1.
  const firstOption = container.querySelector('[role="option"]')!;
  expect(firstOption.textContent).toContain("Sage");
  expect(firstOption.querySelector("kbd")?.textContent).toMatch(/1$/);
  // Even when main is not in favorites, it still takes shortcut slot 1 ahead of favorites.
  await act(async () =>
    root.render(
      createElement(CommandPalette, {
        ...props,
        boot: {
          ...boot,
          preferences: { ...boot.preferences, mainBotId: "sage", favorites: ["ranch"] },
        },
      }),
    ),
  );
  const options = [...container.querySelectorAll('[role="option"]')];
  expect(options[0]!.textContent).toContain("Sage");
  expect(options[0]!.querySelector("kbd")?.textContent).toMatch(/1$/);
  expect(options[1]!.textContent).toContain("Ranch Hand");
  expect(options[1]!.querySelector("kbd")?.textContent).toMatch(/2$/);
  await typeInto(container.querySelector<HTMLInputElement>('[role="combobox"]')!, "move dentist");
  const ask = [...container.querySelectorAll('[role="option"]')].find((option) =>
    option.textContent!.startsWith("Ask Sage"),
  )!;
  expect(ask.textContent).toContain('Ask Sage: "move dentist"');
  await act(async () => (ask as HTMLElement).click());
  expect(onAsk).toHaveBeenCalledWith("sage", "move dentist");
  // Without a main assistant there is nothing to ask.
  await act(async () => root.render(createElement(CommandPalette, { ...props, boot })));
  await typeInto(container.querySelector<HTMLInputElement>('[role="combobox"]')!, "move dentist");
  expect(container.textContent).not.toContain("Ask ");
});

describe("a handoff in the transcript", () => {
  const handoff = (target: string): Message => ({
    id: "h",
    role: "assistant",
    text: "",
    toolName: "message_agent",
    origin: { kind: "agent", visibility: "conversation" },
    toolCall: {
      id: "c",
      name: "message_agent",
      arguments: JSON.stringify({ target, message: "Fix the gate" }),
      status: "completed",
      result: "queued",
    },
  });
  const render = (message: Message, bots = boot.bots) =>
    act(async () =>
      root.render(
        createElement(
          ExchangeBots.Provider,
          { value: { bots, currentBotId: "sage" } },
          createElement(AgentExchange, { message, recipient: "Sage" }),
        ),
      ),
    );
  it("opens the other assistant's chat", async () => {
    const opened = vi.fn();
    window.addEventListener(OPEN_CHAT_EVENT, (event) => opened((event as CustomEvent).detail));
    await render(handoff("ranch"));
    await act(async () => button("Open Ranch Hand's chat").click());
    expect(opened).toHaveBeenCalledWith({ botId: "ranch", snippet: "Fix the gate" });
  });
  it("offers nothing for an assistant this person can't open, a fan-out or the open chat", async () => {
    for (const target of ["dad-diary", "ranch, notes", "sage", ""]) {
      await render(handoff(target));
      expect(buttons().some((item) => item.textContent?.startsWith("Open "))).toBe(false);
    }
  });
});

describe("switching main assistant", () => {
  const trip: Bot = { ...notes, id: "trip", name: "#Trip", topicChannel: true };
  const checkIns = { enabled: true, everyHours: 3, timezone: "America/Chicago" };
  const morningBrief = { enabled: true, timeOfDay: "07:30", timezone: "America/Denver" };
  const picker = async (preferences: Partial<Preferences> = {}) => {
    boot = {
      ...boot,
      bots: [ranch, notes, trip, sage],
      channels: [
        {
          botId: "trip",
          parentBotId: "sage",
          ownerId: "mom",
          topic: "Trip",
          name: "#Trip",
          description: "",
          createdAt: "2026-12-01T12:00:00Z",
        },
      ],
      preferences: {
        ...boot.preferences,
        mainBotId: "sage",
        checkIns,
        morningBrief,
        ...preferences,
      },
    };
    const props = { applyPreferences: vi.fn(), onClose: vi.fn() };
    await act(async () =>
      root.render(
        createElement(MainAssistantPicker, {
          onCreate: vi.fn(),
          boot,
          onMakePersonal: vi.fn(),
          ...props,
        }),
      ),
    );
    return props;
  };
  const confirmation = () => container.querySelector(".main-change");
  const writes = () => vi.mocked(write).mock.calls.map(([path, body]) => [path, body]);
  const boxes = () => [...confirmation()!.querySelectorAll<HTMLInputElement>("input")];

  it("marks the current one and leaves topic channels out", async () => {
    await picker();
    const rows = [...container.querySelectorAll('[aria-label="Your personal assistants"] > li')];
    expect(rows.map((row) => row.querySelector("strong")!.textContent)).toEqual(["Sage", "Notes"]);
    expect(rows[0].textContent).toContain("Current");
    expect(rows[0].querySelector("button")).toBeNull();
    expect(rows[1].querySelector("button")!.textContent).toBe("Make main");
    expect(container.textContent).not.toContain("#Trip");
  });

  it("says what turns off, and keeps check-ins and the brief on by default", async () => {
    const props = await picker();
    await act(async () => button("Make main").click());
    expect(write).not.toHaveBeenCalled();
    const text = confirmation()!.textContent!;
    expect(text).toContain("Make Notes your main assistant?");
    expect(text).toContain("Check-ins from Sage");
    expect(text).toContain("Sage's morning brief at 7:30 AM");
    expect(text).toContain("Sage's channels move from Channels to your list of assistants: #Trip.");
    expect(boxes().map((box) => [box.parentElement!.textContent, box.checked])).toEqual([
      ["Keep check-ins on with Notes", true],
      ["Keep the morning brief on with Notes", true],
    ]);
    await act(async () => button("Switch").click());
    expect(writes()).toEqual([
      ["/preferences/main", { botId: "notes" }],
      ["/preferences/check-ins", checkIns],
      ["/preferences/morning-brief", morningBrief],
    ]);
    expect(props.applyPreferences).toHaveBeenCalledTimes(3);
    expect(props.onClose).toHaveBeenCalled();
  });

  it("leaves off what was unticked", async () => {
    await picker();
    await act(async () => button("Make main").click());
    await act(async () => boxes()[0].click());
    await act(async () => button("Switch").click());
    expect(writes()).toEqual([
      ["/preferences/main", { botId: "notes" }],
      ["/preferences/morning-brief", morningBrief],
    ]);
  });

  it("changes nothing on Cancel or Escape and stays on the picker", async () => {
    const props = await picker();
    await act(async () => button("Make main").click());
    await act(async () => button("Cancel").click());
    expect(confirmation()).toBeNull();
    await act(async () => button("Make main").click());
    await act(async () => {
      confirmation()!.dispatchEvent(new Event("cancel", { cancelable: true }));
    });
    expect(confirmation()).toBeNull();
    expect(write).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(button("Make main").disabled).toBe(false);
  });

  it("asks nothing when there is nothing to turn off", async () => {
    await picker({ checkIns: undefined, morningBrief: { ...morningBrief, enabled: false } });
    boot.channels = [];
    await picker({ checkIns: undefined, morningBrief: undefined, mainBotId: undefined });
    await act(async () => container.querySelector<HTMLButtonElement>("li button")!.click());
    expect(confirmation()).toBeNull();
    expect(writes()).toHaveLength(1);
  });

  it("says so when the switch saved but a routine didn't come back on", async () => {
    const props = await picker();
    const answer = vi.mocked(write).getMockImplementation()!;
    vi.mocked(write).mockImplementation(async (path: string, body?: unknown) => {
      if (path === "/preferences/check-ins") throw new ApiError("Couldn't set up check-ins.", 502);
      return answer(path, body);
    });
    await act(async () => button("Make main").click());
    await act(async () => button("Switch").click());
    expect(container.textContent).toContain(
      "Notes is now your main assistant, but check-ins didn't turn back on. Turn that on from Notes's details.",
    );
    expect(writes().map(([path]) => path)).toContain("/preferences/morning-brief");
    expect(props.onClose).not.toHaveBeenCalled();
  });
});
