import { GOOGLE_CLIENT } from "../../fake-google.js";
import { INTEGRATION_FLOW, type ContractDomain } from "../harness.js";
import { seedBotsAndMessages } from "../scenarios.js";

export const vaultDomain: ContractDomain = {
  name: "vault",
  fixtures: [
    "vault-login-add",
    "vault-secret-add",
    "vault",
    "vault-login-update",
    "vault-login-remove",
    "vault-secret-remove",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);

    const addedLogin = await ctx.record<{ id: string }>(
      "vault-login-add",
      "POST",
      "/api/bots/household/vault/logins",
      {
        label: "Grocer",
        origin: "https://grocer.example.test",
        identifierType: "email",
        identifier: "one@example.test",
        password: "fixture-password",
        otpSecret: "JBSWY3DPEHPK3PXP",
      },
    );
    await ctx.record("vault-secret-add", "POST", "/api/bots/household/vault/secrets", {
      name: "GROCER_API_KEY",
      value: "fixture-secret-value",
    });
    await ctx.record("vault", "GET", "/api/bots/household/vault");
    await ctx.record(
      "vault-login-update",
      "PATCH",
      `/api/bots/household/vault/logins/${addedLogin.id}`,
      { label: "Grocer Co-op" },
    );
    await ctx.record(
      "vault-login-remove",
      "DELETE",
      `/api/bots/household/vault/logins/${addedLogin.id}`,
    );
    await ctx.record(
      "vault-secret-remove",
      "DELETE",
      "/api/bots/household/vault/secrets/GROCER_API_KEY",
    );
  },
};

export const googleAndIntegrationsDomain: ContractDomain = {
  name: "google and integrations",
  fixtures: [
    "google-client-save",
    "google-connect",
    "google-finish",
    "google",
    "google-disconnect",
    "google-client-remove",
    "integrations",
    "integration-connect",
    "integration-check",
    "integration-disconnect",
    "integration-flow",
    "integration-callback",
    "integration-flow-cancel",
    "integration-mcp",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);

    // Connect Google as the app does it: sign in, come back through the app link, finish.
    await ctx.record("google-client-save", "PUT", "/api/google/client", GOOGLE_CLIENT);
    const googleStart = await ctx.record<{ url: string }>(
      "google-connect",
      "POST",
      "/api/google/gmail/connect",
    );
    ctx.google.state.refreshTokenExpiresIn = 7 * 86_400;
    const consented = ctx.google.consent(googleStart.url, { email: "one@gmail.example" });
    const returned = new URL(
      (await ctx.app.inject(`/google/callback?code=${consented.code}&state=${consented.state}`))
        .headers.location as string,
    );
    await ctx.record("google-finish", "POST", "/api/google/finish", {
      flowId: returned.searchParams.get("flow"),
      key: returned.searchParams.get("key"),
    });
    await ctx.record("google", "GET", "/api/google");
    await ctx.record("google-disconnect", "POST", "/api/google/gmail/disconnect");
    await ctx.record("google-client-remove", "DELETE", "/api/google/client");
    // The sign-in address carries values that are new every time.
    const address = new URL(googleStart.url);
    address.searchParams.set("state", "normalized-state");
    address.searchParams.set("code_challenge", "normalized-challenge");
    ctx.fixtures.get("google-connect")!.response = { url: address.toString() };

    // External integrations (OAuth / third-party MCP provider contract).
    await ctx.record("integrations", "GET", "/api/integrations?profile=household");
    await ctx.record("integration-connect", "POST", "/api/integrations/google-calendar/connect", {
      profile: "household",
      fields: { calendar: "primary" },
    });
    await ctx.record("integration-check", "POST", "/api/integrations/google-calendar/check", {
      profile: "household",
    });
    await ctx.record(
      "integration-disconnect",
      "POST",
      "/api/integrations/google-calendar/disconnect",
      { profile: "household" },
    );
    await ctx.record(
      "integration-flow",
      "GET",
      `/api/integrations/flows/${INTEGRATION_FLOW.flowId}?profile=household`,
    );
    await ctx.record(
      "integration-callback",
      "POST",
      `/api/integrations/flows/${INTEGRATION_FLOW.flowId}/callback`,
      {
        profile: "household",
        callbackUrl:
          "http://127.0.0.1:3000/integrations/google/callback?state=fixture&code=fixture",
      },
    );
    await ctx.record(
      "integration-flow-cancel",
      "DELETE",
      `/api/integrations/flows/${INTEGRATION_FLOW.flowId}?profile=household`,
    );
    await ctx.record("integration-mcp", "POST", "/api/integrations/mcp", {
      profile: "household",
      name: "recipes",
      url: "https://mcp.example.test/recipes",
      auth: "bearer",
      token: "fixture-token",
    });
  },
};
