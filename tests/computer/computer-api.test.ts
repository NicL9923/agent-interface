import Fastify from "fastify";
import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { installAuth, hash } from "../../src/server/auth.js";
import { installComputerRoutes, socketFrameLimit } from "../../src/server/computer.js";
import { rawDataText } from "../../src/server/raw-data-text.js";
import { loadConfig } from "../../src/server/config.js";
import { Store } from "../../src/server/store.js";
import type { ComputerStatus } from "../../src/shared/computer.js";
import type { Runtime } from "../../src/shared/types.js";
import { fakeRuntime, signIn } from "../helpers/server.js";
import { errorHandler } from "../../src/server/http-error.js";

const origin = "https://app.example.invalid";
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const shellId = (userId: string) =>
  "member-" + createHash("sha256").update(userId).digest("hex").slice(0, 32);
// A host double: attachments are a real child process that echoes nothing, never a shell.
function terminalDouble(live: string[] = []) {
  const ended: string[] = [];
  const double = {
    ended,
    available: true,
    target: "ranch@vps · /workspace",
    reason: undefined as string | undefined,
    isAvailable: async () => double.available,
    getReason: async () => double.reason,
    sessionId: shellId,
    sessions: async () => [...live],
    attach: () => spawn(process.execPath, ["-e", "process.stdin.resume()"]),
    end: async (userId: string) => {
      ended.push(shellId(userId));
    },
    endSession: async (id: string) => {
      ended.push(id);
    },
    close: () => {},
  };
  return double;
}
async function setup(
  options: { admins?: string; terminals?: ReturnType<typeof terminalDouble> } = {},
) {
  const logs: Record<string, unknown>[] = [];
  const app = Fastify({
      logger: {
        level: "info",
        stream: {
          write: (line: string) => {
            logs.push(JSON.parse(line));
          },
        },
      },
    }),
    store = new Store(":memory:");
  app.setErrorHandler(errorHandler({ production: true }));
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    GOOGLE_CLIENT_ID: "fixture",
    HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
    ...(options.admins === undefined ? {} : { COMPUTER_TERMINAL_ADMINS: options.admins }),
  });
  const computerRequest = vi.fn<NonNullable<Runtime["computerRequest"]>>(async (input) =>
    input.action === "observe"
      ? {
          ticket: "native-ticket-does-not-leave-the-server",
          path: "/api/display/ws",
          viewerId: "fixture-viewer-123456",
        }
      : {
          available: true,
          running: true,
          browserReady: true,
          label: "Household computer",
          control: { kind: "idle" },
          terminal: { available: false, target: "" },
        },
  );
  const upstream = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(upstream, "listening");
  upstream.on("connection", (socket) =>
    socket.on("message", (data, binary) => socket.send(data, { binary })),
  );
  const runtime = fakeRuntime({
    computerRequest,
    connectComputerDisplay: () =>
      new WebSocket(`ws://127.0.0.1:${(upstream.address() as { port: number }).port}`),
  });
  await app.register(cookie);
  await app.register(websocket);
  await installAuth(app, store, config);
  await installComputerRoutes(app, config, store, runtime, options.terminals);
  const login = (id: string) => ({
    ...signIn(store, origin, id, { csrf: "fixture-csrf", confirmed: true }),
    "user-agent": "fixture-browser",
  });
  cleanups.push(async () => {
    for (const ws of upstream.clients) ws.terminate();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    store.close();
  });
  cleanups.push(() => app.close());
  return {
    app,
    store,
    runtime,
    upstream,
    computerRequest,
    logs,
    one: login("one"),
    two: login("two"),
  };
}
const sessionHash = (headers: { cookie: string }) => hash(headers.cookie.slice("session=".length));
/** Bearer headers for an iOS app session, confirmed now unless told otherwise. */
function nativeLogin(store: Store, id: string, options: { confirmed?: boolean } = {}) {
  const token = randomBytes(32).toString("base64url");
  store.accounts.nativeSession(hash(token), id, Date.now() + 600_000);
  if (options.confirmed) store.accounts.confirmNativeSession(hash(token), Date.now());
  return {
    headers: { authorization: `Bearer ${token}`, "user-agent": "fixture-app" },
    hash: hash(token),
  };
}
const attachment = (s: Awaited<ReturnType<typeof setup>>, headers = s.one) =>
  s.app.inject({ method: "POST", url: "/api/computer/desktop", headers, payload: {} });

