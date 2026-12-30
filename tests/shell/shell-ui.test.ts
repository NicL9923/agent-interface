// @vitest-environment jsdom
import { act, createElement, Profiler } from "react";
import { allCapabilities } from "../helpers/bootstrap-fixture";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { preferenceServer } from "../helpers/preference-server";
import { App } from "../../src/App";
import { ShortcutsDialog } from "../../src/app/ShortcutsDialog";
import { api, ApiError, uploadFile, write } from "../../src/client-api";
import { applyMergePatch } from "../../src/shared/merge-patch";
import { defaultPreferences } from "../../src/shared/types";
import { submissionKey } from "../../src/app/storage";
import { settleAccount } from "../../src/app/account-epoch";
import { OUTAGE_GRACE_MS } from "../../src/app/outage";
import { CHECKING_CONNECTION } from "../../src/app/use-conversation";
import type {
  Bootstrap,
  Conversation,
  Preferences,
  PreferencesPatch,
} from "../../src/shared/types";
import { FakeEventSource } from "../fake-event-source";
import {
  advance,
  click,
  mountRoot,
  renderedProps,
  reducedMotionOnly,
  stubMatchMedia,
  typeInto,
  type Mount,
} from "../ui-harness";
import { loadBotMenu } from "../../src/app/BotMenu";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn().mockResolvedValue({}),
      uploadFile: vi.fn(),
      clearResponseCache: vi.fn(),
    }))(original),
    { heartbeats: false },
  ),
);
// Lets a test act inside a commit of the app, as a Profiler's onRender runs after that commit's DOM is in place.
const seen = vi.hoisted(() => ({ onCommit: undefined as undefined | (() => void) }));

const capabilities = allCapabilities();
let boot: Bootstrap;
let conversation: Conversation;
let mount: Mount;

// The menu code arrives with the page here. bot-menu-ui covers gestures that beat it.
beforeAll(async () => {
  await loadBotMenu();
});

beforeEach(() => {
  seen.onCommit = undefined;
  vi.useFakeTimers();
  vi.clearAllMocks();
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  stubMatchMedia(reducedMotionOnly);
  history.replaceState(null, "", "/");
  boot = {
    user: { id: "one", name: "One", email: "one@example.test" },
    household: [],
    preferences: { ...defaultPreferences, startPage: "assistant", favorites: ["kitchen"] },
    bots: [
      { id: "shared", name: "Shared", shared: true, model: "test", activity: "idle" },
      {
        id: "kitchen",
        name: "Kitchen companion",
        shared: true,
        model: "test",
        activity: "idle",
        unread: true,
        lastMessage: { text: "Pot roast", at: "2026-10-25T12:00:00Z" },
      },
    ],
    capabilities,
    connection: { connected: true },
    csrfToken: "test",
  };
  conversation = {
    botId: "shared",
    messages: [],
    files: [],
    activity: { state: "idle" },
  };
  vi.mocked(api).mockImplementation(async (path: string) =>
    path === "/bootstrap?roster=lean"
      ? boot
      : path.endsWith("/draft")
        ? { text: "", attachments: [] }
        : /^\/bots\/\w+\/conversation\?/.test(path)
          ? { ...conversation, botId: path.split("/")[2] }
          : path.startsWith("/search")
            ? { hits: [], unavailableBots: [] }
            : null,
  );
  const preferences = preferenceServer(() => boot.preferences);
  vi.mocked(write).mockImplementation(async (path: string, value?: unknown) =>
    path === "/preferences" ? preferences(value) : {},
  );
  mount = mountRoot();
});

const render = async () => {
  await mount.render(
    createElement(Profiler, { id: "app", onRender: () => seen.onCommit?.() }, createElement(App)),
  );
  await advance(0);
};
const loaded = () =>
  act(async () => {
    await vi.dynamicImportSettled();
  });
const key = (init: KeyboardEventInit, target: EventTarget = document.body) =>
  act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
    );
  });
const palette = () => document.body.querySelector<HTMLDialogElement>("dialog.command-palette");
const paletteInput = () => palette()!.querySelector<HTMLInputElement>("input")!;
const options = () =>
  [...palette()!.querySelectorAll('[role="option"]')].map(
    (option) => option.querySelector(".palette-label")!.textContent,
  );
const activeOption = () =>
  palette()!.querySelector('[role="option"][aria-selected="true"] .palette-label')?.textContent;

