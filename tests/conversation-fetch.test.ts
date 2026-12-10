// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { earlierState, initialFetchState, transitionFetch } from "../src/app/conversation-fetch";
import { firstQuery, pageQuery } from "../src/app/conversation-page";
import { useConversation } from "../src/app/use-conversation";
import { cachedResponse, openManagedStream, request } from "../src/client-api";
import { HISTORY_PAGE_TURNS } from "../src/shared/history";
import type { SavedConversation } from "../src/app/storage";
import { mountRoot } from "./ui-harness";

vi.mock("../src/client-api", async (original) => ({
  ...(await original<typeof import("../src/client-api")>()),
  request: vi.fn(),
  cachedResponse: vi.fn(),
  openManagedStream: vi.fn(() => ({ close: vi.fn(), rebind: vi.fn() })),
}));

const page = (
  messages: SavedConversation["messages"],
  extra: Partial<SavedConversation> = {},
): SavedConversation => ({
  botId: "ranch",
  messages,
  files: [],
  activity: { state: "idle" },
  draft: null,
  readPosition: null,
  earlier: 10,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(cachedResponse).mockReturnValue(undefined);
  vi.mocked(openManagedStream).mockImplementation(
    () =>
      ({
        close: vi.fn(),
        rebind: vi.fn(),
      }) as never,
  );
});

describe("conversation fetch reducer", () => {
  it("runs initial latest query and records window start", () => {
    let state = initialFetchState({});
    expect(earlierState(state)).toEqual({ loading: false, failed: false });

    state = transitionFetch(state, { type: "begin", scrollMode: "follow" });
    expect(state.active?.query).toEqual(firstQuery);
    expect(state.queued).toBeNull();

    state = transitionFetch(state, { type: "complete_full_ok", firstMessageId: "m10" });
    expect(state.active).toBeNull();
    expect(state.start).toBe("m10");
  });

  it("Race A: request_anchor supersedes an in-flight earlier load without re-arming earlier into before: msgId", () => {
    let state = initialFetchState({});
    state = transitionFetch(state, { type: "begin", scrollMode: "follow" });
    state = transitionFetch(state, { type: "complete_full_ok", firstMessageId: "m10" });

    // Start loading earlier page before m10
    state = transitionFetch(state, { type: "request_earlier" });
    expect(earlierState(state)).toEqual({ loading: true, failed: false });
    state = transitionFetch(state, { type: "begin", scrollMode: "free" });
    expect(state.active?.query).toEqual(pageQuery({ before: "m10", turns: HISTORY_PAGE_TURNS }));

    // Anchor jump to m2 arrives mid-flight
    state = transitionFetch(state, { type: "request_anchor", messageId: "m2" });
    expect(state.navigation).toBe(1);
    expect(state.queued).toEqual({ kind: "anchor", messageId: "m2", navigation: 1 });
    // Superseded earlier load immediately stops reporting loading
    expect(earlierState(state)).toEqual({ loading: false, failed: false });

    // In-flight earlier load resolves and is superseded
    state = transitionFetch(state, { type: "complete_superseded" });
    expect(state.active).toBeNull();
    expect(state.queued).toEqual({ kind: "anchor", messageId: "m2", navigation: 1 });

    // Follow-up fetch uses { start: "m2" }, never { before: "m2" }
    state = transitionFetch(state, { type: "begin", scrollMode: "free" });
    expect(state.active?.query).toEqual(pageQuery({ start: "m2" }));
    expect(state.active?.intent.kind).toBe("anchor");

    state = transitionFetch(state, { type: "complete_full_ok", firstMessageId: "m2" });
    expect(earlierState(state)).toEqual({ loading: false, failed: false });
  });

  it("Race B: cached_slid during an earlier load follows up cleanly and clears earlier.loading", () => {
    let state = initialFetchState({ cachedStart: "m10" });
    // Suppose initial load failed so start is still undefined
    state = transitionFetch(state, { type: "begin", scrollMode: "follow" });
    state = transitionFetch(state, { type: "complete_failed" });
    expect(state.start).toBeUndefined();

    // User triggers earlier load while following (fromStart === false)
    state = transitionFetch(state, { type: "request_earlier" });
    state = transitionFetch(state, { type: "begin", scrollMode: "follow" });
    expect(state.active?.fromStart).toBe(false);
    expect(state.active?.query).toEqual(pageQuery({ turns: HISTORY_PAGE_TURNS * 2 }));
    expect(earlierState(state)).toEqual({ loading: true, failed: false });

    // User scrolled to free while request was in flight and response slid past cachedStart
    state = transitionFetch(state, { type: "complete_cached_slid" });
    expect(state.start).toBe("m10");
    expect(state.queued).toEqual({ kind: "earlier", whole: true });
    expect(earlierState(state)).toEqual({ loading: true, failed: false });

    // Follow-up fetches whole page starting at cachedStart and settles earlier.loading to false
    state = transitionFetch(state, { type: "begin", scrollMode: "free" });
    expect(state.active?.query).toEqual(pageQuery({ start: "m10", turns: HISTORY_PAGE_TURNS }));

    state = transitionFetch(state, { type: "complete_full_ok", firstMessageId: "m0" });
    expect(earlierState(state)).toEqual({ loading: false, failed: false });
  });

  it("stops all further requests after assistant_not_found (complete_gone)", () => {
    let state = initialFetchState({});
    state = transitionFetch(state, { type: "begin", scrollMode: "follow" });
    state = transitionFetch(state, { type: "complete_gone" });
    expect(state.gone).toBe(true);
    expect(transitionFetch(state, { type: "request_latest" })).toBe(state);
    expect(transitionFetch(state, { type: "request_earlier" })).toBe(state);
    expect(transitionFetch(state, { type: "request_anchor", messageId: "m1" })).toBe(state);
  });
});