it("requires explicit terminal opt-in and absolute private configuration", () => {
  expect(loadConfig({}).computerTerminal).toBeUndefined();
  for (const [env, expectedError] of [
    [{ COMPUTER_TERMINAL_ENABLED: "yes" }, "COMPUTER_TERMINAL_ENABLED must be true or false"],
    [
      { COMPUTER_TERMINAL_ENABLED: "true" },
      "The computer terminal requires absolute state, workspace and runtime paths",
    ],
    [
      {
        COMPUTER_TERMINAL_ENABLED: "true",
        COMPUTER_STATE_DIR: "relative",
        COMPUTER_TERMINAL_CWD: "/workspace",
        COMPUTER_TERMINAL_RUNTIME: "/usr/local/bin/bun",
      },
      "The computer terminal requires absolute state, workspace and runtime paths",
    ],
    [
      {
        COMPUTER_TERMINAL_ENABLED: "true",
        COMPUTER_STATE_DIR: "/private/terminal",
        COMPUTER_TERMINAL_CWD: "/workspace",
        COMPUTER_TERMINAL_RUNTIME: "relative/bun",
      },
      "The computer terminal requires absolute state, workspace and runtime paths",
    ],
  ] as const)
    expect(() => loadConfig(env)).toThrow(expectedError);
  expect(
    loadConfig({
      COMPUTER_TERMINAL_ENABLED: "true",
      COMPUTER_STATE_DIR: "/private/terminal",
      COMPUTER_TERMINAL_CWD: "/workspace",
      COMPUTER_TERMINAL_RUNTIME: "/usr/local/bin/bun",
    }).computerTerminal,
  ).toEqual({
    stateDirectory: "/private/terminal",
    cwd: "/workspace",
    runtime: "/usr/local/bin/bun",
  });
});

it("defaults terminal administrators to integration administrators and keeps them inside the household", () => {
  const household = {
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    GOOGLE_CLIENT_ID: "fixture",
    HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
  };
  expect(
    loadConfig({ ...household, INTEGRATION_ADMINS: "One@example.invalid" }).computerTerminalAdmins,
  ).toEqual(["one@example.invalid"]);
  expect(
    loadConfig({
      ...household,
      INTEGRATION_ADMINS: "one@example.invalid",
      COMPUTER_TERMINAL_ADMINS: "",
    }).computerTerminalAdmins,
  ).toEqual([]);
  expect(() =>
    loadConfig({ ...household, COMPUTER_TERMINAL_ADMINS: "stranger@example.invalid" }),
  ).toThrow("Terminal administrators must belong");
});

it("authenticates computer APIs, derives actors from the session and keeps native credentials private", async () => {
  const s = await setup();
  expect((await s.app.inject("/api/computer")).statusCode).toBe(401);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/computer/desktop",
        headers: { cookie: s.one.cookie, origin },
        payload: {},
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/computer/desktop",
        headers: s.one,
        payload: { actorId: "two" },
      })
    ).statusCode,
  ).toBe(400);
  const response = await attachment(s);
  expect(response.statusCode).toBe(200);
  expect(response.body).not.toContain("native-ticket");
  expect(s.computerRequest).toHaveBeenCalledWith({
    action: "observe",
    actorId: "one",
    actorName: "one",
  });
  expect(
    (await s.app.inject({ url: "/api/computer", headers: s.one })).json().terminal.available,
  ).toBe(false);
});

it("binds one-use desktop tickets to the issuing session and exact Origin", async () => {
  const s = await setup(),
    { path } = (await attachment(s)).json();
  await expect(
    s.app.injectWS(path, { headers: { ...s.one, origin: "https://other.invalid" } }),
  ).rejects.toThrow("403");
  await expect(s.app.injectWS(path, { headers: s.two })).rejects.toThrow("401");
  const ws = await s.app.injectWS(path, { headers: s.one });
  const output = once(ws, "message");
  ws.send(Buffer.from("RFB handshake"));
  expect((await output)[0].toString()).toBe("RFB handshake");
  await expect(s.app.injectWS(path, { headers: s.one })).rejects.toThrow("401");
  ws.close();
  await once(ws, "close");
});

it("keeps its own 256 KiB frame limit although the socket plugin admits a linked Mac's larger frames", async () => {
  const s = await setup();
  await s.app.close();
  // The app registers the plugin with the Mac link's 8 MiB limit; this socket must still refuse more than its own.
  const app = Fastify(),
    store = new Store(":memory:");
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    GOOGLE_CLIENT_ID: "fixture",
    HOUSEHOLD_EMAILS: "one@example.invalid",
  });
  await app.register(cookie);
  await app.register(websocket, { options: { maxPayload: 8 * 1024 * 1024 } });
  await installAuth(app, store, config);
  await installComputerRoutes(app, config, store, s.runtime);
  cleanups.push(async () => {
    await app.close();
    store.close();
  });
  const one = {
    ...signIn(store, origin, "one", { csrf: "fixture-csrf", confirmed: true }),
    "user-agent": "fixture-browser",
  };
  const { path } = (
    await app.inject({ method: "POST", url: "/api/computer/desktop", headers: one, payload: {} })
  ).json();
  const ws = await app.injectWS(path, { headers: one });
  const closed = once(ws, "close");
  ws.send(Buffer.alloc(socketFrameLimit + 1));
  expect((await closed)[0]).toBe(1009);
});

