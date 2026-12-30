// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, write } from "../../src/client-api";
import { ComputerHandoffCard } from "../../src/components/ComputerHandoffCard";
import { GroupRoomView } from "../../src/components/GroupChats";
import { GROUP_FALLBACK_POLL_MS } from "../../src/app/use-session";
import { RoutineEnhancements } from "../../src/components/RoutineEnhancements";
import { TODAY_RECHECK_MS, TodayPanel } from "../../src/components/TodayPanel";
import { defaultPreferences } from "../../src/shared/types";
import type { Bootstrap } from "../../src/shared/types";
import { advance, mountRoot } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);
// Avatar drawing is covered by its own suite; these tests exercise group interactions.
let root: Root, visibility: DocumentVisibilityState;
const bootstrap = {
  user: { id: "one", name: "One" },
  preferences: defaultPreferences,
  connection: { connected: true },
  bots: [{ id: "ranch", name: "Ranch", activity: "idle" }],
} as Bootstrap;
const room = { room_id: "room", name: "Weekend plans", members: [] };
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(api).mockReset();
  vi.mocked(write).mockReset();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  vi.mocked(api).mockImplementation(async (path: string) =>
    path === "/groups"
      ? { supported: true, canSend: true, rooms: [room] }
      : path.includes("/log")
        ? {
            state: {
              room,
              driver_status: { working: false, blocked: false, pending_actions: [] },
            },
            events: [],
            cursor: 0,
            has_more: false,
          }
        : path.startsWith("/groups/")
          ? { room, driver_status: { working: false, blocked: false, pending_actions: [] } }
          : path === "/computer"
            ? { available: true, running: true, control: { kind: "idle" } }
            : path === "/today?pending=1"
              ? {
                  generatedAt: "2026-10-14T12:00:00Z",
                  frontier: "0",
                  hasMore: false,
                  since: "2026-10-14T00:00:00Z",
                  unavailableBots: [],
                  items: [],
                  events: [],
                }
              : { requestId: "run", status: "accepted" },
  );
  ({ root } = mountRoot());
});
afterEach(() => {
  Reflect.deleteProperty(document, "visibilityState");
});
async function show(state: DocumentVisibilityState) {
  visibility = state;
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
}
const reads = (match: (path: string) => boolean) =>
  vi.mocked(api).mock.calls.filter(([path]) => match(String(path))).length;

describe("background polls in a hidden tab", () => {
  it.each<[string, () => ReactElement, (path: string) => boolean, number]>([
    [
      "Today",
      () => createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }),
      (path) => path === "/today?pending=1",
      30_000,
    ],
    [
      "an open group room",
      () =>
        createElement(GroupRoomView, {
          bootstrap,
          roomId: "room",
          canSend: true,
          onChanged: vi.fn(),
        }),
      (path) => path.startsWith("/groups/room/log"),
      GROUP_FALLBACK_POLL_MS,
    ],
    [
      "a routine run",
      () =>
        createElement(RoutineEnhancements, {
          routine: {
            id: "r1",
            botId: "ranch",
            name: "Morning",
            schedule: "0 7 * * *",
            prompt: "Report",
            enabled: true,
          },
          userId: "one",
        }),
      (path) => path === "/routines/r1/runs/run",
      5_000,
    ],
    [
      "a computer handoff card",
      () =>
        createElement(ComputerHandoffCard, {
          handoff: {
            reason: "Enter a code.",
            whatToDo: "Sign in and hand back.",
            epoch: "e1",
            sessionId: "s1",
          },
          requestId: "req-1",
          botId: "ranch",
          assistantName: "Ranch",
          disconnected: false,
        }),
      (path) => path === "/computer",
      4_000,
    ],
  ])(
    "pauses %s while hidden and refreshes it as soon as it is shown",
    async (_name, element, match, interval) => {
      localStorage.setItem("agent-interface:routine-trial:one:r1", "run");
      await act(async () => root.render(element()));
      await advance(0);
      const opened = reads(match);
      expect(opened).toBeGreaterThan(0);
      await advance(interval);
      expect(reads(match)).toBe(opened + 1);
      await show("hidden");
      await advance(interval * 10);
      expect(reads(match)).toBe(opened + 1);
      await show("visible");
      await advance(0);
      expect(reads(match)).toBe(opened + 2);
      await advance(interval);
      expect(reads(match)).toBe(opened + 3);
    },
  );

  it("pauses Today pending rechecks while hidden and refreshes immediately on return to visible", async () => {
    vi.mocked(api).mockImplementation(async (path: string) =>
      path === "/today?pending=1"
        ? {
            generatedAt: "2026-10-14T12:00:00Z",
            frontier: "0",
            hasMore: false,
            since: "2026-10-14T00:00:00Z",
            unavailableBots: ["ranch"],
            items: [
              {
                botId: "ranch",
                botName: "Ranch",
                activity: { state: "idle" },
                approvals: [],
                attention: [],
                files: [],
                pending: true,
              },
            ],
            events: [],
          }
        : {},
    );
    const match = (path: string) => path === "/today?pending=1";
    await act(async () => root.render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() })));
    await advance(0);
    const opened = reads(match);
    expect(opened).toBe(1);
    await advance(TODAY_RECHECK_MS);
    expect(reads(match)).toBe(2);
    await show("hidden");
    await advance(TODAY_RECHECK_MS * 10);
    expect(reads(match)).toBe(2);
    await show("visible");
    await advance(0);
    expect(reads(match)).toBeGreaterThanOrEqual(3);
  });

  it("does not abort in-flight Today pending polls when responses take longer than TODAY_RECHECK_MS", async () => {
    let aborted = 0;
    let completed = 0;
    const pendingOverview = {
      generatedAt: "2026-10-14T12:00:00Z",
      frontier: "0",
      hasMore: false,
      since: "2026-10-14T00:00:00Z",
      unavailableBots: ["ranch"],
      items: [
        {
          botId: "ranch",
          botName: "Ranch",
          activity: { state: "idle" },
          approvals: [],
          attention: [],
          files: [],
          pending: true,
        },
      ],
      events: [],
    };
    vi.mocked(api).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path !== "/today?pending=1") return {};
      return await new Promise((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          aborted++;
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const timer = setTimeout(() => {
          completed++;
          resolve(pendingOverview);
        }, 2_050);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            aborted++;
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });

    await act(async () => root.render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() })));
    // Advance in small steps over 15 seconds so timers interleave with in-flight 2,050 ms responses.
    for (let elapsed = 0; elapsed < 15_000; elapsed += 250) {
      await advance(250);
    }

    expect(aborted).toBe(0);
    expect(completed).toBeGreaterThanOrEqual(3);
  });
});
