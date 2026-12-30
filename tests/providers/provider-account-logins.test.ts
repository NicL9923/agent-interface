import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { loginAccounts, resolveCredentialEnv } from "../../src/server/credential-env.js";
import type {
  HarnessAccountContext,
  HarnessAuthStatus,
  HarnessDriver,
} from "../../src/server/harness/driver.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { createLaunchPolicy } from "../../src/server/harness/launch-policy.js";
import { composeServerRuntime } from "../../src/server/native-harness.js";
import { createProviderAccounts } from "../../src/server/provider-accounts.js";
import { Store } from "../../src/server/store.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

const origin = "https://app.example.invalid";
const accounts = {
  shared: "wildbots-shared",
  members: { "one@example.invalid": "wb-one", "two@example.invalid": "wb-two" },
};
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A Codex stand-in that keeps one login per Unix account, as the real CLI does. */
function fakeCodex() {
  const signedIn = new Set<string>();
  const calls: { action: string; ctx: HarnessAccountContext }[] = [];
  const codes: string[] = [];
  let logoutFails = false;
  let finish: ((status: HarnessAuthStatus) => void) | undefined;
  const status = (ctx: HarnessAccountContext): HarnessAuthStatus =>
    signedIn.has(ctx.osUser) ? { state: "connected" } : { state: "signed_out" };
  const driver: HarnessDriver = {
    id: "codex",
    displayName: "Codex",
    capabilities: {
      nativeSteering: true,
      resumable: true,
      supportsMcp: true,
      supportsImages: true,
      supportsReasoning: true,
      supportsSpeed: true,
    },
    probe: async () => ({ available: true, version: "0.171.0" }),
    listModels: async () => [],
    openSession: async () => {
      throw new Error("Not used");
    },
    // Anything answered here would be the server's own login.
    auth: {
      status: async () => ({ state: "connected", accountLabel: "server@example.invalid" }),
    },
    accountAuth: {
      status: async (ctx) => {
        calls.push({ action: "status", ctx });
        return status(ctx);
      },
      startLogin: async (ctx) => {
        calls.push({ action: "login", ctx });
        const completion = new Promise<HarnessAuthStatus>((resolve) => {
          finish = resolve;
        });
        return {
          kind: "paste_code",
          url: "https://claude.ai/oauth/authorize?state=fixture",
          submit: (code) => {
            codes.push(code);
            signedIn.add(ctx.osUser);
            finish!({ state: "connected" });
          },
          completion,
          cancel: async () => {},
        };
      },
      logout: async (ctx) => {
        calls.push({ action: "logout", ctx });
        if (logoutFails) throw new Error("no");
        signedIn.delete(ctx.osUser);
      },
    },
  };
  return {
    driver,
    calls,
    codes,
    signedIn,
    failLogout: () => {
      logoutFails = true;
    },
  };
}

async function setup(isolation = true, admins = "one@example.invalid") {
  const store = new Store(":memory:");
  const workspaceRoot = mkdtempSync(join(tmpdir(), "account-logins-"));
  cleanups.push(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid,three@example.invalid",
    INTEGRATION_ADMINS: admins,
  });
  const codex = fakeCodex();
  const service = createProviderAccounts({
    store,
    drivers: { codex: codex.driver },
    workspaceRoot,
    ...(isolation ? { accounts } : {}),
  });
  const { app } = await createApp(
    config,
    fakeRuntime({ listBots: async () => [], close: async () => {} }),
    { store, background: false, providerAccounts: service },
  );
  cleanups.push(() => app.close());
  const headers = {
    admin: signIn(store, origin, "one"),
    member: signIn(store, origin, "two"),
    stranger: signIn(store, origin, "three"),
  };
  const post = (url: string, who: keyof typeof headers, payload?: object) =>
    app.inject({
      method: "POST",
      url: `/api${url}`,
      headers: headers[who],
      ...(payload !== undefined ? { payload } : {}),
    });
  const overview = async (who: keyof typeof headers) =>
    (await app.inject({ url: "/api/provider-accounts", headers: headers[who] })).json();
  const connect = (who: keyof typeof headers, extra: object = {}) =>
    post("/provider-accounts", who, {
      harness: "codex",
      source: "cli_login",
      scope: "personal",
      ...extra,
    });
  return { app, store, codex, service, headers, post, overview, connect, workspaceRoot };
}