it("revokes an attached stream when its session expires", async () => {
  const s = await setup(),
    { path, viewerId } = (await attachment(s)).json();
  const control = (headers: typeof s.one, action: string) =>
    s.app.inject({
      method: "POST",
      url: "/api/computer/control",
      headers,
      payload: { action, viewerId },
    });
  expect((await control(s.two, "take")).statusCode).toBe(403);
  expect((await control(s.one, "release")).statusCode).toBe(200);
  const ws = await s.app.injectWS(path, { headers: s.one }),
    closed = once(ws, "close");
  s.store.accounts.deleteSession(hash(s.one.cookie.slice("session=".length)));
  ws.send(Buffer.from("revoked input"));
  expect((await closed)[0]).toBe(4401);
});

it("closes a signed-out device's socket at once, without waiting for it to send or a timer", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  cleanups.push(async () => vi.useRealTimers());
  const s = await setup(),
    { path } = (await attachment(s)).json();
  const ws = await s.app.injectWS(path, { headers: s.one }),
    closed = once(ws, "close");
  s.store.accounts.deleteSession(sessionHash(s.one));
  expect((await closed)[0]).toBe(4401);
});

it("keeps a second same-member watch tab from surrendering another attached tab's control", async () => {
  const s = await setup();
  const base = (await s.app.listen({ port: 0, host: "127.0.0.1" })).replace("http:", "ws:");
  const nativeA = once(s.upstream, "connection");
  const first = new WebSocket(base + (await attachment(s)).json().path, { headers: s.one });
  await once(first, "open");
  const [a] = await nativeA;
  let output = once(first, "message");
  first.send(Buffer.from("A ready"));
  await output;
  const nativeB = once(s.upstream, "connection");
  const second = new WebSocket(base + (await attachment(s)).json().path, { headers: s.one });
  await once(second, "open");
  const [b] = await nativeB;
  output = once(second, "message");
  second.send(Buffer.from("B ready"));
  await output;
  const bClosed = once(b, "close");
  second.close(1000);
  expect((await bClosed)[0]).toBe(1011);
  const aClosed = once(a, "close");
  first.close(1000);
  expect((await aClosed)[0]).toBe(1000);
});

it("lets every household member use the desktop but only terminal administrators open the shell", async () => {
  const s = await setup({ admins: "one@example.invalid", terminals: terminalDouble() });
  const terminal = async (headers: Record<string, string>) =>
    (await s.app.inject({ url: "/api/computer", headers })).json().terminal;
  const open = (headers: Record<string, string>) =>
    s.app.inject({ method: "POST", url: "/api/computer/terminal", headers, payload: {} });
  expect((await attachment(s, s.two)).statusCode).toBe(200);
  expect(await terminal(s.two)).toEqual({
    available: false,
    target: "",
    reason: "The system terminal is limited to household administrators.",
  });
  expect((await open(s.two)).statusCode).toBe(403);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/computer/terminal/end",
        headers: s.two,
        payload: { sessionId: shellId("two") },
      })
    ).statusCode,
  ).toBe(403);
  // The iOS app follows the same rule with its bearer token.
  const native = nativeLogin(s.store, "two", { confirmed: true }).headers;
  expect(await terminal(native)).toEqual({
    available: false,
    target: "",
    reason: "The system terminal is limited to household administrators.",
  });
  expect((await open(native)).json()).toEqual({
    error: "The system terminal is limited to household administrators.",
  });
  expect(await terminal(s.one)).toEqual({ available: true, target: "ranch@vps · /workspace" });
  const ticket = await open(s.one);
  expect(ticket.statusCode).toBe(200);
  expect(ticket.json()).toEqual(
    expect.objectContaining({ sessionId: shellId("one"), target: "ranch@vps · /workspace" }),
  );
});

it("turns the shell off for everyone when the administrator list is empty", async () => {
  const s = await setup({ admins: "", terminals: terminalDouble() });
  expect((await s.app.inject({ url: "/api/computer", headers: s.one })).json().terminal).toEqual({
    available: false,
    target: "",
    reason: "The system terminal is turned off for this household.",
  });
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/computer/terminal",
        headers: s.one,
        payload: {},
      })
    ).statusCode,
  ).toBe(403);
});

it("requires a sign-in confirmed within two hours before issuing a terminal ticket", async () => {
  const s = await setup({ admins: "one@example.invalid", terminals: terminalDouble() });
  s.store.db.prepare("DELETE FROM session_confirmations").run();
  const open = () =>
    s.app.inject({ method: "POST", url: "/api/computer/terminal", headers: s.one, payload: {} });
  expect(
    (await s.app.inject({ url: "/api/computer", headers: s.one })).json().terminal
      .confirmationRequired,
  ).toBe(true);
  expect((await open()).json()).toEqual({
    error: "Confirm it's you to open the terminal.",
    code: "reauthentication_required",
  });
  s.store.accounts.confirmSession(sessionHash(s.one), Date.now() - 2 * 3600000 - 1000);
  expect((await open()).statusCode).toBe(401);
  s.store.accounts.confirmSession(sessionHash(s.one), Date.now() - 2 * 3600000 + 60000);
  expect((await open()).statusCode).toBe(200);
  expect(
    (await s.app.inject({ url: "/api/computer", headers: s.one })).json().terminal
      .confirmationRequired,
  ).toBeUndefined();
});

