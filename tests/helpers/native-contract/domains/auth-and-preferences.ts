import { hash } from "../../../../src/server/auth.js";
import { SESSION_MAX_AGE_MS } from "../../../../src/shared/session.js";
import type { SignedInDevice } from "../../../../src/shared/sessions.js";
import { at, NOW } from "../fixtures.js";
import { PREFERENCES, type ContractDomain } from "../harness.js";
import { seedBotsAndMessages } from "../scenarios.js";

export const authAndSessionsDomain: ContractDomain = {
  name: "auth and sessions",
  fixtures: ["auth-config", "auth-native-exchange", "sessions", "sessions-sign-out-others"],
  async run(ctx) {
    const auth = await ctx.app.inject("/api/auth/config");
    ctx.fixtures.set("auth-config", { request: "GET /api/auth/config", response: auth.json() });
    ctx.fixtures.set("auth-native-exchange", {
      request: "POST /api/auth/native/exchange",
      response: ctx.exchangeJson,
    });

    // Two more sign-ins of the same person, with different last uses so their order is fixed.
    ctx.store.accounts.session(
      hash("contract-web"),
      "local-one",
      "contract-csrf",
      Date.parse(NOW) + SESSION_MAX_AGE_MS,
    );
    ctx.store.accounts.sessionUsed(
      hash("contract-web"),
      "Chrome on Windows",
      Date.parse(at("09:15")),
    );
    ctx.store.accounts.nativeSession(
      hash("contract-tablet"),
      "local-one",
      Date.parse(NOW) + SESSION_MAX_AGE_MS,
    );
    ctx.store.accounts.sessionUsed(
      hash("contract-tablet"),
      "WildBots on iPad",
      Date.parse(at("08:00")),
    );
    await ctx.record("sessions", "GET", "/api/sessions", undefined, {
      "x-wildbots-device": "iPhone",
    });
    // Session IDs come from random tokens; number them so the fixture stays the same.
    const listed = ctx.fixtures.get("sessions")!.response as { sessions: SignedInDevice[] };
    for (const [index, session] of listed.sessions.entries())
      session.id = String(index + 1).padStart(32, "0");
    await ctx.record("sessions-sign-out-others", "POST", "/api/sessions/sign-out-others");
  },
};

export const preferencesAndProvidersDomain: ContractDomain = {
  name: "preferences, models, and provider accounts",
  fixtures: [
    "preferences",
    "preferences-models",
    "preferences-main",
    "preferences-check-ins",
    "preferences-morning-brief",
    "connection-retry",
    "models",
    "usage-accounts",
    "provider-accounts",
    "provider-updates",
    "provider-updates-start",
    "provider-routing",
    "provider-update",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);
    await ctx.record("preferences", "PATCH", "/api/preferences", PREFERENCES);
    await ctx.record("preferences-models", "PUT", "/api/preferences/models", {
      modelFavorites: PREFERENCES.modelFavorites,
    });
    await ctx.record("connection-retry", "POST", "/api/connection/retry", {});
    await ctx.record("models", "GET", "/api/models?botId=household");
    await ctx.record("usage-accounts", "GET", "/api/usage/accounts");
    await ctx.record("provider-accounts", "GET", "/api/provider-accounts");
    await ctx.record("provider-updates", "GET", "/api/provider-accounts/updates");
    await ctx.record("provider-updates-start", "POST", "/api/provider-accounts/updates", {});
    await ctx.record("provider-routing", "PATCH", "/api/provider-accounts/routing", {
      images: "native_only",
      fallbacks: [
        {
          harness: "opencode",
          provider: "openrouter",
          credentialId: "router-household",
          model: "deepseek/deepseek-v4.1-flash-1214",
        },
      ],
    });
    await ctx.record(
      "provider-update",
      "POST",
      "/api/provider-accounts/providers/codex/update",
      {},
    );
    await ctx.record("preferences-main", "PUT", "/api/preferences/main", { botId: "garden" });
    await ctx.record("preferences-check-ins", "PUT", "/api/preferences/check-ins", {
      enabled: true,
      everyHours: 2,
      timezone: "America/Chicago",
    });
    await ctx.record("preferences-morning-brief", "PUT", "/api/preferences/morning-brief", {
      enabled: true,
      timeOfDay: "07:30",
      timezone: "America/Chicago",
    });
  },
};
