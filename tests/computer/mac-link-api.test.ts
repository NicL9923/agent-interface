import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import macVersion from "../../mac/version.json" with { type: "json" };
import { createApp } from "../../src/server/app.js";
import { hash } from "../../src/server/auth.js";
import { loadConfig } from "../../src/server/config.js";
import {
  GRACE_MS,
  isNewerVersion,
  MacBroker,
  MAX_FRAME,
  PROTOCOL,
  MAX_IN_FLIGHT,
  STALE_MS,
  type MacState,
} from "../../src/server/mac-link.js";
import { Store } from "../../src/server/store.js";
import { fakeRuntime } from "../helpers/server.js";
import { rawDataText } from "../../src/server/raw-data-text.js";

const origin = "http://127.0.0.1:3000";
const key = randomBytes(32).toString("base64url");
const opened: { app: { close(): Promise<unknown> } }[] = [];
afterEach(async () => {
  for (const { app } of opened.splice(0)) await app.close();
  vi.useRealTimers();
});

const ready: MacState = {
  paused: false,
  screenLocked: false,
  screenPermission: "granted",
  folders: [{ name: "dev", path: "/Users/one/dev" }],
  grants: [{ assistantId: "patch", abilities: ["files_read", "run"], unattended: false }],
};

async function setup(env: Record<string, string> = { MAC_LINK_KEY: key }) {
  const created = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_ORIGIN: origin, APP_DATABASE: ":memory:", ...env }),
    fakeRuntime({ close: async () => {} }),
    { background: false },
  );
  opened.push(created);
  const { app, store } = created;
  for (const id of ["local-one", "local-two"])
    store.accounts.user({ id, name: id, email: `${id.slice(6)}@localhost.invalid` });
  store.presentations.savePresentation("patch", { shared: false, ownerId: "local-one" });
  store.presentations.savePresentation("diary", { shared: false, ownerId: "local-two" });
  store.presentations.savePresentation("family", { shared: true });
  // Shared by its owner: everyone uses it, so it may not reach the owner's Mac.
  store.presentations.savePresentation("ranch", { shared: true, ownerId: "local-one" });
  store.presentations.savePresentation("legacy", { shared: false });
  /** Bearer headers for a native session, confirmed `confirmedAgo` ms ago, or never when null. */
  const native = (userId = "local-one", confirmedAgo: number | null = 0) => {
    const token = randomBytes(32).toString("base64url");
    store.accounts.nativeSession(hash(token), userId, Date.now() + 600_000);
    if (confirmedAgo !== null)
      store.accounts.confirmNativeSession(hash(token), Date.now() - confirmedAgo);
    return { authorization: `Bearer ${token}`, "user-agent": "fixture-mac" };
  };
  const enroll = async (name = "Studio", userId = "local-one") => {
    const response = await app.inject({
      method: "POST",
      url: "/api/mac/devices",
      headers: native(userId),
      payload: { name },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ deviceId: string; credential: string }>();
  };
  // A real listener and client: a refused link closes during its handshake, which injected sockets never report.
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  /** A linked Mac's socket; the test plays the Mac. */
  const connect = async (
    mac: { deviceId: string; credential: string },
    state: MacState | null = ready,
  ) => {
    const socket = new WebSocket(`${address.replace("http", "ws")}/api/mac/link`, {
      headers: { authorization: `Device ${mac.deviceId}.${mac.credential}` },
    });
    const closing = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
    const inbox: Record<string, unknown>[] = [];
    socket.on("message", (data) => inbox.push(JSON.parse(rawDataText(data))));
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const next = (type: string) =>
      vi.waitFor(() => {
        const index = inbox.findIndex((message) => message.type === type);
        if (index < 0) throw new Error(`no ${type} yet`);
        return inbox.splice(index, 1)[0]!;
      });
    if (state) {
      socket.send(JSON.stringify({ type: "hello", protocol: 1, appVersion: "1.0", state }));
      await next("welcome");
    }
    /** Waits until everything the server sent before now has arrived. */
    const settled = async () => {
      const pong = new Promise((resolve) => socket.once("pong", resolve));
      socket.ping();
      await pong;
    };
    return {
      socket,
      closing,
      next,
      settled,
      received: (type: string) => inbox.filter((message) => message.type === type),
      send: (message: object) => socket.send(JSON.stringify(message)),
    };
  };
  const closed = (socket: WebSocket) =>
    new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
  const invoke = async (body: object) => {
    const result = await created.macs.invoke({
      invocationId: "inv-" + randomBytes(6).toString("hex"),
      assistantId: "patch",
      scheduled: false,
      mayAct: true,
      action: "list",
      args: {},
      ...(body as Record<string, unknown>),
    });
    return {
      statusCode: 200,
      json: () =>
        result as {
          ok: boolean;
          value: {
            macs: { id: string; name: string; paused: boolean; [key: string]: unknown }[];
            [key: string]: unknown;
          };
          error: { code: string; message: string; [key: string]: unknown };
        },
    };
  };
  return { app, store, macs: created.macs, native, enroll, connect, closed, invoke };
}

