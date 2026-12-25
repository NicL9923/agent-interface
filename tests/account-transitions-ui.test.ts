// @vitest-environment jsdom
import { act, createElement, type ComponentType } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { authEpochKey, draftKey, signInHintKey } from "../src/app/storage";
import { defaultPreferences, type Bootstrap, type Conversation } from "../src/shared/types";
import { FakeEventSource } from "./fake-event-source";
import { advance, mountRoot, stubMatchMedia, typeInto, waitForUi } from "./ui-harness";

// Two tabs of one browser, each the whole app with its own copy of every module, as two tabs have.
// They share what tabs share: one localStorage, which tells the other tab about a write only through
// a storage event the test delivers late, out of order or not at all, and one cookie, which the fake
// server at fetch reads as each request goes out. A request the test did not configure is refused,
// and the test fails on it after it ends.
const NOW = Date.UTC(2026, 10, 10, 15);
const capabilities = Object.fromEntries(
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
) as Bootstrap["capabilities"];
type Member = "one" | "two";
const accounts: Record<Member, Bootstrap> = {
  one: {
    user: { id: "one", name: "Ada One", email: "ada@example.test" },
    household: [],
    capabilities,
    connection: { connected: true },
    csrfToken: "csrf-one",
    preferences: { ...defaultPreferences, startPage: "assistant", defaultBotId: "ranch" },
    bots: [
      { id: "ranch", name: "Ranch Hand", shared: false, model: "test", activity: "idle" },
      { id: "home", name: "Home", shared: true, model: "test", activity: "idle" },
    ],
  },
  two: {
    user: { id: "two", name: "Bo Two", email: "bo@example.test" },
    household: [],
    capabilities,
    connection: { connected: true },
    csrfToken: "csrf-two",
    preferences: { ...defaultPreferences, startPage: "assistant", defaultBotId: "barn" },
    bots: [
      { id: "barn", name: "Barn Cat", shared: false, model: "test", activity: "idle" },
      { id: "home", name: "Home", shared: true, model: "test", activity: "idle" },
    ],
  },
};
/** What only member one wrote or may see. None of it may be on screen, or in a request, once the browser changed accounts. */
const ONE = ["Ranch Hand", "Ada One", "ada@example.test", "Gate code is 4471", "Buy salt licks"];
const page = (botId: string, text: string): Conversation => ({
  botId,
  messages: [{ id: `${botId}-1`, role: "assistant", text }],
  files: [],
  activity: { state: "idle" },
});
const chats: Record<Member, Record<string, string>> = {
  one: { ranch: "Gate code is 4471", home: "One's home chat" },
  two: { barn: "Barn door sticks", home: "Two's home chat" },
};

// --- The browser's shared storage ---
type Queued = { key: string | null; oldValue: string | null; newValue: string | null };
const data = new Map<string, string>();
let queued: Queued[] = [];
let onWrite: ((key: string, value: string | null) => void) | undefined;
let onRead: ((key: string) => void) | undefined;
/** Storage that refuses reads, as a profile that blocks site data does, or writes, as a full one does. */
let refusing: { read?: true; write?: true } = {};
const record = (key: string | null, oldValue: string | null, newValue: string | null) => {
  queued.push({ key, oldValue, newValue });
  if (key) onWrite?.(key, newValue);
};
const methods: Partial<Storage> = {
  getItem: (key) => {
    if (refusing.read) throw new DOMException("The operation is insecure.", "SecurityError");
    const value = data.get(key) ?? null;
    // After the read, as another tab's write that lands right after it would.
    onRead?.(key);
    return value;
  },
  setItem: (key, value) => {
    if (refusing.write)
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    const old = data.get(key) ?? null;
    data.set(key, String(value));
    record(key, old, String(value));
  },
  removeItem: (key) => {
    const old = data.get(key) ?? null;
    if (data.delete(key)) record(key, old, null);
  },
  key: (index) => [...data.keys()][index] ?? null,
  clear: () => {
    data.clear();
    record(null, null, null);
  },
};
const sharedStorage = new Proxy({} as Storage, {
  get(_, name) {
    if (name === "length") return data.size;
    if (typeof name === "symbol") return undefined;
    if (name in methods) return methods[name as keyof Storage];
    throw new Error(`The test's storage has no ${name}`);
  },
});
/** Delivers the storage events other tabs have not heard yet, as browsers do some time after the write. */
async function deliver(order: "in order" | "reversed" = "in order") {
  const events = order === "reversed" ? queued.reverse() : queued;
  queued = [];
  await act(async () => {
    for (const event of events) window.dispatchEvent(new StorageEvent("storage", event));
  });
  await advance(0);
}

