// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountStart, settleAccount, watchAccount } from "../src/app/account-epoch";
import { authEpochKey, rememberTheme, themeKey } from "../src/app/storage";
import { AccountChanged, clearResponseCache, request } from "../src/client-api";

// public/boot.js runs here as the browser runs it, as a classic script, against the app's real client
// API. fetch is the edge: each call is recorded and answered by the test.
const BOOT = readFileSync("public/boot.js", "utf8");
const runBoot = () => window.eval(BOOT);
const LEAN = "/bootstrap?roster=lean";
type Call = { url: string; init: RequestInit };
let calls: Call[];
let answers: (() => Promise<Response>)[];
let unwatch: (() => void) | undefined;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const bootstrap = { user: { id: "one" }, bots: [] };
const leanBootstrap = () => request("GET /bootstrap", { query: { roster: "lean" } });
const urls = () => calls.map((call) => call.url);
const record = (fields: object, id = "earlier") => JSON.stringify({ id, at: 1, ...fields });
const signedInAs = (user: string, id?: string) =>
  localStorage.setItem(authEpochKey, record({ user }, id));

beforeEach(() => {
  window.__wildbotsStartup = undefined;
  clearResponseCache();
  localStorage.clear();
  document.documentElement.setAttribute("data-theme", "system");
  calls = [];
  answers = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      const next = answers.shift();
      if (!next) throw new Error(`Unexpected request ${url}`);
      return next();
    }),
  );
});
afterEach(() => {
  unwatch?.();
  unwatch = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.__wildbotsStartup = undefined;
});