it("audits terminal use without the ticket and alerts every administrator once per confirmed sign-in", async () => {
  const s = await setup({
    admins: "one@example.invalid,two@example.invalid",
    terminals: terminalDouble(),
  });
  const base = (await s.app.listen({ port: 0, host: "127.0.0.1" })).replace("http:", "ws:");
  const attach = async () => {
    const { path } = (
      await s.app.inject({
        method: "POST",
        url: "/api/computer/terminal",
        headers: s.one,
        payload: {},
      })
    ).json();
    const ws = new WebSocket(base + path, { headers: s.one });
    await once(ws, "open");
    const closed = once(ws, "close");
    ws.close(1000);
    await closed;
    return path as string;
  };
  const alerts = () =>
    s.store.db.prepare("SELECT event_id,user_id,payload FROM outbox ORDER BY user_id").all() as {
      event_id: string;
      user_id: string;
      payload: string;
    }[];
  const path = await attach();
  await attach();
  expect(alerts().map((row) => row.user_id)).toEqual(["one", "two"]);
  const confirmedAt = s.store.accounts.sessionConfirmedAt(sessionHash(s.one));
  expect(alerts()[0]!.event_id).toBe(
    `terminal-open:${sessionHash(s.one).slice(0, 16)}:${confirmedAt}`,
  );
  expect(JSON.parse(alerts()[1]!.payload)).toEqual(
    expect.objectContaining({
      title: "System terminal opened",
      kind: "security",
      url: "/?computer=1",
    }),
  );
  s.store.accounts.confirmSession(sessionHash(s.one), confirmedAt! + 1000);
  await attach();
  expect(alerts()).toHaveLength(4);
  await vi.waitFor(() =>
    expect(s.logs.filter((line) => line.audit === "terminal").map((line) => line.action)).toContain(
      "detach",
    ),
  );
  const audit = s.logs.filter((line) => line.audit === "terminal");
  expect(new Set(audit.map((line) => line.action))).toEqual(
    new Set(["ticket", "attach", "detach"]),
  );
  expect(audit[0]).toEqual(
    expect.objectContaining({
      userId: "one",
      email: "one@example.invalid",
      userAgent: "fixture-browser",
    }),
  );
  const ticket = new URL(path, origin).searchParams.get("ticket")!;
  expect(JSON.stringify(audit)).not.toContain(ticket);
});

it("prunes non-administrator shells at startup only once an administrator is known", async () => {
  const config = loadConfig({ COMPUTER_TERMINAL_ADMINS: "one@example.invalid" });
  const start = async (users: string[]) => {
    const app = Fastify(),
      store = new Store(":memory:"),
      terminals = terminalDouble([shellId("one"), shellId("two"), shellId("removed")]);
    for (const id of users) store.accounts.user({ id, name: id, email: `${id}@example.invalid` });
    await app.register(cookie);
    await app.register(websocket);
    await installAuth(app, store, config);
    await installComputerRoutes(app, config, store, {} as Runtime, terminals);
    await app.close();
    store.close();
    return terminals.ended;
  };
  expect(await start(["two"])).toEqual([]);
  expect(await start(["one", "two"])).toEqual([shellId("two"), shellId("removed")]);
});

it("lets the iOS app attach with its bearer token and its desktop page connect with the ticket alone", async () => {
  const s = await setup();
  const token = randomBytes(32).toString("base64url");
  s.store.accounts.nativeSession(hash(token), "one", Date.now() + 600_000);
  const bearer = { authorization: `Bearer ${token}` };
  const issued = await s.app.inject({
    method: "POST",
    url: "/api/computer/desktop",
    headers: bearer,
    payload: {},
  });
  expect(issued.statusCode).toBe(200);
  const { path, viewerId } = issued.json();
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/computer/control",
        headers: bearer,
        payload: { action: "take", viewerId },
      })
    ).statusCode,
  ).toBe(200);
  expect(s.computerRequest).toHaveBeenCalledWith({
    action: "take",
    viewerId,
    actorId: "one",
    actorName: "one",
  });
  // The page's socket carries no bearer and no cookie, only the app's Origin.
  await expect(
    s.app.injectWS(path, { headers: { origin: "https://other.invalid" } }),
  ).rejects.toThrow("403");
  await expect(s.app.injectWS(path, { headers: {} })).rejects.toThrow("403");
  const ws = await s.app.injectWS(path, { headers: { origin } });
  const output = once(ws, "message");
  ws.send(Buffer.from("RFB handshake"));
  expect((await output)[0].toString()).toBe("RFB handshake");
  await expect(s.app.injectWS(path, { headers: { origin } })).rejects.toThrow("401");
  // Signing the app out ends the page's stream like any other.
  const closed = once(ws, "close");
  s.store.accounts.deleteNativeSession(hash(token));
  ws.send(Buffer.from("revoked input"));
  expect((await closed)[0]).toBe(4401);
  // A browser's ticket still needs its session cookie.
  const web = (await attachment(s)).json().path;
  await expect(s.app.injectWS(web, { headers: { origin } })).rejects.toThrow("401");
  ws.close();
});

