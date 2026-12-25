import { quietLog } from "../src/server/logging.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CREDENTIAL_HEALTH_STATES,
  NATIVE_HARNESS_KINDS,
  normalizeHarnessId,
  type ManagedBotRecord,
} from "../src/shared/harness.js";
import { harnessProvider, windowSubtitle } from "../src/shared/account-usage.js";
import {
  formatIntervalSchedule,
  parseIntervalScheduleMs,
  scheduleMinutes,
} from "../src/shared/routine-schedule.js";
import { scheduleMinutes as mainAssistantScheduleMinutes } from "../src/shared/main-assistant.js";
import {
  formatCronDeliveryPrefix,
  parseCronDeliveryPrefix,
  stripCronDeliveryPrefix,
} from "../src/shared/routine-runs.js";
import { loadConfig } from "../src/server/config.js";
import {
  ISOLATED_HOME_SUBDIR,
  ISOLATED_HOME_VARIABLE,
  isolatedAuthHome,
  resolveCredentialEnv,
} from "../src/server/credential-env.js";
import { inferVendorFromEnvVar, VENDOR_KEY_PROBES } from "../src/server/provider-methods.js";
import { createProviderAccounts } from "../src/server/provider-accounts.js";
import { installProviderAccountRoutes } from "../src/server/provider-account-routes.js";
import { probeNativeAccountUsage } from "../src/server/provider-usage.js";
import { installAccountUsageRoutes } from "../src/server/account-usage.js";
import { installAuth } from "../src/server/auth.js";
import { errorHandler } from "../src/server/http-error.js";
import {
  formatRoutineSchedule,
  isInQuietHours,
  parseNativeSchedule,
} from "../src/server/native-routine-schedule.js";
import { assertValidRoutineBody } from "../src/server/store-native-routines.js";
import { Store } from "../src/server/store.js";
import { fileSigner } from "../src/server/file-signer.js";
import {
  HARNESS_DRIVER_IDS,
  checkVendorKey,
  isQuotaOrRateLimitMessage,
  normalizeHarnessId as driverNormalizeHarnessId,
  normalizeModelImageMime,
  sanitizeUsage,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessSession,
} from "../src/server/harness/driver.js";
import { OS_USERNAME_PATTERN, assertValidOsUsername } from "../src/server/harness/process-spawn.js";
import {
  createAntigravityDriver,
  defaultAntigravityProfileDir,
  extractAntigravityInlineError,
} from "../src/server/harness/antigravity-driver.js";
import {
  evaluateAntigravityTurnOutcome,
  recordAntigravityQuotaHit,
  resetAntigravityQuotaHit,
} from "../src/server/harness/antigravity-outcome.js";
import { createClaudeDriver } from "../src/server/harness/claude-driver.js";
import { codexServiceTier } from "../src/server/harness/codex-driver.js";
import { createGrokDriver } from "../src/server/harness/grok-driver.js";
import { createPiDriver } from "../src/server/harness/pi-driver.js";
import { createNativeIntegrationsHandler } from "../src/server/harness/native-integrations.js";
import { createNativeRoutinesService } from "../src/server/harness/native-routines.js";
import { createHarnessRuntime, type HarnessTurnUsage } from "../src/server/harness/runtime.js";
import { botFixture } from "./helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  resetAntigravityQuotaHit();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeDriver(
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

