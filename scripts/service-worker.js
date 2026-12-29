/* Build placeholders are replaced by build-worker.mjs. No private data belongs in this cache. */
const CACHE = "agent-interface-__BUILD_ID__";
const INSTALL_FILES = __PRECACHE__;
const INSTALL_PATHS = new Set(INSTALL_FILES);
const WARM_FILES = __WARM__;
const ON_DEMAND_FILES = __ON_DEMAND__;
const LAZY_PATHS = new Set([...WARM_FILES, ...ON_DEMAND_FILES]);
const HASHED_ASSET = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;
const WARM_CONNECTIONS = 3;
const OUTDATED = "/.shell-outdated";
const OPEN_ACK_MS = 250;

// A retired chunk falls through to the app shell with a 200, which must never be kept as code.
const usable = (response) =>
  response.ok && !(response.headers.get("content-type") || "").startsWith("text/html");

const acceptable = (path, response) =>
  path.startsWith("/assets/") ? usable(response) : response.ok;

async function olderCaches() {
  const keys = (await caches.keys()).filter(
    (key) => key.startsWith("agent-interface-") && key !== CACHE,
  );
  return Promise.all(keys.map((key) => caches.open(key)));
}

async function reuse(cache, older, path) {
  if (!HASHED_ASSET.test(path)) return false;
  try {
    for (const previous of older) {
      const kept = await previous.match(path);
      if (kept && usable(kept)) {
        await cache.put(path, kept);
        return true;
      }
    }
  } catch {
    /* An unreadable old cache only means fetching the file. */
  }
  return false;
}

async function install() {
  const existed = await caches.has(CACHE);
  const cache = await caches.open(CACHE);
  try {
    const older = await olderCaches();
    await Promise.all(
      INSTALL_FILES.map(async (path) => {
        if (await reuse(cache, older, path)) return;
        const response = await fetch(path);
        if (!acceptable(path, response))
          throw new Error(
            "Cannot install " +
              path +
              ": " +
              response.status +
              " " +
              response.headers.get("content-type"),
          );
        await cache.put(path, response);
      }),
    );
    for (const path of [...WARM_FILES, ...ON_DEMAND_FILES]) await reuse(cache, older, path);
  } catch (error) {
    if (!existed) await caches.delete(CACHE);
    throw error;
  }
}

let warming;
function warm() {
  return (warming ??= (async () => {
    const cache = await caches.open(CACHE);
    const queue = WARM_FILES.slice();
    const worker = async () => {
      for (let path = queue.shift(); path; path = queue.shift()) {
        try {
          if (await cache.match(path)) continue;
          const response = await fetch(path, { priority: "low" });
          if (usable(response)) await cache.put(path, response);
        } catch {
          /* Offline or replaced by a newer release. */
        }
      }
    };
    await Promise.all(Array.from({ length: WARM_CONNECTIONS }, worker));
  })().finally(() => {
    warming = undefined;
  }));
}

self.addEventListener("install", (event) => {
  event.waitUntil(install());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith("agent-interface-") && key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
  if (event.data?.type === "WARM") event.waitUntil(warm().catch(() => {}));
});

async function openCacheSafe() {
  try {
    return await caches.open(CACHE);
  } catch {
    return null;
  }
}

async function matchSafe(cache, key) {
  if (!cache) return undefined;
  try {
    return await cache.match(key);
  } catch {
    return undefined;
  }
}

async function putSafe(cache, key, response) {
  if (!cache) return;
  try {
    await cache.put(key, response);
  } catch {
    /* Cache writes are best effort when storage is unavailable or full. */
  }
}

async function networkShell(request, cache) {
  try {
    return await fetch(request);
  } catch {
    return (await matchSafe(cache, "/index.html")) || Response.error();
  }
}

async function revalidate(cache, copy) {
  try {
    const response = await fetch("/index.html", { cache: "no-store", redirect: "manual" });
    if (!response.ok) return;
    if ((await response.text()) === (await copy.text())) return;
    await putSafe(cache, OUTDATED, new Response(""));
  } catch {
    return;
  }
  await self.registration.update().catch(() => {});
}

