import { createHash, randomBytes } from "node:crypto";
import { Conflict, InvalidInput, NotFound } from "../../shared/errors.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type {
  ConnectionRequestResult,
  ConnectionRequestSettle,
  IntegrationCatalog,
  IntegrationCategory,
  IntegrationConnection,
  IntegrationFlow,
  IntegrationRequest,
  IntegrationScope,
  IntegrationStatus,
} from "../../shared/integrations.js";
import { visibleScopes, type SecretBotContext, type SecretScope } from "../store-secrets.js";
import type { Store } from "../store.js";
import type { HarnessMcpServerSpec } from "./driver.js";

const MCP_PREFIX = "mcp:";
const KEY_PREFIX = "integration_key:";
const MCP_NAME_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const RESERVED_MCP_NAMES = new Set(["wildbots"]);
const OAUTH_FLOW_TTL_MS = 10 * 60 * 1000;
const OAUTH_REFRESH_SKEW_MS = 60 * 1000;
const OAUTH_HTTP_TIMEOUT_MS = 10_000;
const BLOCKED_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
]);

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

interface StoredMcpOAuth {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  issuer?: string;
  resource?: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scope?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}

interface StoredMcpServer {
  name: string;
  url: string;
  auth: "none" | "bearer" | "oauth";
  token?: string;
  oauth?: StoredMcpOAuth;
  createdAt: string;
  checkedAt?: string;
  lastStatus?: IntegrationStatus;
  lastDetail?: string;
}

interface ScopedMcpServer {
  server: StoredMcpServer;
  scope: SecretScope;
}

interface PendingOAuthFlow {
  flowId: string;
  state: string;
  botId: string;
  name: string;
  url: string;
  scope: SecretScope;
  oauth: StoredMcpOAuth;
  codeVerifier: string;
  authUrl: string;
  expiresAtMs: number;
  status: IntegrationFlow["status"];
  message: string;
  settledKind?: IntegrationFlow["kind"];
}

export interface McpProbeResult {
  status: "connected" | "unavailable" | "expired";
  detail: string;
  httpStatus?: number;
}

export interface NativeIntegrationsHandler {
  handle(
    input: IntegrationRequest,
  ): Promise<IntegrationCatalog | IntegrationConnection | IntegrationFlow | { ok: true }>;
  settleConnectionRequest(input: ConnectionRequestSettle): Promise<ConnectionRequestResult>;
  mcpServersForBot(botId: string): HarnessMcpServerSpec[];
  prepareMcpServersForBot(botId: string): Promise<HarnessMcpServerSpec[]>;
  envForBot(botId: string): Record<string, string>;
}

function validateHttpEndpointUrl(raw: string, label = "MCP server URL"): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new InvalidInput(`Enter a valid http:// or https:// ${label}.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new InvalidInput(`${label} must use http:// or https://.`);
  if (url.username || url.password)
    throw new InvalidInput(
      `Do not include credentials in the ${label}; use Access token or OAuth authentication.`,
    );
  const host = url.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(host)) throw new InvalidInput(`That host cannot be used as a ${label}.`);
  return url.href;
}

function parseWwwAuthenticate(header: string | null): {
  resourceMetadata?: string;
  scope?: string;
} {
  if (!header) return {};
  const result: { resourceMetadata?: string; scope?: string } = {};
  const regex = /([a-zA-Z0-9_-]+)=(?:"([^"\\]*(?:\\.[^"\\]*)*)"|([^\s,]+))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(header)) !== null) {
    const key = match[1]!.toLowerCase();
    const val = (match[2] ?? match[3] ?? "").replace(/\\(.)/g, "$1");
    if (key === "resource_metadata" && val) result.resourceMetadata = val;
    if (key === "scope" && val) result.scope = val;
  }
  return result;
}

