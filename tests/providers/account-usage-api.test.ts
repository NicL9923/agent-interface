import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { afterEach, expect, it, vi } from "vitest";
import { installAuth } from "../../src/server/auth.js";
import { Store } from "../../src/server/store.js";
import { loadConfig } from "../../src/server/config.js";
import {
  installAccountUsageRoutes,
  USAGE_HELD_MS,
  USAGE_KEPT_MS,
  USAGE_REFRESH_MS,
} from "../../src/server/account-usage.js";
import { errorHandler } from "../../src/server/http-error.js";
import type { ProviderAccountsService } from "../../src/server/provider-accounts.js";
import type {
  ProviderUsageAccountTarget,
  ProviderUsageProbeResult,
} from "../../src/server/provider-usage.js";
import type { UsageAccount } from "../../src/shared/account-usage.js";
import { botFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

const window = (
  label: string,
  usedPercent: number | null,
  scope: "account" | "model" = "account",
) => ({ label, usedPercent, resetsAt: "2026-11-08T17:00:00Z", detail: null, scope });

async function setup(
  options: {
    probes?: Record<string, ProviderUsageProbeResult | Error | Promise<ProviderUsageProbeResult>>;
  } = {},
) {
  let clock = Date.parse("2026-11-08T12:00:00Z");
  const probes: Record<
    string,
    ProviderUsageProbeResult | Error | Promise<ProviderUsageProbeResult>
  > = {
    "cred-codex": {
      plan: "Pro",
      windows: [window("Session", 40), window("Weekly", 95)],
      details: [],
      unavailableReason: null,
      bankedResets: 2,
    },
    "cred-claude": {
      plan: "Max",
      windows: [window("Current week", 85), window("Opus week", 99, "model")],
      details: [],
      unavailableReason: null,
      bankedResets: 0,
    },
    "cred-private": {
      plan: "Pro",
      windows: [window("Current week", 20)],
      details: [],
      unavailableReason: null,
      bankedResets: 0,
    },
    ...options.probes,
  };

  const probeCalls: string[] = [];
  const probeNativeUsage = vi.fn(async (target: ProviderUsageAccountTarget) => {
    const id = target.env?.TEST_ACCOUNT_ID ?? target.harness;
    probeCalls.push(id);
    const result = probes[id];
    if (result === undefined) throw new Error(`No usage probe configured for ${id}`);
    if (result instanceof Error) throw result;
    return await result;
  });

  const store = new Store(":memory:");
  store.managedBots.upsertCredential({
    id: "cred-codex",
    label: "Household ChatGPT",
    kind: "subscription",
    vendor: "openai",
    ownerId: "one",
    allowedHarnesses: ["codex"],
    source: "cli_login",
    osUser: "codex-shared",
  });
  store.managedBots.upsertCredential({
    id: "cred-claude",
    label: "Household Claude",
    kind: "subscription",
    vendor: "anthropic",
    ownerId: "one",
    allowedHarnesses: ["claude-code"],
    source: "cli_login",
    osUser: "claude-shared",
  });
  store.managedBots.upsertCredential({
    id: "cred-private",
    label: "Two's Claude",
    kind: "subscription",
    vendor: "anthropic",
    ownerId: "two",
    allowedHarnesses: ["claude-code"],
    source: "cli_login",
    osUser: "two-claude",
  });

  const addBot = (
    id: string,
    name: string,
    harness: "codex" | "claude-code",
    credentialId: string,
    shared: boolean,
    ownerId = "",
  ) =>
    store.managedBots.upsertManagedBot({
      id,
      name,
      description: "",
      instructions: "",
      harness,
      model: "test",
      provider: harness === "codex" ? "openai" : "anthropic",
      reasoning: "",
      speed: "",
      ownerId,
      ownerOsUser: store.managedBots.getCredential(credentialId)?.osUser ?? "",
      shared,
      credentialId,
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
      createdAt: 1,
      updatedAt: 1,
    });

  addBot("ranch", "Ranch", "codex", "cred-codex", true);
  addBot("garden", "Garden", "codex", "cred-codex", true);
  addBot("helper", "Helper", "claude-code", "cred-claude", true);
  addBot("private", "Private", "claude-code", "cred-private", false, "two");

  const providerAccounts = {
    listOverview: async (actor: { userId: string }) => ({
      canManageHousehold: false,
      accounts: [
        {
          id: "cred-codex",
          label: "Household ChatGPT",
          vendor: "openai",
          kind: "subscription",
          source: "cli_login",
          harnesses: ["codex"],
          state: "connected",
          scope: "household",
        },
        {
          id: "cred-claude",
          label: "Household Claude",
          vendor: "anthropic",
          kind: "subscription",
          source: "cli_login",
          harnesses: ["claude-code"],
          state: "connected",
          scope: "household",
        },
        ...(actor.userId === "two"
          ? [
              {
                id: "cred-private",
                label: "Two's Claude",
                vendor: "anthropic",
                kind: "subscription",
                source: "cli_login",
                harnesses: ["claude-code"],
                state: "connected",
                scope: "personal",
                ownerId: "two",
              },
            ]
          : []),
      ],
    }),
    resolveUsageTarget: (_actor: unknown, credentialId: string) => {
      const cred = store.managedBots.getCredential(credentialId);
      if (!cred) return undefined;
      return {
        harness: cred.allowedHarnesses[0]!,
        vendor: cred.vendor,
        source: cred.source ?? "cli_login",
        env: { TEST_ACCOUNT_ID: cred.id },
      } satisfies ProviderUsageAccountTarget;
    },
  } as unknown as ProviderAccountsService;

  const runtime = fakeRuntime({
    listBots: async () => [
      botFixture({ id: "ranch", name: "Ranch" }),
      botFixture({ id: "garden", name: "Garden" }),
      botFixture({ id: "helper", name: "Helper" }),
      botFixture({ id: "private", name: "Private", shared: false, ownerId: "two" }),
    ],
  });

  const origin = "https://usage.example.test";
  /** The route as a server starts it over `store`: a second call is a restart that keeps the database. */
  const start = async () => {
    const app = Fastify();
    if (!apps.length) app.addHook("onClose", async () => store.close());
    apps.push(app);
    await app.register(cookie);
    await installAuth(
      app,
      store,
      loadConfig({
        NODE_ENV: "production",
        APP_ORIGIN: origin,
        APP_DATABASE: ":memory:",
        GOOGLE_CLIENT_ID: "fixture",
        HOUSEHOLD_EMAILS: "one@example.test,two@example.test",
      }),
    );
    app.setErrorHandler(errorHandler({ production: true }));
    await installAccountUsageRoutes(app, runtime, store, {
      now: () => clock,
      providerAccounts,
      probeNativeUsage,
    });
    return app;
  };
  let app = await start();
  const headers = signIn(store, origin, "one", { email: "one@example.test", csrf: "csrf" });
  const owner = signIn(store, origin, "two", { email: "two@example.test", csrf: "csrf-two" });
  const get = async (query = "", as = headers) =>
    app.inject({ url: `/api/usage/accounts${query}`, headers: as });

  return {
    get app() {
      return app;
    },
    get,
    headers,
    owner,
    probes,
    probeCalls,
    store,
    advance: (ms: number) => {
      clock += ms;
    },
    restart: async () => {
      app = await start();
    },
  };
}

it("lists visible provider accounts ordered by tightest account-wide limit and hides private accounts", async () => {
  const s = await setup();
  const response = await s.get();
  expect(response.statusCode).toBe(200);
  const { accounts, unavailableBots } = response.json<{
    accounts: UsageAccount[];
    unavailableBots: string[];
  }>();
  expect(unavailableBots).toEqual([]);
  // Codex is at 95% weekly, Claude's account-wide week is 85% (Opus 99% is model-scoped).
  expect(accounts.map((row) => [row.provider, row.botIds, row.bankedResets])).toEqual([
    ["openai-codex", ["garden", "ranch"], 2],
    ["anthropic", ["helper"], 0],
  ]);
  // Owner "two" sees their private account as well.
  const own = (await s.get("", s.owner)).json<{ accounts: UsageAccount[] }>();
  expect(own.accounts.find((row) => row.botIds.includes("private"))?.title).toBe("Two's Claude");
});

it("caches reads for a minute, throttles Refresh to 15 seconds, and rejects invalid query params", async () => {
  const s = await setup();
  await s.get();
  const reads = () => s.probeCalls.filter((id) => id === "cred-codex").length;
  expect(reads()).toBe(1);
  s.advance(USAGE_REFRESH_MS - 1);
  await s.get("?refresh=1");
  expect(reads()).toBe(1);
  s.advance(1);
  await s.get("?refresh=1");
  expect(reads()).toBe(2);
  s.advance(USAGE_KEPT_MS - 1);
  await s.get();
  expect(reads()).toBe(2);
  s.advance(1);
  await s.get();
  expect(reads()).toBe(3);
  expect((await s.get("?refresh=yes")).statusCode).toBe(400);
});

it("keeps transient probe failures for 15 seconds and retries after the refresh interval", async () => {
  const s = await setup({
    probes: {
      "cred-claude": {
        plan: null,
        windows: [],
        details: [],
        unavailableReason: "Temporary error",
        bankedResets: 0,
        transient: true,
      },
      "cred-codex": new Error("probe crashed"),
    },
  });
  const reads = (id: string) => s.probeCalls.filter((entry) => entry === id).length;
  const first = (await s.get()).json<{ accounts: UsageAccount[] }>();
  expect(first.accounts.find((row) => row.provider === "anthropic")).not.toHaveProperty(
    "transient",
  );
  expect(first.accounts.find((row) => row.provider === "openai-codex")?.windows).toEqual([]);
  // Both transient results and caught probe crashes wait USAGE_REFRESH_MS before re-probing.
  s.probes["cred-codex"] = {
    plan: "Pro",
    windows: [window("Weekly", 12)],
    details: [],
    unavailableReason: null,
    bankedResets: 0,
  };
  await s.get();
  expect([reads("cred-codex"), reads("cred-claude")]).toEqual([1, 1]);
  s.advance(USAGE_REFRESH_MS);
  const after = (await s.get()).json<{ accounts: UsageAccount[] }>();
  expect([reads("cred-codex"), reads("cred-claude")]).toEqual([2, 2]);
  expect(
    after.accounts.find((row) => row.provider === "openai-codex")?.windows[0]?.usedPercent,
  ).toBe(12);
});

it("shares an in-flight probe across concurrent callers", async () => {
  let resolveClaude!: (value: ProviderUsageProbeResult) => void;
  const s = await setup();
  s.probes["cred-claude"] = new Promise<ProviderUsageProbeResult>((resolve) => {
    resolveClaude = resolve;
  });
  const first = s.get();
  await vi.waitFor(() => expect(s.probeCalls.includes("cred-claude")).toBe(true));
  const second = s.get("?refresh=1");
  resolveClaude({
    plan: "Max",
    windows: [window("Current week", 30)],
    details: [],
    unavailableReason: null,
    bankedResets: 0,
  });
  await Promise.all([first, second]);
  expect(s.probeCalls.filter((id) => id === "cred-claude")).toHaveLength(1);
});

/** A probe answer the test settles when it chooses, so a background refresh can be seen running. */
function held() {
  let settle!: (value: ProviderUsageProbeResult) => void;
  const promise = new Promise<ProviderUsageProbeResult>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}
const weekly = (usedPercent: number): ProviderUsageProbeResult => ({
  plan: "Pro",
  windows: [window("Weekly", usedPercent)],
  details: [],
  unavailableReason: null,
  bankedResets: 0,
});
type Overview = { accounts: UsageAccount[]; unavailableBots: string[]; refreshing?: boolean };
const codex = (body: Overview) => body.accounts.find((row) => row.provider === "openai-codex")!;

it("answers a read past its minute at once from the last one while one background read replaces it", async () => {
  const s = await setup({ probes: { "cred-codex": weekly(40) } });
  const first = (await s.get()).json<Overview>();
  expect(first).not.toHaveProperty("refreshing");
  const firstFetchedAt = codex(first).fetchedAt;
  const reads = () => s.probeCalls.filter((id) => id === "cred-codex").length;

  s.advance(USAGE_KEPT_MS);
  const next = held();
  s.probes["cred-codex"] = next.promise;
  // The provider has not answered, yet both readers get the last read now, told it is being replaced.
  const [a, b] = await Promise.all([s.get(), s.get()]);
  for (const response of [a, b]) {
    const body = response.json<Overview>();
    expect(body.refreshing).toBe(true);
    expect(codex(body).windows[0]?.usedPercent).toBe(40);
    expect(codex(body).fetchedAt).toBe(firstFetchedAt);
  }
  expect(reads()).toBe(2);

  next.settle(weekly(70));
  await vi.waitFor(async () => {
    const body = (await s.get()).json<Overview>();
    expect(body).not.toHaveProperty("refreshing");
    expect(codex(body).windows[0]?.usedPercent).toBe(70);
  });
  expect(reads()).toBe(2);
});

it("waits for the provider on Refresh rather than answering from an older read", async () => {
  const s = await setup({ probes: { "cred-codex": weekly(40) } });
  await s.get();
  s.advance(USAGE_REFRESH_MS);
  s.probes["cred-codex"] = weekly(55);
  const body = (await s.get("?refresh=1")).json<Overview>();
  expect(body).not.toHaveProperty("refreshing");
  expect(codex(body).windows[0]?.usedPercent).toBe(55);
});

it("opens on the kept read after a restart, and asks the provider again only once it is a minute old", async () => {
  const s = await setup({ probes: { "cred-codex": weekly(40) } });
  const before = (await s.get()).json<Overview>();
  const reads = () => s.probeCalls.filter((id) => id === "cred-codex").length;
  expect(reads()).toBe(1);

  // A restart within the minute answers from the database without asking the provider.
  s.advance(USAGE_KEPT_MS - 1);
  await s.restart();
  const soon = (await s.get()).json<Overview>();
  expect(soon).not.toHaveProperty("refreshing");
  expect(codex(soon).windows).toEqual(codex(before).windows);
  expect(codex(soon).fetchedAt).toBe(codex(before).fetchedAt);
  expect(reads()).toBe(1);

  // A restart later answers from it at once and replaces it in the background.
  s.advance(1);
  await s.restart();
  const next = held();
  s.probes["cred-codex"] = next.promise;
  const later = (await s.get()).json<Overview>();
  expect(later.refreshing).toBe(true);
  expect(codex(later).windows[0]?.usedPercent).toBe(40);
  expect(reads()).toBe(2);
  next.settle(weekly(80));
  await vi.waitFor(async () =>
    expect(codex((await s.get()).json<Overview>()).windows[0]?.usedPercent).toBe(80),
  );
  // The new read is the one kept for the next restart.
  await s.restart();
  expect(codex((await s.get()).json<Overview>()).windows[0]?.usedPercent).toBe(80);
  expect(reads()).toBe(2);
});

it("never keeps a failed read across a restart, so it cannot replace the last good one", async () => {
  const s = await setup({ probes: { "cred-codex": weekly(40) } });
  await s.get();
  s.advance(USAGE_KEPT_MS);
  s.probes["cred-codex"] = { ...weekly(0), windows: [], transient: true };
  // The stale good read answers; the background read fails.
  expect(codex((await s.get()).json<Overview>()).windows[0]?.usedPercent).toBe(40);
  await vi.waitFor(() => expect(s.probeCalls.filter((id) => id === "cred-codex")).toHaveLength(2));
  await s.restart();
  const body = (await s.get()).json<Overview>();
  expect(codex(body).windows[0]?.usedPercent).toBe(40);
});

it("keeps showing the last good read after a failed background read, and asks again after 15 seconds", async () => {
  const s = await setup({ probes: { "cred-codex": weekly(40) } });
  const reads = () => s.probeCalls.filter((id) => id === "cred-codex").length;
  await s.get();
  s.advance(USAGE_KEPT_MS);
  s.probes["cred-codex"] = { ...weekly(0), windows: [], transient: true };
  expect(codex((await s.get()).json<Overview>()).windows[0]?.usedPercent).toBe(40);
  await vi.waitFor(() => expect(reads()).toBe(2));

  // Within the retry window the good read still answers, marked as waiting on a newer one.
  s.advance(1_000);
  const held = (await s.get()).json<Overview>();
  expect(held.refreshing).toBe(true);
  expect(codex(held).windows[0]?.usedPercent).toBe(40);
  // Refresh is throttled by the same window rather than waiting on the provider again.
  const refreshed = (await s.get("?refresh=1")).json<Overview>();
  expect(codex(refreshed).windows[0]?.usedPercent).toBe(40);
  expect(reads()).toBe(2);

  // Once the window passes the provider is asked again, and its good answer replaces the kept one.
  s.advance(USAGE_REFRESH_MS);
  s.probes["cred-codex"] = weekly(65);
  expect(codex((await s.get()).json<Overview>()).windows[0]?.usedPercent).toBe(40);
  await vi.waitFor(async () => {
    const body = (await s.get()).json<Overview>();
    expect(body).not.toHaveProperty("refreshing");
    expect(codex(body).windows[0]?.usedPercent).toBe(65);
  });
  expect(reads()).toBe(3);
});

it("returns the same held reading on a failed explicit refresh and the next background read", async () => {
  const s = await setup({ probes: { "cred-codex": weekly(40) } });
  await s.get();
  s.advance(USAGE_REFRESH_MS);
  s.probes["cred-codex"] = { windows: [], transient: true };
  for (const query of ["?refresh=1", ""]) {
    const body = (await s.get(query)).json<Overview>();
    expect(codex(body).windows[0]?.usedPercent).toBe(40);
    expect(body.refreshing).toBe(true);
  }
  expect(s.probeCalls.filter((id) => id === "cred-codex")).toHaveLength(2);
});

it("expires a held reading during the retry window without probing again early", async () => {
  const s = await setup({ probes: { "cred-codex": weekly(40) } });
  const reads = () => s.probeCalls.filter((id) => id === "cred-codex").length;
  await s.get();
  s.advance(USAGE_REFRESH_MS);
  s.probes["cred-codex"] = { windows: [], transient: true };
  await s.get("?refresh=1");
  s.advance(USAGE_HELD_MS - 1);
  const last = (await s.get("?refresh=1")).json<Overview>();
  expect(codex(last).windows[0]?.usedPercent).toBe(40);
  expect(last.refreshing).toBe(true);
  s.advance(1);
  const expired = (await s.get("?refresh=1")).json<Overview>();
  expect(codex(expired).windows).toEqual([]);
  expect(expired).not.toHaveProperty("refreshing");
  expect(reads()).toBe(3);
  s.advance(USAGE_REFRESH_MS);
  s.probes["cred-codex"] = weekly(72);
  expect(codex((await s.get()).json<Overview>()).windows[0]?.usedPercent).toBe(72);
  expect(reads()).toBe(4);
});

it("shows the failure once reads have failed for five minutes, so a signed-out account stops looking current", async () => {
  const s = await setup({ probes: { "cred-codex": weekly(40) } });
  const reads = () => s.probeCalls.filter((id) => id === "cred-codex").length;
  await s.get();
  // Every read from here fails the way a signed-out CLI does. The first failure starts the clock.
  s.probes["cred-codex"] = { windows: [], transient: true };
  s.advance(USAGE_KEPT_MS);
  expect(codex((await s.get()).json<Overview>()).windows[0]?.usedPercent).toBe(40);
  await vi.waitFor(() => expect(reads()).toBe(2));

  // A failure short of five minutes in still leaves the good read standing in.
  s.advance(USAGE_HELD_MS - USAGE_REFRESH_MS - 1);
  expect(codex((await s.get()).json<Overview>()).windows[0]?.usedPercent).toBe(40);
  await vi.waitFor(() => expect(reads()).toBe(3));
  const young = (await s.get()).json<Overview>();
  expect(young.refreshing).toBe(true);
  expect(codex(young).windows[0]?.usedPercent).toBe(40);

  // The failure that lands exactly five minutes after the first one takes its place.
  s.advance(USAGE_REFRESH_MS + 1);
  const old = (await s.get()).json<Overview>();
  expect(reads()).toBe(4);
  expect(old).not.toHaveProperty("refreshing");
  expect(codex(old).windows).toEqual([]);

  // A good answer replaces the failure as soon as the provider gives one.
  s.advance(USAGE_REFRESH_MS);
  s.probes["cred-codex"] = weekly(65);
  const back = (await s.get()).json<Overview>();
  expect(back).not.toHaveProperty("refreshing");
  expect(codex(back).windows[0]?.usedPercent).toBe(65);
});

it.each([
  ["an idle stretch", false],
  ["a restart", true],
])(
  "keeps the last good read through one failed read after %s longer than five minutes",
  async (_name, restart) => {
    const s = await setup({ probes: { "cred-codex": weekly(40) } });
    const reads = () => s.probeCalls.filter((id) => id === "cred-codex").length;
    await s.get();
    // Nobody opens the panel for six minutes, which is how people use it.
    s.advance(USAGE_HELD_MS + USAGE_KEPT_MS);
    if (restart) await s.restart();
    s.probes["cred-codex"] = { windows: [], transient: true };
    expect(codex((await s.get()).json<Overview>()).windows[0]?.usedPercent).toBe(40);
    await vi.waitFor(() => expect(reads()).toBe(2));

    // One blip does not blank the panel; the old numbers stay, marked as waiting on newer ones.
    const after = (await s.get()).json<Overview>();
    expect(after.refreshing).toBe(true);
    expect(codex(after).windows[0]?.usedPercent).toBe(40);

    s.advance(USAGE_REFRESH_MS);
    s.probes["cred-codex"] = weekly(65);
    await s.get();
    await vi.waitFor(async () => {
      const body = (await s.get()).json<Overview>();
      expect(body).not.toHaveProperty("refreshing");
      expect(codex(body).windows[0]?.usedPercent).toBe(65);
    });
  },
);

it("keeps account reads in the database without credentials, and forgets unreadable or month-old ones", async () => {
  const s = await setup();
  await s.get();
  const rows = s.store.db
    .prepare("SELECT key, value FROM account_usage_snapshots ORDER BY key")
    .all() as { key: string; value: string }[];
  expect(rows.map((row) => row.key)).toEqual(["native:cred-claude", "native:cred-codex"]);
  for (const row of rows) expect(JSON.parse(row.value)).not.toHaveProperty("transient");

  s.store.db
    .prepare("UPDATE account_usage_snapshots SET value='{not json' WHERE key=?")
    .run("native:cred-claude");
  expect(s.store.usage.accountSnapshot("native:cred-claude")).toBeUndefined();
  s.store.db
    .prepare("UPDATE account_usage_snapshots SET value='null' WHERE key=?")
    .run("native:cred-claude");
  expect(s.store.usage.accountSnapshot("native:cred-claude")).toBeUndefined();

  const kept = s.store.usage.accountSnapshot("native:cred-codex")!;
  s.store.usage.saveAccountSnapshot("native:gone", kept.snapshot, kept.settledAt);
  s.store.usage.saveAccountSnapshot(
    "native:cred-codex",
    kept.snapshot,
    kept.settledAt + 30 * 86_400_000 + 1,
  );
  expect(s.store.usage.accountSnapshot("native:gone")).toBeUndefined();
  expect(s.store.usage.accountSnapshot("native:cred-codex")?.settledAt).toBe(
    kept.settledAt + 30 * 86_400_000 + 1,
  );
});