// --- The server, which answers by the cookie each request carried ---
type Call = { call: string; cookie: Member | null; csrf: string | null; body: string };
let cookie: Member | null;
let calls: Call[];
let unexpected: string[];
type Held = { call: Call; answer(override?: { status: number; body: unknown }): void };
let held: Held[];
/** Requests that wait for the test to answer them, by "METHOD /path" prefix. */
let holding: string[];
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refused = json.bind(null, 401, { error: "Sign in required", code: "session_expired" });
function serve({ call, cookie: carried, csrf, body }: Call): Response {
  const path = call.replace(/^\w+ /, "").replace(/\?.*$/, "");
  const method = call.split(" ")[0];
  if (call === "GET /auth/config") return json(200, { localDevAuth: true });
  if (call === "POST /auth/local") {
    const member = JSON.parse(body).member as Member;
    cookie = member;
    return json(200, { user: accounts[member].user, csrfToken: accounts[member].csrfToken });
  }
  if (!carried) return refused();
  // The server checks a write's token against the session it carries.
  if (method !== "GET" && csrf !== accounts[carried].csrfToken)
    return json(403, { error: "Invalid CSRF token" });
  if (call === "POST /auth/logout") {
    cookie = null;
    return json(200, { ok: true });
  }
  if (call === "GET /bootstrap?roster=lean") return json(200, accounts[carried]);
  const chat = /^\/bots\/([^/]+)\//.exec(path)?.[1];
  if (chat && !accounts[carried].bots.some((bot) => bot.id === chat))
    return json(404, { error: "Assistant not found" });
  if (method === "GET" && /^\/bots\/[^/]+\/conversation$/.test(path))
    return json(200, page(chat!, chats[carried][chat!]));
  if (method === "GET" && /^\/bots\/[^/]+\/draft$/.test(path))
    return json(
      200,
      carried === "one" && chat === "ranch"
        ? { text: "Buy salt licks", attachments: [], revision: 1 }
        : null,
    );
  if (method === "PUT" && /^\/bots\/[^/]+\/draft$/.test(path)) return json(200, { revision: 2 });
  if (method === "GET" && /^\/bots\/[^/]+\/routine-runs$/.test(path))
    return json(200, { runs: [], unavailable: [] });
  if (method === "POST" && /^\/bots\/[^/]+\/messages$/.test(path))
    return json(200, { requestId: JSON.parse(body).requestId, status: "accepted", runId: "run-1" });
  const empty: Record<string, unknown> = {
    "GET /groups": { supported: false, canSend: false, rooms: [], reason: "Not in this test." },
    "GET /usage/accounts": { accounts: [], unavailableBots: [] },
    "GET /mac/devices": { available: false, reason: "Not in this test.", devices: [] },
    "PUT /devices/activity": {},
    "PUT /bots/ranch/presence": {},
    "PUT /bots/barn/presence": {},
    "PUT /bots/home/presence": {},
  };
  if (`${method} ${path}` in empty) return json(200, empty[`${method} ${path}`]);
  unexpected.push(call);
  throw new TypeError(`Unexpected request ${call}`);
}
/** Answers the held requests, oldest first, each by the cookie it went out with unless told otherwise. */
async function answerHeld(match: string, override?: { status: number; body: unknown }) {
  const waiting = held.filter((item) => item.call.call.startsWith(match));
  expect(waiting.length, `a held ${match} to answer`).toBeGreaterThan(0);
  held = held.filter((item) => !waiting.includes(item));
  await act(async () => {
    for (const item of waiting) item.answer(override);
  });
  await advance(0);
}

// --- Tabs ---
type Tab = { container: HTMLDivElement; text(): string };
async function openTab(url = "/"): Promise<Tab> {
  // A fresh copy of every app module, so this tab's memory is its own.
  vi.resetModules();
  const { App } = (await import("../src/App")) as { App: ComponentType };
  const mount = mountRoot();
  history.replaceState(null, "", url);
  await mount.render(createElement(App));
  await advance(0);
  return { container: mount.container, text: () => mount.container.textContent ?? "" };
}
const showsNothingOf = (tab: Tab, member = ONE) => {
  for (const value of member) expect(tab.text()).not.toContain(value);
};
/** Every request after `from` that used member one's session or content. */
const usedOne = (from: number) =>
  calls
    .slice(from)
    .filter(
      ({ call, csrf, body }) =>
        csrf === "csrf-one" ||
        call.includes("/ranch/") ||
        ONE.some((value) => body.includes(value)),
    );