describe("configuration", () => {
  it("accepts only a generated key of its own", () => {
    expect(loadConfig({}).macLinkKey).toBeUndefined();
    expect(loadConfig({ MAC_LINK_KEY: key }).macLinkKey).toBe(key);
    for (const env of [{ MAC_LINK_KEY: "short" }, { MAC_LINK_KEY: key.slice(0, 42) + "!" }])
      expect(() => loadConfig(env)).toThrow(
        "MAC_LINK_KEY must be a generated 32-byte base64url key",
      );
  });
});

describe("linking a Mac", () => {
  it("enrolls only from a recently confirmed native session, with a credential shown once", async () => {
    const s = await setup();
    const login = await s.app.inject({
      method: "POST",
      url: "/api/auth/local",
      headers: { origin },
      payload: { member: "one" },
    });
    const web = {
      origin,
      cookie: `session=${login.cookies[0]!.value}`,
      "x-csrf-token": login.json().csrfToken,
    };
    const attempt = (headers: Record<string, string>, payload: object = { name: "Studio" }) =>
      s.app.inject({ method: "POST", url: "/api/mac/devices", headers, payload });
    expect((await attempt(web)).json()).toMatchObject({ code: "native_required" });
    expect((await attempt(s.native("local-one", null))).json()).toMatchObject({
      code: "confirmation_required",
    });
    expect((await attempt(s.native("local-one", 2 * 3600_000 + 1000))).json()).toMatchObject({
      code: "confirmation_required",
    });
    for (const payload of [
      { name: "" },
      { name: "x".repeat(65) },
      { name: "Studio", deviceId: "mac_reuse" },
    ])
      expect((await attempt(s.native(), payload)).statusCode).toBe(400);
    const enrolled = await attempt(s.native(), {
      name: "Studio",
      model: "Mac16,7",
      osVersion: "27.0.1",
      appVersion: "1.0",
    });
    expect(enrolled.statusCode).toBe(201);
    const { deviceId, credential } = enrolled.json();
    expect(deviceId).toMatch(/^mac_[A-Za-z0-9_-]{22}$/);
    expect(credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const listing = await s.app.inject({ url: "/api/mac/devices", headers: web });
    expect(listing.json()).toMatchObject({
      available: true,
      devices: [
        { id: deviceId, name: "Studio", model: "Mac16,7", online: false, lastSeenAt: null },
      ],
    });
    expect(listing.body).not.toContain(credential);
    // Only a hash is stored.
    expect(JSON.stringify(s.store.db.prepare("SELECT * FROM mac_devices").all())).not.toContain(
      credential,
    );
  });

  it("refuses enrollment while links are off and lists them as unavailable", async () => {
    const s = await setup({});
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: "/api/mac/devices",
          headers: s.native(),
          payload: { name: "Studio" },
        })
      ).json(),
    ).toMatchObject({ code: "link_unavailable" });
    expect(
      (await s.app.inject({ url: "/api/mac/devices", headers: s.native() })).json(),
    ).toMatchObject({ available: false, devices: [] });
  });

  it("caps each person at five Macs", async () => {
    const s = await setup();
    for (let index = 0; index < 5; index++) await s.enroll(`Mac ${index}`);
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: "/api/mac/devices",
          headers: s.native(),
          payload: { name: "Sixth" },
        })
      ).json(),
    ).toMatchObject({ code: "mac_limit" });
    // Another member has their own five.
    await s.enroll("Theirs", "local-two");
  });

  it("revokes only the person's own Mac, disconnects it and never accepts its credential again", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const link = await s.connect(mac);
    const other = await s.app.inject({
      method: "DELETE",
      url: `/api/mac/devices/${mac.deviceId}`,
      headers: s.native("local-two"),
    });
    expect(other.json()).toMatchObject({ code: "mac_not_found" });
    const closing = s.closed(link.socket);
    expect(
      (
        await s.app.inject({
          method: "DELETE",
          url: `/api/mac/devices/${mac.deviceId}`,
          headers: s.native(),
        })
      ).json(),
    ).toEqual({ ok: true });
    await link.next("revoked");
    expect(await closing).toBe(4401);
    const again = await s.connect(mac, null);
    expect(await again.closing).toBe(4401);
    expect(
      (await s.app.inject({ url: "/api/mac/devices", headers: s.native() })).json().devices,
    ).toEqual([]);
  });
});

