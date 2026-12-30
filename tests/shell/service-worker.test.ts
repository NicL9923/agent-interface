import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app";
import { loadConfig } from "../../src/server/config";
import { isHashedAsset } from "../../src/server/static-cache";
import type { AnyMock } from "../helpers/mock-of";
import { fakeRuntime } from "../helpers/server";
import { byText } from "../helpers/sort";

const INSTALL = ["/index.html", "/assets/app-a1234567.js", "/icon-192.png", "/assets/vendor.js"];
const WARM = ["/assets/panel-b1234567.js", "/assets/panel-c1234567.css"];
const ON_DEMAND = ["/assets/xterm-d1234567.js"];
const script = (install = INSTALL, warm = WARM, onDemand = ON_DEMAND) =>
  readFileSync("scripts/service-worker.js", "utf8")
    .replace("__BUILD_ID__", "test")
    .replace("__PRECACHE__", JSON.stringify(install))
    .replace("__WARM__", JSON.stringify(warm))
    .replace("__ON_DEMAND__", JSON.stringify(onDemand));
const js = (body = "export {}") =>
  new Response(body, { headers: { "content-type": "text/javascript" } });
const html = () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
// A healthy server: pages are HTML and everything else is code or an image.
const healthy = (path: string) => Promise.resolve(path.endsWith(".html") ? html() : js(path));

// A MessageChannel as the worker sees one: a message reaches the other port in a later task, and
// none arrives once the receiving port is closed.
class FakeMessageChannel {
  readonly port1 = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    closed: false,
    close() {
      this.closed = true;
    },
  };
  readonly port2 = {
    postMessage: (data: unknown) => {
      queueMicrotask(() => {
        if (!this.port1.closed) this.port1.onmessage?.({ data });
      });
    },
  };
}
type Port = FakeMessageChannel["port2"];
// An open window of the app. `controlled` says whether this worker controls it; `answers` whether its page
// says it opened what it was asked to at once. A page that does not can still answer later on `ports`.
type Window = {
  id: string;
  url: string;
  controlled: boolean;
  answers: boolean;
  focused?: boolean;
  visibilityState?: string;
  ports: Port[];
  postMessage: ReturnType<typeof vi.fn>;
  focus: AnyMock;
  navigate: ReturnType<typeof vi.fn>;
};
type SwEvent = {
  request?: { url: string; method: string; mode: string };
  data?: unknown;
  notification?: {
    title?: string;
    body?: string;
    icon?: string;
    badge?: string;
    tag?: string;
    actions?: { action: string; title: string }[];
    data?: Record<string, unknown>;
    close?: () => void;
  };
  action?: string;
  waitUntil?: (value: Promise<unknown>) => void;
  respondWith?: (value: Promise<Response>) => void;
};
type SwHandler = (event: SwEvent) => void;
type SwHandlers = {
  install: SwHandler;
  activate: SwHandler;
  fetch: SwHandler;
  message: SwHandler;
  push: SwHandler;
  notificationclick: SwHandler;
};
function createHandlers() {
  const registered: Partial<Record<string, SwHandler>> = {};
  const addEventListener = (type: string, handler: SwHandler) => {
    registered[type] = handler;
  };
  const handlers: SwHandlers = {
    install: (event) => registered.install!(event),
    activate: (event) => registered.activate!(event),
    fetch: (event) => registered.fetch!(event),
    message: (event) => registered.message!(event),
    push: (event) => registered.push!(event),
    notificationclick: (event) => registered.notificationclick!(event),
  };
  return { handlers, addEventListener };
}

let windowIds = 0;
const openWindowOf = ({
  url = "https://app.example/?bot=home",
  controlled = true,
  answers = true,
  focused = false,
} = {}): Window => {
  const client: Window = {
    id: `window-${++windowIds}`,
    url,
    controlled,
    answers,
    focused,
    visibilityState: "hidden",
    ports: [],
    postMessage: vi.fn((_data: unknown, [port]: Port[]) => {
      if (!port) return;
      client.ports.push(port);
      if (client.answers) port.postMessage({ opened: true });
    }),
    focus: vi.fn(async () => client),
    navigate: vi.fn(async () => client),
  };
  return client;
};
type Stores = Map<string, Map<string, unknown>>;
/**
 * Runs the worker script in a fresh context. Passing `stores` starts it over cache storage an earlier
 * run left, as when the browser stops an idle worker and starts it again for the next event.
 */