const button = (tab: Tab, text: string) => {
  const found = [...tab.container.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text,
  );
  expect(found, `a "${text}" button`).toBeDefined();
  return found!;
};
async function signInAs(tab: Tab, member: Member) {
  const select = tab.container.querySelector("select")!;
  await act(async () => {
    select.value = member;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => button(tab, "Enter local workspace").click());
  await advance(0);
}
async function signOutFrom(tab: Tab) {
  await act(async () => tab.container.querySelector<HTMLButtonElement>(".home-account")!.click());
  await act(async () =>
    [...tab.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent === "Sign out")!
      .click(),
  );
  await waitForUi(() =>
    expect(document.querySelector('[role="alertdialog"] button.danger')).not.toBeNull(),
  );
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[role="alertdialog"] button.danger')!.click(),
  );
  await advance(0);
}
const signedInAs = (member: Member, id = "earlier") => {
  data.set(authEpochKey, JSON.stringify({ id, at: NOW - 60_000, user: member }));
  data.set(
    signInHintKey,
    JSON.stringify({
      until: NOW + 3_600_000,
      user: member,
      bots: accounts[member].bots.map((bot) => bot.id),
    }),
  );
  cookie = member;
};

// Pay for the initial client module graph transform outside any test's timeout.
beforeAll(async () => {
  await import("../src/App");
}, 60_000);

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.useFakeTimers({ now: NOW });
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("localStorage", sharedStorage);
  stubMatchMedia();
  Object.assign(SVGElement.prototype, {
    getTotalLength: () => 100,
    getPointAtLength: (length: number) => ({ x: length, y: 0 }),
  });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = false;
    },
  });
  data.clear();
  queued = [];
  onWrite = undefined;
  onRead = undefined;
  refusing = {};
  // The document outlives each test's tabs, as a tab outlives the app it reloads.
  document.title = "WildBots";
  document.documentElement.dataset.theme = "system";
  cookie = null;
  calls = [];
  unexpected = [];
  held = [];
  holding = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, location.origin);
      const call: Call = {
        call: `${init.method ?? "GET"} ${url.pathname.replace(/^\/api/, "")}${url.search}`,
        cookie,
        csrf: new Headers(init.headers).get("X-CSRF-Token"),
        body: typeof init.body === "string" ? init.body : "",
      };
      calls.push(call);
      if (!holding.some((prefix) => call.call.startsWith(prefix))) return serve(call);
      return new Promise<Response>((resolve, reject) => {
        held.push({
          call,
          answer: (override) => {
            if (override) return resolve(json(override.status, override.body));
            try {
              resolve(serve(call));
            } catch (error) {
              reject(error as Error);
            }
          },
        });
      });
    }),
  );
});
afterEach(() => {
  expect(unexpected).toEqual([]);
});

