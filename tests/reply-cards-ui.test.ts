// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, uploadFile, write } from "../src/client-api";
import { resetStrictClientApi, unconfiguredClientApi } from "./helpers/request-mock";
import { TranscriptTools } from "../src/app/ReplyActions";
import { EmailDraftCard } from "../src/components/EmailDraftCard";
import { FormReplyCard } from "../src/components/FormReplyCard";
import { InlineUi } from "../src/components/InlineUi";
import { MessageMarkdown } from "../src/components/MessageMarkdown";
import { ReplyCards } from "../src/components/ReplyCards";
import { formReplyKey } from "../src/app/storage";
import { formRequestId } from "../src/shared/retry-id";
import type { EmailCard, FormCard, ReplyDocument } from "../src/shared/reply-cards";
import {
  click,
  deferredReply,
  mountRoot,
  reducedMotionOnly,
  stubImmediateFrames,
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

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  resetStrictClientApi({ api, write, uploadFile });
  stubMatchMedia(reducedMotionOnly);
  stubImmediateFrames();
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  ({ container, root } = mountRoot());
});

async function render(element: ReactElement) {
  await act(async () => root.render(element));
}

describe("ReplyCards checklist and itinerary persistence", () => {
  it("WEB-09e: preserves newer itinerary note typing when an earlier save finishes", async () => {
    const doc = {
      version: 1 as const,
      cards: [
        {
          id: "trip",
          type: "itinerary" as const,
          title: "Flight plan",
          items: [{ id: "leg1", title: "Depart" }],
        },
      ],
    };
    const saveReply = deferredReply<{ checkedIds: string[]; notes: Record<string, string> }>();
    vi.mocked(api).mockResolvedValue({ checkedIds: [], notes: {} } as never);
    vi.mocked(write).mockImplementationOnce(() => saveReply.promise as never);

    await render(
      createElement(ReplyCards, {
        document: doc,
        botId: "ranch",
        messageId: "reply-itinerary",
        userId: "one",
      }),
    );
    await click("Add note");
    const box = () => container.querySelector<HTMLTextAreaElement>(".itinerary-edit textarea")!;
    await typeInto(box(), "Flight 22");
    await click("Save note");
    await typeInto(box(), "Flight 23");
    await act(async () => saveReply.resolve({ checkedIds: [], notes: { leg1: "Flight 22" } }));
    expect(box()).not.toBeNull();
    expect(box().value).toBe("Flight 23");
  });

  it("keeps failed checklist edits for retry and loads state for the signed-in account", async () => {
    const card = {
      id: "groceries",
      type: "checklist" as const,
      title: "Groceries",
      items: [{ id: "milk", text: "Milk" }],
    };
    vi.mocked(api).mockResolvedValue({ checkedIds: [], notes: {} });
    vi.mocked(write)
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce({ checkedIds: ["milk"], notes: {} });
    await render(
      createElement(ReplyCards, {
        document: { version: 1, cards: [card] },
        botId: "ranch",
        messageId: "reply",
        userId: "one",
      }),
    );
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(),
    );
    expect(container.querySelector<HTMLInputElement>("input")!.checked).toBe(true);
    expect(container.textContent).toContain("Connection lost");
    await click("Retry saving");
    expect(write).toHaveBeenLastCalledWith(
      "/bots/ranch/messages/reply/cards/groceries/state",
      { checkedIds: ["milk"], notes: {}, base: { checkedIds: [], notes: {} } },
      "PUT",
    );
    expect(container.textContent).toContain("1 / 1");
    vi.mocked(api).mockResolvedValue({ checkedIds: [], notes: {} });
    await render(
      createElement(ReplyCards, {
        document: { version: 1, cards: [card] },
        botId: "ranch",
        messageId: "reply",
        userId: "two",
      }),
    );
    expect(container.querySelector<HTMLInputElement>("input")!.checked).toBe(false);
  });
  it("preserves interactive state and pending edits when conversation polling rerenders unchanged text", async () => {
    const text =
      '```agent-ui\n{"version":1,"cards":[{"id":"trip","type":"itinerary","title":"Our trip","items":[{"id":"stop","title":"Lunch"}]}]}\n```';
    vi.mocked(api).mockResolvedValue({ checkedIds: [], notes: {} });
    const props = { text, botId: "ranch", messageId: "reply", userId: "one" };
    await render(createElement(MessageMarkdown, props));
    await click("Add note");
    await typeInto(container.querySelector("textarea")!, "Let's leave at noon");
    await render(createElement(MessageMarkdown, props));
    expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe(
      "Let's leave at noon",
    );
    expect(api).toHaveBeenCalledTimes(1);
    await render(createElement(MessageMarkdown, { ...props, unavailable: true }));
    expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe(
      "Let's leave at noon",
    );
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("keeps saving through rapid checklist changes and retries the whole latest snapshot", async () => {
    const first = deferredReply<{ checkedIds: string[]; notes: Record<string, string> }>();
    const both = { checkedIds: ["milk", "eggs"], notes: {} };
    vi.mocked(api).mockResolvedValue({ checkedIds: [], notes: {} });
    vi.mocked(write)
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("Lost connection"))
      .mockResolvedValueOnce(both);
    await render(
      createElement(ReplyCards, {
        document: {
          version: 1,
          cards: [
            {
              id: "shopping",
              type: "checklist",
              title: "Groceries",
              items: [
                { id: "milk", text: "Milk" },
                { id: "eggs", text: "Eggs" },
              ],
            },
          ],
        },
        botId: "ranch",
        messageId: "reply",
        userId: "one",
      }),
    );
    const boxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    for (const box of boxes) await act(async () => box.click());
    expect(write).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Saving...");
    await act(async () => first.resolve({ checkedIds: ["milk"], notes: {} }));
    expect(write).toHaveBeenLastCalledWith(
      "/bots/ranch/messages/reply/cards/shopping/state",
      { ...both, base: { checkedIds: ["milk"], notes: {} } },
      "PUT",
    );
    expect([...boxes].every((box) => box.checked)).toBe(true);
    expect(container.textContent).toContain("Lost connection");
    await click("Retry saving");
    expect(write).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenLastCalledWith(
      "/bots/ranch/messages/reply/cards/shopping/state",
      { ...both, base: { checkedIds: ["milk"], notes: {} } },
      "PUT",
    );
    expect(container.textContent).not.toContain("Retry saving");
  });

  it("keeps each checklist row on its original UUID when retrying after unchecking an earlier row", async () => {
    const checklistDoc = {
      version: 1 as const,
      cards: [
        {
          id: "shopping",
          type: "checklist" as const,
          title: "Groceries",
          items: [
            { id: "eggs", text: "Eggs" },
            { id: "milk", text: "Milk" },
          ],
        },
      ],
    };
    const groceriesList = { id: "g", name: "Groceries", items: [] };
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/lists") return { lists: [groceriesList] } as never;
      return { checkedIds: ["eggs"], notes: {} } as never;
    });
    vi.mocked(write).mockImplementation(async (path, body) => {
      if (path === "/lists/g/items") throw new Error("Lost response");
      return { checkedIds: (body as { checkedIds: string[] }).checkedIds, notes: {} } as never;
    });

    await render(
      createElement(ReplyCards, {
        document: checklistDoc,
        botId: "ranch",
        messageId: "reply",
        userId: "one",
      }),
    );
    await click("Save to a list");
    await click("Add 1 item");

    const firstCall = vi.mocked(write).mock.calls.find(([path]) => path === "/lists/g/items")!;
    const milkId = (firstCall[1] as { items: { id: string; text: string }[] }).items[0]!.id;

    // Uncheck Eggs while the picker stays open, then retry saving both.
    const boxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => boxes[0]!.click());
    vi.mocked(write).mockResolvedValueOnce({ list: groceriesList, added: 1 } as never);
    await click("Add 2 items");

    const listCalls = vi
      .mocked(write)
      .mock.calls.filter(([path]) => path === "/lists/g/items")
      .map(([, body]) => (body as { items: { id: string; text: string }[] }).items);
    expect(listCalls).toHaveLength(2);
    expect(listCalls[0]).toEqual([{ id: milkId, text: "Milk" }]);
    const secondByText = new Map(listCalls[1]!.map((entry) => [entry.text, entry.id]));
    expect(secondByText.get("Milk")).toBe(milkId);
    expect(secondByText.get("Eggs")).not.toBe(milkId);
  });

  it("blocks Save to a list until checklist state loads and offers reload on failure", async () => {
    const checklistDoc = {
      version: 1 as const,
      cards: [
        {
          id: "shopping",
          type: "checklist" as const,
          title: "Groceries",
          items: [
            { id: "eggs", text: "Eggs" },
            { id: "milk", text: "Milk" },
          ],
        },
      ],
    };
    const stateReply = deferredReply<{ checkedIds: string[]; notes: Record<string, string> }>();
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/lists") return { lists: [{ id: "g", name: "Groceries", items: [] }] } as never;
      return stateReply.promise as never;
    });

    await render(
      createElement(ReplyCards, {
        document: checklistDoc,
        botId: "ranch",
        messageId: "reply",
        userId: "one",
      }),
    );
    const saveButton = () =>
      [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Save to a list",
      )!;
    // Before checklist state resolves, Save to a list must stay disabled.
    expect(saveButton().disabled).toBe(true);

    // If loading fails, Save to a list stays disabled and Reload saved state is shown.
    await act(async () => stateReply.reject(new Error("Checklist unavailable")));
    expect(saveButton().disabled).toBe(true);
    expect(container.textContent).toContain("Reload saved state");

    // Once reloaded with all items checked, Save to a list remains disabled.
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/lists") return { lists: [{ id: "g", name: "Groceries", items: [] }] } as never;
      return { checkedIds: ["eggs", "milk"], notes: {} } as never;
    });
    await click("Reload saved state");
    expect(saveButton().disabled).toBe(true);
  });
});

describe("EmailDraftCard inline edit and revise", () => {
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

describe("Checklist & Itinerary share progress", () => {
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

describe("FormReplyCard copy answers and edit & resend", () => {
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

describe("InlineUi expand, copy source, and wildbots-draft bridge", () => {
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

    await click("Run view", mount.container);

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
