// @vitest-environment jsdom
import { act, createElement } from "react";
import { allCapabilities } from "../helpers/bootstrap-fixture";
import type { Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/App";
import { initialPanel } from "../../src/app/view";
import { destinationOf } from "../../src/app/worker-opens";
import { clearResponseCache } from "../../src/client-api";
import { defaultPreferences, type Bootstrap, type Conversation } from "../../src/shared/types";
import { FakeEventSource } from "../fake-event-source";
import { preferenceServer } from "../helpers/preference-server";
import { advance, click, mountRoot, stubMatchMedia, typeInto } from "../ui-harness";
import { loadBotMenu } from "../../src/app/BotMenu";

// The app runs whole, through the real client API, against a fake server at fetch. A request the
// test did not configure is recorded and refused, and the test fails on it after it ends.
const bootstrap: Bootstrap = {
  user: { id: "one", name: "One", email: "one@example.test" },
  household: [],
  preferences: {
    ...defaultPreferences,
    startPage: "assistant",
    defaultBotId: "home",
    sections: [{ id: "barn", name: "Barn", botIds: [] }],
  },
  bots: [
    { id: "home", name: "Home", shared: true, model: "test", activity: "idle" },
    { id: "ranch", name: "Ranch Hand", shared: true, model: "test", activity: "idle" },
  ],
  capabilities: allCapabilities(),
  connection: { connected: true },
  csrfToken: "csrf",
};
const page = (botId: string): Conversation => ({
  botId,
  messages: [{ id: `${botId}-1`, role: "assistant", text: `${botId} says howdy` }],
  files: [],
  activity: { state: "idle" },
});

let root: Root,
  container: HTMLDivElement,
  calls: string[],
  unexpected: string[],
  bodies: Record<string, unknown[]>;
// Who the server says is signed in. Another tab can sign in as someone else.
let signedIn: Bootstrap;
// This page's controlling worker, and the container the page hears it on.
const controller = { scriptURL: "http://localhost:3000/sw.js" };
const workers: EventTarget & {
  controller: { scriptURL: string } | null;
  getRegistration: () => Promise<undefined>;
  ready: Promise<unknown>;
} = Object.assign(new EventTarget(), {
  controller,
  getRegistration: async () => undefined,
  ready: new Promise(() => {}),
});
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

// The menu code arrives with the page here. bot-menu-ui covers gestures that beat it.
beforeAll(async () => {
  await loadBotMenu();
});

beforeEach(async () => {
  vi.useFakeTimers();
  // Module state outlives a test: each one starts as a fresh page would.
  clearResponseCache();
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  stubMatchMedia();
  // Browser APIs jsdom lacks, which the real app uses: SVG geometry for the avatar's shape,
  // visibility to pause it offscreen, and modal dialogs.
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: workers });
  workers.controller = controller;
  history.replaceState(null, "", "/?bot=home");
  calls = [];
  unexpected = [];
  bodies = {};
  const preferences = preferenceServer(() => signedIn.preferences);
  signedIn = bootstrap;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, location.origin);
      const call = `${init.method ?? "GET"} ${url.pathname.replace(/^\/api/, "")}${url.search}`;
      calls.push(call);
      if (typeof init.body === "string") (bodies[call] ??= []).push(JSON.parse(init.body));
      const chat = /^GET \/bots\/([^/]+)\/conversation\?/.exec(call)?.[1];
      if (chat) return json(page(chat));
      const bot = /^GET \/bots\/([^/]+)$/.exec(call)?.[1];
      // An assistant's full settings, as its sheet reads them.
      if (bot) return json({ ...signedIn.bots.find((each) => each.id === bot), instructions: "" });
      // What else the open app reads, empty: these tests look at what opens.
      const empty: Record<string, unknown> = {
        "GET /bootstrap?roster=lean": signedIn,
        "GET /groups": { supported: false, canSend: false, rooms: [], reason: "Not in this test." },
        "GET /routines": [],
        "GET /reminders": { you: "one", members: [], reminders: [] },
        "GET /today?pending=1": {
          generatedAt: "2026-11-09T15:00:00Z",
          frontier: "0",
          hasMore: false,
          since: "2026-11-08T15:00:00Z",
          items: [],
          events: [],
          unavailableBots: [],
        },
        "GET /usage/accounts": { accounts: [], unavailableBots: [] },
        "GET /mac/devices": { available: false, reason: "Not in this test.", devices: [] },
      };
      if (call in empty) return json(empty[call]);
      if (/^GET \/bots\/[^/]+\/draft$/.test(call)) return json(null);
      if (/^GET \/bots\/[^/]+\/routines\/[^/]+\/results$/.test(call)) return json([]);
      if (/^GET \/bots\/[^/]+\/routine-runs$/.test(call))
        return json({ runs: [], unavailable: [] });
      if (call === "PATCH /preferences") return json(preferences(bodies[call]!.at(-1)));
      // Reading reports, which these tests do not inspect.
      if (/^PUT \/(bots\/[^/]+\/presence|devices\/activity)$/.test(call)) return json({});
      if (/^PUT \/bots\/[^/]+\/read-position$/.test(call)) return json(bodies[call]!.at(-1));
      unexpected.push(call);
      throw new TypeError(`Unexpected request ${call}`);
    }),
  );
  ({ container, root } = mountRoot());
  await act(async () => root.render(createElement(App)));
  await advance(0);
});