it("opens the shell for an administrator in the iOS app only after confirming there within two hours", async () => {
  const s = await setup({ admins: "one@example.invalid", terminals: terminalDouble() });
  const native = nativeLogin(s.store, "one");
  const terminal = async () =>
    (await s.app.inject({ url: "/api/computer", headers: native.headers })).json().terminal;
  const open = () =>
    s.app.inject({
      method: "POST",
      url: "/api/computer/terminal",
      headers: native.headers,
      payload: {},
    });
  // Never confirmed, then confirmed too long ago: the app is asked to confirm, not refused.
  expect(await terminal()).toEqual({
    available: true,
    target: "ranch@vps · /workspace",
    confirmationRequired: true,
  });
  expect((await open()).json()).toEqual({
    error: "Confirm it's you to open the terminal.",
    code: "reauthentication_required",
  });
  s.store.accounts.confirmNativeSession(native.hash, Date.now() - 2 * 3600000 - 1000);
  expect((await open()).json().code).toBe("reauthentication_required");
  // A browser confirmation for the same person does not stand in for the app's own.
  s.store.accounts.confirmSession(sessionHash(s.one), Date.now());
  expect((await open()).statusCode).toBe(401);
  s.store.accounts.confirmNativeSession(native.hash, Date.now() - 2 * 3600000 + 60000);
  expect(await terminal()).toEqual({ available: true, target: "ranch@vps · /workspace" });
  const ticket = await open();
  expect(ticket.statusCode).toBe(200);
  expect(ticket.json()).toEqual(
    expect.objectContaining({ sessionId: shellId("one"), target: "ranch@vps · /workspace" }),
  );
  // Ending works with the bearer too, and only for the member's own shell.
  const end = (sessionId: string) =>
    s.app.inject({
      method: "POST",
      url: "/api/computer/terminal/end",
      headers: native.headers,
      payload: { sessionId },
    });
  expect((await end(shellId("two"))).json()).toEqual({
    error: "This terminal belongs to another household member.",
  });
  expect((await end(shellId("one"))).json()).toEqual({ ok: true });
});

it("lets the iOS terminal page attach with its ticket alone, once, from this Origin, for that session and type", async () => {
  const s = await setup({
    admins: "one@example.invalid,two@example.invalid",
    terminals: terminalDouble(),
  });
  const native = nativeLogin(s.store, "one", { confirmed: true }),
    other = nativeLogin(s.store, "two", { confirmed: true });
  const ticket = async (headers: Record<string, string> = native.headers) =>
    (
      await s.app.inject({ method: "POST", url: "/api/computer/terminal", headers, payload: {} })
    ).json().path as string;
  const path = await ticket();
  // The page's socket carries no bearer and no cookie, only the app's Origin.
  await expect(
    s.app.injectWS(path, { headers: { origin: "https://other.invalid" } }),
  ).rejects.toThrow("403");
  await expect(s.app.injectWS(path, { headers: {} })).rejects.toThrow("403");
  // The app itself presenting another session's bearer cannot use this ticket.
  await expect(s.app.injectWS(path, { headers: other.headers })).rejects.toThrow("401");
  // A terminal ticket never opens the desktop, and a desktop ticket never opens the shell.
  await expect(
    s.app.injectWS(path.replace("/terminal/", "/desktop/"), { headers: { origin } }),
  ).rejects.toThrow("401");
  const desktop = (
    await s.app.inject({
      method: "POST",
      url: "/api/computer/desktop",
      headers: native.headers,
      payload: {},
    })
  ).json().path as string;
  await expect(
    s.app.injectWS(desktop.replace("/desktop/", "/terminal/"), { headers: { origin } }),
  ).rejects.toThrow("401");
  // A browser's terminal ticket still needs its session cookie.
  const web = (
    await s.app.inject({
      method: "POST",
      url: "/api/computer/terminal",
      headers: s.one,
      payload: {},
    })
  ).json().path as string;
  await expect(s.app.injectWS(web, { headers: { origin } })).rejects.toThrow("401");
  const ws = await s.app.injectWS(path, { headers: { origin } });
  await expect(s.app.injectWS(path, { headers: { origin } })).rejects.toThrow("401");
  // An expired ticket is refused like a used one.
  const late = await ticket();
  vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ["Date"] });
  try {
    await expect(s.app.injectWS(late, { headers: { origin } })).rejects.toThrow("401");
  } finally {
    vi.useRealTimers();
  }
  // Signing the app out ends the page's shell connection like any other.
  const closed = once(ws, "close");
  s.store.accounts.deleteNativeSession(native.hash);
  ws.send(JSON.stringify({ type: "resize", columns: 80, rows: 24 }));
  expect((await closed)[0]).toBe(4401);
});

