import { afterEach, describe, expect, it, vi } from "vitest";
import { NotFound } from "../../src/shared/errors.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";
import type { IntegrationConnection } from "../../src/shared/integrations.js";
import { Store } from "../../src/server/store.js";
import {
  createMcpServerStore,
  MCP_PREFIX,
  type StoredMcpServer,
} from "../../src/server/harness/mcp-server-store.js";
import {
  createNativeIntegrationsHandler,
  type McpProbeResult,
} from "../../src/server/harness/native-integrations.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function mkBot(id: string, overrides: Partial<ManagedBotRecord> = {}): ManagedBotRecord {
  return {
    id,
    name: id,
    description: "",
    instructions: "Helpful assistant.",
    harness: "codex",
    model: "gpt-5.4",
    provider: "openai",
    reasoning: "medium",
    speed: "normal",
    ownerId: "one",
    ownerOsUser: "",
    shared: true,
    credentialId: null,
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function oauthRecord(name: string, accessToken: string, expiresAt: number): StoredMcpServer {
  return {
    name,
    url: `https://${name}.example.test/mcp`,
    auth: "oauth",
    oauth: {
      authorizationEndpoint: `https://${name}.example.test/oauth/authorize`,
      tokenEndpoint: `https://${name}.example.test/oauth/token`,
      issuer: `https://${name}.example.test`,
      resource: `https://${name}.example.test/mcp`,
      clientId: "cid-1",
      redirectUri: "https://wildbots.example.test/integrations/mcp/callback",
      accessToken,
      refreshToken: `refresh-${accessToken}`,
      expiresAt,
    },
    createdAt: "2026-11-25T19:00:00.000Z",
    checkedAt: "2026-11-25T19:00:00.000Z",
    lastStatus: "connected",
    lastDetail: "Initial ok",
  };
}

describe("McpServerStore", () => {
  it("mints fresh revisions, preserves revisions on status updates, backfills legacy records, and rejects malformed JSON", () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const mcpStore = createMcpServerStore(store);
    const scope = { kind: "bot" as const, id: "alpha" };

    // Malformed / invalid stored secrets are ignored cleanly.
    store.secrets.setSecret(scope, `${MCP_PREFIX}broken`, "{not-json", "integrations");
    store.secrets.setSecret(
      scope,
      `${MCP_PREFIX}badauth`,
      JSON.stringify({ name: "badauth", url: "https://x.test", auth: "basic" }),
      "integrations",
    );
    expect(mcpStore.get(scope, "broken")).toBeUndefined();
    expect(mcpStore.get(scope, "badauth")).toBeUndefined();

    // Legacy record without recordRevision is backfilled on getVersioned without losing fields.
    store.secrets.setSecret(
      scope,
      `${MCP_PREFIX}legacy`,
      JSON.stringify({
        name: "legacy",
        url: "https://legacy.example.test/mcp",
        auth: "none",
        createdAt: "2026-11-25T00:00:00.000Z",
      }),
      "integrations",
    );
    const versioned = mcpStore.getVersioned(scope, "legacy");
    expect(versioned?.recordRevision).toMatch(/^[0-9a-f]{32}$/);
    expect(mcpStore.getVersioned(scope, "legacy")?.recordRevision).toBe(versioned!.recordRevision);
    expect(mcpStore.getVersioned(scope, "missing")).toBeUndefined();

    // Status-only put preserves revision; credential/config put rotates it.
    const preserved = mcpStore.put(
      scope,
      { ...versioned!, lastDetail: "Reachable." },
      { preserveRevision: true },
    );
    expect(preserved.recordRevision).toBe(versioned!.recordRevision);

    const rotated = mcpStore.put(scope, {
      ...preserved,
      url: "https://legacy-v2.example.test/mcp",
    });
    expect(rotated.recordRevision).toMatch(/^[0-9a-f]{32}$/);
    expect(rotated.recordRevision).not.toBe(versioned!.recordRevision);

    // createIfAbsent refuses overwriting an existing record.
    const conflictCreate = mcpStore.createIfAbsent(scope, rotated);
    expect(conflictCreate).toEqual({ ok: false, reason: "conflict", latest: rotated });
  });

  it("enforces CAS ok, conflict, and missing outcomes on updateIfRevision and respects scope precedence", () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const mcpStore = createMcpServerStore(store);
    const botScope = { kind: "bot" as const, id: "alpha" };
    const householdScope = { kind: "household" as const, id: "" };

    const shared = mcpStore.put(householdScope, {
      name: "docs",
      url: "https://household.example.test/mcp",
      auth: "none",
      createdAt: "2026-11-25T00:00:00.000Z",
    });
    const local = mcpStore.put(botScope, {
      name: "docs",
      url: "https://bot.example.test/mcp",
      auth: "none",
      createdAt: "2026-11-25T00:00:00.000Z",
    });

    // Narrower scope shadows broader scope.
    expect(mcpStore.findVisible([botScope, householdScope], "docs")?.server.url).toBe(local.url);
    expect(mcpStore.listVisible([botScope, householdScope])).toHaveLength(1);

    // Matching revision updates cleanly.
    const ok = mcpStore.updateIfRevision(
      botScope,
      "docs",
      local.recordRevision!,
      (latest) => ({ ...latest, lastDetail: "Checked" }),
      { preserveRevision: true },
    );
    expect(ok).toEqual({
      ok: true,
      server: expect.objectContaining({
        recordRevision: local.recordRevision,
        lastDetail: "Checked",
      }),
    });

    // Stale revision returns conflict with latest snapshot without mutating storage.
    const replaced = mcpStore.put(botScope, { ...local, url: "https://replaced.example.test/mcp" });
    const conflict = mcpStore.updateIfRevision(
      botScope,
      "docs",
      local.recordRevision!,
      (latest) => ({
        ...latest,
        lastDetail: "Stale write",
      }),
    );
    expect(conflict).toEqual({ ok: false, reason: "conflict", latest: replaced });
    expect(mcpStore.get(botScope, "docs")?.lastDetail).not.toBe("Stale write");

    // Deleted record returns missing without resurrecting it.
    mcpStore.remove(botScope, "docs");
    const missing = mcpStore.updateIfRevision(
      botScope,
      "docs",
      replaced.recordRevision!,
      (latest) => ({ ...latest, lastDetail: "Resurrected" }),
    );
    expect(missing).toEqual({ ok: false, reason: "missing" });
    expect(mcpStore.get(botScope, "docs")).toBeUndefined();
    // Broader household scope is now visible again.
    expect(mcpStore.findVisible([botScope, householdScope], "docs")?.server.url).toBe(shared.url);
  });

  it("handles concurrent replace and delete via CAS during check() probe and OAuth token refresh", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.managedBots.upsertCredential({
      id: "cred-1",
      label: "OpenAI",
      vendor: "openai",
      kind: "api_key",
      source: "stored_key",
      allowedHarnesses: ["codex"],
    });
    store.managedBots.upsertManagedBot(
      mkBot("alpha", { credentialId: "cred-1", enabledMcpServers: ["crm"] }),
    );
    const mcpStore = createMcpServerStore(store);
    const botScope = { kind: "bot" as const, id: "alpha" };
    const clockMs = Date.parse("2026-11-25T20:00:00.000Z");

    let releaseRefresh!: () => void;
    let refreshEntered!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const refreshStarted = new Promise<void>((resolve) => {
      refreshEntered = resolve;
    });

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/oauth/token")) {
        refreshEntered();
        await refreshGate;
        return new Response(
          JSON.stringify({
            access_token: "stale-refreshed-token",
            refresh_token: "stale-refreshed-rt",
            expires_in: 3600,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    }) as unknown as typeof fetch;

    let releaseProbe!: () => void;
    let probeEntered!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const probeStarted = new Promise<void>((resolve) => {
      probeEntered = resolve;
    });
    let gateProbe = false;
    const probeMcp = vi.fn(async (): Promise<McpProbeResult> => {
      if (gateProbe) {
        gateProbe = false;
        probeEntered();
        await probeGate;
        return { status: "unavailable", detail: "Stale check error" };
      }
      return { status: "connected", detail: "Reachable." };
    });

    const handler = createNativeIntegrationsHandler({
      store,
      requireBot: (id) => {
        const bot = store.managedBots.getManagedBot(id);
        if (!bot) throw new NotFound("Assistant not found.");
        return bot;
      },
      env: {},
      fetchImpl,
      probeMcp,
      autoProbe: false,
      now: () => new Date(clockMs).toISOString(),
      nowMs: () => clockMs,
    });

    // 1. Seed an expiring OAuth server so prepareMcpServersForBot triggers refreshOAuthServer.
    mcpStore.put(botScope, oauthRecord("crm", "tok-v1", clockMs + 5_000));
    const preparePromise = handler.prepareMcpServersForBot("alpha", ["crm"]);
    await refreshStarted;

    // Concurrent replacement lands while refresh HTTP request is in flight.
    const replaced = mcpStore.put(botScope, {
      ...oauthRecord("crm", "tok-replaced-v2", clockMs + 3_600_000),
      lastDetail: "Replaced mid-refresh",
    });
    releaseRefresh();
    const specs = await preparePromise;

    // Stale refresh must NOT clobber the concurrent replacement; harness gets the replacement token.
    expect(mcpStore.get(botScope, "crm")).toMatchObject({
      recordRevision: replaced.recordRevision,
      oauth: expect.objectContaining({ accessToken: "tok-replaced-v2" }),
    });
    expect(specs).toEqual([
      expect.objectContaining({
        name: "crm",
        headers: { Authorization: "Bearer tok-replaced-v2" },
      }),
    ]);

    // 2. Concurrent delete during check() probe must throw NotFound and not resurrect the record.
    gateProbe = true;
    const checkPromise = handler.handle({
      operation: "check",
      profile: "alpha",
      id: "mcp:crm",
      canManageHousehold: true,
    }) as Promise<IntegrationConnection>;
    await probeStarted;
    mcpStore.remove(botScope, "crm");
    releaseProbe();

    await expect(checkPromise).rejects.toBeInstanceOf(NotFound);
    expect(mcpStore.get(botScope, "crm")).toBeUndefined();
  });
});