afterEach(() => {
  expect(unexpected).toEqual([]);
});

/** The worker's message, as navigator.serviceWorker delivers it, with the port it waits on for an answer. */
async function hear(data: unknown, source: object | null = controller) {
  const answer = vi.fn();
  const event = Object.assign(new Event("message"), {
    data,
    source,
    origin: location.origin,
    ports: [{ postMessage: answer }],
  });
  await act(async () => {
    workers.dispatchEvent(event);
  });
  await advance(0);
  return answer;
}
const header = () => container.querySelector(".chat-header h1, .chat-header h2")?.textContent ?? "";
const transcript = () => container.querySelector(".transcript")?.textContent ?? "";
const settled = () =>
  act(async () => {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
  });

describe("a notification tapped while the app is open", () => {
  it("switches to the chat in place and tells the worker it did", async () => {
    expect(transcript()).toContain("home says howdy");
    // A marker on the window proves nothing reloaded it.
    (window as unknown as { sameDocument: boolean }).sameDocument = true;
    const answer = await hear({ type: "OPEN_CHAT", url: "http://localhost:3000/?bot=ranch" });
    expect(answer).toHaveBeenCalledExactlyOnceWith({ opened: true });
    expect(transcript()).toContain("ranch says howdy");
    expect(header()).toContain("Ranch Hand");
    expect(new URLSearchParams(location.search).get("bot")).toBe("ranch");
    expect((window as unknown as { sameDocument?: boolean }).sameDocument).toBe(true);
  });

  it("opens a link to a message at that message, as a search result does", async () => {
    await hear({ type: "OPEN_CHAT", url: "/?bot=ranch&message=ranch-1" });
    expect(calls).toContain(
      "GET /bots/ranch/conversation?start=ranch-1&compactTools=1&livePreviews=1",
    );
  });

  it("opens a routine's results over its chat", async () => {
    await hear({ type: "OPEN_CHAT", url: "/?bot=ranch&routine=morning%20check" });
    await settled();
    expect(new URLSearchParams(location.search).get("routine")).toBe("morning check");
    expect(transcript()).toContain("ranch says howdy");
    expect(container.textContent).toContain("No saved runs yet.");
  });

  it("opens Today for a digest", async () => {
    await hear({ type: "OPEN_CHAT", url: "/?view=today" });
    expect(new URLSearchParams(location.search).get("view")).toBe("today");
  });

  it("ignores and leaves unanswered every message that is not the worker naming a chat", async () => {
    const ignored: [string, unknown, object | null][] = [
      ["another worker", { type: "OPEN_CHAT", url: "/?bot=ranch" }, {}],
      ["no source", { type: "OPEN_CHAT", url: "/?bot=ranch" }, null],
      ["another message type", { type: "WARM", url: "/?bot=ranch" }, controller],
      ["no address", { type: "OPEN_CHAT" }, controller],
      ["an address that is not text", { type: "OPEN_CHAT", url: ["/?bot=ranch"] }, controller],
      [
        "another origin",
        { type: "OPEN_CHAT", url: "https://elsewhere.example/?bot=ranch" },
        controller,
      ],
      ["another page", { type: "OPEN_CHAT", url: "/native/terminal?bot=ranch" }, controller],
      ["no chat", { type: "OPEN_CHAT", url: "/?routine=morning" }, controller],
      ["no data", undefined, controller],
    ];
    for (const [name, data, source] of ignored) {
      const answer = await hear(data, source);
      expect(answer, name).not.toHaveBeenCalled();
      expect(transcript(), name).toContain("home says howdy");
      expect(
        calls.filter((path) => path.includes("/bots/ranch/")),
        name,
      ).toEqual([]);
    }
  });

  it("ignores a message without a source when no worker controls the page", async () => {
    workers.controller = null;
    const answer = await hear({ type: "OPEN_CHAT", url: "/?bot=ranch" }, null);
    expect(answer).not.toHaveBeenCalled();
    expect(transcript()).toContain("home says howdy");
  });

  it("parses service worker open destinations for today, outputs, find, group, and bot", () => {
    expect(destinationOf("/?view=today")).toEqual({ view: "today" });
    expect(destinationOf("/?view=outputs")).toEqual({ view: "outputs" });
    expect(destinationOf("/?view=find")).toEqual({ view: "find" });
    // A reconnect notification opens the model accounts.
    expect(destinationOf("/?view=accounts")).toEqual({ view: "accounts" });
    history.replaceState(null, "", "/?view=accounts");
    expect(initialPanel()).toEqual({ kind: "preferences", destination: { kind: "accounts" } });
    history.replaceState(null, "", "/?bot=home");
    expect(destinationOf("/?view=group&room=room-42")).toEqual({
      view: "group",
      roomId: "room-42",
    });
    expect(destinationOf("/?bot=ranch&routine=rt-1")).toEqual({
      botId: "ranch",
      routineId: "rt-1",
      messageId: undefined,
    });
  });
});

