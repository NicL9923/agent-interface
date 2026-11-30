import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { afterEach, expect, it, vi } from "vitest";
import { installAuth } from "../src/server/auth.js";
import { Store } from "../src/server/store.js";
import { loadConfig } from "../src/server/config.js";
import {
  installAccountUsageRoutes,
  USAGE_KEPT_MS,
  USAGE_REFRESH_MS,
} from "../src/server/account-usage.js";
import { errorHandler } from "../src/server/http-error.js";
import type { ProviderAccountsService } from "../src/server/provider-accounts.js";
import type {
  ProviderUsageAccountTarget,
  ProviderUsageProbeResult,
} from "../src/server/provider-usage.js";
import type { UsageAccount } from "../src/shared/account-usage.js";
import { botFixture } from "./helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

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

  const app = Fastify();
  apps.push(app);
  app.addHook("onClose", async () => store.close());
  await app.register(cookie);
  const origin = "https://usage.example.test";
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
  const headers = signIn(store, origin, "one", { email: "one@example.test", csrf: "csrf" });
  const owner = signIn(store, origin, "two", { email: "two@example.test", csrf: "csrf-two" });
  const get = async (query = "", as = headers) =>
    app.inject({ url: `/api/usage/accounts${query}`, headers: as });

  return {
    app,
    get,
    headers,
    owner,
    probes,
    probeCalls,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

it("lists visible provider accounts ordered by tightest account-wide limit and hides private accounts", async () => {
  const s = await setup();
  const response = await s.get();
  expect(response.statusCode).toBe(200);
  const { accounts, unavailableBots } = response.json() as {
    accounts: UsageAccount[];
    unavailableBots: string[];
  };
  expect(unavailableBots).toEqual([]);
  // Codex is at 95% weekly, Claude's account-wide week is 85% (Opus 99% is model-scoped).
  expect(accounts.map((row) => [row.provider, row.botIds, row.bankedResets])).toEqual([
    ["openai-codex", ["garden", "ranch"], 2],
    ["anthropic", ["helper"], 0],
  ]);
  // Owner "two" sees their private account as well.
  const own = (await s.get("", s.owner)).json() as { accounts: UsageAccount[] };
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
  const first = (await s.get()).json() as { accounts: UsageAccount[] };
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
  const after = (await s.get()).json() as { accounts: UsageAccount[] };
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
