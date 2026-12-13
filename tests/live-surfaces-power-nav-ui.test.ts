// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionConfirmationCard } from "../src/components/ActionConfirmationCard";
import { AttentionList } from "../src/app/AttentionList";
import { reviewFirstDecision } from "../src/app/StatusDock";
import { TalkPanel } from "../src/components/TalkPanel";
import { ComputerPeek } from "../src/components/ComputerPeek";
import {
  AgentExchange,
  ExchangeBots,
  findExchangeMatch,
  OPEN_CHAT_EVENT,
  type OpenChatDetail,
} from "../src/components/AgentExchange";
import { formatCombo, matchCombo, shortcuts } from "../src/app/shortcuts";
import { ShortcutsDialog } from "../src/app/ShortcutsDialog";
import type { Talk } from "../src/app/use-talk";
import type { ActionConfirmation } from "../src/shared/confirmations";
import type { Bot, Conversation, Message } from "../src/shared/types";
import { write } from "../src/client-api";
import { mountRoot, stubMatchMedia, typeInto } from "./ui-harness";

const mocks = vi.hoisted(() => ({
  desktops: [] as Array<EventTarget & { viewOnly: boolean; disconnect: ReturnType<typeof vi.fn> }>,
}));

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest({
    ...(await original<typeof import("../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

vi.mock("@novnc/novnc", () => ({
  default: class extends EventTarget {
    viewOnly = false;
    scaleViewport = false;
    resizeSession = true;
    disconnect = vi.fn();
    constructor() {
      super();
      mocks.desktops.push(this);
    }
  },
}));

const sampleConfirmation: ActionConfirmation = {
  id: "conf-1",
  botId: "ranch",
  botName: "Ranch hand",
  kind: "send_email",
  title: "Send gate repair quote",
  summary: "Email contractor about replacing the north hinge.",
  target: "contractor@example.test",
  fields: [{ label: "Subject", value: "North gate hinge" }],
  status: "pending",
  decidedBy: null,
  decisionNote: null,
  createdAt: "2026-11-10T15:00:00Z",
  decidedAt: null,
};

beforeEach(() => {
  vi.mocked(write).mockReset();
  mocks.desktops.splice(0);
  stubMatchMedia(false);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ActionConfirmationCard, StatusDock jump-to-card, and lingering settled receipt", () => {
  it("exposes data-attention-id for reviewFirstDecision, requires explicit approval, and leaves a settled receipt after refresh", async () => {
    vi.useFakeTimers();
    vi.mocked(write).mockResolvedValueOnce({ ok: true });
    const mount = mountRoot();
    const conversationWithConfirmation: Conversation = {
      botId: "ranch",
      messages: [],
      files: [],
      activity: { state: "idle" },
      confirmations: [sampleConfirmation],
    };
    const onDone = vi.fn();
    await mount.render(
      createElement(
        "div",
        null,
        createElement(AttentionList, {
          conversation: conversationWithConfirmation,
          botId: "ranch",
          userId: "one",
          disconnected: false,
          report: vi.fn(),
        }),
        createElement(ActionConfirmationCard, {
          item: sampleConfirmation,
          onDone,
        }),
      ),
    );

    const card = mount.container.querySelector<HTMLElement>(".action-confirmation-card")!;
    expect(card.dataset.attentionId).toBe("conf-1");
    expect(card.dataset.attentionKind).toBe("confirmation");

    const scrollIntoView = vi.fn();
    card.scrollIntoView = scrollIntoView;
    expect(reviewFirstDecision(mount.container)).toBe(true);
    expect(scrollIntoView).toHaveBeenCalled();
    expect(document.activeElement).toBe(card);

    const noteInput = card.querySelector<HTMLTextAreaElement>("textarea, input")!;
    await typeInto(noteInput, "Looks good");
    for (const isComposing of [true, false]) {
      await act(async () => {
        noteInput.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
            isComposing,
          }),
        );
        noteInput.blur();
      });
      expect(write).not.toHaveBeenCalled();
    }
    expect(noteInput).toBeInstanceOf(HTMLTextAreaElement);
    expect(noteInput.labels?.[0].textContent).toContain("Note");
    const approve = [...card.querySelectorAll("button")].find(
      (button) => button.textContent === "Approve email",
    )!;
    await act(async () => approve.click());
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith("/bots/ranch/confirmations/conf-1", {
      decision: "approved",
      note: "Looks good",
    });
    expect(onDone).toHaveBeenCalledOnce();
    // While still listed, no duplicate receipt appears in AttentionList.
    expect(mount.container.querySelector(".secure-receipt")).toBeNull();

    // After refresh clears confirmations, the compact lingering SettledReceipt stays visible briefly.
    const refreshed: Conversation = { ...conversationWithConfirmation, confirmations: [] };
    await mount.render(
      createElement(AttentionList, {
        conversation: refreshed,
        botId: "ranch",
        userId: "one",
        disconnected: false,
        report: vi.fn(),
      }),
    );
    const receipt = mount.container.querySelector<HTMLElement>(".secure-receipt");
    expect(receipt).not.toBeNull();
    expect(receipt?.textContent).toContain("Approved: Send gate repair quote");

    await act(async () => vi.advanceTimersByTimeAsync(2600));
    expect(mount.container.querySelector(".secure-receipt")).toBeNull();
  });
});

describe("TalkPanel live captions auto-scroll", () => {
  const makeTalk = (you: string, assistant: string): Talk => ({
    status: "speaking",
    muted: false,
    captions: { you, assistant },
    error: "",
    notice: "",
    start: vi.fn(),
    end: vi.fn(),
    toggleMute: vi.fn(),
    dismiss: vi.fn(),
    explain: vi.fn(),
  });

  it("auto-scrolls captions to the bottom on update unless the user scrolled up", async () => {
    const mount = mountRoot();
    await mount.render(
      createElement(TalkPanel, { talk: makeTalk("Hello", "First line"), name: "Ranch hand" }),
    );
    const box = mount.container.querySelector<HTMLDivElement>(".talk-captions")!;
    Object.defineProperties(box, {
      scrollHeight: { configurable: true, get: () => 300 },
      clientHeight: { configurable: true, get: () => 100 },
    });
    // Initial render auto-scrolls when captions update.
    await mount.render(
      createElement(TalkPanel, {
        talk: makeTalk("Hello", "First line and second line"),
        name: "Ranch hand",
      }),
    );
    expect(box.scrollTop).toBe(300);

    // User intentionally scrolls up inside captions.
    box.scrollTop = 20;
    await act(async () => {
      box.dispatchEvent(new Event("scroll"));
    });
    await mount.render(
      createElement(TalkPanel, {
        talk: makeTalk("Hello", "First line, second line, and third line"),
        name: "Ranch hand",
      }),
    );
    expect(box.scrollTop).toBe(20);

    // User scrolls back to the bottom -> auto-scroll resumes.
    box.scrollTop = 195;
    await act(async () => {
      box.dispatchEvent(new Event("scroll"));
    });
    await mount.render(
      createElement(TalkPanel, {
        talk: makeTalk("Hello", "Fourth line"),
        name: "Ranch hand",
      }),
    );
    expect(box.scrollTop).toBe(300);
  });
});

describe("ComputerPeek restore and reconnect pill", () => {
  it("renders a restore pill when dismissed and a reconnect pill when disconnected, and reattaches on click", async () => {
    let ticket = 0;
    vi.mocked(write).mockImplementation(
      async () =>
        ({
          path: `/api/computer/desktop/ws?ticket=peek-${++ticket}`,
          expiresAt: "future",
        }) as never,
    );
    const mount = mountRoot();
    await mount.render(createElement(ComputerPeek, { name: "Ranch hand" }));
    expect(mocks.desktops).toHaveLength(1);
    await act(async () => mocks.desktops[0]!.dispatchEvent(new Event("connect")));
    expect(mount.container.querySelector(".computer-peek-screen")).not.toBeNull();

    // Dismissing hides the live screen, disconnects VNC, and shows "Show live desktop" pill.
    await act(async () =>
      mount.container.querySelector<HTMLButtonElement>(".computer-peek-close")!.click(),
    );
    expect(mocks.desktops[0]!.disconnect).toHaveBeenCalledOnce();
    const restorePill = mount.container.querySelector<HTMLButtonElement>(".computer-peek-restore")!;
    expect(restorePill).not.toBeNull();
    expect(restorePill.textContent).toContain("Show live desktop");

    // Clicking the restore pill reconnects.
    await act(async () => restorePill.click());
    expect(mocks.desktops).toHaveLength(2);
    await act(async () => mocks.desktops[1]!.dispatchEvent(new Event("connect")));
    expect(mount.container.querySelector(".computer-peek-screen")).not.toBeNull();

    // Disconnecting shows "Reconnect desktop preview" pill.
    await act(async () => mocks.desktops[1]!.dispatchEvent(new Event("disconnect")));
    const reconnectPill =
      mount.container.querySelector<HTMLButtonElement>(".computer-peek-restore")!;
    expect(reconnectPill).not.toBeNull();
    expect(reconnectPill.textContent).toContain("Reconnect desktop preview");

    // Clicking reconnect establishes a fresh connection.
    await act(async () => reconnectPill.click());
    expect(mocks.desktops).toHaveLength(3);
  });
});

describe("AgentExchange deep-link and matching", () => {
  it("dispatches snippet and timestamp when opening partner chat and finds the matching exchange message", async () => {
    const bots = [
      { id: "ranch", name: "Ranch hand" },
      { id: "planner", name: "Planner" },
    ] as Bot[];
    const received: OpenChatDetail[] = [];
    const listener = (event: Event) => received.push((event as CustomEvent<OpenChatDetail>).detail);
    window.addEventListener(OPEN_CHAT_EVENT, listener);
    try {
      const mount = mountRoot();
      await mount.render(
        createElement(
          ExchangeBots.Provider,
          { value: { bots, currentBotId: "ranch" } },
          createElement(AgentExchange, {
            recipient: "Ranch hand",
            message: {
              id: "in-1",
              role: "user",
              text: "Message from 🤖 Planner (@planner): Bring extra fence wire",
              createdAt: "2026-11-10T15:05:00Z",
            },
          }),
        ),
      );
      await act(async () =>
        mount.container.querySelector<HTMLButtonElement>(".agent-exchange-open")!.click(),
      );
      expect(received).toEqual([
        {
          botId: "planner",
          snippet: "Bring extra fence wire",
          createdAt: "2026-11-10T15:05:00Z",
        },
      ]);
    } finally {
      window.removeEventListener(OPEN_CHAT_EVENT, listener);
    }

    const partnerMessages: Message[] = [
      {
        id: "m-old",
        role: "tool",
        text: "",
        origin: { kind: "agent", visibility: "activity" },
        toolCall: {
          id: "c-old",
          name: "message_agent",
          arguments: JSON.stringify({ target: "ranch", message: "Bring extra fence wire" }),
          status: "completed",
        },
        createdAt: "2026-11-10T10:00:00Z",
      },
      {
        id: "m-near",
        role: "tool",
        text: "",
        origin: { kind: "agent", visibility: "activity" },
        toolCall: {
          id: "c-near",
          name: "message_agent",
          arguments: JSON.stringify({ target: "ranch", message: "Bring extra fence wire" }),
          status: "completed",
        },
        createdAt: "2026-11-10T15:05:02Z",
      },
    ];
    expect(
      findExchangeMatch(partnerMessages, {
        snippet: "Bring extra fence wire",
        createdAt: "2026-11-10T15:05:00Z",
      })?.id,
    ).toBe("m-near");
    expect(
      findExchangeMatch(partnerMessages, {
        snippet: "nonexistent text",
        createdAt: "2026-11-10T15:05:05Z",
      })?.id,
    ).toBe("m-near");
    expect(findExchangeMatch([], { snippet: "Bring extra fence wire" })).toBeUndefined();
  });
});

describe("power-user keyboard shortcuts", () => {
  const key = (init: KeyboardEventInit & { target?: EventTarget }) => {
    const event = new KeyboardEvent("keydown", init);
    if (init.target) Object.defineProperty(event, "target", { value: init.target });
    return event;
  };

  it("matches focusComposer, jumpLatest, artifacts, and prevTurn/nextTurn with shift and alt support", () => {
    const field = document.createElement("textarea");
    expect(
      matchCombo(key({ key: "/", target: document.body }), shortcuts.focusComposer, true),
    ).toEqual({});
    expect(matchCombo(key({ key: "/", target: field }), shortcuts.focusComposer, true)).toBe(false);

    expect(
      matchCombo(key({ key: "L", metaKey: true, shiftKey: true }), shortcuts.jumpLatest, true),
    ).toEqual({});
    expect(matchCombo(key({ key: "l", metaKey: true }), shortcuts.jumpLatest, true)).toBe(false);
    expect(
      matchCombo(key({ key: "l", ctrlKey: true, shiftKey: true }), shortcuts.jumpLatest, false),
    ).toEqual({});

    expect(
      matchCombo(key({ key: "a", metaKey: true, shiftKey: true }), shortcuts.artifacts, true),
    ).toEqual({});
    expect(matchCombo(key({ key: "a", metaKey: true }), shortcuts.artifacts, true)).toBe(false);

    expect(
      matchCombo(
        key({ key: "ArrowUp", altKey: true, target: document.body }),
        shortcuts.prevTurn,
        true,
      ),
    ).toEqual({});
    expect(
      matchCombo(key({ key: "ArrowUp", altKey: true, target: field }), shortcuts.prevTurn, true),
    ).toBe(false);
    expect(
      matchCombo(
        key({ key: "ArrowDown", altKey: true, target: document.body }),
        shortcuts.nextTurn,
        false,
      ),
    ).toEqual({});
  });

  it("formats shift and alt combos cleanly for Apple and non-Apple platforms and lists them in ShortcutsDialog", async () => {
    expect(formatCombo(shortcuts.focusComposer, true)).toBe("/");
    expect(formatCombo(shortcuts.jumpLatest, true)).toBe("⇧⌘L");
    expect(formatCombo(shortcuts.jumpLatest, false)).toBe("Ctrl+Shift+L");
    expect(formatCombo(shortcuts.artifacts, true)).toBe("⇧⌘A");
    expect(formatCombo(shortcuts.artifacts, false)).toBe("Ctrl+Shift+A");
    expect(formatCombo(shortcuts.prevTurn, true)).toBe("⌥↑");
    expect(formatCombo(shortcuts.prevTurn, false)).toBe("Alt+↑");
    expect(formatCombo(shortcuts.nextTurn, true)).toBe("⌥↓");
    expect(formatCombo(shortcuts.nextTurn, false)).toBe("Alt+↓");

    const mount = mountRoot();
    await mount.render(createElement(ShortcutsDialog, { onClose: () => {} }));
    const labels = [...document.body.querySelectorAll(".shortcuts-dialog .shortcut-row dt")].map(
      (node) => node.textContent,
    );
    expect(labels).toContain("Focus the message box");
    expect(labels).toContain("Jump to the latest message");
    expect(labels).toContain("Open artifacts for this assistant");
    expect(labels).toContain("Scroll to the previous turn");
    expect(labels).toContain("Scroll to the next turn");
  });
});