describe("CLI sign-ins while assistants run as their own accounts", () => {
  it("signs a member in to their own account with a pasted code", async () => {
    const s = await setup();
    const created = (await s.connect("member")).json();
    expect(created.account).toMatchObject({
      signInFor: "mine",
      useHostHome: false,
      state: "signed_out",
    });
    expect(created.flow).toMatchObject({ kind: "paste_code", status: "pending" });
    // Run in their account, against that account's own home: nothing points back at the server's.
    const login = s.codex.calls.find((call) => call.action === "login")!.ctx;
    expect(login.osUser).toBe("wb-two");
    expect(login.env).toBeUndefined();
    expect(login.unsetEnv).toContain("CODEX_HOME");

    const flow = `/provider-accounts/flows/${created.flow.flowId}/code`;
    expect((await s.post(flow, "admin", { code: "abc#123" })).statusCode).toBe(404);
    expect((await s.post(flow, "member", { code: "abc 123" })).statusCode).toBe(400);
    expect((await s.post(flow, "member", { code: "" })).statusCode).toBe(400);
    expect(s.codex.codes).toEqual([]);

    expect((await s.post(flow, "member", { code: " abc#123\n" })).statusCode).toBe(200);
    expect((await s.post(flow, "member", { code: "abc#123" })).statusCode).toBe(409);
    expect(s.codex.codes).toEqual(["abc#123"]);
    expect((await s.overview("member")).accounts[0]).toMatchObject({ state: "connected" });
  });

  it("keeps the shared account to administrators and one sign-in each", async () => {
    const s = await setup();
    expect((await s.connect("member", { forShared: true })).statusCode).toBe(403);
    const shared = (await s.connect("admin", { forShared: true })).json();
    expect(shared.account.signInFor).toBe("shared");
    const own = (await s.connect("admin")).json();
    expect(own.account.signInFor).toBe("mine");
    const again = await s.connect("admin", { forShared: true });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toContain("already have a Codex sign-in");
    expect(
      s.codex.calls.filter((call) => call.action === "login").map((c) => c.ctx.osUser),
    ).toEqual(["wildbots-shared", "wb-one"]);
  });

  it("connects at once when the account is already signed in", async () => {
    const s = await setup();
    s.codex.signedIn.add("wb-two");
    const created = (await s.connect("member")).json();
    expect(created.account.state).toBe("connected");
    expect(created.flow).toBeUndefined();
  });

  it("refuses a person who has no account yet, and says why", async () => {
    const s = await setup();
    const refused = await s.connect("stranger");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain("no account of their own");
    expect(s.store.managedBots.listCredentials()).toEqual([]);
    expect((await s.overview("stranger")).signInAccounts).toEqual({ mine: false, shared: false });
    expect((await s.overview("admin")).signInAccounts).toEqual({ mine: true, shared: true });
  });

  it("asks for a new sign-in for one kept by the server, and leaves its folder for a rollback", async () => {
    const s = await setup();
    const { store } = s;
    store.managedBots.upsertCredential({
      id: "acct_old",
      label: "Codex sign-in",
      vendor: "openai",
      kind: "subscription",
      source: "cli_login",
      useHostHome: true,
      ownerId: "two",
      allowedHarnesses: ["codex"],
      lastState: "connected",
    });
    const [stale] = (await s.overview("member")).accounts;
    expect(stale).toMatchObject({ state: "signed_out" });
    expect(stale.detail).toContain("Sign in again");
    const flow = (await s.post("/provider-accounts/acct_old/sign-in", "member")).json();
    expect(flow.kind).toBe("paste_code");
    expect(store.managedBots.loginAccount("acct_old")).toBe("wb-two");
    // The record the previous release reads is as it was.
    expect(store.managedBots.getCredential("acct_old")).toMatchObject({ useHostHome: true });
    expect(store.managedBots.getCredential("acct_old")?.osUser).toBeUndefined();
  });

  it("leaves an install without isolation as it was", async () => {
    const s = await setup(false);
    expect((await s.overview("admin")).signInAccounts).toBeUndefined();
    const created = (await s.connect("admin", { useHostHome: true })).json();
    expect(created.account).toMatchObject({ state: "connected", useHostHome: true });
    expect(s.codex.calls).toEqual([]);
  });

  it("signs out in the account, and keeps the entry when that fails", async () => {
    const s = await setup();
    s.codex.signedIn.add("wb-two");
    const { account } = (await s.connect("member")).json();
    const signOut = () => s.post(`/provider-accounts/${account.id}/sign-out`, "member");
    expect((await signOut()).json()).toMatchObject({ state: "signed_out" });
    expect(s.codex.signedIn.has("wb-two")).toBe(false);

    s.codex.signedIn.add("wb-two");
    s.codex.failLogout();
    expect((await signOut()).statusCode).toBe(409);
    const remove = await s.app.inject({
      method: "DELETE",
      url: `/api/provider-accounts/${account.id}`,
      headers: s.headers.member,
    });
    expect(remove.statusCode).toBe(409);
    expect(s.store.managedBots.loginAccount(account.id)).toBe("wb-two");
  });
});

