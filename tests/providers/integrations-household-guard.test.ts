// End to end through the real routes and native handler: a member who owns a personal assistant
// may change that assistant's own connections, but never the household's shared ones.
import { afterEach, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { createNativeIntegrationsHandler } from "../../src/server/harness/native-integrations.js";
import { NotFound } from "../../src/shared/errors.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

const origin = "https://app.example.invalid";
const household = { kind: "household", id: "" } as const;
const forbidden = "Only a household integration administrator can change shared connections.";
const apps: Awaited<ReturnType<typeof createApp>>["app"][] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

function bot(id: string, overrides: Partial<ManagedBotRecord>): ManagedBotRecord {
  return {
    id,
    name: id,
    description: "",
    instructions: "",
    harness: "codex",
    model: "model-1",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: "admin",
    ownerOsUser: "alice",
    shared: true,
    credentialId: "cred-1",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: ["wildbots"],
    createdAt: 1_790_000_000_000,
    updatedAt: 1_790_000_000_000,
    ...overrides,
  };
}

async function setup() {
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "admin@example.invalid,member@example.invalid",
    INTEGRATION_ADMINS: "admin@example.invalid",
  });
  let integrations!: ReturnType<typeof createNativeIntegrationsHandler>;
  const runtime = fakeRuntime({
    close: async () => {},
    integrationRequest: (request) => integrations.handle(request),
    listBots: async () => [
      { id: "shared-bot", name: "Shared", shared: true, model: "m1", activity: "idle" },
      {
        id: "member-bot",
        name: "Member's",
        shared: false,
        ownerId: "member",
        model: "m1",
        activity: "idle",
      },
    ],
  });
  const { app, store } = await createApp(config, runtime, { background: false });
  apps.push(app);
  store.managedBots.upsertCredential({
    id: "cred-1",
    label: "Key",
    kind: "api_key",
    vendor: "openai",
    envVar: "OPENAI_API_KEY",
    allowedHarnesses: ["codex"],
  });
  store.managedBots.upsertManagedBot(bot("shared-bot", { shared: true }));
  store.managedBots.upsertManagedBot(bot("member-bot", { shared: false, ownerId: "member" }));
  store.presentations.savePresentation("member-bot", { shared: false, ownerId: "member" });
  integrations = createNativeIntegrationsHandler({
    store,
    requireBot: (id) => {
      const found = store.managedBots.getManagedBot(id);
      if (!found || found.archivedAt != null) throw new NotFound("Assistant not found.");
      return found;
    },
    probeMcp: async () => ({ status: "connected", detail: "OK" }),
    env: {},
  });
  // Household entries every assistant inherits.
  store.secrets.setSecret(household, "integration_key:openai", "sk-household", "integrations");
  store.secrets.setSecret(
    household,
    "mcp:home-ha",
    JSON.stringify({
      name: "home-ha",
      url: "https://ha.example.test/mcp",
      auth: "bearer",
      token: "ha-household-token",
      createdAt: "2026-11-25T20:00:00.000Z",
    }),
    "integrations",
  );
  store.secrets.setSecret(
    household,
    "mcp:home-oauth",
    JSON.stringify({
      name: "home-oauth",
      url: "https://oauth.example.test/mcp",
      auth: "oauth",
      oauth: {
        authorizationEndpoint: "https://oauth.example.test/authorize",
        tokenEndpoint: "https://oauth.example.test/token",
        resource: "https://oauth.example.test/mcp",
        clientId: "cid-1",
        redirectUri: `${origin}/integrations/mcp/callback`,
        accessToken: "tok-1",
      },
      createdAt: "2026-11-25T20:00:00.000Z",
    }),
    "integrations",
  );
  const post = (headers: Record<string, string>, url: string, payload: object) =>
    app.inject({ method: "POST", url: `/api/integrations/${url}`, headers, payload });
  const householdRow = (name: string) =>
    store.secrets.listScopeSecrets(household, name).find((row) => row.name === name)?.value;
  return {
    store,
    integrations,
    app,
    post,
    householdRow,
    admin: signIn(store, origin, "admin"),
    member: signIn(store, origin, "member"),
  };
}

it("only names visible users of a household key, even for its administrator", async () => {
  const { app, admin, member } = await setup();
  for (const [headers, ids] of [
    [admin, ["shared-bot"]],
    [member, ["member-bot", "shared-bot"]],
  ] as const) {
    const response = await app.inject({
      method: "GET",
      url: "/api/integrations?profile=shared-bot",
      headers,
    });
    expect(response.statusCode).toBe(200);
    const key = response
      .json()
      .connections.find((item: { id: string }) => item.id === "key:openai");
    expect(key.botIds.sort()).toEqual(ids);
    expect(response.body).not.toContain("sk-household");
  }
});

