// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, write } from "../../src/client-api";
import { GroupRoomView } from "../../src/components/GroupChats";
import { defaultPreferences, type Bootstrap } from "../../src/shared/types";
import type { GroupEvent, GroupState } from "../../src/shared/collaboration";
import { GROUP_FALLBACK_POLL_MS } from "../../src/app/use-session";
import { click, mountRoot, stubMatchMedia, typeInto } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest({
    ...(await original<typeof import("../../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

let root: Root, container: HTMLDivElement;
const bootstrap = {
  user: { id: "one", name: "One" },
  bots: [
    { id: "ranch", name: "Ranch hand" },
    { id: "planner", name: "Planner" },
  ],
  preferences: defaultPreferences,
  connection: { connected: true },
} as Bootstrap;
const room = {
  room_id: "room",
  name: "Weekend plans",
  members: [
    { member_id: "ranch", profile: "ranch", handle: "ranch", display_name: "Ranch hand" },
    { member_id: "planner", profile: "planner", handle: "planner", display_name: "Planner" },
  ],
};
const state: GroupState = { room };

const baseEvents: GroupEvent[] = [
  {
    event_id: "e1",
    seq: 1,
    kind: "message.user",
    actor: { kind: "user", id: "one" },
    payload: { text: "Check the north gate latch", thread_id: "t-gate" },
    created_at: 100,
  },
  {
    event_id: "e2",
    seq: 2,
    kind: "message.member",
    actor: { kind: "member", id: "planner" },
    payload: { member_id: "planner", text: "Separate topic: feed delivery", thread_id: "t-feed" },
    created_at: 101,
  },
  {
    event_id: "e3",
    seq: 3,
    kind: "message.member",
    actor: { kind: "member", id: "ranch" },
    payload: {
      member_id: "ranch",
      text: "North gate latch is secure now.",
      thread_id: "t-gate",
    },
    created_at: 102,
  },
];

let currentEvents: GroupEvent[];

function renderGroup() {
  return act(async () =>
    root.render(
      createElement(GroupRoomView, {
        bootstrap,
        roomId: "room",
        canSend: true,
        onChanged: vi.fn(),
      }),
    ),
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.mocked(api).mockReset();
  vi.mocked(write).mockReset();
  stubMatchMedia(false);
  currentEvents = [...baseEvents];
  vi.mocked(api).mockImplementation(async (path) =>
    path.includes("/log")
      ? { state, events: currentEvents, cursor: currentEvents.length, has_more: false }
      : state,
  );
  ({ container, root } = mountRoot());
});

// tests/setup-ui.ts unmounts React, flushes one frame, and restores real timers in afterEach.

describe("GroupChats ergonomics and thread navigation", () => {
  it("supports Copy with feedback and Quote inserting blockquote into the draft and focusing composer", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await renderGroup();
    const row = container.querySelector<HTMLElement>('article[data-event-id="e3"]')!;
    const copyBtn = row.querySelector<HTMLButtonElement>(".group-copy")!;
    await act(async () => copyBtn.click());
    expect(writeText).toHaveBeenCalledWith("North gate latch is secure now.");
    expect(copyBtn.getAttribute("aria-label")).toBe("Copied");
    expect(container.textContent).toContain("Copied");

    await act(async () => vi.advanceTimersByTimeAsync(2100));
    expect(copyBtn.getAttribute("aria-label")).toBe("Copy message");

    const quoteBtn = row.querySelector<HTMLButtonElement>(".group-quote")!;
    await act(async () => quoteBtn.click());
    await act(async () => vi.advanceTimersByTimeAsync(50));
    const field = container.querySelector<HTMLTextAreaElement>("#group-message")!;
    expect(field.value).toBe("> North gate latch is secure now.\n\n");
    expect(document.activeElement).toBe(field);
  });

  it("shows Jump to latest when scrolled up, counts unseen arrivals, and jumps back to latest", async () => {
    await renderGroup();
    const scroller = container.querySelector<HTMLElement>(".group-transcript")!;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 1200 },
      clientHeight: { configurable: true, value: 400 },
    });
    expect(container.querySelector(".jump-latest")).toBeNull();

    // Scroll up away from bottom.
    scroller.scrollTop = 100;
    await act(async () => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    const pill = container.querySelector<HTMLButtonElement>(".jump-latest")!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain("Jump to latest");

    // New message arrives while scrolled up -> unread count shows.
    currentEvents = [
      ...currentEvents,
      {
        event_id: "e4",
        seq: 4,
        kind: "message.member",
        actor: { kind: "member", id: "planner" },
        payload: { member_id: "planner", text: "Feed arrived.", thread_id: "t-feed" },
        created_at: 103,
      },
    ];
    await act(async () => vi.advanceTimersByTimeAsync(GROUP_FALLBACK_POLL_MS));
    expect(container.querySelector(".jump-latest")?.textContent).toContain("1 new message");

    // Click Jump to latest -> scrolls to bottom and hides pill.
    scroller.scrollTo = vi.fn(({ top }: ScrollToOptions) => {
      if (typeof top === "number") scroller.scrollTop = top;
    }) as unknown as typeof scroller.scrollTo;
    await act(async () => container.querySelector<HTMLButtonElement>(".jump-latest")!.click());
    expect(scroller.scrollTop).toBe(1200);
    expect(container.querySelector(".jump-latest")).toBeNull();
  });

  it("opens in-group Find via Cmd/Ctrl+F and Find button, steps matches, and closes on Escape", async () => {
    await renderGroup();
    const scrollSpy = vi.fn();
    for (const el of container.querySelectorAll<HTMLElement>("article[data-event-id]")) {
      el.scrollIntoView = scrollSpy;
    }

    // Open via Ctrl+F (non-Apple default in jsdom).
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    const findInput = container.querySelector<HTMLInputElement>(".group-find-bar input")!;
    expect(findInput).not.toBeNull();

    await typeInto(findInput, "gate");
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(container.querySelector(".group-find-bar .find-count")?.textContent).toBe("2 of 2");
    expect(container.querySelector('article[data-event-id="e3"]')?.hasAttribute("data-found")).toBe(
      true,
    );
    expect(scrollSpy).toHaveBeenCalled();

    // Enter steps to older match (e1).
    await act(async () => {
      findInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(container.querySelector(".group-find-bar .find-count")?.textContent).toBe("1 of 2");
    expect(container.querySelector('article[data-event-id="e1"]')?.hasAttribute("data-found")).toBe(
      true,
    );

    // Shift+Enter steps to newer match (e3).
    await act(async () => {
      findInput.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(container.querySelector(".group-find-bar .find-count")?.textContent).toBe("2 of 2");

    // Escape closes the find bar.
    await act(async () => {
      findInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector(".group-find-bar")).toBeNull();

    // Header Find button also opens Find.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '.group-heading-actions button[aria-label="Find in group chat"]',
        )!
        .click();
    });
    expect(container.querySelector(".group-find-bar")).not.toBeNull();
  });

  it("finds the words as they read on screen, across every thread", async () => {
    currentEvents = [
      {
        ...baseEvents[0]!,
        payload: { text: "Swap the north **gate** battery", thread_id: "t-gate" },
      },
      ...baseEvents.slice(1),
    ];
    await renderGroup();
    const press = (selector: string) =>
      act(async () => container.querySelector<HTMLElement>(selector)!.click());
    await press('button[aria-label="Find in group chat"]');
    const findInput = container.querySelector<HTMLInputElement>(".group-find-bar input")!;
    const count = () => container.querySelector(".group-find-bar .find-count")?.textContent;
    const search = async (query: string) => {
      await typeInto(findInput, query);
      await act(async () => vi.advanceTimersByTimeAsync(50));
    };

    await search("north gate battery");
    expect(count()).toBe("1 of 1");
    await search("**");
    expect(count()).toBe("No matches");

    // A filtered thread does not hide matches in the others.
    await search("");
    await press('article[data-event-id="e1"] .group-view-thread');
    expect(container.querySelector('article[data-event-id="e2"]')).toBeNull();
    await search("feed delivery");
    expect(count()).toBe("1 of 1");
    expect(container.querySelector('article[data-event-id="e2"]')).not.toBeNull();
  });

  it("scrolls to and highlights thread root on clicking thread context, and filters to a single thread", async () => {
    await renderGroup();
    const rootArticle = container.querySelector<HTMLElement>('article[data-event-id="e1"]')!;
    const scrollIntoView = vi.fn();
    rootArticle.scrollIntoView = scrollIntoView;

    const replyRow = container.querySelector<HTMLElement>('article[data-event-id="e3"]')!;
    const contextBtn = replyRow.querySelector<HTMLButtonElement>(".group-thread-context")!;
    expect(contextBtn.textContent).toBe("In thread with You: Check the north gate latch");

    await act(async () => contextBtn.click());
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(scrollIntoView).toHaveBeenCalled();
    expect(rootArticle.hasAttribute("data-found")).toBe(true);

    // Filter to thread via the pill.
    const filterBtn = replyRow.querySelector<HTMLButtonElement>(".group-thread-filter-pill")!;
    await act(async () => filterBtn.click());
    expect(container.querySelector(".group-thread-filter")?.textContent).toContain(
      "Showing thread",
    );
    expect(container.querySelector(".group-thread-filter")?.textContent).toContain(
      "Show all messages",
    );
    expect(
      [...container.querySelectorAll<HTMLElement>("article[data-event-id]")].map(
        (el) => el.dataset.eventId,
      ),
    ).toEqual(["e1", "e3"]);

    // Show all messages clears the filter.
    await click("Show all messages", container.querySelector<HTMLElement>(".group-thread-filter")!);
    expect(container.querySelector(".group-thread-filter")).toBeNull();
    expect(container.querySelectorAll("article[data-event-id]")).toHaveLength(3);
  });

  it("renders safe read-only Inline UI and event/email cards on assistant messages, but not on user or stateful cards", async () => {
    currentEvents = [
      {
        event_id: "u-inline",
        seq: 1,
        kind: "message.user",
        actor: { kind: "user", id: "one" },
        payload: {
          text: 'User attempt:\n\n```wildbots-html\n{"version":1,"title":"Injected","html":"<p>No</p>"}\n```',
          thread_id: "t1",
        },
        created_at: 200,
      },
      {
        event_id: "a-inline",
        seq: 2,
        kind: "message.member",
        actor: { kind: "member", id: "ranch" },
        payload: {
          member_id: "ranch",
          text: 'Status:\n\n```wildbots-html\n{"version":1,"title":"Gate summary","html":"<p>Latched</p>"}\n```',
          thread_id: "t1",
        },
        created_at: 201,
      },
      {
        event_id: "a-event",
        seq: 3,
        kind: "message.member",
        actor: { kind: "member", id: "planner" },
        payload: {
          member_id: "planner",
          text: 'Event:\n\n```agent-ui\n{"version":1,"cards":[{"id":"dinner","type":"event","title":"Team Dinner","start":"2026-10-03T18:00:00-05:00"}]}\n```',
          thread_id: "t1",
        },
        created_at: 202,
      },
      {
        event_id: "a-checklist",
        seq: 4,
        kind: "message.member",
        actor: { kind: "member", id: "planner" },
        payload: {
          member_id: "planner",
          text: 'List:\n\n```agent-ui\n{"version":1,"cards":[{"id":"c1","type":"checklist","title":"Chores","items":[{"id":"i1","text":"Latch gate"}]}]}\n```',
          thread_id: "t1",
        },
        created_at: 203,
      },
    ];
    await renderGroup();

    const userRow = container.querySelector<HTMLElement>('article[data-event-id="u-inline"]')!;
    expect(userRow.querySelector("iframe")).toBeNull();
    expect(userRow.querySelector(".markdown-code-block")).not.toBeNull();

    const assistantInline = container.querySelector<HTMLElement>(
      'article[data-event-id="a-inline"]',
    )!;
    expect(assistantInline.querySelector(".inline-ui")).not.toBeNull();

    const assistantEvent = container.querySelector<HTMLElement>(
      'article[data-event-id="a-event"]',
    )!;
    expect(assistantEvent.querySelector(".reply-card-event")).not.toBeNull();
    expect(assistantEvent.textContent).toContain("Team Dinner");

    // Stateful checklist card stays a code block in group chat (no /bots/... card-state calls).
    const assistantChecklist = container.querySelector<HTMLElement>(
      'article[data-event-id="a-checklist"]',
    )!;
    expect(assistantChecklist.querySelector(".reply-card-checklist")).toBeNull();
    expect(assistantChecklist.querySelector(".markdown-code-block")).not.toBeNull();
  });

  it("opens long group chats to the latest message across pages using one combined log request per page", async () => {
    const makeEvents = (count: number): GroupEvent[] =>
      Array.from({ length: count }, (_, index) => ({
        event_id: `ev-${index + 1}`,
        seq: index + 1,
        kind: index % 2 === 0 ? "message.user" : "message.member",
        actor: index % 2 === 0 ? { kind: "user", id: "one" } : { kind: "member", id: "ranch" },
        payload: {
          ...(index % 2 === 1 ? { member_id: "ranch" } : {}),
          text: `Message number ${index + 1}`,
          thread_id: "t-long",
        },
        created_at: 1000 + index,
      }));

    const all450 = makeEvents(450);
    vi.mocked(api).mockImplementation(async (path: string) => {
      const url = new URL(path, "http://test");
      expect(url.pathname).toBe("/groups/room/log");
      expect(url.searchParams.get("state")).toBe("1");
      const since = Number(url.searchParams.get("since") ?? "0");
      const slice = all450.slice(since, since + 200);
      return {
        state,
        events: slice,
        cursor: since + slice.length,
        has_more: since + slice.length < all450.length,
      };
    });

    await renderGroup();
    const paths = vi.mocked(api).mock.calls.map(([path]) => String(path));
    expect(paths).toEqual([
      "/groups/room/log?since=0&state=1",
      "/groups/room/log?since=200&state=1",
      "/groups/room/log?since=400&state=1",
    ]);
    expect(container.textContent).toContain("Message number 450");
    expect(container.querySelector(".group-more")).toBeNull();

    // Refreshing makes a single combined log request from the latest cursor.
    await act(async () => vi.advanceTimersByTimeAsync(GROUP_FALLBACK_POLL_MS));
    expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/groups/room/log?since=450&state=1");
  });

  it("caps opening pagination at five pages and keeps Load more messages for larger rooms", async () => {
    const all1200 = Array.from({ length: 1200 }, (_, index) => ({
      event_id: `big-${index + 1}`,
      seq: index + 1,
      kind: "message.member",
      actor: { kind: "member", id: "ranch" },
      payload: { member_id: "ranch", text: `Big message ${index + 1}`, thread_id: "t-big" },
      created_at: 2000 + index,
    }));

    vi.mocked(api).mockImplementation(async (path: string) => {
      const url = new URL(path, "http://test");
      const since = Number(url.searchParams.get("since") ?? "0");
      const slice = all1200.slice(since, since + 200);
      return {
        state,
        events: slice,
        cursor: since + slice.length,
        has_more: since + slice.length < all1200.length,
      };
    });

    await renderGroup();
    const paths = vi.mocked(api).mock.calls.map(([path]) => String(path));
    expect(paths).toEqual([
      "/groups/room/log?since=0&state=1",
      "/groups/room/log?since=200&state=1",
      "/groups/room/log?since=400&state=1",
      "/groups/room/log?since=600&state=1",
      "/groups/room/log?since=800&state=1",
    ]);
    expect(container.textContent).toContain("Big message 1000");
    expect(container.textContent).not.toContain("Big message 1001");
    expect(container.querySelector(".group-more")?.textContent).toContain("Load more messages");

    // Clicking Load more fetches one additional page.
    await act(async () => container.querySelector<HTMLButtonElement>(".group-more")!.click());
    expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/groups/room/log?since=1000&state=1");
    expect(container.textContent).toContain("Big message 1200");
    expect(container.querySelector(".group-more")).toBeNull();
  });

  it("keeps the first page and offers Load more messages when a later opening page fails", async () => {
    const page1: GroupEvent[] = [
      {
        event_id: "p1",
        seq: 200,
        kind: "message.member",
        actor: { kind: "member", id: "ranch" },
        payload: { member_id: "ranch", text: "Page one message", thread_id: "t-p" },
        created_at: 100,
      },
    ];
    let failSecond = true;
    vi.mocked(api).mockImplementation(async (path: string) => {
      const url = new URL(path, "http://test");
      const since = Number(url.searchParams.get("since") ?? "0");
      if (since === 0) return { state, events: page1, cursor: 200, has_more: true };
      if (failSecond) throw new Error("Page two timed out");
      return {
        state,
        events: [
          {
            event_id: "p2",
            seq: 201,
            kind: "message.member",
            actor: { kind: "member", id: "planner" },
            payload: { member_id: "planner", text: "Page two message", thread_id: "t-p" },
            created_at: 101,
          },
        ],
        cursor: 201,
        has_more: false,
      };
    });

    await renderGroup();
    expect(container.textContent).toContain("Page one message");
    expect(container.textContent).toContain("Page two timed out");
    expect(container.querySelector(".group-more")).not.toBeNull();

    failSecond = false;
    await act(async () => container.querySelector<HTMLButtonElement>(".group-more")!.click());
    expect(container.textContent).toContain("Page two message");
    expect(container.querySelector(".group-more")).toBeNull();
  });

  it("never mixes events when switching rooms during an in-flight multi-page load", async () => {
    const otherRoom = { ...room, room_id: "other", name: "Other room" };
    let resolveRoomPage2!: (value: unknown) => void;
    vi.mocked(api).mockImplementation(async (path: string) => {
      const url = new URL(path, "http://test");
      const since = Number(url.searchParams.get("since") ?? "0");
      if (url.pathname === "/groups/room/log") {
        if (since === 0) {
          return {
            state,
            events: [
              {
                event_id: "old-1",
                seq: 200,
                kind: "message.member",
                actor: { kind: "member", id: "ranch" },
                payload: { member_id: "ranch", text: "Old room message 1", thread_id: "t-old" },
                created_at: 10,
              },
            ],
            cursor: 200,
            has_more: true,
          };
        }
        return new Promise((resolve) => {
          resolveRoomPage2 = resolve;
        });
      }
      return {
        state: { room: otherRoom },
        events: [
          {
            event_id: "new-1",
            seq: 1,
            kind: "message.member",
            actor: { kind: "member", id: "planner" },
            payload: { member_id: "planner", text: "New room message", thread_id: "t-new" },
            created_at: 20,
          },
        ],
        cursor: 1,
        has_more: false,
      };
    });

    await renderGroup();
    expect(resolveRoomPage2).toBeDefined();

    await act(async () =>
      root.render(
        createElement(GroupRoomView, {
          bootstrap,
          roomId: "other",
          canSend: true,
          onChanged: vi.fn(),
        }),
      ),
    );
    expect(container.textContent).toContain("New room message");
    expect(container.textContent).not.toContain("Old room message");

    await act(async () =>
      resolveRoomPage2({
        state,
        events: [
          {
            event_id: "old-2",
            seq: 201,
            kind: "message.member",
            actor: { kind: "member", id: "ranch" },
            payload: { member_id: "ranch", text: "Old room message 2", thread_id: "t-old" },
            created_at: 11,
          },
        ],
        cursor: 201,
        has_more: false,
      }),
    );
    expect(container.textContent).toContain("New room message");
    expect(container.textContent).not.toContain("Old room message 1");
    expect(container.textContent).not.toContain("Old room message 2");
  });

  it("announces new replies after initial load through one polite status region", async () => {
    currentEvents = [
      ...baseEvents,
      {
        event_id: "n1",
        seq: 4,
        kind: "room.notice",
        actor: { kind: "system", id: "room-control" },
        payload: { text: "Planner joined the group." },
        created_at: 103,
      },
    ];
    await renderGroup();

    const statusRegion = () =>
      container.querySelector<HTMLElement>('.group-panel > [role="status"]')!;
    // Initial load does not announce old messages, and historical notices are not live regions.
    expect(statusRegion().textContent).toBe("");
    expect(container.querySelector(".group-notice")?.getAttribute("role")).toBeNull();

    // A batch with new assistant replies announces once through the single polite region.
    currentEvents = [
      ...currentEvents,
      {
        event_id: "e5",
        seq: 5,
        kind: "message.member",
        actor: { kind: "member", id: "planner" },
        payload: { member_id: "planner", text: "Schedule updated.", thread_id: "t-feed" },
        created_at: 104,
      },
      {
        event_id: "e6",
        seq: 6,
        kind: "message.member",
        actor: { kind: "member", id: "ranch" },
        payload: { member_id: "ranch", text: "Confirmed.", thread_id: "t-feed" },
        created_at: 105,
      },
    ];
    await act(async () => vi.advanceTimersByTimeAsync(GROUP_FALLBACK_POLL_MS));
    expect(statusRegion().textContent).toBe("Planner and Ranch hand replied");

    // What the room itself reports, such as a failed turn, is read out as well.
    currentEvents = [
      ...currentEvents,
      {
        event_id: "n2",
        seq: 7,
        kind: "room.notice",
        actor: { kind: "system", id: "room-control" },
        payload: { text: "Planner couldn't answer." },
        created_at: 106,
      },
    ];
    await act(async () => vi.advanceTimersByTimeAsync(GROUP_FALLBACK_POLL_MS));
    expect(statusRegion().textContent).toBe("Planner couldn't answer.");
  });

  it("still sends with an in-memory requestId when localStorage refuses writes", async () => {
    await renderGroup();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    try {
      const field = container.querySelector<HTMLTextAreaElement>("#group-message")!;
      await typeInto(field, "Check the east fence");
      vi.mocked(write).mockRejectedValueOnce(new Error("Temporary drop"));
      await act(async () => field.form!.requestSubmit());

      expect(write).toHaveBeenCalledTimes(1);
      const firstBody = vi.mocked(write).mock.calls[0]![1] as {
        requestId: string;
        text: string;
      };
      expect(firstBody.text).toBe("Check the east fence");
      expect(firstBody.requestId).toBeTruthy();

      // Retry reuses the same in-memory requestId and succeeds without storage.
      vi.mocked(write).mockResolvedValueOnce({ accepted: true });
      await click("Retry same saved message", container);
      expect(write).toHaveBeenCalledTimes(2);
      expect(vi.mocked(write).mock.calls[1]![1]).toMatchObject({
        requestId: firstBody.requestId,
        text: "Check the east fence",
      });
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("WEB-01: does not let a stale send completion erase a newer discarded-and-edited draft", async () => {
    let resolveFirst!: (value: unknown) => void;
    vi.mocked(write).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    await renderGroup();
    const field = () => container.querySelector<HTMLTextAreaElement>("#group-message")!;
    await typeInto(field(), "first");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await act(async () => field().form!.requestSubmit());
    expect(write).toHaveBeenCalledTimes(1);

    // Leave and reopen while first send is still in flight, discard and type "second".
    await act(async () => root.render(createElement("div")));
    await renderGroup();
    await click("Discard & edit", container);
    await typeInto(field(), "second");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(field().value).toBe("second");

    // Late completion of first send must leave both live and stored "second" intact.
    await act(async () => resolveFirst({ accepted: true }));
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(field().value).toBe("second");

    // Reopening the room still restores "second".
    await act(async () => root.render(createElement("div")));
    await renderGroup();
    expect(field().value).toBe("second");
  });

  it("WEB-01: keeps a newer draft with the exact same text typed after Discard & edit", async () => {
    let resolveFirst!: (value: unknown) => void;
    vi.mocked(write).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    await renderGroup();
    const field = () => container.querySelector<HTMLTextAreaElement>("#group-message")!;
    await typeInto(field(), "same words");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await act(async () => field().form!.requestSubmit());

    await act(async () => root.render(createElement("div")));
    await renderGroup();
    await click("Discard & edit", container);
    await typeInto(field(), "same words");
    await act(async () => vi.advanceTimersByTimeAsync(300));

    await act(async () => resolveFirst({ accepted: true }));
    await act(async () => root.render(createElement("div")));
    await renderGroup();
    expect(field().value).toBe("same words");
  });

  it("WEB-12: posts a fresh threadId after clicking New topic even while a thread filter is active", async () => {
    vi.mocked(write).mockResolvedValue({ accepted: true });
    await renderGroup();
    const row = container.querySelector<HTMLElement>('article[data-event-id="e3"]')!;
    await act(async () =>
      row.querySelector<HTMLButtonElement>(".group-thread-filter-pill")!.click(),
    );
    expect(container.querySelector(".group-thread-filter")).not.toBeNull();

    await act(async () => row.querySelector<HTMLButtonElement>(".group-reply")!.click());
    expect(container.querySelector(".group-thread")?.textContent).toContain("Replying in thread");
    await click("New topic", container);
    expect(container.querySelector(".group-thread")).toBeNull();

    const field = container.querySelector<HTMLTextAreaElement>("#group-message")!;
    await typeInto(field, "Fresh topic");
    await act(async () => field.form!.requestSubmit());
    expect(write).toHaveBeenCalledTimes(1);
    const body = vi.mocked(write).mock.calls[0]![1] as { threadId: string; text: string };
    expect(body.text).toBe("Fresh topic");
    expect(body.threadId).not.toBe("t-gate");
    expect(body.threadId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("WEB-13: persists reply thread across remount, reads legacy strings, and surfaces unavailable threads", async () => {
    vi.mocked(write).mockResolvedValue({ accepted: true });
    await renderGroup();
    const row = container.querySelector<HTMLElement>('article[data-event-id="e3"]')!;
    await act(async () => row.querySelector<HTMLButtonElement>(".group-reply")!.click());
    await typeInto(container.querySelector<HTMLTextAreaElement>("#group-message")!, "gate details");
    await act(async () => vi.advanceTimersByTimeAsync(300));

    // Leave and reopen the room: both draft text and thread target are restored.
    await act(async () => root.render(createElement("div")));
    await renderGroup();
    expect(container.querySelector<HTMLTextAreaElement>("#group-message")!.value).toBe(
      "gate details",
    );
    expect(container.querySelector(".group-thread")?.textContent).toContain("Replying in thread");

    // Cancelling reply updates storage so reopening does not resurrect t-gate.
    await click("New topic", container);
    await act(async () => root.render(createElement("div")));
    await renderGroup();
    expect(container.querySelector(".group-thread")).toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>("#group-message")!.value).toBe(
      "gate details",
    );

    // Restoring a draft targeting a thread that no longer exists surfaces a warning and disables sending.
    localStorage.setItem(
      "agent-interface:group-send:one:room:draft",
      JSON.stringify({ text: "lost thread note", rev: "rev-old", threadId: "t-deleted" }),
    );
    await act(async () => root.render(createElement("div")));
    await renderGroup();
    expect(container.querySelector(".group-thread")?.textContent).toContain("unavailable");
    expect(container.querySelector<HTMLButtonElement>(".send-button")!.disabled).toBe(true);
    await click("New topic", container);
    expect(container.querySelector<HTMLButtonElement>(".send-button")!.disabled).toBe(false);

    // Legacy plain JSON string drafts still restore cleanly.
    localStorage.setItem(
      "agent-interface:group-send:one:room:draft",
      JSON.stringify("legacy draft text"),
    );
    await act(async () => root.render(createElement("div")));
    await renderGroup();
    expect(container.querySelector<HTMLTextAreaElement>("#group-message")!.value).toBe(
      "legacy draft text",
    );
  });

  it("does not restore an unsent new topic threadId on Discard & edit and lets a new Send succeed", async () => {
    vi.mocked(write).mockRejectedValueOnce(new Error("Offline"));
    await renderGroup();
    const field = () => container.querySelector<HTMLTextAreaElement>("#group-message")!;
    await typeInto(field(), "Brand new topic");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await act(async () => field().form!.requestSubmit());
    const failedThreadId = (vi.mocked(write).mock.calls[0]![1] as { threadId: string }).threadId;

    // Reload room with the failed pending new topic, then discard & edit.
    await act(async () => root.render(createElement("div")));
    await renderGroup();
    await click("Discard & edit", container);
    expect(container.querySelector(".group-thread")).toBeNull();
    expect(field().value).toBe("Brand new topic");
    expect(container.querySelector<HTMLButtonElement>(".send-button")!.disabled).toBe(false);
    expect(
      JSON.parse(localStorage.getItem("agent-interface:group-send:one:room:draft") || "{}")
        .threadId,
    ).toBeUndefined();

    // Sending again works with a fresh threadId.
    vi.mocked(write).mockResolvedValueOnce({ accepted: true });
    await act(async () => field().form!.requestSubmit());
    expect(write).toHaveBeenCalledTimes(2);
    const resentBody = vi.mocked(write).mock.calls[1]![1] as { threadId: string; text: string };
    expect(resentBody.text).toBe("Brand new topic");
    expect(resentBody.threadId).not.toBe(failedThreadId);
    expect(resentBody.threadId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("restores the thread target on Discard & edit when discarding a failed reply", async () => {
    vi.mocked(write).mockRejectedValueOnce(new Error("Offline"));
    await renderGroup();
    const row = container.querySelector<HTMLElement>('article[data-event-id="e3"]')!;
    await act(async () => row.querySelector<HTMLButtonElement>(".group-reply")!.click());
    await typeInto(container.querySelector<HTMLTextAreaElement>("#group-message")!, "Reply text");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await act(async () =>
      container.querySelector<HTMLTextAreaElement>("#group-message")!.form!.requestSubmit(),
    );

    await act(async () => root.render(createElement("div")));
    await renderGroup();
    await click("Discard & edit", container);
    expect(container.querySelector(".group-thread")?.textContent).toContain("Replying in thread");
    expect(container.querySelector<HTMLTextAreaElement>("#group-message")!.value).toBe(
      "Reply text",
    );
    expect(
      JSON.parse(localStorage.getItem("agent-interface:group-send:one:room:draft") || "{}"),
    ).toMatchObject({ threadId: "t-gate", replyToId: "e3" });

    vi.mocked(write).mockResolvedValueOnce({ accepted: true });
    await act(async () =>
      container.querySelector<HTMLTextAreaElement>("#group-message")!.form!.requestSubmit(),
    );
    expect(vi.mocked(write).mock.calls[1]![1]).toMatchObject({
      threadId: "t-gate",
      text: "Reply text",
    });
  });
});
