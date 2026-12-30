import { randomBytes } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { hash } from "../../src/server/auth.js";
import { loadConfig } from "../../src/server/config.js";
import { createNativeIntegrationsHandler } from "../../src/server/harness/native-integrations.js";
import { Store } from "../../src/server/store.js";
import { NotFound } from "../../src/shared/errors.js";
import type { IntegrationFlow } from "../../src/shared/integrations.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

const origin = "https://app.example.invalid";
const provider = "https://tools.example.test";
const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** A tool server with its own sign-in, as the server would reach it over the network. */
function toolServer(metadata: Record<string, unknown>) {
  const exchanged: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (url === `${provider}/mcp`)
      return new Headers(init?.headers).get("Authorization")
        ? json({ jsonrpc: "2.0", id: 1, result: {} })
        : json({}, 401);
    if (url === `${provider}/.well-known/oauth-authorization-server`)
      return json({
        issuer: provider,
        authorization_endpoint: `${provider}/authorize`,
        token_endpoint: `${provider}/token`,
        registration_endpoint: `${provider}/register`,
        code_challenge_methods_supported: ["S256"],
        ...metadata,
      });
    if (url === `${provider}/register`) return json({ client_id: "fixture-client" }, 201);
    if (url === `${provider}/token`) {
      exchanged.push(new URLSearchParams(init?.body as string).get("code")!);
      return json({ access_token: "fixture-access", expires_in: 3600 });
    }
    return json({}, 404);
  }) as unknown as typeof fetch;
  return { exchanged, fetchImpl };
}

async function setup(metadata: Record<string, unknown> = {}) {
  const store = new Store(":memory:");
  store.managedBots.upsertCredential({
    id: "cred",
    label: "Test key",
    kind: "api_key",
    vendor: "openai",
    envVar: "OPENAI_API_KEY",
    allowedHarnesses: ["codex"],
  });
  for (const id of ["ranch", "garden"])
    store.managedBots.upsertManagedBot({
      id,
      name: id,
      description: "",
      instructions: "",
      harness: "codex",
      model: "model-1",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "",
      ownerOsUser: "",
      shared: true,
      credentialId: "cred",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
      createdAt: 1,
      updatedAt: 1,
    });
  const { exchanged, fetchImpl } = toolServer(metadata);
  const integrations = createNativeIntegrationsHandler({
    store,
    env: {},
    fetchImpl,
    requireBot: (id) => {
      const bot = store.managedBots.getManagedBot(id);
      if (!bot) throw new NotFound("Assistant not found.");
      return bot;
    },
  });
  const { app } = await createApp(
    loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "admin@example.invalid,other@example.invalid",
      INTEGRATION_ADMINS: "admin@example.invalid,other@example.invalid",
    }),
    fakeRuntime({
      integrationRequest: (input) => integrations.handle(input),
      close: async () => {},
    }),
    {
      store,
      background: false,
      verifyGoogle: async (id) => ({
        sub: id,
        email: `${id}@example.invalid`,
        email_verified: true,
        name: id,
        iat: Math.floor(Date.now() / 1000),
      }),
    },
  );
  apps.push(app);
  const web = signIn(store, origin, "admin");
  const other = signIn(store, origin, "other");
  const token = randomBytes(32).toString("base64url");
  store.accounts.nativeSession(hash(token), "admin", Date.now() + 60_000);
  const native = { authorization: `Bearer ${token}` };

  const start = async (headers: Record<string, string>, extra: Record<string, unknown> = {}) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/integrations/mcp",
      headers,
      payload: { profile: "ranch", name: "tools", url: `${provider}/mcp`, auth: "oauth", ...extra },
    });
    expect(response.statusCode).toBe(200);
    const flow = response.json<IntegrationFlow>();
    const state = new URL(flow.url!).searchParams.get("state")!;
    return {
      flow,
      cookie: response.cookies.find((entry) => entry.path === "/integrations/mcp/callback"),
      returned: `/integrations/mcp/callback?state=${state}&code=fixture-code`,
    };
  };
  const status = async (flow: IntegrationFlow) =>
    (
      await app.inject({
        url: `/api/integrations/flows/${flow.flowId}?profile=ranch`,
        headers: web,
      })
    ).json().status as string;
  const paste = async (
    flow: IntegrationFlow,
    address: string,
    headers: Record<string, string>,
    profile = "ranch",
  ) =>
    (
      await app.inject({
        method: "POST",
        url: `/api/integrations/flows/${flow.flowId}/callback`,
        headers,
        payload: { profile, callbackUrl: address },
      })
    ).json().status as string;
  return { app, store, web, other, native, exchanged, start, status, paste };
}

