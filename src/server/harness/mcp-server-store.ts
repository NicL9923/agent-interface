import { randomBytes } from "node:crypto";
import type { IntegrationStatus } from "../../shared/integrations.js";
import { canonicalResourceUrl } from "../net/safe-http.js";
import type { SecretScope } from "../store-secrets.js";
import type { Store } from "../store.js";

export const MCP_PREFIX = "mcp:";

export interface StoredMcpOAuth {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  issuer?: string;
  resource: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scope?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}

export interface StoredMcpServer {
  name: string;
  url: string;
  auth: "none" | "bearer" | "oauth";
  token?: string;
  oauth?: StoredMcpOAuth;
  recordRevision?: string;
  createdAt: string;
  checkedAt?: string;
  lastStatus?: IntegrationStatus;
  lastDetail?: string;
}

export interface ScopedMcpServer {
  server: StoredMcpServer;
  scope: SecretScope;
}

export type McpCasResult =
  | { ok: true; server: StoredMcpServer }
  | { ok: false; reason: "missing" }
  | { ok: false; reason: "conflict"; latest: StoredMcpServer };

export type McpCreateResult =
  | { ok: true; server: StoredMcpServer }
  | { ok: false; reason: "conflict"; latest: StoredMcpServer };

export function parseStoredOAuth(raw: unknown, fallbackUrl: string): StoredMcpOAuth | undefined {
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
  const resource =
    typeof obj.resource === "string" && obj.resource.trim()
      ? obj.resource.trim()
      : canonicalResourceUrl(fallbackUrl);
  return {
    authorizationEndpoint: obj.authorizationEndpoint,
    tokenEndpoint: obj.tokenEndpoint,
    ...(typeof obj.registrationEndpoint === "string" && obj.registrationEndpoint
      ? { registrationEndpoint: obj.registrationEndpoint }
      : {}),
    ...(typeof obj.issuer === "string" && obj.issuer ? { issuer: obj.issuer } : {}),
    resource,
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

export function parseStoredMcp(raw: string): StoredMcpServer | undefined {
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

export interface McpServerStore {
  get(scope: SecretScope, name: string): StoredMcpServer | undefined;
  /**
   * Re-reads live storage and backfills an unrepeatable revision on legacy records that lack one.
   * Returns `undefined` when the record does not exist, so a deleted record is never resurrected.
   */
  getVersioned(scope: SecretScope, name: string): StoredMcpServer | undefined;
  listVisible(scopes: readonly SecretScope[]): ScopedMcpServer[];
  findVisible(scopes: readonly SecretScope[], name: string): ScopedMcpServer | undefined;
  put(
    scope: SecretScope,
    server: StoredMcpServer,
    options?: { preserveRevision?: boolean },
  ): StoredMcpServer;
  createIfAbsent(scope: SecretScope, server: StoredMcpServer): McpCreateResult;
  updateIfRevision(
    scope: SecretScope,
    name: string,
    expectedRevision: string,
    updater: (latest: StoredMcpServer) => StoredMcpServer,
    options?: { preserveRevision?: boolean },
  ): McpCasResult;
  remove(scope: SecretScope, name: string): void;
}

/**
 * Versioned persistence for custom MCP servers stored in encrypted `store.secrets`.
 * Owns `mcp:` secret key encoding, JSON validation, legacy `recordRevision` backfill,
 * scope-ordered lookup, and optimistic compare-and-swap updates.
 */
export function createMcpServerStore(store: Pick<Store, "secrets">): McpServerStore {
  const secretKey = (name: string) => `${MCP_PREFIX}${name}`;

  function get(scope: SecretScope, name: string): StoredMcpServer | undefined {
    const key = secretKey(name);
    const row = store.secrets.listScopeSecrets(scope, key).find((entry) => entry.name === key);
    return row ? parseStoredMcp(row.value) : undefined;
  }

  function put(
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
    store.secrets.setSecret(scope, secretKey(server.name), JSON.stringify(saved), "integrations");
    return saved;
  }

  function getVersioned(scope: SecretScope, name: string): StoredMcpServer | undefined {
    const latest = get(scope, name);
    if (!latest) return undefined;
    if (latest.recordRevision) return latest;
    return put(scope, latest);
  }

  function listVisible(scopes: readonly SecretScope[]): ScopedMcpServer[] {
    const servers: ScopedMcpServer[] = [];
    const seen = new Set<string>();
    for (const scope of scopes) {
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

  function findVisible(scopes: readonly SecretScope[], name: string): ScopedMcpServer | undefined {
    for (const scope of scopes) {
      const parsed = get(scope, name);
      if (parsed) return { server: parsed, scope };
    }
    return undefined;
  }

  function createIfAbsent(scope: SecretScope, server: StoredMcpServer): McpCreateResult {
    const existing = get(scope, server.name);
    if (existing) return { ok: false, reason: "conflict", latest: existing };
    return { ok: true, server: put(scope, server) };
  }

  function updateIfRevision(
    scope: SecretScope,
    name: string,
    expectedRevision: string,
    updater: (latest: StoredMcpServer) => StoredMcpServer,
    options?: { preserveRevision?: boolean },
  ): McpCasResult {
    const current = get(scope, name);
    if (!current) return { ok: false, reason: "missing" };
    if (current.recordRevision !== expectedRevision) {
      return { ok: false, reason: "conflict", latest: current };
    }
    return { ok: true, server: put(scope, updater(current), options) };
  }

  function remove(scope: SecretScope, name: string): void {
    store.secrets.deleteSecret(scope, secretKey(name));
  }

  return {
    get,
    getVersioned,
    listVisible,
    findVisible,
    put,
    createIfAbsent,
    updateIfRevision,
    remove,
  };
}