describe("a Mac unlinking itself", () => {
  it("revokes only with its own device credential, and leaves the owner's list at once", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const device = `Device ${mac.deviceId}.${mac.credential}`;
    const unlink = (headers: Record<string, string>) =>
      s.app.inject({ method: "DELETE", url: "/api/mac/link", headers });
    const refused: Record<string, string>[] = [
      {},
      { authorization: `Device ${mac.deviceId}.${"C".repeat(43)}` },
      { authorization: device, origin },
      { authorization: s.native().authorization },
    ];
    for (const headers of refused)
      expect({ headers, status: (await unlink(headers)).statusCode }).toEqual({
        headers,
        status: 401,
      });
    expect((await unlink({ authorization: device })).json()).toEqual({ ok: true });
    expect(
      (await s.app.inject({ url: "/api/mac/devices", headers: s.native() })).json().devices,
    ).toEqual([]);
    expect((await unlink({ authorization: device })).statusCode).toBe(401);
  });
});

describe("the link socket", () => {
  it("never upgrades without a device credential, from a browser, or with a session token", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const device = `Device ${mac.deviceId}.${mac.credential}`;
    for (const headers of [
      {},
      { authorization: s.native().authorization },
      { authorization: device, origin },
      { authorization: device, cookie: "session=x" },
    ])
      await expect(s.app.injectWS("/api/mac/link", { headers })).rejects.toThrow("401");
  });

  it("closes with the reason the app acts on", async () => {
    const s = await setup();
    const unknown = await s.connect(
      { deviceId: "mac_" + "A".repeat(22), credential: "B".repeat(43) },
      null,
    );
    expect(await unknown.closing).toBe(4401);
    const mac = await s.enroll();
    const wrong = await s.connect({ deviceId: mac.deviceId, credential: "C".repeat(43) }, null);
    expect(await wrong.closing).toBe(4401);
    // A Mac whose owner is not a household member.
    s.store.accounts.user({ id: "local-three", name: "Three", email: "three@localhost.invalid" });
    const outsider = s.store.macs.enroll("local-three", { name: "Outside" })!;
    const refused = await s.connect(
      { deviceId: outsider.device.id, credential: outsider.credential },
      null,
    );
    expect(await refused.closing).toBe(4403);
    const off = await setup({});
    const offMac = off.store.macs.enroll("local-one", { name: "Studio" })!;
    const disabled = await off.connect(
      { deviceId: offMac.device.id, credential: offMac.credential },
      null,
    );
    expect(await disabled.closing).toBe(4404);
  });

  it("requires a supported hello first and well-formed messages", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const cases: [object | string, number][] = [
      [{ type: "hello", protocol: 2, state: ready }, 4400],
      [{ type: "state", state: ready }, 1008],
      ["not json", 1007],
      [
        {
          type: "hello",
          protocol: 1,
          state: {
            ...ready,
            grants: [{ assistantId: "patch", abilities: ["everything"], unattended: true }],
          },
        },
        1007,
      ],
    ];
    for (const [message, code] of cases) {
      const link = await s.connect(mac, null);
      const closing = s.closed(link.socket);
      link.socket.send(typeof message === "string" ? message : JSON.stringify(message));
      expect({ message, code: await closing }).toEqual({ message, code });
    }
  });

  it("lets a newer socket replace an older one without the old close taking the Mac offline", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const first = await s.connect(mac);
    const replaced = s.closed(first.socket);
    const second = await s.connect(mac);
    expect(await replaced).toBe(4409);
    const call = s.invoke({ action: "read_file", args: { path: "~/dev/a.txt" } });
    const sent = await second.next("invoke");
    second.send({ type: "result", id: sent.id, ok: true, value: { content: "a" } });
    expect((await call).json()).toEqual({ ok: true, value: { content: "a" } });
  });
});

