// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { api, uploadFile, write } from "../src/client-api";
import { resetStrictClientApi, unconfiguredClientApi } from "./helpers/request-mock";
import { TranscriptTools } from "../src/app/ReplyActions";
import { EmailDraftCard } from "../src/components/EmailDraftCard";
import { FormReplyCard } from "../src/components/FormReplyCard";
import { InlineUi } from "../src/components/InlineUi";
import { ReplyCards } from "../src/components/ReplyCards";
import { formReplyKey } from "../src/app/storage";
import { formRequestId } from "../src/shared/retry-id";
import { defaultPreferences } from "../src/shared/types";
import type { Bootstrap, Conversation } from "../src/shared/types";
import type { SavedItem } from "../src/shared/discovery";
import type { EmailCard, FormCard, ReplyDocument } from "../src/shared/reply-cards";
import { FakeEventSource } from "./fake-event-source";
import {
  click,
  mountRoot,
  reducedMotionOnly,
  stubMatchMedia,
  typeInto,
  waitForUi,
} from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).strictClientApi(
    await original<typeof import("../src/client-api")>(),
    { heartbeats: false },
  ),
);

const writeText = vi.fn<(value: string) => Promise<void>>();

const makeTools = (overrides: Partial<TranscriptTools> = {}): TranscriptTools => ({
  botId: "bot-1",
  sessionId: "sess-1",
  unavailable: false,
  quote: vi.fn(),
  draftUpdate: vi.fn(),
  reusePrompt: vi.fn(),
  announce: vi.fn(),
  speech: { current: null, error: null, toggle: vi.fn() },
  savedItems: new Map(),
  savingIds: new Set(),
  toggleSave: vi.fn(),
  ...overrides,
});

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  resetStrictClientApi({ api, write, uploadFile });
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  stubMatchMedia(reducedMotionOnly);
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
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
});

// tests/setup-ui.ts unmounts React, flushes one frame, and restores real timers in afterEach.

describe("EmailDraftCard inline edit and revise (#9)", () => {
  const card: EmailCard = {
    id: "email-1",
    type: "email",
    title: "Follow-up",
    to: ["sam@example.com"],
    cc: ["ann@example.com"],
    subject: "Saturday plans",
    body: "Hi Sam,\nSee you Saturday.",
  };

  it("edits To, Cc, Subject, Body in place, syncs links and copy, resets, and asks to revise", async () => {
    const tools = makeTools();
    const mount = mountRoot();
    await mount.render(
      createElement(
        TranscriptTools.Provider,
        { value: tools },
        createElement(EmailDraftCard, { card }),
      ),
    );

    await click("Edit draft", mount.container);
    const toInput = mount.container.querySelector<HTMLInputElement>(
      'input[value="sam@example.com"]',
    )!;
    const subjectInput = mount.container.querySelector<HTMLInputElement>(
      'input[value="Saturday plans"]',
    )!;
    const bodyInput = mount.container.querySelector<HTMLTextAreaElement>("textarea")!;

    await typeInto(toInput, "sam@example.com, lee@example.com");
    await typeInto(subjectInput, "Sunday brunch");
    await typeInto(bodyInput, "Hi both,\nLet's meet Sunday.");

    const mailLink = mount.container.querySelector<HTMLAnchorElement>('a[href^="mailto:"]')!;
    const gmailLink = mount.container.querySelector<HTMLAnchorElement>(
      'a[href^="https://mail.google.com"]',
    )!;
    expect(mailLink.href).toContain("mailto:sam@example.com,lee@example.com");
    expect(mailLink.href).toContain("subject=Sunday%20brunch");
    expect(gmailLink.href).toContain("su=Sunday+brunch");

    await click("Copy", mount.container);
    expect(writeText).toHaveBeenCalledWith(
      "To: sam@example.com, lee@example.com\nCc: ann@example.com\nSubject: Sunday brunch\n\nHi both,\nLet's meet Sunday.",
    );

    await click("Ask to revise", mount.container);
    expect(tools.draftUpdate).toHaveBeenCalledWith(
      'Revising email draft "Sunday brunch": ',
      expect.any(String),
    );

    await click("Reset edits", mount.container);
    expect(mount.container.querySelector<HTMLAnchorElement>('a[href^="mailto:"]')!.href).toContain(
      "subject=Saturday%20plans",
    );
    await click("Done editing", mount.container);
    expect(mount.container.querySelector(".email-draft-body")?.textContent).toBe(
      "Hi Sam,\nSee you Saturday.",
    );
  });
});