async function fetchJsonOptional(
  fetchImpl: typeof fetch,
  url: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    validateHttpEndpointUrl(url, "OAuth metadata URL");
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const json = (await response.json()) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) return undefined;
    return json as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function defaultProbeMcp(
  url: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<McpProbeResult> {
  try {
    const response = await fetchImpl(url, {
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
      signal: AbortSignal.timeout(5_000),
    });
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

function parseStoredOAuth(raw: unknown): StoredMcpOAuth | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Partial<StoredMcpOAuth>;
  if (
    typeof obj.authorizationEndpoint !== "string" ||
    typeof obj.tokenEndpoint !== "string" ||
    typeof obj.clientId !== "string" ||
    typeof obj.redirectUri !== "string"
  ) {
    return undefined;
  }
  return {
    authorizationEndpoint: obj.authorizationEndpoint,
    tokenEndpoint: obj.tokenEndpoint,
    ...(typeof obj.registrationEndpoint === "string" && obj.registrationEndpoint
      ? { registrationEndpoint: obj.registrationEndpoint }
      : {}),
    ...(typeof obj.issuer === "string" && obj.issuer ? { issuer: obj.issuer } : {}),
    ...(typeof obj.resource === "string" && obj.resource ? { resource: obj.resource } : {}),
    clientId: obj.clientId,
    ...(typeof obj.clientSecret === "string" && obj.clientSecret
      ? { clientSecret: obj.clientSecret }
      : {}),
    redirectUri: obj.redirectUri,
    ...(typeof obj.scope === "string" && obj.scope ? { scope: obj.scope } : {}),
    ...(typeof obj.accessToken === "string" && obj.accessToken
      ? { accessToken: obj.accessToken }
      : {}),
    ...(typeof obj.refreshToken === "string" && obj.refreshToken
      ? { refreshToken: obj.refreshToken }
      : {}),
    ...(typeof obj.expiresAt === "number" && Number.isFinite(obj.expiresAt)
      ? { expiresAt: obj.expiresAt }
      : {}),
  };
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
    const oauth = parsed.auth === "oauth" ? parseStoredOAuth(parsed.oauth) : undefined;
    return {
      name: parsed.name,
      url: parsed.url,
      auth: parsed.auth,
      ...(typeof parsed.token === "string" && parsed.token ? { token: parsed.token } : {}),
      ...(oauth ? { oauth } : {}),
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

function isTokenRevokedError(httpStatus: number, oauthError?: string): boolean {
  if (httpStatus === 401) return true;
  if (!oauthError) return false;
  return ["invalid_grant", "invalid_token", "unauthorized_client"].includes(
    oauthError.toLowerCase(),
  );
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
  fetchImpl = fetch,
  probeMcp,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
}: {
  store: Store;
  requireBot: (id: string) => ManagedBotRecord;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  probeMcp?: (url: string, token: string | undefined) => Promise<McpProbeResult>;
  now?: () => string;
  nowMs?: () => number;
}): NativeIntegrationsHandler {
  const keyMap = new Map(KEY_CONNECTORS.map((spec) => [spec.id, spec]));
  const runProbe =
    probeMcp ?? ((url: string, token?: string) => defaultProbeMcp(url, token, fetchImpl));
  const flowsById = new Map<string, PendingOAuthFlow>();
  const flowsByState = new Map<string, PendingOAuthFlow>();
  const refreshInFlight = new Map<string, Promise<StoredMcpServer>>();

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

  function resolveWriteScope(bot: ManagedBotRecord, requested?: IntegrationScope): SecretScope {
    if (!requested || requested === "bot") return { kind: "bot", id: bot.id };
    if (requested === "household") return { kind: "household", id: "" };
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

  function readStoredMcp(
    bot: ManagedBotRecord,
    name: string,
    explicitScope?: IntegrationScope,
  ): ScopedMcpServer | undefined {
    const secretName = `${MCP_PREFIX}${name}`;
    const candidateScopes = explicitScope
      ? [resolveWriteScope(bot, explicitScope)]
      : scopesForBot(bot);
    for (const scope of candidateScopes) {
      const row = store.secrets
        .listScopeSecrets(scope, secretName)
        .find((entry) => entry.name === secretName);
      const parsed = row ? parseStoredMcp(row.value) : undefined;
      if (parsed) return { server: parsed, scope };
    }
    return undefined;
  }

  function saveStoredMcp(scope: SecretScope, server: StoredMcpServer) {
    store.secrets.setSecret(
      scope,
      `${MCP_PREFIX}${server.name}`,
      JSON.stringify(server),
      "integrations",
    );
  }

  function pruneExpiredFlows() {
    const currentMs = nowMs();
    for (const flow of flowsById.values()) {
      if (flow.status === "pending" && currentMs > flow.expiresAtMs) {
        flow.status = "expired";
        flow.message = "This browser sign-in expired. Start Connect again.";
        flowsByState.delete(flow.state);
      }
      if (currentMs > flow.expiresAtMs + OAUTH_FLOW_TTL_MS) {
        flowsById.delete(flow.flowId);
        flowsByState.delete(flow.state);
      }
    }
  }

  function activeTokenFor(server: StoredMcpServer): string | undefined {
    if (server.auth === "bearer") return server.token;
    if (server.auth === "oauth") return server.oauth?.accessToken;
    return undefined;
  }

  function needsOAuthRefresh(server: StoredMcpServer): boolean {
    if (server.auth !== "oauth" || !server.oauth?.refreshToken) return false;
    if (!server.oauth.accessToken) return true;
    if (typeof server.oauth.expiresAt !== "number") return false;
    return server.oauth.expiresAt <= nowMs() + OAUTH_REFRESH_SKEW_MS;
  }

  async function discoverMcpOAuth(
    mcpUrl: string,
    redirectUri: string,
    existingOAuth?: StoredMcpOAuth,
    requestedScopes?: string,
  ): Promise<StoredMcpOAuth> {
    const parsedMcp = new URL(mcpUrl);
    let wwwAuthHeader: string | null = null;
    try {
      const probeResp = await fetchImpl(mcpUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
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
        signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
      });
      wwwAuthHeader = probeResp.headers.get("www-authenticate");
    } catch {
      /* Continue with well-known discovery even if initial probe failed. */
    }
    const challenge = parseWwwAuthenticate(wwwAuthHeader);

    // 1. RFC 9728 Protected Resource Metadata
    const resourceCandidates: string[] = [];
    if (challenge.resourceMetadata) resourceCandidates.push(challenge.resourceMetadata);
    const cleanPath = parsedMcp.pathname.replace(/\/+$/, "");
    if (cleanPath && cleanPath !== "/") {
      resourceCandidates.push(
        `${parsedMcp.origin}/.well-known/oauth-protected-resource${cleanPath}`,
      );
    }
    resourceCandidates.push(`${parsedMcp.origin}/.well-known/oauth-protected-resource`);

    let resourceMeta: Record<string, unknown> | undefined;
    for (const candidate of resourceCandidates) {
      resourceMeta = await fetchJsonOptional(fetchImpl, candidate);
      if (resourceMeta) break;
    }

    const authServers = Array.isArray(resourceMeta?.authorization_servers)
      ? resourceMeta.authorization_servers.filter((v): v is string => typeof v === "string" && !!v)
      : [];
    const authServerBase = authServers[0]
      ? validateHttpEndpointUrl(authServers[0], "OAuth authorization server URL")
      : parsedMcp.origin;
    const parsedAuth = new URL(authServerBase);
    const authPath = parsedAuth.pathname.replace(/\/+$/, "");

    // 2. RFC 8414 Authorization Server Metadata (with OIDC fallback)
    const authCandidates: string[] = [];
    if (authPath && authPath !== "/") {
      authCandidates.push(`${parsedAuth.origin}/.well-known/oauth-authorization-server${authPath}`);
      authCandidates.push(`${parsedAuth.origin}/.well-known/openid-configuration${authPath}`);
      authCandidates.push(`${parsedAuth.origin}${authPath}/.well-known/openid-configuration`);
    }
    authCandidates.push(`${parsedAuth.origin}/.well-known/oauth-authorization-server`);
    authCandidates.push(`${parsedAuth.origin}/.well-known/openid-configuration`);

    let authMeta: Record<string, unknown> | undefined;
    for (const candidate of authCandidates) {
      authMeta = await fetchJsonOptional(fetchImpl, candidate);
      if (authMeta) break;
    }

    const codeChallengeMethods = Array.isArray(authMeta?.code_challenge_methods_supported)
      ? authMeta.code_challenge_methods_supported
      : undefined;
    if (codeChallengeMethods && !codeChallengeMethods.includes("S256")) {
      throw new Conflict("This MCP OAuth server does not support PKCE S256.");
    }

    const authorizationEndpoint = validateHttpEndpointUrl(
      typeof authMeta?.authorization_endpoint === "string"
        ? authMeta.authorization_endpoint
        : `${parsedAuth.origin}/authorize`,
      "OAuth authorization endpoint",
    );
    const tokenEndpoint = validateHttpEndpointUrl(
      typeof authMeta?.token_endpoint === "string"
        ? authMeta.token_endpoint
        : `${parsedAuth.origin}/token`,
      "OAuth token endpoint",
    );
    const registrationEndpoint =
      typeof authMeta?.registration_endpoint === "string"
        ? validateHttpEndpointUrl(authMeta.registration_endpoint, "OAuth registration endpoint")
        : existingOAuth?.registrationEndpoint;

    const resourceScopes = Array.isArray(resourceMeta?.scopes_supported)
      ? resourceMeta.scopes_supported
          .filter((v): v is string => typeof v === "string" && !!v.trim())
          .join(" ")
      : undefined;
    const authScopes = Array.isArray(authMeta?.scopes_supported)
      ? authMeta.scopes_supported
          .filter((v): v is string => typeof v === "string" && !!v.trim())
          .join(" ")
      : undefined;
    const resolvedScope =
      requestedScopes?.trim() ||
      existingOAuth?.scope?.trim() ||
      challenge.scope?.trim() ||
      resourceScopes ||
      authScopes ||
      undefined;
    const resource =
      typeof resourceMeta?.resource === "string" && resourceMeta.resource.trim()
        ? resourceMeta.resource.trim()
        : undefined;
    const issuer =
      typeof authMeta?.issuer === "string" && authMeta.issuer.trim()
        ? authMeta.issuer.trim()
        : undefined;

    // 3. RFC 7591 Dynamic Client Registration (reuse stored client when redirectUri matches)
    let clientId =
      existingOAuth?.clientId && existingOAuth.redirectUri === redirectUri
        ? existingOAuth.clientId
        : undefined;
    let clientSecret =
      existingOAuth?.clientId && existingOAuth.redirectUri === redirectUri
        ? existingOAuth.clientSecret
        : undefined;

    if (!clientId) {
      if (!registrationEndpoint) {
        throw new Conflict(
          "This MCP server did not advertise an OAuth dynamic client registration endpoint.",
        );
      }
      let regResponse: Response;
      try {
        regResponse = await fetchImpl(registrationEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            client_name: "WildBots",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Could not reach OAuth registration.";
        throw new Conflict(`MCP OAuth client registration failed: ${msg}`);
      }
      if (!regResponse.ok) {
        throw new Conflict(
          `MCP OAuth client registration was refused (HTTP ${regResponse.status}).`,
        );
      }
      const regJson = (await regResponse.json()) as {
        client_id?: unknown;
        client_secret?: unknown;
      };
      if (typeof regJson.client_id !== "string" || !regJson.client_id.trim()) {
        throw new Conflict("MCP OAuth registration did not return a client_id.");
      }
      clientId = regJson.client_id.trim();
      clientSecret =
        typeof regJson.client_secret === "string" && regJson.client_secret.trim()
          ? regJson.client_secret.trim()
          : undefined;
    }

    return {
      authorizationEndpoint,
      tokenEndpoint,
      ...(registrationEndpoint ? { registrationEndpoint } : {}),
      ...(issuer ? { issuer } : {}),
      ...(resource ? { resource } : {}),
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      redirectUri,
      ...(resolvedScope ? { scope: resolvedScope } : {}),
    };
  }

  async function startOAuthFlow({
    bot,
    name,
    url,
    scope,
    redirectUri,
    existing,
    requestedScopes,
  }: {
    bot: ManagedBotRecord;
    name: string;
    url: string;
    scope: SecretScope;
    redirectUri: string;
    existing?: StoredMcpServer;
    requestedScopes?: string;
  }): Promise<IntegrationFlow> {
    pruneExpiredFlows();
    const validRedirect = validateHttpEndpointUrl(redirectUri, "OAuth redirect URI");
    const oauth = await discoverMcpOAuth(url, validRedirect, existing?.oauth, requestedScopes);
    const flowId = randomBytes(18).toString("base64url");
    const state = randomBytes(24).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

    const authUrl = new URL(oauth.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", oauth.clientId);
    authUrl.searchParams.set("redirect_uri", validRedirect);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", state);
    if (oauth.scope) authUrl.searchParams.set("scope", oauth.scope);
    if (oauth.resource) authUrl.searchParams.set("resource", oauth.resource);

    const expiresAtMs = nowMs() + OAUTH_FLOW_TTL_MS;
    const pendingFlow: PendingOAuthFlow = {
      flowId,
      state,
      botId: bot.id,
      name,
      url,
      scope,
      oauth,
      codeVerifier,
      authUrl: authUrl.toString(),
      expiresAtMs,
      status: "pending",
      message: `Finish signing in to ${name} in your browser.`,
    };
    flowsById.set(flowId, pendingFlow);
    flowsByState.set(state, pendingFlow);

    // Persist preliminary OAuth server config so the connection is tracked even before callback finishes.
    const checkedAt = now();
    const preliminary: StoredMcpServer = {
      name,
      url,
      auth: "oauth",
      oauth: {
        ...oauth,
        ...(existing?.oauth?.accessToken ? { accessToken: existing.oauth.accessToken } : {}),
        ...(existing?.oauth?.refreshToken ? { refreshToken: existing.oauth.refreshToken } : {}),
        ...(existing?.oauth?.expiresAt ? { expiresAt: existing.oauth.expiresAt } : {}),
      },
      createdAt: existing?.createdAt ?? checkedAt,
      checkedAt,
      lastStatus: existing?.oauth?.accessToken
        ? (existing.lastStatus ?? "expired")
        : "not_connected",
      lastDetail: "Waiting for browser OAuth sign-in.",
    };
    saveStoredMcp(scope, preliminary);

    return {
      kind: "redirect",
      status: "pending",
      flowId,
      url: pendingFlow.authUrl,
      connectionId: `${MCP_PREFIX}${name}`,
      message: pendingFlow.message,
      expiresAt: new Date(expiresAtMs).toISOString(),
      callbackInput: true,
    };
  }

  async function refreshOAuthServer(entry: ScopedMcpServer): Promise<StoredMcpServer> {
    const { server, scope } = entry;
    const oauth = server.oauth;
    if (server.auth !== "oauth" || !oauth?.refreshToken) return server;
    const inflightKey = `${scope.kind}:${scope.id}:${server.name}`;
    const existingRefresh = refreshInFlight.get(inflightKey);
    if (existingRefresh) return existingRefresh;

    const run = (async (): Promise<StoredMcpServer> => {
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: oauth.refreshToken!,
        client_id: oauth.clientId,
      });
      if (oauth.clientSecret) form.set("client_secret", oauth.clientSecret);
      if (oauth.resource) form.set("resource", oauth.resource);
      let response: Response;
      try {
        response = await fetchImpl(oauth.tokenEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: form.toString(),
          signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
        });
      } catch {
        return server;
      }
      const checkedAt = now();
      let payload: Record<string, unknown> = {};
      try {
        payload = (await response.json()) as Record<string, unknown>;
      } catch {
        /* Handled via status below. */
      }
      if (!response.ok || typeof payload.access_token !== "string" || !payload.access_token) {
        const oauthError = typeof payload.error === "string" ? payload.error : undefined;
        if (isTokenRevokedError(response.status, oauthError)) {
          const expiredOAuth: StoredMcpOAuth = { ...oauth };
          delete expiredOAuth.accessToken;
          delete expiredOAuth.expiresAt;
          if (oauthError?.toLowerCase() === "invalid_grant") delete expiredOAuth.refreshToken;
          const expired: StoredMcpServer = {
            ...server,
            oauth: expiredOAuth,
            checkedAt,
            lastStatus: "expired",
            lastDetail: "OAuth session expired or was revoked. Reconnect to sign in again.",
          };
          saveStoredMcp(scope, expired);
          return expired;
        }
        return server;
      }
      const expiresIn =
        typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
          ? payload.expires_in
          : undefined;
      const updatedOAuth: StoredMcpOAuth = {
        ...oauth,
        accessToken: payload.access_token,
        ...(typeof payload.refresh_token === "string" && payload.refresh_token
          ? { refreshToken: payload.refresh_token }
          : {}),
        ...(expiresIn !== undefined ? { expiresAt: nowMs() + expiresIn * 1000 } : {}),
        ...(typeof payload.scope === "string" && payload.scope ? { scope: payload.scope } : {}),
      };
      const updated: StoredMcpServer = {
        ...server,
        oauth: updatedOAuth,
        checkedAt,
        lastStatus: "connected",
        lastDetail: `Connected to ${new URL(server.url).origin} via OAuth.`,
      };
      saveStoredMcp(scope, updated);
      return updated;
    })();

    refreshInFlight.set(inflightKey, run);
    try {
      return await run;
    } finally {
      refreshInFlight.delete(inflightKey);
    }
  }

  function toFlowResponse(flow: PendingOAuthFlow): IntegrationFlow {
    return {
      kind: flow.settledKind ?? (flow.status === "approved" ? "connected" : "redirect"),
      status: flow.status,
      flowId: flow.flowId,
      ...(flow.status === "pending" ? { url: flow.authUrl, callbackInput: true } : {}),
      connectionId: `${MCP_PREFIX}${flow.name}`,
      message: flow.message,
      expiresAt: new Date(flow.expiresAtMs).toISOString(),
    };
  }

  function toKeyConnection(
    bot: ManagedBotRecord,
    spec: KeyConnectorSpec,
    checkedAt?: string,
  ): IntegrationConnection {
    const stored = readBotKeySecret(bot, spec.keyName);
    const envValue = Object.hasOwn(env, spec.envVar) ? env[spec.envVar]?.trim() : "";
    const hasStored = Boolean(stored?.value.trim());
    const hasEnv = Boolean(envValue);
    const connected = hasStored || hasEnv;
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
      status: connected ? "connected" : "not_connected",
      detail: stored
        ? `${spec.description} Encrypted key saved in ${scopeSummary(stored.scope, bot.name)}.`
        : hasEnv
          ? `${spec.description} Configured via ${spec.envVar} on this host.`
          : `${spec.description} Add an API key to enable for ${bot.name}.`,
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
        ? server.oauth?.accessToken
          ? "connected"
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

  function resolveBot(profile: string): ManagedBotRecord {
    try {
      return requireBot(profile);
    } catch (error) {
      if (profile === "default") {
        const first = store.managedBots.listManagedBots().find((bot) => bot.archivedAt == null);
        if (first) return first;
      }
      throw error;
    }
  }

  async function handle(
    input: IntegrationRequest,
  ): Promise<IntegrationCatalog | IntegrationConnection | IntegrationFlow | { ok: true }> {
    pruneExpiredFlows();

    if (input.operation === "callback") {
      if (!input.callbackUrl) {
        return {
          kind: "instructions",
          status: "expired",
          message: "No active browser sign-in flow was found for this assistant.",
        } satisfies IntegrationFlow;
      }
      let callbackUrl: URL;
      try {
        callbackUrl = new URL(input.callbackUrl);
      } catch {
        throw new InvalidInput("Enter a valid callback URL.");
      }
      const state = callbackUrl.searchParams.get("state") ?? "";
      const flow = state ? flowsByState.get(state) : undefined;
      if (!flow || (input.flowId && flow.flowId !== input.flowId)) {
        return {
          kind: "instructions",
          status: "expired",
          message: "This browser sign-in link expired or was already used. Start Connect again.",
        } satisfies IntegrationFlow;
      }
      // Single-use state: consume immediately before exchanging the authorization code.
      flowsByState.delete(flow.state);
      if (nowMs() > flow.expiresAtMs || flow.status !== "pending") {
        flow.status = "expired";
        flow.message = "This browser sign-in expired. Start Connect again.";
        return toFlowResponse(flow);
      }

      const oauthError = callbackUrl.searchParams.get("error");
      const errorDescription = callbackUrl.searchParams.get("error_description");
      const code = callbackUrl.searchParams.get("code");
      if (oauthError || !code) {
        flow.status = "error";
        flow.settledKind = "instructions";
        flow.message = oauthError
          ? `Sign-in was refused (${oauthError}${errorDescription ? `: ${errorDescription}` : ""}).`
          : "The callback URL did not include an authorization code.";
        return toFlowResponse(flow);
      }

      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: flow.oauth.redirectUri,
        client_id: flow.oauth.clientId,
        code_verifier: flow.codeVerifier,
      });
      if (flow.oauth.clientSecret) form.set("client_secret", flow.oauth.clientSecret);
      if (flow.oauth.resource) form.set("resource", flow.oauth.resource);

      let tokenResp: Response;
      try {
        tokenResp = await fetchImpl(flow.oauth.tokenEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: form.toString(),
          signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
        });
      } catch (error) {
        flow.status = "error";
        flow.settledKind = "instructions";
        flow.message = `Could not exchange OAuth authorization code: ${
          error instanceof Error ? error.message : "network error"
        }`;
        return toFlowResponse(flow);
      }

      let tokenJson: Record<string, unknown> = {};
      try {
        tokenJson = (await tokenResp.json()) as Record<string, unknown>;
      } catch {
        /* Checked below. */
      }
      if (!tokenResp.ok || typeof tokenJson.access_token !== "string" || !tokenJson.access_token) {
        const errCode =
          typeof tokenJson.error === "string" ? tokenJson.error : `HTTP ${tokenResp.status}`;
        flow.status = "error";
        flow.settledKind = "instructions";
        flow.message = `MCP OAuth token exchange failed (${errCode}).`;
        return toFlowResponse(flow);
      }

      const expiresIn =
        typeof tokenJson.expires_in === "number" && Number.isFinite(tokenJson.expires_in)
          ? tokenJson.expires_in
          : undefined;
      const completedOAuth: StoredMcpOAuth = {
        ...flow.oauth,
        accessToken: tokenJson.access_token,
        ...(typeof tokenJson.refresh_token === "string" && tokenJson.refresh_token
          ? { refreshToken: tokenJson.refresh_token }
          : {}),
        ...(expiresIn !== undefined ? { expiresAt: nowMs() + expiresIn * 1000 } : {}),
        ...(typeof tokenJson.scope === "string" && tokenJson.scope
          ? { scope: tokenJson.scope }
          : {}),
      };

      const probe = await runProbe(flow.url, completedOAuth.accessToken);
      const checkedAt = now();
      const status: IntegrationStatus = probe.httpStatus === 401 ? "expired" : probe.status;
      const record: StoredMcpServer = {
        name: flow.name,
        url: flow.url,
        auth: "oauth",
        oauth: completedOAuth,
        createdAt: checkedAt,
        checkedAt,
        lastStatus: status,
        lastDetail: probe.detail,
      };
      saveStoredMcp(flow.scope, record);
      const bot = store.managedBots.getManagedBot(flow.botId);
      if (bot) enableMcpOnBot(bot, flow.name);

      flow.status = "approved";
      flow.settledKind = "connected";
      flow.message =
        status === "connected"
          ? `Connected ${flow.name} (${new URL(flow.url).origin}).`
          : `Authorized ${flow.name}, but the check reported: ${probe.detail}`;
      return toFlowResponse(flow);
    }

    if (input.operation === "flow") {
      const flow = input.flowId ? flowsById.get(input.flowId) : undefined;
      if (!flow) {
        return {
          kind: "instructions",
          status: "expired",
          message: "No active browser sign-in flow was found for this assistant.",
        } satisfies IntegrationFlow;
      }
      return toFlowResponse(flow);
    }

    if (input.operation === "cancel") {
      const flow = input.flowId ? flowsById.get(input.flowId) : undefined;
      if (!flow) {
        return {
          kind: "instructions",
          status: "expired",
          message: "No active browser sign-in flow was found for this assistant.",
        } satisfies IntegrationFlow;
      }
      flowsByState.delete(flow.state);
      flow.status = "cancelled";
      flow.settledKind = "instructions";
      flow.message = "Browser sign-in was cancelled.";
      return toFlowResponse(flow);
    }

    const bot = resolveBot(input.profile);
    switch (input.operation) {
      case "list": {
        const connections: IntegrationConnection[] = [
          ...KEY_CONNECTORS.map((spec) => toKeyConnection(bot, spec)),
          appleConnection(bot),
          ...listStoredMcp(bot).map((entry) => toMcpConnection(bot, entry)),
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
        const url = validateHttpEndpointUrl(mcp.url, "MCP server URL");
        const requestedScope = parseIntegrationScope(mcp.scope ?? input.scope);
        const targetScope = resolveWriteScope(bot, requestedScope);
        if (mcp.auth === "oauth") {
          const redirectUri = input.redirectUri?.trim();
          if (!redirectUri) {
            throw new InvalidInput("OAuth sign-in requires an application callback URL.");
          }
          const existing = readStoredMcp(bot, name, targetScope.kind);
          return startOAuthFlow({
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
        const record: StoredMcpServer = {
          name,
          url,
          auth: mcp.auth,
          ...(token ? { token } : {}),
          createdAt: checkedAt,
          checkedAt,
          lastStatus: probe.status,
          lastDetail: probe.detail,
        };
        saveStoredMcp(targetScope, record);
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
        if (keySpec) return toKeyConnection(bot, keySpec, checkedAt);
        if (id.startsWith(MCP_PREFIX)) {
          const name = id.slice(MCP_PREFIX.length);
          const entry = readStoredMcp(bot, name, parseIntegrationScope(input.scope));
          if (!entry) throw new NotFound("Custom MCP connection not found.");
          let current = entry.server;
          if (current.auth === "oauth" && needsOAuthRefresh(current)) {
            current = await refreshOAuthServer({ server: current, scope: entry.scope });
          }
          let probe = await runProbe(current.url, activeTokenFor(current));
          if (
            current.auth === "oauth" &&
            (probe.httpStatus === 401 || probe.status === "expired") &&
            current.oauth?.refreshToken
          ) {
            current = await refreshOAuthServer({ server: current, scope: entry.scope });
            if (current.lastStatus === "expired") {
              return toMcpConnection(bot, { server: current, scope: entry.scope });
            }
            probe = await runProbe(current.url, activeTokenFor(current));
          }
          const nextStatus: IntegrationStatus =
            current.auth === "oauth" && probe.httpStatus === 401 ? "expired" : probe.status;
          const nextDetail =
            nextStatus === "expired"
              ? "OAuth session expired. Reconnect to sign in again."
              : probe.detail;
          const updated: StoredMcpServer = {
            ...current,
            checkedAt,
            lastStatus: nextStatus,
            lastDetail: nextDetail,
          };
          saveStoredMcp(entry.scope, updated);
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
          const requestedScope = parseIntegrationScope(input.scope ?? input.fields?.scope);
          const targetScope = resolveWriteScope(bot, requestedScope);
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
          const entry = readStoredMcp(bot, name, parseIntegrationScope(input.scope));
          if (!entry) throw new NotFound("Custom MCP connection not found.");
          const existing = entry.server;
          if (existing.auth === "oauth") {
            const redirectUri = input.redirectUri?.trim() || existing.oauth?.redirectUri;
            if (!redirectUri) {
              throw new InvalidInput("OAuth reconnect requires an application callback URL.");
            }
            const url = input.fields?.url?.trim()
              ? validateHttpEndpointUrl(input.fields.url, "MCP server URL")
              : existing.url;
            return startOAuthFlow({
              bot,
              name,
              url,
              scope: entry.scope,
              redirectUri,
              existing,
              requestedScopes: input.fields?.oauthScopes,
            });
          }
          const url = input.fields?.url?.trim()
            ? validateHttpEndpointUrl(input.fields.url, "MCP server URL")
            : existing.url;
          const token = input.fields?.token?.trim() ? input.fields.token.trim() : existing.token;
          const probe = await runProbe(url, token);
          const checkedAt = now();
          const updated: StoredMcpServer = {
            ...existing,
            url,
            ...(token ? { token, auth: "bearer" as const } : {}),
            checkedAt,
            lastStatus: probe.status,
            lastDetail: probe.detail,
          };
          saveStoredMcp(entry.scope, updated);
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
            ? resolveWriteScope(bot, requestedScope)
            : (readBotKeySecret(bot, keySpec.keyName)?.scope ?? { kind: "bot", id: bot.id });
          store.secrets.deleteSecret(targetScope, `${KEY_PREFIX}${keySpec.keyName}`);
          return toKeyConnection(bot, keySpec, now());
        }
        if (id.startsWith(MCP_PREFIX)) {
          const name = id.slice(MCP_PREFIX.length);
          const requestedScope = parseIntegrationScope(input.scope);
          const entry = readStoredMcp(bot, name, requestedScope);
          const targetScope = entry?.scope ?? resolveWriteScope(bot, requestedScope);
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

  async function settleConnectionRequest(
    _input: ConnectionRequestSettle,
  ): Promise<ConnectionRequestResult> {
    return { status: "expired" };
  }

  function toHarnessSpec(server: StoredMcpServer): HarnessMcpServerSpec {
    const token = activeTokenFor(server);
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
    return listStoredMcp(bot).map(({ server }) => toHarnessSpec(server));
  }

  async function prepareMcpServersForBot(botId: string): Promise<HarnessMcpServerSpec[]> {
    const bot = store.managedBots.getManagedBot(botId);
    if (!bot) return [];
    const entries = listStoredMcp(bot);
    const resolved: HarnessMcpServerSpec[] = [];
    for (const entry of entries) {
      let current = entry.server;
      if (current.auth === "oauth" && needsOAuthRefresh(current)) {
        current = await refreshOAuthServer(entry);
      }
      if (
        current.auth === "oauth" &&
        current.lastStatus === "expired" &&
        !current.oauth?.accessToken
      ) {
        continue;
      }
      resolved.push(toHarnessSpec(current));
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
    settleConnectionRequest,
    mcpServersForBot,
    prepareMcpServersForBot,
    envForBot,
  };
}
