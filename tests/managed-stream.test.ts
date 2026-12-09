// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, openManagedStream, write } from "../src/client-api";
import { GroupRoomView } from "../src/components/GroupChats";
import { defaultPreferences, type Bootstrap } from "../src/shared/types";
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
let visibility: DocumentVisibilityState;
let online: boolean;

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

const room = {
  room_id: "room",
  name: "Weekend plans",
  members: [{ member_id: "shared", profile: "shared", handle: "shared", display_name: "Shared" }],
};

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  visibility = "visible";
  online = true;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => online });
  vi.mocked(api)
    .mockReset()
    .mockImplementation(async <T>(path: string) => {
      if (path.startsWith("/groups/room/log"))
        return { events: [], cursor: 0, has_more: false } as T;
      if (path === "/groups/room")
        return {
          room,
          driver_status: { working: false, blocked: false, pending_actions: [] },
        } as T;
      throw new Error(`Unexpected GET ${path}`);
    });
  vi.mocked(write)
    .mockReset()
    .mockImplementation(async (path: string, _body: unknown, method = "POST") => {
      throw new Error(`Unexpected ${method} ${path}`);
    });
});

afterEach(async () => {
  await unmountAll();
  Reflect.deleteProperty(document, "visibilityState");
  Reflect.deleteProperty(navigator, "onLine");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const liveStreams = () => [...FakeEventSource.streams];

describe("openManagedStream lifecycle", () => {
  it("handles visibilitychange, offline/online, focus probe, agent-interface:reconnect, rebind, and close cleanup", () => {
    const onChange = vi.fn();
    const onBeforeSuspend = vi.fn();
    const onRevive = vi.fn();

    const managed = openManagedStream({
      path: "/events",
      onChange,
      onBeforeSuspend,
      onRevive,
      wakeIntervalMs: 0,
      options: { random: () => 0.5 },
    });

    // Opens immediately while visible and online.
    expect(FakeEventSource.created).toEqual(["/api/events?ping=10"]);
    const first = liveStreams()[0]!;
    first.connect();
    first.emit("ping", "10");

    // Focus after a full ping interval of silence starts a speculative challenger.
    vi.advanceTimersByTime(10_000);
    window.dispatchEvent(new Event("focus"));
    expect(FakeEventSource.created).toHaveLength(2);
    const probed = liveStreams()[1]!;
    probed.connect();
    probed.emit("ping", "10");
    expect(first.readyState).toBe(FakeEventSource.CLOSED);

    // Hiding invokes onBeforeSuspend and suspends the stream; showing reopens it.
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onBeforeSuspend).toHaveBeenCalledTimes(1);
    expect(probed.readyState).toBe(FakeEventSource.CLOSED);
    expect(liveStreams()).toHaveLength(0);

    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(FakeEventSource.created).toHaveLength(3);
    const afterShow = liveStreams()[0]!;
    afterShow.connect();

    // Going offline invokes onBeforeSuspend and suspends the stream.
    online = false;
    window.dispatchEvent(new Event("offline"));
    expect(onBeforeSuspend).toHaveBeenCalledTimes(2);
    expect(afterShow.readyState).toBe(FakeEventSource.CLOSED);

    // Online event while back online revives the stream and calls onRevive.
    online = true;
    window.dispatchEvent(new Event("online"));
    expect(FakeEventSource.created).toHaveLength(4);
    expect(onRevive).toHaveBeenCalledTimes(1);

    // Refused stream revives immediately on agent-interface:reconnect (bypassing outage backoff).
    liveStreams()[0]!.fail();
    expect(liveStreams()).toHaveLength(0);
    vi.advanceTimersByTime(4_000);
    // Outage already retried at 1.5s; fail that too so backoff is now 3s.
    liveStreams()[0]!.fail();
    const countBeforeReconnect = FakeEventSource.created.length;
    window.dispatchEvent(new Event("agent-interface:reconnect"));
    expect(FakeEventSource.created.length).toBe(countBeforeReconnect + 1);
    expect(onRevive).toHaveBeenCalledTimes(2);

    // rebind() suspends and immediately reopens when healthy.
    const activeBeforeRebind = liveStreams()[0]!;
    activeBeforeRebind.connect();
    activeBeforeRebind.emit("ping", "10");
    vi.advanceTimersByTime(6_000);
    activeBeforeRebind.emit("ping", "10");
    const countBeforeRebind = FakeEventSource.created.length;
    managed.rebind();
    expect(activeBeforeRebind.readyState).toBe(FakeEventSource.CLOSED);
    expect(FakeEventSource.created.length).toBe(countBeforeRebind + 1);

    // close() tears down the stream and unregisters all browser listeners.
    const countBeforeClose = FakeEventSource.created.length;
    managed.close();
    expect(liveStreams()).toHaveLength(0);
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("agent-interface:reconnect"));
    window.dispatchEvent(new Event("focus"));
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(FakeEventSource.created.length).toBe(countBeforeClose);
    expect(onBeforeSuspend).toHaveBeenCalledTimes(2);
    expect(onRevive).toHaveBeenCalledTimes(2);
  });

  it("respects wakeIntervalMs when configured and disables the timer when set to 0", () => {
    const withTimer = openManagedStream({
      path: "/events",
      onChange: vi.fn(),
      wakeIntervalMs: 15_000,
    });
    const initial = liveStreams()[0]!;
    initial.connect();
    initial.emit("ping", "10");

    // After 15s (past 10s ping interval), the periodic wake timer triggers a speculative probe.
    vi.advanceTimersByTime(15_000);
    expect(FakeEventSource.created).toHaveLength(2);
    withTimer.close();

    FakeEventSource.reset();
    const withoutTimer = openManagedStream({
      path: "/events",
      onChange: vi.fn(),
      wakeIntervalMs: 0,
    });
    const silent = liveStreams()[0]!;
    silent.connect();
    silent.emit("ping", "10");

    // No periodic wake probe fires at 15s (watchdog itself waits 25s).
    vi.advanceTimersByTime(15_000);
    expect(FakeEventSource.created).toHaveLength(1);
    withoutTimer.close();
  });
});

describe("GroupRoomView stream revival", () => {
  it("revives the room event stream on agent-interface:reconnect", async () => {
    const { render } = mountRoot();
    await render(
      createElement(GroupRoomView, {
        bootstrap: boot(),
        roomId: "room",
        canSend: true,
        onChanged: () => {},
      }),
    );
    await advance(0);

    const roomUrl = "/api/events?group=room&ping=10";
    const attempts = () => FakeEventSource.created.filter((url) => url === roomUrl).length;
    expect(attempts()).toBe(1);

    // Fail the room stream so it enters backoff (1.5s retry at random=0.5).
    await act(async () => {
      liveStreams()[0]!.fail();
    });
    expect(attempts()).toBe(1);

    // Manual reconnect signal must immediately revive the group room stream before the backoff expires.
    await act(async () => {
      window.dispatchEvent(new Event("agent-interface:reconnect"));
    });
    expect(attempts()).toBe(2);
    expect(liveStreams()[0]!.readyState).not.toBe(FakeEventSource.CLOSED);
  });
});