describe("Checklist & Itinerary share progress (#9)", () => {
  it("shows Share update on a checklist once an item is checked and prefills composer", async () => {
    const tools = makeTools();
    vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
      if (path === "/bots/bot-1/messages/m1/cards/groceries/state")
        return Promise.resolve({ checkedIds: [], notes: {} }) as never;
      return unconfiguredClientApi(init?.method ?? "GET", path);
    });
    vi.mocked(write).mockImplementation((path: string, _body?: unknown, method = "POST") => {
      if (path === "/bots/bot-1/messages/m1/cards/groceries/state" && method === "PUT")
        return Promise.resolve({ checkedIds: ["milk"], notes: {} }) as never;
      return unconfiguredClientApi(method, path);
    });
    const doc: ReplyDocument = {
      version: 1,
      cards: [
        {
          id: "groceries",
          type: "checklist",
          title: "Groceries",
          items: [
            { id: "milk", text: "Milk" },
            { id: "eggs", text: "Eggs" },
          ],
        },
      ],
    };
    const mount = mountRoot();
    await mount.render(
      createElement(
        TranscriptTools.Provider,
        { value: tools },
        createElement(ReplyCards, {
          document: doc,
          botId: "bot-1",
          messageId: "m1",
          userId: "u1",
        }),
      ),
    );
    await waitForUi(() =>
      expect(
        mount.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled,
      ).toBe(false),
    );
    expect(mount.container.textContent).not.toContain("Share update with assistant");

    await act(async () =>
      mount.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(),
    );
    await waitForUi(() =>
      expect(mount.container.textContent).toContain("Share update with assistant"),
    );

    await click("Share update with assistant", mount.container);
    expect(tools.draftUpdate).toHaveBeenCalledWith(
      'Update on "Groceries" (1/2 done):\n- [x] Milk\n- [ ] Eggs',
      expect.any(String),
    );
  });

  it("shows Share update on an itinerary once a note is added and prefills composer", async () => {
    const tools = makeTools();
    vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
      if (path === "/bots/bot-1/messages/m2/cards/trip/state")
        return Promise.resolve({ checkedIds: [], notes: { stop1: "Bring coats" } }) as never;
      return unconfiguredClientApi(init?.method ?? "GET", path);
    });
    const doc: ReplyDocument = {
      version: 1,
      cards: [
        {
          id: "trip",
          type: "itinerary",
          title: "Weekend trip",
          items: [{ id: "stop1", title: "Lookout point", time: "10 AM" }],
        },
      ],
    };
    const mount = mountRoot();
    await mount.render(
      createElement(
        TranscriptTools.Provider,
        { value: tools },
        createElement(ReplyCards, {
          document: doc,
          botId: "bot-1",
          messageId: "m2",
          userId: "u1",
        }),
      ),
    );
    await waitForUi(() =>
      expect(mount.container.textContent).toContain("Share update with assistant"),
    );

    await click("Share update with assistant", mount.container);
    expect(tools.draftUpdate).toHaveBeenCalledWith(
      'Notes on "Weekend trip":\n- Lookout point (10 AM): Bring coats',
      expect.any(String),
    );
  });
});

