import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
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
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const BLOCKED_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
  "0.0.0.0",
  "::",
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
  resource: string;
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
  recordRevision?: string;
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
  expectedRecordRevision?: string;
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
  prepareMcpServersForBot(
    botId: string,
    enabledNames?: readonly string[],
  ): Promise<HarnessMcpServerSpec[]>;
  envForBot(botId: string): Record<string, string>;
}

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

function isAlwaysBlockedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c, d] = octets;
  // Block 0.0.0.0/8, 169.254.0.0/16 (cloud metadata & link-local), 100.100.100.200 (Alibaba metadata),
  // and multicast/reserved (224.0.0.0/4, 240.0.0.0/4).
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrLoopbackIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseIpv4Octets(address: string): [number, number, number, number] | undefined {
  if (isIP(address) !== 4) return undefined;
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return undefined;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function parseIpv6Words(address: string): number[] | undefined {
  const zoneIndex = address.indexOf("%");
  const clean = (zoneIndex >= 0 ? address.slice(0, zoneIndex) : address).toLowerCase();
  if (isIP(clean) !== 6) return undefined;
  const halves = clean.split("::");
  if (halves.length > 2) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (!side) return [];
    const groups = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i]!;
      if (group.includes(".")) {
        if (i !== groups.length - 1) return undefined;
        const octets = parseIpv4Octets(group);
        if (!octets) return undefined;
        words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        const val = Number.parseInt(group, 16);
        if (!Number.isInteger(val) || val < 0 || val > 0xffff) return undefined;
        words.push(val);
      }
    }
    return words;
  };
  const left = parseSide(halves[0]!);
  if (!left) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const right = parseSide(halves[1]!);
  if (!right) return undefined;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return undefined;
  return [...left, ...Array.from({ length: fill }, () => 0), ...right];
}

function mappedIpv4FromIpv6(
  words: readonly number[],
): [number, number, number, number] | undefined {
  // IPv4-mapped (::ffff:0:0/96) — handles both dotted (::ffff:169.254.169.254) and hex (::ffff:a9fe:a9fe).
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff
  ) {
    return [words[6]! >> 8, words[6]! & 0xff, words[7]! >> 8, words[7]! & 0xff];
  }
  return undefined;
}

function isAlwaysBlockedIp(address: string): boolean {
  const normalized = normalizeHost(address);
  if (BLOCKED_HOSTS.has(normalized)) return true;
  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) return isAlwaysBlockedIpv4(ipv4);
  const words = parseIpv6Words(normalized);
  if (!words) return false;
  const mapped = mappedIpv4FromIpv6(words);
  if (mapped) return isAlwaysBlockedIpv4(mapped);
  // Block unspecified ::, link-local fe80::/10, multicast ff00::/8, AWS IPv6 metadata fd00:ec2::254.
  if (words.every((w) => w === 0)) return true;
  if ((words[0]! & 0xffc0) === 0xfe80) return true;
  if ((words[0]! & 0xff00) === 0xff00) return true;
  if (
    words[0] === 0xfd00 &&
    words[1] === 0x0ec2 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0 &&
    words[6] === 0 &&
    words[7] === 0x0254
  ) {
    return true;
  }
  return false;
}

function isPrivateOrLoopbackIp(address: string): boolean {
  const normalized = normalizeHost(address);
  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) return isPrivateOrLoopbackIpv4(ipv4);
  const words = parseIpv6Words(normalized);
  if (!words) return false;
  const mapped = mappedIpv4FromIpv6(words);
  if (mapped) return isPrivateOrLoopbackIpv4(mapped);
  // Loopback ::1 and Unique Local Addresses fc00::/7.
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0 &&
    words[6] === 0 &&
    words[7] === 1
  ) {
    return true;
  }
  if ((words[0]! & 0xfe00) === 0xfc00) return true;
  return false;
}

function assertAllowedAddress(address: string, allowPrivate: boolean, label: string): void {
  if (isAlwaysBlockedIp(address)) {
    throw new InvalidInput(`Resolved address for ${label} is blocked.`);
  }
  if (!allowPrivate && isPrivateOrLoopbackIp(address)) {
    throw new InvalidInput(`Private or loopback address is not allowed for ${label}.`);
  }
}

function canonicalResourceUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  return url.href;
}

