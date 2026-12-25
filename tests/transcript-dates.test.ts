// @vitest-environment jsdom
import { act, createElement, createRef } from "react";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  calendarDayKey,
  captureUnreadAnchor,
  formatDayLabel,
  planTurnDividers,
  unreadTurnIndex,
} from "../src/app/transcript-dates";
import { Conversation } from "../src/app/Conversation";
import type { SavedConversation } from "../src/app/storage";
import type { Bootstrap, FileRef, Message } from "../src/shared/types";
import { advance, mountRoot, stubMatchMedia } from "./ui-harness";
import type { Mount } from "./ui-harness";

describe("transcript-dates pure helpers", () => {
  const local = (y: number, m: number, d: number, h = 12, min = 0) =>
    new Date(y, m - 1, d, h, min, 0).toISOString();

  it("computes local calendar day keys and friendly labels", () => {
    const now = new Date(2026, 10, 10, 18, 0, 0).getTime(); // Nov 10, 2026
    const today = local(2026, 11, 10, 9, 15);
    const yesterday = local(2026, 11, 9, 21, 30);
    const sameYear = local(2026, 9, 25, 14, 0);
    const priorYear = local(2025, 11, 15, 14, 0);

    expect(calendarDayKey(today)).toBe("2026-11-10");
    expect(calendarDayKey(yesterday)).toBe("2026-11-09");
    expect(calendarDayKey(undefined)).toBeUndefined();
    expect(calendarDayKey("not-a-date")).toBeUndefined();

    expect(formatDayLabel(today, { now, locale: "en-US" })).toBe("Today");
    expect(formatDayLabel(yesterday, { now, locale: "en-US" })).toBe("Yesterday");
    expect(formatDayLabel(sameYear, { now, locale: "en-US" })).toMatch(/Sep\s+25/);
    expect(formatDayLabel(priorYear, { now, locale: "en-US" })).toBe("Nov 15, 2025");
  });

  it("captures unread boundary from readPosition and readThroughAt, picking the newer timestamp", () => {
    const messages: Pick<Message, "id" | "createdAt">[] = [
      { id: "u1", createdAt: "2026-11-10T10:00:00Z" },
      { id: "a1", createdAt: "2026-11-10T10:01:00Z" },
      { id: "u2", createdAt: "2026-11-10T11:00:00Z" },
      { id: "a2", createdAt: "2026-11-10T11:01:00Z" },
    ];
    expect(captureUnreadAnchor(messages, null, undefined)).toBeNull();
    expect(captureUnreadAnchor(messages, { messageId: "a1" }, undefined)).toEqual({
      readAt: "2026-11-10T10:01:00Z",
      readMessageId: "a1",
    });
    expect(captureUnreadAnchor(messages, { messageId: "a1" }, "2026-11-10T11:01:00Z")).toEqual({
      readAt: "2026-11-10T11:01:00Z",
      readMessageId: "a1",
    });
  });

  it("places day dividers on day boundaries and New messages before the first unread turn", () => {
    const now = new Date(2026, 10, 10, 18, 0, 0).getTime();
    const turns = [
      { timestamp: local(2026, 11, 9, 10, 0), messageIds: ["u1", "a1"] },
      { timestamp: local(2026, 11, 9, 14, 0), messageIds: ["u2", "a2"] },
      { timestamp: local(2026, 11, 10, 9, 0), messageIds: ["u3", "a3"] },
      { timestamp: local(2026, 11, 10, 12, 0), messageIds: ["u4", "a4"] },
    ];
    const plan = planTurnDividers(turns, {
      unreadAnchor: { readAt: local(2026, 11, 9, 14, 0), readMessageId: "a2" },
      now,
      locale: "en-US",
    });
    expect(plan.days.map((day) => day?.label)).toEqual([
      "Yesterday",
      undefined,
      "Today",
      undefined,
    ]);
    expect(plan.unreadIndex).toBe(2);
    expect(
      unreadTurnIndex(turns, { readAt: local(2026, 11, 10, 12, 0), readMessageId: "a4" }),
    ).toBe(-1);
  });
});