it("audits and alerts administrators when the iOS page attaches, once per confirmation", async () => {
  const s = await setup({
    admins: "one@example.invalid,two@example.invalid",
    terminals: terminalDouble(),
  });
  const native = nativeLogin(s.store, "one", { confirmed: true });
  const base = (await s.app.listen({ port: 0, host: "127.0.0.1" })).replace("http:", "ws:");
  const attach = async () => {
    const { path } = (
      await s.app.inject({
        method: "POST",
        url: "/api/computer/terminal",
        headers: native.headers,
        payload: {},
      })
    ).json();
    const ws = new WebSocket(base + path, { headers: { origin, "user-agent": "fixture-page" } });
    await once(ws, "open");
    const closed = once(ws, "close");
    ws.close(1000);
    await closed;
  };
  const alerts = () =>
    s.store.db.prepare("SELECT event_id,user_id,payload FROM outbox ORDER BY user_id").all() as {
      event_id: string;
      user_id: string;
      payload: string;
    }[];
  await attach();
  await attach();
  const confirmedAt = s.store.accounts.nativeSessionConfirmedAt(native.hash)!;
  expect(alerts().map((row) => [row.event_id, row.user_id])).toEqual([
    [`terminal-open:${native.hash.slice(0, 16)}:${confirmedAt}`, "one"],
    [`terminal-open:${native.hash.slice(0, 16)}:${confirmedAt}`, "two"],
  ]);
  expect(JSON.parse(alerts()[1]!.payload)).toEqual(
    expect.objectContaining({
      title: "System terminal opened",
      body: "one opened the system terminal.",
    }),
  );
  s.store.accounts.confirmNativeSession(native.hash, confirmedAt + 1000);
  await attach();
  expect(alerts()).toHaveLength(4);
  await vi.waitFor(() =>
    expect(
      s.logs.filter((line) => line.audit === "terminal" && line.action === "detach"),
    ).toHaveLength(3),
  );
  const page = s.logs.filter((line) => line.audit === "terminal" && line.action !== "ticket");
  expect(page[0]).toEqual(
    expect.objectContaining({
      action: "attach",
      userId: "one",
      email: "one@example.invalid",
      userAgent: "fixture-page",
      session: native.hash.slice(0, 16),
    }),
  );
});

it("declines a handoff only for an assistant the member can see, with a validated binding", async () => {
  const s = await setup();
  s.computerRequest.mockImplementation(
    async (input) => (input.action === "handoff" ? { status: "ok" } : {}) as never,
  );
  const decline = (
    headers: Record<string, string>,
    payload: unknown,
    bot = "patch",
    request = "srq-0123456789ab",
  ) =>
    s.app.inject({
      method: "POST",
      url: `/api/bots/${bot}/computer-handoffs/${request}`,
      headers,
      payload: payload as object,
    });
  const body = { decision: "decline", epoch: "epoch-one", sessionId: "live-one" };
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/patch/computer-handoffs/srq-1",
        payload: body,
      })
    ).statusCode,
  ).toBe(401);
  for (const bad of [
    { ...body, decision: "take" },
    { ...body, extra: true },
    { ...body, epoch: "../x" },
    { decision: "decline" },
  ])
    expect((await decline(s.one, bad)).statusCode).toBe(400);
  expect((await decline(s.one, body, "patch", "bad id")).statusCode).toBe(400);
  expect(s.computerRequest).not.toHaveBeenCalled();
  s.store.presentations.savePresentation("private", { shared: false, ownerId: "two" });
  expect((await decline(s.one, body, "private")).statusCode).toBe(404);
  const ok = await decline(s.one, body);
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toEqual({ status: "ok" });
  // The member comes from the session, never the body.
  expect(s.computerRequest).toHaveBeenCalledWith({
    action: "handoff",
    decision: "decline",
    profile: "patch",
    requestId: "srq-0123456789ab",
    epoch: "epoch-one",
    sessionId: "live-one",
    actorId: "one",
    actorName: "one",
  });
  s.computerRequest.mockImplementation(async () => ({ status: "maybe" }) as never);
  expect((await decline(s.one, body)).statusCode).toBe(502);
});

it("names the acting assistant on the desktop only to members who can see it, checked by ID", async () => {
  const s = await setup();
  // The assistant's display name is not its ID: the name `Ranch Hand` belongs to the ID `ranch-hand`.
  s.store.presentations.savePresentation("ranch-hand", { shared: false, ownerId: "two" });
  const control = async (headers: typeof s.one, native: ComputerStatus["control"]) => {
    s.computerRequest.mockImplementation(async () => ({
      available: true,
      running: true,
      browserReady: true,
      label: "Household computer",
      control: native,
      terminal: { available: false, target: "" },
    }));
    const res = await s.app.inject({ method: "GET", url: "/api/computer", headers });
    expect(res.statusCode).toBe(200);
    return res.json().control;
  };
  const acting: ComputerStatus["control"] = {
    kind: "bot",
    botId: "ranch-hand",
    name: "Ranch Hand",
  };
  expect(await control(s.two, acting)).toEqual(acting);
  // Another member learns that an assistant is working, but neither its ID nor its name.
  expect(await control(s.one, acting)).toEqual({ kind: "bot" });
  // A native desktop that does not report the ID fails closed, even for a name that is public.
  expect(await control(s.two, { kind: "bot", name: "Ranch Hand" })).toEqual({ kind: "bot" });
  s.store.presentations.savePresentation("porch", { shared: true });
  expect(await control(s.one, { kind: "bot", botId: "porch", name: "Porch" })).toEqual({
    kind: "bot",
    botId: "porch",
    name: "Porch",
  });
  expect(await control(s.one, { kind: "human", mine: false })).toEqual({
    kind: "human",
    mine: false,
  });
});

