import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { installAuth } from "../../src/server/auth.js";
import { loadConfig } from "../../src/server/config.js";
import {
  ISOLATED_HOME_SUBDIR,
  ISOLATED_HOME_VARIABLE,
  isolatedAuthHome,
  resolveCredentialEnv,
} from "../../src/server/credential-env.js";
import { defaultAntigravityProfileDir } from "../../src/server/harness/antigravity-driver.js";
import {
  recordAntigravityQuotaHit,
  resetAntigravityQuotaHit,
} from "../../src/server/harness/antigravity-outcome.js";
import {
  checkVendorKey,
  type HarnessAuthContext,
  type HarnessAuthStatus,
  type HarnessDriver,
} from "../../src/server/harness/driver.js";
import { createNativeIntegrationsHandler } from "../../src/server/harness/native-integrations.js";
import { createPiDriver } from "../../src/server/harness/pi-driver.js";
import { errorHandler } from "../../src/server/http-error.js";
import { installProviderAccountRoutes } from "../../src/server/provider-account-routes.js";
import { createProviderAccounts } from "../../src/server/provider-accounts.js";
import { inferVendorFromEnvVar } from "../../src/server/provider-methods.js";
import { probeNativeAccountUsage } from "../../src/server/provider-usage.js";
import { Store } from "../../src/server/store.js";
import type { ManagedBotRecord, NATIVE_HARNESS_KINDS } from "../../src/shared/harness.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

const origin = "https://app.example.invalid";
const goodKey = "sk-synthetic-provider-key-7d4e";
const badKey = "sk-synthetic-rejected-key-0000";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  resetAntigravityQuotaHit();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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

