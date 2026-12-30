// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "../../src/app/Sidebar";
import { CommandPalette, PaletteOption } from "../../src/app/CommandPalette";
import { defaultPreferences, type Bootstrap, type Bot } from "../../src/shared/types";
import { mountRoot, typeInto, type Mount } from "../ui-harness";

// Home draws a new avatar for each rendered row. Sizes distinguish ordinary and pinned rows.
const drawn = vi.hoisted(() => new Map<string, number>());
vi.mock("../../src/components/Avatar", async (original) => ({
  ...(await original<typeof import("../../src/components/Avatar")>()),
  Avatar: (props: { name?: string; size?: number }) => {
    const key = `${props.name}:${props.size}`;
    drawn.set(key, (drawn.get(key) ?? 0) + 1);
    return null;
  },
}));
const snapshot = () => new Map(drawn);
const redrawn = (before: Map<string, number>) =>
  [...drawn]
    .filter(([key, count]) => count !== (before.get(key) ?? 0))
    .map(([key]) => key)
    .sort();

let mount: Mount;
beforeEach(() => {
  // A stopped clock, so no minute tick renders the dates mid-test.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 7, 15, 12) });
  drawn.clear();
  mount = mountRoot();
});

const roster = (): Bot[] => [
  { id: "sage", name: "Sage", shared: true, model: "m", activity: "idle" },
  { id: "ranch", name: "Ranch hand", shared: true, model: "m", activity: "idle" },
  { id: "garden", name: "Garden planner", shared: false, model: "m", activity: "idle" },
  {
    id: "notes",
    name: "Notes",
    shared: false,
    model: "m",
    activity: "idle",
    lastMessage: { text: "Feed the goats", at: "2026-08-15T11:00:00Z" },
  },
  { id: "barn", name: "Barn", shared: true, model: "m", activity: "idle" },
];
// A bootstrap answer: every bot and the preferences arrive as new objects, as JSON does.
const bootWith = (bots: Bot[]): Bootstrap =>
  ({
    user: { id: "one", name: "One" },
    preferences: { ...defaultPreferences, mainBotId: "sage", favorites: ["ranch", "garden"] },
    bots: bots.map((bot) => structuredClone(bot)),
  }) as unknown as Bootstrap;