function validateHttpEndpointUrl(
  raw: string,
  label = "MCP server URL",
  options: { requireHttpsUnlessLoopback?: boolean; allowPrivate?: boolean } = {},
): string {
  const allowPrivate = options.allowPrivate ?? true;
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
  const host = normalizeHost(url.hostname);
  if (BLOCKED_HOSTS.has(host) || (isIP(host) !== 0 && isAlwaysBlockedIp(host)))
    throw new InvalidInput(`That host cannot be used as a ${label}.`);
  if (!allowPrivate && (host === "localhost" || (isIP(host) !== 0 && isPrivateOrLoopbackIp(host))))
    throw new InvalidInput(`Private or loopback host cannot be used as a ${label}.`);
  if (options.requireHttpsUnlessLoopback && url.protocol === "http:" && !isLoopbackHost(host)) {
    throw new InvalidInput(
      `${label} must use https:// (plaintext http:// is allowed on loopback only).`,
    );
  }
  return url.href;
}

function isSafeCredentialUrl(raw: string): boolean {
  try {
    validateHttpEndpointUrl(raw, "MCP server URL", {
      requireHttpsUnlessLoopback: true,
      allowPrivate: true,
    });
    return true;
  } catch {
    return false;
  }
}

interface OutboundPolicy {
  label: string;
  requireHttpsUnlessLoopback: boolean;
  allowPrivate: boolean;
}

type OutboundFetch = (
  rawUrl: string,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  },
  policy: OutboundPolicy,
) => Promise<Response>;

function createSafeOutboundFetch(injectedFetch?: typeof fetch): OutboundFetch {
  return async (rawUrl, init, policy) => {
    const validated = validateHttpEndpointUrl(rawUrl, policy.label, {
      requireHttpsUnlessLoopback: policy.requireHttpsUnlessLoopback,
      allowPrivate: policy.allowPrivate,
    });
    const timeoutMs = init.timeoutMs ?? OAUTH_HTTP_TIMEOUT_MS;
    if (injectedFetch) {
      const response = await injectedFetch(validated, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Conflict(`Redirects are not allowed for ${policy.label}.`);
      }
      return response;
    }

    // Real network path: validate DNS answers at socket connection time via custom lookup so DNS
    // rebinding cannot redirect the connection after validation, while preserving TLS SNI/cert verification.
    const parsed = new URL(validated);
    const transport = parsed.protocol === "https:" ? https : http;
    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const safeLookup: http.RequestOptions["lookup"] = (hostname, opts, callback) => {
        const cb = callback as unknown as (
          err: NodeJS.ErrnoException | null,
          address: string | { address: string; family: number }[],
          family?: number,
        ) => void;
        const all = typeof opts === "object" && opts !== null && opts.all === true;
        const normalized = normalizeHost(hostname);
        const literalFamily = isIP(normalized);
        if (literalFamily !== 0) {
          try {
            assertAllowedAddress(normalized, policy.allowPrivate, policy.label);
            if (all) cb(null, [{ address: normalized, family: literalFamily }]);
            else cb(null, normalized, literalFamily);
          } catch (error) {
            cb(error as NodeJS.ErrnoException, "");
          }
          return;
        }
        void lookup(normalized, { all: true }).then(
          (entries) => {
            if (!entries.length) {
              cb(new Conflict(`Could not resolve host for ${policy.label}.`), "");
              return;
            }
            try {
              for (const entry of entries) {
                assertAllowedAddress(entry.address, policy.allowPrivate, policy.label);
              }
            } catch (error) {
              cb(error as NodeJS.ErrnoException, "");
              return;
            }
            if (all) cb(null, entries);
            else cb(null, entries[0]!.address, entries[0]!.family);
          },
          () => {
            cb(new Conflict(`Could not resolve host for ${policy.label}.`), "");
          },
        );
      };

      // Pass URL directly so Node strips IPv6 brackets and selects SNI / IP SAN verification properly,
      // and disable keep-alive pooling (`agent: false`) so every request runs `safeLookup` under its policy.
      const req = transport.request(
        parsed,
        {
          method: init.method,
          headers: init.headers,
          lookup: safeLookup,
          agent: false,
        },
        (res) => {
          const status = res.statusCode ?? 500;
          if (status >= 300 && status < 400) {
            res.destroy();
            done(() => reject(new Conflict(`Redirects are not allowed for ${policy.label}.`)));
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer | string) => {
            const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
            totalBytes += buf.length;
            if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
              res.destroy();
              done(() =>
                reject(new Conflict(`Response from ${policy.label} exceeded size limit.`)),
              );
              return;
            }
            chunks.push(buf);
          });
          res.on("error", (err) => done(() => reject(err)));
          res.on("end", () => {
            try {
              const headers = new Headers();
              for (const [key, value] of Object.entries(res.headers)) {
                if (Array.isArray(value)) {
                  for (const item of value) headers.append(key, item);
                } else if (typeof value === "string") {
                  headers.set(key, value);
                }
              }
              const bodyless = status === 101 || status === 204 || status === 205 || status === 304;
              const body = bodyless ? null : Buffer.concat(chunks);
              const response = new Response(body, { status, headers });
              done(() => resolve(response));
            } catch (error) {
              done(() => reject(error));
            }
          });
        },
      );
      const timer = setTimeout(() => {
        req.destroy(new Error(`Request to ${policy.label} timed out.`));
      }, timeoutMs);
      req.on("error", (err) => done(() => reject(err)));
      if (init.body !== undefined) req.write(init.body);
      req.end();
    });
  };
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