describe("useConversation pagination and anchor races", () => {
  it("Race A: openMessage(msgId) mid-earlier-load queries { start: msgId } instead of { before: msgId }", async () => {
    const queries: unknown[] = [];
    const resolvers: Array<(value: SavedConversation) => void> = [];
    vi.mocked(request).mockImplementation((route, options) => {
      if (route === "GET /bots/:id/conversation") {
        queries.push(options?.query);
        return new Promise<SavedConversation>((resolve) => {
          resolvers.push(resolve);
        }) as never;
      }
      return Promise.resolve({}) as never;
    });

    let hook!: ReturnType<typeof useConversation>;
    function Harness() {
      hook = useConversation("ranch", "one");
      return createElement(
        "div",
        { ref: hook.scroll },
        createElement("div", { ref: hook.content }),
      );
    }

    const ui = mountRoot();
    await ui.render(createElement(Harness));
    expect(queries).toEqual([firstQuery]);

    // Resolve initial page starting at m10
    await act(async () => {
      resolvers.shift()!(page([{ id: "m10", role: "user", text: "Later" }], { earlier: 10 }));
    });

    // Start loading earlier messages before m10
    await act(async () => {
      hook.history.loadEarlier();
    });
    expect(queries.at(-1)).toEqual(pageQuery({ before: "m10", turns: HISTORY_PAGE_TURNS }));
    expect(hook.history.loading).toBe(true);

    // Jump to an unloaded older message m2 while the earlier fetch is still in flight
    await act(async () => {
      hook.history.openMessage("m2");
    });
    expect(hook.history.loading).toBe(false);

    // Now the stale earlier response arrives; it must be superseded and followed by { start: "m2" }
    await act(async () => {
      resolvers.shift()!(
        page([{ id: "m5", role: "user", text: "Middle" }], { before: "m10", earlier: 5 }),
      );
    });
    expect(queries.at(-1)).toEqual(pageQuery({ start: "m2" }));
    expect(queries).not.toContainEqual(expect.objectContaining({ before: "m2" }));

    // Resolve anchor fetch
    await act(async () => {
      resolvers.shift()!(
        page(
          [
            { id: "m2", role: "user", text: "Found it" },
            { id: "m10", role: "user", text: "Later" },
          ],
          { earlier: 2 },
        ),
      );
    });
    expect(hook.history.loading).toBe(false);
    expect(hook.conversation?.messages[0]?.id).toBe("m2");
  });

  it("Race B: scrolling to free during an earlier load that slides past cachedStart never leaves earlier.loading stuck true", async () => {
    const cached = page([{ id: "m10", role: "user", text: "Cached" }], { earlier: 10 });
    vi.mocked(cachedResponse).mockReturnValue(cached);

    const queries: unknown[] = [];
    const pending: Array<{
      resolve: (value: SavedConversation) => void;
      reject: (err: Error) => void;
    }> = [];
    vi.mocked(request).mockImplementation((route, options) => {
      if (route === "GET /bots/:id/conversation") {
        queries.push(options?.query);
        return new Promise<SavedConversation>((resolve, reject) => {
          pending.push({ resolve, reject });
        }) as never;
      }
      return Promise.resolve({}) as never;
    });

    let hook!: ReturnType<typeof useConversation>;
    function Harness() {
      hook = useConversation("ranch", "one");
      return createElement(
        "div",
        { ref: hook.scroll },
        createElement("div", { ref: hook.content }),
      );
    }

    const ui = mountRoot();
    await ui.render(createElement(Harness));
    expect(queries).toEqual([firstQuery]);

    // Fail the initial fetch so `start` remains undefined while `cachedStart === "m10"`
    await act(async () => {
      pending.shift()!.reject(new Error("Temporary blip"));
    });

    // Trigger loadEarlier while mode is still "follow" -> fromStart is false, query is { turns: 2 * HISTORY_PAGE_TURNS }
    await act(async () => {
      hook.history.loadEarlier();
    });
    expect(queries.at(-1)).toEqual(pageQuery({ turns: HISTORY_PAGE_TURNS * 2 }));
    expect(hook.history.loading).toBe(true);

    // User scrolls up to enter "free" mode while the earlier fetch is in flight
    await act(async () => {
      hook.scroll.current!.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
    });

    // Earlier fetch resolves with newer messages that slid past cachedStart ("m10")
    await act(async () => {
      pending
        .shift()!
        .resolve(page([{ id: "m20", role: "user", text: "Brand new" }], { earlier: 20 }));
    });

    // Follow-up fetch runs starting at cachedStart ("m10")
    expect(queries.at(-1)).toEqual(pageQuery({ start: "m10", turns: HISTORY_PAGE_TURNS }));

    // Once the follow-up finishes, earlier.loading MUST be false (never stuck true)
    await act(async () => {
      pending.shift()!.resolve(
        page(
          [
            { id: "m1", role: "user", text: "Earlier" },
            { id: "m10", role: "user", text: "Cached" },
            { id: "m20", role: "user", text: "Brand new" },
          ],
          { earlier: 0 },
        ),
      );
    });
    expect(hook.history.loading).toBe(false);
    expect(hook.history.failed).toBe(false);
  });
});