describe("an account change in one tab", () => {
  it("drops member one from a tab that shows them as soon as another tab starts signing member two in", async () => {
    // The reviewer's case: one tab still offers sign-in while another shows member one.
    const signInTab = await openTab();
    expect(button(signInTab, "Enter local workspace")).toBeDefined();
    signedInAs("one");
    holding = ["GET /bots/ranch/conversation", "POST /auth/local"];
    const oneTab = await openTab("/?bot=ranch");
    await answerHeld("GET /bots/ranch/conversation");
    expect(oneTab.text()).toContain("Gate code is 4471");
    // The chat reads again while the sign-in tab has heard nothing of member one.
    await act(async () => {
      FakeEventSource.notifyAll();
    });
    let changeAt = -1;
    onWrite = (key) => {
      if (key === authEpochKey && changeAt < 0) changeAt = calls.length;
    };
    await signInAs(signInTab, "two");
    // Member two's sign-in settles; its storage events reach the first tab late and in reverse.
    await answerHeld("POST /auth/local");
    expect(changeAt).toBeGreaterThanOrEqual(0);
    // The read made as member one answers after the change; nothing of it shows and the tab lets go of one.
    await answerHeld("GET /bots/ranch/conversation");
    showsNothingOf(oneTab);
    expect(signInTab.text()).toContain("Barn Cat");
    await deliver("reversed");
    expect(oneTab.text()).toContain("Barn Cat");
    showsNothingOf(oneTab);
    showsNothingOf(signInTab);
    expect(usedOne(changeAt)).toEqual([]);
    // Every request since went out as member two, or before the cookie changed, as the sign-in itself.
    expect(
      calls
        .slice(changeAt)
        .filter(
          (call) =>
            call.cookie !== "two" &&
            call.call !== "POST /auth/local" &&
            call.call !== "GET /auth/config",
        ),
    ).toEqual([]);
  });

  it("shows sign-in in a tab that shows member one when they sign out in another, and keeps none of their records", async () => {
    signedInAs("one");
    data.set(
      draftKey("one", "home"),
      JSON.stringify({ text: "Buy salt licks", attachments: [], dirty: true }),
    );
    data.set(draftKey("two", "home"), JSON.stringify({ text: "Two's own note", attachments: [] }));
    const oneTab = await openTab("/?bot=ranch");
    const otherTab = await openTab("/?bot=home");
    expect(oneTab.text()).toContain("Gate code is 4471");
    await deliver();
    let changeAt = -1;
    onWrite = (key) => {
      if (key === authEpochKey && changeAt < 0) changeAt = calls.length;
    };
    await signOutFrom(otherTab);
    expect(otherTab.text()).toContain("Enter local workspace");
    // The first tab has heard nothing yet; the next thing it does finds the change first.
    await act(async () => {
      FakeEventSource.notifyAll();
    });
    await advance(0);
    showsNothingOf(oneTab);
    expect(oneTab.text()).toContain("Enter local workspace");
    await deliver("reversed");
    showsNothingOf(oneTab);
    expect(usedOne(changeAt)).toEqual([]);
    // Member one's content left the browser; another member's records and the record of the sign-out stay.
    expect([...data.keys()].sort()).toEqual([authEpochKey, draftKey("two", "home")].sort());
    expect(JSON.parse(data.get(authEpochKey)!)).toMatchObject({ signedOut: true, user: "one" });
  });

  it("discards member one's bootstrap that answers after the tab learned of the change", async () => {
    signedInAs("one");
    const oneTab = await openTab("/?bot=ranch");
    const otherTab = await openTab("/?bot=home");
    holding = ["GET /bootstrap"];
    // Both tabs read bootstrap again on focus, a few seconds after the last read.
    await advance(6_000);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    const bootstraps = held.length;
    expect(bootstraps).toBeGreaterThan(0);
    holding = [];
    await signOutFrom(otherTab);
    await deliver();
    expect(oneTab.text()).toContain("Enter local workspace");
    // Those reads went out as member one and answer now, as member one.
    await answerHeld("GET /bootstrap");
    showsNothingOf(oneTab);
    showsNothingOf(otherTab);
    expect(oneTab.text()).toContain("Enter local workspace");
  });

  it("drops member one from a page restored from the back-forward cache after a sign-out it never heard", async () => {
    signedInAs("one");
    const oneTab = await openTab("/?bot=ranch");
    const otherTab = await openTab("/?bot=home");
    await signOutFrom(otherTab);
    // A page in the back-forward cache hears no storage events; it is shown again later.
    queued = [];
    expect(oneTab.text()).toContain("Gate code is 4471");
    await act(async () => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await advance(0);
    showsNothingOf(oneTab);
    expect(oneTab.text()).toContain("Enter local workspace");
  });
});

describe("what a tab holds when the account changes", () => {
  it("ignores a stream event that arrives after another tab signed out, and lets member one go", async () => {
    signedInAs("one");
    const tab = await openTab("/?bot=home");
    const stream = [...FakeEventSource.streams].find((item) =>
      item.url.startsWith("/api/bots/home/events"),
    )!;
    await act(async () => stream.connect());
    await advance(0);
    expect(tab.text()).toContain("One's home chat");
    // Another tab signs out; this one has heard nothing when the stream speaks.
    data.set(
      authEpochKey,
      JSON.stringify({ id: "elsewhere", at: NOW, signedOut: true, user: "one" }),
    );
    cookie = null;
    await act(async () =>
      stream.emit(
        "inflight",
        JSON.stringify({
          botId: "home",
          message: { id: "live", role: "assistant", text: "Words for whoever is signed in now" },
          activity: { state: "working" },
          toolCalls: [],
        }),
      ),
    );
    await advance(5_000);
    expect(tab.text()).not.toContain("Words for whoever");
    showsNothingOf(tab, [...ONE, "One's home chat"]);
    expect(tab.text()).toContain("Enter local workspace");
  });

  it("never sends a draft typed after another tab signed out, before this tab heard of it", async () => {
    signedInAs("one");
    const tab = await openTab("/?bot=home");
    const box = tab.container.querySelector("textarea")!;
    data.set(
      authEpochKey,
      JSON.stringify({ id: "elsewhere", at: NOW, signedOut: true, user: "one" }),
    );
    cookie = null;
    const changeAt = calls.length;
    await typeInto(box, "Buy salt licks for the north pasture");
    await advance(1_000);
    expect(usedOne(changeAt)).toEqual([]);
    expect(calls.slice(changeAt).filter((call) => call.call.startsWith("PUT"))).toEqual([]);
    expect(tab.text()).toContain("Enter local workspace");
  });
});

describe("the account record's guards", () => {
  it("treats a record it cannot read as a change, asking the server again rather than signing out", async () => {
    signedInAs("one");
    const tab = await openTab("/?bot=ranch");
    const before = calls.length;
    data.set(authEpochKey, "{not json");
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: authEpochKey, newValue: "{not json" }),
      );
    });
    await advance(0);
    expect(calls.slice(before).map((call) => call.call)).toContain("GET /bootstrap?roster=lean");
    expect(tab.text()).toContain("Ranch Hand");
    expect(tab.text()).not.toContain("Enter local workspace");
  });
});