function worker(
  options: {
    older?: Record<string, Record<string, Response>>;
    windows?: Window[];
    stores?: Stores;
  } = {},
) {
  const { handlers, addEventListener } = createHandlers();
  const setAppBadge = vi.fn(async (_count: number) => {}),
    clearAppBadge = vi.fn(async () => {});
  const showNotification = vi.fn(
    async (_title: string, _options: Record<string, unknown> = {}) => {},
  );
  const openWindow = vi.fn().mockResolvedValue(undefined);
  const claim = vi.fn().mockResolvedValue(undefined);
  const clients = {
    matchAll: async (query: { includeUncontrolled?: boolean } = {}) =>
      (options.windows ?? []).filter((client) => client.controlled || query.includeUncontrolled),
    openWindow,
    claim,
  };
  const update = vi.fn().mockResolvedValue(undefined),
    unregister = vi.fn().mockResolvedValue(true);
  const fetch = vi.fn().mockRejectedValue(new Error("offline"));
  // Installing needs the network; tests of later steps keep the default of being offline.
  // Cache storage by name. The current release's cache starts with its app shell, as after an install.
  const stores: Stores =
    options.stores ??
    new Map([
      [
        "agent-interface-test",
        new Map<string, unknown>([
          [
            "/index.html",
            new Response("static shell", { headers: { "content-type": "text/html" } }),
          ],
        ]),
      ],
    ]);
  for (const [name, entries] of Object.entries(options.older ?? {}))
    stores.set(name, new Map(Object.entries(entries)));
  const match = vi.fn();
  const put = vi.fn();
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name)!;
    return {
      // Like the Cache API, each match is a new response whose body can be read on its own.
      match: async (key: string) => {
        if (name === "agent-interface-test") match(key);
        const value = store.get(key);
        return value instanceof Response ? value.clone() : value;
      },
      put: async (key: string, value: unknown) => {
        put(key, value);
        store.set(key, value);
      },
    };
  };
  const context = {
    self: {
      location: { origin: "https://app.example" },
      addEventListener,
      registration: { showNotification, update, unregister },
      clients,
      navigator: { setAppBadge, clearAppBadge },
    },
    caches: {
      open,
      has: async (name: string) => stores.has(name),
      keys: async () => [...stores.keys()],
      delete: async (name: string) => stores.delete(name),
    },
    URL,
    Response,
    fetch,
    MessageChannel: FakeMessageChannel,
    // Read at call time, so a test's fake timers apply inside the worker too.
    setTimeout: (callback: () => void, delay?: number) => setTimeout(callback, delay),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  };
  vm.runInNewContext(script(), context);
  const run = async (type: "install" | "activate") => {
    let waited: Promise<unknown> | undefined;
    handlers[type]({
      waitUntil: (value: Promise<unknown>) => {
        waited = value;
      },
    });
    await waited;
  };
  // The page's request to warm. Returns what the worker handed to waitUntil, or undefined when it did not.
  const warm = () => {
    let waited: Promise<unknown> | undefined;
    handlers.message({
      data: { type: "WARM" },
      waitUntil: (value: Promise<unknown>) => {
        waited = value;
      },
    });
    return waited;
  };
  const install = () => {
    fetch.mockImplementation(healthy);
    return run("install");
  };
  // A navigation to the app. Returns its answer and whatever the worker left running after it.
  const navigate = async (url = "https://app.example/") => {
    let response: Promise<unknown> | undefined;
    const background: Promise<unknown>[] = [];
    handlers.fetch({
      request: { url, method: "GET", mode: "navigate" },
      respondWith: (value: Promise<unknown>) => {
        response = value;
      },
      waitUntil: (value: Promise<unknown>) => background.push(value),
    });
    const answer = await response;
    await Promise.all(background);
    return answer as Response;
  };
  return {
    handlers,
    fetch,
    match,
    put,
    stores,
    claim,
    clients,
    install,
    tryInstall: () => run("install"),
    activate: () => run("activate"),
    warm,
    navigate,
    showNotification,
    openWindow,
    setAppBadge,
    clearAppBadge,
    update,
    unregister,
  };
}