describe("assistant requests through MacBroker", () => {
  it("serves only the owner's personal assistants", async () => {
    const s = await setup();
    await s.enroll();
    for (const assistantId of ["family", "ranch", "legacy", "nobody-knows"])
      expect((await s.invoke({ assistantId })).json().error.code).toBe("assistant_not_personal");
    // Another member's personal assistant sees only that member's Macs, which here are none.
    expect(
      (await s.invoke({ assistantId: "diary", action: "read_file", args: { path: "a" } })).json()
        .error.code,
    ).toBe("no_mac");
    expect((await s.invoke({ assistantId: "diary" })).json()).toEqual({
      ok: true,
      value: { macs: [] },
    });
  });

  it("lists the owner's Macs with what this assistant may do on each", async () => {
    const s = await setup();
    const studio = await s.enroll("Studio");
    const laptop = await s.enroll("Laptop");
    await s.connect(studio, {
      ...ready,
      grants: [
        ...ready.grants,
        { assistantId: "other", abilities: ["screenshot"], unattended: true },
      ],
    });
    const listed = (await s.invoke({})).json();
    expect(listed.value.macs).toEqual([
      {
        id: studio.deviceId,
        name: "Studio",
        online: true,
        lastSeenAt: expect.any(String),
        paused: false,
        screenLocked: false,
        folders: ready.folders,
        allowed: ["files_read", "run"],
        unattended: false,
      },
      { id: laptop.deviceId, name: "Laptop", online: false, lastSeenAt: null },
    ]);
    // An assistant the Mac allows nothing learns it is there, not what is on it.
    s.store.presentations.savePresentation("notes", { shared: false, ownerId: "local-one" });
    expect((await s.invoke({ assistantId: "notes" })).json().value.macs[0]).toMatchObject({
      id: studio.deviceId,
      name: "Studio",
      folders: [],
      allowed: [],
    });
  });

  it("chooses a Mac only when the choice is unambiguous", async () => {
    const s = await setup();
    const studio = await s.enroll("Studio");
    const laptop = await s.enroll("Laptop");
    const read = { action: "read_file", args: { path: "a" } };
    expect((await s.invoke(read)).json().error).toMatchObject({
      code: "choose_mac",
      macs: [
        { id: studio.deviceId, name: "Studio", online: false },
        { id: laptop.deviceId, name: "Laptop", online: false },
      ],
    });
    expect((await s.invoke({ ...read, device: "Kitchen" })).json().error).toMatchObject({
      code: "choose_mac",
      macs: [
        { id: studio.deviceId, name: "Studio", online: false },
        { id: laptop.deviceId, name: "Laptop", online: false },
      ],
    });
    expect((await s.invoke({ ...read, device: "laptop" })).json().error).toMatchObject({
      code: "mac_offline",
      lastSeenAt: null,
    });
    const link = await s.connect(studio);
    const call = s.invoke({ ...read, device: "studio" });
    const sent = await link.next("invoke");
    link.send({
      type: "result",
      id: sent.id,
      ok: false,
      error: { code: "not_found", message: "No such file" },
    });
    expect((await call).json()).toEqual({
      ok: false,
      error: { code: "not_found", message: "No such file" },
    });
  });

  it("returns choose_mac with ids and online status for duplicate names and accepts exact id", async () => {
    const s = await setup();
    const offline = await s.enroll("Studio");
    const online = await s.enroll("studio");
    const link = await s.connect(online);
    const read = { action: "read_file", args: { path: "a" } };
    expect((await s.invoke({ ...read, device: "STUDIO" })).json().error).toMatchObject({
      code: "choose_mac",
      macs: [
        { id: offline.deviceId, name: "Studio", online: false },
        { id: online.deviceId, name: "studio", online: true },
      ],
    });
    const call = s.invoke({ ...read, device: online.deviceId });
    const sent = await link.next("invoke");
    link.send({ type: "result", id: sent.id, ok: true, value: { content: "ok" } });
    expect((await call).json()).toEqual({ ok: true, value: { content: "ok" } });
  });

  it("resolves assistantName from stored managed bots when omitted", async () => {
    const s = await setup();
    s.store.managedBots.upsertCredential({
      id: "cred-codex",
      label: "Codex key",
      vendor: "openai",
      kind: "api_key",
      allowedHarnesses: ["codex"],
      envVar: "OPENAI_API_KEY",
    });
    s.store.managedBots.upsertManagedBot({
      id: "patch",
      name: "Patch Assistant",
      description: "",
      instructions: "",
      harness: "codex",
      model: "gpt-test",
      provider: "openai",
      reasoning: "high",
      speed: "standard",
      ownerId: "local-one",
      ownerOsUser: "one",
      shared: false,
      credentialId: "cred-codex",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });
    const mac = await s.enroll("Studio");
    const link = await s.connect(mac);
    const call = s.invoke({ action: "read_file", args: { path: "a" } });
    const sent = await link.next("invoke");
    expect(sent.assistantName).toBe("Patch Assistant");
    link.send({ type: "result", id: sent.id, ok: true, value: { content: "ok" } });
    await call;
  });

  it("fails oversized frames with too_large without tearing down the link", async () => {
    const s = await setup();
    const mac = await s.enroll("Studio");
    const link = await s.connect(mac, {
      ...ready,
      grants: [
        { assistantId: "patch", abilities: ["files_read", "files_write"], unattended: false },
      ],
    });
    const tooBig = await s.invoke({
      action: "write_file",
      args: { path: "big.txt", content: "x".repeat(MAX_FRAME + 1) },
    });
    expect(tooBig.json()).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(link.socket.readyState).toBe(WebSocket.OPEN);
    // Slot was freed and the link still handles subsequent requests.
    const followUp = s.invoke({ action: "read_file", args: { path: "small.txt" } });
    const sent = await link.next("invoke");
    link.send({ type: "result", id: sent.id, ok: true, value: { content: "hi" } });
    expect((await followUp).json()).toEqual({ ok: true, value: { content: "hi" } });
  });

  it("sends cancel on AbortSignal, settles immediately, frees the slot, and still acks a late result", async () => {
    const s = await setup();
    const mac = await s.enroll("Studio");
    const link = await s.connect(mac);
    const controller = new AbortController();
    const call = s.invoke({
      invocationId: "inv-cancel-1",
      action: "read_file",
      args: { path: "slow.txt" },
      signal: controller.signal,
    });
    const sent = await link.next("invoke");
    expect(sent.id).toBe("inv-cancel-1");
    controller.abort();
    expect((await call).json()).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(await link.next("cancel")).toEqual({ type: "cancel", id: "inv-cancel-1" });
    // Late result from the Mac is still acknowledged so it stops resending.
    link.send({ type: "result", id: "inv-cancel-1", ok: true, value: { content: "late" } });
    expect(await link.next("ack")).toEqual({ type: "ack", id: "inv-cancel-1" });
  });

  it("delivers cancel after reconnect when aborted while the Mac socket is down", async () => {
    const s = await setup();
    const mac = await s.enroll("Studio");
    const first = await s.connect(mac);
    const controller = new AbortController();
    const call = s.invoke({
      invocationId: "inv-cancel-reconnect",
      action: "run",
      args: { command: "sleep 60", timeoutSeconds: 60 },
      signal: controller.signal,
    });
    const sent = await first.next("invoke");
    expect(sent.id).toBe("inv-cancel-reconnect");

    const gone = s.closed(first.socket);
    first.socket.close();
    await gone;

    controller.abort();
    expect((await call).json()).toMatchObject({ ok: false, error: { code: "cancelled" } });

    const second = await s.connect(mac);
    expect(await second.next("cancel")).toEqual({ type: "cancel", id: "inv-cancel-reconnect" });

    // Without a result or expiry, a new connection receives the cancel once more.
    const third = await s.connect(mac);
    expect(await third.next("cancel")).toEqual({ type: "cancel", id: "inv-cancel-reconnect" });

    // Once the Mac reports a result, future reconnects stop reissuing the cancel.
    third.send({
      type: "result",
      id: "inv-cancel-reconnect",
      ok: false,
      error: { code: "cancelled", message: "Cancelled" },
    });
    expect(await third.next("ack")).toEqual({ type: "ack", id: "inv-cancel-reconnect" });

    const fourth = await s.connect(mac);
    await fourth.settled();
    expect(fourth.received("cancel")).toEqual([]);
  });

  it("refuses early what the Mac's grants refuse, and says why", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const link = await s.connect(mac);
    const cases: [object, string][] = [
      [{ action: "write_file", args: { path: "a", content: "b" } }, "not_allowed"],
      [{ action: "screenshot" }, "not_allowed"],
      [{ action: "run", scheduled: true, args: { command: "ls" } }, "unattended_not_allowed"],
      [{ action: "run", args: { command: "ls", timeoutSeconds: 601 } }, "invalid_arguments"],
      [{ action: "run", args: { command: "ls", timeoutSeconds: 1.5 } }, "invalid_arguments"],
    ];
    for (const [body, code] of cases)
      expect({ body, code: (await s.invoke(body)).json().error.code }).toEqual({ body, code });
    link.send({ type: "state", state: { ...ready, paused: true } });
    await vi.waitFor(async () =>
      expect((await s.invoke({})).json().value.macs[0]!.paused).toBe(true),
    );
    expect((await s.invoke({ action: "read_file", args: { path: "a" } })).json().error.code).toBe(
      "paused",
    );
  });

  it("sends the Mac what the assistant asked, with its timeout, and returns the Mac's answer", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const link = await s.connect(mac, {
      ...ready,
      grants: [{ assistantId: "patch", abilities: ["run"], unattended: true }],
    });
    const call = s.invoke({
      invocationId: "inv-run-0001",
      assistantName: "Patch",
      scheduled: true,
      action: "run",
      args: { command: "uptime", timeoutSeconds: 30 },
    });
    expect(await link.next("invoke")).toEqual({
      type: "invoke",
      id: "inv-run-0001",
      assistantId: "patch",
      assistantName: "Patch",
      scheduled: true,
      action: "run",
      args: { command: "uptime", timeoutSeconds: 30 },
      timeoutMs: 30_000,
    });
    link.send({
      type: "result",
      id: "inv-run-0001",
      ok: true,
      value: { exitCode: 0, stdout: "up" },
    });
    expect((await call).json()).toEqual({ ok: true, value: { exitCode: 0, stdout: "up" } });
    expect(await link.next("ack")).toEqual({ type: "ack", id: "inv-run-0001" });
    // A result nobody waits for any more is still acknowledged, so the Mac stops resending it.
    link.send({ type: "result", id: "inv-long-gone", ok: true, value: {} });
    expect(await link.next("ack")).toEqual({ type: "ack", id: "inv-long-gone" });
  });

  it("shortens a long error and fails, without dropping the link, a result it cannot read", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const link = await s.connect(mac);
    const long = s.invoke({ action: "read_file", args: { path: "x".repeat(4096) } });
    const first = await link.next("invoke");
    link.send({
      type: "result",
      id: first.id,
      ok: false,
      error: { code: "outside_folders", message: "Outside: " + "x".repeat(4096) },
    });
    const error = (await long).json().error;
    expect(error.code).toBe("outside_folders");
    expect(error.message).toHaveLength(4000);
    expect(await link.next("ack")).toEqual({ type: "ack", id: first.id });
    const garbled = s.invoke({ action: "read_file", args: { path: "a" } });
    const second = await link.next("invoke");
    link.send({
      type: "result",
      id: second.id,
      ok: false,
      error: { code: "Not A Code", message: "x" },
    });
    expect((await garbled).json().error.code).toBe("failed");
    expect(await link.next("ack")).toEqual({ type: "ack", id: second.id });
    expect(link.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("keeps waiting across a reconnect for the result the Mac resends", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const first = await s.connect(mac);
    const call = s.invoke({ action: "run", args: { command: "make" } });
    const sent = await first.next("invoke");
    const gone = s.closed(first.socket);
    first.socket.close();
    await gone;
    const second = await s.connect(mac);
    second.send({ type: "result", id: sent.id, ok: true, value: { exitCode: 0 } });
    expect((await call).json()).toEqual({ ok: true, value: { exitCode: 0 } });
    expect(await second.next("ack")).toEqual({ type: "ack", id: sent.id });
  });
});