describe("the read boot.js starts", () => {
  it("is the request the app makes for its first bootstrap", async () => {
    answers.push(async () => json(bootstrap));
    await leanBootstrap();
    const own = calls.shift()!;
    clearResponseCache();
    answers.push(async () => json(bootstrap));
    runBoot();
    const early = calls.shift()!;
    // Everything the server sees: address, method, cookie, cache mode and headers.
    const sent = ({ url, init }: Call) => ({
      url,
      method: init.method ?? "GET",
      credentials: init.credentials,
      cache: init.cache,
      headers: [...new Headers(init.headers)],
    });
    expect(sent(early)).toEqual(sent(own));
  });

  it("answers the app's first bootstrap, so the page reads it once", async () => {
    signedInAs("one");
    answers.push(async () => json(bootstrap));
    runBoot();
    await expect(leanBootstrap()).resolves.toEqual(bootstrap);
    expect(urls()).toEqual([`/api${LEAN}`]);
    // Taken once: the next bootstrap reads again.
    answers.push(async () => json({ ...bootstrap, bots: [{ id: "later" }] }));
    await expect(leanBootstrap()).resolves.toMatchObject({ bots: [{ id: "later" }] });
    expect(calls).toHaveLength(2);
  });

  it("starts once per page", () => {
    answers.push(async () => json(bootstrap));
    runBoot();
    runBoot();
    expect(calls).toHaveLength(1);
  });

  it("is left for its own path: another read of bootstrap reads for itself", async () => {
    answers.push(
      async () => json(bootstrap),
      async () => json({ user: { id: "one" } }),
    );
    runBoot();
    await request("GET /bootstrap");
    expect(urls()).toEqual([`/api${LEAN}`, "/api/bootstrap"]);
    await expect(leanBootstrap()).resolves.toEqual(bootstrap);
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["another member signed in", record({ user: "two" }, "later")],
    ["this browser signed out", record({ signedOut: true, user: "one" }, "later")],
    ["storage was cleared", null],
  ])("is not used once %s in another tab", async (_name, next) => {
    signedInAs("one");
    answers.push(async () => json(bootstrap));
    runBoot();
    const signal = calls[0].init.signal!;
    if (next === null) localStorage.removeItem(authEpochKey);
    else localStorage.setItem(authEpochKey, next);
    answers.push(async () => json({ user: { id: "two" }, bots: [] }));
    await expect(leanBootstrap()).resolves.toMatchObject({ user: { id: "two" } });
    expect(calls).toHaveLength(2);
    expect(signal.aborted).toBe(true);
  });

  it("is aborted and dropped when this tab signs out", async () => {
    signedInAs("one");
    answers.push(async () => json(bootstrap));
    runBoot();
    settleAccount({ signedOut: true, user: "one" });
    expect(calls[0].init.signal!.aborted).toBe(true);
    expect(window.__wildbotsStartup).toBeUndefined();
  });

  it("is refused, answer and all, when the account changes after the app takes it", async () => {
    signedInAs("one");
    accountStart();
    unwatch = watchAccount(() => {});
    let answer!: (response: Response) => void;
    answers.push(() => new Promise<Response>((resolve) => (answer = resolve)));
    runBoot();
    const read = leanBootstrap();
    signedInAs("two", "later");
    answer(json(bootstrap));
    await expect(read).rejects.toBeInstanceOf(AccountChanged);
  });

  it("is never started where this browser signed out", () => {
    localStorage.setItem(authEpochKey, record({ signedOut: true, user: "one" }));
    rememberTheme("one", "dark");
    runBoot();
    expect(calls).toEqual([]);
    expect(window.__wildbotsStartup).toBeUndefined();
    expect(document.documentElement.getAttribute("data-theme")).toBe("system");
  });

  it.each([
    ["a network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
    [
      "an abort of its own",
      () => Promise.reject(new DOMException("The operation was aborted.", "AbortError")),
    ],
  ])("hands over to the app's own read after %s", async (_name, failure) => {
    answers.push(failure, async () => json(bootstrap));
    runBoot();
    await expect(leanBootstrap()).resolves.toEqual(bootstrap);
    expect(urls()).toEqual([`/api${LEAN}`, `/api${LEAN}`]);
  });

  it.each([
    [
      "a refused session is the sign-in",
      () => json({ error: "Sign in required", code: "session_expired" }, 401),
      { status: 401, code: "session_expired" },
    ],
    [
      "a page in place of JSON is refused",
      () => new Response("<html>Proxy error</html>", { status: 200 }),
      { status: 502, code: "INVALID_RESPONSE" },
    ],
    ["a server error is reported", () => json({ error: "Restarting" }, 503), { status: 503 }],
  ])("is judged as the app's own answer would be: %s", async (_name, answer, refusal) => {
    answers.push(async () => answer());
    runBoot();
    await expect(leanBootstrap()).rejects.toMatchObject(refusal);
    expect(calls).toHaveLength(1);
  });

  it.each<[string, (held: Record<string, unknown>) => unknown]>([
    ["something that is not a read", () => "soon"],
    ["a read with no response", (held) => ({ ...held, response: undefined })],
    ["a read with no way to abort it", (held) => ({ ...held, abort: undefined })],
    ["a read whose record is not text", (held) => ({ ...held, epoch: 1 })],
  ])("is not taken from %s", async (_name, change) => {
    answers.push(
      async () => json(bootstrap),
      async () => json(bootstrap),
    );
    runBoot();
    window.__wildbotsStartup = change(window.__wildbotsStartup as Record<string, unknown>);
    await expect(leanBootstrap()).resolves.toEqual(bootstrap);
    expect(calls).toHaveLength(2);
  });

  it("counts toward the app's deadline, which aborts it without a second read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // A server that never answers: fetch ends only when its signal does.
    answers.push(
      () =>
        new Promise<Response>((_resolve, reject) => {
          const signal = calls.at(-1)!.init.signal!;
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
    );
    runBoot();
    const refused = expect(leanBootstrap()).rejects.toMatchObject({ status: 504 });
    await vi.advanceTimersByTimeAsync(20_000);
    await refused;
    expect(calls).toHaveLength(1);
  });
});

describe("the theme boot.js applies before the bundle", () => {
  const painted = () => {
    answers.push(async () => json(bootstrap));
    runBoot();
    return document.documentElement.getAttribute("data-theme");
  };

  it("is the one this device last showed the account its record names", () => {
    signedInAs("one");
    rememberTheme("one", "dark");
    expect(painted()).toBe("dark");
  });

  it.each([
    ["a theme saved for another account", () => signedInAs("two"), '{"user":"one","theme":"dark"}'],
    ["no account record", () => {}, '{"user":"one","theme":"dark"}'],
    [
      "a record that names no account",
      () => localStorage.setItem(authEpochKey, record({})),
      '{"theme":"dark"}',
    ],
    ["a theme the page does not have", () => signedInAs("one"), '{"user":"one","theme":"sepia"}'],
    ["an unreadable theme", () => signedInAs("one"), "{not json"],
  ])("leaves the default for %s, and still reads", (_name, account, saved) => {
    account();
    localStorage.setItem(themeKey, saved);
    expect(painted()).toBe("system");
    expect(urls()).toEqual([`/api${LEAN}`]);
  });

  it("leaves the default, and still reads, when storage is blocked", async () => {
    const blocked = () => {
      throw new DOMException("Blocked", "SecurityError");
    };
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    expect(painted()).toBe("system");
    await expect(leanBootstrap()).resolves.toEqual(bootstrap);
    expect(calls).toHaveLength(1);
  });
});
