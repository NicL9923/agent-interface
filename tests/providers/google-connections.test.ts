import { DatabaseSync } from "node:sqlite";
/** Connecting Google: who may set it up, what is stored, and what happens when Google says no. */
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { hash } from "../../src/server/auth.js";
import { loadConfig } from "../../src/server/config.js";
import { createGoogleConnections } from "../../src/server/google/connections.js";
import { redirectProblem } from "../../src/server/google/setup.js";
import { SecretRepository, isReservedSecretName } from "../../src/server/store-secrets.js";
import { Store } from "../../src/server/store.js";
import type { GoogleStatus } from "../../src/shared/google.js";
import { fakeGoogle, GOOGLE_CLIENT } from "../helpers/fake-google.js";
import { fakeRuntime, localLogin, signIn } from "../helpers/server.js";

const origin = "http://127.0.0.1:3000";
const DAY = 86_400_000;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function boot(environment: Record<string, string> = { LOCAL_DEV_AUTH: "true" }) {
  const directory = await mkdtemp(join(tmpdir(), "google-connections-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  vi.stubEnv("WILDBOTS_VAULT_KEY", undefined);
  const config = loadConfig({
    APP_ORIGIN: origin,
    APP_DATABASE: join(directory, "app.sqlite"),
    ...environment,
  });
  const store = new Store(config.database);
  const google = fakeGoogle();
  const clock = { now: Date.now() };
  const connections = createGoogleConnections(store, {
    fetchImpl: google.fetchImpl,
    nowMs: () => clock.now,
  });
  const { app } = await createApp(config, fakeRuntime({ close: async () => {} }), {
    store,
    background: false,
    google: connections,
  });
  cleanups.push(() => app.close());
  return { app, store, google, clock, connections, directory };
}

type Booted = Awaited<ReturnType<typeof boot>>;
type Headers = Awaited<ReturnType<typeof localLogin>>;

async function household() {
  const booted = await boot();
  const one = await localLogin(booted.app, origin, "one");
  const two = await localLogin(booted.app, origin, "two");
  const saved = await booted.app.inject({
    method: "PUT",
    url: "/api/google/client",
    headers: one,
    payload: GOOGLE_CLIENT,
  });
  expect(saved.statusCode, saved.body).toBe(200);
  return { ...booted, one, two };
}

const status = async ({ app }: Booted, headers: Headers, query = "") =>
  (await app.inject({ url: `/api/google${query}`, headers })).json<GoogleStatus>();
const service = (result: GoogleStatus, name: "gmail" | "calendar") =>
  result.services.find((entry) => entry.service === name)!;

/** Starts in a browser and returns Google's answer to the consent screen, unsent. */
async function consent(
  { app, google }: Booted,
  headers: Headers,
  email: string,
  options: { service?: "gmail" | "calendar"; scope?: string } = {},
) {
  const started = await app.inject({
    method: "POST",
    url: `/api/google/${options.service ?? "gmail"}/connect`,
    headers,
  });
  expect(started.statusCode, started.body).toBe(200);
  const answer = google.consent(started.json().url, {
    email,
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
  });
  return {
    started,
    url: `/google/callback?code=${answer.code}&state=${answer.state}`,
    cookie: `google_flow=${started.cookies[0]?.value}`,
  };
}

/** A phone's own sign-in: its bearer token, written straight to the store. */
function nativeMember(booted: Booted, userId: string) {
  const token = randomBytes(32).toString("base64url");
  booted.store.accounts.nativeSession(hash(token), userId, Date.now() + DAY);
  return { authorization: `Bearer ${token}` };
}

/** Starts in the app and returns what its sign-in window would open next. */
async function appConsent({ app, google }: Booted, phone: { authorization: string }) {
  const started = await app.inject({
    method: "POST",
    url: "/api/google/gmail/connect",
    headers: phone,
  });
  expect(started.statusCode, started.body).toBe(200);
  const answer = google.consent(started.json().url, { email: "one@gmail.example" });
  return `/google/callback?code=${answer.code}&state=${answer.state}`;
}

async function connect(
  booted: Booted,
  headers: Headers,
  email: string,
  options: Parameters<typeof consent>[3] = {},
) {
  const flow = await consent(booted, headers, email, options);
  return booted.app.inject({ url: flow.url, headers: { cookie: flow.cookie } });
}

describe("setting Google up", () => {
  it("lets only a household administrator see the steps and save the client", async () => {
    const booted = await boot({
      LOCAL_DEV_AUTH: "false",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "admin@example.invalid,member@example.invalid",
      INTEGRATION_ADMINS: "admin@example.invalid",
    });
    const admin = signIn(booted.store, origin, "admin");
    const member = signIn(booted.store, origin, "member");

    const seenByMember = await status(booted, member);
    expect(seenByMember).toMatchObject({ configured: false });
    expect(seenByMember.setup).toBeUndefined();
    const seenByAdmin = await status(booted, admin);
    expect(seenByAdmin.setup!.redirectUri).toBe(`${origin}/google/callback`);
    expect(seenByAdmin.setup!.steps.map((step) => step.copy?.text).join("\n")).toContain(
      `${origin}/google/callback`,
    );

    for (const method of ["PUT", "DELETE"] as const) {
      const refused = await booted.app.inject({
        method,
        url: "/api/google/client",
        headers: member,
        ...(method === "PUT" ? { payload: GOOGLE_CLIENT } : {}),
      });
      expect(refused.statusCode).toBe(403);
    }
    expect(booted.connections.clientId()).toBeUndefined();
    const blocked = await booted.app.inject({
      method: "POST",
      url: "/api/google/gmail/connect",
      headers: member,
    });
    expect(blocked.statusCode).toBe(409);
  });

  it("refuses something that is not a Google client ID", async () => {
    const { app, connections } = await boot();
    const one = await localLogin(app, origin);
    const refused = await app.inject({
      method: "PUT",
      url: "/api/google/client",
      headers: one,
      payload: { clientId: "my-password", clientSecret: "secret" },
    });
    expect(refused.statusCode).toBe(400);
    expect(connections.clientId()).toBeUndefined();
  });

  it("never returns the secret or the tokens, and stores them encrypted", async () => {
    const booted = await household();
    const { app, one, directory } = booted;
    await connect(booted, one, "one@gmail.example");
    const seen = JSON.stringify(await status(booted, one));
    expect(seen).toContain(GOOGLE_CLIENT.clientId);
    for (const secret of [GOOGLE_CLIENT.clientSecret, "google-access", "google-refresh"])
      expect(seen).not.toContain(secret);
    // Closing the app closes the store, which writes everything to disk.
    await app.close();
    cleanups.pop();
    for (const file of ["app.sqlite", "app.sqlite-wal"]) {
      const bytes = await readFile(join(directory, file)).catch(() => Buffer.alloc(0));
      for (const secret of [GOOGLE_CLIENT.clientSecret, "google-refresh-token"])
        expect(bytes.includes(secret), file).toBe(false);
    }
  });

  it("keeps tokens from assistants and redacts them from what an assistant writes", async () => {
    const booted = await household();
    await connect(booted, booted.one, "one@gmail.example");
    booted.store.managedBots.upsertCredential({
      id: "key",
      label: "key",
      kind: "api_key",
      vendor: "openai",
      envVar: "OPENAI_API_KEY",
      allowedHarnesses: ["codex"],
    });
    booted.store.managedBots.upsertManagedBot({
      id: "scout",
      name: "Scout",
      description: "",
      instructions: "",
      harness: "codex",
      model: "model-1",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "local-one",
      ownerOsUser: "wildbots",
      shared: false,
      credentialId: "key",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });
    const secrets = new SecretRepository(booted.store);
    const bot = { botId: "scout", ownerId: "local-one", shared: false };
    expect(isReservedSecretName("provider_key:google:gmail")).toBe(true);
    const names = await secrets.listSecrets(bot, new AbortController().signal);
    expect(names.join()).not.toContain("google");
    const leaked = secrets.redactForBot(
      "scout",
      `secret ${GOOGLE_CLIENT.clientSecret} token google-refresh-token-1`,
    );
    expect(leaked).not.toContain(GOOGLE_CLIENT.clientSecret);
    expect(leaked).not.toContain("google-refresh-token-1");
  });

  it("saves them where a rolled back release also keeps them from assistants", async () => {
    const booted = await household();
    await connect(booted, booted.one, "one@gmail.example");
    const db = new DatabaseSync(join(booted.directory, "app.sqlite"), { readOnly: true });
    const names = db.prepare("SELECT name FROM bot_secrets").all() as { name: string }[];
    db.close();
    // What the previous release refuses to list or hand to an assistant.
    const hidden = ["login:", "mcp:", "integration_key:", "provider_key:"];
    expect(names).toHaveLength(2);
    for (const { name } of names)
      expect(
        hidden.some((prefix) => name.startsWith(prefix)),
        name,
      ).toBe(true);
  });

  it.each([
    ["http://wildbots.example", "https"],
    ["https://192.168.1.20", "IP address"],
    ["https://wildbots.local", "public domain"],
    ["https://wildbots", "public domain"],
  ])("says why Google will refuse %s", (address, reason) => {
    expect(redirectProblem(address)).toContain(reason);
  });

  it("accepts a public https address and this computer", () => {
    expect(redirectProblem("https://home.example.com")).toBeUndefined();
    expect(redirectProblem("http://127.0.0.1:3000")).toBeUndefined();
    expect(redirectProblem("http://localhost:3000")).toBeUndefined();
  });
});

describe("connecting in a browser", () => {
  it("asks for lasting read-only access and connects only the member who asked", async () => {
    const booted = await household();
    const { one, two, app } = booted;
    const flow = await consent(booted, one, "one@gmail.example", { service: "calendar" });
    const asked = new URL(flow.started.json().url);
    expect(asked.origin + asked.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(asked.searchParams)).toMatchObject({
      client_id: GOOGLE_CLIENT.clientId,
      redirect_uri: `${origin}/google/callback`,
      response_type: "code",
      access_type: "offline",
      prompt: "consent select_account",
      code_challenge_method: "S256",
    });
    expect(asked.searchParams.get("scope")!.split(" ")).toEqual([
      "openid",
      "email",
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events.readonly",
    ]);
    expect(flow.started.cookies[0]).toMatchObject({
      httpOnly: true,
      sameSite: "Lax",
      path: "/google/callback",
    });

    const answered = await app.inject({ url: flow.url, headers: { cookie: flow.cookie } });
    const member = booted.store.accounts.getUser("local-one")!;
    expect(answered.body).toContain(
      `Google Calendar is connected as one@gmail.example for ${member.name} (${member.email})`,
    );
    expect(answered.headers["referrer-policy"]).toBe("no-referrer");
    expect(answered.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(service(await status(booted, one), "calendar")).toMatchObject({
      status: "connected",
      account: "one@gmail.example",
    });
    expect(service(await status(booted, one), "gmail").status).toBe("not_connected");
    for (const entry of (await status(booted, two)).services)
      expect(entry.status).toBe("not_connected");

    const replayed = await app.inject({ url: flow.url, headers: { cookie: flow.cookie } });
    expect(replayed.body).toContain("expired or was already used");
  });

  it("refuses an answer that arrives in a browser that did not start it", async () => {
    const booted = await household();
    const flow = await consent(booted, booted.one, "stranger@gmail.example");
    for (const headers of [{}, { cookie: "google_flow=someone-elses-cookie-value" }]) {
      const answered = await booted.app.inject({ url: flow.url, headers });
      expect(answered.body).toContain("started in another browser");
    }
    expect(booted.google.state.requests).toEqual([]);
    expect(service(await status(booted, booted.one), "gmail").status).toBe("not_connected");
  });

  it("says nothing was connected when the member declines, and escapes what it shows", async () => {
    const booted = await household();
    const flow = await consent(booted, booted.one, "one@gmail.example");
    const state = new URL(`${origin}${flow.url}`).searchParams.get("state");
    const declined = await booted.app.inject({
      url: `/google/callback?error=access_denied&state=${state}`,
      headers: { cookie: flow.cookie },
    });
    expect(declined.body).toContain("didn't give access");
    const hostile = await connect(booted, booted.one, "<script>@gmail.example");
    expect(hostile.body).not.toContain("<script>");
  });

  it.each<[string, (booted: Booted) => Parameters<typeof connect>[2], string]>([
    [
      "an account that is another member's",
      (booted) => booted.store.accounts.getUser("local-two")!.email,
      "belongs to someone else",
    ],
    [
      "an answer without the read permission",
      (booted) => {
        booted.google.state.omitRefreshToken = false;
        return "one@gmail.example";
      },
      "permission to read Gmail",
    ],
    [
      "an answer without lasting access",
      (booted) => {
        booted.google.state.omitRefreshToken = true;
        return "one@gmail.example";
      },
      "lasting access",
    ],
  ])("refuses %s and saves nothing", async (name, email, message) => {
    const booted = await household();
    const answered = await connect(
      booted,
      booted.one,
      email(booted),
      name.includes("permission") ? { scope: "openid email" } : {},
    );
    expect(answered.body).toContain(message);
    expect(service(await status(booted, booted.one), "gmail").status).toBe("not_connected");
    // Google is told to forget what it just issued.
    expect(booted.google.state.revoked).toHaveLength(1);
  });
});

describe("a sign-in left open after its WildBots session ends", () => {
  async function nothingConnected(booted: Booted) {
    expect(booted.google.state.requests).toEqual([]);
    const again = await localLogin(booted.app, origin, "one");
    expect(service(await status(booted, again), "gmail").status).toBe("not_connected");
  }

  it.each<[string, (booted: Booted, one: Headers) => unknown]>([
    [
      "the member signed out",
      async (booted, one) => {
        const out = await booted.app.inject({
          method: "POST",
          url: "/api/auth/logout",
          headers: one,
        });
        expect(out.cookies).toContainEqual(
          expect.objectContaining({ name: "google_flow", value: "", path: "/google/callback" }),
        );
      },
    ],
    [
      "the member signed out everywhere else from another device",
      async (booted) => {
        const elsewhere = await localLogin(booted.app, origin, "one");
        const out = await booted.app.inject({
          method: "POST",
          url: "/api/sessions/sign-out-others",
          headers: elsewhere,
        });
        expect(out.statusCode, out.body).toBe(200);
      },
    ],
    [
      "the session expired",
      () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        cleanups.push(() => void vi.useRealTimers());
        vi.setSystemTime(Date.now() + 400 * DAY);
      },
    ],
  ])("connects nothing once %s", async (_, end) => {
    const booted = await household();
    const flow = await consent(booted, booted.one, "bob@gmail.example");
    await end(booted, booted.one);
    // Even with the flow's own cookie, kept by hand.
    const answered = await booted.app.inject({ url: flow.url, headers: { cookie: flow.cookie } });
    expect(answered.body).toContain("Not connected");
    expect(answered.body).toContain("signed out");
    await nothingConnected(booted);
  });

  it("is dropped from a browser where another member signs in", async () => {
    const booted = await household();
    const login = await booted.app.inject({
      method: "POST",
      url: "/api/auth/local",
      headers: { origin },
      payload: { member: "two" },
    });
    expect(login.cookies).toContainEqual(
      expect.objectContaining({ name: "google_flow", value: "", path: "/google/callback" }),
    );
  });

  it("saves nothing when the member signs out while Google is still answering", async () => {
    const booted = await household();
    const flow = await consent(booted, booted.one, "one@gmail.example");
    booted.google.state.onTokenRequest = async () => {
      await booted.app.inject({ method: "POST", url: "/api/auth/logout", headers: booted.one });
    };
    const answered = await booted.app.inject({ url: flow.url, headers: { cookie: flow.cookie } });
    expect(answered.body).toContain("signed out");
    expect(booted.google.state.revoked).toHaveLength(1);
    const again = await localLogin(booted.app, origin, "one");
    expect(service(await status(booted, again), "gmail").status).toBe("not_connected");
  });

  it("cannot be finished by the same member's other phone, or after signing out", async () => {
    const booted = await household();
    const { app } = booted;
    const phone = nativeMember(booted, "local-one");
    const tablet = nativeMember(booted, "local-one");
    const callback = await app.inject({ url: await appConsent(booted, phone) });
    const back = new URL(callback.headers.location as string);
    const payload = { flowId: back.searchParams.get("flow"), key: back.searchParams.get("key") };
    const finish = (headers: { authorization: string }) =>
      app.inject({ method: "POST", url: "/api/google/finish", headers, payload });
    expect((await finish(tablet)).statusCode).toBe(409);

    await app.inject({ method: "POST", url: "/api/auth/logout", headers: phone });
    expect((await finish(nativeMember(booted, "local-one"))).statusCode).toBe(409);
    expect(booted.google.state.requests).toEqual([]);
  });

  it("does not send an app's answer back once its sign-in ended", async () => {
    const booted = await household();
    const phone = nativeMember(booted, "local-one");
    const url = await appConsent(booted, phone);
    await booted.app.inject({ method: "POST", url: "/api/auth/logout", headers: phone });
    const callback = await booted.app.inject({ url });
    expect(callback.statusCode).toBe(200);
    expect(callback.body).toContain("signed out");
  });
});

describe("connecting from the app", () => {
  it("finishes only for the signed-in member who started", async () => {
    const booted = await household();
    const { app, google } = booted;
    const phone = nativeMember(booted, "local-one");
    const otherPhone = nativeMember(booted, "local-two");
    const started = await app.inject({
      method: "POST",
      url: "/api/google/gmail/connect",
      headers: phone,
    });
    expect(started.statusCode, started.body).toBe(200);
    expect(started.cookies).toEqual([]);
    const answer = google.consent(started.json().url, { email: "one@gmail.example" });
    const callback = await app.inject({
      url: `/google/callback?code=${answer.code}&state=${answer.state}`,
    });
    expect(callback.statusCode).toBe(302);
    const back = new URL(callback.headers.location as string);
    expect(back.protocol + "//" + back.host + back.pathname).toBe(
      "agentinterface://google/callback",
    );
    expect(back.searchParams.has("code")).toBe(false);
    // Nothing is exchanged until the app proves who is asking.
    expect(google.state.requests).toEqual([]);

    const payload = { flowId: back.searchParams.get("flow"), key: back.searchParams.get("key") };
    const finish = (headers: { authorization: string }, body: object = payload) =>
      app.inject({ method: "POST", url: "/api/google/finish", headers, payload: body });
    expect((await finish(otherPhone)).statusCode).toBe(409);
    expect((await finish(phone, { ...payload, key: "x".repeat(43) })).statusCode).toBe(409);
    const done = await finish(phone);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().message).toBe("Gmail is connected as one@gmail.example.");
    expect((await finish(phone)).statusCode).toBe(409);
  });
});

describe("keeping a connection", () => {
  async function connected() {
    const booted = await household();
    await connect(booted, booted.one, "one@gmail.example");
    const read = () => booted.connections.callTool("local-one", "gmail", "list_labels", {});
    return { ...booted, read };
  }

  it("renews an expired token, and a rejected one, without asking the member", async () => {
    const { read, clock, google } = await connected();
    clock.now += DAY;
    await expect(read()).resolves.toBeDefined();
    google.expireAccessTokens();
    await expect(read()).resolves.toBeDefined();
    const renewals = google.state.requests.filter((request) =>
      request.body.includes("grant_type=refresh_token"),
    );
    expect(renewals).toHaveLength(2);
  });

  it("says plainly that someone must reconnect when Google ends the sign-in", async () => {
    const booted = await connected();
    const { read, google, one } = booted;
    google.removeAccess();
    await expect(read()).rejects.toThrow("Gmail needs reconnecting");
    const after = service(await status(booted, one), "gmail");
    expect(after).toMatchObject({ status: "reconnect", account: "one@gmail.example" });
    expect(after.detail).toContain("Testing");
    await connect(booted, one, "one@gmail.example");
    await expect(read()).resolves.toBeDefined();
  });

  it("keeps the connection when Google cannot be reached", async () => {
    const booted = await connected();
    const { read, google, clock, one } = booted;
    clock.now += DAY;
    google.state.offline = true;
    await expect(read()).rejects.toThrow("couldn't be reached");
    expect(service(await status(booted, one), "gmail").status).toBe("connected");
  });

  it("warns when Google says the sign-in itself will end", async () => {
    const booted = await household();
    booted.google.state.refreshTokenExpiresIn = (7 * DAY) / 1000;
    await connect(booted, booted.one, "one@gmail.example");
    expect(service(await status(booted, booted.one), "gmail").detail).toContain("in 7 days");
  });

  it("asks Google to forget the account only when nothing else still uses it", async () => {
    const booted = await connected();
    const { app, one, google, connections } = booted;
    await connect(booted, one, "one@gmail.example", { service: "calendar" });
    const disconnect = (name: string) =>
      app.inject({ method: "POST", url: `/api/google/${name}/disconnect`, headers: one });
    expect((await disconnect("gmail")).json().message).toBe("Gmail is disconnected.");
    // Revoking would take Calendar with it.
    expect(google.state.revoked).toEqual([]);
    expect(connections.connected("local-one")).toEqual(["calendar"]);
    await disconnect("calendar");
    expect(google.state.revoked).toHaveLength(1);
    expect(connections.connected("local-one")).toEqual([]);
  });

  it("says where to remove access when Google cannot be told", async () => {
    const { app, one, google, connections } = await connected();
    google.state.offline = true;
    const result = await app.inject({
      method: "POST",
      url: "/api/google/gmail/disconnect",
      headers: one,
    });
    expect(result.json().message).toContain("myaccount.google.com");
    expect(connections.connected("local-one")).toEqual([]);
  });

  it("disconnects everyone when the household's client changes or is removed", async () => {
    const booted = await connected();
    const { app, one, two, connections } = booted;
    await connect(booted, two, "two@gmail.example");
    const save = (clientId: string) =>
      app.inject({
        method: "PUT",
        url: "/api/google/client",
        headers: one,
        payload: { clientId, clientSecret: GOOGLE_CLIENT.clientSecret },
      });
    await save(GOOGLE_CLIENT.clientId);
    expect(connections.connected("local-two")).toEqual(["gmail"]);
    await save("5678-new.apps.googleusercontent.com");
    expect(connections.connected("local-one")).toEqual([]);
    expect(connections.connected("local-two")).toEqual([]);
    const removed = await app.inject({ method: "DELETE", url: "/api/google/client", headers: one });
    expect(removed.json()).toMatchObject({ configured: false });
  });

  it("revokes the replaced account's token when connecting another Google account, unless still in use", async () => {
    // 1. Switching Gmail from account A to account B revokes account A's refresh token.
    {
      const booted = await household();
      const first = await connect(booted, booted.one, "a@gmail.example");
      expect(first.statusCode).toBe(200);
      const second = await connect(booted, booted.one, "b@gmail.example");
      expect(second.statusCode).toBe(200);
      expect(booted.google.state.revoked).toEqual(["google-refresh-token-1"]);
      expect(service(await status(booted, booted.one), "gmail")).toMatchObject({
        status: "connected",
        account: "b@gmail.example",
      });
    }

    // 2. Switching Gmail to B while Calendar still uses A revokes nothing.
    {
      const booted = await household();
      await connect(booted, booted.one, "a@gmail.example", { service: "gmail" });
      await connect(booted, booted.one, "a@gmail.example", { service: "calendar" });
      const switched = await connect(booted, booted.one, "b@gmail.example", { service: "gmail" });
      expect(switched.statusCode).toBe(200);
      expect(booted.google.state.revoked).toEqual([]);
      expect(service(await status(booted, booted.one), "gmail").account).toBe("b@gmail.example");
      expect(service(await status(booted, booted.one), "calendar").account).toBe("a@gmail.example");
    }

    // 3. Reconnecting the same account revokes nothing.
    {
      const booted = await household();
      await connect(booted, booted.one, "a@gmail.example");
      const reconnected = await connect(booted, booted.one, "a@gmail.example");
      expect(reconnected.statusCode).toBe(200);
      expect(booted.google.state.revoked).toEqual([]);
      expect(service(await status(booted, booted.one), "gmail").account).toBe("a@gmail.example");
    }

    // 4. A failed revoke request does not fail the connect or lose the new connection.
    {
      const directory = await mkdtemp(join(tmpdir(), "google-revoke-fail-"));
      cleanups.push(() => rm(directory, { recursive: true, force: true }));
      vi.stubEnv("WILDBOTS_VAULT_KEY", undefined);
      const config = loadConfig({
        APP_ORIGIN: origin,
        APP_DATABASE: join(directory, "app.sqlite"),
        LOCAL_DEV_AUTH: "true",
      });
      const store = new Store(config.database);
      const google = fakeGoogle();
      let revokeAttempts = 0;
      const connections = createGoogleConnections(store, {
        fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : input.toString();
          if (url === "https://oauth2.googleapis.com/revoke") {
            revokeAttempts += 1;
            throw new TypeError("revoke unreachable");
          }
          return google.fetchImpl(input, init);
        },
      });
      const { app } = await createApp(config, fakeRuntime({ close: async () => {} }), {
        store,
        background: false,
        google: connections,
      });
      cleanups.push(() => app.close());
      const booted = { app, store, google, clock: { now: Date.now() }, connections, directory };
      const one = await localLogin(app, origin, "one");
      await app.inject({
        method: "PUT",
        url: "/api/google/client",
        headers: one,
        payload: GOOGLE_CLIENT,
      });
      await connect(booted, one, "a@gmail.example");
      const switched = await connect(booted, one, "b@gmail.example");
      expect(switched.statusCode).toBe(200);
      expect(switched.body).toContain("Gmail is connected as b@gmail.example");
      expect(revokeAttempts).toBe(1);
      expect(service(await status(booted, one), "gmail")).toMatchObject({
        status: "connected",
        account: "b@gmail.example",
      });
    }
  });
});
