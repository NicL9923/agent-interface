import type { StaticOAuthClient } from "./mcp-static-client.js";
import { isGooglePersonalMcpUrl, validateMcpServerUrl } from "./mcp-server-url.js";
import { createHash, randomBytes } from "node:crypto";
import { Conflict, InvalidInput, NotFound } from "../../shared/errors.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type {
  IntegrationFlow,
  IntegrationSignInReturn,
  IntegrationStatus,
} from "../../shared/integrations.js";
import { httpError } from "../http-error.js";
import {
  canonicalResourceUrl,
  isSafeCredentialUrl,
  validateHttpEndpointUrl,
  type OutboundFetch,
} from "../net/safe-http.js";
import type { SecretScope } from "../store-secrets.js";
import {
  MCP_PREFIX,
  type McpServerStore,
  type ScopedMcpServer,
  type StoredMcpOAuth,
  type StoredMcpServer,
} from "./mcp-server-store.js";

export {
  type ScopedMcpServer,
  type StoredMcpOAuth,
  type StoredMcpServer,
} from "./mcp-server-store.js";
export const OAUTH_FLOW_TTL_MS = 10 * 60 * 1000;
export const OAUTH_REFRESH_SKEW_MS = 60 * 1000;
export const OAUTH_HTTP_TIMEOUT_MS = 10_000;
const NATIVE_RETURN = "agentinterface://integrations/callback";

export interface PendingOAuthFlow {
  flowId: string;
  state: string;
  botId: string;
  botLifetime?: string;
  name: string;
  url: string;
  scope: SecretScope;
  expectedRecordRevision: string;
  oauth: StoredMcpOAuth;
  /** The provider said every answer names its issuer (RFC 9207), so one that does not is refused. */
  answersNameIssuer: boolean;
  codeVerifier: string;
  signInReturn: IntegrationSignInReturn;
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

export function parseWwwAuthenticate(header: string | null): {
  resourceMetadata?: string;
  scope?: string;
} {
  if (!header) return {};
  const result: { resourceMetadata?: string; scope?: string } = {};
  const regex = /([a-zA-Z0-9_-]+)=(?:"([^"\\]*(?:\\.[^"\\]*)*)"|([^\s,]+))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(header)) !== null) {
    const key = match[1]?.toLowerCase();
    if (!key) continue;
    const val = (match[2] ?? match[3] ?? "").replace(/\\(.)/g, "$1");
    if (key === "resource_metadata" && val) result.resourceMetadata = val;
    if (key === "scope" && val) result.scope = val;
  }
  return result;
}

export async function fetchJsonOptional(
  outboundFetch: OutboundFetch,
  url: string,
  allowPrivate: boolean,
): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await outboundFetch(
      url,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        timeoutMs: OAUTH_HTTP_TIMEOUT_MS,
      },
      {
        label: "OAuth metadata URL",
        requireHttpsUnlessLoopback: true,
        allowPrivate,
      },
    );
    if (!response.ok) return undefined;
    const json = (await response.json()) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) return undefined;
    return json as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export function isTokenRevokedError(httpStatus: number, oauthError?: string): boolean {
  if (httpStatus === 401) return true;
  if (!oauthError) return false;
  return ["invalid_grant", "invalid_token", "unauthorized_client"].includes(
    oauthError.toLowerCase(),
  );
}

export function isOAuthTokenExpired(
  server: StoredMcpServer,
  currentMs: number,
  skewMs = 0,
): boolean {
  if (server.auth !== "oauth") return false;
  if (!server.oauth?.accessToken) return true;
  if (typeof server.oauth.expiresAt !== "number") return false;
  return server.oauth.expiresAt <= currentMs + skewMs;
}

export function needsOAuthRefresh(server: StoredMcpServer, currentMs: number): boolean {
  if (server.auth !== "oauth" || !server.oauth?.refreshToken) return false;
  return isOAuthTokenExpired(server, currentMs, OAUTH_REFRESH_SKEW_MS);
}