describe("service worker privacy and return path", () => {
  it("does not intercept API, generated downloads, POSTs or external resources", () => {
    const { handlers } = worker();
    for (const [url, method] of [
      ["https://app.example/api/bootstrap", "GET"],
      ["https://app.example/api/files/private-file", "GET"],
      ["https://app.example/api/events", "GET"],
      ["https://app.example/assets/app-a1234567.js", "POST"],
      ["https://other.example/assets/app-a1234567.js", "GET"],
    ] as const) {
      const respondWith = vi.fn();
      handlers.fetch({ request: { url, method, mode: "cors" }, respondWith });
      expect(respondWith).not.toHaveBeenCalled();
    }
  });

  it("installs only the app shell and the entry code, leaving lazy and admin-only code to later", async () => {
    const { install, fetch, stores } = worker();
    await install();
    expect(fetch.mock.calls.map(([path]) => path).sort(byText)).toEqual([...INSTALL].sort());
    const kept = [...stores.get("agent-interface-test")!.keys()];
    expect(kept.sort()).toEqual([...INSTALL].sort());
  });

  it("refuses to install when a code file comes back as HTML, so the browser retries and the old worker stays", async () => {
    const sw = worker();
    // A new release: no cache of its own yet.
    sw.stores.delete("agent-interface-test");
    sw.fetch.mockImplementation((path: string) =>
      path === "/assets/app-a1234567.js" ? Promise.resolve(html()) : healthy(path),
    );
    await expect(sw.tryInstall()).rejects.toThrow("/assets/app-a1234567.js");
    // Nothing from the failed attempt is left looking like a finished release.
    expect(sw.stores.has("agent-interface-test")).toBe(false);
  });

  it("keeps the serving cache when a reinstall of the same release fails, as after a rollback", async () => {
    const sw = worker();
    // The harness starts with this release's cache holding its shell, as when its worker is active.
    sw.fetch.mockImplementation((path: string) =>
      path === "/index.html" ? Promise.reject(new Error("offline")) : healthy(path),
    );
    await expect(sw.tryInstall()).rejects.toThrow("offline");
    sw.fetch.mockRejectedValue(new Error("offline"));
    expect(await (await sw.navigate()).text()).toBe("static shell");
  });

  it.each([
    [
      "an error status",
      () => new Response("gone", { status: 404 }),
      "Cannot install /icon-192.png: 404",
    ],
    [
      "a failed fetch",
      () => {
        throw new Error("offline");
      },
      "offline",
    ],
  ])("refuses to install on %s", async (_name, bad, expectedError) => {
    const sw = worker();
    sw.fetch.mockImplementation((path: string) =>
      path === "/icon-192.png" ? Promise.resolve().then(bad) : healthy(path),
    );
    sw.stores.delete("agent-interface-test");
    await expect(sw.tryInstall()).rejects.toThrow(expectedError);
    expect(sw.stores.has("agent-interface-test")).toBe(false);
  });

  it("stores each install file as it arrives, so a limit on connections cannot stall the install", async () => {
    const sw = worker();
    // Two connections, each busy until its response body is read, as when the cache stores it.
    let free = 2;
    const queued: (() => void)[] = [];
    sw.fetch.mockImplementation(async (path: string) => {
      if (free) free--;
      else await new Promise<void>((resolve) => queued.push(resolve));
      return healthy(path);
    });
    sw.put.mockImplementation(() => {
      const next = queued.shift();
      if (next) next();
      else free++;
    });
    const stalled = new Promise((resolve) => setTimeout(() => resolve("stalled"), 300));
    await expect(Promise.race([sw.tryInstall().then(() => "installed"), stalled])).resolves.toBe(
      "installed",
    );
  });

  it("installs a page-level file whatever its content type, since only bundles can be missing", async () => {
    const sw = worker();
    // A server without a manifest type answers it as HTML; that must not block every install.
    sw.fetch.mockImplementation((path: string) =>
      path === "/icon-192.png" ? Promise.resolve(html()) : healthy(path),
    );
    await expect(sw.tryInstall()).resolves.toBeUndefined();
  });

  it("still installs the HTML pages as HTML", async () => {
    const install = ["/index.html", "/native-computer.html", "/assets/app-a1234567.js"];
    const { handlers, addEventListener } = createHandlers();
    const stored = new Map<string, Response>();
    vm.runInNewContext(script(install), {
      self: {
        location: { origin: "https://app.example" },
        addEventListener,
      },
      caches: {
        has: async () => false,
        keys: async () => [],
        open: async () => ({
          match: async () => undefined,
          put: async (key: string, value: Response) => {
            stored.set(key, value);
          },
        }),
      },
      URL,
      Response,
      fetch: healthy,
    });
    let installed: Promise<unknown> | undefined;
    handlers.install({
      waitUntil: (value: Promise<unknown>) => {
        installed = value;
      },
    });
    await installed;
    expect([...stored.keys()].sort()).toEqual([...install].sort());
    expect(stored.get("/native-computer.html")!.headers.get("content-type")).toBe("text/html");
  });

  it.each([
    ["a lazy screen", WARM[0]],
    ["an admin-only chunk", ON_DEMAND[0]],
  ])("keeps %s after its first use so it works offline later", async (_name, path) => {
    const { handlers, fetch, put } = worker();
    const chunk = js();
    fetch.mockResolvedValueOnce(chunk);
    const request = { url: "https://app.example" + path, method: "GET", mode: "cors" };
    const kept: Promise<unknown>[] = [];
    const first = vi.fn();
    handlers.fetch({
      request,
      respondWith: first,
      waitUntil: (value: Promise<unknown>) => kept.push(value),
    });
    expect(await first.mock.calls[0]![0]).toBe(chunk);
    await Promise.all(kept);
    expect(put).toHaveBeenCalledWith(path, expect.any(Response));
    // Offline now: the stored copy answers and the network is not asked again.
    const second = vi.fn();
    handlers.fetch({ request, respondWith: second, waitUntil: () => {} });
    expect(await second.mock.calls[0]![0]).toBeInstanceOf(Response);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["a lazy screen", WARM[0]],
    ["an admin-only chunk", ON_DEMAND[0]],
  ])("never stores the app shell or an error as %s", async (_name, path) => {
    const { handlers, fetch, put } = worker();
    const request = { url: "https://app.example" + path, method: "GET", mode: "cors" };
    for (const response of [html(), new Response("missing", { status: 404 })]) {
      fetch.mockResolvedValueOnce(response);
      const respondWith = vi.fn();
      handlers.fetch({ request, respondWith, waitUntil: () => {} });
      expect(await respondWith.mock.calls[0]![0]).toBe(response);
    }
    expect(put).not.toHaveBeenCalled();
  });

  it("uses only the static shell for offline conversation navigation", async () => {
    const { navigate, match } = worker();
    expect(await (await navigate("https://app.example/?bot=shared")).text()).toBe("static shell");
    expect(match).toHaveBeenCalledWith("/index.html");
  });

  it("carries the saved bot through push and notification click", async () => {
    const { handlers, showNotification, openWindow } = worker();
    let done: Promise<unknown> | undefined;
    const waitUntil = (value: Promise<unknown>) => {
      done = value;
    };
    handlers.push({
      data: { json: () => ({ title: "Ready", url: "/?bot=family%20helper", tag: "run-1" }) },
      waitUntil,
    });
    await done;
    const notification = showNotification.mock.calls[0]![1]!;
    expect((notification.data as { url: string }).url).toBe(
      "https://app.example/?bot=family%20helper",
    );
    expect(notification.tag).toBe("run-1");
    handlers.notificationclick({ notification: { ...notification, close: vi.fn() }, waitUntil });
    await done;
    expect(openWindow).toHaveBeenCalledWith("https://app.example/?bot=family%20helper");
  });
  it("keeps routine results in a same-origin notification return path", async () => {
    const { handlers, showNotification, openWindow } = worker();
    let done: Promise<unknown> | undefined;
    const waitUntil = (value: Promise<unknown>) => {
      done = value;
    };
    handlers.push({
      data: { json: () => ({ url: "/?bot=ranch&routine=morning%20check&ignored=private" }) },
      waitUntil,
    });
    await done;
    const notification = showNotification.mock.calls[0]![1]!;
    expect((notification.data as { url: string }).url).toBe(
      "https://app.example/?bot=ranch&routine=morning%20check",
    );
    handlers.notificationclick({ notification: { ...notification, close: vi.fn() }, waitUntil });
    await done;
    expect(openWindow).toHaveBeenCalledWith((notification.data as { url: string }).url);
  });
});
it("opens Today for a digest without carrying unrelated URL parameters", async () => {
  const { handlers, showNotification, openWindow } = worker();
  let done: Promise<unknown> | undefined;
  const waitUntil = (value: Promise<unknown>) => {
    done = value;
  };
  handlers.push({ data: { json: () => ({ url: "/?view=today&ignored=private" }) }, waitUntil });
  await done;
  const notification = showNotification.mock.calls[0]![1]!;
  expect((notification.data as { url: string }).url).toBe("https://app.example/?view=today");
  handlers.notificationclick({ notification: { ...notification, close: vi.fn() }, waitUntil });
  await done;
  expect(openWindow).toHaveBeenCalledWith("https://app.example/?view=today");
});