describe("a notification tapped over unsaved work", () => {
  const settingsDialog = () => container.querySelector<HTMLDialogElement>(".settings-dialog");
  /** Starts a new assistant and types a name, so the form has something to lose. */
  async function editNewAssistant() {
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="New assistant"], [aria-label="New"]')!
        .click(),
    );
    const item = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (entry) => entry.textContent?.includes("New assistant"),
    );
    if (item) await act(async () => item.click());
    await settled();
    const name = settingsDialog()!.querySelector<HTMLInputElement>(
      "input:not([type]), input[type=text]",
    )!;
    await typeInto(name, "Fence Rider");
    return name;
  }

  it("asks before discarding an edited assistant, and opens nothing when the person keeps editing", async () => {
    const name = await editNewAssistant();
    const answer = await hear({ type: "OPEN_CHAT", url: "/?bot=ranch" });
    // The page took the message, so the worker does not reload it over the form.
    expect(answer).toHaveBeenCalledExactlyOnceWith({ opened: true });
    expect(settingsDialog()?.textContent).toContain("Discard your unsaved changes?");
    expect(transcript()).toContain("home says howdy");
    await click("Keep editing");
    expect(settingsDialog()!.open).toBe(true);
    expect(name.value).toBe("Fence Rider");
    expect(transcript()).toContain("home says howdy");
    expect(calls.filter((call) => call.includes("/bots/ranch/"))).toEqual([]);
  });

  it("opens the chat once the person discards", async () => {
    await editNewAssistant();
    await hear({ type: "OPEN_CHAT", url: "/?bot=ranch" });
    await click("Discard changes");
    await advance(0);
    expect(settingsDialog()).toBeNull();
    expect(transcript()).toContain("ranch says howdy");
  });

  it("does not open the chat later, when the person closes the form after keeping it", async () => {
    await editNewAssistant();
    await hear({ type: "OPEN_CHAT", url: "/?bot=ranch" });
    await click("Keep editing");
    await act(async () =>
      settingsDialog()!
        .querySelector<HTMLButtonElement>('[aria-label="Close assistant settings"]')!
        .click(),
    );
    await click("Discard changes");
    await advance(0);
    expect(settingsDialog()).toBeNull();
    expect(transcript()).toContain("home says howdy");
  });

  it("opens the chat at once after the person has already discarded an edited assistant", async () => {
    await editNewAssistant();
    await act(async () =>
      settingsDialog()!
        .querySelector<HTMLButtonElement>('[aria-label="Close assistant settings"]')!
        .click(),
    );
    await click("Discard changes");
    await hear({ type: "OPEN_CHAT", url: "/?bot=ranch" });
    expect(transcript()).toContain("ranch says howdy");
  });

  async function openSettings() {
    await act(async () => container.querySelector<HTMLButtonElement>(".home-account")!.click());
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((item) => item.textContent?.startsWith("Settings"))!
        .click(),
    );
    await settled();
  }

  // The chat waits on the discard question when another tab signs in as someone else. The sheet
  // goes with the old account, and so does the chat it held: closing a later sheet opens nothing.
  it("drops a waiting chat when its sheet closes with the account it was raised for", async () => {
    await editNewAssistant();
    await hear({ type: "OPEN_CHAT", url: "/?bot=ranch" });
    expect(settingsDialog()?.textContent).toContain("Discard your unsaved changes?");
    signedIn = { ...bootstrap, user: { id: "two", name: "Two", email: "two@example.test" } };
    await act(async () => window.dispatchEvent(new Event("online")));
    await advance(0);
    expect(settingsDialog()).toBeNull();
    await openSettings();
    expect(document.querySelector(".settings-sheet")).not.toBeNull();
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('.settings-sheet [aria-label="Close settings"]')!
        .click(),
    );
    await advance(0);
    expect(document.querySelector(".settings-sheet")).toBeNull();
    expect(transcript()).toContain("home says howdy");
    expect(calls.filter((call) => call.includes("/bots/ranch/"))).toEqual([]);
  });

  // The open assistant, being edited, leaves this same account's roster, so its sheet goes without
  // closing. Today, which the notification named, waited on that sheet and goes with it.
  it("drops a waiting destination when its sheet goes without closing, for the same account", async () => {
    const row = [...container.querySelectorAll<HTMLButtonElement>("button.bot-item")].find((item) =>
      item.textContent?.includes("Ranch Hand"),
    )!;
    await act(async () => row.click());
    await advance(0);
    await act(async () => {
      row.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }),
      );
    });
    await settled();
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((entry) => entry.textContent?.includes("Assistant settings"))!
        .click(),
    );
    await settled();
    await typeInto(
      settingsDialog()!.querySelector<HTMLInputElement>("#assistant-name")!,
      "Fence Rider",
    );
    await hear({ type: "OPEN_CHAT", url: "/?view=today" });
    expect(settingsDialog()?.textContent).toContain("Discard your unsaved changes?");
    signedIn = { ...bootstrap, bots: [bootstrap.bots[0]!] };
    await act(async () => window.dispatchEvent(new Event("online")));
    await advance(0);
    expect(settingsDialog()).toBeNull();
    await openSettings();
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('.settings-sheet [aria-label="Close settings"]')!
        .click(),
    );
    await advance(0);
    expect(document.querySelector(".settings-sheet")).toBeNull();
    expect(new URLSearchParams(location.search).get("view")).toBeNull();
    expect(transcript()).toContain("home says howdy");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "That assistant is no longer available to you.",
    );
  });

  async function renameSection(name: string) {
    await openSettings();
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>(".settings-sheet button")]
        .find((item) => item.textContent?.includes("Barn"))!
        .click(),
    );
    await typeInto(document.querySelector<HTMLInputElement>('[aria-label="Section name"]')!, name);
  }

  it("keeps a section name typed in Settings, as closing Settings does, then opens the chat", async () => {
    await renameSection("North barn");
    await hear({ type: "OPEN_CHAT", url: "/?bot=ranch" });
    await advance(1_000);
    expect(bodies["PATCH /preferences"]?.at(-1)).toMatchObject({
      sections: [{ id: "barn", name: "North barn" }],
    });
    expect(document.querySelector(".settings-sheet")).toBeNull();
    expect(transcript()).toContain("ranch says howdy");
  });

  it("leaves Settings open with its reason when the typed section name cannot be kept, and opens nothing", async () => {
    await renameSection("   ");
    const answer = await hear({ type: "OPEN_CHAT", url: "/?bot=ranch" });
    expect(answer).toHaveBeenCalledExactlyOnceWith({ opened: true });
    expect(document.querySelector(".settings-sheet [role=alert]")?.textContent).toBe(
      "Enter a section name.",
    );
    expect(bodies["PATCH /preferences"]).toBeUndefined();
    expect(transcript()).toContain("home says howdy");
  });

  it("WEB-24: parses reminderId on Today notification destinations", () => {
    expect(destinationOf("/?view=today&reminder=task-42")).toEqual({
      view: "today",
      reminderId: "task-42",
    });
    expect(destinationOf("/?view=today")).toEqual({ view: "today" });
  });

  it("WEB-25: strips one-shot braindump query param when its dialog closes", async () => {
    await act(async () => root.render(createElement("div")));
    history.replaceState(null, "", "/?braindump=1&bot=home");
    signedIn = {
      ...bootstrap,
      bots: [
        {
          id: "home",
          name: "Home",
          shared: false,
          ownerId: "one",
          model: "test",
          activity: "idle",
        },
        bootstrap.bots[1]!,
      ],
      preferences: { ...bootstrap.preferences, mainBotId: "home" },
    };
    await act(async () => root.render(createElement(App)));
    await advance(20);
    await settled();
    const closeBrainDump = document.querySelector<HTMLButtonElement>(
      '[aria-label="Close brain dump"]',
    );
    expect(closeBrainDump).not.toBeNull();
    await act(async () => closeBrainDump!.click());
    await advance(20);
    expect(new URLSearchParams(location.search).get("braindump")).toBeNull();
  });

  it("WEB-14: Ask Main from the command palette appends to the draft when Main is already open", async () => {
    await act(async () => root.render(createElement("div")));
    signedIn = {
      ...bootstrap,
      preferences: { ...bootstrap.preferences, mainBotId: "home" },
    };
    await act(async () => root.render(createElement(App)));
    await advance(20);
    const composer = () =>
      container.querySelector<HTMLTextAreaElement>(".composer textarea, #message")!;
    await typeInto(composer(), "before");
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    await settled();
    const paletteInput = document.body.querySelector<HTMLInputElement>(
      "dialog.command-palette input",
    )!;
    await typeInto(paletteInput, "what is the weather?");
    await advance(20);
    const askOption = [
      ...document.body.querySelectorAll<HTMLElement>('dialog.command-palette [role="option"]'),
    ].find((option) => option.textContent?.includes("Ask Home"));
    expect(askOption).toBeDefined();
    await act(async () => askOption!.click());
    await advance(50);
    expect(composer().value).toContain("before");
    expect(composer().value).toContain("what is the weather?");
  });
});