describe("command palette", () => {
  it("opens on Ctrl+K even from the composer, filters, and opens an assistant with Enter", async () => {
    await render();
    const composer = mount.container.querySelector<HTMLTextAreaElement>("#message")!;
    composer.focus();
    await key({ key: "k", ctrlKey: true }, composer);
    await loaded();
    expect(palette()?.open).toBe(true);
    expect(document.activeElement).toBe(paletteInput());
    // Pinned assistants lead, with their shortcut and unread state.
    expect(options().slice(0, 2)).toEqual(["Kitchen companion", "Shared"]);
    expect(palette()!.querySelector('[role="option"] kbd')?.textContent).toBe("Ctrl+1");
    expect(palette()!.querySelector('[role="option"] small')?.textContent).toBe("Unread");
    await typeInto(paletteInput(), "kitch");
    expect(activeOption()).toBe("Kitchen companion");
    expect(paletteInput().getAttribute("aria-activedescendant")).toBe(
      palette()!.querySelector('[aria-selected="true"]')!.id,
    );
    await key({ key: "ArrowDown" }, paletteInput());
    expect(activeOption()).toBe('Search messages for "kitch"');
    await key({ key: "ArrowUp" }, paletteInput());
    // Safari's Enter that confirms an IME word reports isComposing false and keyCode 229. It only confirms the word.
    // oxlint-disable-next-line typescript/no-deprecated -- Safari IME keydown reports keyCode 229 (WebKit bug 165004)
    await key({ key: "Enter", keyCode: 229 }, paletteInput());
    expect(palette()?.open).toBe(true);
    await key({ key: "Enter" }, paletteInput());
    expect(palette()).toBeNull();
    expect(new URL(location.href).searchParams.get("bot")).toBe("kitchen");
    expect(mount.container.querySelector("#message")?.getAttribute("placeholder")).toBe("Message…");
  });

  it("names each group once and leaves no group behind once filtering starts", async () => {
    await render();
    await key({ key: "k", ctrlKey: true });
    const groups = [...palette()!.querySelectorAll('[role="group"]')].map((group) =>
      group.getAttribute("aria-label"),
    );
    expect(new Set(groups).size).toBe(groups.length);
    await typeInto(paletteInput(), "find");
    expect(palette()!.querySelectorAll('[role="group"]')).toHaveLength(0);
    expect(new Set(options()).size).toBe(options().length);
    expect(activeOption()).toBe(options()[0]);
  });

  it("closes with Escape or Ctrl+K and returns focus", async () => {
    await render();
    const composer = mount.container.querySelector<HTMLTextAreaElement>("#message")!;
    composer.focus();
    await key({ key: "k", ctrlKey: true }, composer);
    await act(async () => palette()!.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(palette()).toBeNull();
    expect(document.activeElement).toBe(composer);
    await key({ key: "k", ctrlKey: true }, composer);
    await key({ key: "k", ctrlKey: true }, paletteInput());
    expect(palette()).toBeNull();
  });

  it("searches messages for the typed words and sets the appearance", async () => {
    await render();
    await key({ key: "k", ctrlKey: true });
    await typeInto(paletteInput(), "dark");
    expect(activeOption()).toBe("Appearance: Dark");
    await key({ key: "Enter" }, paletteInput());
    expect(write).toHaveBeenCalledWith(
      "/preferences",
      expect.objectContaining({ theme: "dark" }),
      "PATCH",
    );
    await key({ key: "k", ctrlKey: true });
    await typeInto(paletteInput(), "north gate");
    await act(async () =>
      [...palette()!.querySelectorAll<HTMLElement>('[role="option"]')].at(-1)!.click(),
    );
    await loaded();
    await advance(0);
    expect(new URL(location.href).searchParams.get("view")).toBe("find");
    expect(
      mount.container.querySelector<HTMLInputElement>('[aria-label="Search conversations"]')?.value,
    ).toBe("north gate");
    expect(api).toHaveBeenCalledWith("/search?q=north+gate", { signal: expect.any(AbortSignal) });
  });
});

describe("keyboard shortcuts", () => {
  it("opens pinned assistants by number and leaves unpinned numbers alone", async () => {
    await render();
    await key({ key: "1", ctrlKey: true });
    expect(new URL(location.href).searchParams.get("bot")).toBe("kitchen");
    const unclaimed = new KeyboardEvent("keydown", {
      key: "2",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => document.body.dispatchEvent(unclaimed));
    expect(unclaimed.defaultPrevented).toBe(false);
  });

  it("shows the shortcut list with ? but not while typing", async () => {
    await render();
    await key({ key: "?", shiftKey: true }, mount.container.querySelector("#message")!);
    expect(document.body.querySelector(".shortcuts-dialog")).toBeNull();
    await key({ key: "?", shiftKey: true });
    await loaded();
    const dialog = document.body.querySelector(".shortcuts-dialog")!;
    expect(dialog.textContent).toContain("Find in this chat");
    expect(dialog.textContent).toContain("Ctrl+F");
    // While a dialog is open, other shortcuts wait.
    await key({ key: "k", ctrlKey: true });
    expect(palette()).toBeNull();
  });

  it("asks before Ctrl+. stops active work", async () => {
    conversation = { ...conversation, activity: { state: "working", runId: "run" } };
    await render();
    await key({ key: ".", ctrlKey: true });
    const confirm = document.body.querySelector('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain("Stop Shared's work?");
    expect(document.activeElement?.textContent).toBe("Keep working");
    await act(async () =>
      [...confirm.querySelectorAll("button")]
        .find((button) => button.textContent === "Stop work")!
        .click(),
    );
    expect(write).toHaveBeenCalledWith("/bots/shared/stop", { runId: "run" });
  });

  // The question can be open when the connection goes. Stop is refused from the first failed read
  // everywhere else, so the answer to the question is refused too, and says why.
  it("refuses a stop confirmed after a read failed while the question was open", async () => {
    conversation = { ...conversation, activity: { state: "working", runId: "run" } };
    await render();
    await key({ key: ".", ctrlKey: true });
    const serve = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async <T>(path: string, ...rest: unknown[]) => {
      if (/^\/bots\/\w+\/conversation\?/.test(path)) throw new Error("The server is restarting.");
      return (serve as (path: string, ...rest: unknown[]) => Promise<T>)(path, ...rest);
    });
    await act(async () => FakeEventSource.notifyAll());
    await advance(0);
    const stopWork = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((button) => button.textContent === "Stop work")!;
    expect(stopWork.disabled).toBe(true);
    // A disabled button is out of the tab order, so the reason is in the question itself: on screen,
    // and part of what a screen reader reads as the dialog's description.
    const dialog = document.body.querySelector('[role="alertdialog"]')!;
    const description = dialog
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => document.getElementById(id)!.textContent)
      .join(" ");
    expect(description).toContain(CHECKING_CONNECTION);
    await act(async () => stopWork.click());
    expect(write).not.toHaveBeenCalledWith("/bots/shared/stop", expect.anything());
  });

  it("stops the run Ctrl+. asked about, not one that began while the question was open", async () => {
    conversation = { ...conversation, activity: { state: "working", runId: "run" } };
    await render();
    await key({ key: ".", ctrlKey: true });
    conversation = { ...conversation, activity: { state: "working", runId: "next" } };
    await act(async () => FakeEventSource.notifyAll());
    await advance(1500);
    // The screen behind the question has moved on to the new run.
    expect(document.body.querySelector('[aria-label="Stop response"]')).not.toBeNull();
    await act(async () =>
      [...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
        .find((button) => button.textContent === "Stop work")!
        .click(),
    );
    expect(write).toHaveBeenCalledWith("/bots/shared/stop", { runId: "run" });
    expect(write).not.toHaveBeenCalledWith("/bots/shared/stop", { runId: "next" });
  });

  it("asks again when the question named no run and an app run began while it was open", async () => {
    // A Discord turn runs with no app run to name.
    conversation = { ...conversation, activity: { state: "working" } };
    await render();
    await key({ key: ".", ctrlKey: true });
    conversation = { ...conversation, activity: { state: "working", runId: "app-run" } };
    await act(async () => FakeEventSource.notifyAll());
    await advance(1500);
    const stopWork = () =>
      [...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(
        (button) => button.textContent === "Stop work",
      )!;
    await act(async () => stopWork().click());
    // That run was never shown to the person, so nothing was stopped and the question is asked about it.
    expect(write).not.toHaveBeenCalledWith("/bots/shared/stop", expect.anything());
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(document.activeElement?.textContent).toBe("Keep working");
    await act(async () => stopWork().click());
    expect(write).toHaveBeenCalledWith("/bots/shared/stop", { runId: "app-run" });
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("still stops with no run named when none was shown then or at confirm time", async () => {
    conversation = { ...conversation, activity: { state: "working" } };
    await render();
    await key({ key: ".", ctrlKey: true });
    await act(async () =>
      [...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
        .find((button) => button.textContent === "Stop work")!
        .click(),
    );
    expect(write).toHaveBeenCalledWith("/bots/shared/stop", {});
  });

  it("never names another assistant's run, even from the commit that opens an assistant before its own conversation replaces the last one", async () => {
    boot.bots[1]!.activity = "working";
    conversation = { ...conversation, activity: { state: "working", runId: "shared-run" } };
    await render();
    // The commit that first shows Kitchen still holds Shared's conversation, and its Stop handler is live until the next one.
    // Pressing Stop there is simulated from the commit itself, since a test cannot land an event between two commits.
    let pressed = 0;
    seen.onCommit = () => {
      const kitchen = [...mount.container.querySelectorAll("label")].some(
        (label) => label.textContent?.trim() === "Message Kitchen companion",
      );
      if (!kitchen || pressed) return;
      const stop = mount.container.querySelector<HTMLButtonElement>('[aria-label="Stop response"]');
      if (stop) {
        pressed++;
        stop.click();
      }
    };
    await key({ key: "1", ctrlKey: true });
    // Guards the test: it proves nothing if no commit showed Kitchen with Stop to press.
    expect(pressed).toBeGreaterThan(0);
    expect(write).toHaveBeenCalledWith("/bots/kitchen/stop", {});
    expect(write).not.toHaveBeenCalledWith("/bots/kitchen/stop", { runId: "shared-run" });
  });

  it("ignores Ctrl+. when nothing is running", async () => {
    await render();
    await key({ key: ".", ctrlKey: true });
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  });
});

describe("undo toast", () => {
  const pinFromMenu = async (name: string, item: string) => {
    const row = [...mount.container.querySelectorAll<HTMLElement>(".bot-item")].find((button) =>
      button.textContent?.includes(name),
    )!;
    await act(async () =>
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 20,
          clientY: 20,
        }),
      ),
    );
    await act(async () =>
      [...document.body.querySelectorAll<HTMLElement>('.bot-menu [role="menuitem"]')]
        .find((entry) => entry.textContent === item)!
        .click(),
    );
  };
  const toast = () => document.body.querySelector(".toast");

  it("undoes a pin with Ctrl+Z and announces it in a live region", async () => {
    await render();
    await pinFromMenu("Shared", "Pin to top");
    expect(write).toHaveBeenLastCalledWith(
      "/preferences",
      expect.objectContaining({ favorites: ["kitchen", "shared"] }),
      "PATCH",
    );
    expect(toast()?.closest('[role="status"]')).not.toBeNull();
    expect(toast()?.textContent).toContain("Pinned Shared");
    await key({ key: "z", ctrlKey: true });
    expect(write).toHaveBeenLastCalledWith(
      "/preferences",
      expect.objectContaining({ favorites: ["kitchen"] }),
      "PATCH",
    );
    expect(toast()).toBeNull();
    // With no toast, Ctrl+Z keeps its usual meaning.
    const plain = new KeyboardEvent("keydown", {
      key: "z",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => document.body.dispatchEvent(plain));
    expect(plain.defaultPrevented).toBe(false);
  });

  // This tab loaded before another device chose the dark theme; a pin from it must not undo that.
  it("saves a pin and its undo as the pins alone, keeping another device's newer theme", async () => {
    const server = preferenceServer(() => ({ ...boot.preferences, theme: "dark" }));
    let stored = boot.preferences;
    vi.mocked(write).mockImplementation(async (path: string, value?: unknown) =>
      path === "/preferences" ? (stored = server(value)) : {},
    );
    await render();
    await pinFromMenu("Shared", "Pin to top");
    await key({ key: "z", ctrlKey: true });
    const bodies = vi
      .mocked(write)
      .mock.calls.filter(([path]) => path === "/preferences")
      .map(([, body]) => body);
    expect(bodies).toEqual([{ favorites: ["kitchen", "shared"] }, { favorites: ["kitchen"] }]);
    expect(stored).toMatchObject({ theme: "dark", favorites: ["kitchen"] });
  });

  it("restores an unpinned assistant to its place with the Undo button, and leaves after five seconds", async () => {
    boot.preferences.favorites = ["kitchen", "shared"];
    await render();
    await pinFromMenu("Kitchen companion", "Unpin");
    expect(write).toHaveBeenLastCalledWith(
      "/preferences",
      expect.objectContaining({ favorites: ["shared"] }),
      "PATCH",
    );
    await act(async () =>
      [...toast()!.querySelectorAll("button")]
        .find((button) => button.textContent === "Undo")!
        .click(),
    );
    expect(write).toHaveBeenLastCalledWith(
      "/preferences",
      expect.objectContaining({ favorites: ["kitchen", "shared"] }),
      "PATCH",
    );
    await pinFromMenu("Kitchen companion", "Unpin");
    // Hovering holds it; leaving lets it go after the full five seconds.
    await act(async () =>
      toast()!.dispatchEvent(
        new MouseEvent("pointerover", { bubbles: true, relatedTarget: document.body }),
      ),
    );
    await advance(10_000);
    expect(toast()).not.toBeNull();
    await act(async () =>
      toast()!.dispatchEvent(
        new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }),
      ),
    );
    await advance(4_900);
    expect(toast()).not.toBeNull();
    await advance(200);
    expect(toast()).toBeNull();
  });

  it("leaves with the account that made the change, and its Undo never acts for another", async () => {
    boot.bots[0] = { ...boot.bots[0]!, shared: false, ownerId: "one", name: "Private ledger" };
    await render();
    await pinFromMenu("Private ledger", "Pin to top");
    expect(toast()?.textContent).toContain("Pinned Private ledger");
    // A focus right after a bootstrap is skipped, so the other account is seen on a later one.
    await advance(5_000);
    boot = {
      ...boot,
      user: { id: "two", name: "Two", email: "two@example.test" },
      bots: [boot.bots[1]!],
      preferences: { ...defaultPreferences, startPage: "assistant" },
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    await advance(0);
    expect(mount.container.textContent).not.toContain("Private ledger");
    expect(toast()).toBeNull();
    const writes = vi.mocked(write).mock.calls.length;
    await key({ key: "z", ctrlKey: true });
    expect(
      vi
        .mocked(write)
        .mock.calls.slice(writes)
        .filter(([path]) => path === "/preferences"),
    ).toEqual([]);
  });

  it("is dismissed by signing out, and does not come back when the same person signs in again", async () => {
    const original = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path: string) =>
      path === "/auth/config" ? { localDevAuth: true } : original(path),
    );
    await render();
    await pinFromMenu("Shared", "Pin to top");
    expect(toast()).not.toBeNull();
    // The avatar opens the profile menu; Settings is one of its items.
    await act(async () =>
      mount.container.querySelector<HTMLButtonElement>(".home-account")!.click(),
    );
    await act(async () =>
      [...mount.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((item) => item.textContent === "Settings")!
        .click(),
    );
    await loaded();
    await act(async () =>
      [...mount.container.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === "Sign out")!
        .click(),
    );
    expect(write).not.toHaveBeenCalledWith("/auth/logout", {});
    await act(async () =>
      document
        .querySelector<HTMLDialogElement>('[role="alertdialog"]')!
        .querySelector<HTMLButtonElement>(".danger")!
        .click(),
    );
    expect(write).toHaveBeenCalledWith("/auth/logout", {});
    expect(toast()).toBeNull();
    await advance(0);
    await act(async () =>
      [...mount.container.querySelectorAll("button")]
        .find((button) => button.textContent === "Enter local workspace")!
        .click(),
    );
    await advance(0);
    expect(mount.container.querySelector(".sign-in")).toBeNull();
    expect(toast()).toBeNull();
    const writes = vi.mocked(write).mock.calls.length;
    await key({ key: "z", ctrlKey: true });
    expect(
      vi
        .mocked(write)
        .mock.calls.slice(writes)
        .filter(([path]) => path === "/preferences"),
    ).toEqual([]);
  });
});

describe("status dock", () => {
  it("counts waiting decisions and moves focus to the first one", async () => {
    conversation = {
      ...conversation,
      attention: [
        {
          id: "q1",
          kind: "clarify",
          title: "Choose a gate",
          detail: "",
          questions: [{ id: "gate", prompt: "Which gate?", options: ["North", "East"] }],
        },
        {
          id: "q2",
          kind: "clarify",
          title: "Choose feed",
          detail: "",
          questions: [{ id: "feed", prompt: "Which feed?", options: ["Hay", "Oats"] }],
        },
      ],
    };
    await render();
    const dock = mount.container.querySelector(".status-dock")!;
    expect(dock.textContent).toContain("2 things need you");
    await act(async () =>
      [...dock.querySelectorAll("button")]
        .find((button) => button.textContent === "Review")!
        .click(),
    );
    expect(document.activeElement).toBe(
      mount.container.querySelector('.transcript [data-attention-id="q1"]'),
    );
  });

  it("shows the connection notice above the composer once a loss has lasted past its grace period", async () => {
    await render();
    await act(async () => window.dispatchEvent(new Event("offline")));
    expect(mount.container.querySelector(".connection-panel")).toBeNull();
    await advance(OUTAGE_GRACE_MS);
    const dock = mount.container.querySelector(".status-dock")!;
    expect(dock.querySelector(".connection-panel.compact")?.textContent).toContain(
      "You're offline",
    );
    // Moved, not copied: the transcript no longer shows its own.
    expect(mount.container.querySelectorAll(".connection-panel.compact")).toHaveLength(1);
  });
});

describe("app badge", () => {
  it("puts unread chats and waiting decisions in the title", async () => {
    boot.bots[0]!.activity = "waiting";
    await render();
    expect(document.title).toBe("(2) WildBots");
  });
});

describe("composer", () => {
  const field = () => mount.container.querySelector<HTMLTextAreaElement>("#message")!;
  const arrow = (key: string) =>
    act(async () => {
      field().setSelectionRange(
        key === "ArrowDown" ? field().value.length : 0,
        key === "ArrowDown" ? field().value.length : 0,
      );
      field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  const mine = (id: string, text: string) => ({
    id,
    role: "user" as const,
    text,
    sender: { id: "one", name: "One" },
  });

  it("recalls this person's earlier messages from an empty composer and restores it", async () => {
    conversation = {
      ...conversation,
      messages: [
        mine("1", "Plan dinner"),
        { id: "2", role: "assistant", text: "Sure" },
        { id: "3", role: "user", text: "Someone else's", sender: { id: "two", name: "Two" } },
        mine("4", "What about Tuesday?"),
      ],
    };
    await render();
    await arrow("ArrowUp");
    expect(field().value).toBe("What about Tuesday?");
    expect(field().selectionStart).toBe(0);
    await arrow("ArrowUp");
    expect(field().value).toBe("Plan dinner");
    await arrow("ArrowDown");
    expect(field().value).toBe("What about Tuesday?");
    await act(async () =>
      field().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      ),
    );
    expect(field().value).toBe("");
    // A draft of its own keeps the arrows for moving the caret.
    await typeInto(field(), "Half a thought");
    await arrow("ArrowUp");
    expect(field().value).toBe("Half a thought");
  });

  it("lets the Enter that confirms an IME word in Safari confirm it without sending", async () => {
    conversation = { ...conversation, messages: [mine("1", "Plan dinner")] };
    await render();
    const press = (init: KeyboardEventInit) =>
      act(async () => {
        field().dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
        );
      });
    const sends = () =>
      vi.mocked(write).mock.calls.filter(([path]) => path === "/bots/shared/messages");
    const withKeyCode = (init: KeyboardEventInit, keyCode: number): KeyboardEventInit => ({
      ...init,
      // oxlint-disable-next-line typescript/no-deprecated -- Safari IME keydown reports keyCode 229 (WebKit bug 165004)
      keyCode,
    });
    // Safari ends the composition first, so this keydown has isComposing false and only keyCode 229 gives it away.
    await press(withKeyCode({ key: "ArrowUp", isComposing: false }, 229));
    expect(field().value).toBe("");
    await typeInto(field(), "こんにちは");
    await press(withKeyCode({ key: "Enter", isComposing: false }, 229));
    expect(sends()).toEqual([]);
    expect(field().value).toBe("こんにちは");
    await press(withKeyCode({ key: "Enter" }, 13));
    expect(sends().map(([, body]) => (body as { text: string }).text)).toEqual(["こんにちは"]);
  });

  it("keeps focus in the message box when Send is pressed, so a phone's keyboard stays up, and still sends", async () => {
    await render();
    const sendButton = () =>
      mount.container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!;
    await typeInto(field(), "Feed the horses");
    field().focus();
    // jsdom has no focusing steps, so a press does what the HTML spec has a browser do on mousedown,
    // which a tap also fires: focus the pressed button unless the page prevented that default.
    await act(async () => {
      const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      if (sendButton().dispatchEvent(press)) sendButton().focus();
    });
    expect(document.activeElement).toBe(field());
    await act(async () => sendButton().click());
    const sent = vi.mocked(write).mock.calls.filter(([path]) => path === "/bots/shared/messages");
    expect(sent.map(([, body]) => (body as { text: string }).text)).toEqual(["Feed the horses"]);
  });

  describe("Return", () => {
    // A phone or tablet with no keyboard: its only pointer is a finger.
    const touchOnly = () => stubMatchMedia((query) => query === "(any-pointer: coarse)");
    const sends = () =>
      vi
        .mocked(write)
        .mock.calls.filter(([path]) => path === "/bots/shared/messages")
        .map(([, body]) => (body as { text: string }).text);
    const hint = () => field().getAttribute("enterkeyhint");
    /**
     * Presses a key in the message box, then does what a browser does when the page leaves the key
     * alone: Enter inserts a line break at the caret. Returns whether the page left it alone.
     */
    const withKeyCode = (init: KeyboardEventInit, keyCode: number): KeyboardEventInit => ({
      ...init,
      // oxlint-disable-next-line typescript/no-deprecated -- Safari IME keydown reports keyCode 229 (WebKit bug 165004)
      keyCode,
    });
    const press = (init: KeyboardEventInit) =>
      act(async () => {
        const unhandled = field().dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
        );
        // oxlint-disable-next-line typescript/no-deprecated -- matches Safari IME keyCode 229 check in src/app/ime.ts
        if (unhandled && init.key === "Enter" && init.keyCode !== 229) {
          const value = `${field().value}\n`;
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
            field(),
            value,
          );
          field().dispatchEvent(new Event("input", { bubbles: true }));
        }
        return unhandled;
      });

    it("starts a new line on a touch screen, and the Send button sends", async () => {
      touchOnly();
      await render();
      expect(hint()).toBe("enter");
      await typeInto(field(), "Feed the horses");
      expect(await press(withKeyCode({ key: "Enter" }, 13))).toBe(true);
      expect(field().value).toBe("Feed the horses\n");
      expect(sends()).toEqual([]);
      await typeInto(field(), "Feed the horses\nand the dogs");
      await act(async () =>
        mount.container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
      );
      expect(sends()).toEqual(["Feed the horses\nand the dogs"]);
    });

    it("sends on Enter and starts a new line on Shift+Enter with a mouse or trackpad", async () => {
      // A touch-screen laptop: a finger and a trackpad.
      stubMatchMedia(
        (query) => query === "(any-pointer: coarse)" || query === "(any-pointer: fine)",
      );
      await render();
      expect(hint()).toBe("send");
      await typeInto(field(), "Feed the horses");
      expect(await press(withKeyCode({ key: "Enter", shiftKey: true }, 13))).toBe(true);
      expect(field().value).toBe("Feed the horses\n");
      expect(sends()).toEqual([]);
      expect(await press(withKeyCode({ key: "Enter" }, 13))).toBe(false);
      expect(sends()).toEqual(["Feed the horses\n"]);
    });

    it("starts a new line on a touch screen whatever keys came before, and sends nothing", async () => {
      touchOnly();
      await render();
      await typeInto(field(), "Feed the horses");
      // An iPhone's on-screen Shift and Caps Lock fire these too, and third-party keyboards send Tab.
      for (const key of ["Shift", "CapsLock", "Tab"])
        await press({ key, shiftKey: key === "Shift" });
      expect(hint()).toBe("enter");
      expect(await press(withKeyCode({ key: "Enter" }, 13))).toBe(true);
      expect(field().value).toBe("Feed the horses\n");
      expect(sends()).toEqual([]);
    });

    it.each([
      ["a touch screen", "Ctrl", touchOnly],
      ["a touch screen", "Cmd", touchOnly],
      [
        "a mouse or trackpad",
        "Ctrl",
        () => stubMatchMedia((query) => query === "(any-pointer: fine)"),
      ],
      [
        "a mouse or trackpad",
        "Cmd",
        () => stubMatchMedia((query) => query === "(any-pointer: fine)"),
      ],
    ])("sends on %s with %s+Enter", async (_, modifier, device) => {
      device();
      await render();
      await typeInto(field(), "Feed the horses");
      expect(
        await press(
          withKeyCode(
            {
              key: "Enter",
              ctrlKey: modifier === "Ctrl",
              metaKey: modifier === "Cmd",
            },
            13,
          ),
        ),
      ).toBe(false);
      expect(sends()).toEqual(["Feed the horses"]);
    });

    it("follows a trackpad connected and removed while the page is open", async () => {
      const pointers = new Set(["(any-pointer: coarse)"]);
      const changed = new Set<() => void>();
      vi.stubGlobal("matchMedia", (query: string) => ({
        get matches() {
          return pointers.has(query);
        },
        media: query,
        addEventListener: (_: string, listener: () => void) => changed.add(listener),
        removeEventListener: (_: string, listener: () => void) => changed.delete(listener),
      }));
      const connect = (on: boolean) =>
        act(async () => {
          if (on) pointers.add("(any-pointer: fine)");
          else pointers.delete("(any-pointer: fine)");
          for (const listener of [...changed]) listener();
        });
      await render();
      expect(hint()).toBe("enter");
      await connect(true);
      expect(hint()).toBe("send");
      await connect(false);
      expect(hint()).toBe("enter");
      await typeInto(field(), "Feed the horses");
      expect(await press(withKeyCode({ key: "Enter" }, 13))).toBe(true);
      expect(sends()).toEqual([]);
    });

    it("lists what Enter does on this device in the shortcut list, and that Ctrl+Enter or Cmd+Enter always sends", async () => {
      const keys = () =>
        Object.fromEntries(
          [...document.body.querySelectorAll(".shortcuts-dialog .shortcut-row")].map((row) => [
            row.querySelector("kbd")!.textContent,
            row.querySelector("dt")!.textContent,
          ]),
        );
      const note = () =>
        document.body.querySelector(".shortcuts-dialog .shortcut-note")?.textContent ?? "";
      touchOnly();
      await mount.render(createElement(ShortcutsDialog, { onClose: () => {} }));
      expect(keys()).toMatchObject({
        Enter: "Start a new line",
        "Ctrl+Enter or ⌘Enter": "Send your message",
      });
      expect(keys()).not.toHaveProperty("Shift+Enter");
      // The one case the rule gets wrong: a keyboard with no trackpad on a touch screen.
      expect(note()).toContain("keyboard without a trackpad");
      await mount.render(createElement("div"));
      stubMatchMedia((query) => query === "(any-pointer: fine)");
      await mount.render(createElement(ShortcutsDialog, { onClose: () => {} }));
      expect(keys()).toMatchObject({
        Enter: "Send your message",
        "Shift+Enter": "Start a new line",
        "Ctrl+Enter or ⌘Enter": "Send your message",
      });
      expect(note()).toBe("");
    });

    it.each([
      ["Enter", "a hardware keyboard", () => stubMatchMedia(reducedMotionOnly)],
      ["Enter", "a touch screen", touchOnly],
      ["Ctrl+Enter", "a hardware keyboard", () => stubMatchMedia(reducedMotionOnly)],
      ["Ctrl+Enter", "a touch screen", touchOnly],
    ])(
      "leaves the %s that confirms an IME word to the input method with %s",
      async (keys, _, device) => {
        device();
        await render();
        await typeInto(field(), "こんにちは");
        expect(
          await press(
            withKeyCode(
              {
                key: "Enter",
                ctrlKey: keys === "Ctrl+Enter",
                isComposing: false,
              },
              229,
            ),
          ),
        ).toBe(true);
        expect(field().value).toBe("こんにちは");
        expect(sends()).toEqual([]);
      },
    );
  });

  it("never recalls into a draft while its send is in flight", async () => {
    conversation = { ...conversation, messages: [mine("1", "Plan dinner")] };
    vi.mocked(write).mockImplementation(async <T>(path: string, value?: unknown) =>
      path === "/bots/shared/messages"
        ? new Promise<T>(() => {})
        : path === "/preferences"
          ? preferenceServer(() => boot.preferences)(value)
          : {},
    );
    await render();
    await typeInto(field(), "Feed the horses");
    await act(async () =>
      mount.container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
    );
    expect(field().readOnly).toBe(true);
    await arrow("ArrowUp");
    expect(field().value).toBe("");
    const sent = vi
      .mocked(write)
      .mock.calls.find(([path]) => path === "/bots/shared/messages")![1] as { text: string };
    expect(sent.text).toBe("Feed the horses");
    expect(vi.mocked(write).mock.calls.filter(([path]) => path === "/bots/shared/draft")).toEqual(
      [],
    );
  });

  it("re-renders nothing in the transcript while typing", async () => {
    conversation = {
      ...conversation,
      messages: [mine("1", "Plan dinner"), { id: "2", role: "assistant", text: "Sure" }],
    };
    await render();
    const frame = mount.container.querySelector<HTMLElement>(".transcript-frame")!;
    const transcript = [frame, ...frame.querySelectorAll<HTMLElement>("*")];
    const before = new Map(transcript.map((element) => [element, renderedProps(element)]));
    const fieldBefore = renderedProps(field());
    for (const text of ["H", "Ho", "Hor", "Hors", "Horse"]) await typeInto(field(), text);
    expect(field().value).toBe("Horse");
    // The field re-rendered, so a re-render is visible this way.
    expect(renderedProps(field())).not.toBe(fieldBefore);
    const rerendered = transcript.filter(
      (element) => renderedProps(element) !== before.get(element),
    );
    expect(rerendered.map((element) => `${element.localName}.${element.className}`)).toEqual([]);
  });

  it("attaches a very long paste as a text file and inserts a short one", async () => {
    vi.mocked(uploadFile).mockImplementation(() => new Promise(() => {}));
    await render();
    const paste = (text: string) =>
      act(async () => {
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", {
          value: { files: [], types: ["text/plain"], getData: () => text },
        });
        field().dispatchEvent(event);
        return event.defaultPrevented;
      });
    await paste("short");
    expect(uploadFile).not.toHaveBeenCalled();
    await paste("a".repeat(40_000));
    const file = vi.mocked(uploadFile).mock.calls[0]![1];
    expect([file.name, file.type, file.size]).toEqual(["Pasted text.txt", "text/plain", 40_000]);
    expect(mount.container.querySelector("#composer-paste-status")?.textContent).toContain(
      "attached as Pasted text.txt",
    );
    expect(field().getAttribute("aria-describedby")).toBe("composer-paste-status");
  });

  it("discards an unconfirmed send after a warning and keeps its text in the draft", async () => {
    vi.mocked(write).mockImplementation(async (path: string, value?: unknown) =>
      path === "/bots/shared/messages"
        ? { requestId: (value as { requestId: string }).requestId, status: "uncertain" }
        : path === "/preferences"
          ? preferenceServer(() => boot.preferences)(value)
          : {},
    );
    vi.mocked(api).mockImplementation(async (path: string) =>
      path === "/bootstrap?roster=lean"
        ? boot
        : path.endsWith("/draft")
          ? { text: "", attachments: [] }
          : path.startsWith("/submissions/")
            ? { status: "uncertain" }
            : /^\/bots\/\w+\/conversation\?/.test(path)
              ? conversation
              : null,
    );
    await render();
    await typeInto(field(), "Feed the horses");
    await act(async () =>
      mount.container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
    );
    const dock = () => mount.container.querySelector(".status-dock")!;
    expect(dock().textContent).toContain("Checking whether your last message arrived");
    await act(async () =>
      [...dock().querySelectorAll("button")]
        .find((button) => button.textContent === "Discard")!
        .click(),
    );
    expect(dock().textContent).toContain("sending it again could deliver it twice");
    await act(async () =>
      [...dock().querySelectorAll("button")]
        .find((button) => button.textContent === "Discard and keep my text in the draft")!
        .click(),
    );
    expect(mount.container.querySelector(".status-dock")).toBeNull();
    expect(field().value).toBe("Feed the horses");
    expect(
      mount.container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.disabled,
    ).toBe(false);
    expect(localStorage.getItem(submissionKey("one", "shared"))).toBeNull();
  });
});