export async function discoverMcpOAuth(
  outboundFetch: OutboundFetch,
  mcpUrl: string,
  redirectUri: string,
  existingOAuth?: StoredMcpOAuth,
  requestedScopes?: string,
  staticClient?: StaticOAuthClient,
): Promise<{ oauth: StoredMcpOAuth; answersNameIssuer: boolean }> {
  const safeMcpUrl = validateMcpServerUrl(mcpUrl, { requireHttpsUnlessLoopback: true });
  const parsedMcp = new URL(safeMcpUrl);
  const canonicalMcp = canonicalResourceUrl(safeMcpUrl);
  const allowPrivateFor = (candidateUrl: string): boolean => {
    try {
      return new URL(candidateUrl).origin === parsedMcp.origin;
    } catch {
      return false;
    }
  };
  let wwwAuthHeader: string | null = null;
  try {
    const probeResp = await outboundFetch(
      safeMcpUrl,
      {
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
        timeoutMs: OAUTH_HTTP_TIMEOUT_MS,
      },
      { label: "MCP server URL", requireHttpsUnlessLoopback: true, allowPrivate: true },
    );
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
    resourceCandidates.push(`${parsedMcp.origin}/.well-known/oauth-protected-resource${cleanPath}`);
  }
  resourceCandidates.push(`${parsedMcp.origin}/.well-known/oauth-protected-resource`);

  let resourceMeta: Record<string, unknown> | undefined;
  for (const candidate of resourceCandidates) {
    resourceMeta = await fetchJsonOptional(outboundFetch, candidate, allowPrivateFor(candidate));
    if (resourceMeta) break;
  }

  const authServers = Array.isArray(resourceMeta?.authorization_servers)
    ? resourceMeta.authorization_servers.filter((v): v is string => typeof v === "string" && !!v)
    : [];
  const authServerBase = authServers[0]
    ? validateHttpEndpointUrl(authServers[0], "OAuth authorization server URL", {
        requireHttpsUnlessLoopback: true,
        allowPrivate: allowPrivateFor(authServers[0]),
      })
    : parsedMcp.origin;
  const parsedAuth = new URL(authServerBase);
  const authPath = parsedAuth.pathname.replace(/\/+$/, "");
  const expectedIssuerBase = `${parsedAuth.origin}${authPath}`;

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
    authMeta = await fetchJsonOptional(outboundFetch, candidate, allowPrivateFor(candidate));
    if (authMeta) break;
  }

  if (!authMeta) {
    throw new Conflict(
      "Could not discover OAuth authorization server metadata for this MCP server.",
    );
  }
  const codeChallengeMethods = Array.isArray(authMeta.code_challenge_methods_supported)
    ? authMeta.code_challenge_methods_supported
    : [];
  if (!codeChallengeMethods.includes("S256")) {
    throw new Conflict("This MCP OAuth server must advertise PKCE S256 support.");
  }
  const advertisedIssuer = typeof authMeta.issuer === "string" ? authMeta.issuer.trim() : "";
  if (!advertisedIssuer || advertisedIssuer.replace(/\/+$/, "") !== expectedIssuerBase) {
    throw new Conflict("OAuth authorization server metadata issuer is missing or did not match.");
  }
  if (
    typeof authMeta.authorization_endpoint !== "string" ||
    !authMeta.authorization_endpoint.trim() ||
    typeof authMeta.token_endpoint !== "string" ||
    !authMeta.token_endpoint.trim()
  ) {
    throw new Conflict(
      "OAuth authorization server metadata is missing authorization_endpoint or token_endpoint.",
    );
  }

  const authorizationEndpoint = validateHttpEndpointUrl(
    authMeta.authorization_endpoint,
    "OAuth authorization endpoint",
    {
      requireHttpsUnlessLoopback: true,
      allowPrivate: allowPrivateFor(authMeta.authorization_endpoint),
    },
  );
  const tokenEndpoint = validateHttpEndpointUrl(authMeta.token_endpoint, "OAuth token endpoint", {
    requireHttpsUnlessLoopback: true,
    allowPrivate: allowPrivateFor(authMeta.token_endpoint),
  });
  const registrationEndpoint =
    typeof authMeta.registration_endpoint === "string" && authMeta.registration_endpoint.trim()
      ? validateHttpEndpointUrl(authMeta.registration_endpoint, "OAuth registration endpoint", {
          requireHttpsUnlessLoopback: true,
          allowPrivate: allowPrivateFor(authMeta.registration_endpoint),
        })
      : undefined;

  const resourceScopes = Array.isArray(resourceMeta?.scopes_supported)
    ? resourceMeta.scopes_supported
        .filter((v): v is string => typeof v === "string" && !!v.trim())
        .join(" ")
    : undefined;
  const authScopes = Array.isArray(authMeta.scopes_supported)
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
  // A provider that names offline_access gives no refresh token without it.
  const offline =
    resolvedScope &&
    authScopes?.split(" ").includes("offline_access") &&
    !resolvedScope.split(" ").includes("offline_access");
  const scope = offline ? `${resolvedScope} offline_access` : resolvedScope;

  let resource = canonicalMcp;
  if (typeof resourceMeta?.resource === "string" && resourceMeta.resource.trim()) {
    const advertisedResource = canonicalResourceUrl(
      validateHttpEndpointUrl(resourceMeta.resource.trim(), "OAuth resource", {
        requireHttpsUnlessLoopback: true,
        allowPrivate: true,
      }),
    );
    if (new URL(advertisedResource).origin !== parsedMcp.origin) {
      throw new Conflict("Protected resource metadata did not match the MCP server origin.");
    }
    resource = advertisedResource;
  }

  const issuer = advertisedIssuer.replace(/\/+$/, "");

  // 3. RFC 7591 Dynamic Client Registration
  // Reuse a previously registered client ONLY when redirectUri, issuer, tokenEndpoint, and resource all match.
  const canReuseClient =
    Boolean(existingOAuth?.clientId) &&
    existingOAuth?.redirectUri === redirectUri &&
    (existingOAuth?.issuer ?? "").replace(/\/+$/, "") === issuer &&
    existingOAuth?.tokenEndpoint === tokenEndpoint &&
    existingOAuth?.resource === resource;
  let clientId = staticClient?.clientId ?? (canReuseClient ? existingOAuth?.clientId : undefined);
  let clientSecret = staticClient
    ? staticClient.clientSecret
    : canReuseClient
      ? existingOAuth?.clientSecret
      : undefined;

  if (!clientId) {
    if (!registrationEndpoint) {
      throw new Conflict(
        "This MCP server needs a client ID and secret created in advance. A household administrator can add them with the custom connection.",
      );
    }
    let regResponse: Response;
    try {
      regResponse = await outboundFetch(
        registrationEndpoint,
        {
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
          timeoutMs: OAUTH_HTTP_TIMEOUT_MS,
        },
        {
          label: "OAuth registration endpoint",
          requireHttpsUnlessLoopback: true,
          allowPrivate: allowPrivateFor(registrationEndpoint),
        },
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Could not reach OAuth registration.";
      throw new Conflict(`MCP OAuth client registration failed: ${msg}`);
    }
    if (!regResponse.ok) {
      throw new Conflict(`MCP OAuth client registration was refused (HTTP ${regResponse.status}).`);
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
    oauth: {
      authorizationEndpoint,
      tokenEndpoint,
      ...(registrationEndpoint ? { registrationEndpoint } : {}),
      issuer,
      resource,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      redirectUri,
      ...(scope ? { scope } : {}),
    },
    answersNameIssuer: authMeta.authorization_response_iss_parameter_supported === true,
  };
}

export interface McpOAuthStorageHooks {
  outboundFetch: OutboundFetch;
  runProbe: (url: string, token: string | undefined) => Promise<McpProbeResult>;
  mcpStore: McpServerStore;
  botLifetime?: (botId: string) => string | undefined;
  onAuthorized: (botId: string, mcpName: string, expectedLifetime?: string) => boolean;
  now: () => string;
  nowMs: () => number;
}

const REFRESH_FAILURE_COOLDOWN_MS = 60_000;

export function createMcpOAuthManager(hooks: McpOAuthStorageHooks) {
  const { outboundFetch, runProbe, mcpStore, botLifetime, onAuthorized, now, nowMs } = hooks;

  const flowsById = new Map<string, PendingOAuthFlow>();
  const flowsByState = new Map<string, PendingOAuthFlow>();
  const refreshInFlight = new Map<string, Promise<StoredMcpServer | undefined>>();
  const refreshCooldownUntil = new Map<string, number>();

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

  function cancelPendingFlowsFor(scope: SecretScope, name: string) {
    for (const flow of flowsById.values()) {
      if (
        flow.status === "pending" &&
        flow.name === name &&
        flow.scope.kind === scope.kind &&
        flow.scope.id === scope.id
      ) {
        flowsByState.delete(flow.state);
        flow.status = "cancelled";
        flow.settledKind = "instructions";
        flow.message = "The connection was disconnected or replaced.";
      }
    }
  }

  async function startOAuthFlow({
    bot,
    name,
    url,
    scope,
    redirectUri,
    existing,
    requestedScopes,
    staticClient,
    signInReturn = { to: "person" },
  }: {
    bot: ManagedBotRecord;
    name: string;
    url: string;
    scope: SecretScope;
    redirectUri: string;
    existing?: StoredMcpServer;
    requestedScopes?: string;
    staticClient?: StaticOAuthClient;
    signInReturn?: IntegrationSignInReturn;
  }): Promise<IntegrationFlow> {
    pruneExpiredFlows();
    const validRedirect = validateHttpEndpointUrl(redirectUri, "OAuth redirect URI", {
      requireHttpsUnlessLoopback: true,
    });
    const initialBotLifetime = botLifetime?.(bot.id);
    const baselineExisting = existing ? mcpStore.getVersioned(scope, existing.name) : undefined;
    const initialRevision = baselineExisting?.recordRevision;
    const { oauth, answersNameIssuer } = await discoverMcpOAuth(
      outboundFetch,
      url,
      validRedirect,
      baselineExisting?.oauth,
      requestedScopes,
      staticClient,
    );
    if (botLifetime && botLifetime(bot.id) !== initialBotLifetime) {
      throw new NotFound("Assistant not found.", "assistant_not_found");
    }
    // Re-verify the record state after async discovery so a concurrent bearer/OAuth save cannot be overwritten.
    // Only create a preliminary record when no record exists yet. Never mutate or carry old tokens
    // onto a replacement endpoint before the new OAuth flow succeeds!
    let expectedRecordRevision: string;
    if (baselineExisting) {
      if (mcpStore.get(scope, name)?.recordRevision !== initialRevision) {
        throw new Conflict(
          "This MCP connection changed while OAuth discovery was in progress. Try again.",
        );
      }
      expectedRecordRevision = initialRevision!;
    } else {
      const checkedAt = now();
      const created = mcpStore.createIfAbsent(scope, {
        name,
        url,
        auth: "oauth",
        oauth,
        createdAt: checkedAt,
        checkedAt,
        lastStatus: "not_connected",
        lastDetail: "Waiting for browser OAuth sign-in.",
      });
      if (!created.ok) {
        throw new Conflict(
          "This MCP connection changed while OAuth discovery was in progress. Try again.",
        );
      }
      expectedRecordRevision = created.server.recordRevision!;
    }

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
    authUrl.searchParams.set("resource", oauth.resource);
    if (oauth.scope) authUrl.searchParams.set("scope", oauth.scope);
    // Google has no offline_access scope: without these it gives an hour and no refresh token.
    if (authUrl.hostname === "accounts.google.com") {
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent");
    }

    const expiresAtMs = nowMs() + OAUTH_FLOW_TTL_MS;
    const pendingFlow: PendingOAuthFlow = {
      flowId,
      state,
      botId: bot.id,
      ...(initialBotLifetime !== undefined ? { botLifetime: initialBotLifetime } : {}),
      name,
      url,
      scope,
      expectedRecordRevision,
      oauth,
      answersNameIssuer,
      codeVerifier,
      signInReturn,
      authUrl: authUrl.toString(),
      expiresAtMs,
      status: "pending",
      message: `Finish signing in to ${name} in your browser.`,
    };
    flowsById.set(flowId, pendingFlow);
    flowsByState.set(state, pendingFlow);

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

  /**
   * The provider's answer arriving in a browser that nobody has signed in to. The state alone shows
   * only that someone finished the provider's page, not that they are who asked, so it completes
   * just in the browser that started. The app gets the answer back, and anyone else is told how to
   * finish while signed in. The sign-in stays pending until one of those happens.
   */
  async function handleReturn(input: {
    callbackUrl?: string;
    browserKey?: string;
  }): Promise<IntegrationFlow> {
    const query = input.callbackUrl ? new URL(input.callbackUrl).searchParams : undefined;
    const flow = flowsByState.get(query?.get("state") ?? "");
    if (!flow || !query)
      return {
        kind: "instructions",
        status: "expired",
        message: "This browser sign-in link expired or was already used. Start Connect again.",
      };
    const { signInReturn } = flow;
    if (
      signInReturn.to === "browser" &&
      input.browserKey &&
      createHash("sha256").update(input.browserKey).digest("base64url") === signInReturn.keyHash
    )
      return handleCallback({
        botId: flow.botId,
        ...(input.callbackUrl !== undefined ? { callbackUrl: input.callbackUrl } : {}),
      });
    return {
      kind: "instructions",
      status: "pending",
      message: "Finish this sign-in in WildBots.",
      ...(signInReturn.to === "app" ? { url: `${NATIVE_RETURN}?${query}` } : {}),
    };
  }

  async function handleCallback(input: {
    botId: string;
    flowId?: string;
    callbackUrl?: string;
  }): Promise<IntegrationFlow> {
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
    if (flow.botId !== input.botId) {
      return {
        kind: "instructions",
        status: "expired",
        message: "No active browser sign-in flow was found for this assistant.",
      } satisfies IntegrationFlow;
    }
    // Single-use state: consume immediately before exchanging the authorization code.
    flowsByState.delete(flow.state);
    if (nowMs() > flow.expiresAtMs || flow.status !== "pending") {
      flow.status = "expired";
      flow.message = "This browser sign-in expired. Start Connect again.";
      return toFlowResponse(flow);
    }

    // RFC 9207: the code may only go to the provider that issued it.
    const answeredBy = callbackUrl.searchParams.getAll("iss");
    if (
      answeredBy.length
        ? answeredBy.some((issuer) => issuer.replace(/\/+$/, "") !== flow.oauth.issuer)
        : flow.answersNameIssuer
    ) {
      flow.status = "error";
      flow.settledKind = "instructions";
      flow.message = "The answer came from a different sign-in provider, so nothing was connected.";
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

    const allowPrivateToken = (() => {
      try {
        return new URL(flow.oauth.tokenEndpoint).origin === new URL(flow.url).origin;
      } catch {
        return false;
      }
    })();
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: flow.oauth.redirectUri,
      client_id: flow.oauth.clientId,
      code_verifier: flow.codeVerifier,
      resource: flow.oauth.resource,
    });
    if (flow.oauth.clientSecret) form.set("client_secret", flow.oauth.clientSecret);

    let tokenResp: Response;
    try {
      tokenResp = await outboundFetch(
        flow.oauth.tokenEndpoint,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: form.toString(),
          timeoutMs: OAUTH_HTTP_TIMEOUT_MS,
        },
        {
          label: "OAuth token endpoint",
          requireHttpsUnlessLoopback: true,
          allowPrivate: allowPrivateToken,
        },
      );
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

    // Check that the flow was not cancelled and the connection was not disconnected or replaced mid-flight.
    if (
      flow.status !== "pending" ||
      mcpStore.get(flow.scope, flow.name)?.recordRevision !== flow.expectedRecordRevision
    ) {
      flow.status = "cancelled";
      flow.settledKind = "instructions";
      flow.message = "This connection changed or was disconnected while sign-in was in flight.";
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
      ...(typeof tokenJson.scope === "string" && tokenJson.scope ? { scope: tokenJson.scope } : {}),
    };

    const probe = await runProbe(flow.url, completedOAuth.accessToken);
    if (botLifetime && botLifetime(flow.botId) !== flow.botLifetime) {
      flow.status = "cancelled";
      flow.settledKind = "instructions";
      flow.message = "This assistant was removed or replaced while sign-in was in flight.";
      return toFlowResponse(flow);
    }
    const checkedAt = now();
    const status: IntegrationStatus = probe.httpStatus === 401 ? "expired" : probe.status;
    const cas =
      flow.status === "pending"
        ? mcpStore.updateIfRevision(flow.scope, flow.name, flow.expectedRecordRevision, () => ({
            name: flow.name,
            url: flow.url,
            auth: "oauth",
            oauth: completedOAuth,
            createdAt: checkedAt,
            checkedAt,
            lastStatus: status,
            lastDetail: probe.detail,
          }))
        : undefined;
    if (!cas?.ok) {
      flow.status = "cancelled";
      flow.settledKind = "instructions";
      flow.message = "This connection changed or was disconnected while sign-in was in flight.";
      return toFlowResponse(flow);
    }
    if (!onAuthorized(flow.botId, flow.name, flow.botLifetime)) {
      flow.status = "cancelled";
      flow.settledKind = "instructions";
      flow.message = "This assistant was removed or replaced while sign-in was in flight.";
      return toFlowResponse(flow);
    }

    flow.status = "approved";
    flow.settledKind = "connected";
    flow.message =
      status === "connected"
        ? `Connected ${flow.name} (${new URL(flow.url).origin}).`
        : `Authorized ${flow.name}, but the check reported: ${probe.detail}`;
    return toFlowResponse(flow);
  }

  function getFlow(flowId: string | undefined, botId: string): IntegrationFlow {
    const flow = flowId ? flowsById.get(flowId) : undefined;
    if (!flow || flow.botId !== botId) {
      return {
        kind: "instructions",
        status: "expired",
        message: "No active browser sign-in flow was found for this assistant.",
      } satisfies IntegrationFlow;
    }
    return toFlowResponse(flow);
  }

  function cancelFlow(
    flowId: string | undefined,
    botId: string,
    canManageHousehold: boolean,
  ): IntegrationFlow {
    const flow = flowId ? flowsById.get(flowId) : undefined;
    if (!flow || flow.botId !== botId) {
      return {
        kind: "instructions",
        status: "expired",
        message: "No active browser sign-in flow was found for this assistant.",
      } satisfies IntegrationFlow;
    }
    if (flow.scope.kind === "household" && !canManageHousehold) {
      throw httpError(
        403,
        "Only a household integration administrator can change shared connections.",
      );
    }
    flowsByState.delete(flow.state);
    flow.status = "cancelled";
    flow.settledKind = "instructions";
    flow.message = "Browser sign-in was cancelled.";
    return toFlowResponse(flow);
  }

  async function refreshOAuthServer(
    entry: ScopedMcpServer,
    options?: { bypassCooldown?: boolean },
  ): Promise<StoredMcpServer | undefined> {
    const { scope } = entry;
    const server = mcpStore.getVersioned(scope, entry.server.name);
    if (!server) return undefined;
    const oauth = server.oauth;
    if (server.auth !== "oauth" || !oauth?.refreshToken) return server;
    if (!isSafeCredentialUrl(server.url) || isGooglePersonalMcpUrl(server.url)) return undefined;
    const startRevision = server.recordRevision!;
    const inflightKey = `${scope.kind}:${scope.id}:${server.name}:${startRevision}`;
    if (!options?.bypassCooldown) {
      const until = refreshCooldownUntil.get(inflightKey);
      if (until !== undefined) {
        if (nowMs() < until) return server;
        refreshCooldownUntil.delete(inflightKey);
      }
    }
    const existingRefresh = refreshInFlight.get(inflightKey);
    if (existingRefresh) return existingRefresh;

    const recordTransientFailure = () => {
      const currentMs = nowMs();
      for (const [key, expires] of refreshCooldownUntil.entries()) {
        if (expires <= currentMs) refreshCooldownUntil.delete(key);
      }
      refreshCooldownUntil.set(inflightKey, currentMs + REFRESH_FAILURE_COOLDOWN_MS);
    };

    const run = (async (): Promise<StoredMcpServer | undefined> => {
      const allowPrivate = (() => {
        try {
          return new URL(oauth.tokenEndpoint).origin === new URL(server.url).origin;
        } catch {
          return false;
        }
      })();
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: oauth.refreshToken!,
        client_id: oauth.clientId,
        resource: oauth.resource,
      });
      if (oauth.clientSecret) form.set("client_secret", oauth.clientSecret);
      let response: Response;
      try {
        response = await outboundFetch(
          oauth.tokenEndpoint,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Accept: "application/json",
            },
            body: form.toString(),
            timeoutMs: OAUTH_HTTP_TIMEOUT_MS,
          },
          {
            label: "OAuth token endpoint",
            requireHttpsUnlessLoopback: true,
            allowPrivate,
          },
        );
      } catch {
        recordTransientFailure();
        return mcpStore.get(scope, server.name);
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
          refreshCooldownUntil.delete(inflightKey);
          const expiredOAuth: StoredMcpOAuth = { ...oauth };
          delete expiredOAuth.accessToken;
          delete expiredOAuth.expiresAt;
          if (oauthError?.toLowerCase() === "invalid_grant") delete expiredOAuth.refreshToken;
          const cas = mcpStore.updateIfRevision(scope, server.name, startRevision, (latest) => ({
            ...latest,
            oauth: expiredOAuth,
            checkedAt,
            lastStatus: "expired",
            lastDetail: "OAuth session expired or was revoked. Reconnect to sign in again.",
          }));
          return cas.ok ? cas.server : cas.reason === "conflict" ? cas.latest : undefined;
        }
        if (response.status >= 500) recordTransientFailure();
        return mcpStore.get(scope, server.name);
      }
      refreshCooldownUntil.delete(inflightKey);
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
        ...(typeof payload.scope === "string" && payload.scope ? { scope: payload.scope } : {}),
      };
      if (expiresIn !== undefined) updatedOAuth.expiresAt = nowMs() + expiresIn * 1000;
      else delete updatedOAuth.expiresAt;
      const cas = mcpStore.updateIfRevision(scope, server.name, startRevision, (latest) => ({
        ...latest,
        oauth: updatedOAuth,
        checkedAt,
        lastStatus: "connected",
        lastDetail: `Connected to ${new URL(latest.url).origin} via OAuth.`,
      }));
      return cas.ok ? cas.server : cas.reason === "conflict" ? cas.latest : undefined;
    })();

    refreshInFlight.set(inflightKey, run);
    try {
      return await run;
    } finally {
      refreshInFlight.delete(inflightKey);
    }
  }

  return {
    pruneExpiredFlows,
    cancelPendingFlowsFor,
    startOAuthFlow,
    handleReturn,
    handleCallback,
    getFlow,
    cancelFlow,
    refreshOAuthServer,
  };
}
