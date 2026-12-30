/** Custom MCP servers with no dynamic registration, using a client created in advance. */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServerStore } from "../../src/server/harness/mcp-server-store.js";
import { createNativeIntegrationsHandler } from "../../src/server/harness/native-integrations.js";
import { NotFound } from "../../src/shared/errors.js";
import { Store } from "../../src/server/store.js";
import type { CustomMcpInput, IntegrationFlow } from "../../src/shared/integrations.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** An MCP server whose authorization server registers no clients. */
function setup(issuer = "https://login.example.test", scopes = ["notes.read", "offline_access"]) {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  store.managedBots.upsertCredential({
    id: "cred",
    label: "Test key",
    kind: "api_key",
    vendor: "openai",
    envVar: "OPENAI_API_KEY",
    allowedHarnesses: ["codex"],
  });
  store.managedBots.upsertManagedBot({
    id: "alpha",
    name: "Alpha",
    description: "",
    instructions: "",
    harness: "codex",
    model: "model-1",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: "one",
    ownerOsUser: "alice",
    shared: true,
    credentialId: "cred",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: ["wildbots"],
  });
  const tokenRequests: URLSearchParams[] = [];
  const requested: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    requested.push(url);
    if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp")
      return json({
        resource: "https://mcp.example.test/mcp",
        authorization_servers: [issuer],
        scopes_supported: ["notes.read"],
      });
    if (url === `${issuer}/.well-known/oauth-authorization-server`)
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        scopes_supported: scopes,
        code_challenge_methods_supported: ["S256"],
      });
    if (url === `${issuer}/token`) {
      tokenRequests.push(new URLSearchParams(init?.body as URLSearchParams | string));
      return json({ access_token: "access-value", refresh_token: "refresh-value" });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const handler = createNativeIntegrationsHandler({
    store,
    requireBot: (id) => {
      const bot = store.managedBots.getManagedBot(id);
      if (!bot) throw new NotFound("Assistant not found.");
      return bot;
    },
    env: {},
    fetchImpl,
    probeMcp: async (url) => {
      requested.push(url);
      return { status: "connected", detail: "Reachable." };
    },
  });
  const add = (mcp: Partial<CustomMcpInput> = {}, canManageHousehold = true) =>
    handler.handle({
      operation: "add_mcp",
      profile: "alpha",
      redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
      canManageHousehold,
      mcp: {
        name: "notes",
        url: "https://mcp.example.test/mcp",
        auth: "oauth",
        scope: "bot",
        ...mcp,
      },
    }) as Promise<IntegrationFlow>;
  return { store, handler, add, tokenRequests, requested };
}

const client = { clientId: "household-client", clientSecret: "household-secret-value" };