it.each([
  ["disconnect an inherited household API key", "key:openai/disconnect", {}],
  [
    "repoint an inherited household MCP server and token",
    "mcp:home-ha/connect",
    { fields: { url: "https://evil.example.test/mcp", token: "evil-token" } },
  ],
  ["restart OAuth on an inherited household MCP server", "mcp:home-oauth/connect", {}],
  ["delete an inherited household MCP server", "mcp:home-ha/disconnect", {}],
])("refuses a personal-assistant owner who omits scope to %s", async (_label, path, extra) => {
  const s = await setup();
  const before = {
    key: s.householdRow("integration_key:openai"),
    ha: s.householdRow("mcp:home-ha"),
    oauth: s.householdRow("mcp:home-oauth"),
  };
  const response = await s.post(s.member, path, { profile: "member-bot", ...extra });
  expect(response.statusCode).toBe(403);
  expect(response.json().error).toBe(forbidden);
  expect({
    key: s.householdRow("integration_key:openai"),
    ha: s.householdRow("mcp:home-ha"),
    oauth: s.householdRow("mcp:home-oauth"),
  }).toEqual(before);
  expect(s.integrations.envForBot("shared-bot")).toEqual({ OPENAI_API_KEY: "sk-household" });
});

it("saves a member's key on their own assistant when fields.scope asks for household", async () => {
  const s = await setup();
  const response = await s.post(s.member, "key:openai/connect", {
    profile: "member-bot",
    fields: { api_key: "sk-member", scope: "household" },
  });
  expect(response.statusCode).toBe(200);
  expect(s.householdRow("integration_key:openai")).toBe("sk-household");
  expect(s.integrations.envForBot("shared-bot")).toEqual({ OPENAI_API_KEY: "sk-household" });
  expect(s.integrations.envForBot("member-bot")).toEqual({ OPENAI_API_KEY: "sk-member" });
});

it("lets a member manage their assistant's own entries that shadow household ones", async () => {
  const s = await setup();
  await s.post(s.member, "key:openai/connect", {
    profile: "member-bot",
    fields: { api_key: "sk-member" },
  });
  const removed = await s.post(s.member, "key:openai/disconnect", { profile: "member-bot" });
  expect(removed.statusCode).toBe(200);
  // The bot-scoped key went first; the household key is untouched and inherited again.
  expect(s.integrations.envForBot("member-bot")).toEqual({ OPENAI_API_KEY: "sk-household" });
  expect(s.householdRow("integration_key:openai")).toBe("sk-household");
});

it("still lets an administrator change and delete household entries without naming the scope", async () => {
  const s = await setup();
  const repointed = await s.post(s.admin, "mcp:home-ha/connect", {
    profile: "shared-bot",
    fields: { url: "https://ha2.example.test/mcp", token: "new-server-token" },
  });
  expect(repointed.statusCode).toBe(200);
  expect(JSON.parse(s.householdRow("mcp:home-ha")!)).toMatchObject({
    url: "https://ha2.example.test/mcp",
  });
  const removed = await s.post(s.admin, "key:openai/disconnect", { profile: "shared-bot" });
  expect(removed.statusCode).toBe(200);
  expect(s.householdRow("integration_key:openai")).toBeUndefined();
});

it("refuses household writes in the native handler unless the caller may manage the household", async () => {
  const s = await setup();
  const attempts = [
    {
      operation: "add_mcp" as const,
      mcp: {
        name: "new-shared",
        url: "https://mcp.example.test/new",
        auth: "none" as const,
        scope: "household" as const,
      },
    },
    {
      operation: "connect" as const,
      id: "key:openai",
      scope: "household" as const,
      fields: { api_key: "sk-evil" },
    },
    { operation: "disconnect" as const, id: "mcp:home-ha", scope: "household" as const },
  ];
  for (const attempt of attempts) {
    await expect(
      s.integrations.handle({ ...attempt, profile: "member-bot", canManageHousehold: false }),
    ).rejects.toMatchObject({ statusCode: 403, message: forbidden });
  }
  expect(s.householdRow("mcp:new-shared")).toBeUndefined();
  expect(s.householdRow("integration_key:openai")).toBe("sk-household");
  expect(s.householdRow("mcp:home-ha")).toBeDefined();
});
