// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { api, ApiError, uploadFile, write } from "../src/client-api";
import { resetStrictClientApi, unconfiguredClientApi } from "./helpers/request-mock";
import { defaultPreferences } from "../src/shared/types";
import type { Bootstrap, Conversation } from "../src/shared/types";
import type { SavedItem } from "../src/shared/discovery";
import { FakeEventSource } from "./fake-event-source";
import { mountRoot, reducedMotionOnly, stubMatchMedia, waitForUi } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).strictClientApi(
    await original<typeof import("../src/client-api")>(),
    { heartbeats: false },
  ),
);

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  resetStrictClientApi({ api, write, uploadFile });
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  stubMatchMedia(reducedMotionOnly);
});

describe("Saved items hydration/unsave, prompt reuse & Try again", () => {
  const bootstrap: Bootstrap = {
    user: { id: "one", name: "One", email: "one@example.test" },
    household: [],
    preferences: { ...defaultPreferences, startPage: "assistant", defaultBotId: "shared" },
    bots: [{ id: "shared", name: "Shared", shared: true, model: "test", activity: "idle" }],
    capabilities: Object.fromEntries(
      [
        "chat",
        "steering",
        "approvals",
        "uploads",
        "generatedFiles",
        "botConfiguration",
        "tools",
        "skills",
        "routines",
        "durableEvents",
        "idempotency",
        "stop",
      ].map((key) => [key, { supported: true }]),
    ) as Bootstrap["capabilities"],
    connection: { connected: true },
    csrfToken: "csrf",
  };

  let savedStore: SavedItem[];
  let conversation: Conversation;

  function setupApp(pending?: Promise<SavedItem[]>) {
    savedStore = [
      {
        id: "saved-a1",
        botId: "shared",
        kind: "session",
        sessionId: "sess-live",
        messageId: "a1",
        title: "First reply",
        createdAt: "2026-11-10T10:00:00Z",
      },
    ];
    conversation = {
      botId: "shared",
      sessionId: "sess-live",
      messages: [
        { id: "u1", role: "user", text: "First question", sender: { id: "one", name: "One" } },
        { id: "a1", role: "assistant", text: "First reply" },
        {
          id: "u2",
          role: "user",
          text: "Second question",
          sender: { id: "one", name: "One" },
          files: [{ id: "f1", name: "notes.txt", mime: "text/plain" }],
        },
        { id: "a2", role: "assistant", text: "Second reply" },
      ],
      files: [{ id: "f1", name: "notes.txt", mime: "text/plain" }],
      activity: { state: "idle" },
    };
    vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
      if (path === "/bootstrap?roster=lean") return Promise.resolve(bootstrap) as never;
      if (path === "/bots/shared/draft")
        return Promise.resolve({ text: "Existing draft", attachments: [] }) as never;
      if (path.startsWith("/bots/shared/conversation"))
        return Promise.resolve(conversation) as never;
      if (path === "/bots/shared/routine-runs")
        return Promise.resolve({ runs: [], unavailable: [] }) as never;
      if (path === "/groups")
        return Promise.resolve({
          supported: false,
          canSend: false,
          rooms: [],
          reason: "",
        }) as never;
      if (path === "/usage/accounts")
        return Promise.resolve({ accounts: [], unavailableBots: [] }) as never;
      if (path === "/mac/devices")
        return Promise.resolve({ available: false, reason: "", devices: [] }) as never;
      if (path === "/bots/shared/history/sess-live/saved")
        return (pending ?? Promise.resolve([...savedStore])) as never;
      return unconfiguredClientApi(init?.method ?? "GET", path);
    });
    vi.mocked(write).mockImplementation((path: string, body?: unknown, method = "POST") => {
      if (path === "/saved" && method === "POST") {
        const input = body as {
          botId: string;
          sessionId: string;
          messageId: string;
          title: string;
        };
        const created: SavedItem = {
          id: `saved-${input.messageId}`,
          botId: input.botId,
          kind: "session",
          sessionId: input.sessionId,
          messageId: input.messageId,
          title: input.title,
          createdAt: "2026-11-10T10:05:00Z",
        };
        savedStore.push(created);
        return Promise.resolve(created) as never;
      }
      if (path.startsWith("/saved/") && method === "DELETE") {
        const id = decodeURIComponent(path.slice("/saved/".length));
        savedStore = savedStore.filter((item) => item.id !== id);
        return Promise.resolve({ ok: true }) as never;
      }
      if (path === "/bots/shared/messages" && method === "POST") {
        const input = body as { requestId: string };
        return Promise.resolve({
          requestId: input.requestId,
          status: "accepted",
          runId: "run-new",
        }) as never;
      }
      return unconfiguredClientApi(method, path);
    });
  }

  it("keeps both replies when a save finishes before the initial read", async () => {
    const delayed = Promise.withResolvers<SavedItem[]>();
    setupApp(delayed.promise);
    const initial = [...savedStore];
    history.replaceState(null, "", "/?bot=shared");
    const m = mountRoot();
    await m.render(createElement(App));
    const button = (id: string, label: string) =>
      m.container.querySelector<HTMLButtonElement>(
        `[data-message-id="${id}"] button[aria-label="${label}"]`,
      );
    await waitForUi(() => expect(button("a2", "Save reply")).toBeTruthy());
    await act(async () => button("a2", "Save reply")!.click());
    await waitForUi(() => expect(button("a2", "Remove from saved")).toBeTruthy());
    await act(async () => delayed.resolve(initial));
    expect(button("a1", "Remove from saved")).toBeTruthy();
    expect(button("a2", "Remove from saved")).toBeTruthy();
  });
  it("hydrates saved state, toggles unsave/save, reuses user prompt, and regenerates latest reply", async () => {
    setupApp();
    history.replaceState(null, "", "/?bot=shared");
    const mount = mountRoot();
    await mount.render(createElement(App));
    const row = (id: string) => mount.container.querySelector(`[data-message-id="${id}"]`)!;

    // 1. Hydrated saved state for a1; a2 is unsaved
    await waitForUi(() =>
      expect(row("a1")?.querySelector('button[aria-label="Remove from saved"]')).not.toBeNull(),
    );
    const a1Save = row("a1").querySelector<HTMLButtonElement>(
      'button[aria-label="Remove from saved"]',
    )!;
    expect(a1Save.getAttribute("aria-pressed")).toBe("true");
    expect(
      row("a2").querySelector('button[aria-label="Save reply"]')?.getAttribute("aria-pressed"),
    ).toBe("false");

    // 2. Unsave a1 calls DELETE /saved/saved-a1 and announces removal
    await act(async () => a1Save.click());
    await waitForUi(() =>
      expect(row("a1").querySelector('button[aria-label="Save reply"]')).not.toBeNull(),
    );
    expect(write).toHaveBeenCalledWith("/saved/saved-a1", expect.anything(), "DELETE");
    const statuses = [...mount.container.querySelectorAll('[role="status"]')]
      .map((el) => el.textContent)
      .join(" ");
    expect(statuses).toContain("Removed from saved items.");

    // 3. Save a2 then unsave it with the server-returned ID
    await act(async () =>
      row("a2").querySelector<HTMLButtonElement>('button[aria-label="Save reply"]')!.click(),
    );
    await waitForUi(() =>
      expect(row("a2").querySelector('button[aria-label="Remove from saved"]')).not.toBeNull(),
    );
    await act(async () =>
      row("a2").querySelector<HTMLButtonElement>('button[aria-label="Remove from saved"]')!.click(),
    );
    await waitForUi(() =>
      expect(row("a2").querySelector('button[aria-label="Save reply"]')).not.toBeNull(),
    );
    expect(write).toHaveBeenCalledWith("/saved/saved-a2", expect.anything(), "DELETE");

    // 4. Try again appears ONLY on the latest settled assistant reply (a2, not a1)
    expect(row("a1").querySelector('button[aria-label="Try again"]')).toBeNull();
    const tryAgain = row("a2").querySelector<HTMLButtonElement>('button[aria-label="Try again"]')!;
    expect(tryAgain).not.toBeNull();

    // 5. Clicking Try again resends preceding human message (u2) cleanly without touching composer draft
    const composer = mount.container.querySelector<HTMLTextAreaElement>("#message")!;
    expect(composer.value).toBe("Existing draft");
    await act(async () => tryAgain.click());
    await waitForUi(() =>
      expect(write).toHaveBeenCalledWith(
        "/bots/shared/messages",
        expect.objectContaining({
          text: "Second question",
          attachments: [{ id: "f1", name: "notes.txt", mime: "text/plain" }],
        }),
      ),
    );
    const sendCall = vi
      .mocked(write)
      .mock.calls.find(([path]) => path === "/bots/shared/messages")!;
    expect((sendCall[1] as Record<string, unknown>).retryOf).toBeUndefined();
    expect((sendCall[1] as Record<string, unknown>).draftBaseRevision).toBeUndefined();
    expect(composer.value).toBe("Existing draft");

    // 6. Reuse in composer on user message (u1) appends prompt to draft without wiping existing text
    const reuse = row("u1").querySelector<HTMLButtonElement>(
      'button[aria-label="Reuse in composer"]',
    )!;
    expect(reuse).not.toBeNull();
    await act(async () => reuse.click());
    expect(composer.value).toBe("Existing draft\n\nFirst question");
  });

  it("hides Try again while the assistant is working", async () => {
    setupApp();
    conversation = { ...conversation, activity: { state: "working", runId: "r-live" } };
    history.replaceState(null, "", "/?bot=shared");
    const mount = mountRoot();
    await mount.render(createElement(App));
    await waitForUi(() =>
      expect(mount.container.querySelector('[data-message-id="a2"]')).not.toBeNull(),
    );
    expect(mount.container.querySelector('button[aria-label="Try again"]')).toBeNull();
  });

  it("reuses the same requestId after a lost response or uncertain receipt, and generates a new one after refusal", async () => {
    setupApp();
    const sentIds: string[] = [];
    const reviewed: unknown[] = [];
    let attempt = 0;
    vi.mocked(write).mockImplementation(async (path: string, body?: unknown, method = "POST") => {
      if (path === "/bots/shared/messages" && method === "POST") {
        const requestId = (body as { requestId: string }).requestId;
        sentIds.push(requestId);
        reviewed.push((body as { reviewedUncertain?: boolean }).reviewedUncertain);
        attempt++;
        if (attempt === 1) throw new Error("Connection dropped");
        if (attempt === 2) throw new ApiError("Sign in again", 401);
        if (attempt === 3) return { requestId, status: "uncertain" } as never;
        if (attempt === 4) throw new ApiError("Review the interruption first", 409);
        if (attempt === 5) return { requestId, status: "rejected", message: "Refused" } as never;
        return { requestId, status: "accepted" } as never;
      }
      return {} as never;
    });

    history.replaceState(null, "", "/?bot=shared");
    const mount = mountRoot();
    await mount.render(createElement(App));
    await waitForUi(() =>
      expect(mount.container.querySelector('button[aria-label="Try again"]')).not.toBeNull(),
    );

    const tryAgain = () =>
      mount.container.querySelector<HTMLButtonElement>('button[aria-label="Try again"]')!;

    // 1. Lost response (no HTTP status) -> keeps requestId.
    await act(async () => tryAgain().click());
    await waitForUi(() => expect(sentIds).toHaveLength(1));

    // 2. The second is refused, which settles nothing about the lost one. The third still reuses
    // its requestId and receives uncertain -> keeps requestId.
    for (const count of [2, 3]) {
      await act(async () => tryAgain().click());
      await waitForUi(() => expect(sentIds).toHaveLength(count));
      expect(sentIds[count - 1]).toBe(sentIds[0]);
    }

    // The button goes away while the chat works and comes back for the same reply -> keeps requestId.
    conversation = { ...conversation, activity: { state: "working" } };
    await act(async () => FakeEventSource.notifyAll());
    await waitForUi(() => expect(tryAgain()).toBeNull());
    conversation = { ...conversation, activity: { state: "idle" } };
    await act(async () => FakeEventSource.notifyAll());
    await waitForUi(() => expect(tryAgain()).not.toBeNull());

    // 3. The fourth is refused. The fifth learns the request was rejected -> clears requestId.
    for (const count of [4, 5]) {
      await act(async () => tryAgain().click());
      await waitForUi(() => expect(sentIds).toHaveLength(count));
      expect(sentIds[count - 1]).toBe(sentIds[0]);
    }

    // 4. The next tap generates a new requestId.
    await act(async () => tryAgain().click());
    await waitForUi(() => expect(sentIds).toHaveLength(6));
    expect(sentIds[5]).not.toBe(sentIds[0]);
    // Only the taps after the uncertain receipt ask the server to look again.
    expect(reviewed).toEqual([undefined, undefined, undefined, true, true, undefined]);
  });
});