// A host double that answers input `a|b|c` with an output line per part, all in one write, and
// `later:<text>` with that output 50 ms later, so output can arrive while no page holds the shell.
const ECHO_HOST = `
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => {
  pending += data;
  let end;
  while ((end = pending.indexOf("\\n")) !== -1) {
    const message = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    if (message.type !== "input") continue;
    if (message.data.startsWith("later:"))
      setTimeout(() => process.stdout.write(JSON.stringify({ type: "output", data: message.data.slice(6) }) + "\\n"), 50);
    else process.stdout.write(message.data.split("|").map((data) => JSON.stringify({ type: "output", data }) + "\\n").join(""));
  }
});
process.stdin.on("end", () => process.exit(0));
`;
function echoTerminals() {
  const double = terminalDouble();
  const children: ReturnType<typeof spawn>[] = [];
  return Object.assign(double, {
    children,
    attach: () => {
      const child = spawn(process.execPath, ["-e", ECHO_HOST]);
      children.push(child);
      return child;
    },
  });
}
/** A terminal socket and the messages it received, parsed, as they arrive. */
async function terminalSocket(url: string, headers: Record<string, string>) {
  const ws = new WebSocket(url, { headers });
  const messages: Record<string, unknown>[] = [];
  ws.on("message", (data) => messages.push(JSON.parse(rawDataText(data))));
  await once(ws, "open");
  return { ws, messages };
}

it("lets a dropped terminal page come back to its shell for only the output it missed", async () => {
  const terminals = echoTerminals();
  const s = await setup({ admins: "one@example.invalid,two@example.invalid", terminals });
  const base = (await s.app.listen({ port: 0, host: "127.0.0.1" })).replace("http:", "ws:");
  const open = async (query: string, headers = s.one) => {
    const { path } = (
      await s.app.inject({ method: "POST", url: "/api/computer/terminal", headers, payload: {} })
    ).json();
    return terminalSocket(base + path + query, headers);
  };
  const first = await open("&stream=new");
  await vi.waitFor(() => expect(first.messages[0]).toMatchObject({ type: "attached" }));
  const { stream } = first.messages[0] as { stream: string };
  expect(first.messages[0]).toEqual({ type: "attached", stream, offset: 0, resumed: false });
  expect(stream).toMatch(/^[a-f0-9]{32}$/);
  first.ws.send(JSON.stringify({ type: "input", data: "hay|bales|" }));
  // The host's lines from one read reach the page as one message.
  await vi.waitFor(() => expect(first.messages).toHaveLength(2));
  expect(first.messages[1]).toEqual({ type: "output", data: "haybales" });
  first.ws.send(JSON.stringify({ type: "input", data: "later:fence" }));
  const dropped = once(first.ws, "close");
  first.ws.close();
  await dropped;
  // The shell's output lands while no page holds it.
  await new Promise((resolve) => setTimeout(resolve, 150));

  const back = await open(`&stream=${stream}&offset=8`);
  await vi.waitFor(() => expect(back.messages).toHaveLength(2));
  expect(back.messages).toEqual([
    { type: "attached", stream, offset: 8, resumed: true },
    { type: "output", data: "fence" },
  ]);
  expect(terminals.children).toHaveLength(1);
  back.ws.send(JSON.stringify({ type: "input", data: "post" }));
  await vi.waitFor(() => expect(back.messages.at(-1)).toEqual({ type: "output", data: "post" }));

  // Another member, and another sign-in, cannot take that shell's output; they get their own attachment.
  const stranger = await open(`&stream=${stream}&offset=0`, s.two);
  await vi.waitFor(() => expect(stranger.messages[0]).toMatchObject({ type: "attached" }));
  expect(stranger.messages[0]).toMatchObject({ resumed: false, offset: 0 });
  expect((stranger.messages[0] as { stream: string }).stream).not.toBe(stream);
  expect(terminals.children).toHaveLength(2);
  stranger.ws.close();

  // A second page from the same sign-in takes the shell over; the first is told it moved.
  const replaced = once(back.ws, "close");
  const again = await open(`&stream=${stream}&offset=13`);
  expect((await replaced)[0]).toBe(4000);
  await vi.waitFor(() => expect(again.messages[0]).toMatchObject({ resumed: true }));
  expect(terminals.children).toHaveLength(2);

  // A place the attachment does not hold starts a fresh attachment, whose redraw the page shows instead.
  const firstChild = terminals.children[0]!;
  const exited = once(firstChild, "exit");
  again.ws.close();
  await once(again.ws, "close");
  const behind = await open(`&stream=${stream}&offset=999`);
  await vi.waitFor(() => expect(behind.messages[0]).toMatchObject({ type: "attached" }));
  expect(behind.messages[0]).toMatchObject({ resumed: false, offset: 0 });
  await exited;
  expect(terminals.children).toHaveLength(3);
  behind.ws.close();
});