it("keeps the model accounts address of a reconnect notification", async () => {
  const { handlers, showNotification } = worker();
  let done: Promise<unknown> | undefined;
  const waitUntil = (value: Promise<unknown>) => {
    done = value;
  };
  handlers.push({ data: { json: () => ({ url: "/?view=accounts&x=private" }) }, waitUntil });
  await done;
  expect((showNotification.mock.calls[0]![1]!.data as { url: string }).url).toBe(
    "https://app.example/?view=accounts",
  );
});

describe("service worker badge and server API contract", () => {
  async function push(sw: ReturnType<typeof worker>, data: object) {
    let done: Promise<unknown> | undefined;
    sw.handlers.push({
      data: { json: () => data },
      waitUntil: (value: Promise<unknown>) => {
        done = value;
      },
    });
    await done;
    return sw.showNotification.mock.calls.at(-1)![1];
  }

  it("sets the app badge from each push and clears it at zero, leaving it alone without a count", async () => {
    const sw = worker();
    await push(sw, { title: "Done", badge: 3 });
    expect(sw.setAppBadge).toHaveBeenCalledWith(3);
    await push(sw, { title: "Done", badge: 0 });
    expect(sw.clearAppBadge).toHaveBeenCalledOnce();
    await push(sw, { title: "Done" });
    await push(sw, { title: "Done", badge: -1 });
    expect(sw.setAppBadge).toHaveBeenCalledOnce();
  });

  it("only references /api/... fetch paths registered on the server", async () => {
    const source = readFileSync("scripts/service-worker.js", "utf8");
    const fetchPaths = [...source.matchAll(/\bfetch\(\s*["'`](\/api\/[^"'`?\s]+)/g)].map((match) =>
      match[1]!.replace(/\$\{[^}]+\}/g, "param"),
    );
    const literalApiPaths = [...source.matchAll(/["'`](\/api\/[A-Za-z0-9_/:.-]+)["'`]/g)].map(
      (match) => match[1]!.replace(/\$\{[^}]+\}/g, "param"),
    );
    const paths = [...new Set([...fetchPaths, ...literalApiPaths])];
    const { app, routes } = await createApp(
      loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
      fakeRuntime({ close: async () => {} }),
      { background: false },
    );
    try {
      const matchers = routes
        .filter((route) => route.url.startsWith("/api/") && route.method !== "HEAD")
        .map(
          (route) => new RegExp(`^${route.url.replace(/:[^/]+/g, "[^/]+").replace(/\*/g, ".*")}$`),
        );
      for (const path of paths) {
        expect(
          matchers.some((pattern) => pattern.test(path)),
          `scripts/service-worker.js references unregistered API path ${path}`,
        ).toBe(true);
      }
    } finally {
      await app.close();
    }
  });
});

describe("service worker release updates", () => {
  const older = (entries: Record<string, Response>) => ({
    older: { "agent-interface-previous": entries },
  });
  const current = (sw: ReturnType<typeof worker>) => sw.stores.get("agent-interface-test")!;
  const fetched = (sw: ReturnType<typeof worker>) =>
    sw.fetch.mock.calls.map(([path]) => path).sort(byText);

  it("copies a hashed file the last release already holds instead of fetching it", async () => {
    const sw = worker(
      older({ "/assets/app-a1234567.js": js("old body"), "/assets/panel-b1234567.js": js() }),
    );
    await sw.install();
    expect(fetched(sw)).toEqual(["/assets/vendor.js", "/icon-192.png", "/index.html"]);
    expect(await (current(sw).get("/assets/app-a1234567.js") as Response).text()).toBe("old body");
    // Lazy files carry over too, since copying costs nothing, but nothing absent is invented.
    expect(current(sw).has("/assets/panel-b1234567.js")).toBe(true);
    expect(current(sw).has("/assets/panel-c1234567.css")).toBe(false);
  });

  it("fetches the pages, icons and unhashed files fresh even when the last release holds them", async () => {
    const sw = worker(
      older({
        "/index.html": html(),
        "/icon-192.png": js(),
        "/assets/vendor.js": js(),
        "/assets/app-a1234567.js": js(),
      }),
    );
    await sw.install();
    expect(fetched(sw)).toEqual(["/assets/vendor.js", "/icon-192.png", "/index.html"]);
  });

  it("refetches a hashed file whose old copy is the app shell or an error rather than code", async () => {
    const sw = worker(
      older({
        "/assets/app-a1234567.js": html(),
        "/assets/panel-b1234567.js": new Response("gone", { status: 404 }),
      }),
    );
    await sw.install();
    expect(fetched(sw)).toEqual([...INSTALL].sort());
    expect(current(sw).has("/assets/panel-b1234567.js")).toBe(false);
  });

  it("takes a file from whichever older cache has it, and fetches the rest", async () => {
    const sw = worker({
      older: {
        "agent-interface-one": { "/assets/app-a1234567.js": js("one") },
        "agent-interface-two": {
          "/assets/panel-b1234567.js": js("two"),
          "/assets/app-a1234567.js": js("two"),
        },
        "unrelated-cache": { "/assets/panel-c1234567.css": js("private") },
      },
    });
    await sw.install();
    expect(current(sw).has("/assets/app-a1234567.js")).toBe(true);
    expect(current(sw).has("/assets/panel-b1234567.js")).toBe(true);
    expect(current(sw).has("/assets/panel-c1234567.css")).toBe(false);
  });

  it("falls back to fetching when an older cache cannot be read", async () => {
    const fetch = vi.fn(healthy);
    const open = async (name: string) =>
      name === "agent-interface-previous"
        ? {
            match: async () => {
              throw new Error("storage");
            },
          }
        : { match: async () => undefined, put: async () => {} };
    const { handlers, addEventListener } = createHandlers();
    vm.runInNewContext(script(), {
      self: {
        location: { origin: "https://app.example" },
        addEventListener,
      },
      caches: {
        open,
        has: async () => true,
        keys: async () => ["agent-interface-previous", "agent-interface-test"],
      },
      URL,
      Response,
      fetch,
    });
    let installed: Promise<unknown> | undefined;
    handlers.install({
      waitUntil: (value: Promise<unknown>) => {
        installed = value;
      },
    });
    await installed;
    expect(fetch.mock.calls.map(([path]) => path).sort(byText)).toEqual([...INSTALL].sort());
  });

  it("does not warm on activation, so activation never waits on downloads or leaves them unprotected", async () => {
    const sw = worker();
    await sw.activate();
    expect(sw.claim).toHaveBeenCalledOnce();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sw.fetch).not.toHaveBeenCalled();
  });

  it("warms lazy files when the page asks, under waitUntil, and never touches admin-only chunks", async () => {
    const sw = worker();
    const release: Array<() => void> = [];
    sw.fetch.mockImplementation(
      (path: string) =>
        new Promise<Response>((resolve) => {
          release.push(() => resolve(js(path)));
        }),
    );
    const waited = sw.warm();
    // The browser is told to keep the worker alive for the whole download.
    expect(typeof waited?.then).toBe("function");
    await vi.waitFor(() => expect(sw.fetch).toHaveBeenCalledTimes(WARM.length));
    expect(sw.fetch.mock.calls.map(([path]) => path).sort(byText)).toEqual([...WARM].sort());
    let settled = false;
    void waited!.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    release.forEach((resolve) => resolve());
    await waited;
    expect(WARM.every((path) => current(sw).has(path))).toBe(true);
    expect(current(sw).has(ON_DEMAND[0]!)).toBe(false);
  });

  it("ignores messages that are not requests to warm or skip waiting", () => {
    const sw = worker();
    const waitUntil = vi.fn();
    sw.handlers.message({ data: { type: "OTHER" }, waitUntil });
    sw.handlers.message({ data: undefined, waitUntil });
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("resumes after a cut-short run: a second warm fetches only what is still missing", async () => {
    const sw = worker();
    // The first run is stopped by the browser after one file; the rest never arrived.
    sw.fetch.mockResolvedValueOnce(js(WARM[0])).mockRejectedValue(new Error("terminated"));
    await sw.warm();
    expect(current(sw).has(WARM[0]!)).toBe(true);
    expect(current(sw).has(WARM[1]!)).toBe(false);
    sw.fetch.mockReset().mockImplementation(healthy);
    await sw.warm();
    expect(sw.fetch).toHaveBeenCalledExactlyOnceWith(WARM[1], expect.anything());
    expect(WARM.every((path) => current(sw).has(path))).toBe(true);
  });

  it("shares one run between pages that ask at the same time", async () => {
    const sw = worker();
    sw.fetch.mockImplementation(healthy);
    await Promise.all([sw.warm(), sw.warm()]);
    expect(sw.fetch).toHaveBeenCalledTimes(WARM.length);
  });

  it("warms only a few files at once and skips those already cached", async () => {
    const warm = Array.from(
      { length: 8 },
      (_unused, index) => `/assets/chunk${index}-abcdefg${index}.js`,
    );
    const { handlers, addEventListener } = createHandlers();
    const stored = new Map<string, unknown>([[warm[0]!, js()]]);
    let active = 0,
      peak = 0;
    const fetch = vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return js();
    });
    vm.runInNewContext(script(INSTALL, warm), {
      self: {
        location: { origin: "https://app.example" },
        addEventListener,
        clients: { claim: async () => {} },
      },
      caches: {
        keys: async () => [],
        open: async () => ({
          match: async (key: string) => stored.get(key),
          put: async (key: string, value: unknown) => {
            stored.set(key, value);
          },
        }),
      },
      URL,
      Response,
      fetch,
    });
    let waited: Promise<unknown> | undefined;
    handlers.message({
      data: { type: "WARM" },
      waitUntil: (value: Promise<unknown>) => {
        waited = value;
      },
    });
    await waited;
    expect(warm.every((path) => stored.has(path))).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(warm.length - 1);
    expect(peak).toBe(3);
  });

  it("never keeps a warmed file that came back as the app shell, an error or nothing", async () => {
    const sw = worker();
    sw.fetch
      .mockResolvedValueOnce(html())
      .mockResolvedValueOnce(new Response("gone", { status: 404 }));
    await sw.warm();
    expect(sw.fetch).toHaveBeenCalledTimes(WARM.length);
    expect(sw.put).not.toHaveBeenCalled();
    expect(WARM.some((path) => current(sw).has(path))).toBe(false);
  });

  it("removes older releases when it activates", async () => {
    const sw = worker(older({ "/assets/app-a1234567.js": js() }));
    sw.fetch.mockRejectedValue(new Error("offline"));
    await sw.activate();
    expect([...sw.stores.keys()]).toEqual(["agent-interface-test"]);
  });

  it("judges hashed names the way the server does when it marks them immutable", () => {
    const root = "/srv/dist/client";
    const source = script();
    const hashed = vm.runInNewContext(`${source}\n;(path) => HASHED_ASSET.test(path)`, {
      self: { addEventListener: () => {}, location: { origin: "https://app.example" } },
      caches: {},
      URL,
      Response,
      fetch: vi.fn(),
    }) as (path: string) => boolean;
    for (const name of [
      "assets/index-D7HmB6AI.js",
      "assets/Avatar-BilO5MgL.css",
      "assets/use-action-CcK_b2am.js",
      "assets/a-b-_-_-_-_.png",
      "assets/index-D7HmB6A.js",
      "assets/index-D7HmB6AIx.js",
      "assets/sub/index-D7HmB6AI.js",
      "assets/vendor.js",
      "index.html",
      "icon-192.png",
      "manifest.webmanifest",
      "native-computer.html",
      "index-D7HmB6AI.js",
    ])
      expect(hashed("/" + name), name).toBe(isHashedAsset(root, `${root}/${name}`));
  });
});

describe("service worker app shell", () => {
  const shell = (body = '<!doctype html><script src="/assets/app-a1234567.js">') =>
    new Response(body, { headers: { "content-type": "text/html" } });
  const NEXT = '<!doctype html><script src="/assets/app-z7654321.js">';
  // Where the worker notes that its cached shell is out of date. The tests only ask whether it is there.
  const MARKER = "/.shell-outdated";
  // This release's cache holds a real shell, as after an install.
  const installed = (options: Parameters<typeof worker>[0] = {}) => {
    const sw = worker(options);
    sw.stores.get("agent-interface-test")!.set("/index.html", shell());
    return sw;
  };
  const outdated = (sw: ReturnType<typeof worker>, name = "agent-interface-test") =>
    sw.stores.get(name)?.has(MARKER) ?? false;
  const window = (url = "https://app.example/?bot=ranch") => openWindowOf({ url });
  // The worker's own background check asks for /index.html by path; a navigation passes its request.
  const navigations = (sw: ReturnType<typeof worker>) =>
    sw.fetch.mock.calls.filter(([request]) => typeof request !== "string");

  it("opens from this release's cache without waiting on the network", async () => {
    const sw = installed();
    let check!: () => void;
    // The network answers only after the shell has opened.
    sw.fetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          check = () => resolve(shell());
        }),
    );
    let answer: unknown;
    sw.handlers.fetch({
      request: { url: "https://app.example/", method: "GET", mode: "navigate" },
      respondWith: (value: Promise<Response>) => {
        void value.then((resolved) => {
          answer = resolved;
        });
      },
      waitUntil: () => {},
    });
    await vi.waitFor(() => expect(answer).toBeInstanceOf(Response));
    expect(await (answer as Response).text()).toContain("/assets/app-a1234567.js");
    expect(navigations(sw)).toEqual([]);
    check();
  });

  it("opens a first visit, with no cache at all, from the network", async () => {
    const sw = worker({ stores: new Map() });
    sw.fetch.mockImplementation(async () => shell("from the network"));
    expect(await (await sw.navigate()).text()).toBe("from the network");
    // The navigation itself, and nothing in the background.
    expect(sw.fetch).toHaveBeenCalledOnce();
  });

  it("opens from the network when this release holds no shell, never from an older release", async () => {
    const sw = worker({
      older: { "agent-interface-previous": { "/index.html": shell("older release") } },
    });
    sw.stores.get("agent-interface-test")!.delete("/index.html");
    sw.fetch.mockImplementation(async () => shell("from the network"));
    expect(await (await sw.navigate()).text()).toBe("from the network");
    expect(sw.fetch).toHaveBeenCalledOnce();
  });

  it("checks the server's shell after opening and changes nothing when it is the same", async () => {
    const sw = installed();
    sw.fetch.mockImplementation(async () => shell());
    await sw.navigate();
    await sw.navigate();
    expect(sw.fetch.mock.calls).toEqual([
      ["/index.html", { cache: "no-store", redirect: "manual" }],
      ["/index.html", { cache: "no-store", redirect: "manual" }],
    ]);
    expect(outdated(sw)).toBe(false);
    expect(sw.update).not.toHaveBeenCalled();
  });

  it("notes a changed shell, checks for the release at once, and opens from the network from then on", async () => {
    const sw = installed();
    sw.fetch.mockImplementation(async () => shell(NEXT));
    // The load that finds the change still opens the copy it has.
    expect(await (await sw.navigate()).text()).toContain("/assets/app-a1234567.js");
    expect(outdated(sw)).toBe(true);
    expect(sw.update).toHaveBeenCalledOnce();
    sw.fetch.mockClear();
    sw.fetch.mockImplementation(async () => shell(NEXT));
    expect(await (await sw.navigate()).text()).toBe(NEXT);
    // The navigation, with no second check behind it.
    expect(navigations(sw)).toHaveLength(1);
    expect(sw.fetch).toHaveBeenCalledOnce();
  });

  it("keeps the note when the browser stops the worker and starts it again", async () => {
    const first = installed();
    first.fetch.mockImplementation(async () => shell(NEXT));
    await first.navigate();
    const restarted = worker({ stores: first.stores });
    restarted.fetch.mockImplementation(async () => shell(NEXT));
    expect(await (await restarted.navigate()).text()).toBe(NEXT);
    expect(navigations(restarted)).toHaveLength(1);
  });

  it("opens the cached shell offline once the note is set", async () => {
    const sw = installed();
    sw.fetch.mockImplementation(async () => shell(NEXT));
    await sw.navigate();
    sw.fetch.mockRejectedValue(new Error("offline"));
    expect(await (await sw.navigate()).text()).toContain("/assets/app-a1234567.js");
  });

  // One bad answer must never cost a person their work: no window reloads, and the worker stays.
  it.each([
    ["a redirect", () => Promise.resolve({ type: "opaqueredirect", status: 0, ok: false })],
    ["a sign-in", () => Promise.resolve(new Response("Sign in", { status: 401 }))],
    ["a refusal", () => Promise.resolve(new Response("No", { status: 403 }))],
    ["a server error", () => Promise.resolve(new Response("down", { status: 500 }))],
    ["no network", () => Promise.reject(new Error("offline"))],
    [
      "a body that breaks off",
      () =>
        Promise.resolve({
          type: "basic",
          status: 200,
          ok: true,
          text: () => Promise.reject(new TypeError("network error")),
        }),
    ],
  ])("changes nothing when the check gets %s", async (_name, answer) => {
    const open = [window(), window("https://app.example/?view=today")];
    const sw = installed({ windows: open });
    sw.fetch.mockImplementation(answer);
    expect(await (await sw.navigate()).text()).toContain("/assets/app-a1234567.js");
    expect(outdated(sw)).toBe(false);
    expect(sw.update).not.toHaveBeenCalled();
    expect(sw.unregister).not.toHaveBeenCalled();
    for (const client of open) expect(client.navigate).not.toHaveBeenCalled();
  });

  it("starts a new release with no note, whatever the last release noted", async () => {
    const old = installed();
    old.fetch.mockImplementation(async () => shell(NEXT));
    await old.navigate();
    // The next release's worker installs beside it in the same storage, then takes over.
    old.stores.set("agent-interface-previous", old.stores.get("agent-interface-test")!);
    old.stores.delete("agent-interface-test");
    const next = worker({ stores: old.stores });
    await next.install();
    await next.activate();
    expect(outdated(next)).toBe(false);
    next.fetch.mockClear();
    next.fetch.mockImplementation(async () => html());
    await next.navigate();
    expect(navigations(next)).toEqual([]);
  });
});