/** A socket double for broker timing tests: the I/O edge, with real broker logic. */
class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  closedWith?: number;
  terminated = false;
  pings = 0;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  ping() {
    this.pings++;
  }
  close(code: number) {
    this.closedWith = code;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code);
  }
  terminate() {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006);
  }
  hello(state: MacState = ready) {
    this.emit("message", Buffer.from(JSON.stringify({ type: "hello", protocol: 1, state })), false);
  }
}

describe("broker timing", () => {
  function broker() {
    vi.useFakeTimers();
    const store = new Store(":memory:");
    const config = loadConfig({ LOCAL_DEV_AUTH: "true", APP_ORIGIN: origin, MAC_LINK_KEY: key });
    store.accounts.user({ id: "local-one", name: "One", email: "one@localhost.invalid" });
    store.presentations.savePresentation("patch", { shared: false, ownerId: "local-one" });
    const log = { info: vi.fn() } as unknown as ConstructorParameters<typeof MacBroker>[2];
    const macs = new MacBroker(store, config, log);
    const device = store.macs.enroll("local-one", { name: "Studio" })!.device;
    const socket = new FakeSocket();
    macs.attach(device, socket as unknown as WebSocket);
    socket.hello();
    let next = 0;
    const call = (action = "read_file", args: Record<string, unknown> = { path: "a" }) =>
      macs.invoke({
        invocationId: `inv-timing-${next++}`,
        assistantId: "patch",
        scheduled: false,
        mayAct: true,
        action: action as "read_file",
        args,
      });
    return { store, macs, device, socket, call };
  }

  it("answers uncertain when the Mac never reports back before the deadline", async () => {
    const b = broker();
    const call = b.call("run", { command: "sleep 5", timeoutSeconds: 5 });
    await vi.advanceTimersByTimeAsync(5_000 + GRACE_MS - 1);
    let settled = false;
    void call.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await call).toMatchObject({ ok: false, error: { code: "uncertain" } });
    b.macs.close();
  });

  it("allows four actions at once per Mac and refuses a reused invocation ID", async () => {
    const b = broker();
    const calls = Array.from({ length: MAX_IN_FLIGHT }, () => b.call());
    expect(await b.call()).toMatchObject({ ok: false, error: { code: "mac_busy" } });
    const first = b.socket.sent.find((message) => message.type === "invoke")!;
    b.socket.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "result", id: first.id, ok: true, value: {} })),
      false,
    );
    expect(await calls[0]).toEqual({ ok: true, value: {} });
    const reused = await b.macs.invoke({
      invocationId: "inv-timing-1",
      assistantId: "patch",
      scheduled: false,
      mayAct: true,
      action: "read_file",
      args: {},
    });
    expect(reused).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    b.macs.close();
  });

  it("drops a silent link, and one whose owner left the household or unlinked it", async () => {
    const b = broker();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(b.socket.pings).toBe(1);
    await vi.advanceTimersByTimeAsync(STALE_MS);
    expect(b.socket.terminated).toBe(true);
    expect(b.macs.online(b.device.id)).toBe(false);
    const next = new FakeSocket();
    b.macs.attach(b.device, next as unknown as WebSocket);
    next.hello();
    b.store.macs.revoke(b.device.id, "local-one");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(next.closedWith).toBe(4403);
    b.macs.close();
  });

  it("settles what was running as uncertain when the Mac is unlinked", async () => {
    const b = broker();
    const call = b.call("run", { command: "make" });
    await vi.advanceTimersByTimeAsync(0);
    b.macs.revoked(b.device.id);
    expect(b.socket.sent.at(-1)).toEqual({ type: "revoked" });
    expect(b.socket.closedWith).toBe(4401);
    expect(await call).toMatchObject({ ok: false, error: { code: "uncertain" } });
    b.macs.close();
  });

  it("rejects late attaches after close with 1001", () => {
    const b = broker();
    b.macs.close();
    const late = new FakeSocket();
    b.macs.attach(b.device, late as unknown as WebSocket);
    expect(late.closedWith).toBe(1001);
  });

  it("drops queued cancels when they expire or when the Mac is revoked", async () => {
    const b = broker();
    const firstAbort = new AbortController();
    const first = b.macs.invoke({
      invocationId: "inv-expire",
      assistantId: "patch",
      scheduled: false,
      mayAct: true,
      action: "run",
      args: { command: "sleep 5", timeoutSeconds: 5 },
      signal: firstAbort.signal,
    });
    const secondAbort = new AbortController();
    const second = b.macs.invoke({
      invocationId: "inv-revoke",
      assistantId: "patch",
      scheduled: false,
      mayAct: true,
      action: "run",
      args: { command: "sleep 60", timeoutSeconds: 60 },
      signal: secondAbort.signal,
    });
    b.socket.terminate();
    firstAbort.abort();
    secondAbort.abort();
    expect(await first).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(await second).toMatchObject({ ok: false, error: { code: "cancelled" } });

    await vi.advanceTimersByTimeAsync(5_000 + GRACE_MS + 1);
    const reconnected = new FakeSocket();
    b.macs.attach(b.device, reconnected as unknown as WebSocket);
    reconnected.hello();
    expect(reconnected.sent.filter((m) => m.type === "cancel")).toEqual([
      { type: "cancel", id: "inv-revoke" },
    ]);

    const thirdAbort = new AbortController();
    const third = b.macs.invoke({
      invocationId: "inv-after-revoke",
      assistantId: "patch",
      scheduled: false,
      mayAct: true,
      action: "run",
      args: { command: "sleep 60", timeoutSeconds: 60 },
      signal: thirdAbort.signal,
    });
    reconnected.terminate();
    thirdAbort.abort();
    expect(await third).toMatchObject({ ok: false, error: { code: "cancelled" } });
    b.macs.revoked(b.device.id);
    const postRevoke = new FakeSocket();
    b.macs.attach(b.device, postRevoke as unknown as WebSocket);
    postRevoke.hello();
    expect(postRevoke.sent.filter((m) => m.type === "cancel")).toEqual([]);
    b.macs.close();
  });
});

