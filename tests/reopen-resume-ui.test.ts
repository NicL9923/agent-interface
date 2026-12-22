// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, changeStream, FORCED_GAP_MS, SPECULATIVE_TIMEOUT_MS, write } from "../src/client-api";
import { useConversation } from "../src/app/use-conversation";
import { GROUPS_EVENT, useSession } from "../src/app/use-session";
import { defaultPreferences, type Bootstrap, type Conversation } from "../src/shared/types";
import { FakeEventSource } from "./fake-event-source";
import { advance, mountRoot, unmountAll } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest({
    ...(await original<typeof import("../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

const START = Date.parse("2026-11-10T12:00:00Z");
const middle = () => 0.5;
let visibility: DocumentVisibilityState;
let unexpected: string[];

const boot = (): Bootstrap =>
  ({
    user: { id: "one", name: "One", email: "one@example.test" },
    household: [],
    preferences: { ...structuredClone(defaultPreferences), startPage: "assistant" },
    bots: [{ id: "shared", name: "Shared", shared: true, model: "test", activity: "idle" }],
    capabilities: { chat: { supported: true } },
    connection: { connected: true },
    csrfToken: "csrf-one",
  }) as unknown as Bootstrap;

const conversation = (): Conversation => ({
  botId: "shared",
  messages: [{ id: "m1", role: "assistant", text: "Hello" }],
  files: [],
  activity: { state: "idle" },
});

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  unexpected = [];
  vi.mocked(api)
    .mockReset()
    .mockImplementation(async <T>(path: string) => {
      if (path === "/bootstrap?roster=lean") return boot() as T;
      if (path.startsWith("/bots/shared/conversation?")) return conversation() as T;
      unexpected.push(`GET ${path}`);
      throw new Error(`Unexpected GET ${path}`);
    });
  vi.mocked(write)
    .mockReset()
    .mockImplementation(async (path: string, _body: unknown, method = "POST") => {
      unexpected.push(`${method} ${path}`);
      throw new Error(`Unexpected ${method} ${path}`);
    });
});

afterEach(async () => {
  await unmountAll();
  Reflect.deleteProperty(document, "visibilityState");
  expect(unexpected).toEqual([]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const liveStreams = () => [...FakeEventSource.streams];

describe("changeStream speculative warm-resume and network-switch probe", () => {
  it("races a fresh connection on immediate probe and seamlessly replaces a half-open socket without flashing health", () => {
    const onChange = vi.fn();
    const health: (boolean | undefined)[] = [];
    const stream = changeStream("/events", onChange, undefined, {}, undefined, {
      random: middle,
      onHealth: (up) => health.push(up),
    });
    stream.open();
    const original = liveStreams()[0]!;
    original.connect();
    original.emit("ping", "10");
    // Prove the original stream healthy after half a ping interval.
    vi.advanceTimersByTime(6_000);
    original.emit("ping", "10");
    expect(health).toEqual([false, true]);
    onChange.mockClear();

    // Network switch (`online`): launches a speculative challenger without closing the original
    // stream or flashing health to false.
    vi.advanceTimersByTime(2_000);
    stream.probe(true);
    expect(FakeEventSource.created.length).toBe(2);
    expect(original.readyState).toBe(FakeEventSource.OPEN);
    expect(health).toEqual([false, true]);

    const challenger = liveStreams()[1]!;
    challenger.connect();
    // Challenger wins: closes the stale socket, promotes itself, triggers catch-up, and never flashes false.
    expect(original.readyState).toBe(FakeEventSource.CLOSED);
    expect(challenger.readyState).toBe(FakeEventSource.OPEN);
    expect(onChange).toHaveBeenCalledOnce();
    expect(health).toEqual([false, true]);

    // Subsequent events on the promoted challenger work normally.
    onChange.mockClear();
    challenger.emit("roster", "roster");
    expect(onChange).toHaveBeenCalledOnce();
    stream.close();
  });

  it("aborts the speculative challenger if the existing stream proves alive first", () => {
    const onChange = vi.fn();
    const stream = changeStream("/events", onChange, undefined, {}, undefined, { random: middle });
    stream.open();
    const original = liveStreams()[0]!;
    original.connect();
    original.emit("ping", "10");
    vi.advanceTimersByTime(10_000);

    // Silent for a full ping interval: non-immediate probe (e.g. post-sleep focus) starts a challenger.
    stream.probe();
    expect(FakeEventSource.created.length).toBe(2);
    const challenger = liveStreams()[1]!;

    // Existing socket delivers a ping before challenger connects: challenger is aborted, original stays open.
    original.emit("ping", "10");
    expect(challenger.readyState).toBe(FakeEventSource.CLOSED);
    expect(original.readyState).toBe(FakeEventSource.OPEN);
    stream.close();
  });

  it("keeps a healthy existing stream untouched when a speculative challenger fails or times out", () => {
    const health: (boolean | undefined)[] = [];
    const stream = changeStream("/events", vi.fn(), undefined, {}, undefined, {
      random: middle,
      onHealth: (up) => health.push(up),
    });
    stream.open();
    const original = liveStreams()[0]!;
    original.connect();
    original.emit("ping", "10");
    vi.advanceTimersByTime(6_000);
    original.emit("ping", "10");
    expect(health).toEqual([false, true]);

    // First probe fails before opening: original stays open and health stays true.
    stream.probe(true);
    const firstChallenger = liveStreams()[1]!;
    firstChallenger.fail();
    expect(firstChallenger.readyState).toBe(FakeEventSource.CLOSED);
    expect(original.readyState).toBe(FakeEventSource.OPEN);
    expect(health).toEqual([false, true]);

    // Rate-limited within FORCED_GAP_MS.
    stream.probe(true);
    expect(FakeEventSource.created.length).toBe(2);

    // After FORCED_GAP_MS, a stalled challenger times out cleanly at SPECULATIVE_TIMEOUT_MS.
    vi.advanceTimersByTime(FORCED_GAP_MS);
    stream.probe(true);
    expect(FakeEventSource.created.length).toBe(3);
    const slowChallenger = liveStreams().at(-1)!;
    vi.advanceTimersByTime(SPECULATIVE_TIMEOUT_MS);
    expect(slowChallenger.readyState).toBe(FakeEventSource.CLOSED);
    expect(original.readyState).toBe(FakeEventSource.OPEN);
    expect(health).toEqual([false, true]);
    stream.close();
  });

  it("does not speculate on quick alt-tabs when the stream spoke within the ping interval", () => {
    const stream = changeStream("/events", vi.fn(), undefined, {}, undefined, { random: middle });
    stream.open();
    const original = liveStreams()[0]!;
    original.connect();
    original.emit("ping", "10");
    vi.advanceTimersByTime(4_000);
    stream.probe();
    expect(FakeEventSource.created.length).toBe(1);
    stream.close();
  });
});

describe("web warm-resume and initial-connect deduplication", () => {
  it("useSession skips redundant initial bootstrap on stream open and speculatively replaces a half-open stream on online/focus", async () => {
    const SessionHarness = () => {
      useSession({ onFirstBootstrap() {}, onPreferencesRefused() {}, onBotGone() {} });
      return null;
    };
    await mountRoot().render(createElement(SessionHarness));
    await advance(0);

    const bootstrapCalls = () =>
      vi.mocked(api).mock.calls.filter(([path]) => path === "/bootstrap?roster=lean").length;
    expect(bootstrapCalls()).toBe(1);
    expect(FakeEventSource.created).toEqual(["/api/events?ping=10"]);

    // Initial SSE connect lands right after mount bootstrap: must not fire a redundant 2nd bootstrap.
    const first = liveStreams()[0]!;
    await act(async () => {
      first.connect();
      first.emit("ping", "10");
    });
    expect(bootstrapCalls()).toBe(1);

    // Prove stream healthy, then simulate laptop sleep (15s silent) and focus wake without visibility hidden.
    await advance(6_000);
    await act(async () => first.emit("ping", "10"));
    await advance(12_000);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(FakeEventSource.created.length).toBe(2);
    const replacement = liveStreams()[1]!;
    await act(async () => replacement.connect());
    expect(first.readyState).toBe(FakeEventSource.CLOSED);
    expect(replacement.readyState).toBe(FakeEventSource.OPEN);
  });

  it("useConversation skips redundant initial conversation fetch on stream open and races replacement on online", async () => {
    let resolveFirst!: (value: Conversation) => void;
    let calls = 0;
    vi.mocked(api).mockImplementation(async <T>(path: string) => {
      if (path.startsWith("/bots/shared/conversation?")) {
        calls++;
        if (calls === 1) {
          return (await new Promise<Conversation>((resolve) => {
            resolveFirst = resolve;
          })) as T;
        }
        return conversation() as T;
      }
      unexpected.push(`GET ${path}`);
      throw new Error(`Unexpected GET ${path}`);
    });

    const ChatHarness = () => {
      useConversation("shared", "one");
      return null;
    };
    await mountRoot().render(createElement(ChatHarness));
    await advance(0);
    expect(calls).toBe(1);

    // Stream connects while the initial conversation GET is still in flight: must NOT queue a 2nd GET.
    const first = liveStreams()[0]!;
    await act(async () => {
      first.connect();
      first.emit("ping", "10");
    });
    await act(async () => resolveFirst(conversation()));
    await advance(0);
    expect(calls).toBe(1);

    // Prove stream healthy, then fire `online` (network handoff while tab stayed visible).
    await advance(6_000);
    await act(async () => first.emit("ping", "10"));
    await advance(2_000);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(FakeEventSource.created.length).toBe(2);
    const challenger = liveStreams()[1]!;
    await act(async () => challenger.connect());
    expect(first.readyState).toBe(FakeEventSource.CLOSED);
    expect(challenger.readyState).toBe(FakeEventSource.OPEN);
  });

  it("useSession dispatches GROUPS_EVENT on roster and groups notices, not bare connect", async () => {
    let groupEvents = 0;
    const onGroups = () => {
      groupEvents++;
    };
    window.addEventListener(GROUPS_EVENT, onGroups);
    try {
      const SessionHarness = () => {
        useSession({ onFirstBootstrap() {}, onPreferencesRefused() {}, onBotGone() {} });
        return null;
      };
      await mountRoot().render(createElement(SessionHarness));
      await advance(0);

      const first = liveStreams()[0]!;
      await act(async () => first.connect());
      expect(groupEvents).toBe(0);

      await act(async () => first.emit("roster", "roster"));
      expect(groupEvents).toBe(1);

      await act(async () => first.emit("groups", "groups"));
      expect(groupEvents).toBe(2);
    } finally {
      window.removeEventListener(GROUPS_EVENT, onGroups);
    }
  });
});