describe("the shared assistants' sign-in in a household with two administrators", () => {
  // "one" connects it, "three" is the other administrator, "two" is not one.
  const admins = "one@example.invalid,three@example.invalid";

  it("is seen and managed by both, and by nobody else", async () => {
    const s = await setup(true, admins);
    s.codex.signedIn.add("wildbots-shared");
    const { account } = (await s.connect("admin", { forShared: true, label: "Family" })).json();
    const listed = {
      id: account.id,
      scope: "household",
      mine: false,
      signInFor: "shared",
      canManage: true,
    };
    expect(account).toMatchObject(listed);
    expect((await s.overview("admin")).accounts).toEqual([expect.objectContaining(listed)]);
    expect((await s.overview("stranger")).accounts).toEqual([expect.objectContaining(listed)]);
    const usage = async (who: keyof typeof s.headers) =>
      (await s.app.inject({ url: "/api/usage/accounts", headers: s.headers[who] }))
        .json()
        .accounts.map((row: { title: string }) => row.title);
    expect(await usage("stranger")).toEqual(["Family"]);

    const url = `/api/provider-accounts/${account.id}`;
    const patch = (who: keyof typeof s.headers) =>
      s.app.inject({
        method: "PATCH",
        url,
        headers: s.headers[who],
        payload: { label: "Ours" },
      });
    const remove = (who: keyof typeof s.headers) =>
      s.app.inject({ method: "DELETE", url, headers: s.headers[who] });
    // A member who is not an administrator cannot tell that it exists.
    expect((await s.overview("member")).accounts).toEqual([]);
    expect(await usage("member")).toEqual([]);
    expect((await patch("member")).statusCode).toBe(404);
    expect((await remove("member")).statusCode).toBe(404);
    for (const action of ["sign-in", "sign-out", "check"])
      expect(
        (await s.post(`/provider-accounts/${account.id}/${action}`, "member")).statusCode,
      ).toBe(404);

    expect((await patch("stranger")).json()).toMatchObject({ label: "Ours" });
    expect(
      (await s.post(`/provider-accounts/${account.id}/sign-out`, "stranger")).json(),
    ).toMatchObject({ state: "signed_out" });
    const flow = (await s.post(`/provider-accounts/${account.id}/sign-in`, "stranger")).json();
    expect(flow.kind).toBe("paste_code");
    expect(s.codex.calls.filter((call) => call.action === "login").at(-1)!.ctx.osUser).toBe(
      "wildbots-shared",
    );
    expect((await remove("stranger")).statusCode).toBe(200);
    expect(s.store.managedBots.listCredentials()).toEqual([]);
  });

  it("opens nobody's own sign-in to the other administrator", async () => {
    const s = await setup(true, admins);
    const { account } = (await s.connect("admin")).json();
    expect(account).toMatchObject({ scope: "personal", signInFor: "mine" });
    expect((await s.overview("stranger")).accounts).toEqual([]);
    expect((await s.post(`/provider-accounts/${account.id}/sign-in`, "stranger")).statusCode).toBe(
      404,
    );
  });

  it("can be chosen for a shared assistant by either administrator", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "account-logins-"));
    cleanups.push(() => rmSync(workspaceRoot, { recursive: true, force: true }));
    const config = loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid,three@example.invalid",
      INTEGRATION_ADMINS: admins,
      WILDBOTS_WORKSPACE_ROOT: workspaceRoot,
      WILDBOTS_SHARED_OS_USER: accounts.shared,
      WILDBOTS_MEMBER_OS_USERS: "one@example.invalid=wb-one,two@example.invalid=wb-two",
    });
    const store = new Store(":memory:");
    const codex = fakeCodex();
    codex.signedIn.add("wildbots-shared");
    codex.driver.listModels = async () => [
      {
        id: "openai",
        name: "OpenAI",
        authenticated: true,
        models: [{ id: "gpt-test", name: "GPT test", available: true }],
      },
    ];
    const server = await composeServerRuntime({
      config,
      store,
      files: fileSigner(store.files.fileKeys()),
      drivers: { codex: codex.driver },
    });
    const { app } = await createApp(config, server.runtime, {
      store,
      background: false,
      providerAccounts: server.providerAccounts,
      closeServices: () => server.close(),
    });
    cleanups.push(() => app.close());
    const headers = {
      admin: signIn(store, origin, "one"),
      member: signIn(store, origin, "two"),
      other: signIn(store, origin, "three"),
    };
    type Who = keyof typeof headers;
    const send = (who: Who, method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
      app.inject({
        method,
        url: `/api${url}`,
        headers: headers[who],
        ...(payload !== undefined ? { payload } : {}),
      });
    const { account } = (
      await send("admin", "POST", "/provider-accounts", {
        harness: "codex",
        source: "cli_login",
        scope: "personal",
        forShared: true,
      })
    ).json();
    const assistant = {
      name: "Ranch Hand",
      instructions: "Help.",
      harness: "codex",
      model: "gpt-test",
      provider: "openai",
      shared: true,
    };
    const made = await send("admin", "POST", "/bots", assistant);
    expect(made.statusCode, made.body).toBe(200);
    const bot = made.json().id as string;

    const shown = async (who: Who) => (await send(who, "GET", `/bots/${bot}`)).json().credential;
    expect(await shown("other")).toMatchObject({ id: account.id });
    expect(await shown("member")).toBeUndefined();
    const models = `/models?botId=${bot}&harness=codex&credentialId=${account.id}`;
    const preview = await send("other", "GET", models);
    expect(preview.json()).toMatchObject({ credentialId: account.id });
    expect(preview.json().providers[0].connection).toMatchObject({ accountId: account.id });
    expect((await send("member", "GET", models)).statusCode).toBe(400);

    const choose = (who: Who) =>
      send(who, "PATCH", `/bots/${bot}`, { ...assistant, credentialId: account.id });
    const saved = await choose("other");
    expect(saved.statusCode, saved.body).toBe(200);
    expect(store.managedBots.getManagedBot(bot)?.credentialId).toBe(account.id);
    const refused = await choose("member");
    expect([refused.statusCode, refused.json().error]).toEqual([
      400,
      "Choose a provider account that still exists.",
    ]);
  });
});