describe("the theme this device keeps", () => {
  it("goes with member one when another tab signs member two in, while the tab waits for two's bootstrap", async () => {
    const one = accounts.one;
    accounts.one = { ...one, preferences: { ...one.preferences, theme: "dark" } };
    try {
      const signInTab = await openTab();
      signedInAs("one");
      const oneTab = await openTab("/?bot=ranch");
      expect(document.documentElement.dataset.theme).toBe("dark");
      holding = ["GET /bootstrap"];
      await signInAs(signInTab, "two");
      await deliver();
      expect(oneTab.text()).toContain("Connecting to your household");
      expect(document.documentElement.dataset.theme).toBe("system");
      expect(data.has("agent-interface:theme")).toBe(false);
    } finally {
      accounts.one = one;
    }
  });
});

// --- What the second review found ---

/** Writes the record as another tab of this browser would, and delivers the storage event at once. */
async function elsewhere(record: object) {
  sharedStorage.setItem(authEpochKey, JSON.stringify(record));
  await deliver();
}

describe("session notes after an account change", () => {
  const mine = "wildbots:braindump:one:sage";
  const other = "wildbots:braindump:two:sage";
  afterEach(() => {
    sessionStorage.removeItem(mine);
    sessionStorage.removeItem(other);
  });

  it.each(["logout", "switch", "renewal", "cookie"] as const)(
    "clears only the departed member's notes on %s",
    async (transition) => {
      signedInAs("one");
      sessionStorage.setItem(mine, "My draft");
      sessionStorage.setItem(other, "Another draft");
      if (transition === "cookie") cookie = "two";
      const tab = await openTab("/?bot=ranch");
      if (transition === "logout" || transition === "switch") {
        cookie = null;
        sharedStorage.setItem(
          authEpochKey,
          JSON.stringify({ id: "gone", at: NOW, signedOut: true, user: "one" }),
        );
        if (transition === "switch") {
          // Both writes land before this tab can process either storage event.
          cookie = "two";
          sharedStorage.setItem(authEpochKey, JSON.stringify({ id: "back", at: NOW, user: "two" }));
        }
        await deliver("reversed");
      } else if (transition === "renewal") {
        await elsewhere({ id: "again", at: NOW, user: "one" });
      }
      expect(tab.text()).toContain(
        cookie === "one"
          ? "Gate code is 4471"
          : cookie === "two"
            ? "Barn door sticks"
            : "Enter local workspace",
      );
      expect(sessionStorage.getItem(mine)).toBe(transition === "renewal" ? "My draft" : null);
      expect(sessionStorage.getItem(other)).toBe("Another draft");
    },
  );
});

