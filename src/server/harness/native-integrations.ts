import { Conflict, InvalidInput, NotFound, assistantNotFoundMessage } from "../../shared/errors.js";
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
import { vendorKeyProbeForEnvVar } from "../provider-methods.js";
import {
  createSafeOutboundFetch,
  isSafeCredentialUrl,
  type OutboundFetch,
} from "../net/safe-http.js";
import {
  resolveSecretWriteScope,
  visibleScopes,
  type SecretBotContext,
  type SecretScope,
} from "../store-secrets.js";
import type { Store } from "../store.js";
import type { HarnessMcpServerSpec } from "./driver.js";
import {
  MCP_PROTOCOL_VERSION,
  findMcpRpcReply,
  negotiateMcpProtocolVersion,
} from "./mcp-protocol.js";
import {
  createMcpOAuthManager,
  isOAuthTokenExpired,
  needsOAuthRefresh,
  type McpProbeResult,
} from "./mcp-oauth.js";
import { readOnlyMcpServers } from "./mcp-read-only.js";
import { staticOAuthClient } from "./mcp-static-client.js";
import {
  GOOGLE_PERSONAL_MCP_REFUSAL,
  isGooglePersonalMcpUrl,
  validateMcpServerUrl,
} from "./mcp-server-url.js";
import {
  MCP_PREFIX,
  createMcpServerStore,
  type ScopedMcpServer,
  type StoredMcpServer,
} from "./mcp-server-store.js";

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
  /** No longer offered. A key saved earlier stays listed so it can be removed. */
  retired?: true;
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
    description:
      "WildBots has no web search tool that uses this key. Remove it unless your own scripts or tools need it.",
    capabilities: [],
    retired: true,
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
  /** See `readOnlyMcpServers`: the servers an unattended session may have. */
  readOnlyServers(specs: readonly HarnessMcpServerSpec[]): Promise<HarnessMcpServerSpec[]>;
  envForBot(botId: string): Record<string, string>;
}