describe("what a Mac offers to add", () => {
  const assistant = (s: Awaited<ReturnType<typeof setup>>, id: string, name: string) => {
    s.store.managedBots.upsertCredential({
      id: "cred-codex",
      label: "Codex key",
      vendor: "openai",
      kind: "api_key",
      allowedHarnesses: ["codex"],
      envVar: "OPENAI_API_KEY",
    });
    const presentation = s.store.presentations.presentation(id);
    s.store.managedBots.upsertManagedBot({
      id,
      name,
      description: "",
      instructions: "",
      harness: "codex",
      model: "gpt-test",
      provider: "openai",
      reasoning: "high",
      speed: "standard",
      ownerId: presentation.ownerId ?? "",
      ownerOsUser: "one",
      shared: presentation.shared ?? true,
      credentialId: presentation.ownerId ? "cred-codex" : null,
      ...(presentation.ownerId ? {} : { archivedAt: 1 }),
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });
  };

  it("names only the owner's personal assistants, in welcome and again when they change", async () => {
    const s = await setup();
    s.store.presentations.savePresentation("notes", { shared: false, ownerId: "local-one" });
    for (const [id, name] of [
      ["patch", "Patch"],
      ["diary", "Diary"],
      ["ranch", "Ranch"],
    ] as const)
      assistant(s, id, name);
    const mac = await s.enroll();
    const link = await s.connect(mac, null);
    link.send({ type: "hello", protocol: 1, appVersion: "1.0", state: ready });
    // Another member's assistant and a shared one are never offered.
    expect(await link.next("welcome")).toMatchObject({
      type: "welcome",
      protocol: PROTOCOL,
      latestVersion: macVersion.MARKETING_VERSION,
      assistants: [{ id: "patch", name: "Patch" }],
    });
    // Created after this Mac was linked.
    assistant(s, "notes", "Notes");
    s.macs.heartbeat();
    expect(await link.next("assistants")).toEqual({
      type: "assistants",
      assistants: [
        { id: "patch", name: "Patch" },
        { id: "notes", name: "Notes" },
      ],
    });
    // Sharing one takes it off the list. An unchanged list is not sent again.
    s.store.presentations.savePresentation("notes", { shared: true, ownerId: "local-one" });
    s.macs.heartbeat();
    s.macs.heartbeat();
    expect(await link.next("assistants")).toEqual({
      type: "assistants",
      assistants: [{ id: "patch", name: "Patch" }],
    });
    await link.settled();
    expect(link.received("assistants")).toEqual([]);
  });

  it("tells the Mac once that an assistant wants an ability, and still refuses it", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const link = await s.connect(mac);
    const write = { action: "write_file", args: { path: "a", content: "secret text" } };
    for (let attempt = 0; attempt < 3; attempt++)
      expect((await s.invoke(write)).json().error.code).toBe("not_allowed");
    expect(await link.next("access_requested")).toEqual({
      type: "access_requested",
      assistantId: "patch",
      assistantName: "patch",
      action: "write_file",
      scheduled: false,
    });
    // Another ability is a new question; the same ability through another action is not.
    expect((await s.invoke({ action: "screenshot", scheduled: true })).json().error.code).toBe(
      "not_allowed",
    );
    expect(await link.next("access_requested")).toMatchObject({
      action: "screenshot",
      scheduled: true,
    });
    await link.settled();
    expect(link.received("access_requested")).toEqual([]);
    expect(link.received("invoke")).toEqual([]);
    // Allowed and later taken away again, it is worth asking once more.
    const allowed = async (abilities: MacState["grants"][number]["abilities"]) => {
      link.send({
        type: "state",
        state: { ...ready, grants: [{ assistantId: "patch", abilities, unattended: false }] },
      });
      await vi.waitFor(async () =>
        expect((await s.invoke({})).json().value.macs[0]!.allowed).toEqual(abilities),
      );
    };
    await allowed(["files_write"]);
    await allowed(["files_read"]);
    await s.invoke(write);
    expect(await link.next("access_requested")).toMatchObject({ action: "write_file" });
  });

  it("asks for nothing when the refusal is not a missing grant", async () => {
    const s = await setup();
    const mac = await s.enroll();
    const link = await s.connect(mac);
    expect(
      (await s.invoke({ action: "run", scheduled: true, args: { command: "ls" } })).json().error
        .code,
    ).toBe("unattended_not_allowed");
    expect(
      (await s.invoke({ assistantId: "family", action: "screenshot" })).json().error.code,
    ).toBe("assistant_not_personal");
    expect((await s.invoke({ assistantId: "diary", action: "screenshot" })).json().error.code).toBe(
      "no_mac",
    );
    link.send({ type: "state", state: { ...ready, paused: true } });
    await vi.waitFor(async () =>
      expect((await s.invoke({})).json().value.macs[0]!.paused).toBe(true),
    );
    expect((await s.invoke({ action: "screenshot" })).json().error.code).toBe("paused");
    await link.settled();
    expect(link.received("access_requested")).toEqual([]);
  });
});

