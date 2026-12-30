import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InvalidInput, NotFound } from "../../src/shared/errors.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";
import type {
  IntegrationCatalog,
  IntegrationConnection,
  IntegrationFlow,
  IntegrationRequest,
} from "../../src/shared/integrations.js";
import {
  createNativeIntegrationsHandler,
  type McpProbeResult,
} from "../../src/server/harness/native-integrations.js";
import { Store } from "../../src/server/store.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** These cases act as a household administrator unless they say otherwise. */
function createHandler(options: Parameters<typeof createNativeIntegrationsHandler>[0]) {
  const handler = createNativeIntegrationsHandler(options);
  return {
    ...handler,
    handle: (
      input: Omit<IntegrationRequest, "canManageHousehold"> & { canManageHousehold?: boolean },
    ) => handler.handle({ canManageHousehold: true, ...input }),
  };
}

function setup(
  options: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    nowMs?: () => number;
    useDefaultProbe?: boolean;
  } = {},
) {
  const store = new Store(":memory:");
  store.managedBots.upsertCredential({
    id: "cred-1",
    label: "Test key",
    kind: "api_key",
    vendor: "openai",
    envVar: "OPENAI_API_KEY",
    allowedHarnesses: ["codex"],
  });
  const mkBot = (
    id: string,
    name: string,
    overrides: Partial<ManagedBotRecord> = {},
  ): ManagedBotRecord => ({
    id,
    name,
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
    credentialId: "cred-1",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: ["wildbots"],
    createdAt: 1_790_000_000_000,
    updatedAt: 1_790_000_000_000,
    ...overrides,
  });
  store.managedBots.upsertManagedBot(mkBot("alpha", "Alpha"));
  store.managedBots.upsertManagedBot(mkBot("beta", "Beta"));
  store.managedBots.upsertManagedBot(
    mkBot("personal-one", "Personal One", { shared: false, ownerId: "one" }),
  );
  store.managedBots.upsertManagedBot(
    mkBot("personal-one-b", "Personal One B", { shared: false, ownerId: "one" }),
  );
  store.managedBots.upsertManagedBot(
    mkBot("personal-two", "Personal Two", { shared: false, ownerId: "two" }),
  );
  const requireBot = (id: string) => {
    const bot = store.managedBots.getManagedBot(id);
    if (!bot || bot.archivedAt != null) throw new NotFound("Assistant not found.");
    return bot;
  };
  const probeMcp = vi.fn(
    async (_url: string, _token: string | undefined): Promise<McpProbeResult> => ({
      status: "connected",
      detail: "Reachable at https://mcp.example.test.",
    }),
  );
  const handler = createHandler({
    store,
    requireBot,
    env: options.env ?? { OPENAI_API_KEY: "host-openai-key" },
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.useDefaultProbe ? {} : { probeMcp }),
    now: () => "2026-11-25T20:00:00.000Z",
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
  cleanups.push(() => store.close());
  return { store, handler, probeMcp };
}

describe("native integrations and custom MCP manager", () => {
  it("reports the effective key audience and the credential left after scoped removal", async () => {
    const { handler } = setup();
    const id = "key:openai";
    for (const [profile, scope] of [
      ["alpha", "household"],
      ["personal-one", "owner"],
      ["beta", "bot"],
    ] as const) {
      await handler.handle({
        operation: "connect",
        profile,
        scope,
        id,
        fields: { api_key: "stored-" + scope },
      });
    }
    const key = async (profile: string) =>
      (
        (await handler.handle({ operation: "list", profile })) as IntegrationCatalog
      ).connections.find((item) => item.id === id)!;
    const shared = await key("alpha");
    expect(shared.botIds.sort()).toEqual(["alpha", "personal-two"]);
    expect(shared.fallback).toBe("host_env");
    const personal = await key("personal-one");
    expect(personal.botIds.sort()).toEqual(["personal-one", "personal-one-b"]);
    expect(personal.fallback).toBe("household");
    expect(
      await handler.handle({ operation: "disconnect", profile: "alpha", scope: "household", id }),
    ).toMatchObject({
      owner: "Host environment",
      status: "connected",
      actions: { disconnect: false },
    });
    expect((await key("beta")).fallback).toBe("host_env");
    expect(handler.envForBot("beta").OPENAI_API_KEY).toBe("stored-bot");
  });
  it("no longer offers a Brave Search key, but still shows and removes a saved one", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("{}"));
    const { store, handler } = setup({
      env: { BRAVE_API_KEY: "host-brave-key" },
      fetchImpl,
    });
    const brave = async (profile: string) =>
      (
        (await handler.handle({ operation: "list", profile })) as IntegrationCatalog
      ).connections.find((item) => item.id === "key:brave");

    expect(await brave("alpha")).toBeUndefined();
    await expect(
      handler.handle({
        operation: "connect",
        profile: "alpha",
        id: "key:brave",
        fields: { api_key: "new-brave-key" },
      }),
    ).rejects.toThrow(InvalidInput);
    expect(await brave("alpha")).toBeUndefined();

    // A key saved by an earlier release.
    store.secrets.setSecret(
      { kind: "household", id: "" },
      "integration_key:brave",
      "saved-brave-key",
      "integrations",
    );
    const saved = await brave("alpha");
    expect(saved).toMatchObject({
      status: "configured",
      scope: "household",
      setup: [],
      actions: { connect: false, check: false, disconnect: true },
    });
    expect(saved?.detail).toContain("no web search tool");
    expect(JSON.stringify(saved)).not.toContain("saved-brave-key");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(handler.envForBot("alpha").BRAVE_API_KEY).toBe("saved-brave-key");

    await handler.handle({
      operation: "disconnect",
      profile: "alpha",
      scope: "household",
      id: "key:brave",
    });
    expect(await brave("alpha")).toBeUndefined();
    expect(handler.envForBot("alpha")).toEqual({});
  });

  it("lists env-configured and vault-stored API keys without exposing secrets, and isolates per bot", async () => {
    const { store, handler } = setup();
    const initial = (await handler.handle({
      operation: "list",
      profile: "alpha",
    })) as IntegrationCatalog;
    expect(initial.profile).toBe("alpha");
    const openai = initial.connections.find((c) => c.id === "key:openai");
    const github = initial.connections.find((c) => c.id === "key:github");
    expect(openai).toMatchObject({
      status: "connected",
      owner: "Host environment",
      actions: { disconnect: false },
    });
    expect(github).toMatchObject({
      status: "not_connected",
      actions: { connect: true, disconnect: false },
    });

    const secretKey = "github-secret-token-canary";
    const connected = (await handler.handle({
      operation: "connect",
      profile: "alpha",
      id: "key:github",
      fields: { api_key: secretKey },
    })) as IntegrationFlow;
    expect(connected).toMatchObject({
      kind: "connected",
      status: "approved",
      connectionId: "key:github",
    });

    // Alpha sees GitHub connected and gets GITHUB_TOKEN in envForBot; Beta does not.
    const afterAlpha = (await handler.handle({
      operation: "list",
      profile: "alpha",
    })) as IntegrationCatalog;
    expect(afterAlpha.connections.find((c) => c.id === "key:github")).toMatchObject({
      status: "connected",
      owner: "WildBots vault",
      actions: { disconnect: true },
    });
    expect(JSON.stringify(afterAlpha)).not.toContain(secretKey);
    expect(handler.envForBot("alpha")).toEqual({ GITHUB_TOKEN: secretKey });
    expect(handler.envForBot("beta")).toEqual({});

    // Internal integration_key:* secrets are hidden from model-accessible listSecrets/getSecret.
    expect(await store.secrets.listSecrets({ botId: "alpha", shared: true })).not.toContain(
      "integration_key:github",
    );
    expect(
      await store.secrets.getSecret({ botId: "alpha", shared: true }, "integration_key:github"),
    ).toBeUndefined();

    // Disconnecting removes the stored secret.
    const disconnected = (await handler.handle({
      operation: "disconnect",
      profile: "alpha",
      id: "key:github",
    })) as IntegrationConnection;
    expect(disconnected.status).toBe("not_connected");
    expect(handler.envForBot("alpha")).toEqual({});
  });

  it("adds, checks, attaches, and removes custom HTTP MCP servers with encrypted bearer tokens", async () => {
    const { store, handler, probeMcp } = setup();
    const bearerToken = "mcp-bearer-secret-canary-99";
    const flow = (await handler.handle({
      operation: "add_mcp",
      profile: "alpha",
      mcp: {
        name: "linear",
        url: "https://mcp.example.test/linear",
        auth: "bearer",
        token: bearerToken,
      },
    })) as IntegrationFlow;
    expect(flow).toMatchObject({
      kind: "connected",
      status: "approved",
      connectionId: "mcp:linear",
    });
    expect(probeMcp).toHaveBeenCalledWith("https://mcp.example.test/linear", bearerToken);

    // Automatically enabled on the bot and returned by mcpServersForBot.
    expect(store.managedBots.getManagedBot("alpha")?.enabledMcpServers).toContain("linear");
    expect(handler.mcpServersForBot("alpha")).toEqual([
      {
        name: "linear",
        transport: "http",
        url: "https://mcp.example.test/linear",
        headers: { Authorization: `Bearer ${bearerToken}` },
      },
    ]);
    expect(handler.mcpServersForBot("beta")).toEqual([]);

    // Catalog lists it without ever leaking the bearer token.
    const catalog = (await handler.handle({
      operation: "list",
      profile: "alpha",
    })) as IntegrationCatalog;
    const item = catalog.connections.find((c) => c.id === "mcp:linear");
    expect(item).toMatchObject({
      id: "mcp:linear",
      name: "linear",
      category: "custom",
      status: "connected",
      account: "https://mcp.example.test",
    });
    expect(JSON.stringify(catalog)).not.toContain(bearerToken);

    // Model secret_list/secret_get cannot read mcp:linear directly, and redactForBot redacts the bearer token.
    expect(
      await store.secrets.getSecret({ botId: "alpha", shared: true }, "mcp:linear"),
    ).toBeUndefined();
    expect(store.secrets.redactForBot("alpha", `Auth: ${bearerToken}`)).toBe("Auth: [REDACTED]");

    // Check refreshes probe status.
    probeMcp.mockResolvedValueOnce({ status: "unavailable", detail: "HTTP 503" });
    const checked = (await handler.handle({
      operation: "check",
      profile: "alpha",
      id: "mcp:linear",
    })) as IntegrationConnection;
    expect(checked).toMatchObject({ status: "unavailable", detail: "HTTP 503" });

    // Disconnect deletes the server and removes it from enabledMcpServers.
    expect(
      await handler.handle({ operation: "disconnect", profile: "alpha", id: "mcp:linear" }),
    ).toEqual({ ok: true });
    expect(handler.mcpServersForBot("alpha")).toEqual([]);
    expect(store.managedBots.getManagedBot("alpha")?.enabledMcpServers).not.toContain("linear");
  });

  it("refuses reserved MCP names, cloud metadata URLs, embedded URL credentials, missing oauth callback URI, and missing bearer tokens", async () => {
    const { handler } = setup();
    await expect(
      handler.handle({
        operation: "add_mcp",
        profile: "alpha",
        mcp: { name: "wildbots", url: "https://mcp.example.test", auth: "none" },
      }),
    ).rejects.toThrow(InvalidInput);

    for (const badUrl of [
      "file:///etc/passwd",
      "https://user:pass@mcp.example.test/mcp",
      "http://169.254.169.254/latest/meta-data",
      "http://metadata.google.internal/computeMetadata/v1/",
    ]) {
      await expect(
        handler.handle({
          operation: "add_mcp",
          profile: "alpha",
          mcp: { name: "bad", url: badUrl, auth: "none" },
        }),
      ).rejects.toThrow(InvalidInput);
    }

    await expect(
      handler.handle({
        operation: "add_mcp",
        profile: "alpha",
        mcp: { name: "oauthsrv", url: "https://mcp.example.test", auth: "oauth" },
      }),
    ).rejects.toThrow(InvalidInput);

    await expect(
      handler.handle({
        operation: "add_mcp",
        profile: "alpha",
        mcp: { name: "notok", url: "https://mcp.example.test", auth: "bearer", token: "   " },
      }),
    ).rejects.toThrow(InvalidInput);

    await expect(
      handler.handle({ operation: "check", profile: "alpha", id: "mcp:missing" }),
    ).rejects.toThrow(NotFound);
  });

  it("supports household, owner, and bot scopes for MCP servers and API keys with per-bot enablement and precedence", async () => {
    const { store, handler } = setup();

    // Configure Home Assistant MCP once at household scope.
    await handler.handle({
      operation: "add_mcp",
      profile: "alpha",
      mcp: {
        name: "home-assistant",
        url: "https://ha.example.test/mcp",
        auth: "bearer",
        token: "ha-household-token-123",
        scope: "household",
      },
    });
    // Both alpha and beta see it in mcpServersForBot without duplicating secrets, while only alpha enabled it so far.
    expect(handler.mcpServersForBot("alpha").map((s) => s.name)).toContain("home-assistant");
    expect(handler.mcpServersForBot("beta").map((s) => s.name)).toContain("home-assistant");
    expect(store.managedBots.getManagedBot("alpha")?.enabledMcpServers).toContain("home-assistant");
    expect(store.managedBots.getManagedBot("beta")?.enabledMcpServers).not.toContain(
      "home-assistant",
    );

    // Owner scope is refused on shared bots, allowed on personal bots, and isolated to that owner's personal bots.
    await expect(
      handler.handle({
        operation: "add_mcp",
        profile: "alpha",
        mcp: {
          name: "priv",
          url: "https://priv.example.test/mcp",
          auth: "none",
          scope: "owner",
        },
      }),
    ).rejects.toThrow(InvalidInput);

    await handler.handle({
      operation: "add_mcp",
      profile: "personal-one",
      mcp: {
        name: "personal-github",
        url: "https://gh.example.test/mcp",
        auth: "bearer",
        token: "owner-one-token-secret",
        scope: "owner",
      },
    });
    expect(handler.mcpServersForBot("personal-one").map((s) => s.name)).toContain(
      "personal-github",
    );
    expect(handler.mcpServersForBot("personal-one-b").map((s) => s.name)).toContain(
      "personal-github",
    );
    expect(handler.mcpServersForBot("personal-two").map((s) => s.name)).not.toContain(
      "personal-github",
    );
    expect(handler.mcpServersForBot("alpha").map((s) => s.name)).not.toContain("personal-github");

    // Scoped API key precedence: household applies to everyone, bot overrides household.
    await handler.handle({
      operation: "connect",
      profile: "alpha",
      id: "key:github",
      scope: "household",
      fields: { api_key: "github-household-key" },
    });
    expect(handler.envForBot("alpha").GITHUB_TOKEN).toBe("github-household-key");
    expect(handler.envForBot("beta").GITHUB_TOKEN).toBe("github-household-key");

    await handler.handle({
      operation: "connect",
      profile: "alpha",
      id: "key:github",
      scope: "bot",
      fields: { api_key: "github-alpha-override" },
    });
    expect(handler.envForBot("alpha").GITHUB_TOKEN).toBe("github-alpha-override");
    expect(handler.envForBot("beta").GITHUB_TOKEN).toBe("github-household-key");

    // Disconnecting household MCP cleans up across affected bots.
    await handler.handle({
      operation: "disconnect",
      profile: "beta",
      id: "mcp:home-assistant",
      scope: "household",
    });
    expect(handler.mcpServersForBot("alpha").map((s) => s.name)).not.toContain("home-assistant");
    expect(store.managedBots.getManagedBot("alpha")?.enabledMcpServers).not.toContain(
      "home-assistant",
    );
  });

  it("completes full MCP OAuth 2.0 discovery, RFC 7591 DCR, PKCE S256 callback, single-flight refresh, and invalid_grant expiry (including T3 Code loopback /mcp)", async () => {
    let clockMs = 1_790_000_000_000;
    let refreshCount = 0;
    let refreshMode: "ok" | "invalid_grant" = "ok";
    let capturedChallenge = "";
    let capturedTokenParams: URLSearchParams | undefined;

    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "http://127.0.0.1:13773/mcp") {
        const auth = new Headers(init?.headers).get("Authorization");
        if (!auth) {
          return new Response(JSON.stringify({ error: "unauthorized" }), {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="http://127.0.0.1:13773/.well-known/oauth-protected-resource/mcp", scope="orchestration:read orchestration:operate"',
            },
          });
        }
        if (auth === "Bearer t3-access-v1" || auth === "Bearer t3-access-v2") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("unauthorized", { status: 401 });
      }
      if (url === "http://127.0.0.1:13773/.well-known/oauth-protected-resource/mcp") {
        return new Response(
          JSON.stringify({
            resource: "http://127.0.0.1:13773/mcp",
            authorization_servers: ["http://127.0.0.1:13773"],
            scopes_supported: ["orchestration:read", "orchestration:operate"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "http://127.0.0.1:13773/.well-known/oauth-authorization-server") {
        return new Response(
          JSON.stringify({
            issuer: "http://127.0.0.1:13773",
            authorization_endpoint: "http://127.0.0.1:13773/oauth/authorize",
            token_endpoint: "http://127.0.0.1:13773/oauth/token",
            registration_endpoint: "http://127.0.0.1:13773/oauth/register",
            code_challenge_methods_supported: ["S256"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "http://127.0.0.1:13773/oauth/register") {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as { redirect_uris: string[] };
        expect(body.redirect_uris).toEqual([
          "https://wildbots.example.test/integrations/mcp/callback",
        ]);
        return new Response(
          JSON.stringify({ client_id: "dcr-client-123", client_secret: "dcr-secret-canary-456" }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "http://127.0.0.1:13773/oauth/token") {
        const rawBody = typeof init?.body === "string" ? init.body : "";
        const params = new URLSearchParams(rawBody);
        capturedTokenParams = params;
        if (params.get("grant_type") === "authorization_code") {
          const verifier = params.get("code_verifier") ?? "";
          const computed = createHash("sha256").update(verifier).digest("base64url");
          expect(computed).toBe(capturedChallenge);
          return new Response(
            JSON.stringify({
              access_token: "t3-access-v1",
              refresh_token: "t3-refresh-v1",
              expires_in: 300,
              scope: "orchestration:read orchestration:operate",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (params.get("grant_type") === "refresh_token") {
          refreshCount += 1;
          if (refreshMode === "invalid_grant") {
            return new Response(JSON.stringify({ error: "invalid_grant" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              access_token: "t3-access-v2",
              refresh_token: "t3-refresh-v2",
              expires_in: 3600,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { store, handler } = setup({
      fetchImpl: fakeFetch,
      nowMs: () => clockMs,
      useDefaultProbe: true,
    });

    // 1. Start OAuth flow for T3 Code /mcp at household scope.
    const started = (await handler.handle({
      operation: "add_mcp",
      profile: "alpha",
      redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
      mcp: {
        name: "t3code",
        url: "http://127.0.0.1:13773/mcp",
        auth: "oauth",
        scope: "household",
      },
    })) as IntegrationFlow;
    expect(started).toMatchObject({
      kind: "redirect",
      status: "pending",
      connectionId: "mcp:t3code",
      callbackInput: true,
    });
    const authUrl = new URL(started.url!);
    expect(authUrl.origin + authUrl.pathname).toBe("http://127.0.0.1:13773/oauth/authorize");
    expect(authUrl.searchParams.get("client_id")).toBe("dcr-client-123");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("scope")).toBe("orchestration:read orchestration:operate");
    expect(authUrl.searchParams.get("resource")).toBe("http://127.0.0.1:13773/mcp");
    capturedChallenge = authUrl.searchParams.get("code_challenge")!;
    const state = authUrl.searchParams.get("state")!;

    // 2. Complete browser callback (simulating public callback with profile: "default").
    const finished = (await handler.handle({
      operation: "callback",
      profile: "default",
      callbackUrl: `https://wildbots.example.test/integrations/mcp/callback?state=${state}&code=auth-code-xyz`,
    })) as IntegrationFlow;
    expect(finished).toMatchObject({
      kind: "connected",
      status: "approved",
      connectionId: "mcp:t3code",
    });
    expect(capturedTokenParams?.get("client_secret")).toBe("dcr-secret-canary-456");

    // 3. Replaying the same single-use state fails as expired!
    const replay = (await handler.handle({
      operation: "callback",
      profile: "default",
      callbackUrl: `https://wildbots.example.test/integrations/mcp/callback?state=${state}&code=auth-code-xyz`,
    })) as IntegrationFlow;
    expect(replay.status).toBe("expired");

    // 4. Transcript redaction redacts OAuth accessToken, refreshToken, and clientSecret.
    expect(
      store.secrets.redactForBot(
        "alpha",
        "tokens: t3-access-v1 t3-refresh-v1 dcr-secret-canary-456",
      ),
    ).toBe("tokens: [REDACTED] [REDACTED] [REDACTED]");

    // 5. Advance clock near expiry -> concurrent prepareMcpServersForBot calls coalesce to ONE refresh!
    clockMs += 260_000;
    const [prepA, prepB] = await Promise.all([
      handler.prepareMcpServersForBot("alpha"),
      handler.prepareMcpServersForBot("beta"),
    ]);
    expect(refreshCount).toBe(1);
    expect(prepA.find((s) => s.name === "t3code")?.headers?.Authorization).toBe(
      "Bearer t3-access-v2",
    );
    expect(prepB.find((s) => s.name === "t3code")?.headers?.Authorization).toBe(
      "Bearer t3-access-v2",
    );

    // 6. When refresh fails with invalid_grant, status flips to expired and Reconnect starts a fresh OAuth flow.
    clockMs += 3_600_000;
    refreshMode = "invalid_grant";
    const afterInvalid = await handler.prepareMcpServersForBot("alpha");
    expect(afterInvalid.find((s) => s.name === "t3code")).toBeUndefined();
    const listAfter = (await handler.handle({
      operation: "list",
      profile: "alpha",
    })) as IntegrationCatalog;
    expect(listAfter.connections.find((c) => c.id === "mcp:t3code")).toMatchObject({
      status: "expired",
      scope: "household",
      auth: "oauth",
    });

    const reconnect = (await handler.handle({
      operation: "connect",
      profile: "alpha",
      id: "mcp:t3code",
      redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
    })) as IntegrationFlow;
    expect(reconnect).toMatchObject({ kind: "redirect", status: "pending" });
    // Cancel works cleanly.
    const cancelled = (await handler.handle({
      operation: "cancel",
      profile: "alpha",
      flowId: reconnect.flowId!,
    })) as IntegrationFlow;
    expect(cancelled.status).toBe("cancelled");
  });

  it("enforces OAuth flow profile binding, disconnect cancellation, URL replacement isolation, disabled-server skipping, and shared-only default profile", async () => {
    let clockMs = 1_790_000_000_000;
    let refreshCount = 0;
    let registerCalls = 0;

    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "http://127.0.0.1:14001/mcp" || url === "http://127.0.0.1:14002/mcp") {
        const origin = new URL(url).origin;
        const auth = new Headers(init?.headers).get("Authorization");
        if (!auth) {
          return new Response("unauthorized", {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/.well-known/oauth-protected-resource/mcp")) {
        const origin = new URL(url).origin;
        return new Response(
          JSON.stringify({
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        const origin = new URL(url).origin;
        return new Response(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/oauth/authorize`,
            token_endpoint: `${origin}/oauth/token`,
            registration_endpoint: `${origin}/oauth/register`,
            code_challenge_methods_supported: ["S256"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/oauth/register")) {
        registerCalls += 1;
        return new Response(
          JSON.stringify({
            client_id: `client-${registerCalls}`,
            client_secret: `sec-${registerCalls}`,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/oauth/token")) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        if (params.get("grant_type") === "refresh_token") {
          refreshCount += 1;
        }
        return new Response(
          JSON.stringify({
            access_token: `tok-${params.get("client_id")}-${refreshCount}`,
            refresh_token: `ref-${params.get("client_id")}`,
            expires_in: 120,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { store, handler } = setup({
      fetchImpl: fakeFetch,
      nowMs: () => clockMs,
      useDefaultProbe: true,
    });

    // Connect OAuth server on alpha.
    const started = (await handler.handle({
      operation: "add_mcp",
      profile: "alpha",
      redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
      mcp: { name: "srv", url: "http://127.0.0.1:14001/mcp", auth: "oauth", scope: "bot" },
    })) as IntegrationFlow;
    const state1 = new URL(started.url!).searchParams.get("state")!;

    // Another bot cannot inspect or cancel alpha's pending flow.
    await expect(
      handler.handle({ operation: "flow", profile: "beta", flowId: started.flowId! }),
    ).resolves.toMatchObject({ status: "expired" });
    await expect(
      handler.handle({ operation: "cancel", profile: "beta", flowId: started.flowId! }),
    ).resolves.toMatchObject({ status: "expired" });

    // Complete callback for server 1.
    await handler.handle({
      operation: "callback",
      profile: "alpha",
      callbackUrl: `https://wildbots.example.test/integrations/mcp/callback?state=${state1}&code=c1`,
    });
    expect(handler.mcpServersForBot("alpha")[0]?.url).toBe("http://127.0.0.1:14001/mcp");

    // Disabled server is NOT refreshed by prepareMcpServersForBot when excluded from enabledNames!
    clockMs += 100_000;
    const withoutSrv = await handler.prepareMcpServersForBot("alpha", ["wildbots"]);
    expect(withoutSrv).toEqual([]);
    expect(refreshCount).toBe(0);

    // Re-adding with a DIFFERENT URL must NOT overwrite the live record or reuse client-1 before callback succeeds!
    const replacement = (await handler.handle({
      operation: "add_mcp",
      profile: "alpha",
      redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
      mcp: { name: "srv", url: "http://127.0.0.1:14002/mcp", auth: "oauth", scope: "bot" },
    })) as IntegrationFlow;
    expect(registerCalls).toBe(2);
    expect(new URL(replacement.url!).searchParams.get("client_id")).toBe("client-2");
    // Original live record is still intact until callback finishes!
    expect(handler.mcpServersForBot("alpha")[0]?.url).toBe("http://127.0.0.1:14001/mcp");

    // Disconnecting cancels the pending replacement flow so a stale callback cannot resurrect the server!
    await handler.handle({
      operation: "disconnect",
      profile: "alpha",
      id: "mcp:srv",
      scope: "bot",
    });
    const state2 = new URL(replacement.url!).searchParams.get("state")!;
    const stale = (await handler.handle({
      operation: "callback",
      profile: "alpha",
      callbackUrl: `https://wildbots.example.test/integrations/mcp/callback?state=${state2}&code=c2`,
    })) as IntegrationFlow;
    expect(stale.status).toBe("expired");
    expect(handler.mcpServersForBot("alpha")).toEqual([]);

    // "default" profile never resolves to a private bot when no shared bots exist.
    store.managedBots.deleteManagedBot("alpha");
    store.managedBots.deleteManagedBot("beta");
    await expect(handler.handle({ operation: "list", profile: "default" })).rejects.toThrow(
      NotFound,
    );
  });

  it("refuses plaintext non-loopback HTTP for authenticated MCP servers, missing issuer/S256 metadata, and cross-origin private OAuth metadata", async () => {
    const { handler } = setup();
    // Plaintext non-loopback HTTP rejected for bearer and oauth.
    await expect(
      handler.handle({
        operation: "add_mcp",
        profile: "alpha",
        mcp: {
          name: "plain-bearer",
          url: "http://mcp.example.test/mcp",
          auth: "bearer",
          token: "secret-tok",
        },
      }),
    ).rejects.toThrow(InvalidInput);
    await expect(
      handler.handle({
        operation: "add_mcp",
        profile: "alpha",
        redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
        mcp: {
          name: "plain-oauth",
          url: "http://mcp.example.test/mcp",
          auth: "oauth",
        },
      }),
    ).rejects.toThrow(InvalidInput);

    // Missing issuer in authorization server metadata is refused.
    const missingIssuerFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return new Response(
          JSON.stringify({
            authorization_endpoint: "https://mcp.example.test/oauth/authorize",
            token_endpoint: "https://mcp.example.test/oauth/token",
            code_challenge_methods_supported: ["S256"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const { handler: hMissingIssuer } = setup({
      fetchImpl: missingIssuerFetch,
      useDefaultProbe: true,
    });
    await expect(
      hMissingIssuer.handle({
        operation: "add_mcp",
        profile: "alpha",
        redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
        mcp: { name: "no-issuer", url: "https://mcp.example.test/mcp", auth: "oauth" },
      }),
    ).rejects.toThrow(/issuer/i);

    // Cross-origin discovered OAuth authorization server on private IP is refused.
    const ssrfMetaFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/.well-known/oauth-protected-resource/mcp")) {
        return new Response(
          JSON.stringify({
            resource: "https://mcp.example.test/mcp",
            authorization_servers: ["https://10.0.0.5"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const { handler: hSsrf } = setup({ fetchImpl: ssrfMetaFetch, useDefaultProbe: true });
    await expect(
      hSsrf.handle({
        operation: "add_mcp",
        profile: "alpha",
        redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
        mcp: { name: "ssrf", url: "https://mcp.example.test/mcp", auth: "oauth" },
      }),
    ).rejects.toThrow(InvalidInput);

    // Hex IPv4-mapped IPv6 metadata address is blocked.
    await expect(
      handler.handle({
        operation: "add_mcp",
        profile: "alpha",
        mcp: { name: "hex-mapped", url: "https://[::ffff:a9fe:a9fe]/mcp", auth: "none" },
      }),
    ).rejects.toThrow(InvalidInput);

    // Bodyless HTTP 204 upstream response over real loopback HTTP does not crash Response construction.
    const server204 = createServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((resolve) => server204.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => void server204.close());
    const addr = server204.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP port");
    const { handler: realHttpHandler } = setup({ useDefaultProbe: true });
    const added204 = (await realHttpHandler.handle({
      operation: "add_mcp",
      profile: "alpha",
      mcp: { name: "srv204", url: `http://127.0.0.1:${addr.port}/mcp`, auth: "none" },
    })) as IntegrationFlow;
    expect(added204.status).toBe("approved");

    // Legacy OAuth record without recordRevision refreshes cleanly and cannot be resurrected if disconnected mid-refresh.
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const gatedFetch = vi.fn(async () => {
      await refreshGate;
      return new Response(
        JSON.stringify({
          access_token: "rotated-tok",
          refresh_token: "rotated-ref",
          expires_in: 600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const { store: legacyStore, handler: legacyHandler } = setup({
      fetchImpl: gatedFetch,
      nowMs: () => 1_790_000_000_000,
      useDefaultProbe: true,
    });
    legacyStore.secrets.setSecret(
      { kind: "bot", id: "alpha" },
      "mcp:legacy",
      JSON.stringify({
        name: "legacy",
        url: "https://mcp.example.test/mcp",
        auth: "oauth",
        oauth: {
          authorizationEndpoint: "https://mcp.example.test/oauth/authorize",
          tokenEndpoint: "https://mcp.example.test/oauth/token",
          issuer: "https://mcp.example.test",
          resource: "https://mcp.example.test/mcp",
          clientId: "cid",
          redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
          accessToken: "old-tok",
          refreshToken: "old-ref",
          expiresAt: 1_790_000_000_000 - 1000,
        },
        createdAt: "2026-11-25T20:00:00.000Z",
      }),
      "integrations",
    );
    const inFlightPrep = legacyHandler.prepareMcpServersForBot("alpha", ["legacy"]);
    await new Promise((r) => setTimeout(r, 10));
    await legacyHandler.handle({ operation: "disconnect", profile: "alpha", id: "mcp:legacy" });
    releaseRefresh();
    expect(await inFlightPrep).toEqual([]);
    expect(legacyHandler.mcpServersForBot("alpha")).toEqual([]);

    // Disconnecting a second queued legacy server while an earlier refresh is pending must not resurrect it.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const seqFetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("first")) await firstGate;
      return new Response(
        JSON.stringify({ access_token: "fresh-tok", refresh_token: "fresh-ref", expires_in: 600 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    const { store: seqStore, handler: seqHandler } = setup({
      fetchImpl: seqFetchMock as unknown as typeof fetch,
      nowMs: () => 1_790_000_000_000,
      useDefaultProbe: true,
    });
    for (const srvName of ["first", "second"]) {
      seqStore.secrets.setSecret(
        { kind: "bot", id: "alpha" },
        `mcp:${srvName}`,
        JSON.stringify({
          name: srvName,
          url: `https://${srvName}.example.test/mcp`,
          auth: "oauth",
          oauth: {
            authorizationEndpoint: `https://${srvName}.example.test/oauth/authorize`,
            tokenEndpoint: `https://${srvName}.example.test/oauth/token`,
            issuer: `https://${srvName}.example.test`,
            resource: `https://${srvName}.example.test/mcp`,
            clientId: "cid",
            redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
            accessToken: "old-tok",
            refreshToken: "old-ref",
            expiresAt: 1_790_000_000_000 - 1000,
          },
          createdAt: "2026-11-25T20:00:00.000Z",
        }),
        "integrations",
      );
    }
    const seqPrep = seqHandler.prepareMcpServersForBot("alpha", ["first", "second"]);
    await new Promise((r) => setTimeout(r, 10));
    await seqHandler.handle({ operation: "disconnect", profile: "alpha", id: "mcp:second" });
    releaseFirst();
    const seqPrepared = await seqPrep;
    expect(seqPrepared.map((s) => s.name)).toEqual(["first"]);
    expect(seqHandler.mcpServersForBot("alpha").map((s) => s.name)).toEqual(["first"]);

    // Disconnecting an earlier bearer server (including one shadowing a household server of the same
    // name) while a later OAuth server refreshes must NOT attach the disconnected or household server.
    let releaseLate!: () => void;
    const lateGate = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });
    const lateFetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/oauth/token")) await lateGate;
      return new Response(
        JSON.stringify({
          access_token: "fresh-tok-2",
          refresh_token: "fresh-ref-2",
          expires_in: 600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    const { store: lateStore, handler: lateHandler } = setup({
      fetchImpl: lateFetchMock as unknown as typeof fetch,
      nowMs: () => 1_790_000_000_000,
      useDefaultProbe: true,
    });
    // Create household + shadowing bot bearer BEFORE the OAuth row so bearer is visited first.
    await lateHandler.handle({
      operation: "add_mcp",
      profile: "alpha",
      mcp: {
        name: "shadowed",
        url: "https://hh.example.test/mcp",
        auth: "bearer",
        token: "household-shadow-token",
        scope: "household",
      },
    });
    await lateHandler.handle({
      operation: "add_mcp",
      profile: "alpha",
      mcp: {
        name: "shadowed",
        url: "https://bot.example.test/mcp",
        auth: "bearer",
        token: "bot-shadow-token",
        scope: "bot",
      },
    });
    lateStore.secrets.setSecret(
      { kind: "bot", id: "alpha" },
      "mcp:late-oauth",
      JSON.stringify({
        name: "late-oauth",
        url: "https://late.example.test/mcp",
        auth: "oauth",
        oauth: {
          authorizationEndpoint: "https://late.example.test/oauth/authorize",
          tokenEndpoint: "https://late.example.test/oauth/token",
          issuer: "https://late.example.test",
          resource: "https://late.example.test/mcp",
          clientId: "cid",
          redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
          accessToken: "old-tok",
          refreshToken: "old-ref",
          expiresAt: 1_790_000_000_000 - 1000,
        },
        createdAt: "2026-11-25T20:00:00.000Z",
      }),
      "integrations",
    );
    const latePrep = lateHandler.prepareMcpServersForBot("alpha", ["shadowed", "late-oauth"]);
    await new Promise((r) => setTimeout(r, 10));
    await lateHandler.handle({
      operation: "disconnect",
      profile: "alpha",
      id: "mcp:shadowed",
      scope: "bot",
    });
    releaseLate();
    const latePrepared = await latePrep;
    expect(latePrepared.map((s) => s.name)).toEqual(["late-oauth"]);
  });
});

describe("native integration credential handling", () => {
  it("verifies a Gemini key with the x-goog-api-key header, never in the URL", async () => {
    const calls: { url: string; headers?: HeadersInit }[] = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      calls.push({ url: input, ...(init?.headers !== undefined ? { headers: init.headers } : {}) });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const { handler } = setup({ env: {}, fetchImpl });
    await handler.handle({
      operation: "connect",
      profile: "alpha",
      id: "key:gemini",
      fields: { api_key: "AIza-gemini-canary" },
    });
    const checked = await handler.handle({
      operation: "check",
      profile: "alpha",
      id: "key:gemini",
    });
    expect(checked).toMatchObject({ status: "connected" });
    expect(calls).toEqual([
      {
        url: "https://generativelanguage.googleapis.com/v1beta/models",
        headers: { "x-goog-api-key": "AIza-gemini-canary" },
      },
    ]);
  });

  it("lets only a household administrator cancel a pending household OAuth sign-in", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      const origin = new URL(url).origin;
      if (url.endsWith("/.well-known/oauth-protected-resource/mcp"))
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      if (url.endsWith("/.well-known/oauth-authorization-server"))
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          code_challenge_methods_supported: ["S256"],
        });
      if (url.endsWith("/oauth/register"))
        return Response.json({ client_id: "c1" }, { status: 201 });
      return new Response("unauthorized", { status: 401 });
    }) as unknown as typeof fetch;
    const { handler } = setup({ fetchImpl, useDefaultProbe: true });
    const started = (await handler.handle({
      operation: "add_mcp",
      profile: "personal-one",
      canManageHousehold: true,
      redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
      mcp: {
        name: "home",
        url: "https://oauth.example.test/mcp",
        auth: "oauth",
        scope: "household",
      },
    })) as IntegrationFlow;
    expect(started).toMatchObject({ kind: "redirect", status: "pending" });

    await expect(
      handler.handle({
        operation: "cancel",
        profile: "personal-one",
        flowId: started.flowId!,
        canManageHousehold: false,
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      message: "Only a household integration administrator can change shared connections.",
    });
    await expect(
      handler.handle({ operation: "flow", profile: "personal-one", flowId: started.flowId! }),
    ).resolves.toMatchObject({ status: "pending" });
    await expect(
      handler.handle({
        operation: "cancel",
        profile: "personal-one",
        flowId: started.flowId!,
        canManageHousehold: true,
      }),
    ).resolves.toMatchObject({ status: "cancelled" });
  });

  it("does not clobber a concurrent revision update or resurrect a disconnected MCP server during list() auto-probe", async () => {
    let clockMs = 1_790_000_000_000;
    let releaseProbe!: () => void;
    let probeStarted!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const probeEntered = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });

    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.managedBots.upsertCredential({
      id: "cred-1",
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
      credentialId: "cred-1",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: ["wildbots", "oauth-srv", "doomed-srv"],
      createdAt: clockMs,
      updatedAt: clockMs,
    });
    let gateFirst = true;
    const probeMcp = vi.fn(
      async (url: string, _token: string | undefined): Promise<McpProbeResult> => {
        if (gateFirst && url.includes("oauth-srv")) {
          gateFirst = false;
          probeStarted();
          await probeGate;
          return { status: "unavailable", detail: "Stale probe result" };
        }
        return { status: "connected", detail: "Reachable." };
      },
    );
    const handler = createHandler({
      store,
      requireBot: (id) => {
        const bot = store.managedBots.getManagedBot(id);
        if (!bot) throw new NotFound("Assistant not found.");
        return bot;
      },
      env: {},
      probeMcp,
      now: () => new Date(clockMs).toISOString(),
      nowMs: () => clockMs,
    });

    // Seed an OAuth server whose last check is stale (> AUTO_CHECK_TTL_MS).
    const initialCheckedAt = new Date(clockMs - 600_000).toISOString();
    store.secrets.setSecret(
      { kind: "bot", id: "alpha" },
      "mcp:oauth-srv",
      JSON.stringify({
        name: "oauth-srv",
        url: "https://oauth-srv.example.test/mcp",
        auth: "oauth",
        recordRevision: "rev-initial",
        oauth: {
          authorizationEndpoint: "https://oauth-srv.example.test/oauth/authorize",
          tokenEndpoint: "https://oauth-srv.example.test/oauth/token",
          issuer: "https://oauth-srv.example.test",
          resource: "https://oauth-srv.example.test/mcp",
          clientId: "cid",
          redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
          accessToken: "token-v1",
          refreshToken: "refresh-v1",
          expiresAt: clockMs + 3_600_000,
        },
        createdAt: initialCheckedAt,
        checkedAt: initialCheckedAt,
        lastStatus: "connected",
        lastDetail: "Initial ok",
      }),
      "integrations",
    );

    // 1. Start list() auto-probe; while it is awaiting the probe, simulate a concurrent OAuth token rotation.
    const listPromise = handler.handle({
      operation: "list",
      profile: "alpha",
      refresh: true,
    }) as Promise<IntegrationCatalog>;
    await probeEntered;

    store.secrets.setSecret(
      { kind: "bot", id: "alpha" },
      "mcp:oauth-srv",
      JSON.stringify({
        name: "oauth-srv",
        url: "https://oauth-srv.example.test/mcp",
        auth: "oauth",
        recordRevision: "rev-rotated",
        oauth: {
          authorizationEndpoint: "https://oauth-srv.example.test/oauth/authorize",
          tokenEndpoint: "https://oauth-srv.example.test/oauth/token",
          issuer: "https://oauth-srv.example.test",
          resource: "https://oauth-srv.example.test/mcp",
          clientId: "cid",
          redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
          accessToken: "token-v2",
          refreshToken: "refresh-v2",
          expiresAt: clockMs + 7_200_000,
        },
        createdAt: initialCheckedAt,
        checkedAt: new Date(clockMs).toISOString(),
        lastStatus: "connected",
        lastDetail: "Rotated ok",
      }),
      "integrations",
    );

    releaseProbe();
    const catalog = await listPromise;

    // Concurrent rotation must NOT be clobbered by the stale probe result.
    const storedAfter = JSON.parse(
      store.secrets.listScopeSecrets({ kind: "bot", id: "alpha" }, "mcp:")[0]!.value,
    ) as { recordRevision: string; oauth: { accessToken: string }; lastStatus: string };
    expect(storedAfter.recordRevision).toBe("rev-rotated");
    expect(storedAfter.oauth.accessToken).toBe("token-v2");
    expect(storedAfter.lastStatus).toBe("connected");
    expect(catalog.connections.find((c) => c.id === "mcp:oauth-srv")).toMatchObject({
      status: "connected",
      detail: "Rotated ok",
    });

    // 2. Normal list() auto-probe preserves recordRevision on status-only writes.
    await handler.handle({ operation: "list", profile: "alpha", refresh: true });
    const storedAfterCleanProbe = JSON.parse(
      store.secrets.listScopeSecrets({ kind: "bot", id: "alpha" }, "mcp:")[0]!.value,
    ) as { recordRevision: string; oauth: { accessToken: string }; lastDetail: string };
    expect(storedAfterCleanProbe.recordRevision).toBe("rev-rotated");
    expect(storedAfterCleanProbe.oauth.accessToken).toBe("token-v2");
    expect(storedAfterCleanProbe.lastDetail).toBe("Reachable.");

    // 3. Concurrent disconnect during list() auto-probe must NOT resurrect the deleted server.
    let releaseDeleteProbe!: () => void;
    let deleteProbeStarted!: () => void;
    const deleteProbeGate = new Promise<void>((resolve) => {
      releaseDeleteProbe = resolve;
    });
    const deleteProbeEntered = new Promise<void>((resolve) => {
      deleteProbeStarted = resolve;
    });
    probeMcp.mockImplementationOnce(async () => {
      deleteProbeStarted();
      await deleteProbeGate;
      return { status: "connected", detail: "Reachable." };
    });
    const listDuringDelete = handler.handle({
      operation: "list",
      profile: "alpha",
      refresh: true,
    }) as Promise<IntegrationCatalog>;
    await deleteProbeEntered;
    await handler.handle({ operation: "disconnect", profile: "alpha", id: "mcp:oauth-srv" });
    releaseDeleteProbe();
    const afterDeleteCatalog = await listDuringDelete;
    expect(afterDeleteCatalog.connections.find((c) => c.id === "mcp:oauth-srv")).toBeUndefined();
    expect(store.secrets.listScopeSecrets({ kind: "bot", id: "alpha" }, "mcp:")).toEqual([]);
  });

  it("refreshes expired OAuth servers in parallel and cools down transient failures for 60 seconds", async () => {
    let clock = 1_790_000_000_000;
    const started: string[] = [];
    let releaseAll!: () => void;
    let allStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const threeStarted = new Promise<void>((resolve) => {
      allStarted = resolve;
    });
    let calls = 0;
    let holdFirstBatch = true;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls += 1;
      started.push(url);
      if (holdFirstBatch) {
        if (started.length === 3) allStarted();
        await gate;
      }
      if (url.includes("s1")) throw new Error("network unreachable");
      return new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    });

    const { store, handler } = setup({
      fetchImpl: fetchMock as unknown as typeof fetch,
      nowMs: () => clock,
      useDefaultProbe: true,
    });
    for (const srvName of ["s1", "s2", "s3"]) {
      store.secrets.setSecret(
        { kind: "bot", id: "alpha" },
        `mcp:${srvName}`,
        JSON.stringify({
          name: srvName,
          url: `https://${srvName}.example.test/mcp`,
          auth: "oauth",
          recordRevision: `rev-${srvName}`,
          oauth: {
            authorizationEndpoint: `https://${srvName}.example.test/oauth/authorize`,
            tokenEndpoint: `https://${srvName}.example.test/oauth/token`,
            issuer: `https://${srvName}.example.test`,
            resource: `https://${srvName}.example.test/mcp`,
            clientId: "cid",
            redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
            accessToken: "old-tok",
            refreshToken: "old-ref",
            expiresAt: clock - 1_000,
          },
          createdAt: "2026-11-25T20:00:00.000Z",
        }),
        "integrations",
      );
    }

    // All three refreshes start concurrently before any settles.
    const firstPrep = handler.prepareMcpServersForBot("alpha", ["s1", "s2", "s3"]);
    await Promise.race([
      threeStarted,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("OAuth refreshes did not start in parallel")), 200),
      ),
    ]);
    expect(started).toHaveLength(3);
    releaseAll();
    expect(await firstPrep).toEqual([]);
    expect(calls).toBe(3);

    // Second prepare within 60 seconds skips failed servers without issuing requests.
    holdFirstBatch = false;
    clock += 59_999;
    expect(await handler.prepareMcpServersForBot("alpha", ["s1", "s2", "s3"])).toEqual([]);
    expect(calls).toBe(3);

    // A manual check bypasses the cooldown and attempts a refresh immediately.
    await handler.handle({ operation: "check", profile: "alpha", id: "mcp:s2" });
    expect(calls).toBeGreaterThan(3);
    const callsAfterManualCheck = calls;

    // After 60 seconds, prepare retries failed servers again.
    clock += 60_000;
    expect(await handler.prepareMcpServersForBot("alpha", ["s1", "s2", "s3"])).toEqual([]);
    expect(calls).toBe(callsAfterManualCheck + 3);
  });

  it("requires re-entering a bearer token when changing an MCP server origin, but keeps it for same-origin path updates", async () => {
    const { handler, probeMcp } = setup();

    await handler.handle({
      operation: "add_mcp",
      profile: "alpha",
      mcp: {
        name: "crm",
        url: "https://crm.example.test/mcp",
        auth: "bearer",
        token: "initial-token",
        scope: "bot",
      },
    });
    expect(probeMcp).toHaveBeenCalledTimes(1);

    // Changing origin without a new token is refused before probing and leaves the saved server intact.
    await expect(
      handler.handle({
        operation: "connect",
        profile: "alpha",
        id: "mcp:crm",
        fields: { url: "https://other.example.test/mcp", token: "" },
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "Enter the access token again to use a different server address.",
    });
    expect(probeMcp).toHaveBeenCalledTimes(1);
    expect(handler.mcpServersForBot("alpha")).toEqual([
      {
        name: "crm",
        transport: "http",
        url: "https://crm.example.test/mcp",
        headers: { Authorization: "Bearer initial-token" },
      },
    ]);

    // Changing only the path on the same origin keeps the saved token.
    await handler.handle({
      operation: "connect",
      profile: "alpha",
      id: "mcp:crm",
      fields: { url: "https://crm.example.test/v2/mcp", token: "" },
    });
    expect(probeMcp).toHaveBeenLastCalledWith("https://crm.example.test/v2/mcp", "initial-token");

    // Changing origin with an explicit token updates both URL and token.
    await handler.handle({
      operation: "connect",
      profile: "alpha",
      id: "mcp:crm",
      fields: { url: "https://other.example.test/mcp", token: "replacement-token" },
    });
    expect(probeMcp).toHaveBeenLastCalledWith(
      "https://other.example.test/mcp",
      "replacement-token",
    );
    expect(handler.mcpServersForBot("alpha")).toEqual([
      {
        name: "crm",
        transport: "http",
        url: "https://other.example.test/mcp",
        headers: { Authorization: "Bearer replacement-token" },
      },
    ]);
  });
});