describe("service worker notification taps with the app open", () => {
  const url = "https://app.example/?bot=ranch";
  const tapped = {
    title: "Ranch Hand",
    body: "The north gate is latched.",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    tag: "bot:ranch",
    actions: [] as { action: string; title: string }[],
    data: { url: "/?bot=ranch" } as Record<string, unknown>,
  };
  async function tap(
    sw: ReturnType<typeof worker>,
    notification: Partial<typeof tapped> & { data: Record<string, unknown> } = tapped,
  ) {
    let done: Promise<unknown> | undefined;
    sw.handlers.notificationclick({
      notification: { ...tapped, close: vi.fn(), ...notification },
      waitUntil: (value: Promise<unknown>) => {
        done = value;
      },
    });
    return done!;
  }

  it("asks the window to open the chat in place and focuses it, without reloading it", async () => {
    const win = openWindowOf();
    const sw = worker({ windows: [win] });
    await tap(sw);
    expect(win.postMessage).toHaveBeenCalledTimes(1);
    expect(win.postMessage.mock.calls[0]?.[0]).toEqual({ type: "OPEN_CHAT", url });
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(win.navigate).not.toHaveBeenCalled();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("navigates the open window when the page does not acknowledge OPEN_CHAT in time", async () => {
    const win = openWindowOf({ answers: false });
    const sw = worker({ windows: [win] });
    await tap(sw);
    expect(win.navigate).toHaveBeenCalledWith(url);
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("opens a new window when no app window is open or navigating fails", async () => {
    const swEmpty = worker({ windows: [] });
    await tap(swEmpty);
    expect(swEmpty.openWindow).toHaveBeenCalledWith(url);

    const win = openWindowOf({ answers: false });
    win.navigate.mockRejectedValueOnce(new Error("blocked"));
    const swFail = worker({ windows: [win] });
    await tap(swFail);
    expect(swFail.openWindow).toHaveBeenCalledWith(url);
  });

  it("WEB-24: preserves the reminder parameter on Today notification taps", async () => {
    const win = openWindowOf();
    const sw = worker({ windows: [win] });
    await tap(sw, {
      title: "Reminder",
      data: { url: "/?view=today&reminder=task-42" },
    });
    expect(win.postMessage).toHaveBeenCalledTimes(1);
    expect(win.postMessage.mock.calls[0]?.[0]).toEqual({
      type: "OPEN_CHAT",
      url: "https://app.example/?view=today&reminder=task-42",
    });
  });

  it("WEB-26: falls back to the network when cache open, match, or put fails", async () => {
    const { handlers, addEventListener } = createHandlers();
    const fetchMock = vi.fn(async (req: Request | string) => {
      const target = typeof req === "string" ? req : req.url;
      return target.includes("/assets/") ? js("export const ok = true;") : html();
    });
    const brokenCaches = {
      open: vi.fn(async () => ({
        match: vi.fn(async () => {
          throw new Error("cache match failed");
        }),
        put: vi.fn(async () => {
          throw new Error("cache put failed");
        }),
      })),
    };
    vm.runInNewContext(script(), {
      self: {
        location: { origin: "https://app.example" },
        addEventListener,
        registration: { update: async () => {} },
      },
      caches: brokenCaches,
      URL,
      Response,
      fetch: fetchMock,
    });

    // Navigation succeeds even when cache.match throws.
    let navPromise!: Promise<Response>;
    handlers.fetch({
      request: { url: "https://app.example/", method: "GET", mode: "navigate" },
      respondWith: (p: Promise<Response>) => {
        navPromise = p;
      },
      waitUntil: (p: Promise<unknown>) => {
        void p;
      },
    });
    expect(await (await navPromise).text()).toBe("<!doctype html>");

    // Lazy asset succeeds even when cache.match and cache.put throw.
    let assetPromise!: Promise<Response>;
    const pending: Promise<unknown>[] = [];
    handlers.fetch({
      request: { url: "https://app.example" + WARM[0], method: "GET", mode: "cors" },
      respondWith: (p: Promise<Response>) => {
        assetPromise = p;
      },
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    expect(await (await assetPromise).text()).toBe("export const ok = true;");
    await Promise.all(pending);

    // Also works when caches.open itself rejects.
    brokenCaches.open.mockRejectedValue(new Error("cache open failed"));
    let navOpenFail!: Promise<Response>;
    handlers.fetch({
      request: { url: "https://app.example/", method: "GET", mode: "navigate" },
      respondWith: (p: Promise<Response>) => {
        navOpenFail = p;
      },
      waitUntil: (p: Promise<unknown>) => {
        void p;
      },
    });
    expect(await (await navOpenFail).text()).toBe("<!doctype html>");
  });
});