describe("Mac app versions", () => {
  const listed = async (s: Awaited<ReturnType<typeof setup>>) =>
    (await s.app.inject({ url: "/api/mac/devices", headers: s.native() })).json().devices[0];

  it("records the version each connection reports and says when a newer one exists", async () => {
    const s = await setup();
    const mac = await s.enroll();
    // Enrolled without a version: nothing to compare.
    expect(await listed(s)).not.toHaveProperty("availableVersion");
    const hello = async (appVersion?: string) => {
      const link = await s.connect(mac, null);
      link.send({
        type: "hello",
        protocol: 1,
        ...(appVersion ? { appVersion } : {}),
        state: ready,
      });
      const welcome = await link.next("welcome");
      expect(welcome.latestVersion).toBe(macVersion.MARKETING_VERSION);
      return listed(s);
    };
    expect(await hello("1.0")).toMatchObject({
      appVersion: "1.0",
      availableVersion: macVersion.MARKETING_VERSION,
    });
    // A hello without a version keeps what is known.
    expect(await hello()).toMatchObject({ appVersion: "1.0" });
    for (const current of [macVersion.MARKETING_VERSION, "99.0", "nightly"]) {
      const device = await hello(current);
      expect(device.appVersion).toBe(current);
      expect(device).not.toHaveProperty("availableVersion");
    }
  });

  it("compares versions number by number", () => {
    expect(macVersion.MARKETING_VERSION).toMatch(/^\d+(\.\d+){0,3}$/);
    const cases: [string, string | undefined, boolean][] = [
      ["1.10", "1.9", true],
      ["2.0", "1.99.99", true],
      ["1.1", "1.1.0", false],
      ["1.1.1", "1.1", true],
      ["1.1", "1.2", false],
      ["1.1", undefined, false],
      ["1.1", "1.0 beta", false],
    ];
    for (const [latest, installed, newer] of cases)
      expect({ latest, installed, newer: isNewerVersion(latest, installed) }).toEqual({
        latest,
        installed,
        newer,
      });
  });
});
