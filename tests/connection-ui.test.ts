// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { SignIn } from "../src/components/SignIn";
import { api, ApiError, cachedResponse, uploadFile, write } from "../src/client-api";
import { resetStrictClientApi, unconfiguredClientApi } from "./helpers/request-mock";
import { BOOTSTRAP_RETRY_MS } from "../src/app/use-session";
import { defaultPreferences, type Bootstrap, type Conversation } from "../src/shared/types";
import { FakeEventSource } from "./fake-event-source";
import {
  advance,
  button,
  mountRoot,
  reducedMotionOnly,
  stubMatchMedia,
  typeInto,
} from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).strictClientApi(
    await original<typeof import("../src/client-api")>(),
    { heartbeats: false, overrides: { cachedResponse: vi.fn() } },
  ),
);
let root: Root, container: HTMLDivElement, boot: Bootstrap, conversation: Conversation;
let authConfig: { localDevAuth: boolean; googleClientId?: string };
let pendingBootstrap: Promise<Bootstrap> | undefined;
let runtimeDown: boolean;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  resetStrictClientApi({ api, write, uploadFile });
  vi.mocked(cachedResponse).mockReset();
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  stubMatchMedia(reducedMotionOnly);
  history.replaceState(null, "", "/");
  boot = {
    user: { id: "one", name: "One", email: "one@example.test" },
    household: [],
    preferences: { ...structuredClone(defaultPreferences), startPage: "assistant" },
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
        "imageGeneration",
        "stop",
        "portraitGeneration",
        "avatarMetadata",
      ].map((key) => [key, { supported: true }]),
    ) as Bootstrap["capabilities"],
    connection: { connected: true },
    csrfToken: "csrf-one",
  };
  conversation = {
    botId: "shared",
    messages: [{ id: "answer-one", role: "assistant", text: "Existing canonical answer" }],
    files: [],
    activity: { state: "idle" },
  };
  authConfig = { localDevAuth: false };
  pendingBootstrap = undefined;
  runtimeDown = false;
  vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
    if (path === "/bootstrap?roster=lean")
      return (pendingBootstrap ?? Promise.resolve(boot)) as never;
    if (path === "/auth/config") return Promise.resolve(authConfig) as never;
    if (path === "/groups")
      return Promise.resolve({ supported: false, canSend: false, rooms: [] }) as never;
    if (path === "/bots/shared/routine-runs")
      return Promise.resolve({ runs: [], unavailable: [] }) as never;
    if (path === "/reminders")
      return Promise.resolve({ you: "one", members: [], reminders: [] }) as never;
    if (path.startsWith("/bots/shared/conversation?")) {
      if (runtimeDown) return Promise.reject(new Error("The operation could not be completed"));
      return Promise.resolve(conversation) as never;
    }
    if (path === "/bots/shared/draft")
      return Promise.resolve({
        text: boot.user.id === "one" ? "My unsent draft" : "Second member draft",
        attachments: [],
      }) as never;
    return unconfiguredClientApi(init?.method ?? "GET", path);
  });
  ({ container, root } = mountRoot());
});
afterEach(() => {
  Reflect.deleteProperty(window, "google");
  Reflect.deleteProperty(navigator, "onLine");
});
async function renderApp() {
  await act(async () => root.render(createElement(App)));
}
// The server reports a change, as a streamed frame or a write would.
async function changed() {
  await act(async () => FakeEventSource.notifyAll());
  await advance(1500);
}
// Screens such as preferences load on first use.
async function loaded() {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}
const allowReadPosition = () =>
  vi
    .mocked(write)
    .mockImplementation((path: string, _value?: unknown, method = "POST") =>
      path === "/bots/shared/read-position" && method === "PUT"
        ? (Promise.resolve({}) as never)
        : unconfiguredClientApi(method, path),
    );

// jsdom has no layout, so the transcript reports a fixed 2000px history in a 300px view.
const transcriptSize = () => {
  const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (
    this: Element,
  ) {
    return this.classList.contains("transcript") ? 2000 : 0;
  });
  const view = vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (
    this: Element,
  ) {
    return this.classList.contains("transcript") ? 300 : 0;
  });
  return {
    mockRestore() {
      height.mockRestore();
      view.mockRestore();
    },
  };
};
const googleScript = () =>
  document.head.querySelector<HTMLScriptElement>(
    'script[src="https://accounts.google.com/gsi/client"]',
  )!;

// The transcript measures its position on the next frame, as a browser paints after scrolling.
const scrolled = (transcript: Element) =>
  act(async () => {
    transcript.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
  });