// Every screen shows the preferences the queue builds on: the server's last answer with the saves still waiting
// laid over it. Home, Settings and assistant details disagreeing is what let a person tap on something gone.
describe("preferences while saves wait", () => {
  /** Saves wait until the test lands or refuses them; a landed one merges as the server does. */
  const holdSaves = () => {
    let stored = boot.preferences;
    const saves: { body: PreferencesPatch; land(): Promise<void>; refuse(): Promise<void> }[] = [];
    vi.mocked(write).mockImplementation(<T>(path: string, value?: unknown) => {
      if (path !== "/preferences") return Promise.resolve({} as T);
      return new Promise<T>((resolve, reject) =>
        saves.push({
          body: value as PreferencesPatch,
          land: () =>
            act(async () => {
              stored = applyMergePatch(stored, value) as Preferences;
              resolve(stored as T);
            }),
          refuse: () =>
            act(async () => {
              reject(new ApiError("The server refused that change.", 400));
            }),
        }),
      );
    });
    return { saves, stored: () => stored };
  };
  const tap = (target: Element) => act(async () => (target as HTMLElement).click());
  const openSettings = async () => {
    await tap(mount.container.querySelector(".home-account")!);
    await tap(
      [...document.body.querySelectorAll('[role="menuitem"]')].find(
        (item) => item.textContent === "Settings",
      )!,
    );
    await loaded();
  };
  const closeSettings = () => tap(document.body.querySelector('[aria-label="Close settings"]')!);
  const settingsOrder = () =>
    [...document.body.querySelectorAll(".section-row .row-label")].map((item) => item.textContent);
  const menuFor = async (name: string) => {
    const row = [...mount.container.querySelectorAll<HTMLElement>(".bot-item")].find((item) =>
      item.textContent?.includes(name),
    )!;
    await act(async () =>
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 20,
          clientY: 20,
        }),
      ),
    );
  };
  const menuItem = (text: string) =>
    [...document.body.querySelectorAll<HTMLElement>('.bot-menu [role="menuitem"]')].find(
      (entry) => entry.textContent === text,
    )!;
  const toastText = () => document.body.querySelector(".toast")?.textContent ?? "";

  it("stops offering a section whose deletion waits, and tells the person when the deletion is refused", async () => {
    boot.preferences = {
      ...boot.preferences,
      sections: [
        { id: "a", name: "Around the house", botIds: ["shared"] },
        { id: "b", name: "Barn", botIds: [] },
      ],
    };
    const held = holdSaves();
    await render();
    await openSettings();
    await tap(document.body.querySelector('[data-opens="section:b"]')!);
    await click("Delete section", document.body);
    await click("Delete section", document.querySelector('[role="alertdialog"]')!);
    await closeSettings();
    await menuFor("Shared");
    await tap(menuItem("Move to section"));
    const offered = () =>
      [...document.body.querySelectorAll('[role="menuitemradio"]')].map((item) =>
        item.textContent?.replace("✓", ""),
      );
    expect(offered()).toEqual(["None", "Around the house"]);
    await key({ key: "Escape" });
    await held.saves[0]!.refuse();
    expect(toastText()).toContain("The server refused that change.");
    expect(held.stored().sections.map((section) => section.name)).toEqual([
      "Around the house",
      "Barn",
    ]);
  });

  it("opens Settings on the order a waiting reorder will save, and saves what it previews", async () => {
    boot.preferences = {
      ...boot.preferences,
      sections: ["A", "B", "C"].map((id) => ({ id, name: id, botIds: [] })),
    };
    const held = holdSaves();
    await render();
    await openSettings();
    await tap(document.body.querySelector('[aria-label="Move B up"]')!);
    await closeSettings();
    await openSettings();
    expect(settingsOrder()).toEqual(["B", "A", "C"]);
    await tap(document.body.querySelector('[aria-label="Move C up"]')!);
    expect(settingsOrder()).toEqual(["B", "C", "A"]);
    await held.saves[0]!.land();
    await held.saves[1]!.land();
    expect(held.stored().sections.map((section) => section.id)).toEqual(["B", "C", "A"]);
    expect(settingsOrder()).toEqual(["B", "C", "A"]);
  });

  it("shows a pin from Home in the assistant's details while it saves, so it is never pinned twice", async () => {
    const held = holdSaves();
    await render();
    await menuFor("Shared");
    await tap(menuItem("Pin to top"));
    await tap(mount.container.querySelector(".chat-identity")!);
    await loaded();
    const pin = document.body.querySelector<HTMLButtonElement>(
      ".bot-details-action[aria-pressed]",
    )!;
    expect([pin.textContent, pin.getAttribute("aria-pressed")]).toEqual(["Unpin", "true"]);
    await held.saves[0]!.land();
    expect(held.stored().favorites).toEqual(["kitchen", "shared"]);
  });

  it("takes back a refused pin queued behind another save, and says so instead of claiming it", async () => {
    const held = holdSaves();
    await render();
    await key({ key: "k", ctrlKey: true });
    await typeInto(paletteInput(), "dark");
    await key({ key: "Enter" }, paletteInput());
    await menuFor("Shared");
    await tap(menuItem("Pin to top"));
    await held.saves[0]!.land();
    await held.saves[1]!.refuse();
    expect(toastText()).toContain("The server refused that change.");
    expect(toastText()).not.toContain("Pinned Shared");
    const pinned = [...mount.container.querySelectorAll(".pinned-bot")].map(
      (item) => item.textContent,
    );
    expect(pinned.some((text) => text?.includes("Shared"))).toBe(false);
    expect(held.stored().favorites).toEqual(["kitchen"]);
  });

  it("says inside Settings and inside an assistant's details when a change made there is refused", async () => {
    boot.preferences = {
      ...boot.preferences,
      sections: ["A", "B"].map((id) => ({ id, name: id, botIds: [] })),
    };
    const held = holdSaves();
    await render();
    await openSettings();
    await tap(document.body.querySelector('[aria-label="Move B up"]')!);
    await held.saves[0]!.refuse();
    const alert = (sheet: string) =>
      document.body.querySelector(`${sheet} [role="alert"]`)?.textContent ?? "";
    expect(alert(".settings-sheet")).toBe(
      "Your change didn't save. The server refused that change.",
    );
    expect(settingsOrder()).toEqual(["A", "B"]);
    await closeSettings();
    await tap(mount.container.querySelector(".chat-identity")!);
    await loaded();
    await tap(document.body.querySelector(".bot-details-action[aria-pressed]")!);
    await held.saves[1]!.refuse();
    expect(alert(".bot-details")).toBe("Your change didn't save. The server refused that change.");
  });

  // A quiet hours switch sits far down Settings, so its refusal at the top of the sheet would be out of view.
  it("brings a refusal inside Settings into view", async () => {
    const scrolled = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: function (this: HTMLElement) {
        scrolled(this);
      },
    });
    onTestFinished(() => {
      delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    });
    boot.preferences = {
      ...boot.preferences,
      sections: ["A", "B"].map((id) => ({ id, name: id, botIds: [] })),
    };
    const held = holdSaves();
    await render();
    await openSettings();
    await tap(document.body.querySelector('[aria-label="Move B up"]')!);
    await held.saves[0]!.refuse();
    expect(scrolled).toHaveBeenCalledWith(
      document.body.querySelector('.settings-sheet [role="alert"]'),
    );
  });

  it("says when a theme change from the palette is refused", async () => {
    const held = holdSaves();
    await render();
    await key({ key: "k", ctrlKey: true });
    await typeInto(paletteInput(), "dark");
    await key({ key: "Enter" }, paletteInput());
    await held.saves[0]!.refuse();
    expect(toastText()).toContain("The server refused that change.");
    expect(held.stored().theme).toBe("system");
  });
});