async function defaultProbeMcp(
  url: string,
  token: string | undefined,
  outboundFetch: OutboundFetch,
): Promise<McpProbeResult> {
  try {
    const origin = new URL(url).origin;
    const response = await outboundFetch(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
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
    if (response.ok) {
      const body = await response.text();
      const contentType = response.headers.get("content-type") ?? "";
      let reply;
      try {
        reply = findMcpRpcReply(body, contentType, 1);
      } catch {
        return {
          status: "unavailable",
          httpStatus: response.status,
          detail: `Reachable at ${origin}, but it did not return a valid MCP initialize response.`,
        };
      }
      if (!reply) {
        return {
          status: "unavailable",
          httpStatus: response.status,
          detail: `Reachable at ${origin}, but it did not return a valid MCP initialize response.`,
        };
      }
      if (reply.error) {
        return {
          status: "unavailable",
          httpStatus: response.status,
          detail: `MCP server refused initialize at ${origin}.`,
        };
      }
      try {
        negotiateMcpProtocolVersion(reply.result);
      } catch (error) {
        return {
          status: "unavailable",
          httpStatus: response.status,
          detail:
            error instanceof Error
              ? error.message
              : `MCP server at ${origin} returned an unsupported protocol version.`,
        };
      }
      return {
        status: "connected",
        httpStatus: response.status,
        detail: `Connected at ${origin}.`,
      };
    }
    if (response.status === 405 || response.status === 400)
      return {
        status: "unavailable",
        httpStatus: response.status,
        detail: `Reachable at ${origin} (HTTP ${response.status}), but it did not complete MCP initialize.`,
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
  getBot,
  botLifetime,
  env = process.env,
  fetchImpl,
  probeMcp,
  probeKey,
  autoProbe = !process.env.VITEST,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
}: {
  store: Store;
  requireBot: (id: string) => ManagedBotRecord;
  getBot?: (id: string) => ManagedBotRecord | undefined;
  botLifetime?: (id: string) => string | undefined;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  probeMcp?: (url: string, token: string | undefined) => Promise<McpProbeResult>;
  probeKey?: (
    spec: KeyConnectorSpec,
    apiKey: string,
  ) => Promise<{ status: IntegrationStatus; detail: string }>;
  /** Enables default live network probes for API keys and MCP servers during list/check. */
  autoProbe?: boolean;
  now?: () => string;
  nowMs?: () => number;
}): NativeIntegrationsHandler {
  const outboundFetch = createSafeOutboundFetch(fetchImpl);
  const mcpStore = createMcpServerStore(store);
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
  const probe =
    probeMcp ?? ((url: string, token?: string) => defaultProbeMcp(url, token, outboundFetch));
  const runProbe = async (url: string, token: string | undefined): Promise<McpProbeResult> =>
    isGooglePersonalMcpUrl(url)
      ? { status: "unavailable", detail: GOOGLE_PERSONAL_MCP_REFUSAL }
      : probe(url, token);
  const defaultProbeKey = async (
    spec: KeyConnectorSpec,
    apiKey: string,
  ): Promise<{ status: IntegrationStatus; detail: string }> => {
    const trimmed = apiKey.trim();
    if (!trimmed) return { status: "not_connected", detail: "No API key configured." };
    const vendorProbe = vendorKeyProbeForEnvVar(spec.envVar);
    const req: { url: string; headers: Record<string, string> } | null = vendorProbe
      ? { url: vendorProbe.url, headers: vendorProbe.headers(trimmed) }
      : spec.envVar === "GITHUB_TOKEN"
        ? {
            url: "https://api.github.com/user",
            headers: {
              Authorization: `Bearer ${trimmed}`,
              "User-Agent": "WildBots",
            },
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
  const keyVerifier = probeKey ?? (fetchImpl || autoProbe ? defaultProbeKey : undefined);
  const autoProbeMcpEnabled = Boolean(probeMcp || fetchImpl || autoProbe);
  // Monotonic per-scope+name sequence for status-only writes so a slower catalog refresh cannot
  // overwrite a newer explicit check while preserving `recordRevision` for token rotations.
  const statusSequences = new Map<string, number>();
  const statusKey = (scope: SecretScope, name: string) => `${scope.kind}:${scope.id}:${name}`;
  const nextStatusSeq = (scope: SecretScope, name: string) => {
    const key = statusKey(scope, name);
    const next = (statusSequences.get(key) ?? 0) + 1;
    statusSequences.set(key, next);
    return next;
  };
  const isLatestStatusSeq = (scope: SecretScope, name: string, seq: number) =>
    statusSequences.get(statusKey(scope, name)) === seq;

  function liveBot(botId: string): ManagedBotRecord | undefined {
    if (getBot) return getBot(botId);
    try {
      return requireBot(botId);
    } catch {
      return undefined;
    }
  }

  function currentBotLifetime(botId: string): string | undefined {
    if (botLifetime) return botLifetime(botId);
    const bot = liveBot(botId);
    return bot ? `${bot.id}:${bot.createdAt}` : undefined;
  }

  function botMatchesLifetime(
    botId: string,
    expectedLifetime?: string,
  ): ManagedBotRecord | undefined {
    const bot = liveBot(botId);
    if (!bot) return undefined;
    if (expectedLifetime !== undefined && currentBotLifetime(botId) !== expectedLifetime) {
      return undefined;
    }
    return bot;
  }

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

  function assertHouseholdWriteAllowed(scope: SecretScope, canManageHousehold: boolean): void {
    if (scope.kind === "household" && !canManageHousehold) {
      throw httpError(403, HOUSEHOLD_FORBIDDEN_MESSAGE);
    }
  }

  function resolveWriteScope(
    bot: ManagedBotRecord,
    requested: IntegrationScope | undefined,
    canManageHousehold: boolean,
  ): SecretScope {
    return resolveSecretWriteScope(bot, requested, canManageHousehold, HOUSEHOLD_FORBIDDEN_MESSAGE);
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

  function resolveKeyMaterial(
    bot: ManagedBotRecord,
    spec: KeyConnectorSpec,
  ): { stored?: { value: string; scope: SecretScope }; envValue: string; value: string } {
    const stored = readBotKeySecret(bot, spec.keyName);
    const storedValue = stored?.value.trim() ?? "";
    const envValue = (Object.hasOwn(env, spec.envVar) ? env[spec.envVar]?.trim() : "") ?? "";
    return {
      ...(storedValue && stored ? { stored: { value: storedValue, scope: stored.scope } } : {}),
      envValue,
      value: storedValue || envValue,
    };
  }

  function findMcpForBot(
    bot: ManagedBotRecord,
    name: string,
    explicitScope?: IntegrationScope,
  ): ScopedMcpServer | undefined {
    const candidateScopes = explicitScope
      ? // A lookup only: every change checks the person's right for itself.
        [resolveWriteScope(bot, explicitScope, true)]
      : scopesForBot(bot);
    return mcpStore.findVisible(candidateScopes, name);
  }

  function activeTokenFor(server: StoredMcpServer): string | undefined {
    if (server.auth === "bearer") return server.token;
    if (server.auth === "oauth") return server.oauth?.accessToken;
    return undefined;
  }

  function enableMcpOnBot(botId: string, name: string, expectedLifetime?: string): boolean {
    const fresh = botMatchesLifetime(botId, expectedLifetime);
    if (!fresh) return false;
    if (fresh.enabledMcpServers.includes(name)) return true;
    store.managedBots.upsertManagedBot({
      ...fresh,
      enabledMcpServers: [...fresh.enabledMcpServers, name],
      updatedAt: Date.now(),
    });
    return true;
  }

  function disableMcpOnBot(botId: string, name: string): boolean {
    const fresh = liveBot(botId);
    if (!fresh) return false;
    if (!fresh.enabledMcpServers.includes(name)) return true;
    store.managedBots.upsertManagedBot({
      ...fresh,
      enabledMcpServers: fresh.enabledMcpServers.filter((entry) => entry !== name),
      updatedAt: Date.now(),
    });
    return true;
  }

  const oauthManager = createMcpOAuthManager({
    outboundFetch,
    runProbe,
    mcpStore,
    botLifetime: currentBotLifetime,
    onAuthorized: (botId, mcpName, expectedLifetime) =>
      enableMcpOnBot(botId, mcpName, expectedLifetime),
    now,
    nowMs,
  });

  function toKeyConnection(
    bot: ManagedBotRecord,
    spec: KeyConnectorSpec,
    checked?: string | { checkedAt: string; status: IntegrationStatus; detail: string },
  ): IntegrationConnection {
    const { stored, envValue, value } = resolveKeyMaterial(bot, spec);
    // Match the runtime's scope precedence. Never read another assistant's key material.
    const configured = stored ? store.secrets.scopesForName(KEY_PREFIX + spec.keyName) : [];
    const hasKey = (scope: SecretScope) =>
      configured.some((key) => key.kind === scope.kind && key.id === scope.id);
    const next =
      stored &&
      scopesForBot(bot).find((scope) => scope.kind !== stored.scope.kind && hasKey(scope))?.kind;
    const fallback =
      next === "owner" || next === "household" ? next : stored && envValue ? "host_env" : undefined;
    // The route filters the resulting IDs for the signed-in member's visibility.
    const botIds =
      stored && stored.scope.kind !== "bot"
        ? store.managedBots
            .listManagedBots()
            .filter(
              (candidate) =>
                candidate.archivedAt == null &&
                botCanSeeScope(candidate, stored.scope) &&
                scopesForBot(candidate).find(hasKey)?.kind === stored.scope.kind,
            )
            .map((candidate) => candidate.id)
        : [bot.id];
    const hasStored = Boolean(stored);
    const hasEnv = Boolean(envValue);
    const connected = Boolean(value);
    const checkedObj = typeof checked === "object" ? checked : undefined;
    const checkedAt = typeof checked === "string" ? checked : checkedObj?.checkedAt;
    const status: IntegrationStatus = !connected
      ? "not_connected"
      : spec.retired
        ? "configured"
        : (checkedObj?.status ?? "connected");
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
        connect: !spec.retired,
        check: !spec.retired,
        disconnect: hasStored,
      },
      setup: spec.retired
        ? []
        : [
            {
              key: "api_key",
              label: `${spec.name} API key`,
              kind: "secret",
              required: true,
            },
          ],
      capabilities: spec.capabilities,
      botIds,
      ...(fallback ? { fallback } : {}),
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
    const refused = isGooglePersonalMcpUrl(server.url);
    const status: IntegrationStatus = refused
      ? "unavailable"
      : (server.lastStatus ??
        (server.auth === "oauth"
          ? server.oauth?.accessToken && !isOAuthTokenExpired(server, nowMs())
            ? "connected"
            : server.oauth?.accessToken
              ? "expired"
              : "not_connected"
          : enabled
            ? "configured"
            : "not_connected"));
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
      detail: refused
        ? GOOGLE_PERSONAL_MCP_REFUSAL
        : (server.lastDetail ??
          (server.auth === "oauth"
            ? `Custom OAuth HTTP MCP server (${origin}).`
            : server.auth === "bearer"
              ? `Custom HTTP MCP server (${origin}) with encrypted bearer token.`
              : `Custom HTTP MCP server (${origin}).`)),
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

    if (input.operation === "return") {
      return oauthManager.handleReturn({
        ...(input.callbackUrl !== undefined ? { callbackUrl: input.callbackUrl } : {}),
        ...(input.browserKey !== undefined ? { browserKey: input.browserKey } : {}),
      });
    }

    const bot = resolveBot(input.profile);

    if (input.operation === "callback") {
      return oauthManager.handleCallback({
        botId: bot.id,
        ...(input.flowId !== undefined ? { flowId: input.flowId } : {}),
        ...(input.callbackUrl !== undefined ? { callbackUrl: input.callbackUrl } : {}),
      });
    }

    if (input.operation === "flow") {
      return oauthManager.getFlow(input.flowId, bot.id);
    }

    if (input.operation === "cancel") {
      return oauthManager.cancelFlow(input.flowId, bot.id, input.canManageHousehold);
    }

    switch (input.operation) {
      case "list": {
        const forceRefresh = input.refresh === true;
        const offered = KEY_CONNECTORS.filter(
          (spec) => !spec.retired || resolveKeyMaterial(bot, spec).stored,
        );
        const keyConnections = await Promise.all(
          offered.map(async (spec) => {
            const { value: apiKey } = resolveKeyMaterial(bot, spec);
            if (!apiKey || spec.retired) return toKeyConnection(bot, spec);
            const cacheKey = `${bot.id}:${spec.id}`;
            const cached = keyChecks.get(cacheKey);
            const fresh =
              !forceRefresh &&
              cached &&
              cached.fingerprint === apiKey &&
              nowMs() - cached.at < AUTO_CHECK_TTL_MS;
            if (fresh) return toKeyConnection(bot, spec, cached);
            if (!keyVerifier) return toKeyConnection(bot, spec);
            const probed = await keyVerifier(spec, apiKey).catch(() => undefined);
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
        const storedMcps = mcpStore.listVisible(scopesForBot(bot));
        const mcpConnections = (
          await Promise.all(
            storedMcps.map(async (entry): Promise<IntegrationConnection | undefined> => {
              const { server, scope } = entry;
              const checkedMs = server.checkedAt ? Date.parse(server.checkedAt) : Number.NaN;
              const fresh =
                !forceRefresh &&
                Number.isFinite(checkedMs) &&
                nowMs() - checkedMs < AUTO_CHECK_TTL_MS;
              if (fresh || isGooglePersonalMcpUrl(server.url)) return toMcpConnection(bot, entry);
              if (server.auth === "oauth" && !server.oauth?.accessToken) {
                return toMcpConnection(bot, entry);
              }
              if (!forceRefresh && !autoProbeMcpEnabled) {
                return toMcpConnection(bot, entry);
              }
              const current = mcpStore.getVersioned(scope, server.name);
              if (!current) return undefined;
              const expectedRevision = current.recordRevision!;
              const statusSeq = nextStatusSeq(scope, current.name);
              const token = activeTokenFor(current);
              const probed = await runProbe(current.url, token).catch(() => undefined);
              if (!probed || !isLatestStatusSeq(scope, current.name, statusSeq)) {
                const latest = mcpStore.get(scope, current.name);
                return latest ? toMcpConnection(bot, { server: latest, scope }) : undefined;
              }
              const cas = mcpStore.updateIfRevision(
                scope,
                current.name,
                expectedRevision,
                (latest) => ({
                  ...latest,
                  checkedAt: now(),
                  lastStatus: probed.status,
                  lastDetail: probed.detail,
                }),
                { preserveRevision: true },
              );
              if (!cas.ok) {
                return cas.reason === "conflict"
                  ? toMcpConnection(bot, { server: cas.latest, scope })
                  : undefined;
              }
              return toMcpConnection(bot, { server: cas.server, scope });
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
        const url = validateMcpServerUrl(mcp.url, {
          requireHttpsUnlessLoopback: mcp.auth !== "none",
        });
        const staticClient = staticOAuthClient(mcp, input.canManageHousehold);
        const requestedScope = parseIntegrationScope(mcp.scope ?? input.scope);
        const targetScope = resolveWriteScope(bot, requestedScope, input.canManageHousehold);
        if (mcp.auth === "oauth") {
          const redirectUri = input.redirectUri?.trim();
          if (!redirectUri) {
            throw new InvalidInput("OAuth sign-in requires an application callback URL.");
          }
          const existing = findMcpForBot(bot, name, targetScope.kind);
          return oauthManager.startOAuthFlow({
            bot,
            name,
            url,
            scope: targetScope,
            redirectUri,
            ...(existing?.server !== undefined ? { existing: existing.server } : {}),
            ...(mcp.oauthScopes !== undefined ? { requestedScopes: mcp.oauthScopes } : {}),
            ...(staticClient !== undefined ? { staticClient } : {}),
            ...(input.signInReturn !== undefined ? { signInReturn: input.signInReturn } : {}),
          });
        }
        const token = mcp.auth === "bearer" ? mcp.token?.trim() : undefined;
        if (mcp.auth === "bearer" && !token)
          throw new InvalidInput("Enter an access token for bearer authentication.");
        const expectedLifetime = currentBotLifetime(bot.id);
        if (expectedLifetime === undefined) {
          throw new NotFound(assistantNotFoundMessage, "assistant_not_found");
        }
        const baseline = mcpStore.getVersioned(targetScope, name);
        const probe = await runProbe(url, token);
        const checkedAt = now();
        store.transaction(() => {
          if (!botMatchesLifetime(bot.id, expectedLifetime)) {
            throw new NotFound(assistantNotFoundMessage, "assistant_not_found");
          }
          const nextRecord: StoredMcpServer = {
            name,
            url,
            auth: mcp.auth,
            ...(token ? { token } : {}),
            createdAt: baseline?.createdAt ?? checkedAt,
            checkedAt,
            lastStatus: probe.status,
            lastDetail: probe.detail,
          };
          if (baseline) {
            const cas = mcpStore.updateIfRevision(
              targetScope,
              name,
              baseline.recordRevision!,
              () => nextRecord,
            );
            if (!cas.ok) {
              if (cas.reason === "missing") {
                throw new NotFound("Custom MCP connection not found.");
              }
              throw new Conflict(
                "This MCP connection changed while it was being checked. Try again.",
              );
            }
          } else {
            const created = mcpStore.createIfAbsent(targetScope, nextRecord);
            if (!created.ok) {
              throw new Conflict(
                "This MCP connection was created while it was being checked. Try again.",
              );
            }
          }
          if (!enableMcpOnBot(bot.id, name, expectedLifetime)) {
            throw new NotFound(assistantNotFoundMessage, "assistant_not_found");
          }
          nextStatusSeq(targetScope, name);
        });
        oauthManager.cancelPendingFlowsFor(targetScope, name);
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
          const { value: activeKey } = resolveKeyMaterial(bot, keySpec);
          if (!keyVerifier || !activeKey) return base;
          const probe = await keyVerifier(keySpec, activeKey);
          return {
            ...base,
            status: probe.status,
            detail: probe.detail,
            checkedAt,
          };
        }
        if (id.startsWith(MCP_PREFIX)) {
          const name = id.slice(MCP_PREFIX.length);
          const entry = findMcpForBot(bot, name, parseIntegrationScope(input.scope));
          if (!entry) throw new NotFound("Custom MCP connection not found.");
          let current: StoredMcpServer | undefined = mcpStore.getVersioned(entry.scope, name);
          if (!current) throw new NotFound("Custom MCP connection not found.");
          if (isGooglePersonalMcpUrl(current.url)) {
            return toMcpConnection(bot, { server: current, scope: entry.scope });
          }
          if (current.auth === "oauth" && needsOAuthRefresh(current, nowMs())) {
            current = await oauthManager.refreshOAuthServer(
              { server: current, scope: entry.scope },
              { bypassCooldown: true },
            );
            if (!current) throw new NotFound("Custom MCP connection not found.");
          }
          let expectedRevision = current.recordRevision!;
          let statusSeq = nextStatusSeq(entry.scope, name);
          const tokenToProbe = activeTokenFor(current);
          if (tokenToProbe && !isSafeCredentialUrl(current.url)) {
            throw new InvalidInput(
              "Authenticated MCP server URL must use https:// (plaintext http:// is allowed on loopback only).",
            );
          }
          let probe = await runProbe(current.url, tokenToProbe);
          // Re-check live revision before reacting to a 401 so a delayed probe cannot refresh
          // (or expire) a token that was already rotated or replaced by another check.
          const postProbe = mcpStore.get(entry.scope, name);
          if (!postProbe) throw new NotFound("Custom MCP connection not found.");
          if (
            postProbe.recordRevision !== expectedRevision ||
            !isLatestStatusSeq(entry.scope, name, statusSeq)
          ) {
            return toMcpConnection(bot, { server: postProbe, scope: entry.scope });
          }
          if (
            current.auth === "oauth" &&
            (probe.httpStatus === 401 || probe.status === "expired") &&
            current.oauth?.refreshToken
          ) {
            current = await oauthManager.refreshOAuthServer(
              { server: current, scope: entry.scope },
              { bypassCooldown: true },
            );
            if (!current) throw new NotFound("Custom MCP connection not found.");
            if (current.lastStatus === "expired") {
              return toMcpConnection(bot, { server: current, scope: entry.scope });
            }
            expectedRevision = current.recordRevision!;
            statusSeq = nextStatusSeq(entry.scope, name);
            probe = await runProbe(current.url, activeTokenFor(current));
          }
          if (!isLatestStatusSeq(entry.scope, name, statusSeq)) {
            const latest = mcpStore.get(entry.scope, name);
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
          const cas = mcpStore.updateIfRevision(
            entry.scope,
            name,
            expectedRevision,
            (latest) => ({
              ...latest,
              checkedAt,
              lastStatus: nextStatus,
              lastDetail: nextDetail,
            }),
            { preserveRevision: true },
          );
          if (!cas.ok) {
            if (cas.reason === "missing") throw new NotFound("Custom MCP connection not found.");
            return toMcpConnection(bot, { server: cas.latest, scope: entry.scope });
          }
          return toMcpConnection(bot, { server: cas.server, scope: entry.scope });
        }
        if (id === "apple") return appleConnection(bot);
        throw new NotFound("Integration not found.");
      }
      case "connect": {
        const id = input.id ?? "";
        const keySpec = keyMap.get(id);
        if (keySpec?.retired)
          throw new InvalidInput(`${keySpec.name} keys can no longer be added.`);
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
          const entry = findMcpForBot(bot, name, requestedScope);
          if (!entry) throw new NotFound("Custom MCP connection not found.");
          assertHouseholdWriteAllowed(entry.scope, input.canManageHousehold);
          const existing = entry.server;
          if (existing.auth === "oauth") {
            const redirectUri = input.redirectUri?.trim() || existing.oauth?.redirectUri;
            if (!redirectUri) {
              throw new InvalidInput("OAuth reconnect requires an application callback URL.");
            }
            const url = validateMcpServerUrl(input.fields?.url?.trim() || existing.url, {
              requireHttpsUnlessLoopback: true,
            });
            return oauthManager.startOAuthFlow({
              bot,
              name,
              url,
              scope: entry.scope,
              redirectUri,
              existing,
              ...(input.fields?.oauthScopes !== undefined
                ? { requestedScopes: input.fields.oauthScopes }
                : {}),
              ...(input.signInReturn !== undefined ? { signInReturn: input.signInReturn } : {}),
            });
          }
          const submittedToken = input.fields?.token?.trim();
          const token = submittedToken || existing.token;
          const url = validateMcpServerUrl(input.fields?.url?.trim() || existing.url, {
            requireHttpsUnlessLoopback: Boolean(token),
          });
          if (
            !submittedToken &&
            existing.token &&
            new URL(url).origin !== new URL(existing.url).origin
          ) {
            throw new InvalidInput(
              "Enter the access token again to use a different server address.",
            );
          }
          const expectedLifetime = currentBotLifetime(bot.id);
          if (expectedLifetime === undefined) {
            throw new NotFound(assistantNotFoundMessage, "assistant_not_found");
          }
          const baseline = mcpStore.getVersioned(entry.scope, name);
          if (!baseline) throw new NotFound("Custom MCP connection not found.");
          const probe = await runProbe(url, token);
          const checkedAt = now();
          store.transaction(() => {
            if (!botMatchesLifetime(bot.id, expectedLifetime)) {
              throw new NotFound(assistantNotFoundMessage, "assistant_not_found");
            }
            const cas = mcpStore.updateIfRevision(
              entry.scope,
              name,
              baseline.recordRevision!,
              (latest) => ({
                ...latest,
                url,
                ...(token ? { token, auth: "bearer" as const } : {}),
                checkedAt,
                lastStatus: probe.status,
                lastDetail: probe.detail,
              }),
            );
            if (!cas.ok) {
              if (cas.reason === "missing") {
                throw new NotFound("Custom MCP connection not found.");
              }
              throw new Conflict(
                "This MCP connection changed while it was being checked. Try again.",
              );
            }
            if (!enableMcpOnBot(bot.id, name, expectedLifetime)) {
              throw new NotFound(assistantNotFoundMessage, "assistant_not_found");
            }
            nextStatusSeq(entry.scope, name);
          });
          oauthManager.cancelPendingFlowsFor(entry.scope, name);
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
          const entry = findMcpForBot(bot, name, requestedScope);
          const targetScope =
            entry?.scope ?? resolveWriteScope(bot, requestedScope, input.canManageHousehold);
          assertHouseholdWriteAllowed(targetScope, input.canManageHousehold);
          oauthManager.cancelPendingFlowsFor(targetScope, name);
          nextStatusSeq(targetScope, name);
          mcpStore.remove(targetScope, name);
          if (targetScope.kind === "bot") {
            disableMcpOnBot(bot.id, name);
          } else {
            for (const candidate of store.managedBots.listManagedBots()) {
              if (candidate.archivedAt != null || !botCanSeeScope(candidate, targetScope)) continue;
              if (!findMcpForBot(candidate, name)) disableMcpOnBot(candidate.id, name);
            }
          }
          return { ok: true };
        }
        throw new NotFound("Integration not found.");
      }
    }
  }

  function toHarnessSpec(server: StoredMcpServer): HarnessMcpServerSpec | undefined {
    if (isGooglePersonalMcpUrl(server.url)) return undefined;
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
    const bot = liveBot(botId);
    if (!bot) return [];
    return mcpStore.listVisible(scopesForBot(bot)).flatMap(({ server }) => {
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
    const initialEntries = mcpStore
      .listVisible(scopesForBot(bot))
      .filter(({ server }) => !allowed || allowed.has(server.name));
    const initialScopes = new Map(
      initialEntries.map(({ server, scope }) => [server.name, `${scope.kind}:${scope.id}`]),
    );
    // Phase 1: perform any needed OAuth token refreshes in parallel while re-reading live storage before each refresh.
    await Promise.all(
      initialEntries.map(async (entry) => {
        const current = mcpStore.get(entry.scope, entry.server.name);
        if (!current) return;
        if (
          current.auth === "oauth" &&
          isSafeCredentialUrl(current.url) &&
          needsOAuthRefresh(current, nowMs())
        ) {
          await oauthManager.refreshOAuthServer({ server: current, scope: entry.scope });
        }
      }),
    );
    // Phase 2 (purely synchronous): re-read live storage and the bot's enabled list after all awaits
    // settle so neither a disconnected connection nor a shadowed broader-scope fallback can leak in.
    const freshBot = liveBot(botId);
    if (!freshBot) return [];
    const freshEnabled = new Set(freshBot.enabledMcpServers);
    const freshEntries = mcpStore
      .listVisible(scopesForBot(freshBot))
      .filter(({ server, scope }) => {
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
            current.recordRevision
          ) {
            mcpStore.updateIfRevision(
              scope,
              current.name,
              current.recordRevision,
              (latest) => ({
                ...latest,
                checkedAt: now(),
                lastStatus: "expired",
                lastDetail: "OAuth session expired. Reconnect to sign in again.",
              }),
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
    const bot = liveBot(botId);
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
    readOnlyServers: (specs) => readOnlyMcpServers(specs, outboundFetch),
    envForBot,
  };
}