describe("a custom MCP server without dynamic registration", () => {
  it("says an administrator has to add a client", async () => {
    await expect(setup().add()).rejects.toThrow("client ID and secret created in advance");
  });

  it("signs in with the administrator's client, asks for offline access and hides the secret", async () => {
    const { add, handler, tokenRequests } = setup();
    const started = await add(client);
    const asked = new URL(started.url!);
    expect(asked.searchParams.get("client_id")).toBe(client.clientId);
    expect(asked.searchParams.get("scope")).toBe("notes.read offline_access");
    expect(asked.href).not.toContain(client.clientSecret);

    const finished = await handler.handle({
      operation: "callback",
      profile: "default",
      canManageHousehold: true,
      callbackUrl: `https://wildbots.example.test/integrations/mcp/callback?code=c&state=${asked.searchParams.get("state")}`,
    });
    expect(finished).toMatchObject({ status: "approved" });
    expect(tokenRequests[0]!.get("client_secret")).toBe(client.clientSecret);
    expect(
      createHash("sha256").update(tokenRequests[0]!.get("code_verifier")!).digest("base64url"),
    ).toBe(asked.searchParams.get("code_challenge"));

    const listed = JSON.stringify(
      await handler.handle({ operation: "list", profile: "alpha", canManageHousehold: false }),
    );
    expect(listed).toContain("notes");
    for (const secret of [client.clientSecret, "access-value", "refresh-value"])
      expect(listed).not.toContain(secret);

    // Reconnecting keeps the client; nobody has to find the secret again.
    const again = (await handler.handle({
      operation: "connect",
      profile: "alpha",
      id: "mcp:notes",
      redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
      canManageHousehold: false,
    })) as IntegrationFlow;
    expect(new URL(again.url!).searchParams.get("client_id")).toBe(client.clientId);
  });

  it("asks Google for lasting access, which it grants by parameter rather than by scope", async () => {
    const { add } = setup("https://accounts.google.com", ["notes.read"]);
    const asked = new URL((await add(client)).url!);
    expect(asked.searchParams.get("access_type")).toBe("offline");
    expect(asked.searchParams.get("prompt")).toBe("consent");
  });

  it.each<[string, Partial<CustomMcpInput>, boolean, string]>([
    ["a member who is not an administrator", client, false, "Only a household administrator"],
    ["a secret with no client ID", { clientSecret: "s" }, true, "client ID that goes with"],
    ["a client on a server that does not use OAuth", { ...client, auth: "none" }, true, "OAuth"],
    [
      "Google's Gmail server",
      { url: "https://gmailmcp.googleapis.com/mcp/v1" },
      true,
      "Connect Google",
    ],
    [
      "Google's Calendar server",
      { url: "https://calendarmcp.googleapis.com/mcp/v1self", auth: "bearer", token: "t" },
      true,
      "Connect Google",
    ],
    [
      "Gmail's server written with a trailing dot",
      { url: "https://gmailmcp.googleapis.com./mcp/v1self", auth: "none" },
      true,
      "Connect Google",
    ],
    [
      "Calendar's server in capitals with two trailing dots",
      { url: "https://CalendarMCP.GoogleAPIs.com../mcp/v1self", auth: "bearer", token: "t" },
      true,
      "Connect Google",
    ],
    [
      "Gmail's server with encoded dots",
      { url: "https://gmailmcp%2Egoogleapis%2Ecom%2E/mcp/v1self", auth: "none" },
      true,
      "Connect Google",
    ],
  ])("refuses %s", async (_, mcp, admin, message) => {
    const { add, requested } = setup();
    await expect(add(mcp, admin)).rejects.toThrow(message);
    expect(requested).toEqual([]);
  });

  it.each(["none", "oauth"] as const)(
    "refuses to move a saved %s connection to Google's Gmail server",
    async (auth) => {
      const { store, handler, requested } = setup();
      const mcpStore = createMcpServerStore(store);
      const scope = { kind: "bot" as const, id: "alpha" };
      mcpStore.put(scope, {
        name: "notes",
        url: "https://mcp.example.test/mcp",
        auth,
        createdAt: "2026-05-01T00:00:00.000Z",
      });
      await expect(
        handler.handle({
          operation: "connect",
          profile: "alpha",
          id: "mcp:notes",
          fields: { url: "https://gmailmcp.googleapis.com./mcp/v1self" },
          redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
          canManageHousehold: true,
        }),
      ).rejects.toThrow("Connect Google");
      expect(mcpStore.get(scope, "notes")?.url).toBe("https://mcp.example.test/mcp");
      expect(requested).toEqual([]);
    },
  );
});

describe("a Google mail or calendar server saved before it was refused", () => {
  function stored(url: string) {
    const test = setup();
    const scope = { kind: "bot" as const, id: "alpha" };
    createMcpServerStore(test.store).put(scope, {
      name: "mail",
      url,
      auth: "oauth",
      oauth: {
        authorizationEndpoint: "https://accounts.google.com/authorize",
        tokenEndpoint: "https://accounts.google.com/token",
        issuer: "https://accounts.google.com",
        resource: url,
        clientId: "c",
        redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
        accessToken: "google-access",
        refreshToken: "google-refresh",
        expiresAt: 1,
      },
      createdAt: "2026-05-01T00:00:00.000Z",
    });
    return test;
  }

  it.each([
    "https://gmailmcp.googleapis.com/mcp/v1self",
    "https://calendarmcp.googleapis.com./mcp/v1self",
  ])("is never opened or contacted: %s", async (url) => {
    const { handler, requested } = stored(url);

    expect(handler.mcpServersForBot("alpha")).toEqual([]);
    expect(await handler.prepareMcpServersForBot("alpha", ["mail"])).toEqual([]);
    const listed = await handler.handle({
      operation: "list",
      profile: "alpha",
      refresh: true,
      canManageHousehold: true,
    });
    const checked = await handler.handle({
      operation: "check",
      profile: "alpha",
      id: "mcp:mail",
      canManageHousehold: true,
    });
    const refusal = { status: "unavailable", detail: expect.stringContaining("Connect Google") };
    expect(listed).toMatchObject({
      connections: expect.arrayContaining([expect.objectContaining(refusal)]),
    });
    expect(checked).toMatchObject(refusal);
    await expect(
      handler.handle({
        operation: "connect",
        profile: "alpha",
        id: "mcp:mail",
        canManageHousehold: true,
      }),
    ).rejects.toThrow("Connect Google");
    expect(requested).toEqual([]);
  });
});