describe("FormReplyCard copy answers and edit & resend (#9)", () => {
  const card: FormCard = {
    id: "trip",
    type: "form",
    title: "Trip details",
    fields: [{ id: "city", label: "Destination", kind: "text", required: true }],
  };

  it("copies submitted answers and unlocks fields at the next attempt on Edit & resend", async () => {
    const key = formReplyKey("u1", "bot-1", "m1", card.id);
    localStorage.setItem(
      key,
      JSON.stringify({ attempt: 0, state: "sent", answers: { city: "Marfa" } }),
    );
    const nextId = await formRequestId("u1", "bot-1", "m1", card.id, 1);
    vi.mocked(write).mockImplementation((path: string, _body?: unknown, method = "POST") => {
      if (path === "/bots/bot-1/messages" && method === "POST")
        return Promise.resolve({ requestId: nextId, status: "accepted" }) as never;
      return unconfiguredClientApi(method, path);
    });

    const tools = makeTools();
    const mount = mountRoot();
    await mount.render(
      createElement(
        TranscriptTools.Provider,
        { value: tools },
        createElement(FormReplyCard, {
          card,
          botId: "bot-1",
          messageId: "m1",
          userId: "u1",
        }),
      ),
    );

    await click("Copy answers", mount.container);
    expect(writeText).toHaveBeenCalledWith('My answers to "Trip details":\n- Destination: Marfa');

    await click("Edit & resend", mount.container);
    const input = mount.container.querySelector<HTMLInputElement>('input[type="text"]')!;
    expect(input.value).toBe("Marfa");
    expect(input.disabled).toBe(false);
    await typeInto(input, "Santa Fe");
    await click("Send answers", mount.container);

    await waitForUi(() =>
      expect(write).toHaveBeenCalledWith("/bots/bot-1/messages", {
        requestId: nextId,
        text: 'My answers to "Trip details":\n- Destination: Santa Fe',
        attachments: [],
      }),
    );
  });
});

describe("InlineUi expand, copy source, and wildbots-draft bridge (#9)", () => {
  it("expands in a dialog, copies source, and safely relays wildbots-draft to the composer", async () => {
    const tools = makeTools();
    const mount = mountRoot();
    await mount.render(
      createElement(
        TranscriptTools.Provider,
        { value: tools },
        createElement(InlineUi, {
          document: { version: 1, title: "Budget calculator", html: "<div>Calc</div>" },
        }),
      ),
    );

    // Copy source inside <details>
    await click("Copy source", mount.container);
    expect(writeText).toHaveBeenCalledWith("<div>Calc</div>");

    // Expand opens modal dialog with sandboxed iframe
    const expandButton = mount.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Expand Budget calculator"]',
    )!;
    await act(async () => expandButton.click());
    const dialog = mount.container.querySelector<HTMLDialogElement>(
      "dialog.inline-ui-dialog[open]",
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector('iframe[sandbox="allow-scripts"]')).not.toBeNull();

    // PostMessage from an unrelated source is ignored
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "wildbots-draft", text: "Forged" },
          source: window,
        }),
      );
    });
    expect(tools.draftUpdate).not.toHaveBeenCalled();

    // PostMessage from the inline iframe's contentWindow prefills composer (sanitized, never auto-sends)
    const inlineFrame = mount.container.querySelector<HTMLIFrameElement>("iframe")!;
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "wildbots-draft", text: "  Summary: $420\u0000  " },
          source: inlineFrame.contentWindow,
        }),
      );
    });
    expect(tools.draftUpdate).toHaveBeenCalledWith("Summary: $420", expect.any(String));
    expect(write).not.toHaveBeenCalled();
    // Dialog closed so composer is visible
    expect(mount.container.querySelector("dialog.inline-ui-dialog[open]")).toBeNull();
  });
});

describe("Saved items hydration/unsave (#8), prompt reuse & Try again (#10)", () => {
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

  function setupApp() {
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
      if (path === "/saved") return Promise.resolve([...savedStore]) as never;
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
    let attempt = 0;
    vi.mocked(write).mockImplementation(async (path: string, body?: unknown, method = "POST") => {
      if (path === "/bots/shared/messages" && method === "POST") {
        const requestId = (body as { requestId: string }).requestId;
        sentIds.push(requestId);
        attempt++;
        if (attempt === 1) throw new Error("Connection dropped");
        if (attempt === 2) return { requestId, status: "uncertain" } as never;
        if (attempt === 3) return { requestId, status: "rejected", message: "Refused" } as never;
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

    // 2. Second tap reuses the exact same requestId, receives uncertain -> keeps requestId.
    await act(async () => tryAgain().click());
    await waitForUi(() => expect(sentIds).toHaveLength(2));
    expect(sentIds[1]).toBe(sentIds[0]);

    // 3. Third tap still reuses the same requestId, receives rejected -> clears requestId.
    await act(async () => tryAgain().click());
    await waitForUi(() => expect(sentIds).toHaveLength(3));
    expect(sentIds[2]).toBe(sentIds[0]);

    // 4. Fourth tap after refusal generates a new requestId.
    await act(async () => tryAgain().click());
    await waitForUi(() => expect(sentIds).toHaveLength(4));
    expect(sentIds[3]).not.toBe(sentIds[0]);
  });
});