describe("the address after a change", () => {
  it("opens member two's own chat, not the one member one was at, when another tab signs member two in", async () => {
    signedInAs("one");
    const tab = await openTab("/?bot=home#latest");
    expect(tab.text()).toContain("One's home chat");
    cookie = "two";
    await elsewhere({ id: "two-settled", at: NOW, user: "two" });
    expect(tab.text()).toContain("Barn door sticks");
    expect(tab.text()).not.toContain("Two's home chat");
    expect(new URLSearchParams(location.search).get("bot")).toBe("barn");
    expect(location.hash).toBe("");
  });

  it("leaves no address of member one's on the sign-in screen when they sign out in another tab", async () => {
    signedInAs("one");
    // Only a fragment, so the test sees it go on its own.
    const tab = await openTab("/#ranch-1");
    cookie = null;
    await elsewhere({ id: "one-gone", at: NOW, signedOut: true, user: "one" });
    expect(tab.text()).toContain("Enter local workspace");
    expect(location.search).toBe("");
    expect(location.hash).toBe("");
  });

  it("drops an address member one opened while still connecting, so member two never lands in a chat both can open", async () => {
    signedInAs("one");
    holding = ["GET /bootstrap", "GET /bots/home/"];
    // Home is shared, so member two could open it too; the fragment names member one's message.
    const tab = await openTab("/?bot=home#home-1");
    expect(tab.text()).toContain("Connecting to your household");
    cookie = null;
    await elsewhere({ id: "one-gone", at: NOW, signedOut: true, user: "one" });
    expect(tab.text()).toContain("Enter local workspace");
    expect(location.search).toBe("");
    expect(location.hash).toBe("");
    holding = [];
    await signInAs(tab, "two");
    expect(tab.text()).toContain("Barn door sticks");
    expect(tab.text()).not.toContain("Two's home chat");
    expect(location.hash).toBe("");
    // Member one's bootstrap and chat read never answer this tab: it let them go.
    held = [];
  });

  it("drops a fragment alone that member one's page opened with, when they sign out before it connects", async () => {
    signedInAs("one");
    holding = ["GET /bootstrap"];
    const tab = await openTab("/#ranch-1");
    expect(tab.text()).toContain("Connecting to your household");
    cookie = null;
    await elsewhere({ id: "one-gone", at: NOW, signedOut: true, user: "one" });
    expect(tab.text()).toContain("Enter local workspace");
    expect(location.pathname + location.search).toBe("/");
    expect(location.hash).toBe("");
    held = [];
  });

  it("keeps the address of the account a bootstrap named when the record had not, once the same account is put back", async () => {
    // A sign-in whose answer named no account leaves the record without one until bootstrap names it.
    signedInAs("one");
    data.set(authEpochKey, JSON.stringify({ id: "unnamed", at: NOW - 60_000 }));
    const tab = await openTab("/?bot=ranch#latest");
    expect(tab.text()).toContain("Gate code is 4471");
    const named = data.get(authEpochKey)!;
    expect(JSON.parse(named)).toMatchObject({ user: "one" });
    await elsewhere({ id: "same-one", at: NOW, user: "one" });
    expect(tab.text()).toContain("Gate code is 4471");
    expect(location.search).toBe("?bot=ranch");
    expect(location.hash).toBe("#latest");
  });

  // The record can lag the cookie, as when storage refused the write of a sign-in. The page then opens
  // under member one's record with member two's cookie, and its address is member one's.
  it("drops member one's address when bootstrap names member two for a record that still names member one", async () => {
    signedInAs("one");
    cookie = "two";
    // Home is shared, so member two could open it too; the fragment names member one's message.
    const tab = await openTab("/?bot=home#home-1");
    expect(tab.text()).toContain("Barn door sticks");
    expect(tab.text()).not.toContain("Two's home chat");
    expect(tab.text()).not.toContain("no longer available");
    showsNothingOf(tab);
    expect(new URLSearchParams(location.search).get("bot")).toBe("barn");
    expect(location.hash).toBe("");
    expect(JSON.parse(data.get(authEpochKey)!)).toMatchObject({ user: "two" });
  });

  it("drops it too when storage refuses the write of the record, and asks the server twice, not forever", async () => {
    signedInAs("one");
    cookie = "two";
    refusing = { write: true };
    const tab = await openTab("/?bot=home#home-1");
    expect(tab.text()).toContain("Barn door sticks");
    showsNothingOf(tab);
    expect(new URLSearchParams(location.search).get("bot")).toBe("barn");
    expect(location.hash).toBe("");
    await advance(5_000);
    expect(calls.filter((call) => call.call.startsWith("GET /bootstrap"))).toHaveLength(2);
  });

  it("keeps member one's address when bootstrap names member one for a record that names member one", async () => {
    signedInAs("one");
    const tab = await openTab("/?bot=home#home-1");
    expect(tab.text()).toContain("One's home chat");
    expect(new URLSearchParams(location.search).get("bot")).toBe("home");
    expect(location.hash).toBe("#home-1");
    expect(calls.filter((call) => call.call.startsWith("GET /bootstrap"))).toHaveLength(1);
  });

  // The saved home follows the sign-in hint, and the address follows the record. When the two name
  // different members, as when storage refused one of the writes of a sign-in, the home is not drawn,
  // or it would mark the address that opened under the record as the hint's member's.
  it("keeps an address the person opened while signed out, which named no account's chat yet", async () => {
    const tab = await openTab("/?bot=home");
    await signInAs(tab, "two");
    expect(tab.text()).toContain("Two's home chat");
    expect(new URLSearchParams(location.search).get("bot")).toBe("home");
  });

  it("keeps an address the person opened while signed out when another tab signs member two in", async () => {
    const tab = await openTab("/?bot=home#home-1");
    expect(tab.text()).toContain("Enter local workspace");
    cookie = "two";
    await elsewhere({ id: "two-settled", at: NOW, user: "two" });
    expect(tab.text()).toContain("Two's home chat");
    expect(new URLSearchParams(location.search).get("bot")).toBe("home");
    expect(location.hash).toBe("#home-1");
  });
});

