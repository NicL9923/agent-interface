import { randomBytes } from "node:crypto";
import { InvalidInput, NotFound } from "../../shared/errors.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type {
  IntegrationCatalog,
  IntegrationCategory,
  IntegrationConnection,
  IntegrationFlow,
  IntegrationRequest,
  IntegrationScope,
  IntegrationStatus,
} from "../../shared/integrations.js";
import { httpError } from "../http-error.js";
import {
  createSafeOutboundFetch,
  isSafeCredentialUrl,
  validateHttpEndpointUrl,
  type OutboundFetch,
} from "../net/safe-http.js";
import { visibleScopes, type SecretBotContext, type SecretScope } from "../store-secrets.js";
import type { Store } from "../store.js";
import type { HarnessMcpServerSpec } from "./driver.js";
import {
  MCP_PREFIX,
  createMcpOAuthManager,
  isOAuthTokenExpired,
  needsOAuthRefresh,
  parseStoredOAuth,
  type McpProbeResult,
  type ScopedMcpServer,
  type StoredMcpServer,
} from "./mcp-oauth.js";

export type { McpProbeResult } from "./mcp-oauth.js";

const KEY_PREFIX = "integration_key:";
const MCP_NAME_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const RESERVED_MCP_NAMES = new Set(["wildbots"]);
const HOUSEHOLD_FORBIDDEN_MESSAGE =
  "Only a household integration administrator can change shared connections.";

interface KeyConnectorSpec {
  id: string;
  keyName: string;
  name: string;
  category: IntegrationCategory;
  envVar: string;
  description: string;
  capabilities: string[];
}

const KEY_CONNECTORS: readonly KeyConnectorSpec[] = [
  {
    id: "key:openai",
    keyName: "openai",
    name: "OpenAI",
    category: "providers",
    envVar: "OPENAI_API_KEY",
    description: "Models, voice transcription, spoken replies, live Talk, and image generation.",
    capabilities: ["Models", "Voice", "Images"],
  },
  {
    id: "key:anthropic",
    keyName: "anthropic",
    name: "Anthropic",
    category: "providers",
    envVar: "ANTHROPIC_API_KEY",
    description: "Claude models via Anthropic API.",
    capabilities: ["Models"],
  },
  {
    id: "key:xai",
    keyName: "xai",
    name: "xAI Grok",
    category: "providers",
    envVar: "XAI_API_KEY",
    description: "Grok models and Grok live voice.",
    capabilities: ["Models", "Voice"],
  },
  {
    id: "key:openrouter",
    keyName: "openrouter",
    name: "OpenRouter",
    category: "providers",
    envVar: "OPENROUTER_API_KEY",
    description: "Multi-provider routing and automatic fallback models.",
    capabilities: ["Models", "Fallback"],
  },
  {
    id: "key:gemini",
    keyName: "gemini",
    name: "Google Gemini",
    category: "providers",
    envVar: "GEMINI_API_KEY",
    description: "Gemini and Antigravity models.",
    capabilities: ["Models"],
  },
  {
    id: "key:brave",
    keyName: "brave",
    name: "Brave Search",
    category: "providers",
    envVar: "BRAVE_API_KEY",
    description: "Web search API key for assistants.",
    capabilities: ["Web search"],
  },
  {
    id: "key:github",
    keyName: "github",
    name: "GitHub",
    category: "development",
    envVar: "GITHUB_TOKEN",
    description: "GitHub API access for repositories, issues, and pull requests.",
    capabilities: ["Repositories", "Pull requests"],
  },
];

export interface NativeIntegrationsHandler {
  handle(
    input: IntegrationRequest,
  ): Promise<IntegrationCatalog | IntegrationConnection | IntegrationFlow | { ok: true }>;
  mcpServersForBot(botId: string): HarnessMcpServerSpec[];
  prepareMcpServersForBot(
    botId: string,
    enabledNames?: readonly string[],
  ): Promise<HarnessMcpServerSpec[]>;
  envForBot(botId: string): Record<string, string>;
}