describe("home rows", () => {
  let props: ComponentProps<typeof Sidebar>;
  beforeEach(() => {
    props = {
      boot: bootWith(roster()),
      botId: "notes",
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
  const render = () => mount.render(createElement(Sidebar, props));

  it("draws every row once, in its place", async () => {
    await render();
    expect([...drawn.keys()].sort()).toEqual([
      "Barn:44",
      "Garden planner:52",
      "Notes:44",
      "Ranch hand:52",
      "Sage:52",
    ]);
  });

  it("re-renders only the old and the new row when another chat opens", async () => {
    await render();
    const before = snapshot();
    props = { ...props, botId: "barn" };
    await render();
    expect(redrawn(before)).toEqual(["Barn:44", "Notes:44"]);
    expect(mount.container.querySelector('[aria-current="page"]')?.textContent).toContain("Barn");
  });

  it("re-renders only the row whose bot changed when a refresh rebuilds them all", async () => {
    await render();
    let before = snapshot();
    // The same roster again, every object new: nothing to draw.
    props = { ...props, boot: bootWith(roster()) };
    await render();
    expect(redrawn(before)).toEqual([]);

    before = snapshot();
    const changed = roster().map((bot) =>
      bot.id === "garden"
        ? { ...bot, activity: "working" as const }
        : bot.id === "notes"
          ? bot
          : bot,
    );
    props = { ...props, boot: bootWith(changed) };
    await render();
    expect(redrawn(before)).toEqual(["Garden planner:52"]);

    before = snapshot();
    const replied = changed.map((bot) =>
      bot.id === "barn"
        ? { ...bot, lastMessage: { text: "Hay is in", at: "2026-08-15T11:30:00Z" } }
        : bot,
    );
    props = { ...props, boot: bootWith(replied) };
    await render();
    expect(redrawn(before)).toEqual(["Barn:44"]);
    expect(mount.container.textContent).toContain("Hay is in");
  });

  it("re-renders only the open chat's row as its live state changes", async () => {
    await render();
    const before = snapshot();
    props = { ...props, state: "thinking" };
    await render();
    expect(redrawn(before)).toEqual(["Notes:44"]);
    expect(mount.container.textContent).toContain("Thinking");
  });

  it("re-renders every row when the connection drops, since each shows it", async () => {
    await render();
    const before = snapshot();
    props = { ...props, connectionLost: true };
    await render();
    expect(redrawn(before)).toHaveLength(5);
  });

  it("opens the chat a row names, after rows were skipped", async () => {
    await render();
    props = { ...props, boot: bootWith(roster()) };
    await render();
    const barn = [...mount.container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.startsWith("Barn"),
    )!;
    await act(async () => barn.click());
    expect(props.onSelectBot).toHaveBeenCalledExactlyOnceWith("barn");
  });
});

describe("palette rows", () => {
  const palette = (onAsk = vi.fn(), onSearch = vi.fn()) =>
    mount.render(
      createElement(CommandPalette, {
        boot: bootWith(roster()),
        botId: "notes",
        readThrough: {},
        connectionLost: false,
        onClose: vi.fn(),
        onSelectBot: vi.fn(),
        onView: vi.fn(),
        onSearch,
        onSettings: vi.fn(),
        onUsage: vi.fn(),
        onNewBot: vi.fn(),
        onTheme: vi.fn(),
        onShortcuts: vi.fn(),
        onAsk,
      }),
    );
  const input = () => document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  const active = () => document.querySelector('[role="option"][aria-selected="true"]')?.textContent;
  it("skips reading unchanged option content and updates a changed selection or label", async () => {
    const readDetail = vi.fn(() => "Pasture");
    const props = {
      command: {
        id: "ranch",
        label: "Ranch",
        group: "Bots",
        run: vi.fn(),
        icon: null,
        get detail() {
          return readDetail();
        },
      },
      id: "ranch",
      label: "Ranch",
      active: false,
      searching: true,
      onHover: vi.fn(),
      onChoose: vi.fn(),
    };
    const render = () => mount.render(createElement(PaletteOption, { ...props }));
    await render();
    expect(mount.container.textContent).toContain("Pasture");
    readDetail.mockClear();
    await render();
    expect(readDetail).not.toHaveBeenCalled();
    props.active = true;
    await render();
    expect(mount.container.querySelector('[aria-selected="true"]')?.textContent).toContain("Ranch");
    props.label = "Barn";
    await render();
    expect(mount.container.textContent).toContain("Barn");
  });

  it("updates the selected row and keeps matching results as the filter narrows", async () => {
    await palette();
    await typeInto(input(), "a");
    const before = active();
    await typeInto(input(), "an");
    expect(active()).toContain("Ranch hand");
    expect(active()).not.toBe(before);
    expect(
      [...document.querySelectorAll('[role="option"]')].filter((option) =>
        /Ranch hand|Garden planner/.test(option.textContent ?? ""),
      ),
    ).toHaveLength(2);
  });

  it("still asks the main assistant and searches with the words typed when chosen", async () => {
    const onAsk = vi.fn();
    const onSearch = vi.fn();
    await palette(onAsk, onSearch);
    await typeInto(input(), "  latch the gate ");
    const option = (text: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((node) =>
        node.textContent?.startsWith(text),
      )!;
    expect(option('Ask Sage: "latch the gate"')).toBeTruthy();
    await act(async () => option('Ask Sage: "latch the gate"').click());
    expect(onAsk).toHaveBeenCalledExactlyOnceWith("sage", "latch the gate");

    await palette(onAsk, onSearch);
    await typeInto(input(), "goats");
    await act(async () => option('Search messages for "goats"').click());
    expect(onSearch).toHaveBeenCalledExactlyOnceWith("goats");
  });
});