it("returns 409 when no provider account service is configured", async () => {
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
  // Replacing with an 8-11 character key (too short for a hint) clears the prior keyHint.
  const shortReplaced = await s.app.inject({
    method: "PATCH",
    url: `/api/provider-accounts/${id}`,
    headers: s.member,
    payload: { apiKey: "sk-short99" },
  });
  expect(shortReplaced.statusCode).toBe(200);
  expect(shortReplaced.json<{ keyHint?: string }>().keyHint).toBeUndefined();
  // Restore the long key so subsequent assertions in this test see the expected state.
  const restored = await s.app.inject({
    method: "PATCH",
    url: `/api/provider-accounts/${id}`,
    headers: s.member,
    payload: { apiKey: `${goodKey}-next` },
  });
  expect(restored.statusCode).toBe(200);
  expect(restored.json()).toMatchObject({ keyHint: "next" });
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
  expect(s.codex.logins[0]!.ctx.env).toEqual({ CODEX_HOME: home });
  expect(s.codex.logins[0]!.ctx.unsetEnv).toEqual([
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

  s.codex.logins[0]!.settle({ state: "connected", accountLabel: "sam@example.invalid" });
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
  expect(s.codex.logins[0]!.ctx.env).toBeUndefined();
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

function makeProviderDriver(
  id: (typeof NATIVE_HARNESS_KINDS)[number],
  overrides: Partial<HarnessDriver> = {},
): HarnessDriver {
  return {
    id,
    displayName: id,
    capabilities: {
      nativeSteering: false,
      resumable: false,
      supportsMcp: false,
      supportsImages: true,
      supportsReasoning: false,
      supportsSpeed: false,
    },
    probe: async () => ({ available: true, version: "1.0.0" }),
    listModels: async () => [],
    openSession: async () => {
      throw new Error("Not used");
    },
    ...overrides,
  };
}

function makeProviderTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it("infers Pi host_env vendor from envVar and never clobbers DEEPSEEK_API_KEY into OPENROUTER_API_KEY", async () => {
  expect(inferVendorFromEnvVar("OPENAI_API_KEY")).toBe("openai");
  expect(inferVendorFromEnvVar("HOUSE_CODEX_API_KEY")).toBe("openai");
  expect(inferVendorFromEnvVar("ANTHROPIC_API_KEY")).toBe("anthropic");
  expect(inferVendorFromEnvVar("GEMINI_API_KEY")).toBe("google");
  expect(inferVendorFromEnvVar("GOOGLE_API_KEY")).toBe("google");
  expect(inferVendorFromEnvVar("XAI_API_KEY")).toBe("xai");
  expect(inferVendorFromEnvVar("OPENROUTER_API_KEY")).toBe("openrouter");
  expect(inferVendorFromEnvVar("DEEPSEEK_API_KEY")).toBe("custom");
  expect(inferVendorFromEnvVar("GROQ_API_KEY")).toBe("custom");

  vi.stubEnv("DEEPSEEK_API_KEY", "sk-deepseek-synthetic-key-1234");
  vi.stubEnv("OPENAI_API_KEY", "sk-openai-synthetic-key-5678");

  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const authRoot = makeProviderTempDir("pi-host-env-");
  const piDriver = makeProviderDriver("pi", {
    auth: {
      validateKey: async (_key, _signal, vendor) => ({
        state: "connected",
        accountLabel: `validated:${vendor}`,
      }),
    },
  });
  const service = createProviderAccounts({
    store,
    drivers: { pi: piDriver },
    workspaceRoot: authRoot,
  });
  const admin = { userId: "admin", canManageHousehold: true };

  const deepseek = await service.createAccount(admin, {
    harness: "pi",
    source: "host_env",
    scope: "household",
    envVar: "DEEPSEEK_API_KEY",
  });
  expect(deepseek.account.vendor).toBe("custom");
  expect(deepseek.account.envVar).toBe("DEEPSEEK_API_KEY");
  const deepseekCred = store.managedBots.getCredential(deepseek.account.id)!;
  expect(resolveCredentialEnv(deepseekCred, "pi", { authRoot, secrets: store.secrets })).toEqual({
    env: { DEEPSEEK_API_KEY: "sk-deepseek-synthetic-key-1234" },
    unset: [],
  });

  const openai = await service.createAccount(admin, {
    harness: "pi",
    source: "host_env",
    scope: "household",
    envVar: "OPENAI_API_KEY",
  });
  expect(openai.account.vendor).toBe("openai");
  expect(openai.account.accountLabel).toBe("validated:openai");
  const openaiCred = store.managedBots.getCredential(openai.account.id)!;
  expect(resolveCredentialEnv(openaiCred, "pi", { authRoot, secrets: store.secrets })).toEqual({
    env: { OPENAI_API_KEY: "sk-openai-synthetic-key-5678" },
    unset: [],
  });

  expect(
    resolveCredentialEnv(
      {
        ...deepseekCred,
        vendor: "openrouter",
        envVar: "DEEPSEEK_API_KEY",
      },
      "pi",
      { authRoot, secrets: store.secrets },
    ),
  ).toEqual({
    env: { DEEPSEEK_API_KEY: "sk-deepseek-synthetic-key-1234" },
    unset: [],
  });

  vi.stubEnv("HOUSEHOLD_OPENROUTER_API_KEY", "sk-or-prefixed-12345");
  expect(
    resolveCredentialEnv(
      {
        ...deepseekCred,
        vendor: "openrouter",
        envVar: "HOUSEHOLD_OPENROUTER_API_KEY",
      },
      "pi",
      { authRoot, secrets: store.secrets },
    ),
  ).toEqual({
    env: { OPENROUTER_API_KEY: "sk-or-prefixed-12345" },
    unset: [],
  });

  vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-legacy-12345");
  store.managedBots.upsertCredential({
    id: "acct_pi_legacy_ant",
    label: "Legacy Pi Anthropic",
    vendor: "openrouter",
    kind: "api_key",
    source: "host_env",
    envVar: "ANTHROPIC_API_KEY",
    allowedHarnesses: ["pi"],
  });
  store.managedBots.upsertCredential({
    id: "acct_pi_legacy_ds",
    label: "Legacy Pi DeepSeek",
    vendor: "openrouter",
    kind: "api_key",
    source: "host_env",
    envVar: "DEEPSEEK_API_KEY",
    allowedHarnesses: ["pi"],
  });
  const checkedAnt = await service.checkAccount(admin, "acct_pi_legacy_ant");
  expect(checkedAnt.state).toBe("connected");
  expect(checkedAnt.accountLabel).toBe("validated:anthropic");
  const checkedDs = await service.checkAccount(admin, "acct_pi_legacy_ds");
  expect(checkedDs.state).toBe("connected");
});

it("rejects isolated Antigravity CLI creation (no startLogin), isolates legacy rows under GEMINI_HOME, and shares defaultAntigravityProfileDir", async () => {
  expect(ISOLATED_HOME_VARIABLE.antigravity).toBe("GEMINI_HOME");
  expect(ISOLATED_HOME_SUBDIR).toEqual({
    codex: "codex",
    "claude-code": "claude",
    antigravity: "antigravity",
  });

  const authRoot = makeProviderTempDir("agy-auth-root-");
  const store = new Store(":memory:");
  cleanups.push(() => store.close());

  const agyService = createProviderAccounts({
    store,
    workspaceRoot: authRoot,
    drivers: {
      antigravity: makeProviderDriver("antigravity", { displayName: "Antigravity" }),
    },
  });
  await expect(
    agyService.createAccount(
      { userId: "ada", canManageHousehold: false },
      { harness: "antigravity", source: "cli_login", scope: "personal", useHostHome: false },
    ),
  ).rejects.toThrow(/server's own login/i);

  const agyHome = isolatedAuthHome(authRoot, "acct_agy1", "antigravity");
  expect(agyHome).toBe(join(authRoot, "acct_agy1", "antigravity"));
  expect(() => isolatedAuthHome(authRoot, "acct_pi1", "pi")).toThrow(/not supported/);

  const resolved = resolveCredentialEnv(
    {
      id: "acct_agy1",
      label: "Antigravity",
      vendor: "google",
      kind: "subscription",
      source: "cli_login",
      useHostHome: false,
      allowedHarnesses: ["antigravity"],
      createdAt: 1,
      updatedAt: 1,
    },
    "antigravity",
    { authRoot, secrets: store.secrets },
  );
  expect(resolved).toEqual({
    env: { GEMINI_HOME: agyHome },
    unset: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_HOME"],
  });

  expect(
    defaultAntigravityProfileDir({
      GEMINI_HOME: "/custom/gemini-home",
      WILDBOTS_ANTIGRAVITY_GEMINI_DIR: "/explicit/wildbots-agy",
    }),
  ).toBe("/explicit/wildbots-agy");
  expect(
    defaultAntigravityProfileDir({
      GEMINI_HOME: "/custom/gemini-home",
    }),
  ).toBe("/custom/gemini-home");

  vi.stubEnv("WILDBOTS_ANTIGRAVITY_GEMINI_DIR", "/tmp/shared-agy-profile");
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  recordAntigravityQuotaHit(
    "/tmp/shared-agy-profile",
    { resetAt: "2026-12-08T12:30:00.000Z", message: "quota" },
    now,
  );
  const usage = await probeNativeAccountUsage(
    { harness: "antigravity", vendor: "google", source: "cli_login" },
    { now: () => now + 1_000, agyCommand: "/nonexistent/agy" },
  );
  expect(usage.windows).toHaveLength(1);
  expect(usage.windows[0]?.resetsAt).toBe("2026-12-08T12:30:00.000Z");
});

it("shares VENDOR_KEY_PROBES across pi-driver validateKey, checkVendorKey, and native-integrations", async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, headers });
    if (headers.Authorization === "Bearer bad-key") {
      return new Response("Unauthorized", { status: 401 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchStub);

  const pi = createPiDriver();

  await expect(pi.auth!.validateKey!("sk-or-good-key")).resolves.toEqual({
    state: "connected",
  });
  await expect(pi.auth!.validateKey!("bad-key")).resolves.toMatchObject({
    state: "invalid",
  });
  await expect(pi.auth!.validateKey!("sk-openai-good-key", undefined, "openai")).resolves.toEqual({
    state: "connected",
  });
  await expect(pi.auth!.validateKey!("sk-custom-key", undefined, "custom")).resolves.toEqual({
    state: "connected",
  });

  expect(calls).toEqual([
    {
      url: "https://openrouter.ai/api/v1/auth/key",
      headers: { Authorization: "Bearer sk-or-good-key" },
    },
    {
      url: "https://openrouter.ai/api/v1/auth/key",
      headers: { Authorization: "Bearer bad-key" },
    },
    {
      url: "https://api.openai.com/v1/models",
      headers: { Authorization: "Bearer sk-openai-good-key" },
    },
  ]);

  await expect(
    checkVendorKey("anthropic", "sk-ant-key", undefined, fetchStub as unknown as typeof fetch),
  ).resolves.toEqual({ state: "connected" });
  expect(calls.at(-1)).toEqual({
    url: "https://api.anthropic.com/v1/models",
    headers: { "x-api-key": "sk-ant-key", "anthropic-version": "2023-06-01" },
  });

  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const bot: ManagedBotRecord = {
    id: "alpha",
    name: "Alpha",
    description: "",
    instructions: "",
    harness: "pi",
    model: "test",
    provider: "openrouter",
    reasoning: "",
    speed: "",
    ownerId: "ada",
    ownerOsUser: "",
    shared: true,
    credentialId: null,
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const integrations = createNativeIntegrationsHandler({
    store,
    requireBot: () => bot,
    env: { OPENROUTER_API_KEY: "sk-or-integration-key" },
    fetchImpl: fetchStub,
  });
  const catalog = (await integrations.handle({
    operation: "list",
    profile: "alpha",
    refresh: true,
    canManageHousehold: true,
  })) as { connections: Array<{ id: string; status: string; detail: string }> };
  const openrouterConn = catalog.connections.find((c) => c.id === "key:openrouter");
  expect(openrouterConn?.status).toBe("connected");
  expect(calls.some((c) => c.url === "https://openrouter.ai/api/v1/auth/key")).toBe(true);
});

it("aligns apiKey length/whitespace and envVar pattern validation between route schema and service", async () => {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const workspaceRoot = makeProviderTempDir("provider-routes-validation-");
  const routeOrigin = "https://app.example.test";
  const service = createProviderAccounts({
    store,
    drivers: { codex: makeProviderDriver("codex") },
    workspaceRoot,
  });
  const app = Fastify();
  cleanups.push(() => app.close());
  await app.register(cookie);
  await installAuth(
    app,
    store,
    loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: routeOrigin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture",
      HOUSEHOLD_EMAILS: "admin@example.test",
    }),
  );
  app.setErrorHandler(errorHandler({ production: true }));
  installProviderAccountRoutes(app, {
    service,
    canManageHousehold: () => true,
  });
  const adminHeaders = signIn(store, routeOrigin, "admin", { email: "admin@example.test" });

  for (const badApiKey of ["short", "sk-1234 5678", "x".repeat(4097)]) {
    const res = await app.inject({
      method: "POST",
      url: "/api/provider-accounts",
      headers: adminHeaders,
      payload: {
        harness: "codex",
        source: "stored_key",
        scope: "personal",
        apiKey: badApiKey,
      },
    });
    expect(res.statusCode, `route rejects ${badApiKey.slice(0, 16)}`).toBe(400);
    await expect(
      service.createAccount(
        { userId: "admin", canManageHousehold: true },
        {
          harness: "codex",
          source: "stored_key",
          scope: "personal",
          apiKey: badApiKey,
        },
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  }

  for (const badEnvVar of ["123_OPENAI_API_KEY", "bad-name_API_KEY", "OPENAI API KEY"]) {
    const res = await app.inject({
      method: "POST",
      url: "/api/provider-accounts",
      headers: adminHeaders,
      payload: {
        harness: "codex",
        source: "host_env",
        scope: "household",
        envVar: badEnvVar,
      },
    });
    expect(res.statusCode, `route rejects envVar ${badEnvVar}`).toBe(400);
  }

  const trimmedRes = await app.inject({
    method: "POST",
    url: "/api/provider-accounts",
    headers: adminHeaders,
    payload: {
      harness: "codex",
      source: "stored_key",
      scope: "personal",
      apiKey: "  sk-valid-trimmed-key-9999  ",
    },
  });
  expect(trimmedRes.statusCode).toBe(200);
  expect(trimmedRes.json().account.keyHint).toBe("9999");
});
