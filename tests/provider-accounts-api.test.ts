import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import type {
  HarnessAuthContext,
  HarnessAuthStatus,
  HarnessDriver,
} from "../src/server/harness/driver.js";
import { createProviderAccounts } from "../src/server/provider-accounts.js";
import { Store } from "../src/server/store.js";
import type { ManagedBotRecord } from "../src/shared/harness.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

const origin = "https://app.example.invalid";
const goodKey = "sk-synthetic-provider-key-7d4e";
const badKey = "sk-synthetic-rejected-key-0000";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

/** A Codex stand-in: a host login, isolated logins keyed by CODEX_HOME, device codes it settles on demand. */
function fakeCodex() {
  const signedIn = new Set<string>();
  const logins: { ctx: HarnessAuthContext; settle(status: HarnessAuthStatus): void }[] = [];
  const cancelled: number[] = [];
  let hostSignedIn = true;
  let gate: Promise<void> | undefined;
  const starts: HarnessAuthContext[] = [];
  const home = (ctx: HarnessAuthContext) => ctx.env?.CODEX_HOME ?? "host";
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
    invalidateModels: vi.fn(),
    openSession: async () => {
      throw new Error("Not used");
    },
    auth: {
      status: async (ctx) => {
        if (ctx.env?.OPENAI_API_KEY) return { state: "connected", accountLabel: "API key" };
        const where = home(ctx);
        return (where === "host" ? hostSignedIn : signedIn.has(where))
          ? {
              state: "connected",
              accountLabel: where === "host" ? "host@example.invalid" : "sam@example.invalid",
            }
          : { state: "signed_out", detail: "Not signed in." };
      },
      startLogin: async (ctx) => {
        starts.push(ctx);
        await gate;
        let settle!: (status: HarnessAuthStatus) => void;
        const completion = new Promise<HarnessAuthStatus>((resolve) => {
          settle = (status) => {
            if (status.state === "connected") signedIn.add(home(ctx));
            resolve(status);
          };
        });
        const index = logins.push({ ctx, settle }) - 1;
        return {
          kind: "device_code",
          url: "https://auth.openai.com/codex/device",
          userCode: "WILD-1234",
          completion,
          cancel: async () => {
            cancelled.push(index);
          },
        };
      },
      logout: async (ctx) => {
        signedIn.delete(home(ctx));
      },
      validateKey: async (key) =>
        key === badKey
          ? { state: "invalid", detail: "The provider rejected this API key." }
          : { state: "connected" },
    },
  };
  return {
    driver,
    logins,
    starts,
    cancelled,
    setHost: (value: boolean) => {
      hostSignedIn = value;
    },
    /** Holds every sign-in start until the returned release runs. */
    hold: () => {
      let release!: () => void;
      gate = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

async function setup({ withService = true } = {}) {
  let clock = 1_000_000;
  const workspaceRoot = mkdtempSync(join(tmpdir(), "provider-accounts-"));
  cleanups.push(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
    INTEGRATION_ADMINS: "one@example.invalid",
  });
  config.logLevel = "debug";
  const logs: string[] = [];
  const store = new Store(":memory:");
  const codex = fakeCodex();
  const changed: string[] = [];
  const service = createProviderAccounts({
    store,
    drivers: { codex: codex.driver },
    workspaceRoot,
    now: () => clock,
    flowTtlMs: 60_000,
    onChanged: (credential) => changed.push(credential.id),
  });
  const runtime = fakeRuntime({ listBots: async () => [], close: async () => {} });
  const { app } = await createApp(config, runtime, {
    store,
    background: false,
    logStream: { write: (line) => logs.push(line) },
    ...(withService ? { providerAccounts: service } : {}),
  });
  cleanups.push(() => app.close());
  return {
    app,
    store,
    codex,
    logs,
    changed,
    workspaceRoot,
    advance: (ms: number) => {
      clock += ms;
    },
    admin: signIn(store, origin, "one"),
    member: signIn(store, origin, "two"),
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;
const create = (s: Setup, headers: Record<string, string>, payload: object) =>
  s.app.inject({ method: "POST", url: "/api/provider-accounts", headers, payload });

function bot(id: string, overrides: Partial<ManagedBotRecord>): ManagedBotRecord {
  return {
    id,
    name: id,
    description: "",
    instructions: "",
    harness: "codex",
    model: "gpt-6-sol",
    provider: "openai",
    reasoning: "none",
    speed: "normal",
    ownerId: "one",
    ownerOsUser: "",
    shared: false,
    credentialId: null,
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

it("requires sign-in, same-origin CSRF on every write, and a service to answer", async () => {
  const s = await setup();
  expect((await s.app.inject("/api/provider-accounts")).statusCode).toBe(401);
  const payload = { harness: "codex", source: "stored_key", scope: "personal", apiKey: goodKey };
  expect(
    (await s.app.inject({ method: "POST", url: "/api/provider-accounts", payload })).statusCode,
  ).toBe(401);
  for (const headers of [
    { cookie: s.member.cookie, origin },
    { ...s.member, origin: "https://other.invalid" },
  ])
    expect((await create(s, headers, payload)).statusCode).toBe(403);
  expect(s.store.managedBots.listCredentials()).toEqual([]);

  const bare = await setup({ withService: false });
  const answer = await bare.app.inject({ url: "/api/provider-accounts", headers: bare.member });
  expect(answer.statusCode).toBe(409);
});

it("keeps API keys write-only: never in a response, an overview, a log line, or vault tools", async () => {
  const s = await setup();
  const created = await create(s, s.member, {
    harness: "codex",
    source: "stored_key",
    scope: "personal",
    apiKey: goodKey,
  });
  expect(created.statusCode).toBe(200);
  expect(created.json()).toMatchObject({
    account: {
      source: "stored_key",
      scope: "personal",
      mine: true,
      state: "connected",
      keyHint: "7d4e",
      canManage: true,
    },
  });
  const id = created.json().account.id as string;
  const overview = await s.app.inject({ url: "/api/provider-accounts", headers: s.member });
  const replaced = await s.app.inject({
    method: "PATCH",
    url: `/api/provider-accounts/${id}`,
    headers: s.member,
    payload: { apiKey: `${goodKey}-next` },
  });
  expect(replaced.json()).toMatchObject({ keyHint: "next" });
  // A malformed body carrying the key is refused without echoing it in the answer or the log.
  const malformed = await create(s, s.member, {
    harness: "codex",
    source: "stored_key",
    scope: "personal",
    apiKey: goodKey,
    token: goodKey,
  });
  expect(malformed.statusCode).toBe(400);
  // The app logs refusals and failures, never request bodies; whatever it wrote must not hold the key.
  for (const text of [created.body, overview.body, replaced.body, malformed.body, ...s.logs])
    expect(text).not.toContain(goodKey);
  // The vault stores it encrypted, in the owner's scope, under a name assistants cannot read.
  const raw = s.store.db.prepare("SELECT * FROM bot_secrets").all();
  expect(JSON.stringify(raw)).not.toContain(goodKey);
  expect(raw).toMatchObject([{ scope_kind: "owner", scope_id: "two", name: `provider_key:${id}` }]);
  expect(
    await s.store.secrets.listSecrets({ botId: "any", ownerId: "two", shared: false }),
  ).toEqual([]);

  // A key the provider rejects is refused before anything is stored.
  const rejected = await create(s, s.member, {
    harness: "codex",
    source: "stored_key",
    scope: "personal",
    apiKey: badKey,
  });
  expect(rejected.statusCode).toBe(400);
  expect(rejected.body).not.toContain(badKey);
  expect(s.store.managedBots.listCredentials()).toHaveLength(1);
});

it("hides another member's personal accounts and keeps household accounts to admins", async () => {
  const s = await setup();
  const mine = (
    await create(s, s.admin, {
      harness: "codex",
      source: "stored_key",
      scope: "personal",
      apiKey: goodKey,
    })
  ).json().account.id as string;
  const forbidden = await create(s, s.member, {
    harness: "codex",
    source: "stored_key",
    scope: "household",
    apiKey: goodKey,
  });
  expect(forbidden.statusCode).toBe(403);
  const household = (
    await create(s, s.admin, {
      harness: "codex",
      source: "stored_key",
      scope: "household",
      label: "Family OpenAI",
      apiKey: goodKey,
    })
  ).json().account.id as string;

  const seen = await s.app.inject({ url: "/api/provider-accounts", headers: s.member });
  expect(seen.json()).toMatchObject({
    canManageHousehold: false,
    accounts: [{ id: household, scope: "household", mine: false, canManage: false }],
  });
  expect(seen.json().accounts).toHaveLength(1);
  // Someone else's personal account reads as missing on every route.
  for (const [method, url] of [
    ["PATCH", `/api/provider-accounts/${mine}`],
    ["DELETE", `/api/provider-accounts/${mine}`],
    ["POST", `/api/provider-accounts/${mine}/check`],
    ["POST", `/api/provider-accounts/${mine}/sign-in`],
  ] as const) {
    const answer = await s.app.inject({
      method,
      url,
      headers: s.member,
      ...(method === "PATCH" ? { payload: { label: "Taken" } } : {}),
    });
    expect(answer.statusCode, `${method} ${url}`).toBe(404);
  }
  // A household account is visible to members, but only admins change it.
  expect(
    (
      await s.app.inject({
        method: "PATCH",
        url: `/api/provider-accounts/${household}`,
        headers: s.member,
        payload: { label: "Mine now" },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await s.app.inject({
        method: "DELETE",
        url: `/api/provider-accounts/${household}`,
        headers: s.member,
      })
    ).statusCode,
  ).toBe(403);
  expect(s.store.managedBots.getCredential(household)?.label).toBe("Family OpenAI");
});

it("refuses to delete an account in use, naming only the assistants this person sees", async () => {
  const s = await setup();
  const id = (
    await create(s, s.admin, {
      harness: "codex",
      source: "stored_key",
      scope: "household",
      apiKey: goodKey,
    })
  ).json().account.id as string;
  s.store.managedBots.upsertManagedBot(
    bot("family", { name: "Family", shared: true, credentialId: id }),
  );
  s.store.managedBots.upsertManagedBot(
    bot("secret", { name: "Secret", ownerId: "two", credentialId: id }),
  );
  const refused = await s.app.inject({
    method: "DELETE",
    url: `/api/provider-accounts/${id}`,
    headers: s.admin,
  });
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error).toBe(
    "Move Family, 1 other assistant to another account before deleting this one.",
  );
  expect(refused.body).not.toContain("Secret");
  s.store.managedBots.deleteManagedBot("family");
  s.store.managedBots.deleteManagedBot("secret");
  const deleted = await s.app.inject({
    method: "DELETE",
    url: `/api/provider-accounts/${id}`,
    headers: s.admin,
  });
  expect(deleted.json()).toEqual({ ok: true });
  expect(s.store.db.prepare("SELECT count(*) AS n FROM bot_secrets").get()).toEqual({ n: 0 });
});

it("signs in through a device code that only its starter can watch, one pending flow per account", async () => {
  const s = await setup();
  const created = await create(s, s.member, {
    harness: "codex",
    source: "cli_login",
    scope: "personal",
  });
  const { account, flow } = created.json();
  expect(account).toMatchObject({ source: "cli_login", useHostHome: false, state: "signed_out" });
  expect(flow).toMatchObject({
    kind: "device_code",
    status: "pending",
    url: "https://auth.openai.com/codex/device",
    userCode: "WILD-1234",
    accountId: account.id,
  });
  // 32 random bytes as base64url.
  expect(flow.flowId).toMatch(/^[A-Za-z0-9_-]{43}$/);
  // The login runs in this account's private Codex home, outside every workspace.
  const home = join(s.workspaceRoot, "auth", account.id, "codex");
  expect(s.codex.logins[0].ctx.env).toEqual({ CODEX_HOME: home });
  expect(s.codex.logins[0].ctx.unsetEnv).toEqual([
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "OPENAI_BASE_URL",
    "CODEX_HOME",
  ]);
  expect(existsSync(home)).toBe(true);

  const again = await s.app.inject({
    method: "POST",
    url: `/api/provider-accounts/${account.id}/sign-in`,
    headers: s.member,
  });
  expect(again.json().flowId).toBe(flow.flowId);
  expect(s.codex.logins).toHaveLength(1);
  const url = `/api/provider-accounts/flows/${flow.flowId}`;
  expect((await s.app.inject({ url, headers: s.admin })).statusCode).toBe(404);
  expect((await s.app.inject({ method: "DELETE", url, headers: s.admin })).statusCode).toBe(404);

  s.codex.logins[0].settle({ state: "connected", accountLabel: "sam@example.invalid" });
  await vi.waitFor(async () =>
    expect((await s.app.inject({ url, headers: s.member })).json()).toMatchObject({
      status: "approved",
    }),
  );
  expect(s.store.managedBots.getCredential(account.id)).toMatchObject({
    lastState: "connected",
    accountLabel: "sam@example.invalid",
  });
  expect(s.changed).toContain(account.id);

  // Signing out clears the private home; the host's own login is never signed out from here.
  const out = await s.app.inject({
    method: "POST",
    url: `/api/provider-accounts/${account.id}/sign-out`,
    headers: s.member,
  });
  expect(out.json()).toMatchObject({ state: "signed_out" });
  expect(existsSync(join(s.workspaceRoot, "auth", account.id))).toBe(false);
});

it("starts one vendor login when two sign-in requests race for the same account", async () => {
  const s = await setup();
  s.codex.setHost(false);
  const created = await create(s, s.admin, {
    harness: "codex",
    source: "cli_login",
    scope: "personal",
    useHostHome: true,
  });
  const { account, flow } = created.json();
  // The host CLI is signed out, so connecting it starts a sign-in against the host login.
  expect(account).toMatchObject({ useHostHome: true, state: "signed_out" });
  expect(s.codex.logins[0].ctx.env).toBeUndefined();
  await s.app.inject({
    method: "DELETE",
    url: `/api/provider-accounts/flows/${flow.flowId}`,
    headers: s.admin,
  });
  const release = s.codex.hold();
  const request = () =>
    s.app.inject({
      method: "POST",
      url: `/api/provider-accounts/${account.id}/sign-in`,
      headers: s.admin,
    });
  const racing = Promise.all([request(), request()]);
  // Both requests arrive while the first vendor call is still in flight.
  await vi.waitFor(() => expect(s.codex.starts).toHaveLength(2));
  const answers = await Promise.race([
    racing,
    new Promise<undefined>((resolve) => setTimeout(resolve, 50)),
  ]);
  expect(answers).toBeUndefined();
  release();
  expect((await racing).map(({ statusCode }) => statusCode).sort((a, b) => a - b)).toEqual([
    200, 409,
  ]);
  expect(s.codex.starts).toHaveLength(2);
});

it("expires a pending sign-in after its TTL and cancels it with the vendor", async () => {
  const s = await setup();
  const { flow } = (
    await create(s, s.member, { harness: "codex", source: "cli_login", scope: "personal" })
  ).json();
  const url = `/api/provider-accounts/flows/${flow.flowId}`;
  s.advance(59_999);
  expect((await s.app.inject({ url, headers: s.member })).json()).toMatchObject({
    status: "pending",
  });
  s.advance(1);
  expect((await s.app.inject({ url, headers: s.member })).json()).toMatchObject({
    status: "expired",
  });
  expect(s.codex.cancelled).toEqual([0]);
  // An expired flow stays readable briefly, then goes.
  s.advance(5 * 60_000);
  expect((await s.app.inject({ url, headers: s.member })).statusCode).toBe(404);

  const second = (
    await s.app.inject({
      method: "POST",
      url: `/api/provider-accounts/${flow.accountId}/sign-in`,
      headers: s.member,
    })
  ).json();
  const cancelled = await s.app.inject({
    method: "DELETE",
    url: `/api/provider-accounts/flows/${second.flowId}`,
    headers: s.member,
  });
  expect(cancelled.json()).toMatchObject({ status: "cancelled" });
  expect(s.codex.cancelled).toEqual([0, 1]);
});

it("connects the host's existing CLI login in one step for admins, keeps it hidden from members, and refuses to sign it out", async () => {
  const s = await setup();
  // Non-admins neither see host CLI login metadata nor may attach to the host's CLI login.
  const memberOverview = await s.app.inject({ url: "/api/provider-accounts", headers: s.member });
  expect(memberOverview.json().methods).toEqual([
    {
      harness: "codex",
      displayName: "Codex",
      vendor: "openai",
      cliAvailable: true,
      cliVersion: "0.171.0",
      sources: ["cli_login", "stored_key", "host_env"],
      defaultEnvVar: "OPENAI_API_KEY",
    },
  ]);
  expect(
    (
      await create(s, s.member, {
        harness: "codex",
        source: "cli_login",
        scope: "personal",
        useHostHome: true,
      })
    ).statusCode,
  ).toBe(403);
  const overview = await s.app.inject({ url: "/api/provider-accounts", headers: s.admin });
  expect(overview.json().methods).toEqual([
    {
      harness: "codex",
      displayName: "Codex",
      vendor: "openai",
      cliAvailable: true,
      cliVersion: "0.171.0",
      sources: ["cli_login", "stored_key", "host_env"],
      defaultEnvVar: "OPENAI_API_KEY",
      hostLoginDetected: true,
      hostLoginLabel: "host@example.invalid",
    },
  ]);
  const created = await create(s, s.admin, {
    harness: "codex",
    source: "cli_login",
    scope: "personal",
    useHostHome: true,
  });
  expect(created.json()).toEqual({
    account: expect.objectContaining({
      useHostHome: true,
      state: "connected",
      accountLabel: "host@example.invalid",
    }),
  });
  expect(s.codex.logins).toEqual([]);
  const out = await s.app.inject({
    method: "POST",
    url: `/api/provider-accounts/${created.json().account.id}/sign-out`,
    headers: s.admin,
  });
  expect(out.statusCode).toBe(409);
  const shared = await create(s, s.admin, {
    harness: "codex",
    source: "cli_login",
    scope: "household",
  });
  expect(shared.statusCode).toBe(400);
  expect(shared.json().error).toContain("A CLI sign-in belongs to one person.");
});

it("lets only admins point at a server key variable that looks like a key and is not reserved", async () => {
  const s = await setup();
  vi.stubEnv("HOUSE_OPENAI_API_KEY", goodKey);
  const payload = { harness: "codex", source: "host_env", scope: "household" };
  expect(
    (await create(s, s.member, { ...payload, envVar: "HOUSE_OPENAI_API_KEY" })).statusCode,
  ).toBe(403);
  expect(
    (await create(s, s.member, { ...payload, scope: "personal", envVar: "HOUSE_OPENAI_API_KEY" }))
      .statusCode,
  ).toBe(403);
  for (const envVar of [
    "PATH",
    "OPENAI_ORG",
    "WILDBOTS_API_KEY",
    "VAPID_TOKEN",
    "GITHUB_TOKEN",
    "ANTHROPIC_API_KEY",
    "bad-name_API_KEY",
  ])
    expect((await create(s, s.admin, { ...payload, envVar })).statusCode, envVar).toBe(400);
  const created = await create(s, s.admin, { ...payload, envVar: "HOUSE_OPENAI_API_KEY" });
  expect(created.json().account).toMatchObject({
    source: "host_env",
    envVar: "HOUSE_OPENAI_API_KEY",
    state: "connected",
  });
  expect(created.body).not.toContain(goodKey);
  // A variable the server does not set is accepted but reads as unavailable.
  const missing = await create(s, s.admin, { ...payload, envVar: "ABSENT_OPENAI_API_KEY" });
  expect(missing.json().account).toMatchObject({ state: "unavailable" });
});

it("does not evict a newer in-flight probe when a superseded probe rejects late", async () => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "provider-accounts-race-"));
  cleanups.push(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  const store = new Store(":memory:");
  cleanups.push(() => store.close());

  const probes: Array<{
    resolve: (result: { available: boolean; version?: string }) => void;
    reject: (error: Error) => void;
  }> = [];
  const codex = fakeCodex();
  codex.driver.probe = vi.fn(
    () =>
      new Promise<{ available: boolean; version?: string }>((resolve, reject) => {
        probes.push({ resolve, reject });
      }),
  );

  const service = createProviderAccounts({
    store,
    drivers: { codex: codex.driver },
    workspaceRoot,
    now: () => 1_000_000,
    probeTtlMs: 60_000,
    probeTimeoutMs: 5_000,
  });
  const actor = { userId: "one", canManageHousehold: false };

  // First overview starts probe #1.
  const firstOverview = service.listOverview(actor);
  await vi.waitFor(() => expect(probes).toHaveLength(1));

  // An explicit refresh supersedes probe #1 with probe #2 while probe #1 is still in flight.
  const secondOverview = service.listOverview(actor, { refresh: true });
  await vi.waitFor(() => expect(probes).toHaveLength(2));

  // Probe #1 rejects late; it must not evict probe #2 from the cache.
  probes[0]!.reject(new Error("stale probe failed"));
  await firstOverview;

  // A third overview must coalesce onto in-flight probe #2 instead of starting probe #3.
  const thirdOverview = service.listOverview(actor);
  await Promise.resolve();
  expect(probes).toHaveLength(2);

  probes[1]!.resolve({ available: true, version: "0.172.0" });
  const [second, third] = await Promise.all([secondOverview, thirdOverview]);
  expect(second.methods[0]).toMatchObject({ cliAvailable: true, cliVersion: "0.172.0" });
  expect(third.methods[0]).toMatchObject({ cliAvailable: true, cliVersion: "0.172.0" });
  expect(probes).toHaveLength(2);
});