async function defaultProbeMcp(
  url: string,
  token: string | undefined,
  outboundFetch: OutboundFetch,
): Promise<McpProbeResult> {
  try {
    const response = await outboundFetch(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "wildbots", version: "1.0.0" },
          },
        }),
        timeoutMs: 5_000,
      },
      {
        label: "MCP server URL",
        requireHttpsUnlessLoopback: Boolean(token),
        allowPrivate: true,
      },
    );
    if (response.status === 401 || response.status === 403)
      return {
        status: "unavailable",
        httpStatus: response.status,
        detail: `MCP server rejected credentials (HTTP ${response.status}).`,
      };
    if (response.ok || response.status === 405 || response.status === 400)
      return {
        status: "connected",
        httpStatus: response.status,
        detail: `Reachable at ${new URL(url).origin}.`,
      };
    return {
      status: "unavailable",
      httpStatus: response.status,
      detail: `MCP server responded with HTTP ${response.status}.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not reach MCP server.";
    return { status: "unavailable", detail: `Could not reach MCP server: ${message}` };
  }
}

function parseStoredMcp(raw: string): StoredMcpServer | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredMcpServer>;
    if (
      !parsed ||
      typeof parsed.name !== "string" ||
      typeof parsed.url !== "string" ||
      (parsed.auth !== "none" && parsed.auth !== "bearer" && parsed.auth !== "oauth")
    )
      return undefined;
    const oauth = parsed.auth === "oauth" ? parseStoredOAuth(parsed.oauth, parsed.url) : undefined;
    return {
      name: parsed.name,
      url: parsed.url,
      auth: parsed.auth,
      ...(typeof parsed.token === "string" && parsed.token ? { token: parsed.token } : {}),
      ...(oauth ? { oauth } : {}),
      ...(typeof parsed.recordRevision === "string" && parsed.recordRevision
        ? { recordRevision: parsed.recordRevision }
        : {}),
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
      ...(typeof parsed.checkedAt === "string" ? { checkedAt: parsed.checkedAt } : {}),
      ...(parsed.lastStatus ? { lastStatus: parsed.lastStatus } : {}),
      ...(typeof parsed.lastDetail === "string" ? { lastDetail: parsed.lastDetail } : {}),
    };
  } catch {
    return undefined;
  }
}

function parseIntegrationScope(value: unknown): IntegrationScope | undefined {
  if (value === "bot" || value === "owner" || value === "household") return value;
  return undefined;
}

function scopeOwnerLabel(scope: SecretScope): string {
  if (scope.kind === "household") return "Household";
  if (scope.kind === "owner") return "Personal";
  return "WildBots";
}

function scopeSummary(scope: SecretScope, botName: string): string {
  if (scope.kind === "household") return "household vault";
  if (scope.kind === "owner") return "personal vault";
  return `${botName}'s encrypted vault`;
}

/**
 * Native Integrations & Custom MCP Manager backed by SQLite encrypted `store.secrets`.
 * Supports `bot`, `owner`, and `household` scopes, custom HTTP MCP servers with
 * None / Bearer / OAuth 2.0 (Discovery + RFC 7591 DCR + PKCE + Refresh), and scoped API keys.
 */