describe("setup and recovery interface", () => {
  it("opens at the latest message even when another device saved an earlier position", async () => {
    conversation.messages.push({ id: "later-answer", role: "assistant", text: "Later answer" });
    Object.assign(conversation, { readPosition: { messageId: "answer-one", scrollTop: 40 } });
    const size = transcriptSize();
    try {
      await renderApp();
      await advance(20);
      expect(container.querySelector<HTMLElement>(".transcript")!.scrollTop).toBe(2000);
      expect(container.querySelector(".jump-latest")).toBeNull();
      expect(api).toHaveBeenCalledWith(
        "/bots/shared/conversation?turns=20&compactTools=1&livePreviews=1",
      );
    } finally {
      size.mockRestore();
    }
  });

  it("loads recent turns first and holds the reader in place while earlier turns load", async () => {
    const turn = (n: number) => [
      { id: `p${n}`, role: "user" as const, text: `Prompt ${n}` },
      { id: `a${n}`, role: "assistant" as const, text: `Reply ${n}` },
    ];
    const paths: string[] = [];
    const serve = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
      if (path === "/bots/shared/draft") return Promise.resolve(null) as never;
      if (!path.startsWith("/bots/shared/conversation?")) return serve(path, init);
      paths.push(path);
      // The page before p1 holds only turn 0, as the server answers it.
      if (path.includes("before=p1"))
        return Promise.resolve({
          ...conversation,
          messages: turn(0),
          earlier: 0,
          before: "p1",
        }) as never;
      return Promise.resolve(
        path.includes("start=p0")
          ? { ...conversation, messages: [...turn(0), ...turn(1)], earlier: 0 }
          : { ...conversation, messages: turn(1), earlier: 2 },
      ) as never;
    });
    allowReadPosition();
    const size = transcriptSize();
    // Messages stack in order 250px apart. The prompt being read sits 50px below the top until
    // two earlier messages arrive above it.
    const rects = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const order = [...document.querySelectorAll("[data-message-id]")].indexOf(this);
      const top = this.classList.contains("transcript") ? 100 : order < 0 ? 0 : 150 + 250 * order;
      return { top, bottom: top + 100 } as DOMRect;
    });
    try {
      await renderApp();
      await changed();
      expect(paths.slice(0, 2)).toEqual([
        "/bots/shared/conversation?turns=20&compactTools=1&livePreviews=1",
        "/bots/shared/conversation?start=p1&compactTools=1&livePreviews=1",
      ]);
      const transcript = container.querySelector<HTMLElement>(".transcript")!;
      transcript.scrollTop = 300;
      await scrolled(transcript);
      const earlier = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Show earlier messages",
      )!;
      await act(async () => earlier.click());
      expect(paths).toContain(
        "/bots/shared/conversation?before=p1&turns=20&compactTools=1&livePreviews=1",
      );
      expect(
        [...container.querySelectorAll("[data-message-id]")].map(
          (item) => (item as HTMLElement).dataset.messageId,
        ),
      ).toEqual(["p0", "a0", "p1", "a1"]);
      expect(transcript.scrollTop).toBe(800);
      expect(container.textContent).toContain(
        "This is the start of your conversation with Shared.",
      );
      await changed();
      expect(paths.at(-1)).toBe("/bots/shared/conversation?start=p0&compactTools=1&livePreviews=1");
    } finally {
      size.mockRestore();
      rects.mockRestore();
    }
  });

  it("reads an earlier page whole when what the view holds no longer starts at the message it was asked before", async () => {
    const turn = (n: number) => [
      { id: `p${n}`, role: "user" as const, text: `Prompt ${n}` },
      { id: `a${n}`, role: "assistant" as const, text: `Reply ${n}` },
    ];
    const run = { state: "thinking" as const, runId: "run-2" };
    const paths: string[] = [];
    let answer!: () => void;
    const serve = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
      if (path === "/bots/shared/draft") return Promise.resolve(null) as never;
      if (!path.startsWith("/bots/shared/conversation?")) return serve(path, init);
      paths.push(path);
      if (path.includes("before=p1"))
        return new Promise((resolve) => {
          answer = () => resolve({ ...conversation, messages: turn(0), earlier: 0, before: "p1" });
        }) as never;
      if (path.includes("start=p1&turns=20"))
        return Promise.resolve({
          ...conversation,
          activity: run,
          version: "b:1:7",
          messages: [...turn(0), { id: "p9", role: "user", text: "Prompt 9" }],
          earlier: 0,
        }) as never;
      return Promise.resolve({
        ...conversation,
        activity: run,
        version: "b:1:5",
        messages: turn(1),
        earlier: 2,
      }) as never;
    });
    await renderApp();
    await advance(0);
    const earlier = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Show earlier messages",
    )!;
    await act(async () => earlier.click());
    // A turn that starts the whole history replaces everything while the page is on its way.
    const stream = [...FakeEventSource.streams].find((item) => item.url.includes("inflight=3"))!;
    await act(async () =>
      stream.emit(
        "turn",
        JSON.stringify({
          botId: "shared",
          version: "b:1:6",
          after: null,
          messages: [{ id: "p9", role: "user", text: "Prompt 9" }],
          message: { id: "sid-inflight", role: "assistant", text: "" },
          activity: run,
          toolCalls: [],
        }),
      ),
    );
    expect(container.querySelector('[data-message-id="p1"]')).toBeNull();
    await act(async () => answer());
    await advance(0);
    expect(paths.at(-1)).toBe(
      "/bots/shared/conversation?start=p1&turns=20&compactTools=1&livePreviews=1",
    );
    expect(
      [...container.querySelectorAll("[data-message-id]")].map(
        (item) => (item as HTMLElement).dataset.messageId,
      ),
    ).toEqual(["p0", "a0", "p9"]);
  });

  it("keeps the cached message a reader scrolled to when the first refresh has moved past it", async () => {
    const turn = (n: number) => [
      { id: `p${n}`, role: "user" as const, text: `Prompt ${n}` },
      { id: `a${n}`, role: "assistant" as const, text: `Reply ${n}` },
    ];
    vi.mocked(cachedResponse).mockReturnValue({
      ...conversation,
      messages: [...turn(0), ...turn(1)],
      earlier: 0,
    });
    let respond!: () => void;
    const paths: string[] = [];
    const serve = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
      if (path === "/bots/shared/draft") return Promise.resolve(null) as never;
      if (!path.startsWith("/bots/shared/conversation?")) return serve(path, init);
      paths.push(path);
      if (path.includes("start=p0"))
        return Promise.resolve({
          ...conversation,
          messages: [...turn(0), ...turn(1), ...turn(2)],
          earlier: 0,
        }) as never;
      return new Promise((resolve) => {
        respond = () =>
          resolve({ ...conversation, messages: [...turn(1), ...turn(2)], earlier: 2 });
      }) as never;
    });
    const size = transcriptSize();
    try {
      await renderApp();
      expect(container.querySelector('[data-message-id="p0"]')).not.toBeNull();
      const transcript = container.querySelector<HTMLElement>(".transcript")!;
      transcript.scrollTop = 300;
      await scrolled(transcript);
      await act(async () => respond());
      expect(paths).toEqual([
        "/bots/shared/conversation?turns=20&compactTools=1&livePreviews=1",
        "/bots/shared/conversation?start=p0&compactTools=1&livePreviews=1",
      ]);
      expect(container.querySelector('[data-message-id="p0"]')).not.toBeNull();
      expect(container.querySelector('[data-message-id="a2"]')).not.toBeNull();
    } finally {
      size.mockRestore();
      vi.mocked(cachedResponse).mockReset();
    }
  });

  it("holds the reader in place when an image above them finishes loading", async () => {
    const resized: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    let readingTop = 150;
    const size = transcriptSize();
    const rects = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const top = this.classList.contains("transcript")
        ? 100
        : (this as HTMLElement).dataset.messageId === "answer-one"
          ? readingTop
          : 0;
      return { top, bottom: top + 100 } as DOMRect;
    });
    try {
      await renderApp();
      await advance(20);
      const transcript = container.querySelector<HTMLElement>(".transcript")!;
      transcript.scrollTop = 300;
      await scrolled(transcript);
      readingTop = 400;
      await act(async () => resized.forEach((callback) => callback()));
      expect(transcript.scrollTop).toBe(550);
    } finally {
      size.mockRestore();
      rects.mockRestore();
    }
  });

  it("counts a reply as new when its text arrives after its reasoning was seen", async () => {
    allowReadPosition();
    conversation.messages.push({
      id: "live",
      role: "assistant",
      text: "",
      reasoning: "Checking the pantry",
    });
    const size = transcriptSize();
    try {
      await renderApp();
      await advance(20);
      const transcript = container.querySelector<HTMLElement>(".transcript")!;
      transcript.scrollTop = 300;
      await scrolled(transcript);
      conversation = {
        ...conversation,
        messages: [
          conversation.messages[0],
          { id: "live", role: "assistant", text: "Pot roast tonight" },
        ],
      };
      await changed();
      expect(container.querySelector(".jump-latest")!.textContent).toBe("1 new message");
    } finally {
      size.mockRestore();
    }
  });

  it("does not count a progress line as a new message while reading earlier ones", async () => {
    allowReadPosition();
    const size = transcriptSize();
    try {
      await renderApp();
      await advance(20);
      const transcript = container.querySelector<HTMLElement>(".transcript")!;
      transcript.scrollTop = 300;
      await scrolled(transcript);
      conversation = {
        ...conversation,
        messages: [
          ...conversation.messages,
          {
            id: "note",
            role: "assistant",
            text: "I will check the forecast first.",
            interim: true,
          },
        ],
      };
      await changed();
      expect(container.querySelector(".jump-latest")!.textContent).toBe("Jump to latest");
      conversation = {
        ...conversation,
        messages: [...conversation.messages, { id: "fresh", role: "assistant", text: "Sunny." }],
      };
      await changed();
      expect(container.querySelector(".jump-latest")!.textContent).toBe("1 new message");
    } finally {
      size.mockRestore();
    }
  });

  it("counts replies that arrive while reading earlier messages and jumps back to them", async () => {
    allowReadPosition();
    const size = transcriptSize();
    try {
      await renderApp();
      await advance(20);
      const transcript = container.querySelector<HTMLElement>(".transcript")!;
      transcript.scrollTop = 300;
      await scrolled(transcript);
      expect(container.querySelector(".jump-latest")!.textContent).toBe("Jump to latest");
      conversation = {
        ...conversation,
        messages: [
          ...conversation.messages,
          { id: "fresh", role: "assistant", text: "Fresh reply" },
        ],
      };
      await changed();
      expect(transcript.scrollTop).toBe(300);
      expect(container.querySelector(".jump-latest")!.textContent).toBe("1 new message");
      await act(async () => container.querySelector<HTMLButtonElement>(".jump-latest")!.click());
      expect(transcript.scrollTop).toBe(2000);
      expect(document.activeElement).toBe(transcript);
      expect(container.querySelector(".jump-latest")).toBeNull();
      conversation = {
        ...conversation,
        messages: [
          ...conversation.messages,
          { id: "followed", role: "assistant", text: "Followed reply" },
        ],
      };
      transcript.scrollTop = 1700;
      await changed();
      expect(transcript.scrollTop).toBe(2000);
    } finally {
      size.mockRestore();
    }
  });

  it("saves the visible message anchor while reading older messages", async () => {
    allowReadPosition();
    conversation.messages.push({ id: "latest-answer", role: "assistant", text: "Latest answer" });
    await renderApp();
    await advance(20);
    const transcript = container.querySelector<HTMLElement>(".transcript")!;
    Object.defineProperties(transcript, {
      scrollHeight: { value: 2000 },
      clientHeight: { value: 300 },
    });
    transcript.scrollTop = 300;
    transcript.getBoundingClientRect = () => ({ top: 100, bottom: 400 }) as DOMRect;
    container.querySelector<HTMLElement>('[data-message-id="answer-one"]')!.getBoundingClientRect =
      () => ({ top: 80, bottom: 220 }) as DOMRect;
    container.querySelector<HTMLElement>(
      '[data-message-id="latest-answer"]',
    )!.getBoundingClientRect = () => ({ top: 1800, bottom: 1900 }) as DOMRect;
    await scrolled(transcript);
    await advance(310);
    expect(write).toHaveBeenCalledWith(
      "/bots/shared/read-position",
      { scrollTop: 300, messageId: "answer-one" },
      "PUT",
    );
  });

  it("gives an unconfigured household a concrete setup action and rechecks saved settings", async () => {
    await act(async () => root.render(createElement(SignIn, { onSuccess: vi.fn() })));
    expect(container.textContent).toContain("pnpm run setup");
    expect(container.textContent).toContain("Start on the computer running this app");
    const button = Array.from(container.querySelectorAll("button")).find(
      (node) => node.textContent === "Check now",
    )!;
    expect(button).toBeDefined();
    expect(googleScript()).toBeNull();
    authConfig = { localDevAuth: true };
    await act(async () => button.click());
    expect(container.textContent).toContain("Enter local workspace");
    expect(container.textContent).not.toContain("Start on the computer running this app");
  });

  it("keeps a Google script failure visible during config polling and retries the script explicitly", async () => {
    authConfig = { localDevAuth: false, googleClientId: "household-client" };
    await act(async () => root.render(createElement(SignIn, { onSuccess: vi.fn() })));
    const failed = googleScript();
    expect(failed).toBeDefined();
    await act(async () => failed.dispatchEvent(new Event("error")));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Google sign-in couldn't load",
    );
    await advance(8000);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Google sign-in couldn't load",
    );
    const retry = Array.from(container.querySelectorAll("button")).find(
      (node) => node.textContent === "Try again",
    )!;
    await act(async () => retry.click());
    expect(googleScript()).not.toBe(failed);
    expect(failed.isConnected).toBe(false);
    const initialize = vi.fn(),
      renderButton = vi.fn((element: HTMLElement) => {
        element.textContent = "Google sign-in ready";
      });
    Object.defineProperty(window, "google", {
      configurable: true,
      value: { accounts: { id: { initialize, renderButton } } },
    });
    await act(async () => googleScript().dispatchEvent(new Event("load")));
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(renderButton).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  // Nothing is waited out when there is nothing to wait for. A grace period here would show the
  // "create an assistant" welcome for three seconds first.
  it("shows a household whose first bootstrap finds the runtime down at once, with its reason", async () => {
    boot = { ...boot, bots: [], connection: { connected: false, code: "closed" } };
    history.replaceState(null, "", "/");
    await renderApp();
    const notice = container.querySelector('[aria-label="Assistant connection"]')!;
    expect(notice.querySelector("h2")!.textContent).toBe("Your assistants aren't answering");
    expect(button("Reconnect now", notice)).toBeDefined();
    expect(container.textContent).not.toContain("A little less to carry.");
  });

  it("shows a connection that now needs a person at once, with the check it needs", async () => {
    await renderApp();
    expect(container.querySelector('[aria-label="Assistant connection"]')).toBeNull();
    boot = { ...boot, connection: { connected: false, code: "not_configured" } };
    await act(async () => window.dispatchEvent(new Event("online")));
    const notice = container.querySelector('[aria-label="Assistant connection"]')!;
    expect(notice.querySelector("h2")!.textContent).toBe("Set up your assistants");
    expect(button("Check connection", notice)).toBeDefined();
  });

  it("coalesces a focus, visibility and online storm into one outstanding bootstrap read", async () => {
    await renderApp();
    const initial = vi
      .mocked(api)
      .mock.calls.filter(([path]) => path === "/bootstrap?roster=lean").length;
    let finish!: (value: Bootstrap) => void;
    pendingBootstrap = new Promise((resolve) => {
      finish = resolve;
    });
    await act(async () => {
      for (let i = 0; i < 8; i++) {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("visibilitychange"));
      }
    });
    expect(
      vi.mocked(api).mock.calls.filter(([path]) => path === "/bootstrap?roster=lean"),
    ).toHaveLength(initial + 1);
    await act(async () => {
      finish(boot);
    });
    expect(container.querySelector("textarea")?.value).toBe("My unsent draft");
  });

  describe("bootstrap reads when returning to the app", () => {
    const reads = () =>
      vi.mocked(api).mock.calls.filter(([path]) => path === "/bootstrap?roster=lean").length;
    const returnTo = async () => {
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };

    it("skips a focus or visibility read right after a successful one, and reads once that is stale", async () => {
      await renderApp();
      const initial = reads();
      await returnTo();
      await advance(4_000);
      await returnTo();
      expect(reads()).toBe(initial);
      await advance(1_000);
      await returnTo();
      expect(reads()).toBe(initial + 1);
      // The read just made is fresh in turn.
      await returnTo();
      expect(reads()).toBe(initial + 1);
    });

    it("reads at once when the connection comes back, however recent the last read", async () => {
      await renderApp();
      const initial = reads();
      Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
      await act(async () => window.dispatchEvent(new Event("offline")));
      expect(
        Array.from(container.querySelectorAll("button")).some(
          (node) => node.textContent === "Reconnect now",
        ),
      ).toBe(false);
      await returnTo();
      expect(reads()).toBe(initial);
      Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
      await act(async () => window.dispatchEvent(new Event("online")));
      expect(reads()).toBe(initial + 1);
    });

    it("does not hold back the next look after a read that failed or found the runtime down", async () => {
      const original = vi.mocked(api).getMockImplementation()!;
      let failing = true;
      vi.mocked(api).mockImplementation(async <T>(path: string, init?: RequestInit) => {
        if (path === "/bootstrap?roster=lean" && failing) throw new Error("network");
        return (await original(path, init)) as T;
      });
      await renderApp();
      const initial = reads();
      await returnTo();
      expect(reads()).toBe(initial + 1);
      failing = false;
      runtimeDown = true;
      boot = { ...boot, bots: [], connection: { connected: false, code: "closed" } };
      await returnTo();
      expect(reads()).toBe(initial + 2);
      await returnTo();
      expect(reads()).toBe(initial + 3);
    });

    it("reads on the next focus after a read that failed, even right after an earlier success", async () => {
      const original = vi.mocked(api).getMockImplementation()!;
      let failing = false;
      vi.mocked(api).mockImplementation(async <T>(path: string, init?: RequestInit) => {
        if (path === "/bootstrap?roster=lean" && failing) throw new Error("network");
        return (await original(path, init)) as T;
      });
      await renderApp();
      const initial = reads();
      // Coming back online always reads; this one fails, so what the app shows is no longer trusted.
      failing = true;
      await act(async () => window.dispatchEvent(new Event("online")));
      expect(reads()).toBe(initial + 1);
      failing = false;
      // Before the failed read's own retry, which would answer it first.
      await advance(BOOTSTRAP_RETRY_MS[0] - 1);
      await returnTo();
      expect(reads()).toBe(initial + 2);
    });

    it("reads on the next focus after a read that found the runtime down, even right after an earlier success", async () => {
      await renderApp();
      const initial = reads();
      const healthy = boot;
      boot = { ...boot, bots: [], connection: { connected: false, code: "closed" } };
      await act(async () => window.dispatchEvent(new Event("online")));
      expect(reads()).toBe(initial + 1);
      boot = healthy;
      await advance(BOOTSTRAP_RETRY_MS[0] - 1);
      await returnTo();
      expect(reads()).toBe(initial + 2);
    });

    // One failed bootstrap used to leave the app showing the loss until the stream reconnected or the
    // 45-second poll came round, however soon the app answered again.
    describe("after a loss", () => {
      let failing: boolean;
      const failable = () => {
        const original = vi.mocked(api).getMockImplementation()!;
        failing = false;
        vi.mocked(api).mockImplementation(async <T>(path: string, init?: RequestInit) => {
          if (path === "/bootstrap?roster=lean" && failing) throw new Error("network");
          return (await original(path, init)) as T;
        });
      };
      const online = () => act(async () => window.dispatchEvent(new Event("online")));

      it("reads again 1, 2, 4, 8 and 16 seconds after failed reads in a row, then leaves it to the 45-second poll", async () => {
        failable();
        await renderApp();
        const initial = reads();
        failing = true;
        await online();
        let expected = initial + 1;
        for (const wait of BOOTSTRAP_RETRY_MS) {
          await advance(wait - 1);
          expect(reads()).toBe(expected);
          await advance(1);
          expect(reads()).toBe(++expected);
        }
        // 31 seconds in: nothing more until the poll, 45 seconds after the page opened.
        await advance(13_999);
        expect(reads()).toBe(expected);
        await advance(1);
        expect(reads()).toBe(expected + 1);
        // The poll's failed read sets no retry of its own.
        await advance(BOOTSTRAP_RETRY_MS[0] + BOOTSTRAP_RETRY_MS[1]);
        expect(reads()).toBe(expected + 1);
      });

      it("stops once a read finds the runtime connected, and starts the waits over for the next loss", async () => {
        failable();
        await renderApp();
        const initial = reads();
        failing = true;
        await online();
        failing = false;
        await advance(BOOTSTRAP_RETRY_MS[0]);
        expect(reads()).toBe(initial + 2);
        await advance(BOOTSTRAP_RETRY_MS[1] + BOOTSTRAP_RETRY_MS[2]);
        expect(reads()).toBe(initial + 2);
        failing = true;
        await online();
        await advance(BOOTSTRAP_RETRY_MS[0]);
        expect(reads()).toBe(initial + 4);
      });

      it("reads again after a bootstrap that answered but found the runtime down", async () => {
        await renderApp();
        const initial = reads();
        boot = { ...boot, bots: [], connection: { connected: false, code: "closed" } };
        await online();
        await advance(BOOTSTRAP_RETRY_MS[0] - 1);
        expect(reads()).toBe(initial + 1);
        await advance(1);
        expect(reads()).toBe(initial + 2);
      });

      // The runtime answers, but the server could not refresh its roster and says so by marking the rows.
      it("reads again after a bootstrap whose roster the server could not refresh", async () => {
        await renderApp();
        const initial = reads();
        boot = {
          ...boot,
          bots: boot.bots.map((bot) => ({ ...bot, activity: "disconnected" as const })),
        };
        await online();
        await advance(BOOTSTRAP_RETRY_MS[0] - 1);
        expect(reads()).toBe(initial + 1);
        await advance(1);
        expect(reads()).toBe(initial + 2);
      });

      // Being shown again or back online reads anyway, so a retry made meanwhile would only fail.
      it.each([
        [
          "the device is offline",
          () => vi.spyOn(navigator, "onLine", "get").mockReturnValue(false),
        ],
        [
          "the page is hidden",
          () => vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden"),
        ],
      ])("makes no retry while %s", async (_name, away) => {
        failable();
        await renderApp();
        const initial = reads();
        failing = true;
        await online();
        const spy = away();
        await advance(BOOTSTRAP_RETRY_MS[0] + BOOTSTRAP_RETRY_MS[1]);
        spy.mockRestore();
        expect(reads()).toBe(initial + 1);
      });

      it("drops the retry it was waiting for when another read finds the runtime connected first", async () => {
        failable();
        await renderApp();
        const initial = reads();
        failing = true;
        await online();
        failing = false;
        await advance(BOOTSTRAP_RETRY_MS[0] - 1);
        await online();
        expect(reads()).toBe(initial + 2);
        await advance(BOOTSTRAP_RETRY_MS[0]);
        expect(reads()).toBe(initial + 2);
      });

      // A read can be answered after the page that asked it is gone, as when the app is torn down mid-read.
      it("sets no retry for a read that fails after the app is unmounted", async () => {
        await renderApp();
        const initial = reads();
        let fail!: (error: Error) => void;
        pendingBootstrap = new Promise<Bootstrap>((_resolve, reject) => {
          fail = reject;
        });
        await online();
        expect(reads()).toBe(initial + 1);
        await act(async () => root.unmount());
        pendingBootstrap = undefined;
        await act(async () => fail(new Error("network")));
        await advance(BOOTSTRAP_RETRY_MS[0] + BOOTSTRAP_RETRY_MS[1]);
        expect(reads()).toBe(initial + 1);
      });

      // A page that never drew an account shows sign-in in place when its session is refused, so the
      // retry an earlier failed read set is still pending then.
      it("makes no retry once the sign-in page shows", async () => {
        failable();
        failing = true;
        await renderApp();
        expect(reads()).toBe(1);
        failing = false;
        const original = vi.mocked(api).getMockImplementation()!;
        vi.mocked(api).mockImplementation(async <T>(path: string, init?: RequestInit) => {
          if (path === "/bootstrap?roster=lean") throw new ApiError("Sign in to continue.", 401);
          return (await original(path, init)) as T;
        });
        await online();
        expect(reads()).toBe(2);
        await advance(BOOTSTRAP_RETRY_MS[0] + BOOTSTRAP_RETRY_MS[1]);
        expect(reads()).toBe(2);
      });
    });

    it("still reads for a roster change the server announces, however recent the last read", async () => {
      await renderApp();
      await advance(0);
      const initial = reads();
      await act(async () => {
        for (const stream of FakeEventSource.streams)
          if (stream.url === "/api/events?ping=10") stream.emit("roster", "roster");
      });
      expect(reads()).toBe(initial + 1);
    });
  });

  it("falls back to an existing bot when a saved default and deep link no longer exist", async () => {
    boot.preferences.defaultBotId = "removed";
    history.replaceState(null, "", "/?bot=removed");
    await renderApp();
    expect(new URL(location.href).searchParams.get("bot")).toBe("shared");
    expect(container.querySelector(".transcript")?.textContent).toContain(
      "Existing canonical answer",
    );
    expect(vi.mocked(api).mock.calls.some(([path]) => path.includes("/bots/removed/"))).toBe(false);
  });

  it("ignores an old identity send response without clearing the new identity draft or replaying work", async () => {
    let finish!: (receipt: { requestId: string; status: "accepted" }) => void;
    const response = new Promise<{ requestId: string; status: "accepted" }>((resolve) => {
      finish = resolve;
    });
    vi.mocked(write).mockImplementation((path: string, _value?: unknown, method = "POST") =>
      path === "/bots/shared/messages" && method === "POST"
        ? (response as never)
        : unconfiguredClientApi(method, path),
    );
    await renderApp();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
    );
    const admission = vi
      .mocked(write)
      .mock.calls.find(([path]) => path === "/bots/shared/messages")!;
    const requestId = (admission[1] as { requestId: string }).requestId;
    expect(requestId).toBeDefined();
    // A focus right after a bootstrap is skipped, so the second member's account is seen on a later one.
    await advance(5_000);
    boot = {
      ...boot,
      user: { id: "two", name: "Two", email: "two@example.test" },
      csrfToken: "csrf-two",
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    await advance(0);
    expect(container.querySelector("textarea")?.value).toBe("Second member draft");
    await act(async () => finish({ requestId, status: "accepted" }));
    expect(container.querySelector("textarea")?.value).toBe("Second member draft");
    expect(JSON.parse(localStorage.getItem("agent-interface:draft:one:shared")!).text).toBe(
      "My unsent draft",
    );
    expect(
      vi.mocked(write).mock.calls.filter(([path]) => path === "/bots/shared/messages"),
    ).toHaveLength(1);
  });

  it.each(["receipt", "failure"])(
    "ignores an old identity retry %s while the next identity is sending",
    async (outcome) => {
      const pending = {
        requestId: "saved-request",
        botId: "shared",
        text: "My unsent draft",
        attachments: [],
        reviewedInterruption: false,
      };
      localStorage.setItem("agent-interface:submission:one:shared", JSON.stringify(pending));
      const original = vi.mocked(api).getMockImplementation()!;
      vi.mocked(api).mockImplementation(async <T>(path: string, init?: RequestInit) =>
        path === "/submissions/saved-request"
          ? ({ requestId: "saved-request", status: "uncertain" } as T)
          : ((await original(path, init)) as T),
      );
      let finish!: () => void;
      const retry = new Promise((resolve, reject) => {
        finish = () =>
          outcome === "receipt"
            ? resolve({
                requestId: "saved-request",
                status: "rejected",
                message: "Old account rejection",
              })
            : reject(new Error("Old account retry failure"));
      });
      vi.mocked(write)
        .mockReturnValueOnce(retry)
        .mockReturnValueOnce(new Promise(() => {}));
      await renderApp();
      const button = Array.from(container.querySelectorAll("button")).find(
        (node) => node.textContent === "Retry this saved message",
      )!;
      await act(async () => button.click());
      // A focus right after a bootstrap is skipped, so the second member's account is seen on a later one.
      await advance(5_000);
      boot = {
        ...boot,
        user: { id: "two", name: "Two", email: "two@example.test" },
        csrfToken: "csrf-two",
      };
      await act(async () => window.dispatchEvent(new Event("focus")));
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
      );
      expect(
        vi.mocked(write).mock.calls.filter(([path]) => path === "/bots/shared/messages"),
      ).toHaveLength(2);
      await act(async () => finish());
      expect(container.textContent).not.toContain("Old account");
      // The composer is free while the message sends; the draft keeps it until the runtime answers.
      expect(container.querySelector("textarea")?.value).toBe("");
      expect(container.querySelector(".message-sending")?.textContent).toContain(
        "Second member draft",
      );
      expect(JSON.parse(localStorage.getItem("agent-interface:draft:two:shared")!).text).toBe(
        "Second member draft",
      );
      // An in-flight send only spins the send button; Retry returns if it ends without a receipt.
      expect(
        Array.from(container.querySelectorAll("button")).some(
          (node) => node.textContent === "Retry this saved message",
        ),
      ).toBe(false);
      expect(
        container.querySelector('[aria-label="Send message"]')?.getAttribute("aria-busy"),
      ).toBe("true");
      expect(
        JSON.parse(localStorage.getItem("agent-interface:submission:one:shared")!).requestId,
      ).toBe("saved-request");
    },
  );

  it.each(["admission", "reconciliation"])(
    "clears local state after a deferred %s receipt without writing draft data over another device",
    async (mode) => {
      let finish!: (receipt: { requestId: string; status: "accepted" }) => void;
      const response = new Promise<{ requestId: string; status: "accepted" }>((resolve) => {
        finish = resolve;
      });
      let requestId = "saved-request";
      if (mode === "reconciliation") {
        localStorage.setItem(
          "agent-interface:draft:one:shared",
          JSON.stringify({
            text: "My unsent draft",
            attachments: [],
            botId: "shared",
            userId: "one",
            dirty: true,
            sentHash: JSON.stringify(["My unsent draft", []]),
            sentSeq: 0,
          }),
        );
        localStorage.setItem(
          "agent-interface:submission:one:shared",
          JSON.stringify({
            requestId,
            botId: "shared",
            text: "My unsent draft",
            attachments: [],
            reviewedInterruption: false,
          }),
        );
        const original = vi.mocked(api).getMockImplementation()!;
        vi.mocked(api).mockImplementation(async <T>(path: string, init?: RequestInit) =>
          path === `/submissions/${requestId}`
            ? ((await response) as T)
            : ((await original(path, init)) as T),
        );
      } else {
        vi.mocked(write).mockImplementation((path: string, _value?: unknown, method = "POST") =>
          path === "/bots/shared/messages" && method === "POST"
            ? (response as never)
            : unconfiguredClientApi(method, path),
        );
      }
      await renderApp();
      await advance(400);
      if (mode === "admission") {
        await typeInto(container.querySelector("textarea")!, "Edited immediately before sending");
        await act(async () =>
          container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
        );
        requestId = (
          vi.mocked(write).mock.calls.find(([path]) => path === "/bots/shared/messages")![1] as {
            requestId: string;
          }
        ).requestId;
      }
      vi.mocked(write).mockClear();
      await advance(400);
      expect(
        vi
          .mocked(write)
          .mock.calls.some(
            ([path, _, method]) => path === "/bots/shared/draft" && method === "PUT",
          ),
      ).toBe(false);
      await act(async () => finish({ requestId, status: "accepted" }));
      await advance(400);
      expect(container.querySelector("textarea")?.value).toBe("");
      expect(
        vi.mocked(write).mock.calls.some(([path]) => path === "/bots/shared/draft/clear"),
      ).toBe(false);
      expect(
        vi
          .mocked(write)
          .mock.calls.some(
            ([path, value, method]) =>
              path === "/bots/shared/draft" &&
              method === "PUT" &&
              (value as { text?: string }).text === "",
          ),
      ).toBe(false);
    },
  );

  it("refreshes a clean cached draft from a newer server draft after remount without writing hydration back", async () => {
    await renderApp();
    await advance(400);
    expect(write).not.toHaveBeenCalled();
    const original = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async <T>(path: string, init?: RequestInit) =>
      path === "/bots/shared/draft"
        ? ({ text: "New draft from my phone", attachments: [] } as T)
        : ((await original(path, init)) as T),
    );
    await act(async () => root.unmount());
    await renderApp();
    await advance(400);
    expect(container.querySelector("textarea")?.value).toBe("New draft from my phone");
    expect(JSON.parse(localStorage.getItem("agent-interface:draft:one:shared")!).text).toBe(
      "New draft from my phone",
    );
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps a dirty offline edit through remount and saves it once the connection returns", async () => {
    await renderApp();
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    await act(async () => window.dispatchEvent(new Event("offline")));
    await typeInto(container.querySelector("textarea")!, "Written while offline");
    await advance(400);
    const key = "agent-interface:draft:one:shared";
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      text: "Written while offline",
      dirty: true,
    });
    expect(write).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    await renderApp();
    expect(container.querySelector("textarea")?.value).toBe("Written while offline");
    // The server answers a save with the draft it now holds.
    vi.mocked(write).mockImplementation((path: string, value: unknown, method = "POST") =>
      path === "/bots/shared/draft" && method === "PUT"
        ? (Promise.resolve({
            ...(value as object),
            revision: 1,
            reason: "edit",
            sentRevision: 0,
          }) as never)
        : unconfiguredClientApi(method, path),
    );
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    await act(async () => window.dispatchEvent(new Event("online")));
    await advance(400);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "/bots/shared/draft",
      { text: "Written while offline", attachments: [], baseRevision: 0 },
      "PUT",
    );
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      text: "Written while offline",
      dirty: false,
    });
    expect(container.querySelector("textarea")?.value).toBe("Written while offline");
  });
});
it.each(["", "?bot=shared"])(
  "uses Today only when initial navigation has no explicit conversation: %s",
  async (query) => {
    boot.preferences.startPage = undefined;
    const previous = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation((path: string, init?: RequestInit) =>
      path === "/today" || path === "/today?pending=1"
        ? (Promise.resolve({
            generatedAt: new Date().toISOString(),
            since: new Date().toISOString(),
            frontier: "0",
            hasMore: false,
            items: [],
            events: [],
            unavailableBots: [],
            upcoming: [],
          }) as never)
        : previous(path, init),
    );
    history.replaceState(null, "", `/${query}`);
    await renderApp();
    await loaded();
    expect(!!container.querySelector(".today-panel")).toBe(!query);
    expect(!!container.querySelector(".transcript")).toBe(!!query);
  },
);
it("offers example requests in an empty chat, adding to the draft without sending", async () => {
  conversation.messages = [];
  boot.bots[0].description = "Plan easy family dinners";
  await renderApp();
  await advance(20);
  expect(container.querySelector(".empty-state h2")!.textContent).toBe(
    `What can ${boot.bots[0].name} help with?`,
  );
  expect(container.querySelector(".empty-state p")!.textContent).toBe("Plan easy family dinners");
  const examples = [...container.querySelectorAll<HTMLButtonElement>(".empty-state button")];
  expect(examples.map((example) => example.textContent)).toEqual([
    "What can you help me with?",
    "Help me plan my week.",
    "Ask me what you need to know to help me well.",
  ]);
  await act(async () => examples[1]!.click());
  expect(container.querySelector("textarea")!.value).toBe(
    "My unsent draft\n\nHelp me plan my week.",
  );
  expect(write).not.toHaveBeenCalledWith("/bots/shared/messages", expect.anything());
});
it("lets the next sign-in send after signing out while a send was unanswered", async () => {
  for (const [name, open] of [
    ["showModal", true],
    ["close", false],
  ] as const)
    Object.defineProperty(HTMLDialogElement.prototype, name, {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = open;
      },
    });
  authConfig = { localDevAuth: true };
  const previous = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
    if (path.startsWith("/submissions/")) return Promise.resolve({ status: "rejected" }) as never;
    if (path === "/usage/accounts")
      return Promise.resolve({ accounts: [], unavailableBots: [] }) as never;
    if (path === "/mac/devices")
      return Promise.resolve({ available: false, reason: "", devices: [] }) as never;
    return previous(path, init);
  });
  vi.mocked(write).mockImplementation((path: string, _value?: unknown, method = "POST") => {
    if (path === "/bots/shared/messages" && method === "POST")
      return new Promise(() => {}) as never;
    if (path === "/auth/logout" && method === "POST") return Promise.resolve({}) as never;
    if (path === "/auth/local" && method === "POST") return Promise.resolve({}) as never;
    return unconfiguredClientApi(method, path);
  });
  await renderApp();
  await advance(400);
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
  );
  // The avatar opens the profile menu; Settings is one of its items.
  await act(async () => container.querySelector<HTMLButtonElement>(".home-account")!.click());
  await act(async () =>
    [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent === "Settings")!
      .click(),
  );
  await loaded();
  await act(async () => button("Sign out").click());
  await act(async () =>
    container.querySelector<HTMLButtonElement>(".settings-confirmation .danger")!.click(),
  );
  expect(container.querySelector(".sign-in")).not.toBeNull();
  await act(async () => button("Enter local workspace").click());
  await advance(2500);
  expect(container.textContent).not.toContain("Checking whether your last message arrived");
  expect(container.querySelector("textarea")?.value).toBe("My unsent draft");
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.disabled).toBe(
    false,
  );
});
it("fits a restored multi-line draft when returning to the conversation where CSS cannot size it", async () => {
  // Browsers without field-sizing: content fall back to the script.
  vi.spyOn(CSS, "supports").mockImplementation((property) => property !== "field-sizing");
  Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return this.value.split("\n").length * 24;
    },
  });
  try {
    const previous = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation((path: string, init?: RequestInit) =>
      path === "/bots/shared/draft"
        ? (Promise.resolve({ text: "Milk\nEggs\nFlour\nButter", attachments: [] }) as never)
        : path === "/today" || path === "/today?pending=1"
          ? (Promise.resolve({
              generatedAt: new Date().toISOString(),
              since: new Date().toISOString(),
              frontier: "0",
              hasMore: false,
              items: [],
              events: [],
              unavailableBots: [],
              upcoming: [],
            }) as never)
          : previous(path, init),
    );
    await renderApp();
    expect(container.querySelector("textarea")!.style.height).toBe("96px");
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>(".home-links button")]
        .find((node) => node.textContent?.includes("Today"))!
        .click(),
    );
    expect(container.querySelector("textarea")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".bot-item")!.click());
    expect(container.querySelector("textarea")!.style.height).toBe("96px");
  } finally {
    Reflect.deleteProperty(HTMLTextAreaElement.prototype, "scrollHeight");
  }
});
describe("pushed conversation updates", () => {
  const reads = () =>
    vi
      .mocked(api)
      .mock.calls.filter(([path]) => String(path).startsWith("/bots/shared/conversation?")).length;
  const opened = async () => {
    await renderApp();
    await advance(20);
    expect(FakeEventSource.created).toEqual([
      "/api/events?ping=10",
      "/api/bots/shared/events?inflight=3&drafts=1&queue=1&livePreviews=1&ping=10",
    ]);
    const stream = [...FakeEventSource.streams].find((stream) => stream.url.includes("/bots/"))!;
    // A change between the first read and the subscription would be lost, so connecting reloads.
    const before = reads();
    await act(async () => stream.connect());
    await advance(0);
    expect(reads()).toBe(before + 1);
    return stream;
  };
  it("refetches on each change notice, and polls every 2 minutes while the stream is live and every 30 seconds while it is down", async () => {
    const stream = await opened();
    const first = reads();
    conversation = {
      ...conversation,
      messages: [
        ...conversation.messages,
        { id: "answer-two", role: "assistant", text: "Pushed answer" },
      ],
    };
    await act(async () => stream.emit("message", "change"));
    await advance(20);
    expect(reads()).toBe(first + 1);
    expect(container.textContent).toContain("Pushed answer");
    // A live stream is the fast path, and the poll slows down to a safety net: nothing for almost 2 minutes,
    // then a read at the first 30-second tick 2 minutes after the last read.
    for (let tick = 0; tick < 12; tick++) {
      await act(async () => stream.emit("ping", "10"));
      await advance(10_000);
    }
    expect(reads()).toBe(first + 1);
    for (let tick = 0; tick < 3; tick++) {
      await act(async () => stream.emit("ping", "10"));
      await advance(10_000);
    }
    expect(reads(), "the slow poll never stops").toBe(first + 2);
    // A drop: the stream retries within 2 seconds, and the poll reads at its next tick until the stream is back.
    await act(async () => stream.drop());
    await advance(30_000);
    expect(reads()).toBe(first + 3);
    const findReplacement = () =>
      [...FakeEventSource.streams].find((item) => item.url.includes("/bots/"));
    while (!findReplacement()) await advance(1_000);
    const replacement = findReplacement()!;
    expect(replacement).not.toBe(stream);
    await act(async () => {
      replacement.connect();
      replacement.emit("ping", "10");
    });
    await advance(20);
    expect(reads(), "connecting reads, as notices sent meanwhile are lost").toBe(first + 4);
    for (let tick = 0; tick < 6; tick++) {
      await act(async () => replacement.emit("ping", "10"));
      await advance(10_000);
    }
    expect(reads()).toBe(first + 4);
  });
  it("reloads after each reconnect, retries a refused stream within 2 seconds, and replaces a silent one within 25 seconds and its retry", async () => {
    const stream = await opened();
    const first = reads();
    // A reconnect means notices sent meanwhile were lost, so it reloads.
    await act(async () => stream.connect());
    await advance(20);
    expect(reads()).toBe(first + 1);
    // A refusal is never retried by EventSource itself. The stream's retry is 1 to 2 seconds, not the next poll.
    await act(async () => stream.fail());
    await advance(2_000);
    expect(FakeEventSource.created.filter((url) => url.includes("/bots/"))).toHaveLength(2);
    const replacement = [...FakeEventSource.streams].find((stream) =>
      stream.url.includes("/bots/"),
    )!;
    const replaced = reads();
    await act(async () => replacement.connect());
    await advance(0);
    expect(reads()).toBe(replaced + 1);
    // A `?ping=10` server pings at once and every 10 seconds. 25 seconds without an event is a dead
    // connection, which the stream's own watchdog replaces without waiting for a poll.
    await act(async () => replacement.emit("ping", "10"));
    await advance(24_999);
    expect(replacement.readyState).toBe(FakeEventSource.OPEN);
    await advance(2);
    expect(replacement.readyState).toBe(FakeEventSource.CLOSED);
    // The replacement greeted but never proved itself, so this is the second failure in a row: 2 to 4 seconds.
    await advance(4_000);
    expect(FakeEventSource.created.filter((url) => url.includes("/bots/"))).toHaveLength(3);
    expect(FakeEventSource.streams.size).toBe(2);
  });
  it("closes the stream and stops polling while hidden, then refreshes at once when shown", async () => {
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    try {
      await opened();
      const shown = async (state: DocumentVisibilityState) => {
        visibility = state;
        await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      };
      await shown("hidden");
      expect(FakeEventSource.streams.size).toBe(0);
      const hidden = reads();
      await advance(120_000);
      expect(reads()).toBe(hidden);
      await shown("visible");
      await advance(0);
      expect(reads()).toBe(hidden + 1);
      expect(FakeEventSource.created.filter((url) => url.includes("/bots/"))).toHaveLength(2);
      expect(FakeEventSource.streams.size).toBe(2);
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
  });
});