describe("household navigation", () => {
  const press = async (label: string) => {
    const button = mount.container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    await act(async () => button.click());
    await loaded();
  };

  it("creates a personal assistant from setup and returns with that assistant selected", async () => {
    const created = { ...boot.bots[0]!, id: "sage", name: "Sage", shared: false, ownerId: "one" };
    vi.mocked(write).mockImplementation(async (path: string) => {
      if (path === "/bots") {
        boot = { ...boot, bots: [...boot.bots, created] };
        return created;
      }
      if (path === "/bots/sage/avatar") return {};
      if (path === "/preferences/main") return { ...boot.preferences, mainBotId: "sage" };
      throw new Error(`Unexpected write ${path}`);
    });
    await render();
    await click("Choose");
    await loaded();
    expect(mount.container.querySelector("details")?.open).toBe(false);
    await click("Create a personal assistant");
    await loaded();
    await typeInto(mount.container.querySelector("#create-name")!, "Sage");
    await press("Next: role and model");
    await press("Create assistant");
    await loaded();
    expect(write).toHaveBeenCalledWith(
      "/bots",
      expect.objectContaining({ name: "Sage", shared: false }),
    );
    const selected = mount.container.querySelector(
      '[aria-label="Your personal assistants"] [aria-current="true"]',
    )!;
    expect(selected.textContent).toContain("Sage");
    await click("Make main", selected);
    expect(write).toHaveBeenCalledWith("/preferences/main", { botId: "sage" }, "PUT");
    expect(mount.container.querySelector(".home-main")).toBeNull();
    const firstPinned = mount.container.querySelector(".home-pinned .pinned-bot");
    expect(firstPinned?.textContent).toContain("Sage");
    expect(firstPinned?.querySelector(".main-chip")?.textContent).toBe("MAIN");
    expect(write).not.toHaveBeenCalledWith("/preferences/check-ins", expect.anything(), "PUT");
  });

  it("returns from the current chat to the filtered second page and focused result, including on phone Back", async () => {
    stubMatchMedia(true);
    boot.bots[0]!.sessionId = "current";
    const fallback = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path: string, options?: RequestInit) => {
      if (!path.startsWith("/search")) return fallback(path, options);
      const id = path.includes("cursor=more") ? "second" : "first";
      return {
        hits: [
          { botId: "shared", sessionId: "current", title: id, snippet: "fence", messageId: id },
        ],
        nextCursor: id === "first" ? "more" : undefined,
        unavailableBots: [],
      };
    });
    await render();
    await press("Search & saved");
    const panel = mount.container.querySelector<HTMLElement>(".discovery-panel")!;
    const filter = panel.querySelector("select")!;
    await act(async () => {
      filter.value = "shared";
      filter.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await typeInto(panel.querySelector("input")!, "fence");
    await click("Search", panel.querySelector("form")!);
    await click("Load more results");
    const hit = panel.querySelectorAll<HTMLButtonElement>(".today-row")[1]!;
    panel.scrollTop = 245;
    await act(async () => hit.click());
    await press("Back to results");
    expect(document.activeElement).toBe(hit);
    expect(panel.scrollTop).toBe(245);
    expect(panel.querySelector("input")?.value).toBe("fence");
    expect(filter.value).toBe("shared");
    await act(async () => hit.click());
    await act(async () =>
      window.dispatchEvent(new PopStateEvent("popstate", { state: { wbDepth: 0 } })),
    );
    expect(document.activeElement).toBe(hit);
    expect(new URL(location.href).searchParams.get("view")).toBe("find");
    expect(
      vi
        .mocked(api)
        .mock.calls.filter(([path]) => path.startsWith("/search"))
        .map(([path]) => path),
    ).toEqual(["/search?q=fence&botId=shared", "/search?q=fence&botId=shared&cursor=more"]);
  });

  it("restores Saved and its source row, then forgets results and query when the account changes", async () => {
    boot.bots[0]!.sessionId = "current";
    const fallback = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path: string, options?: RequestInit) => {
      if (path === "/saved")
        return [
          {
            id: "only",
            kind: "session",
            title: "Sage's note",
            botId: "shared",
            messageId: "answer",
            sessionId: "current",
            createdAt: "2026-10-01T12:00:00Z",
          },
        ];
      return fallback(path, options);
    });
    await render();
    await press("Search & saved");
    const panel = mount.container.querySelector<HTMLElement>(".discovery-panel")!;
    await typeInto(panel.querySelector("input")!, "first account");
    await click("Saved items", panel);
    const saved = panel.querySelector<HTMLButtonElement>(".saved-row .today-row")!;
    panel.scrollTop = 142;
    await act(async () => saved.click());
    await press("Back to results");
    expect(document.activeElement).toBe(saved);
    expect(panel.scrollTop).toBe(142);
    expect(new URL(location.href).searchParams.get("tab")).toBe("saved");
    await click("Search", panel);
    expect(panel.querySelector("input")?.value).toBe("first account");
    boot = { ...boot, user: { ...boot.user, id: "two" } };
    await act(async () => settleAccount({ user: "two" }));
    await advance(0);
    await press("Search & saved");
    expect(
      mount.container.querySelector<HTMLInputElement>('[aria-label="Search conversations"]')?.value,
    ).toBe("");
    expect(saved.isConnected).toBe(false);
    expect(panel.isConnected).toBe(false);
  });

  it("offers Undo after Mark done, restoring the status, and says when the task changed meanwhile", async () => {
    const task = {
      id: "feed",
      botId: "shared",
      title: "Order feed",
      notes: "",
      revision: 3,
      status: "ready_for_review",
      updatedAt: "2026-10-01T12:00:00Z",
    };
    const fallback = vi.mocked(api).getMockImplementation()!;
    let open = [task];
    vi.mocked(api).mockImplementation(async (path: string, options?: RequestInit) => {
      if (path.startsWith("/today"))
        return {
          events: [],
          items: [],
          unavailableBots: [],
          generatedAt: new Date().toISOString(),
          tasks: open,
        };
      return fallback(path, options);
    });
    let stale = false;
    vi.mocked(write).mockImplementation(async (path: string, body: unknown) => {
      if (path !== "/tasks/feed") throw new Error(`Unexpected write ${path}`);
      const change = body as { revision: number; status?: string; reopen?: true };
      if (stale && change.reopen) throw new ApiError("This task changed. Refresh it.", 409);
      const status = change.reopen ? "working" : change.status!;
      const saved = { ...task, revision: change.revision + 1, status };
      open = status === "done" ? [] : [saved];
      return { task: saved };
    });
    const patches = () => vi.mocked(write).mock.calls.map(([, body]) => body);
    const toast = () => mount.container.querySelector(".toast");
    await render();
    await click("Today", mount.container.querySelector('[aria-label="Household"]')!);
    await loaded();
    await click("Mark done");
    expect(toast()?.textContent).toContain("Marked done: Order feed");
    await act(async () => toast()!.querySelector<HTMLButtonElement>(".toast-undo")!.click());
    await loaded();
    expect(patches()).toEqual([
      { revision: 3, status: "done" },
      { revision: 4, reopen: true },
      { revision: 5, status: "ready_for_review" },
    ]);
    expect(mount.container.querySelector("#today-task-feed")).not.toBeNull();

    stale = true;
    await click("Mark done");
    await act(async () => toast()!.querySelector<HTMLButtonElement>(".toast-undo")!.click());
    await loaded();
    expect(toast()?.textContent).toContain("Couldn't undo. This task changed. Refresh it.");
    expect(toast()?.querySelector(".toast-undo")).toBeNull();
  });

  it("opens an output as its own view on a phone and backs out to the same place in the list", async () => {
    stubMatchMedia(true);
    const fallback = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path: string, options?: RequestInit) => {
      if (path.startsWith("/deliverables"))
        return {
          items: ["Map", "Ticket"].map((title) => ({
            id: title,
            botId: "shared",
            title,
            kind: "file",
            botName: "Shared",
            messageId: "answer",
          })),
        };
      return fallback(path, options);
    });
    await render();
    await click("Outputs", mount.container.querySelector('[aria-label="Household"]')!);
    await loaded();
    const outputs = mount.container.querySelector<HTMLElement>(".outputs-panel")!;
    Object.defineProperty(outputs, "scrollTop", { configurable: true, writable: true, value: 120 });
    const ticket = () => outputs.querySelectorAll<HTMLButtonElement>(".outputs-item")[1]!;
    const heading = () => outputs.querySelector<HTMLElement>(".outputs-preview h2");

    await act(async () => ticket().click());
    expect(document.activeElement).toBe(heading());
    expect(heading()?.textContent).toBe("Ticket");
    expect(outputs.scrollTop).toBe(0);
    await click("Back to list", outputs);
    expect(document.activeElement).toBe(ticket());
    expect(outputs.scrollTop).toBe(120);

    // The system Back takes the same step and stays on Outputs.
    await act(async () => ticket().click());
    await act(async () =>
      window.dispatchEvent(new PopStateEvent("popstate", { state: { wbDepth: 0 } })),
    );
    expect(document.activeElement).toBe(ticket());
    expect(outputs.scrollTop).toBe(120);
    expect(new URL(location.href).searchParams.get("view")).toBe("outputs");
  });

  it("returns through Outputs to Today with selection, filter, scroll and focus intact", async () => {
    const fallback = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path: string, options?: RequestInit) => {
      if (path.startsWith("/today"))
        return {
          events: [],
          items: [],
          unavailableBots: [],
          generatedAt: new Date().toISOString(),
        };
      if (path.startsWith("/deliverables"))
        return {
          items: ["Map", "Ticket"].map((title) => ({
            id: title,
            botId: "shared",
            title,
            kind: "file",
            botName: "Shared",
            messageId: "answer",
          })),
        };
      return fallback(path, options);
    });
    await render();
    await click("Today", mount.container.querySelector('[aria-label="Household"]')!);
    await loaded();
    const today = mount.container.querySelector<HTMLElement>(".today-panel")!;
    today.scrollTop = 83;
    await click("Outputs", today);
    await loaded();
    const outputs = mount.container.querySelector<HTMLElement>(".outputs-panel")!;
    await click("Files", outputs);
    await act(async () => outputs.querySelectorAll<HTMLButtonElement>(".outputs-item")[1]!.click());
    outputs.scrollTop = 340;
    await click("Open in chat", outputs);
    await press("Back to Outputs");
    expect(document.activeElement?.textContent).toContain("Open in chat");
    expect(outputs.scrollTop).toBe(340);
    expect(outputs.querySelector("h2")?.textContent).toBe("Ticket");
    expect(new URL(location.href).searchParams.get("kind")).toBe("file");
    await press("Back to Today");
    expect(document.activeElement?.textContent).toContain("Outputs");
    expect(today.scrollTop).toBe(83);
    expect(new URL(location.href).searchParams.get("view")).toBe("today");
  });

  it("opens Automations from Household", async () => {
    await render();
    await click("Automations", mount.container.querySelector('[aria-label="Household"]')!);
    await loaded();
    expect(mount.container.querySelector(".view-tabs [aria-pressed=true]")?.textContent).toBe(
      "Automations",
    );
    const title = () => mount.container.querySelector(".chat-header h1")?.textContent;
    const current = () =>
      [...mount.container.querySelectorAll('.bot-rail [aria-current="page"]')].map(
        (node) => node.getAttribute("aria-label") ?? node.textContent?.trim(),
      );
    expect(title()).toBe("Automations");
    expect(current()).toEqual(["Automations"]);

    // Search is Search, not wherever Automations left the panel, including after another page.
    await act(async () =>
      mount.container.querySelector<HTMLButtonElement>('[aria-label="Search & saved"]')!.click(),
    );
    await loaded();
    expect(title()).toBe("Search & saved");
    expect(current()).toEqual(["Search & saved"]);
    await click("Automations", mount.container.querySelector('[aria-label="Household"]')!);
    await loaded();
    await click("Today", mount.container.querySelector('[aria-label="Household"]')!);
    await loaded();
    await act(async () =>
      mount.container.querySelector<HTMLButtonElement>('[aria-label="Search & saved"]')!.click(),
    );
    await loaded();
    expect(mount.container.querySelector(".view-tabs [aria-pressed=true]")?.textContent).toBe(
      "Search",
    );
  });
});