it("detaches at once a terminal page that cannot resume, or that broke the input rules", async () => {
  const terminals = echoTerminals();
  const s = await setup({ admins: "one@example.invalid", terminals });
  const base = (await s.app.listen({ port: 0, host: "127.0.0.1" })).replace("http:", "ws:");
  const open = async (query: string) => {
    const { path } = (
      await s.app.inject({
        method: "POST",
        url: "/api/computer/terminal",
        headers: s.one,
        payload: {},
      })
    ).json();
    return terminalSocket(base + path + query, s.one);
  };
  // An older page sends no stream: it hears nothing new, and its shell client detaches as it leaves.
  const legacy = await open("");
  legacy.ws.send(JSON.stringify({ type: "input", data: "hi" }));
  await vi.waitFor(() => expect(legacy.messages).toEqual([{ type: "output", data: "hi" }]));
  const legacyExit = once(terminals.children[0]!, "exit");
  legacy.ws.close();
  await legacyExit;

  const rude = await open("&stream=new");
  const rudeExit = once(terminals.children[1]!, "exit");
  const closed = once(rude.ws, "close");
  rude.ws.send(JSON.stringify({ type: "launch" }));
  expect((await closed)[0]).toBe(1008);
  await rudeExit;

  // A malformed resume request is refused before any shell attaches.
  const { path } = (
    await s.app.inject({
      method: "POST",
      url: "/api/computer/terminal",
      headers: s.one,
      payload: {},
    })
  ).json();
  for (const query of ["&stream=NOPE", "&stream=new&offset=-1", "&stream=new&offset=01"]) {
    const ws = new WebSocket(base + path + query, { headers: s.one });
    const [, response] = (await once(ws, "unexpected-response")) as [
      unknown,
      { statusCode: number },
    ];
    expect(response.statusCode).toBe(400);
  }
  expect(terminals.children).toHaveLength(2);
});

it("refuses new terminal attachments with 1013 once a member reaches the active cap", async () => {
  const terminals = echoTerminals();
  const s = await setup({ admins: "one@example.invalid", terminals });
  const base = (await s.app.listen({ port: 0, host: "127.0.0.1" })).replace("http:", "ws:");
  const open = async () => {
    const { path } = (
      await s.app.inject({
        method: "POST",
        url: "/api/computer/terminal",
        headers: s.one,
        payload: {},
      })
    ).json();
    return terminalSocket(base + path + "&stream=new", s.one);
  };
  const sockets = [];
  for (let index = 0; index < 8; index++) sockets.push(await open());
  expect(terminals.children).toHaveLength(8);
  const { path } = (
    await s.app.inject({
      method: "POST",
      url: "/api/computer/terminal",
      headers: s.one,
      payload: {},
    })
  ).json();
  const extra = new WebSocket(base + path + "&stream=new", { headers: s.one });
  const [code] = await once(extra, "close");
  expect(code).toBe(1013);
  expect(terminals.children).toHaveLength(8);
  for (const item of sockets) item.ws.close();
});

it("evicts the oldest non-connected computer viewer past the per-user cap", async () => {
  const app = Fastify();
  const store = new Store(":memory:");
  app.setErrorHandler(errorHandler({ production: true }));
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    GOOGLE_CLIENT_ID: "fixture",
    HOUSEHOLD_EMAILS: "one@example.invalid",
  });
  let seq = 0;
  const viewerId = (n: number) => `fixture-viewer-${String(n).padStart(4, "0")}`;
  const computerRequest = vi.fn<NonNullable<Runtime["computerRequest"]>>(async (input) =>
    input.action === "observe"
      ? {
          ticket: `ticket-${++seq}`,
          path: "/api/display/ws",
          viewerId: viewerId(seq),
        }
      : {
          available: true,
          running: true,
          browserReady: true,
          label: "Household computer",
          control: { kind: "idle" },
          terminal: { available: false, target: "" },
        },
  );
  const runtime = fakeRuntime({
    computerRequest,
    connectComputerDisplay: () => {
      throw new Error("unused in REST test");
    },
  });
  await app.register(cookie);
  await app.register(websocket);
  await installAuth(app, store, config);
  await installComputerRoutes(app, config, store, runtime);
  cleanups.push(async () => {
    await app.close();
    store.close();
  });

  const headers = signIn(store, origin, "one", { csrf: "csrf-1", confirmed: true });
  for (let i = 0; i < 65; i++) {
    const res = await app.inject({
      method: "POST",
      url: "/api/computer/desktop",
      headers,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
  }

  // viewer-1 was evicted when viewer-65 was recorded; viewer-65 is still retained.
  const evicted = await app.inject({
    method: "POST",
    url: "/api/computer/control",
    headers,
    payload: { action: "take", viewerId: viewerId(1) },
  });
  expect(evicted.statusCode).toBe(403);

  const retained = await app.inject({
    method: "POST",
    url: "/api/computer/control",
    headers,
    payload: { action: "take", viewerId: viewerId(65) },
  });
  expect(retained.statusCode).toBe(200);
});