describe("Conversation dividers, 1:1 user Markdown, image lightbox, and Artifacts wiring", () => {
  type Props = ComponentProps<typeof Conversation>;
  const boot = {
    user: { id: "nic", name: "Nic" },
    preferences: { presentation: "simple", chatStyle: "bubbles" },
    capabilities: {
      chat: { supported: true },
      idempotency: { supported: true },
      approvals: { supported: true },
      botConfiguration: { supported: true },
      routines: { supported: false },
    },
    bots: [{ id: "bot", name: "Ranger", shared: true, model: "m", activity: "idle" }],
    connection: { connected: true, detail: "" },
  } as unknown as Bootstrap;
  const bot = boot.bots[0]!;
  let mount: Mount;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 10, 18, 0, 0).getTime() });
    stubMatchMedia(false);
    for (const [name, open] of [
      ["showModal", true],
      ["close", false],
    ] as const) {
      Object.defineProperty(HTMLDialogElement.prototype, name, {
        configurable: true,
        value(this: HTMLDialogElement) {
          this.open = open;
        },
      });
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response("Hello artifact", { headers: { "Content-Type": "text/plain" } }),
      ),
    );
    mount = mountRoot();
  });

  function renderConversation(conversation: SavedConversation, extra: Partial<Props> = {}) {
    const scroll = createRef<HTMLDivElement>();
    const endSpace = createRef<HTMLDivElement>();
    return mount.render(
      createElement(Conversation, {
        boot,
        selected: bot,
        botId: conversation.botId,
        conversation,
        canonical: conversation,
        ownRows: new Set<string>(),
        echo: null,
        state: "idle",
        showActivity: false,
        avatarState: "idle",
        connectionLost: false,
        connectionShown: false,
        offline: false,
        appUnavailable: false,
        checkingConnection: false,
        reconnect: async () => {},
        error: "",
        setError: () => {},
        notifications: { prompt: false } as Props["notifications"],
        scroll,
        endSpace,
        content: () => {},
        history: {
          earlier: false,
          complete: true,
          atLatest: true,
          atAttention: null,
          unseen: 0,
          openMessage: vi.fn(),
        } as unknown as Props["history"],
        reply: null,
        onScroll: () => {},
        onCreate: () => {},
        onDraft: () => 0,
        onRoutineResults: () => {},
        onHideRoutineRuns: () => {},
        startFormSend: () => () => {},
        settleFormSend: () => {},
        ...extra,
      }),
    );
  }

  it("renders day dividers and keeps the New messages divider stable until the user sends or switches bots", async () => {
    const yesterday = new Date(2026, 10, 9, 10, 0, 0).toISOString();
    const today = new Date(2026, 10, 10, 9, 0, 0).toISOString();
    const convo: SavedConversation = {
      botId: "bot",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Yesterday check",
          sender: { id: "nic", name: "Nic" },
          createdAt: yesterday,
        },
        { id: "a1", role: "assistant", text: "All good.", createdAt: yesterday },
        {
          id: "u2",
          role: "user",
          text: "Today check",
          sender: { id: "nic", name: "Nic" },
          createdAt: today,
        },
        { id: "a2", role: "assistant", text: "Fence clear.", createdAt: today },
      ],
      files: [],
      activity: { state: "idle" },
      draft: null,
      readPosition: { messageId: "a1" },
    };

    await renderConversation(convo);
    const dayDividers = [
      ...mount.container.querySelectorAll('[role="separator"].transcript-day-divider'),
    ];
    expect(dayDividers.map((el) => el.getAttribute("aria-label"))).toEqual(["Yesterday", "Today"]);
    expect(
      mount.container.querySelector('[role="separator"].transcript-unread-divider')?.textContent,
    ).toBe("New messages");

    // Advancing readThroughAt mid-visit keeps the divider stable while reading.
    await renderConversation(convo, { readThroughAt: today });
    expect(mount.container.querySelector(".transcript-unread-divider")).not.toBeNull();

    // Sending a message clears the unread divider.
    await renderConversation(convo, {
      echo: {
        request: {
          requestId: "req-1",
          botId: "bot",
          text: "Thanks",
          attachments: [],
          senderId: "nic",
        },
        status: "sending",
        message: { id: "req-1", role: "user", text: "Thanks", sender: { id: "nic", name: "Nic" } },
      } as unknown as Props["echo"],
    });
    expect(mount.container.querySelector(".transcript-unread-divider")).toBeNull();
  });

  it("updates Today and Yesterday dividers when local midnight passes", async () => {
    vi.setSystemTime(new Date(2026, 10, 10, 23, 59, 30));
    const earlier = new Date(2026, 10, 10, 9, 0, 0).toISOString();
    const convo: SavedConversation = {
      botId: "bot",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Morning check",
          sender: { id: "nic", name: "Nic" },
          createdAt: earlier,
        },
        { id: "a1", role: "assistant", text: "All clear.", createdAt: earlier },
      ],
      files: [],
      activity: { state: "idle" },
      draft: null,
      readPosition: null,
    };

    await renderConversation(convo);
    expect(
      mount.container
        .querySelector('[role="separator"].transcript-day-divider')
        ?.getAttribute("aria-label"),
    ).toBe("Today");

    await advance(60_000);
    expect(
      mount.container
        .querySelector('[role="separator"].transcript-day-divider')
        ?.getAttribute("aria-label"),
    ).toBe("Yesterday");

    // Waking a tab on a later day updates dividers on visibilitychange even if timers slept.
    vi.setSystemTime(new Date(2026, 10, 12, 8, 0, 0));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(
      mount.container
        .querySelector('[role="separator"].transcript-day-divider')
        ?.getAttribute("aria-label"),
    ).toMatch(/Nov\s+10/);
  });

  it("renders Markdown inside 1:1 user bubbles and opens FileLink images in a lightbox", async () => {
    const photo: FileRef = {
      id: "photo-1",
      name: "gate.png",
      mime: "image/png",
      url: "/api/files/photo-1",
    };
    const convo: SavedConversation = {
      botId: "bot",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "> Check the north gate\n\nUse **care** with `latch-2`.\nSecond line\n[Guide](https://example.test)",
          sender: { id: "nic", name: "Nic" },
          files: [photo],
          createdAt: new Date(2026, 10, 10, 9, 0, 0).toISOString(),
        },
      ],
      files: [photo],
      activity: { state: "idle" },
      draft: null,
      readPosition: null,
    };

    await renderConversation(convo);
    const bubble = mount.container.querySelector(".message-user .message-bubble")!;
    expect(bubble.querySelector(".message-markdown blockquote")?.textContent).toContain(
      "Check the north gate",
    );
    expect(bubble.querySelector("strong")?.textContent).toBe("care");
    expect(bubble.querySelector("code")?.textContent).toBe("latch-2");
    expect(bubble.querySelector("a[href='https://example.test']")?.textContent).toBe("Guide");
    expect(bubble.querySelectorAll("p br").length).toBeGreaterThanOrEqual(1);

    // Clicking the image attachment opens the in-app lightbox dialog instead of raw navigation.
    const fileLink = bubble.querySelector<HTMLAnchorElement>("a.file-link.file-image")!;
    await act(async () => fileLink.click());
    const lightbox = document.querySelector<HTMLDialogElement>("dialog.image-lightbox")!;
    expect(lightbox).not.toBeNull();
    expect(lightbox.open).toBe(true);
    expect(lightbox.querySelector('a[download="gate.png"]')?.getAttribute("href")).toBe(
      "/api/files/photo-1",
    );
  });

  it("wires Jump to message and Attach to draft when opening Artifacts from a reply chip", async () => {
    const report: FileRef = {
      id: "rep-1",
      name: "report.txt",
      mime: "text/plain",
      url: "/api/files/rep-1",
    };
    const openMessage = vi.fn();
    const onDraft = vi.fn(() => 0);
    const convo: SavedConversation = {
      botId: "bot",
      messages: [
        { id: "u1", role: "user", text: "Summarize", sender: { id: "nic", name: "Nic" } },
        { id: "t1", role: "tool", text: "", files: [report] },
        { id: "a1", role: "assistant", text: "Ready." },
      ],
      files: [report],
      activity: { state: "idle" },
      draft: null,
      readPosition: null,
    };

    await renderConversation(convo, {
      onDraft,
      history: {
        earlier: false,
        complete: true,
        atLatest: true,
        atAttention: null,
        unseen: 0,
        openMessage,
      } as unknown as Props["history"],
    });

    const chip = mount.container.querySelector<HTMLButtonElement>(".reply-files button")!;
    await act(async () => chip.click());
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    const jumpBtn = mount.container.querySelector<HTMLButtonElement>(".artifact-jump-button")!;
    await act(async () => jumpBtn.click());
    expect(openMessage).toHaveBeenCalledWith("a1");

    // Reopen and attach to draft.
    await act(async () => chip.click());
    const attachBtn = mount.container.querySelector<HTMLButtonElement>(".artifact-attach-button")!;
    await act(async () => attachBtn.click());
    expect(onDraft).toHaveBeenCalledWith("", [report]);
  });
});