function parseStoredOAuth(raw: unknown, fallbackUrl: string): StoredMcpOAuth | undefined {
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
                    url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(trimmed)}`,
                    headers: {},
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
  const flowsById = new Map<string, PendingOAuthFlow>();
  const flowsByState = new Map<string, PendingOAuthFlow>();
  const refreshInFlight = new Map<string, Promise<StoredMcpServer | undefined>>();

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

  function isOAuthTokenExpired(server: StoredMcpServer, skewMs = 0): boolean {
    if (server.auth !== "oauth") return false;
    if (!server.oauth?.accessToken) return true;
    if (typeof server.oauth.expiresAt !== "number") return false;
    return server.oauth.expiresAt <= nowMs() + skewMs;
  }

  function needsOAuthRefresh(server: StoredMcpServer): boolean {
    if (server.auth !== "oauth" || !server.oauth?.refreshToken) return false;
    return isOAuthTokenExpired(server, OAUTH_REFRESH_SKEW_MS);
  }

  async function discoverMcpOAuth(
    mcpUrl: string,
    redirectUri: string,
    existingOAuth?: StoredMcpOAuth,
    requestedScopes?: string,
  ): Promise<StoredMcpOAuth> {
    const safeMcpUrl = validateHttpEndpointUrl(mcpUrl, "MCP server URL", {
      requireHttpsUnlessLoopback: true,
      allowPrivate: true,
    });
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
      resourceCandidates.push(
        `${parsedMcp.origin}/.well-known/oauth-protected-resource${cleanPath}`,
      );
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
    let clientId = canReuseClient ? existingOAuth!.clientId : undefined;
    let clientSecret = canReuseClient ? existingOAuth!.clientSecret : undefined;

    if (!clientId) {
      if (!registrationEndpoint) {
        throw new Conflict(
          "This MCP server did not advertise an OAuth dynamic client registration endpoint.",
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
      issuer,
      resource,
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
    const validRedirect = validateHttpEndpointUrl(redirectUri, "OAuth redirect URI", {
      requireHttpsUnlessLoopback: true,
    });
    const baselineExisting = existing ? ensureRecordRevision(scope, existing) : undefined;
    const initialRevision = baselineExisting?.recordRevision;
    const oauth = await discoverMcpOAuth(
      url,
      validRedirect,
      baselineExisting?.oauth,
      requestedScopes,
    );
    // Re-verify the record state after async discovery so a concurrent bearer/OAuth save cannot be overwritten.
    if (!recordMatchesRevision(scope, name, initialRevision)) {
      throw new Conflict(
        "This MCP connection changed while OAuth discovery was in progress. Try again.",
      );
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

    // Only create a preliminary record when no record exists yet. Never mutate or carry old tokens
    // onto a replacement endpoint before the new OAuth flow succeeds!
    let expectedRecordRevision = initialRevision;
    if (!baselineExisting) {
      const checkedAt = now();
      const created = saveStoredMcp(scope, {
        name,
        url,
        auth: "oauth",
        oauth,
        createdAt: checkedAt,
        checkedAt,
        lastStatus: "not_connected",
        lastDetail: "Waiting for browser OAuth sign-in.",
      });
      expectedRecordRevision = created.recordRevision;
    }

    const expiresAtMs = nowMs() + OAUTH_FLOW_TTL_MS;
    const pendingFlow: PendingOAuthFlow = {
      flowId,
      state,
      botId: bot.id,
      name,
      url,
      scope,
      expectedRecordRevision,
      oauth,
      codeVerifier,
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

  async function refreshOAuthServer(entry: ScopedMcpServer): Promise<StoredMcpServer | undefined> {
    const { scope } = entry;
    const server = ensureRecordRevision(scope, entry.server);
    if (!server) return undefined;
    const oauth = server.oauth;
    if (server.auth !== "oauth" || !oauth?.refreshToken) return server;
    if (!isSafeCredentialUrl(server.url)) return undefined;
    const startRevision = server.recordRevision!;
    const inflightKey = `${scope.kind}:${scope.id}:${server.name}:${startRevision}`;
    const existingRefresh = refreshInFlight.get(inflightKey);
    if (existingRefresh) return existingRefresh;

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
        return readExactScopeMcp(scope, server.name);
      }
      const checkedAt = now();
      let payload: Record<string, unknown> = {};
      try {
        payload = (await response.json()) as Record<string, unknown>;
      } catch {
        /* Handled via status below. */
      }
      // Compare unrepeatable revision immediately before writing, after all awaits have settled.
      if (!recordMatchesRevision(scope, server.name, startRevision)) {
        return readExactScopeMcp(scope, server.name);
      }
      if (!response.ok || typeof payload.access_token !== "string" || !payload.access_token) {
        const oauthError = typeof payload.error === "string" ? payload.error : undefined;
        if (isTokenRevokedError(response.status, oauthError)) {
          const expiredOAuth: StoredMcpOAuth = { ...oauth };
          delete expiredOAuth.accessToken;
          delete expiredOAuth.expiresAt;
          if (oauthError?.toLowerCase() === "invalid_grant") delete expiredOAuth.refreshToken;
          return saveStoredMcp(scope, {
            ...server,
            oauth: expiredOAuth,
            checkedAt,
            lastStatus: "expired",
            lastDetail: "OAuth session expired or was revoked. Reconnect to sign in again.",
          });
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
        ...(typeof payload.scope === "string" && payload.scope ? { scope: payload.scope } : {}),
      };
      if (expiresIn !== undefined) updatedOAuth.expiresAt = nowMs() + expiresIn * 1000;
      else delete updatedOAuth.expiresAt;
      return saveStoredMcp(scope, {
        ...server,
        oauth: updatedOAuth,
        checkedAt,
        lastStatus: "connected",
        lastDetail: `Connected to ${new URL(server.url).origin} via OAuth.`,
      });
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
        ? server.oauth?.accessToken && !isOAuthTokenExpired(server)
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
      if (input.profile !== "default" && flow.botId !== input.profile) {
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
        !recordMatchesRevision(flow.scope, flow.name, flow.expectedRecordRevision)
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
        ...(typeof tokenJson.scope === "string" && tokenJson.scope
          ? { scope: tokenJson.scope }
          : {}),
      };

      const probe = await runProbe(flow.url, completedOAuth.accessToken);
      if (
        flow.status !== "pending" ||
        !recordMatchesRevision(flow.scope, flow.name, flow.expectedRecordRevision)
      ) {
        flow.status = "cancelled";
        flow.settledKind = "instructions";
        flow.message = "This connection changed or was disconnected while sign-in was in flight.";
        return toFlowResponse(flow);
      }

      const checkedAt = now();
      const status: IntegrationStatus = probe.httpStatus === 401 ? "expired" : probe.status;
      saveStoredMcp(flow.scope, {
        name: flow.name,
        url: flow.url,
        auth: "oauth",
        oauth: completedOAuth,
        createdAt: checkedAt,
        checkedAt,
        lastStatus: status,
        lastDetail: probe.detail,
      });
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

    const bot = resolveBot(input.profile);

    if (input.operation === "flow") {
      const flow = input.flowId ? flowsById.get(input.flowId) : undefined;
      if (!flow || flow.botId !== bot.id) {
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
      if (!flow || flow.botId !== bot.id) {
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
        const url = validateHttpEndpointUrl(mcp.url, "MCP server URL", {
          requireHttpsUnlessLoopback: mcp.auth !== "none",
          allowPrivate: true,
        });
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
        cancelPendingFlowsFor(targetScope, name);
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
          if (current.auth === "oauth" && needsOAuthRefresh(current)) {
            current = await refreshOAuthServer({ server: current, scope: entry.scope });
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
            current = await refreshOAuthServer({ server: current, scope: entry.scope });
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
            current.auth === "oauth" && (probe.httpStatus === 401 || isOAuthTokenExpired(current))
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
            const url = validateHttpEndpointUrl(
              input.fields?.url?.trim() || existing.url,
              "MCP server URL",
              { requireHttpsUnlessLoopback: true, allowPrivate: true },
            );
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
          const token = input.fields?.token?.trim() ? input.fields.token.trim() : existing.token;
          const url = validateHttpEndpointUrl(
            input.fields?.url?.trim() || existing.url,
            "MCP server URL",
            { requireHttpsUnlessLoopback: Boolean(token), allowPrivate: true },
          );
          const probe = await runProbe(url, token);
          const checkedAt = now();
          cancelPendingFlowsFor(entry.scope, name);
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
          cancelPendingFlowsFor(targetScope, name);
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
        needsOAuthRefresh(current)
      ) {
        await refreshOAuthServer({ server: current, scope: entry.scope });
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
        if (!current.oauth?.accessToken || isOAuthTokenExpired(current)) {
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
    settleConnectionRequest,
    mcpServersForBot,
    prepareMcpServersForBot,
    envForBot,
  };
}
