// @vitest-environment jsdom
import { act, createElement as h, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { CommandPalette } from "../src/app/CommandPalette";
import { FindBar } from "../src/app/FindBar";
import { matchRanges, matchStaticRanges, shownMessages } from "../src/app/find-ranges";
import { request } from "../src/client-api";
import { defaultPreferences, type Bootstrap } from "../src/shared/types";
import type { SavedConversation } from "../src/app/storage";
import { advance, mountRoot, stubMatchMedia, typeInto } from "./ui-harness";

vi.mock("../src/client-api", async (original) => ({
  ...(await original<typeof import("../src/client-api")>()),
  request: vi.fn(),
}));

const key = (element: Element, key: string, options: KeyboardEventInit = {}) =>
  act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...options }));
  });

it("navigates the palette, selects a command and restores focus", async () => {
  stubMatchMedia();
  const select = vi.fn();
  const boot = {
    preferences: defaultPreferences,
    bots: [
      { id: "one", name: "One", activity: "idle" },
      { id: "two", name: "Two", activity: "idle" },
    ],
  } as Bootstrap;
  function Host() {
    const [open, setOpen] = useState(false);
    return h(
      "div",
      null,
      h("button", { onClick: () => setOpen(true) }, "Open palette"),
      open &&
        h(CommandPalette, {
          boot,
          botId: "one",
          readThrough: {},
          connectionLost: false,
          onClose: () => setOpen(false),
          onSelectBot: select,
          onView: () => {},
          onSearch: () => {},
          onSettings: () => {},
          onUsage: () => {},
          onNewBot: () => {},
          onTheme: () => {},
          onShortcuts: () => {},
        }),
    );
  }
  const mount = mountRoot();
  await mount.render(h(Host));
  const opener = mount.container.querySelector("button")!;
  opener.focus();
  await act(async () => opener.click());
  let input = mount.container.querySelector<HTMLInputElement>("[role=combobox]")!;
  expect(document.activeElement).toBe(input);
  await key(input, "ArrowDown");
  expect(mount.container.querySelector("[role=option][aria-selected=true]")?.textContent).toContain(
    "Two",
  );
  await key(input, "Enter");
  expect(select).toHaveBeenCalledWith("two");
  expect(mount.container.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
  await act(async () => opener.click());
  input = mount.container.querySelector<HTMLInputElement>("[role=combobox]")!;
  await key(input, "k", { ctrlKey: true });
  expect(mount.container.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
  await act(async () => opener.click());
  await act(async () => {
    mount.container
      .querySelector("dialog")!
      .dispatchEvent(new Event("cancel", { bubbles: false, cancelable: true }));
  });
  expect(mount.container.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("finds loaded messages and navigates older and newer matches with Enter", async () => {
  vi.useFakeTimers();
  const scroll = document.createElement("div");
  scroll.innerHTML =
    '<article data-message-id="a"><div class="message-text">Fence one</div></article><article data-message-id="b"><div class="message-text">Fence two</div></article><article data-message-id="c"><div class="message-text">Fence three</div></article>';
  document.body.append(scroll);
  const open = vi.fn(),
    close = vi.fn();
  const mount = mountRoot();
  await mount.render(
    h(FindBar, {
      botId: "one",
      conversation: null,
      scroll: { current: scroll },
      openMessage: open,
      onClose: close,
    }),
  );
  const input = mount.container.querySelector<HTMLInputElement>("input")!;
  expect(document.activeElement).toBe(input);
  await typeInto(input, "fence");
  expect(mount.container.querySelector("[role=status]")?.textContent).toBe("3 of 3");
  // Enter walks older, Shift+Enter walks newer; three matches make the direction observable.
  await key(input, "Enter");
  await key(input, "Enter");
  await key(input, "Enter", { shiftKey: true });
  // Explicit navigation passes scroll=true; the effect that reveals the current match passes false.
  expect(open.mock.calls.filter((call) => call[1] === true).map((call) => call[0])).toEqual([
    "b",
    "a",
    "b",
  ]);
  await key(input, "Escape");
  expect(close).toHaveBeenCalledOnce();
});

describe("find ranges", () => {
  it("uses the original Unicode query for the count, current highlight and scroll target", async () => {
    vi.useFakeTimers();
    const scroll = document.createElement("div");
    scroll.innerHTML =
      '<article data-message-id="a"><div class="message-text">İzmir and İzmir</div></article>';
    document.body.append(scroll);
    const registry = new Map<string, Set<AbstractRange>>();
    vi.stubGlobal("CSS", { escape: CSS.escape, highlights: registry });
    vi.stubGlobal(
      "Highlight",
      class extends Set<AbstractRange> {
        constructor(...ranges: AbstractRange[]) {
          super(ranges);
        }
      },
    );
    const mount = mountRoot();
    const open = vi.fn();
    await mount.render(
      h(FindBar, {
        botId: "one",
        conversation: null,
        scroll: { current: scroll },
        openMessage: open,
        onClose: vi.fn(),
      }),
    );
    const input = mount.container.querySelector<HTMLInputElement>("input")!;
    await typeInto(input, "İzmir");
    expect(mount.container.querySelector("[role=status]")?.textContent).toBe("2 of 2");
    expect([...registry.get("find-match")!].map((range) => range.startOffset)).toEqual([0, 10]);
    expect([...registry.get("find-current")!][0].startOffset).toBe(10);
    expect(open).toHaveBeenLastCalledWith("a", false, "İzmir", 1);
    await key(input, "Enter");
    expect([...registry.get("find-current")!][0].startOffset).toBe(0);
  });

  it("keeps a selected history match through page arrival and the delayed transcript scan", async () => {
    vi.useFakeTimers();
    const scroll = document.createElement("div");
    document.body.append(scroll);
    const older = { id: "old", role: "assistant", text: "Barn then barn" } as const;
    const newer = { id: "new", role: "assistant", text: "Barn today" } as const;
    vi.mocked(request)
      .mockReset()
      .mockResolvedValueOnce({
        hits: [{ botId: "one", sessionId: "session", messageId: older.id, text: older.text }],
      } as never);
    const mount = mountRoot();
    const open = vi.fn();
    const renderPage = (messages: SavedConversation["messages"]) => {
      scroll.innerHTML = messages
        .map(
          (message) =>
            `<article data-message-id="${message.id}"><div class="message-text">${message.text}</div></article>`,
        )
        .join("");
      return mount.render(
        h(FindBar, {
          botId: "one",
          scroll: { current: scroll },
          openMessage: open,
          onClose: vi.fn(),
          conversation: {
            botId: "one",
            sessionId: "session",
            messages,
            files: [],
            activity: { state: "idle" },
            draft: null,
            readPosition: null,
          },
        }),
      );
    };
    const status = () => mount.container.querySelector("[role=status]")?.textContent;
    await renderPage([newer]);
    const input = mount.container.querySelector<HTMLInputElement>("input")!;
    await typeInto(input, "barn");
    await advance(350);
    expect(status()).toBe("2 of 2");
    await key(input, "Enter");
    expect(open).toHaveBeenLastCalledWith("old", true, "barn", undefined);
    open.mockClear();
    await renderPage([newer]);
    await renderPage([older, newer]);
    expect(status()).toBe("1 of 2");
    await advance(260);
    expect(status()).toBe("1 of 3");
    expect(open.mock.calls).toEqual([["old", false, "barn", 0]]);
    await key(input, "Enter", { shiftKey: true });
    expect(status()).toBe("2 of 3");
    expect(open).toHaveBeenLastCalledWith("old", false, "barn", 1);
  });

  it("finds case-insensitive, non-overlapping ranges within readable text nodes", () => {
    const container = document.createElement("div");
    container.innerHTML = `<article data-message-id="one"><div class="message-text">BanAna BANANA <b>banana</b></div><div>banana outside</div></article>
    <article data-message-id="two"><div class="message-markdown">Other</div></article>`;
    expect(shownMessages(container)).toEqual([
      { id: "one", text: "BanAna BANANA banana" },
      { id: "two", text: "Other" },
    ]);
    const item = container.querySelector("article")!;
    const ranges = matchRanges(item, "ana");
    expect(ranges.map((range) => [range.toString(), range.startOffset, range.endOffset])).toEqual([
      ["anA", 1, 4],
      ["ANA", 8, 11],
      ["ana", 1, 4],
    ]);
    expect(matchRanges(item, "missing")).toEqual([]);
  });

  it("returns no ranges for an empty needle instead of looping", () => {
    const item = document.createElement("article");
    item.innerHTML = `<div class="message-text">anything</div>`;
    expect(matchRanges(item, "")).toEqual([]);
    expect(matchStaticRanges(item, "")).toEqual([]);
  });

  it("coalesces rapid conversation updates into one scan and rebuilds static highlights from current nodes", async () => {
    vi.useFakeTimers();
    const scroll = document.createElement("div");
    scroll.innerHTML =
      '<article data-message-id="m1"><div class="message-text">North latch ok</div></article><article data-message-id="m2"><div class="message-text">Checking...</div></article>';
    document.body.append(scroll);

    class FakeStaticRange {
      startContainer: Node;
      startOffset: number;
      endContainer: Node;
      endOffset: number;
      collapsed: boolean;
      constructor(init: StaticRangeInit) {
        this.startContainer = init.startContainer;
        this.startOffset = init.startOffset;
        this.endContainer = init.endContainer;
        this.endOffset = init.endOffset;
        this.collapsed =
          init.startContainer === init.endContainer && init.startOffset === init.endOffset;
      }
    }
    class FakeHighlight extends Set<AbstractRange> {
      constructor(...ranges: AbstractRange[]) {
        super(ranges);
      }
    }
    const registry = new Map<string, FakeHighlight>();
    const originalCss = globalThis.CSS;
    vi.stubGlobal("StaticRange", FakeStaticRange);
    vi.stubGlobal("Highlight", FakeHighlight);
    vi.stubGlobal("CSS", {
      escape: originalCss?.escape?.bind(originalCss) ?? ((s: string) => s),
      highlights: registry,
    });

    const makeConvo = (text: string): SavedConversation => ({
      botId: "one",
      messages: [
        { id: "m1", role: "assistant", text: "North latch ok" },
        { id: "m2", role: "assistant", text },
      ],
      files: [],
      activity: { state: "thinking", runId: "r1" },
      draft: null,
      readPosition: null,
    });

    const mount = mountRoot();
    await mount.render(
      h(FindBar, {
        botId: "one",
        conversation: makeConvo("Checking..."),
        scroll: { current: scroll },
        openMessage: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    const input = mount.container.querySelector<HTMLInputElement>("input")!;
    await typeInto(input, "latch");
    expect(mount.container.querySelector("[role=status]")?.textContent).toBe("1 of 1");
    const firstRanges = [...(registry.get("find-match") ?? [])];
    expect(firstRanges).toHaveLength(1);
    expect(firstRanges[0]).toBeInstanceOf(FakeStaticRange);

    const querySpy = vi.spyOn(scroll, "querySelectorAll");
    // Fire ten conversation updates inside 250 ms; only the final update contains "latch" in m2,
    // and m1's text node is also replaced to verify highlights rebuild from fresh nodes.
    for (let i = 1; i <= 10; i++) {
      const m2Text = i === 10 ? "South latch tightened" : `Streaming chunk ${i}`;
      scroll.querySelector('[data-message-id="m1"] .message-text')!.textContent = `North latch ok`;
      scroll.querySelector('[data-message-id="m2"] .message-text')!.textContent = m2Text;
      await mount.render(
        h(FindBar, {
          botId: "one",
          conversation: makeConvo(m2Text),
          scroll: { current: scroll },
          openMessage: vi.fn(),
          onClose: vi.fn(),
        }),
      );
      await advance(20);
    }
    // Still inside the 250 ms window: no rescan has run yet.
    expect(querySpy).not.toHaveBeenCalled();

    // Advance past 250 ms: exactly one trailing scan runs, counting the match in the final text
    // and rebuilding highlights against the current text nodes.
    await advance(60);
    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(mount.container.querySelector("[role=status]")?.textContent).toBe("1 of 2");
    const m1CurrentTextNode = scroll.querySelector(
      '[data-message-id="m1"] .message-text',
    )!.firstChild;
    const m2CurrentTextNode = scroll.querySelector(
      '[data-message-id="m2"] .message-text',
    )!.firstChild;
    const rebuiltRanges = [...(registry.get("find-match") ?? [])];
    expect(rebuiltRanges).toHaveLength(2);
    expect(rebuiltRanges.map((r) => r.startContainer)).toEqual([
      m1CurrentTextNode,
      m2CurrentTextNode,
    ]);
  });

  it("retries a failed first history search and disables Retry while loading", async () => {
    vi.useFakeTimers();
    const scroll = document.createElement("div");
    scroll.innerHTML =
      '<article data-message-id="m1"><div class="message-text">Nothing here</div></article>';
    document.body.append(scroll);

    let resolveRetry!: (value: unknown) => void;
    vi.mocked(request)
      .mockReset()
      .mockRejectedValueOnce(new Error("Temporary outage"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRetry = resolve;
          }) as never,
      );

    const convo: SavedConversation = {
      botId: "one",
      sessionId: "sess-1",
      messages: [{ id: "m1", role: "assistant", text: "Nothing here" }],
      files: [],
      activity: { state: "idle" },
      draft: null,
      readPosition: null,
    };
    const mount = mountRoot();
    await mount.render(
      h(FindBar, {
        botId: "one",
        conversation: convo,
        scroll: { current: scroll },
        openMessage: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    const input = mount.container.querySelector<HTMLInputElement>("input")!;
    await typeInto(input, "barn");
    await advance(350);

    expect(mount.container.querySelector("[role=status]")?.textContent).toBe(
      "0 loaded · older history unavailable",
    );
    const retry = mount.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Retry searching older messages"]',
    )!;
    expect(retry).not.toBeNull();
    expect(retry.textContent).toBe("Retry");
    expect(retry.disabled).toBe(false);

    await act(async () => retry.click());
    expect(
      mount.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Retry searching older messages"]',
      )?.disabled,
    ).toBe(true);

    await act(async () =>
      resolveRetry({
        hits: [
          {
            botId: "one",
            botName: "One",
            sessionId: "sess-1",
            messageId: "old-1",
            text: "Barn door locked",
            snippet: "Barn door locked",
          },
        ],
      }),
    );
    expect(mount.container.querySelector("[role=status]")?.textContent).toBe("1 of 1");
    expect(
      mount.container.querySelector('button[aria-label="Retry searching older messages"]'),
    ).toBeNull();
  });

  it("retries a failed second history page while keeping the first page matches", async () => {
    vi.useFakeTimers();
    const scroll = document.createElement("div");
    document.body.append(scroll);

    vi.mocked(request)
      .mockReset()
      .mockResolvedValueOnce({
        hits: [
          {
            botId: "one",
            botName: "One",
            sessionId: "sess-1",
            messageId: "old-1",
            text: "Barn one",
            snippet: "Barn one",
          },
        ],
        nextCursor: "page-2",
      } as never)
      .mockRejectedValueOnce(new Error("Page 2 failed"))
      .mockResolvedValueOnce({
        hits: [
          {
            botId: "one",
            botName: "One",
            sessionId: "sess-1",
            messageId: "old-2",
            text: "Barn two",
            snippet: "Barn two",
          },
        ],
      } as never);

    const convo: SavedConversation = {
      botId: "one",
      sessionId: "sess-1",
      messages: [],
      files: [],
      activity: { state: "idle" },
      draft: null,
      readPosition: null,
    };
    const mount = mountRoot();
    await mount.render(
      h(FindBar, {
        botId: "one",
        conversation: convo,
        scroll: { current: scroll },
        openMessage: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    const input = mount.container.querySelector<HTMLInputElement>("input")!;
    await typeInto(input, "barn");
    await advance(350);
    expect(mount.container.querySelector("[role=status]")?.textContent).toBe("1 of 1");

    const more = mount.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Load older matches"]',
    )!;
    await act(async () => more.click());
    expect(mount.container.querySelector("[role=status]")?.textContent).toBe(
      "1 of 1 (loaded only)",
    );

    const retry = mount.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Retry searching older messages"]',
    )!;
    expect(retry).not.toBeNull();
    await act(async () => retry.click());
    expect(mount.container.querySelector("[role=status]")?.textContent).toBe("1 of 2");
    expect(vi.mocked(request).mock.calls[2]?.[1]).toMatchObject({
      query: { q: "barn", botId: "one", cursor: "page-2" },
    });
  });
});

it("steps through repeated occurrences in the same reply and restores collapsed code", async () => {
  vi.useFakeTimers();
  const scroll = document.createElement("div");
  scroll.innerHTML =
    '<article data-message-id="a"><div class="message-markdown">Fence one<div class="markdown-code-body is-collapsed"><pre><code><span>Fe</span>nce two</code></pre></div></div></article>';
  document.body.append(scroll);
  const open = vi.fn();
  const mount = mountRoot();
  await mount.render(
    h(FindBar, {
      botId: "one",
      conversation: null,
      scroll: { current: scroll },
      openMessage: open,
      onClose: vi.fn(),
    }),
  );
  const input = mount.container.querySelector<HTMLInputElement>("input")!;
  await typeInto(input, "fence");
  expect(mount.container.querySelector("[role=status]")?.textContent).toBe("2 of 2");
  expect(open).toHaveBeenCalledWith("a", false, "fence", 1);
  const code = scroll.querySelector(".markdown-code-body")!;
  expect(code.hasAttribute("data-find-expanded")).toBe(true);
  expect(matchRanges(scroll.querySelector("article")!, "fence").map((r) => r.toString())).toEqual([
    "Fence",
    "Fence",
  ]);
  await key(input, "Enter");
  expect(mount.container.querySelector("[role=status]")?.textContent).toBe("1 of 2");
  expect(open).toHaveBeenCalledWith("a", true, "fence", 0);
  expect(code.hasAttribute("data-find-expanded")).toBe(false);
});