export function createNativeIntegrationsHandler({
  store,
  requireBot,
  env = process.env,
  fetchImpl,
  probeMcp,
  probeKey,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
}: {
  store: Store;
  requireBot: (id: string) => ManagedBotRecord;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  probeMcp?: (url: string, token: string | undefined) => Promise<McpProbeResult>;
  probeKey?: (
    spec: KeyConnectorSpec,
    apiKey: string,
  ) => Promise<{ status: IntegrationStatus; detail: string }>;
  now?: () => string;
  nowMs?: () => number;
}): NativeIntegrationsHandler {
  const outboundFetch = createSafeOutboundFetch(fetchImpl);
  const keyMap = new Map(KEY_CONNECTORS.map((spec) => [spec.id, spec]));
  const AUTO_CHECK_TTL_MS = 60_000;
  const keyChecks = new Map<
    string,
    {
      at: number;
      checkedAt: string;
      status: IntegrationStatus;
      detail: string;
      fingerprint: string;
    }
  >();
  const runProbe =
    probeMcp ?? ((url: string, token?: string) => defaultProbeMcp(url, token, outboundFetch));
  const defaultProbeKey = async (
    spec: KeyConnectorSpec,
    apiKey: string,
  ): Promise<{ status: IntegrationStatus; detail: string }> => {
    const trimmed = apiKey.trim();
    if (!trimmed) return { status: "not_connected", detail: "No API key configured." };
    const req: { url: string; headers: Record<string, string> } | null =
      spec.envVar === "OPENAI_API_KEY"
        ? {
            url: "https://api.openai.com/v1/models",
            headers: { Authorization: `Bearer ${trimmed}` },
          }
        : spec.envVar === "ANTHROPIC_API_KEY"
          ? {
              url: "https://api.anthropic.com/v1/models",
              headers: { "x-api-key": trimmed, "anthropic-version": "2023-06-01" },
            }
          : spec.envVar === "XAI_API_KEY"
            ? { url: "https://api.x.ai/v1/models", headers: { Authorization: `Bearer ${trimmed}` } }
            : spec.envVar === "OPENROUTER_API_KEY"
              ? {
                  url: "https://openrouter.ai/api/v1/auth/key",
                  headers: { Authorization: `Bearer ${trimmed}` },
                }
              : spec.envVar === "GEMINI_API_KEY"
                ? {
                    url: "https://generativelanguage.googleapis.com/v1beta/models",
                    headers: { "x-goog-api-key": trimmed },
                  }
                : spec.envVar === "GITHUB_TOKEN"
                  ? {
                      url: "https://api.github.com/user",
                      headers: {
                        Authorization: `Bearer ${trimmed}`,
                        "User-Agent": "WildBots",
                      },
                    }
                  : spec.envVar === "BRAVE_API_KEY"
                    ? {
                        url: "https://api.search.brave.com/res/v1/web/search?q=test&count=1",
                        headers: { "X-Subscription-Token": trimmed },
                      }
                    : null;
    if (!req) return { status: "connected", detail: `${spec.name} API key is saved.` };
    try {
      const response = await outboundFetch(
        req.url,
        { method: "GET", headers: req.headers, timeoutMs: 5_000 },
        { label: `${spec.name} API`, requireHttpsUnlessLoopback: true, allowPrivate: false },
      );
      if (response.ok) return { status: "connected", detail: `${spec.name} API key verified.` };
      if (response.status === 401 || response.status === 403)
        return {
          status: "expired",
          detail: `${spec.name} rejected this API key (HTTP ${response.status}). Check or replace the key.`,
        };
      return {
        status: "unavailable",
        detail: `${spec.name} returned HTTP ${response.status} during verification.`,
      };
    } catch {
      return {
        status: "unavailable",
        detail: `Could not reach ${spec.name} right now to verify this API key.`,
      };
    }
  };
  const runKeyProbe = probeKey ?? (fetchImpl ? defaultProbeKey : undefined);

  function botContext(bot: ManagedBotRecord): SecretBotContext {
    return {
      botId: bot.id,
      ownerId: bot.ownerId || undefined,
      shared: bot.shared,
    };
  }

  function scopesForBot(bot: ManagedBotRecord): SecretScope[] {
    return visibleScopes(botContext(bot));
  }

  function assertHouseholdWriteAllowed(scope: SecretScope, canManageHousehold?: boolean): void {
    if (scope.kind === "household" && canManageHousehold === false) {
      throw httpError(403, HOUSEHOLD_FORBIDDEN_MESSAGE);
    }
  }

  function resolveWriteScope(
    bot: ManagedBotRecord,
    requested?: IntegrationScope,
    canManageHousehold = true,
  ): SecretScope {
    if (!requested || requested === "bot") return { kind: "bot", id: bot.id };
    if (requested === "household") {
      if (!canManageHousehold) {
        throw httpError(403, HOUSEHOLD_FORBIDDEN_MESSAGE);
      }
      return { kind: "household", id: "" };
    }
    if (bot.shared || !bot.ownerId) {
      throw new InvalidInput("Personal (owner) scope is only available for personal assistants.");
    }
    return { kind: "owner", id: bot.ownerId };
  }

  function botCanSeeScope(bot: ManagedBotRecord, scope: SecretScope): boolean {
    if (scope.kind === "household") return true;
    if (scope.kind === "bot") return bot.id === scope.id;
    return bot.shared === false && bot.ownerId === scope.id;
  }

  function readBotKeySecret(
    bot: ManagedBotRecord,
    keyName: string,
  ): { value: string; scope: SecretScope } | undefined {
    const secretName = `${KEY_PREFIX}${keyName}`;
    for (const scope of scopesForBot(bot)) {
      const row = store.secrets
        .listScopeSecrets(scope, secretName)
        .find((entry) => entry.name === secretName);
      if (row?.value.trim()) return { value: row.value, scope };
    }
    return undefined;
  }

  function listStoredMcp(bot: ManagedBotRecord): ScopedMcpServer[] {
    const servers: ScopedMcpServer[] = [];
    const seen = new Set<string>();
    for (const scope of scopesForBot(bot)) {
      const rows = store.secrets.listScopeSecrets(scope, MCP_PREFIX);
      for (const row of rows) {
        const parsed = parseStoredMcp(row.value);
        if (parsed && !seen.has(parsed.name)) {
          seen.add(parsed.name);
          servers.push({ server: parsed, scope });
        }
      }
    }
    return servers;
  }

  function readExactScopeMcp(scope: SecretScope, name: string): StoredMcpServer | undefined {
    const secretName = `${MCP_PREFIX}${name}`;
    const row = store.secrets
      .listScopeSecrets(scope, secretName)
      .find((entry) => entry.name === secretName);
    return row ? parseStoredMcp(row.value) : undefined;
  }

  function readStoredMcp(
    bot: ManagedBotRecord,
    name: string,
    explicitScope?: IntegrationScope,
  ): ScopedMcpServer | undefined {
    const candidateScopes = explicitScope
      ? [resolveWriteScope(bot, explicitScope)]
      : scopesForBot(bot);
    for (const scope of candidateScopes) {
      const parsed = readExactScopeMcp(scope, name);
      if (parsed) return { server: parsed, scope };
    }
    return undefined;
  }

  function saveStoredMcp(
    scope: SecretScope,
    server: StoredMcpServer,
    options: { preserveRevision?: boolean } = {},
  ): StoredMcpServer {
    // Generate an unrepeatable random revision on every credential/config write so deleted-and-recreated
    // records can never collide with an earlier in-flight refresh, probe, or OAuth callback.
    // Status-only updates preserve the existing credential revision so they do not invalidate an
    // in-flight refresh token rotation.
    const revision =
      options.preserveRevision && server.recordRevision
        ? server.recordRevision
        : randomBytes(16).toString("hex");
    const saved: StoredMcpServer = {
      ...server,
      recordRevision: revision,
    };
    store.secrets.setSecret(
      scope,
      `${MCP_PREFIX}${server.name}`,
      JSON.stringify(saved),
      "integrations",
    );
    return saved;
  }

  function ensureRecordRevision(
    scope: SecretScope,
    server: StoredMcpServer,
  ): StoredMcpServer | undefined {
    // Always re-read live storage before backfilling a legacy revision so a disconnected record
    // can never be resurrected from a stale snapshot.
    const latest = readExactScopeMcp(scope, server.name);
    if (!latest) return undefined;
    if (latest.recordRevision) return latest;
    return saveStoredMcp(scope, latest);
  }

  function recordMatchesRevision(
    scope: SecretScope,
    name: string,
    expectedRevision: string | undefined,
  ): boolean {
    const current = readExactScopeMcp(scope, name);
    if (expectedRevision === undefined) return current === undefined;
    return Boolean(current && current.recordRevision === expectedRevision);
  }

  function activeTokenFor(server: StoredMcpServer): string | undefined {
    if (server.auth === "bearer") return server.token;
    if (server.auth === "oauth") return server.oauth?.accessToken;
    return undefined;
  }

  function enableMcpOnBot(bot: ManagedBotRecord, name: string) {
    const fresh = store.managedBots.getManagedBot(bot.id) ?? bot;
    if (fresh.enabledMcpServers.includes(name)) return;
    store.managedBots.upsertManagedBot({
      ...fresh,
      enabledMcpServers: [...fresh.enabledMcpServers, name],
      updatedAt: Date.now(),
    });
  }

  function disableMcpOnBot(bot: ManagedBotRecord, name: string) {
    const fresh = store.managedBots.getManagedBot(bot.id) ?? bot;
    if (!fresh.enabledMcpServers.includes(name)) return;
    store.managedBots.upsertManagedBot({
      ...fresh,
      enabledMcpServers: fresh.enabledMcpServers.filter((entry) => entry !== name),
      updatedAt: Date.now(),
    });
  }

  const oauthManager = createMcpOAuthManager({
    outboundFetch,
    runProbe,
    readExactScopeMcp,
    saveStoredMcp,
    ensureRecordRevision,
    recordMatchesRevision,
    onAuthorized: (botId, mcpName) => {
      const bot = store.managedBots.getManagedBot(botId);
      if (bot) enableMcpOnBot(bot, mcpName);
    },
    now,
    nowMs,
  });

  function toKeyConnection(
    bot: ManagedBotRecord,
    spec: KeyConnectorSpec,
    checked?: string | { checkedAt: string; status: IntegrationStatus; detail: string },
  ): IntegrationConnection {
    const stored = readBotKeySecret(bot, spec.keyName);
    const envValue = Object.hasOwn(env, spec.envVar) ? env[spec.envVar]?.trim() : "";
    const hasStored = Boolean(stored?.value.trim());
    const hasEnv = Boolean(envValue);
    const connected = hasStored || hasEnv;
    const checkedObj = typeof checked === "object" ? checked : undefined;
    const checkedAt = typeof checked === "string" ? checked : checkedObj?.checkedAt;
    const status: IntegrationStatus = connected
      ? (checkedObj?.status ?? "connected")
      : "not_connected";
    const baseDetail = stored
      ? `${spec.description} Encrypted key saved in ${scopeSummary(stored.scope, bot.name)}.`
      : hasEnv
        ? `${spec.description} Configured via ${spec.envVar} on this host.`
        : `${spec.description} Add an API key to enable for ${bot.name}.`;
    return {
      id: spec.id,
      name: spec.name,
      category: spec.category,
      owner: stored
        ? stored.scope.kind === "bot"
          ? "WildBots vault"
          : scopeOwnerLabel(stored.scope)
        : hasEnv
          ? "Host environment"
          : "WildBots",
      profile: bot.id,
      ...(stored ? { scope: stored.scope.kind } : {}),
      status,
      detail: checkedObj?.detail ? `${baseDetail} ${checkedObj.detail}` : baseDetail,
      ...(checkedAt ? { checkedAt } : {}),
      uses: spec.envVar,
      permissions: [],
      actions: {
        connect: true,
        check: true,
        disconnect: hasStored,
      },
      setup: [
        {
          key: "api_key",
          label: `${spec.name} API key`,
          kind: "secret",
          required: true,
        },
      ],
      capabilities: spec.capabilities,
      botIds: [bot.id],
    };
  }

  function toMcpConnection(bot: ManagedBotRecord, entry: ScopedMcpServer): IntegrationConnection {
    const { server, scope } = entry;
    const enabled = bot.enabledMcpServers.includes(server.name);
    let origin = server.url;
    try {
      origin = new URL(server.url).origin;
    } catch {
      /* Keep raw string. */
    }
    const status: IntegrationStatus =
      server.lastStatus ??
      (server.auth === "oauth"
        ? server.oauth?.accessToken && !isOAuthTokenExpired(server, nowMs())
          ? "connected"
          : server.oauth?.accessToken
            ? "expired"
            : "not_connected"
        : enabled
          ? "configured"
          : "not_connected");
    const enabledBots =
      scope.kind === "bot"
        ? [bot.id]
        : store.managedBots
            .listManagedBots()
            .filter(
              (candidate) =>
                candidate.archivedAt == null &&
                botCanSeeScope(candidate, scope) &&
                candidate.enabledMcpServers.includes(server.name),
            )
            .map((candidate) => candidate.id);
    const scopeLabel =
      scope.kind === "household" ? "Household" : scope.kind === "owner" ? "Personal" : undefined;
    return {
      id: `${MCP_PREFIX}${server.name}`,
      name: server.name,
      category: "custom",
      owner: scopeOwnerLabel(scope),
      profile: bot.id,
      scope: scope.kind,
      auth: server.auth,
      account: scopeLabel ? `${origin} · ${scopeLabel}` : origin,
      status,
      detail:
        server.lastDetail ??
        (server.auth === "oauth"
          ? `Custom OAuth HTTP MCP server (${origin}).`
          : server.auth === "bearer"
            ? `Custom HTTP MCP server (${origin}) with encrypted bearer token.`
            : `Custom HTTP MCP server (${origin}).`),
      ...(server.checkedAt ? { checkedAt: server.checkedAt } : {}),
      uses: `MCP · ${server.url}`,
      permissions: [],
      actions: {
        connect: true,
        check: true,
        disconnect: true,
      },
      setup:
        server.auth === "oauth"
          ? []
          : [
              {
                key: "url",
                label: "Server address",
                kind: "url",
                required: true,
                defaultValue: server.url,
              },
              ...(server.auth === "bearer"
                ? [
                    {
                      key: "token",
                      label: "Access token",
                      kind: "secret" as const,
                      required: false,
                    },
                  ]
                : []),
            ],
      capabilities: ["Custom MCP tools"],
      botIds: enabledBots.length ? enabledBots : [bot.id],
    };
  }

  function appleConnection(bot: ManagedBotRecord): IntegrationConnection {
    return {
      id: "apple",
      name: "Apple Calendar & Reminders",
      category: "devices",
      owner: "Your iPhone",
      profile: bot.id,
      status: "connected",
      detail:
        "Choose calendars and reminders in the WildBots iPhone app to review a snapshot and add it to a draft.",
      permissions: [],
      actions: { connect: false, check: false, disconnect: false },
      setup: [],
      capabilities: ["Calendars", "Reminders"],
      botIds: [bot.id],
    };
  }

  function resolveBot(profile: string): ManagedBotRecord {
    try {
      return requireBot(profile);
    } catch (error) {
      // Only resolve the legacy "default" alias to a shared household assistant — never a private bot.
      if (profile === "default") {
        const shared = store.managedBots
          .listManagedBots()
          .find((bot) => bot.archivedAt == null && bot.shared);
        if (shared) return shared;
      }
      throw error;
    }
  }

  async function handle(
    input: IntegrationRequest,
  ): Promise<IntegrationCatalog | IntegrationConnection | IntegrationFlow | { ok: true }> {
    oauthManager.pruneExpiredFlows();

    if (input.operation === "callback") {
      return oauthManager.handleCallback({
        profile: input.profile,
        flowId: input.flowId,
        callbackUrl: input.callbackUrl,
      });
    }

    const bot = resolveBot(input.profile);

    if (input.operation === "flow") {
      return oauthManager.getFlow(input.flowId, bot.id);
    }

    if (input.operation === "cancel") {
      return oauthManager.cancelFlow(input.flowId, bot.id, input.canManageHousehold);
    }

    switch (input.operation) {
      case "list": {
        const forceRefresh = input.refresh === true;
        const verifier = runKeyProbe ?? (process.env.VITEST ? undefined : defaultProbeKey);
        const keyConnections = await Promise.all(
          KEY_CONNECTORS.map(async (spec) => {
            const stored = readBotKeySecret(bot, spec.keyName);
            const envValue = Object.hasOwn(env, spec.envVar) ? env[spec.envVar]?.trim() : "";
            const apiKey = stored?.value.trim() || envValue;
            if (!apiKey) return toKeyConnection(bot, spec);
            const cacheKey = `${bot.id}:${spec.id}`;
            const cached = keyChecks.get(cacheKey);
            const fresh =
              !forceRefresh &&
              cached &&
              cached.fingerprint === apiKey &&
              nowMs() - cached.at < AUTO_CHECK_TTL_MS;
            if (fresh) return toKeyConnection(bot, spec, cached);
            if (!verifier) return toKeyConnection(bot, spec);
            const probed = await verifier(spec, apiKey).catch(() => undefined);
            if (!probed) return toKeyConnection(bot, spec);
            const checkedAt = now();
            const entry = {
              at: nowMs(),
              checkedAt,
              status: probed.status,
              detail: probed.detail,
              fingerprint: apiKey,
            };
            keyChecks.set(cacheKey, entry);
            return toKeyConnection(bot, spec, entry);
          }),
        );
        const storedMcps = listStoredMcp(bot);
        const mcpConnections = (
          await Promise.all(
            storedMcps.map(async (entry): Promise<IntegrationConnection | undefined> => {
              const { server, scope } = entry;
              const checkedMs = server.checkedAt ? Date.parse(server.checkedAt) : Number.NaN;
              const fresh =
                !forceRefresh &&
                Number.isFinite(checkedMs) &&
                nowMs() - checkedMs < AUTO_CHECK_TTL_MS;
              if (fresh) return toMcpConnection(bot, entry);
              if (server.auth === "oauth" && !server.oauth?.accessToken) {
                return toMcpConnection(bot, entry);
              }
              if (!forceRefresh && !probeMcp && !fetchImpl && process.env.VITEST) {
                return toMcpConnection(bot, entry);
              }
              const current = ensureRecordRevision(scope, server);
              if (!current) return undefined;
              const expectedRevision = current.recordRevision;
              const token = activeTokenFor(current);
              const probed = await runProbe(current.url, token).catch(() => undefined);
              const latest = readExactScopeMcp(scope, current.name);
              if (!latest) return undefined;
              if (!probed || !recordMatchesRevision(scope, current.name, expectedRevision)) {
                return toMcpConnection(bot, { server: latest, scope });
              }
              const updated = saveStoredMcp(
                scope,
                {
                  ...latest,
                  checkedAt: now(),
                  lastStatus: probed.status,
                  lastDetail: probed.detail,
                },
                { preserveRevision: true },
              );
              return toMcpConnection(bot, { server: updated, scope });
            }),
          )
        ).filter((item): item is IntegrationConnection => item !== undefined);
        const connections: IntegrationConnection[] = [
          ...keyConnections,
          appleConnection(bot),
          ...mcpConnections,
        ];
        return {
          profile: bot.id,
          canManage: true,
          connections,
        } satisfies IntegrationCatalog;
      }
      case "add_mcp": {
        const mcp = input.mcp;
        if (!mcp) throw new InvalidInput("Provide custom MCP connection details.");
        const name = mcp.name.trim();
        if (!MCP_NAME_PATTERN.test(name) || RESERVED_MCP_NAMES.has(name.toLowerCase()))
          throw new InvalidInput(
            "Choose a custom MCP name with letters, numbers, underscores, or hyphens (not 'wildbots').",
          );
        const url = validateHttpEndpointUrl(mcp.url, "MCP server URL", {
          requireHttpsUnlessLoopback: mcp.auth !== "none",
          allowPrivate: true,
        });
        const requestedScope = parseIntegrationScope(mcp.scope ?? input.scope);
        const targetScope = resolveWriteScope(bot, requestedScope, input.canManageHousehold);
        if (mcp.auth === "oauth") {
          const redirectUri = input.redirectUri?.trim();
          if (!redirectUri) {
            throw new InvalidInput("OAuth sign-in requires an application callback URL.");
          }
          const existing = readStoredMcp(bot, name, targetScope.kind);
          return oauthManager.startOAuthFlow({
            bot,
            name,
            url,
            scope: targetScope,
            redirectUri,
            existing: existing?.server,
            requestedScopes: mcp.oauthScopes,
          });
        }
        const token = mcp.auth === "bearer" ? mcp.token?.trim() : undefined;
        if (mcp.auth === "bearer" && !token)
          throw new InvalidInput("Enter an access token for bearer authentication.");
        const probe = await runProbe(url, token);
        const checkedAt = now();
        oauthManager.cancelPendingFlowsFor(targetScope, name);
        saveStoredMcp(targetScope, {
          name,
          url,
          auth: mcp.auth,
          ...(token ? { token } : {}),
          createdAt: checkedAt,
          checkedAt,
          lastStatus: probe.status,
          lastDetail: probe.detail,
        });
        enableMcpOnBot(bot, name);
        return {
          kind: "connected",
          status: "approved",
          connectionId: `${MCP_PREFIX}${name}`,
          message:
            probe.status === "connected"
              ? `Connected ${name} (${new URL(url).origin}).`
              : `Saved ${name}, but the check reported: ${probe.detail}`,
        } satisfies IntegrationFlow;
      }
      case "check": {
        const id = input.id ?? "";
        const checkedAt = now();
        const keySpec = keyMap.get(id);
        if (keySpec) {
          const base = toKeyConnection(bot, keySpec, checkedAt);
          if (base.status !== "connected") return base;
          const stored = readBotKeySecret(bot, keySpec.keyName);
          const envValue = Object.hasOwn(env, keySpec.envVar) ? env[keySpec.envVar]?.trim() : "";
          const activeKey = stored?.value.trim() || envValue || "";
          const verifier = runKeyProbe ?? (process.env.VITEST ? undefined : defaultProbeKey);
          if (!verifier || !activeKey) return base;
          const probe = await verifier(keySpec, activeKey);
          return {
            ...base,
            status: probe.status,
            detail: probe.detail,
            checkedAt,
          };
        }
        if (id.startsWith(MCP_PREFIX)) {
          const name = id.slice(MCP_PREFIX.length);
          const entry = readStoredMcp(bot, name, parseIntegrationScope(input.scope));
          if (!entry) throw new NotFound("Custom MCP connection not found.");
          let current: StoredMcpServer | undefined = ensureRecordRevision(
            entry.scope,
            entry.server,
          );
          if (!current) throw new NotFound("Custom MCP connection not found.");
          if (current.auth === "oauth" && needsOAuthRefresh(current, nowMs())) {
            current = await oauthManager.refreshOAuthServer({
              server: current,
              scope: entry.scope,
            });
            if (!current) throw new NotFound("Custom MCP connection not found.");
          }
          const revisionBeforeProbe = current.recordRevision!;
          const tokenToProbe = activeTokenFor(current);
          if (tokenToProbe && !isSafeCredentialUrl(current.url)) {
            throw new InvalidInput(
              "Authenticated MCP server URL must use https:// (plaintext http:// is allowed on loopback only).",
            );
          }
          let probe = await runProbe(current.url, tokenToProbe);
          // Re-check live revision before reacting to a 401 so a delayed probe cannot refresh
          // (or expire) a token that was already rotated or replaced by another check.
          const postProbe = readExactScopeMcp(entry.scope, name);
          if (!postProbe) throw new NotFound("Custom MCP connection not found.");
          if (postProbe.recordRevision !== revisionBeforeProbe) {
            return toMcpConnection(bot, { server: postProbe, scope: entry.scope });
          }
          if (
            current.auth === "oauth" &&
            (probe.httpStatus === 401 || probe.status === "expired") &&
            current.oauth?.refreshToken
          ) {
            current = await oauthManager.refreshOAuthServer({
              server: current,
              scope: entry.scope,
            });
            if (!current) throw new NotFound("Custom MCP connection not found.");
            if (current.lastStatus === "expired") {
              return toMcpConnection(bot, { server: current, scope: entry.scope });
            }
            const refreshedRevision = current.recordRevision;
            probe = await runProbe(current.url, activeTokenFor(current));
            const postRefreshProbe = readExactScopeMcp(entry.scope, name);
            if (!postRefreshProbe) throw new NotFound("Custom MCP connection not found.");
            if (postRefreshProbe.recordRevision !== refreshedRevision) {
              return toMcpConnection(bot, { server: postRefreshProbe, scope: entry.scope });
            }
          }
          const expectedRevision = current.recordRevision ?? revisionBeforeProbe;
          const latest = readExactScopeMcp(entry.scope, name);
          if (!latest || latest.recordRevision !== expectedRevision) {
            if (!latest) throw new NotFound("Custom MCP connection not found.");
            return toMcpConnection(bot, { server: latest, scope: entry.scope });
          }
          const nextStatus: IntegrationStatus =
            current.auth === "oauth" &&
            (probe.httpStatus === 401 || isOAuthTokenExpired(current, nowMs()))
              ? "expired"
              : probe.status;
          const nextDetail =
            nextStatus === "expired"
              ? "OAuth session expired. Reconnect to sign in again."
              : probe.detail;
          // Preserve credential revision on status-only check writes so an overlapping refresh is not discarded.
          const updated = saveStoredMcp(
            entry.scope,
            {
              ...latest,
              checkedAt,
              lastStatus: nextStatus,
              lastDetail: nextDetail,
            },
            { preserveRevision: true },
          );
          return toMcpConnection(bot, { server: updated, scope: entry.scope });
        }
        if (id === "apple") return appleConnection(bot);
        throw new NotFound("Integration not found.");
      }
      case "connect": {
        const id = input.id ?? "";
        const keySpec = keyMap.get(id);
        if (keySpec) {
          const apiKey = input.fields?.api_key?.trim();
          if (!apiKey) throw new InvalidInput(`Enter a ${keySpec.name} API key.`);
          const requestedScope = parseIntegrationScope(input.scope);
          const targetScope = resolveWriteScope(bot, requestedScope, input.canManageHousehold);
          store.secrets.setSecret(
            targetScope,
            `${KEY_PREFIX}${keySpec.keyName}`,
            apiKey,
            "integrations",
          );
          return {
            kind: "connected",
            status: "approved",
            connectionId: keySpec.id,
            message: `${keySpec.name} API key saved in ${scopeSummary(targetScope, bot.name)}.`,
          } satisfies IntegrationFlow;
        }
        if (id.startsWith(MCP_PREFIX)) {
          const name = id.slice(MCP_PREFIX.length);
          const requestedScope = parseIntegrationScope(input.scope);
          if (requestedScope) {
            resolveWriteScope(bot, requestedScope, input.canManageHousehold);
          }
          const entry = readStoredMcp(bot, name, requestedScope);
          if (!entry) throw new NotFound("Custom MCP connection not found.");
          assertHouseholdWriteAllowed(entry.scope, input.canManageHousehold);
          const existing = entry.server;
          if (existing.auth === "oauth") {
            const redirectUri = input.redirectUri?.trim() || existing.oauth?.redirectUri;
            if (!redirectUri) {
              throw new InvalidInput("OAuth reconnect requires an application callback URL.");
            }
            const url = validateHttpEndpointUrl(
              input.fields?.url?.trim() || existing.url,
              "MCP server URL",
              { requireHttpsUnlessLoopback: true, allowPrivate: true },
            );
            return oauthManager.startOAuthFlow({
              bot,
              name,
              url,
              scope: entry.scope,
              redirectUri,
              existing,
              requestedScopes: input.fields?.oauthScopes,
            });
          }
          const token = input.fields?.token?.trim() ? input.fields.token.trim() : existing.token;
          const url = validateHttpEndpointUrl(
            input.fields?.url?.trim() || existing.url,
            "MCP server URL",
            { requireHttpsUnlessLoopback: Boolean(token), allowPrivate: true },
          );
          const probe = await runProbe(url, token);
          const checkedAt = now();
          oauthManager.cancelPendingFlowsFor(entry.scope, name);
          saveStoredMcp(entry.scope, {
            ...existing,
            url,
            ...(token ? { token, auth: "bearer" as const } : {}),
            checkedAt,
            lastStatus: probe.status,
            lastDetail: probe.detail,
          });
          enableMcpOnBot(bot, name);
          return {
            kind: "connected",
            status: "approved",
            connectionId: id,
            message:
              probe.status === "connected"
                ? `Reconnected ${name}.`
                : `Updated ${name}, but the check reported: ${probe.detail}`,
          } satisfies IntegrationFlow;
        }
        throw new NotFound("Integration not found.");
      }
      case "disconnect": {
        const id = input.id ?? "";
        const keySpec = keyMap.get(id);
        if (keySpec) {
          const requestedScope = parseIntegrationScope(input.scope);
          const targetScope = requestedScope
            ? resolveWriteScope(bot, requestedScope, input.canManageHousehold)
            : (readBotKeySecret(bot, keySpec.keyName)?.scope ?? { kind: "bot", id: bot.id });
          assertHouseholdWriteAllowed(targetScope, input.canManageHousehold);
          store.secrets.deleteSecret(targetScope, `${KEY_PREFIX}${keySpec.keyName}`);
          return toKeyConnection(bot, keySpec, now());
        }
        if (id.startsWith(MCP_PREFIX)) {
          const name = id.slice(MCP_PREFIX.length);
          const requestedScope = parseIntegrationScope(input.scope);
          if (requestedScope) {
            resolveWriteScope(bot, requestedScope, input.canManageHousehold);
          }
          const entry = readStoredMcp(bot, name, requestedScope);
          const targetScope =
            entry?.scope ?? resolveWriteScope(bot, requestedScope, input.canManageHousehold);
          assertHouseholdWriteAllowed(targetScope, input.canManageHousehold);
          oauthManager.cancelPendingFlowsFor(targetScope, name);
          store.secrets.deleteSecret(targetScope, `${MCP_PREFIX}${name}`);
          if (targetScope.kind === "bot") {
            disableMcpOnBot(bot, name);
          } else {
            for (const candidate of store.managedBots.listManagedBots()) {
              if (candidate.archivedAt != null || !botCanSeeScope(candidate, targetScope)) continue;
              if (!readStoredMcp(candidate, name)) disableMcpOnBot(candidate, name);
            }
          }
          return { ok: true };
        }
        throw new NotFound("Integration not found.");
      }
    }
  }

  function toHarnessSpec(server: StoredMcpServer): HarnessMcpServerSpec | undefined {
    const token = activeTokenFor(server);
    // Never send stored bearer or OAuth credentials over plaintext non-loopback HTTP.
    if (token && !isSafeCredentialUrl(server.url)) return undefined;
    return {
      name: server.name,
      transport: "http",
      url: server.url,
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    };
  }

  function mcpServersForBot(botId: string): HarnessMcpServerSpec[] {
    const bot = store.managedBots.getManagedBot(botId);
    if (!bot) return [];
    return listStoredMcp(bot).flatMap(({ server }) => {
      const spec = toHarnessSpec(server);
      return spec ? [spec] : [];
    });
  }

  async function prepareMcpServersForBot(
    botId: string,
    enabledNames?: readonly string[],
  ): Promise<HarnessMcpServerSpec[]> {
    const bot = store.managedBots.getManagedBot(botId);
    if (!bot) return [];
    const allowed = enabledNames ? new Set(enabledNames) : undefined;
    const initiallyEnabled = new Set(bot.enabledMcpServers);
    const initialEntries = listStoredMcp(bot).filter(
      ({ server }) => !allowed || allowed.has(server.name),
    );
    const initialScopes = new Map(
      initialEntries.map(({ server, scope }) => [server.name, `${scope.kind}:${scope.id}`]),
    );
    // Phase 1: perform any needed OAuth token refreshes while re-reading live storage before each refresh.
    for (const entry of initialEntries) {
      const current = readExactScopeMcp(entry.scope, entry.server.name);
      if (!current) continue;
      if (
        current.auth === "oauth" &&
        isSafeCredentialUrl(current.url) &&
        needsOAuthRefresh(current, nowMs())
      ) {
        await oauthManager.refreshOAuthServer({ server: current, scope: entry.scope });
      }
    }
    // Phase 2 (purely synchronous): re-read live storage and the bot's enabled list after all awaits
    // settle so neither a disconnected connection nor a shadowed broader-scope fallback can leak in.
    const freshBot = store.managedBots.getManagedBot(botId);
    if (!freshBot) return [];
    const freshEnabled = new Set(freshBot.enabledMcpServers);
    const freshEntries = listStoredMcp(freshBot).filter(({ server, scope }) => {
      if (allowed && !allowed.has(server.name)) return false;
      if (initiallyEnabled.has(server.name) && !freshEnabled.has(server.name)) return false;
      const expectedScope = initialScopes.get(server.name);
      if (expectedScope && expectedScope !== `${scope.kind}:${scope.id}`) return false;
      return true;
    });
    const resolved: HarnessMcpServerSpec[] = [];
    for (const { server: current, scope } of freshEntries) {
      if (current.auth !== "none" && !isSafeCredentialUrl(current.url)) {
        continue;
      }
      // Omit expired or unauthenticated OAuth entries so harnesses never launch with unusable tokens.
      if (current.auth === "oauth") {
        if (!current.oauth?.accessToken || isOAuthTokenExpired(current, nowMs())) {
          if (
            current.lastStatus !== "expired" &&
            current.oauth?.accessToken &&
            current.recordRevision &&
            recordMatchesRevision(scope, current.name, current.recordRevision)
          ) {
            saveStoredMcp(
              scope,
              {
                ...current,
                checkedAt: now(),
                lastStatus: "expired",
                lastDetail: "OAuth session expired. Reconnect to sign in again.",
              },
              { preserveRevision: true },
            );
          }
          continue;
        }
      }
      const spec = toHarnessSpec(current);
      if (spec) resolved.push(spec);
    }
    return resolved;
  }

  function envForBot(botId: string): Record<string, string> {
    const bot = store.managedBots.getManagedBot(botId);
    if (!bot) return {};
    const result: Record<string, string> = {};
    for (const spec of KEY_CONNECTORS) {
      const found = readBotKeySecret(bot, spec.keyName);
      if (found?.value.trim()) result[spec.envVar] = found.value.trim();
    }
    return result;
  }

  return {
    handle,
    mcpServersForBot,
    prepareMcpServersForBot,
    envForBot,
  };
}