it("finishes a tool server's sign-in in the browser that started it", async () => {
  const s = await setup();
  const { flow, cookie, returned } = await s.start(s.web);
  expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax" });
  const page = await s.app.inject({ url: returned, cookies: { [cookie!.name]: cookie!.value } });
  expect(page.body).toContain("Authorization received");
  expect(s.exchanged).toEqual(["fixture-code"]);
  expect(await s.status(flow)).toBe("approved");
});

it("leaves a sign-in pending when another browser returns, so a signed-in person must finish it", async () => {
  const s = await setup();
  const { flow, returned } = await s.start(s.web);
  const another = await s.start(s.other, { name: "elsewhere" });
  for (const cookies of [undefined, { [another.cookie!.name]: another.cookie!.value }]) {
    const page = await s.app.inject({ url: returned, ...(cookies ? { cookies } : {}) });
    expect(page.body).toContain("copy this page's address");
    expect(page.body).not.toContain("fixture-code");
  }
  expect(s.exchanged).toEqual([]);
  expect(await s.status(flow)).toBe("pending");
  // The address belongs to one assistant's sign-in and finishes no other.
  expect(await s.paste(flow, origin + returned, s.web, "garden")).toBe("expired");
  expect(await s.paste(another.flow, origin + returned, s.web)).toBe("expired");
  expect(s.exchanged).toEqual([]);
  expect(await s.paste(flow, origin + returned, s.web)).toBe("approved");
  expect(s.exchanged).toEqual(["fixture-code"]);
});

it.each([
  { name: "sign-out", url: "/api/auth/logout", payload: undefined },
  { name: "another sign-in", url: "/api/auth/google", payload: { credential: "other" } },
])("drops a browser's unfinished sign-in at $name", async ({ url, payload }) => {
  const s = await setup();
  const { cookie } = await s.start(s.web);
  const response = await s.app.inject({
    method: "POST",
    url,
    headers: payload ? { origin } : s.web,
    ...(payload !== undefined ? { payload } : {}),
  });
  expect(response.statusCode).toBe(200);
  expect(response.cookies).toContainEqual(
    expect.objectContaining({ name: cookie!.name, path: cookie!.path, value: "" }),
  );
});

it("keeps a browser's sign-in key until an answer settles that sign-in", async () => {
  const s = await setup();
  const mine = await s.start(s.web);
  const other = await s.start(s.other, { name: "elsewhere" });
  const visit = async (returned: string) =>
    (
      await s.app.inject({
        url: returned,
        cookies: { [mine.cookie!.name]: mine.cookie!.value },
      })
    ).cookies.map(({ name, value }) => ({ name, value }));
  expect(await visit(other.returned)).toEqual([]);
  expect(await visit(mine.returned)).toEqual([{ name: mine.cookie!.name, value: "" }]);
});

it("returns the app's sign-in to the app, which finishes it under its own session", async () => {
  const s = await setup();
  const { flow, cookie, returned } = await s.start(s.native, { appReturn: true });
  expect(cookie).toBeUndefined();
  const back = await s.app.inject({ url: returned });
  expect(back.statusCode).toBe(302);
  const address = back.headers.location!;
  expect(address).toMatch(/^agentinterface:\/\/integrations\/callback\?/);
  expect(s.exchanged).toEqual([]);
  expect(await s.paste(flow, address, s.native)).toBe("approved");
});

it("shows an app from before that return how to finish by hand", async () => {
  const s = await setup();
  const { flow, returned } = await s.start(s.native);
  const page = await s.app.inject({ url: returned });
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain("copy this page's address");
  expect(await s.status(flow)).toBe("pending");
  expect(await s.paste(flow, origin + returned, s.native)).toBe("approved");
});

it.each([
  ["another provider's name", {}, "&iss=https%3A%2F%2Fother.example.test", "error"],
  [
    "no name when it promised one",
    { authorization_response_iss_parameter_supported: true },
    "",
    "error",
  ],
  [
    "its own name",
    { authorization_response_iss_parameter_supported: true },
    `&iss=${encodeURIComponent(provider)}`,
    "approved",
  ],
])("checks who answered a sign-in: %s", async (_, metadata, suffix, expected) => {
  const s = await setup(metadata);
  const { flow, cookie, returned } = await s.start(s.web);
  await s.app.inject({ url: returned + suffix, cookies: { [cookie!.name]: cookie!.value } });
  expect(await s.status(flow)).toBe(expected);
  expect(s.exchanged).toEqual(expected === "approved" ? ["fixture-code"] : []);
});

it("refuses a pasted answer that names two providers", async () => {
  const s = await setup();
  const { flow, returned } = await s.start(s.web);
  const address = `${origin}${returned}&iss=${encodeURIComponent(provider)}&iss=https%3A%2F%2Fother.example.test`;
  expect(await s.paste(flow, address, s.web)).toBe("error");
  expect(s.exchanged).toEqual([]);
});