describe("1. Provider credential & key-validation single source", () => {
  it("normalizes harness aliases in shared/harness, aliases HARNESS_DRIVER_IDS, and shares CREDENTIAL_HEALTH_STATES", () => {
    expect(HARNESS_DRIVER_IDS).toBe(NATIVE_HARNESS_KINDS);
    expect(driverNormalizeHarnessId).toBe(normalizeHarnessId);
    expect(normalizeHarnessId("claude")).toBe("claude-code");
    expect(normalizeHarnessId("  CLAUDE-CODE ")).toBe("claude-code");
    expect(normalizeHarnessId("agy")).toBe("antigravity");
    expect(normalizeHarnessId("ANTIGRAVITY")).toBe("antigravity");
    expect(normalizeHarnessId("codex")).toBe("codex");
    expect(normalizeHarnessId("grok")).toBe("grok");
    expect(normalizeHarnessId("pi")).toBe("pi");
    expect(normalizeHarnessId("unknown")).toBeUndefined();
    expect(normalizeHarnessId(undefined)).toBeUndefined();

    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    for (const state of CREDENTIAL_HEALTH_STATES) {
      const saved = store.managedBots.upsertCredential({
        id: `cred-${state}`,
        label: state,
        vendor: "openai",
        kind: "api_key",
        allowedHarnesses: ["codex"],
        envVar: "OPENAI_API_KEY",
        lastState: state,
      });
      expect(saved.lastState).toBe(state);
    }
    store.db
      .prepare("UPDATE bot_credentials SET last_state='future_state' WHERE id='cred-connected'")
      .run();
    expect(store.managedBots.getCredential("cred-connected")?.lastState).toBeUndefined();
  });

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
    const authRoot = makeTempDir("pi-host-env-");
    const piDriver = makeFakeDriver("pi", {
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

    // Legacy Pi host_env record with vendor="openrouter" and envVar="DEEPSEEK_API_KEY" still injects DEEPSEEK_API_KEY.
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

    // Prefixed known vendor env var for Pi (e.g. HOUSEHOLD_OPENROUTER_API_KEY) maps to canonical OPENROUTER_API_KEY.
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

    // Legacy Pi host_env row stored as vendor="openrouter" with envVar="ANTHROPIC_API_KEY"
    // validates against Anthropic on check(), and DEEPSEEK_API_KEY stays connected without probing OpenRouter.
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

    const authRoot = makeTempDir("agy-auth-root-");
    const store = new Store(":memory:");
    cleanups.push(() => store.close());

    const agyService = createProviderAccounts({
      store,
      workspaceRoot: authRoot,
      drivers: {
        antigravity: makeFakeDriver("antigravity", { displayName: "Antigravity" }),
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
    expect(VENDOR_KEY_PROBES.openrouter?.url).toBe("https://openrouter.ai/api/v1/auth/key");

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
    expect(typeof pi.auth?.validateKey).toBe("function");

    await expect(pi.auth!.validateKey!("sk-or-good-key")).resolves.toEqual({
      state: "connected",
    });
    await expect(pi.auth!.validateKey!("bad-key")).resolves.toMatchObject({
      state: "invalid",
    });
    await expect(pi.auth!.validateKey!("sk-openai-good-key", undefined, "openai")).resolves.toEqual(
      { state: "connected" },
    );
    // Unknown/custom vendors have no canonical HTTP probe and pass without failing.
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

    // Direct checkVendorKey accepts vendor slugs directly.
    await expect(
      checkVendorKey("anthropic", "sk-ant-key", undefined, fetchStub as unknown as typeof fetch),
    ).resolves.toEqual({ state: "connected" });
    expect(calls.at(-1)).toEqual({
      url: "https://api.anthropic.com/v1/models",
      headers: { "x-api-key": "sk-ant-key", "anthropic-version": "2023-06-01" },
    });

    // native-integrations defaultProbeKey reuses VENDOR_KEY_PROBES.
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
      fetchImpl: fetchStub as unknown as typeof fetch,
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
    const workspaceRoot = makeTempDir("provider-routes-validation-");
    const origin = "https://app.example.test";
    const service = createProviderAccounts({
      store,
      drivers: { codex: makeFakeDriver("codex") },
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
        APP_ORIGIN: origin,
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
    const adminHeaders = signIn(store, origin, "admin", { email: "admin@example.test" });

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

    // Surrounding whitespace on a valid key trims cleanly and passes both route and service.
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
});

describe("2. Usage metering & Usage UI single source", () => {
  it("counts only non-interim assistant turns and exposes Pi vendor slugs via harnessProvider", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const nowMs = Date.parse("2026-12-08T12:00:00Z");

    expect(store.transcripts.countAssistantTurns([], 0)).toBe(0);
    expect(store.transcripts.countAssistantTurns(["bot-1"], Number.NaN)).toBe(0);

    store.transcripts.appendMessages(
      "bot-1",
      [
        { id: "u1", role: "user", text: "Hello", runId: "r1" },
        {
          id: "a1-interim",
          role: "assistant",
          text: "Working...",
          runId: "r1-interim",
          interim: true,
        },
        { id: "a1-final", role: "assistant", text: "Done", runId: "r1" },
        { id: "a1-dup", role: "assistant", text: "Extra chunk", runId: "r1" },
        { id: "a2-final", role: "assistant", text: "Second reply", runId: "r2" },
      ],
      "harness",
    );
    store.db
      .prepare("UPDATE transcript_messages SET updated_at=? WHERE bot_id='bot-1'")
      .run(nowMs - 60_000);
    store.db
      .prepare("UPDATE transcript_messages SET updated_at=? WHERE message_id='a2-final'")
      .run(nowMs - 10 * 86_400_000);

    expect(store.transcripts.countAssistantTurns(["bot-1"], nowMs - 7 * 86_400_000)).toBe(1);
    expect(store.transcripts.countAssistantTurns(["bot-1"], nowMs - 30 * 86_400_000)).toBe(2);

    // harnessProvider maps each harness and Pi's non-custom vendor accurately.
    expect(harnessProvider("codex", "openai")).toBe("openai-codex");
    expect(harnessProvider("claude-code", "anthropic")).toBe("anthropic");
    expect(harnessProvider("grok", "xai")).toBe("xai");
    expect(harnessProvider("antigravity", "google")).toBe("antigravity");
    expect(harnessProvider("pi", "openai")).toBe("openai");
    expect(harnessProvider("pi", "openrouter")).toBe("openrouter");
    expect(harnessProvider("pi", "anthropic")).toBe("anthropic");
    expect(harnessProvider("pi", "custom")).toBe("pi");
    expect(harnessProvider("pi")).toBe("pi");

    // windowSubtitle joins reset phrase and detail cleanly.
    const fixedDate = new Date("2026-11-08T12:00:00Z");
    expect(windowSubtitle("2026-11-08T15:20:00Z", "$12.50 left", fixedDate)).toBe(
      "Resets in 3 hr 20 min · $12.50 left",
    );
    expect(windowSubtitle("2026-11-08T15:20:00Z", undefined, fixedDate)).toBe(
      "Resets in 3 hr 20 min",
    );
    expect(windowSubtitle(undefined, "$12.50 left", fixedDate)).toBe("$12.50 left");
    expect(windowSubtitle(undefined, undefined, fixedDate)).toBeUndefined();
    expect(windowSubtitle("invalid-date", "   ", fixedDate)).toBeUndefined();

    // Verify GET /api/usage/accounts uses both countAssistantTurns (ignoring interim rows) and harnessProvider.
    store.managedBots.upsertCredential({
      id: "cred-pi-openai",
      label: "Pi OpenAI",
      vendor: "openai",
      kind: "api_key",
      source: "host_env",
      envVar: "OPENAI_API_KEY",
      allowedHarnesses: ["pi"],
    });
    store.managedBots.upsertManagedBot({
      id: "bot-1",
      name: "Pi Bot",
      description: "",
      instructions: "",
      harness: "pi",
      model: "gpt-5",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "",
      ownerOsUser: "",
      shared: true,
      credentialId: "cred-pi-openai",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });

    const app = Fastify();
    cleanups.push(() => app.close());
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
        HOUSEHOLD_EMAILS: "one@example.test",
      }),
    );
    app.setErrorHandler(errorHandler({ production: true }));
    const providerAccounts = {
      listOverview: async () => ({
        canManageHousehold: false,
        accounts: [
          {
            id: "cred-pi-openai",
            label: "Pi OpenAI",
            vendor: "openai",
            source: "host_env",
            harnesses: ["pi"],
            state: "connected",
            scope: "household",
          },
        ],
      }),
      resolveUsageTarget: () => undefined,
    } as never;
    await installAccountUsageRoutes(
      app,
      fakeRuntime({ listBots: async () => [botFixture({ id: "bot-1", name: "Pi Bot" })] }),
      store,
      { now: () => nowMs, providerAccounts },
    );
    const headers = signIn(store, origin, "one", { email: "one@example.test" });
    const res = await app.inject({ url: "/api/usage/accounts", headers });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { accounts: Array<{ provider: string; details: string[] }> };
    expect(body.accounts[0]?.provider).toBe("openai");
    expect(body.accounts[0]?.details).toContain("1 turn in 7 days · 2 in 30 days");
  });

  it("sanitizes usage consistently (contextWindow > 0) and accumulates multi-step delta usage without double-counting final cumulative usage", async () => {
    expect(
      sanitizeUsage({
        inputTokens: 100.6,
        outputTokens: -5,
        contextTokens: 0,
        contextWindow: 0,
      }),
    ).toEqual({
      inputTokens: 101,
      contextTokens: 0,
    });
    expect(sanitizeUsage({ contextWindow: 0.4 })).toEqual({});

    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "b1",
      inputTokens: 10,
      outputTokens: 5,
      contextTokens: 15,
      contextWindow: 0,
      recordedAt: 1000,
    });
    const savedRow = store.db
      .prepare("SELECT context_window FROM turn_usage WHERE bot_id='b1'")
      .get() as { context_window: number | null };
    expect(savedRow.context_window).toBeNull();

    // Multi-step ACP turns through runtime: delta updates sum, final cumulative replaces without double-counting.
    const workspaceRoot = makeTempDir("usage-delta-runtime-");
    const listeners = new Map<string, (event: HarnessEvent) => void>();
    const fakeDriver = makeFakeDriver("antigravity", {
      openSession: async (spec): Promise<HarnessSession> => ({
        id: spec.sessionKey,
        providerSessionId: "prov-1",
        events(fn) {
          listeners.set(spec.sessionKey, fn);
          return () => listeners.delete(spec.sessionKey);
        },
        async startTurn(input) {
          const emit = listeners.get(spec.sessionKey);
          queueMicrotask(() => {
            emit?.({ type: "turn.started", turnId: input.turnId });
            if (input.text.endsWith("delta-only")) {
              emit?.({
                type: "usage.reported",
                turnId: input.turnId,
                mode: "delta",
                inputTokens: 100,
                outputTokens: 20,
                contextTokens: 120,
                contextWindow: 1_000_000,
              });
              emit?.({
                type: "usage.reported",
                turnId: input.turnId,
                mode: "delta",
                inputTokens: 150,
                outputTokens: 30,
                contextTokens: 270,
                contextWindow: 1_000_000,
              });
            } else {
              emit?.({
                type: "usage.reported",
                turnId: input.turnId,
                mode: "delta",
                inputTokens: 100,
                outputTokens: 20,
                contextTokens: 120,
                contextWindow: 1_000_000,
              });
              emit?.({
                type: "usage.reported",
                turnId: input.turnId,
                mode: "delta",
                inputTokens: 150,
                outputTokens: 30,
                contextTokens: 270,
                contextWindow: 1_000_000,
              });
              // Authoritative cumulative final usage overrides accumulated deltas with distinct totals.
              emit?.({
                type: "usage.reported",
                turnId: input.turnId,
                mode: "cumulative",
                inputTokens: 260,
                outputTokens: 55,
              });
            }
            emit?.({
              type: "turn.completed",
              turnId: input.turnId,
              text: "ok",
              stopReason: "end_turn",
            });
          });
        },
        async answerQuestion() {},
        async interrupt() {},
        async close() {},
      }),
    });

    const recorded: HarnessTurnUsage[] = [];
    const runtime = createHarnessRuntime({
      store,
      files: fileSigner(store.files.fileKeys()),
      workspaceRoot,
      drivers: { antigravity: fakeDriver },
      onTurnUsage: (entry) => recorded.push(entry),
    });
    cleanups.push(() => runtime.close());
    store.accounts.user({ id: "u1", name: "User One", email: "u1@example.test" });
    store.managedBots.upsertCredential({
      id: "agy-key",
      label: "Agy",
      vendor: "google",
      kind: "api_key",
      source: "host_env",
      envVar: "GEMINI_API_KEY",
      allowedHarnesses: ["antigravity"],
    });
    vi.stubEnv("GEMINI_API_KEY", "sk-gemini-test-12345");
    const bot = await runtime.saveBot({
      name: "Agy",
      instructions: "Help",
      harness: "antigravity",
      model: "gemini-4-neon",
      shared: true,
      credentialId: "agy-key",
    });

    await runtime.submit({
      botId: bot.id,
      requestId: "req-1",
      text: "delta-only",
      attachments: [],
      senderId: "u1",
    });
    await vi.waitFor(() => expect(recorded).toHaveLength(1));
    expect(recorded[0]).toMatchObject({
      inputTokens: 250,
      outputTokens: 50,
      contextTokens: 270,
      contextWindow: 1_000_000,
    });

    await runtime.submit({
      botId: bot.id,
      requestId: "req-2",
      text: "delta-plus-cumulative",
      attachments: [],
      senderId: "u1",
    });
    await vi.waitFor(() => expect(recorded).toHaveLength(2));
    expect(recorded[1]).toMatchObject({
      inputTokens: 260,
      outputTokens: 55,
      contextTokens: 270,
      contextWindow: 1_000_000,
    });
  });

  it("emits overwrite-mode ACP usage_update and final result.usage in antigravity and grok drivers", async () => {
    const dir = makeTempDir("acp-multi-step-usage-");
    const mockScript = join(dir, "mock-acp.mjs");
    writeFileSync(
      mockScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (msg.method === "authenticate") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } });
  } else if (msg.method === "session/set_model" || msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "usage_update", inputTokens: 100, outputTokens: 20, used: 120, size: 500000 } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "usage_update", inputTokens: 150, outputTokens: 30, used: 270, size: 500000 } },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 250, outputTokens: 50 } },
    });
  }
});
`,
    );

    const agy = createAntigravityDriver({
      command: process.execPath,
      args: [mockScript],
      geminiDir: join(dir, "gemini"),
      maxRateLimitRetries: 0,
    });
    const agySession = await agy.openSession({
      botId: "b",
      sessionKey: "s-agy",
      cwd: dir,
      model: "",
      fullPermissions: true,
    });
    cleanups.push(() => agySession.close());
    const agyEvents: HarnessEvent[] = [];
    agySession.events((e) => agyEvents.push(e));
    await agySession.startTurn({ turnId: "t-agy", text: "go" });
    await vi.waitFor(() => expect(agyEvents.some((e) => e.type === "turn.completed")).toBe(true));
    expect(agyEvents.filter((e) => e.type === "usage.reported")).toEqual([
      {
        type: "usage.reported",
        turnId: "t-agy",
        inputTokens: 100,
        outputTokens: 20,
        contextTokens: 120,
        contextWindow: 500_000,
      },
      {
        type: "usage.reported",
        turnId: "t-agy",
        inputTokens: 150,
        outputTokens: 30,
        contextTokens: 270,
        contextWindow: 500_000,
      },
      {
        type: "usage.reported",
        turnId: "t-agy",
        inputTokens: 250,
        outputTokens: 50,
      },
    ]);

    const grok = createGrokDriver({
      command: process.execPath,
      args: [mockScript],
    });
    const grokSession = await grok.openSession({
      botId: "b",
      sessionKey: "s-grok",
      cwd: dir,
      model: "",
      fullPermissions: true,
    });
    cleanups.push(() => grokSession.close());
    const grokEvents: HarnessEvent[] = [];
    grokSession.events((e) => grokEvents.push(e));
    await grokSession.startTurn({ turnId: "t-grok", text: "go" });
    await vi.waitFor(() => expect(grokEvents.some((e) => e.type === "turn.completed")).toBe(true));
    expect(grokEvents.filter((e) => e.type === "usage.reported")).toEqual([
      {
        type: "usage.reported",
        turnId: "t-grok",
        inputTokens: 100,
        outputTokens: 20,
        contextTokens: 120,
        contextWindow: 500_000,
      },
      {
        type: "usage.reported",
        turnId: "t-grok",
        inputTokens: 150,
        outputTokens: 30,
        contextTokens: 270,
        contextWindow: 500_000,
      },
      {
        type: "usage.reported",
        turnId: "t-grok",
        inputTokens: 250,
        outputTokens: 50,
      },
    ]);
  });
});

describe("3. Routine schedules & noAgent validation", () => {
  it("round-trips sub-minute and multi-unit intervals across routine-schedule, native-routine-schedule, and main-assistant", () => {
    expect(parseIntervalScheduleMs("every 5s")).toBe(5_000);
    expect(parseIntervalScheduleMs("45sec")).toBe(45_000);
    expect(parseIntervalScheduleMs("30m")).toBe(1_800_000);
    expect(parseIntervalScheduleMs("every 2h")).toBe(7_200_000);
    expect(parseIntervalScheduleMs("every 1d")).toBe(86_400_000);
    expect(parseIntervalScheduleMs("0 8 * * *")).toBeUndefined();

    expect(formatIntervalSchedule(5_000)).toBe("every 5s");
    expect(formatIntervalSchedule(90_000)).toBe("every 90s");
    expect(formatIntervalSchedule(120_000)).toBe("every 2m");
    expect(formatIntervalSchedule(7_200_000)).toBe("every 2h");
    expect(formatIntervalSchedule(86_400_000)).toBe("every 1d");

    const formatted = formatRoutineSchedule({ kind: "interval", scheduleExpr: "5000" });
    expect(formatted).toBe("every 5s");
    expect(parseNativeSchedule(formatted)).toEqual({ kind: "interval", expression: "5000" });

    expect(mainAssistantScheduleMinutes).toBe(scheduleMinutes);
    expect(scheduleMinutes("every 30s")).toBe(0.5);
    expect(scheduleMinutes("every 2h")).toBe(120);
    expect(scheduleMinutes("every 1d")).toBe(1440);
    expect(scheduleMinutes("0 8 * * *")).toBeNaN();
  });

  it("delegates isInQuietHours to shared quiet-hours in non-UTC timezones and rejects malformed inputs", () => {
    // 2026-11-23T04:00:00Z is 22:00 America/Chicago (CST, UTC-6).
    expect(
      isInQuietHours(
        { start: "22:00", end: "07:00" },
        "America/Chicago",
        Date.parse("2026-11-23T04:00:00Z"),
      ),
    ).toBe(true);
    expect(
      isInQuietHours(
        { start: "22:00", end: "07:00" },
        "America/Chicago",
        Date.parse("2026-11-23T03:59:59Z"),
      ),
    ).toBe(false);
    expect(
      isInQuietHours(
        { start: "10:00", end: "10:00" },
        "America/Chicago",
        Date.parse("2026-11-23T16:00:00Z"),
      ),
    ).toBe(false);
    expect(() => isInQuietHours({ start: "25:00", end: "07:00" }, "UTC", Date.now())).toThrow(
      /HH:MM/,
    );
    expect(() =>
      isInQuietHours({ start: "22:00", end: "07:00" }, "Mars/Olympus", Date.now()),
    ).toThrow(/IANA/);
  });

  it("enforces noAgent => scriptCommand via assertValidRoutineBody and formats deliveries with formatCronDeliveryPrefix", async () => {
    expect(() =>
      assertValidRoutineBody({ prompt: "", scriptCommand: null, skills: ["plan"], noAgent: true }),
    ).toThrow(/Script-only routines require a script/);
    expect(() =>
      assertValidRoutineBody({ prompt: "  ", scriptCommand: "  ", skills: [], noAgent: false }),
    ).toThrow(/Enter a routine prompt or script command/);
    expect(() =>
      assertValidRoutineBody({ prompt: "", scriptCommand: "run.sh", noAgent: true }),
    ).not.toThrow();

    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.managedBots.upsertCredential({
      id: "cred-1",
      label: "Key",
      vendor: "openai",
      kind: "api_key",
      envVar: "OPENAI_API_KEY",
      allowedHarnesses: ["codex"],
    });
    const bot = store.managedBots.upsertManagedBot({
      id: "alpha",
      name: "Alpha",
      description: "",
      instructions: "",
      harness: "codex",
      model: "gpt-5",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "",
      ownerOsUser: "",
      shared: true,
      credentialId: "cred-1",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });

    const service = createNativeRoutinesService({
      log: quietLog,
      store,
      runtimeId: "harness",
      assertOpen: () => {},
      getBot: (id) => (id === bot.id ? bot : undefined),
      requireBot: () => bot,
      cwdFor: async () => tmpdir(),
      effectiveOsUserFor: () => undefined,
      mergedEnvFor: () => undefined,
      redactText: (_id, text) => text,
      runOneShotPrompt: async () => "Morning status report",
      deliverToGroup: () => {},
      onDelivered: () => {},
    });
    cleanups.push(() => service.stop());

    // Previously native-routines allowed noAgent: true without a script when skills was non-empty.
    await expect(
      service.saveRoutine({
        botId: bot.id,
        name: "Broken script-only",
        prompt: "",
        schedule: "every 5s",
        enabled: true,
        recipientIds: [],
        skills: ["daily-plan"],
        noAgent: true,
      }),
    ).rejects.toThrow(/Script-only routines require a script/);

    const saved = await service.saveRoutine({
      botId: bot.id,
      name: "Quick Poll",
      prompt: "Check sensors",
      schedule: "every 5s",
      enabled: true,
      recipientIds: [],
    });
    expect(saved.schedule).toBe("every 5s");

    await service.runNow(saved.id);
    const messages = store.transcripts.listPage(bot.id, { limit: 10 }).messages;
    expect(messages).toHaveLength(1);
    const expectedPrefix = formatCronDeliveryPrefix("Quick Poll");
    expect(messages[0]!.text).toBe(`${expectedPrefix}\n\nMorning status report`);
    expect(parseCronDeliveryPrefix(messages[0]!.text)).toBe("Quick Poll");
    expect(stripCronDeliveryPrefix(messages[0]!.text)).toBe("Morning status report");
  });
});

describe("4. Driver normalization & config alignment", () => {
  it("shares OS_USERNAME_PATTERN / assertValidOsUsername across process-spawn, config, and claude-driver", async () => {
    expect(OS_USERNAME_PATTERN.test("wildbots-shared")).toBe(true);
    expect(OS_USERNAME_PATTERN.test("BadUser")).toBe(false);
    expect(OS_USERNAME_PATTERN.test("bad.user")).toBe(false);
    expect(OS_USERNAME_PATTERN.test("bad$")).toBe(false);
    expect(() => assertValidOsUsername("BadUser")).toThrow(
      "Invalid Unix user for a harness process.",
    );

    expect(() =>
      loadConfig({
        APP_DATABASE: ":memory:",
        WILDBOTS_WORKSPACE_ROOT: "/tmp/ws",
        WILDBOTS_SHARED_OS_USER: "Bad.User",
      }),
    ).toThrow(/WILDBOTS_SHARED_OS_USER/);

    const claude = createClaudeDriver({ getuid: () => 0 });
    await expect(
      claude.openSession({
        botId: "b",
        sessionKey: "s",
        cwd: tmpdir(),
        osUser: "Bad.User$",
        model: "claude-opus-5-5",
        fullPermissions: false,
      }),
    ).rejects.toThrow("Invalid Unix user for a harness process.");
  });

  it("normalizes WILDBOTS_FALLBACK_HARNESS aliases in loadConfig", () => {
    const claudeCfg = loadConfig({
      APP_DATABASE: ":memory:",
      WILDBOTS_WORKSPACE_ROOT: "/tmp/ws",
      WILDBOTS_FALLBACK_MODEL: "claude-sonnet-5-5",
      WILDBOTS_FALLBACK_HARNESS: " claude ",
    });
    expect(claudeCfg.nativeHarness?.fallback?.harness).toBe("claude-code");

    const agyCfg = loadConfig({
      APP_DATABASE: ":memory:",
      WILDBOTS_WORKSPACE_ROOT: "/tmp/ws",
      WILDBOTS_FALLBACK_MODEL: "gemini-4-neon",
      WILDBOTS_FALLBACK_HARNESS: "AGY",
    });
    expect(agyCfg.nativeHarness?.fallback?.harness).toBe("antigravity");

    expect(() =>
      loadConfig({
        APP_DATABASE: ":memory:",
        WILDBOTS_WORKSPACE_ROOT: "/tmp/ws",
        WILDBOTS_FALLBACK_MODEL: "some-model",
        WILDBOTS_FALLBACK_HARNESS: "not-a-harness",
      }),
    ).toThrow(/WILDBOTS_FALLBACK_HARNESS/);
  });

  it("normalizes image MIME types with parameters and uppercase in normalizeModelImageMime", () => {
    expect(normalizeModelImageMime("IMAGE/PNG; charset=binary")).toBe("image/png");
    expect(normalizeModelImageMime(" image/jpeg ; foo=bar ")).toBe("image/jpeg");
    expect(normalizeModelImageMime("image/webp")).toBe("image/webp");
    expect(normalizeModelImageMime("image/gif")).toBe("image/gif");
    expect(normalizeModelImageMime("image/svg+xml")).toBeUndefined();
    expect(normalizeModelImageMime("application/pdf")).toBeUndefined();
  });

  it("classifies quota and rate-limit messages consistently across driver, antigravity-driver, and antigravity-outcome", () => {
    for (const sample of [
      "RESOURCE_EXHAUSTED (code 429): quota exceeded",
      "HTTP 429 Too Many Requests",
      "RATE_LIMIT_EXCEEDED: slow down",
      "You have reached your Antigravity quota for this period.",
      "Usage limit reached",
      "You exceeded your current quota, please check your plan and billing details.",
      "429 status code (no body)",
      "status: 429",
      '{"code":429}',
      "Your quota will reset after 2h.",
    ]) {
      expect(isQuotaOrRateLimitMessage(sample), sample).toBe(true);
    }
    expect(isQuotaOrRateLimitMessage("Syntax error in prompt")).toBe(false);
    expect(isQuotaOrRateLimitMessage("You are close to your Drive storage quota.")).toBe(false);
    expect(isQuotaOrRateLimitMessage("Error 429 items found")).toBe(false);
    expect(isQuotaOrRateLimitMessage(undefined)).toBe(false);

    expect(extractAntigravityInlineError("⚠️ Too many requests, try again shortly.")).toContain(
      "Too many requests",
    );
    expect(
      extractAntigravityInlineError("⚠️ You are close to your Drive storage quota."),
    ).toBeUndefined();

    const quotaProjectError = evaluateAntigravityTurnOutcome("end_turn", {
      type: 17,
      payload: Buffer.from(
        "Error 403, Message: Caller requires a quota project, Status: PERMISSION_DENIED",
      ),
      reachedModel: false,
    });
    expect(quotaProjectError?.kind).toBe("provider_error");

    const rateLimitOutcome = evaluateAntigravityTurnOutcome("end_turn", {
      type: 17,
      payload: Buffer.from("Error 429, Message: Too many requests, Status: RESOURCE_EXHAUSTED"),
      reachedModel: false,
    });
    expect(rateLimitOutcome?.kind).toBe("usage_limit");

    const unstructuredQuotaOutcome = evaluateAntigravityTurnOutcome("end_turn", {
      type: 17,
      payload: Buffer.from("RATE_LIMIT_EXCEEDED while calling model"),
      reachedModel: false,
    });
    expect(unstructuredQuotaOutcome?.kind).toBe("usage_limit");
  });

  it("preserves codex ultrafast speed and falls back to fast/priority when ultrafast is unavailable", () => {
    const modelWithUltrafast = {
      id: "gpt-6-sol",
      name: "GPT-6 Sol",
      available: true,
      supportedReasoningEfforts: ["low", "high"],
      serviceTiers: [
        { id: "default", name: "Standard" },
        { id: "priority", name: "Fast" },
        { id: "ultrafast", name: "Ultrafast" },
      ],
      defaultServiceTier: "default",
    };
    const modelWithPriority = {
      ...modelWithUltrafast,
      serviceTiers: [
        { id: "default", name: "Standard" },
        { id: "priority", name: "Fast" },
      ],
    };
    const modelWithoutFast = {
      ...modelWithPriority,
      serviceTiers: [{ id: "default", name: "Standard" }],
    };

    expect(codexServiceTier("ultrafast", modelWithUltrafast)).toBe("ultrafast");
    expect(codexServiceTier("ultrafast", modelWithPriority)).toBe("priority");
    expect(codexServiceTier("fast", modelWithPriority)).toBe("priority");
    expect(codexServiceTier("ultrafast", modelWithoutFast)).toBeUndefined();
    expect(codexServiceTier("ultrafast", undefined)).toBe("ultrafast");
    expect(codexServiceTier("normal", modelWithPriority)).toBe("default");
    expect(codexServiceTier("auto", modelWithPriority)).toBeUndefined();
  });
});