describe("which assistants a sign-in can serve", () => {
  const bot = (overrides: Partial<ManagedBotRecord>) =>
    ({
      id: "bot",
      name: "bot",
      description: "",
      instructions: "",
      harness: "codex",
      credentialId: "",
      model: "gpt",
      provider: "",
      ownerId: "two",
      ownerOsUser: "",
      shared: false,
      createdAt: 0,
      updatedAt: 0,
      ...overrides,
    }) as ManagedBotRecord;

  function policy(isolated = true) {
    const store = new Store(":memory:");
    signIn(store, origin, "one");
    signIn(store, origin, "two");
    const credential = (id: string, ownerId: string, account?: string) => {
      store.managedBots.upsertCredential({
        id,
        label: id,
        vendor: "openai",
        kind: "subscription",
        source: "cli_login",
        useHostHome: false,
        ownerId,
        allowedHarnesses: ["codex"],
      });
      if (account) store.managedBots.setLoginAccount(id, account);
    };
    credential("old", "two");
    credential("mine", "two", "wb-two");
    credential("shared", "one", "wildbots-shared");
    const launch = createLaunchPolicy({
      store,
      drivers: {},
      authRoot: mkdtempSync(join(tmpdir(), "account-policy-")),
      ...(isolated
        ? { sharedOsUser: accounts.shared, memberOsUsers: accounts.members }
        : { sharedOsUser: undefined, memberOsUsers: undefined }),
      fallbackCooldownMs: 0,
      clock: Date.now,
      extraEnvForBot: () => ({}),
    });
    return { store, launch };
  }

  it("runs a sign-in only in the account that holds it", () => {
    const { launch } = policy();
    expect(launch.credentialFor(bot({ credentialId: "mine" })).id).toBe("mine");
    expect(launch.credentialFor(bot({ credentialId: "shared", shared: true })).id).toBe("shared");
    expect(() => launch.credentialFor(bot({ credentialId: "old" }))).toThrow(
      "before assistants had their own accounts",
    );
    expect(() => launch.credentialFor(bot({ credentialId: "mine", shared: true }))).toThrow(
      "belongs to one person's assistants",
    );
  });

  it.each([
    ["one that used the server's own login", { source: "cli_login", useHostHome: true }, false],
    ["an older one naming no account", {}, false],
    ["an older one naming another member's account", { osUser: "wb-one" }, false],
    ["an older one naming the assistant's account", { osUser: "wb-two" }, true],
  ] as const)("treats %s as Settings does", (_, stored, usable) => {
    const { store, launch } = policy();
    store.managedBots.upsertCredential({
      id: "earlier",
      label: "earlier",
      vendor: "openai",
      kind: "subscription",
      ownerId: "two",
      allowedHarnesses: ["codex"],
      ...stored,
    });
    const assistant = bot({
      credentialId: "earlier",
      ownerOsUser: "osUser" in stored ? stored.osUser : "",
    });
    if (usable) expect(launch.credentialFor(assistant).id).toBe("earlier");
    else
      expect(() => launch.credentialFor(assistant)).toThrow(
        "osUser" in stored ? "belongs to one person's assistants" : "Sign in again in Settings",
      );
  });

  it("picks the sign-in that matches each assistant's account", () => {
    const { launch } = policy();
    const pick = (ownerId: string, shared: boolean) =>
      launch.pickCredential({ harness: "codex", ownerId, shared })?.id;
    expect(pick("two", false)).toBe("mine");
    // Signed in by another person, and in the shared account for exactly this.
    expect(pick("two", true)).toBe("shared");
    expect(pick("one", false)).toBeUndefined();
  });

  it("returns every sign-in to the server when isolation is turned off", () => {
    const { store, launch } = policy(false);
    const old = store.managedBots.getCredential("mine")!;
    const env = launch.resolveCredentialEnv(old, "codex");
    expect(env.osUser).toBeUndefined();
    expect(env.env?.CODEX_HOME).toContain("mine");
    expect(launch.credentialFor(bot({ credentialId: "old" })).id).toBe("old");
  });

  it("never points a CLI in another account back at the server's folders", () => {
    const { store } = policy();
    const env = resolveCredentialEnv(store.managedBots.getCredential("mine")!, "codex", {
      authRoot: "/nonexistent",
      secrets: store.secrets,
      loginAccount: (id) => store.managedBots.loginAccount(id),
    });
    expect(env).toMatchObject({ osUser: "wb-two" });
    expect(env.env).toBeUndefined();
    expect(env.unset).toContain("CODEX_HOME");
  });

  it("reads no login accounts on an install without isolation", () => {
    expect(loginAccounts({})).toBeUndefined();
    expect(loginAccounts({ memberOsUsers: {} })).toBeUndefined();
  });
});