describe("the record's other guards", () => {
  it("asks the server when the record is in a format it cannot read, and writes its own once the server names the account", async () => {
    // A newer release's record. Treated as a settled change, never as one under way, so a record this
    // code cannot read can never hold a tab on the connecting screen.
    signedInAs("one");
    data.set(authEpochKey, JSON.stringify({ format: 2, epoch: "from a newer release" }));
    const tab = await openTab("/?bot=ranch");
    expect(tab.text()).toContain("Gate code is 4471");
    // Every tab, of either release, then sees one change and asks the server, which names the same account.
    expect(JSON.parse(data.get(authEpochKey)!)).toMatchObject({ user: "one" });
  });

  it("shows the account the server names, and drops it at its own sign-out, when storage refuses every read", async () => {
    signedInAs("one");
    refusing = { read: true };
    const tab = await openTab("/?bot=ranch");
    expect(tab.text()).toContain("Gate code is 4471");
    await signOutFrom(tab);
    showsNothingOf(tab);
    expect(tab.text()).toContain("Enter local workspace");
  });

  it.each([true, false])(
    "rechecks uncertain logout and only clears content for a confirmed end (%s)",
    async (ended) => {
      signedInAs("one");
      const tab = await openTab("/?bot=ranch");
      const key = "agent-interface:submission:one:home";
      data.set(key, JSON.stringify({ text: "Keep this" }));
      const capture = "wildbots:braindump:one:sage";
      sessionStorage.setItem(capture, "Unsent notes");
      holding = ["POST /auth/logout"];
      await signOutFrom(tab);
      if (ended) cookie = null;
      const before = calls.length;
      await answerHeld("POST /auth/logout", {
        status: 504,
        body: { code: "CONNECTION_UNAVAILABLE" },
      });
      await advance(0);
      expect(calls.slice(before).map((item) => item.call)).toContain("GET /bootstrap?roster=lean");
      expect(data.has(key)).toBe(!ended);
      expect(sessionStorage.getItem(capture)).toBe(ended ? null : "Unsent notes");
      sessionStorage.removeItem(capture);
      if (ended) showsNothingOf(tab);
      else
        expect(
          document.querySelector('[role="alertdialog"] [role="alert"]')?.textContent,
        ).toContain("You’re still signed in");
    },
  );

  it("keeps the warning and the local draft when the session recheck is inconclusive", async () => {
    signedInAs("one");
    const tab = await openTab("/?bot=ranch");
    const key = "agent-interface:draft:one:home";
    data.set(key, JSON.stringify({ text: "Only here", dirty: true, attachments: [] }));
    holding = ["POST /auth/logout", "GET /bootstrap"];
    await signOutFrom(tab);
    await answerHeld("POST /auth/logout", { status: 502, body: { error: "Gateway failed" } });
    expect(
      document.querySelector<HTMLButtonElement>('[role="alertdialog"] button.danger')?.disabled,
    ).toBe(true);
    await answerHeld("GET /bootstrap", {
      status: 401,
      body: { error: "Upstream authorization failed" },
    });
    expect(document.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toContain(
      "Couldn’t confirm sign-out",
    );
    expect(data.get(key)).toContain("Only here");
  });

  it("drops member one at its own sign-out when storage refuses every write, though it cannot tell other tabs", async () => {
    signedInAs("one");
    const tab = await openTab("/?bot=ranch");
    refusing = { write: true };
    await signOutFrom(tab);
    showsNothingOf(tab);
    expect(tab.text()).toContain("Enter local workspace");
    // Nothing after the sign-out went as member one, and the tab asked the server once, not forever.
    const logout = calls.findIndex((call) => call.call === "POST /auth/logout");
    expect(usedOne(logout).map((call) => call.call)).toEqual(["POST /auth/logout"]);
    await advance(5_000);
    expect(
      calls.slice(logout).filter((call) => call.call.startsWith("GET /bootstrap")).length,
    ).toBeLessThanOrEqual(1);
  });
});

describe("several tabs and work in flight", () => {
  it("takes member two's sign-in into two other tabs that show member one, with their events late and reversed", async () => {
    const signInTab = await openTab();
    signedInAs("one");
    const ranchTab = await openTab("/?bot=ranch");
    const homeTab = await openTab("/?bot=home");
    expect(ranchTab.text()).toContain("Ranch Hand");
    expect(homeTab.text()).toContain("One's home chat");
    let changeAt = -1;
    onWrite = (key, value) => {
      if (key === authEpochKey && changeAt < 0 && value?.includes('"changing"'))
        changeAt = calls.length;
    };
    await signInAs(signInTab, "two");
    await deliver("reversed");
    for (const tab of [signInTab, ranchTab, homeTab]) {
      expect(tab.text()).toContain("Barn Cat");
      showsNothingOf(tab, [...ONE, "One's home chat"]);
    }
    expect(usedOne(changeAt)).toEqual([]);
  });

  it("lets go of an upload and a send in flight for member one when another tab signs member two in", async () => {
    // An upload goes by XMLHttpRequest. Each one here waits for the test and records the cookie it carried.
    const uploads: {
      cookie: Member | null;
      aborted: boolean;
      onabort?: () => void;
      onload?: () => void;
      status: number;
      responseText: string;
    }[] = [];
    vi.stubGlobal(
      "XMLHttpRequest",
      class {
        upload = {};
        status = 0;
        responseText = "";
        onabort?: () => void;
        onload?: () => void;
        aborted = false;
        cookie = cookie;
        open(method: string, url: string) {
          if (method !== "POST" || url !== "/api/bots/home/uploads")
            throw new Error(`Unexpected upload ${method} ${url}`);
        }
        setRequestHeader() {}
        send() {
          uploads.push(this);
        }
        abort() {
          this.aborted = true;
          this.onabort?.();
        }
      },
    );
    signedInAs("one");
    holding = ["POST /bots/ranch/messages"];
    const tab = await openTab("/?bot=ranch");
    await typeInto(tab.container.querySelector("textarea")!, "Gate needs salt licks");
    await act(async () =>
      tab.container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
    );
    await advance(0);
    expect(held.map((item) => item.call.call)).toEqual(["POST /bots/ranch/messages"]);
    // A chat with a send on its way takes no files, so the upload is in another chat.
    await act(async () =>
      [...tab.container.querySelectorAll<HTMLButtonElement>("button.bot-item")]
        .find((item) => item.textContent?.includes("Home"))!
        .click(),
    );
    await advance(0);
    expect(tab.text()).toContain("One's home chat");
    const input = tab.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File(["north fence"], "fence.txt", { type: "text/plain" })],
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await advance(0);
    expect(uploads).toHaveLength(1);
    const changeAt = calls.length;
    cookie = "two";
    await elsewhere({ id: "two-settled", at: NOW, user: "two" });
    // The upload was let go with the generation that started it.
    expect(uploads[0]!.aborted).toBe(true);
    // The send that went out as member one answers now, as member one; nothing of it shows or follows it.
    await answerHeld("POST /bots/ranch/messages");
    await advance(5_000);
    expect(tab.text()).toContain("Barn door sticks");
    showsNothingOf(tab, [...ONE, "Gate needs salt licks", "fence.txt"]);
    expect(
      calls
        .slice(changeAt)
        .filter(
          (call) =>
            call.cookie === "one" ||
            call.call.includes("/ranch/") ||
            call.body.includes("Gate needs salt licks"),
        ),
    ).toEqual([]);
    expect(uploads).toHaveLength(1);
  });

  it("never sends member one's leaving reports as anyone, from the screens a change unmounts", async () => {
    // The old screens unmount in a commit of their own, while this tab still acts under the old record,
    // so any request their cleanup makes is refused. Presence and device activity are also fenced by
    // generation, so this goes red only when both guards are gone; see the ledger.
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const signInTab = await openTab();
    signedInAs("one");
    const tab = await openTab("/?bot=ranch");
    await advance(0);
    expect(calls.map((call) => call.call)).toEqual(
      expect.arrayContaining(["PUT /devices/activity", "PUT /bots/ranch/presence"]),
    );
    let changeAt = -1;
    onWrite = (key, value) => {
      if (key === authEpochKey && changeAt < 0 && value?.includes('"changing"'))
        changeAt = calls.length;
    };
    await signInAs(signInTab, "two");
    await deliver();
    expect(tab.text()).toContain("Barn Cat");
    expect(
      calls
        .slice(changeAt)
        .filter(
          (call) =>
            call.call === "PUT /bots/ranch/presence" ||
            (call.call === "PUT /devices/activity" && call.body.includes('"inactive"')),
        ),
    ).toEqual([]);
  });
});