async function openShell(event) {
  const cache = await openCacheSafe();
  const cached = await matchSafe(cache, "/index.html");
  if (!cached || (await matchSafe(cache, OUTDATED))) return networkShell(event.request, cache);
  if (cache) event.waitUntil(revalidate(cache, cached.clone()));
  return cached;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return;
  if (request.mode === "navigate" && (url.pathname === "/" || url.pathname === "/index.html")) {
    event.respondWith(openShell(event));
    return;
  }
  if (LAZY_PATHS.has(url.pathname)) {
    event.respondWith(
      (async () => {
        const cache = await openCacheSafe();
        const cached = await matchSafe(cache, url.pathname);
        if (cached) return cached;
        const response = await fetch(request);
        if (usable(response) && cache)
          event.waitUntil(putSafe(cache, url.pathname, response.clone()));
        return response;
      })(),
    );
    return;
  }
  if (!INSTALL_PATHS.has(url.pathname) || url.pathname === "/index.html") return;
  event.respondWith(
    (async () => {
      const cache = await openCacheSafe();
      return (await matchSafe(cache, url.pathname)) || fetch(request);
    })(),
  );
});

function conversationUrl(value) {
  try {
    const url = new URL(value || "/", self.location.origin);
    if (url.origin !== self.location.origin || url.pathname !== "/")
      return self.location.origin + "/";
    const view = url.searchParams.get("view");
    if (view === "today") {
      const reminder = url.searchParams.get("reminder");
      return (
        self.location.origin +
        "/?view=today" +
        (reminder ? "&reminder=" + encodeURIComponent(reminder) : "")
      );
    }
    if (view === "accounts") return self.location.origin + "/?view=" + view;
    const bot = url.searchParams.get("bot");
    const routine = url.searchParams.get("routine");
    return (
      self.location.origin +
      "/" +
      (bot
        ? "?bot=" +
          encodeURIComponent(bot) +
          (routine ? "&routine=" + encodeURIComponent(routine) : "")
        : "")
    );
  } catch {
    return self.location.origin + "/";
  }
}

function updateBadge(count) {
  if (!Number.isInteger(count) || count < 0) return;
  if (count > 0) void self.navigator?.setAppBadge?.(count).catch(() => {});
  else void self.navigator?.clearAppBadge?.().catch(() => {});
}

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data?.json() || {};
  } catch {
    /* A malformed payload still opens the app. */
  }
  const url = conversationUrl(data.url);
  event.waitUntil(
    (async () => {
      try {
        await self.registration.showNotification(String(data.title || "WildBots").slice(0, 100), {
          body: String(data.body || "Your assistant has an update.").slice(0, 240),
          icon: "/icon-192.png",
          badge: "/icon-192.png",
          tag: typeof data.tag === "string" ? data.tag : undefined,
          data: { url },
        });
      } catch {
        /* Still update the badge below. */
      }
      updateBadge(data.badge);
    })(),
  );
});

function askToOpen(client, url) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const done = (opened) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(opened);
    };
    const timer = setTimeout(() => done(false), OPEN_ACK_MS);
    channel.port1.onmessage = () => done(true);
    try {
      client.postMessage({ type: "OPEN_CHAT", url }, [channel.port2]);
    } catch {
      done(false);
    }
  });
}

async function openChat(notification) {
  const url = conversationUrl(notification.data?.url);
  const windows = await self.clients.matchAll({ type: "window" });
  const existing =
    windows.find((client) => client.focused) ??
    windows.find((client) => client.visibilityState === "visible") ??
    windows[0];
  if (!existing) {
    await self.clients.openWindow(url).catch(() => {});
    return;
  }
  const focusing = existing.focus().catch(() => {});
  const answered = await askToOpen(existing, url);
  await focusing;
  if (answered) return;
  try {
    await existing.navigate(url);
  } catch {
    await self.clients.openWindow(url).catch(() => {});
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openChat(event.notification));
});
