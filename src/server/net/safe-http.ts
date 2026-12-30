import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Conflict, InvalidInput } from "../../shared/errors.js";

export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

export const BLOCKED_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
  "0.0.0.0",
  "::",
]);

export type DnsLookupEntry = { address: string; family: number };
export type DnsLookup = (
  hostname: string,
  options: { all: true },
) => Promise<readonly DnsLookupEntry[]>;

export function normalizeHost(hostname: string): string {
  return hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
}

export function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

export function isAlwaysBlockedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c, d] = octets;
  // Block 0.0.0.0/8, 169.254.0.0/16 (cloud metadata & link-local), 100.100.100.200 (Alibaba metadata),
  // and multicast/reserved (224.0.0.0/4, 240.0.0.0/4).
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  if (a >= 224) return true;
  return false;
}

export function isPrivateOrLoopbackIpv4(
  octets: readonly [number, number, number, number],
): boolean {
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function parseIpv4Octets(address: string): [number, number, number, number] | undefined {
  if (isIP(address) !== 4) return undefined;
  const parts = address.split(".").map(Number);
  const [a, b, c, d] = parts;
  if (
    parts.length !== 4 ||
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  )
    return undefined;
  return [a, b, c, d];
}

export function parseIpv6Words(address: string): number[] | undefined {
  const zoneIndex = address.indexOf("%");
  const clean = (zoneIndex >= 0 ? address.slice(0, zoneIndex) : address).toLowerCase();
  if (isIP(clean) !== 6) return undefined;
  const halves = clean.split("::");
  const [leftHalf, rightHalf] = halves;
  if (halves.length > 2 || leftHalf === undefined) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (!side) return [];
    const groups = side.split(":");
    const words: number[] = [];
    for (const [i, group] of groups.entries()) {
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
  const left = parseSide(leftHalf);
  if (!left) return undefined;
  if (rightHalf === undefined) return left.length === 8 ? left : undefined;
  const right = parseSide(rightHalf);
  if (!right) return undefined;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return undefined;
  return [...left, ...Array.from({ length: fill }, () => 0), ...right];
}

export function mappedIpv4FromIpv6(
  words: readonly number[],
): [number, number, number, number] | undefined {
  const [w0, w1, w2, w3, w4, w5, w6, w7] = words;
  // IPv4-mapped (::ffff:0:0/96) — handles both dotted (::ffff:169.254.169.254) and hex (::ffff:a9fe:a9fe).
  if (
    w0 === 0 &&
    w1 === 0 &&
    w2 === 0 &&
    w3 === 0 &&
    w4 === 0 &&
    w5 === 0xffff &&
    w6 !== undefined &&
    w7 !== undefined
  ) {
    return [w6 >> 8, w6 & 0xff, w7 >> 8, w7 & 0xff];
  }
  return undefined;
}

export function isAlwaysBlockedIp(address: string): boolean {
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
  const firstWord = words[0] ?? 0;
  if ((firstWord & 0xffc0) === 0xfe80) return true;
  if ((firstWord & 0xff00) === 0xff00) return true;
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

export function isLoopbackIp(address: string): boolean {
  const normalized = normalizeHost(address);
  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) return ipv4[0] === 127;
  const words = parseIpv6Words(normalized);
  if (!words) return false;
  const mapped = mappedIpv4FromIpv6(words);
  if (mapped) return mapped[0] === 127;
  return (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0 &&
    words[6] === 0 &&
    words[7] === 1
  );
}

export function isLoopbackHostnameOrIp(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return host === "localhost" || host.endsWith(".localhost") || isLoopbackIp(host);
}

export function isPrivateOrLoopbackIp(address: string): boolean {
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
  const firstWord = words[0] ?? 0;
  if ((firstWord & 0xfe00) === 0xfc00) return true;
  return false;
}

const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PRIVATE_WILDCARD_SINGLE_LABELS = new Set(["home", "internal", "lan", "local", "localdomain"]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isValidDnsHostname(host: string): boolean {
  if (!host || host.length > 253) return false;
  return host.split(".").every((label) => DNS_LABEL_PATTERN.test(label));
}

/**
 * Validates and canonicalizes an entry for a private-host allowlist (exact hostname, `*.domain`
 * wildcard suffix, or non-loopback non-metadata IP literal). Rejects schemes, ports, paths,
 * loopback addresses, cloud metadata/link-local addresses, and IPv4-mapped IPv6 literals.
 */
export function parseAllowedPrivateHostPattern(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /[\s/?#@\\]/.test(trimmed) || hasControlChar(trimmed)) {
    throw new InvalidInput(
      `Invalid private host entry "${raw}": enter a hostname, *.domain pattern, or IP address without scheme, port, or path.`,
    );
  }
  if (trimmed.includes("://")) {
    throw new InvalidInput(
      `Invalid private host entry "${raw}": omit the http:// or https:// scheme.`,
    );
  }
  if (trimmed.startsWith("*.")) {
    const rawSuffix = trimmed.slice(2).replace(/\.+$/, "");
    if (
      !rawSuffix ||
      rawSuffix.includes("*") ||
      rawSuffix.includes(":") ||
      rawSuffix.includes("[") ||
      rawSuffix.includes("]")
    ) {
      throw new InvalidInput(
        `Invalid private host wildcard "${raw}": use *.domain with a valid DNS suffix.`,
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(`http://${rawSuffix}/`);
    } catch {
      throw new InvalidInput(`Invalid private host wildcard "${raw}".`);
    }
    if (
      parsed.port ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      throw new InvalidInput(`Invalid private host wildcard "${raw}".`);
    }
    const suffix = normalizeHost(parsed.hostname);
    if (
      !suffix ||
      isIpLiteral(suffix) ||
      !isValidDnsHostname(suffix) ||
      BLOCKED_HOSTS.has(suffix) ||
      suffix === "localhost" ||
      suffix.endsWith(".localhost")
    ) {
      throw new InvalidInput(
        `Private host wildcard "${raw}" is not allowed: use a non-localhost DNS suffix.`,
      );
    }
    if (!suffix.includes(".") && !PRIVATE_WILDCARD_SINGLE_LABELS.has(suffix)) {
      throw new InvalidInput(
        `Private host wildcard "${raw}" is too broad: use a multi-label domain (such as *.mesh.example.com) or a private local suffix (${[...PRIVATE_WILDCARD_SINGLE_LABELS].join(", ")}).`,
      );
    }
    return `*.${suffix}`;
  }
  if (trimmed.includes("*")) {
    throw new InvalidInput(
      `Invalid private host entry "${raw}": wildcards are only supported as a leading *.domain prefix.`,
    );
  }
  let forUrl: string;
  const colonCount = (trimmed.match(/:/g) ?? []).length;
  if (trimmed.startsWith("[")) {
    if (!trimmed.endsWith("]")) {
      throw new InvalidInput(`Invalid IPv6 host entry "${raw}".`);
    }
    const inner = trimmed.slice(1, -1);
    if (!inner || inner.includes("[") || inner.includes("]") || !parseIpv6Words(inner)) {
      throw new InvalidInput(`Invalid IPv6 host entry "${raw}".`);
    }
    forUrl = trimmed;
  } else if (colonCount === 1) {
    throw new InvalidInput(
      `Invalid private host entry "${raw}": omit port numbers from private host entries.`,
    );
  } else if (colonCount > 1) {
    if (trimmed.includes("[") || trimmed.includes("]") || !parseIpv6Words(trimmed)) {
      throw new InvalidInput(`Invalid IPv6 host entry "${raw}".`);
    }
    forUrl = `[${trimmed}]`;
  } else {
    if (trimmed.includes("[") || trimmed.includes("]")) {
      throw new InvalidInput(`Invalid private host entry "${raw}".`);
    }
    forUrl = trimmed.replace(/\.+$/, "");
    if (!forUrl) {
      throw new InvalidInput(`Invalid private host entry "${raw}".`);
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${forUrl}/`);
  } catch {
    throw new InvalidInput(`Invalid private host entry "${raw}".`);
  }
  if (
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new InvalidInput(
      `Invalid private host entry "${raw}": omit port numbers, credentials, and paths.`,
    );
  }
  const host = normalizeHost(parsed.hostname);
  if (!host || BLOCKED_HOSTS.has(host) || isAlwaysBlockedIp(host)) {
    throw new InvalidInput(
      `Host "${raw}" cannot be allowlisted because metadata, link-local, unspecified, and multicast addresses are always blocked.`,
    );
  }
  if (isLoopbackHostnameOrIp(host)) {
    throw new InvalidInput(
      `Host "${raw}" cannot be allowlisted because loopback addresses are never allowed.`,
    );
  }
  if (isIpLiteral(host)) {
    const words = parseIpv6Words(host);
    if (words && mappedIpv4FromIpv6(words)) {
      throw new InvalidInput(
        `Invalid private host entry "${raw}": specify the IPv4 address directly instead of an IPv4-mapped IPv6 literal.`,
      );
    }
    if (isIP(host) === 4 && forUrl !== host) {
      throw new InvalidInput(
        `Invalid private host entry "${raw}": use standard dotted-quad IPv4 notation.`,
      );
    }
    return host;
  }
  if (!isValidDnsHostname(host)) {
    throw new InvalidInput(`Invalid private host entry "${raw}".`);
  }
  return host;
}

/**
 * Checks whether a hostname or IP literal matches an allowlist of private-host patterns.
 * Always returns false for metadata/link-local/always-blocked hosts and loopback hosts/IPs.
 */
export function matchesAllowedPrivateHost(
  hostname: string,
  allowedPatterns: readonly string[] = [],
): boolean {
  if (!allowedPatterns.length) return false;
  const normalized = normalizeHost(hostname);
  if (
    !normalized ||
    normalized.includes("%") ||
    BLOCKED_HOSTS.has(normalized) ||
    isAlwaysBlockedIp(normalized) ||
    isLoopbackHostnameOrIp(normalized)
  ) {
    return false;
  }
  const hostWords = parseIpv6Words(normalized);
  if (hostWords && mappedIpv4FromIpv6(hostWords)) {
    return false;
  }
  let host = normalized;
  if (hostWords) {
    try {
      host = normalizeHost(new URL(`http://[${normalized}]/`).hostname);
    } catch {
      return false;
    }
  }
  for (const rawPattern of allowedPatterns) {
    let pattern: string;
    try {
      pattern = parseAllowedPrivateHostPattern(rawPattern);
    } catch {
      continue;
    }
    if (pattern.startsWith("*.")) {
      if (isIpLiteral(host)) continue;
      const suffix = pattern.slice(2);
      if (host.endsWith(`.${suffix}`) && host.length > suffix.length + 1) {
        return true;
      }
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Synchronously checks whether a hostname or IP literal is blocked under the outbound policy.
 * Always blocks unspecified, metadata, link-local, multicast, and mapped equivalents.
 * When `allowPrivate` is false, also blocks localhost, `*.localhost`, loopback, RFC1918, CGNAT, and IPv6 ULA
 * unless `allowPrivateNonLoopback` is true (which still blocks localhost and all loopback IPs).
 */
export function isBlockedOrPrivateHost(
  hostname: string,
  allowPrivate = false,
  allowPrivateNonLoopback = false,
): boolean {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (BLOCKED_HOSTS.has(host) || isAlwaysBlockedIp(host)) return true;
  if (!allowPrivate) {
    if (isLoopbackHostnameOrIp(host)) return true;
    if (!allowPrivateNonLoopback && isPrivateOrLoopbackIp(host)) {
      return true;
    }
  }
  return false;
}

export function isIpLiteral(hostname: string): boolean {
  const normalized = normalizeHost(hostname);
  return isIP(normalized) !== 0 || parseIpv6Words(normalized) !== undefined;
}

export function assertAllowedAddress(address: string, allowPrivate: boolean, label: string): void {
  if (isAlwaysBlockedIp(address)) {
    throw new InvalidInput(`Resolved address for ${label} is blocked.`);
  }
  if (!allowPrivate && isPrivateOrLoopbackIp(address)) {
    throw new InvalidInput(`Private or loopback address is not allowed for ${label}.`);
  }
}

export interface HostResolutionPolicy {
  allowPrivate: boolean;
  allowPrivateNonLoopback?: boolean;
  label: string;
  blockedMessage?: string;
  lookupFn?: DnsLookup;
}

/**
 * Resolves a hostname via DNS and verifies every returned IP address is permitted under `allowPrivate`
 * (or `allowPrivateNonLoopback`, which permits RFC1918/CGNAT/ULA while still rejecting loopback).
 * Literal IPs are validated without a DNS query.
 */
export async function assertHostResolvesSafely(
  hostname: string,
  options: HostResolutionPolicy,
): Promise<void> {
  await resolveVettedAddresses(hostname, options);
}

/**
 * Same policy as `assertHostResolvesSafely`, but returns the vetted addresses so a caller can
 * connect to one of them directly instead of resolving the name again (which would reopen a DNS
 * rebinding window). Throws `InvalidInput` when any answer is blocked and `Conflict` when the name
 * does not resolve. An IP literal comes back as its only entry.
 */
export async function resolveVettedAddresses(
  hostname: string,
  options: HostResolutionPolicy,
): Promise<DnsLookupEntry[]> {
  const host = normalizeHost(hostname);
  const allowPrivateNonLoopback = options.allowPrivateNonLoopback ?? false;
  const blockedError = () =>
    new InvalidInput(
      options.blockedMessage ?? `Private or loopback address is not allowed for ${options.label}.`,
    );
  if (isBlockedOrPrivateHost(host, options.allowPrivate, allowPrivateNonLoopback)) {
    throw blockedError();
  }
  if (isIpLiteral(host)) {
    const family = isIP(host);
    if (family === 0) throw blockedError();
    return [{ address: host, family }];
  }
  const resolve = options.lookupFn ?? ((name, opts) => lookup(name, opts));
  let entries: readonly DnsLookupEntry[];
  try {
    entries = await resolve(host, { all: true });
  } catch {
    throw new Conflict(`Could not resolve host for ${options.label}.`);
  }
  if (!entries.length) {
    throw new Conflict(`Could not resolve host for ${options.label}.`);
  }
  for (const entry of entries) {
    if (isAlwaysBlockedIp(entry.address)) {
      throw blockedError();
    }
    if (!options.allowPrivate) {
      if (isLoopbackIp(entry.address)) {
        throw blockedError();
      }
      if (!allowPrivateNonLoopback && isPrivateOrLoopbackIp(entry.address)) {
        throw blockedError();
      }
    }
  }
  return entries.map(({ address, family }) => ({ address, family }));
}

export function canonicalResourceUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  return url.href;
}

export function validateHttpEndpointUrl(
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
  if (BLOCKED_HOSTS.has(host) || isAlwaysBlockedIp(host))
    throw new InvalidInput(`That host cannot be used as a ${label}.`);
  if (
    !allowPrivate &&
    (host === "localhost" || host.endsWith(".localhost") || isPrivateOrLoopbackIp(host))
  )
    throw new InvalidInput(`Private or loopback host cannot be used as a ${label}.`);
  if (options.requireHttpsUnlessLoopback && url.protocol === "http:" && !isLoopbackHost(host)) {
    throw new InvalidInput(
      `${label} must use https:// (plaintext http:// is allowed on loopback only).`,
    );
  }
  return url.href;
}

export function isSafeCredentialUrl(raw: string): boolean {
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

export interface OutboundPolicy {
  label: string;
  requireHttpsUnlessLoopback: boolean;
  allowPrivate: boolean;
}

export type OutboundFetch = (
  rawUrl: string,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
  policy: OutboundPolicy,
) => Promise<Response>;

export function createSafeOutboundFetch(
  injectedFetch?: typeof fetch,
  lookupFn?: DnsLookup,
): OutboundFetch {
  const resolveDns = lookupFn ?? ((name, opts) => lookup(name, opts));
  return async (rawUrl, init, policy) => {
    const validated = validateHttpEndpointUrl(rawUrl, policy.label, {
      requireHttpsUnlessLoopback: policy.requireHttpsUnlessLoopback,
      allowPrivate: policy.allowPrivate,
    });
    init.signal?.throwIfAborted();
    const timeoutMs = init.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    if (injectedFetch) {
      const signal = init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      const response = await injectedFetch(validated, {
        method: init.method,
        ...(init.headers !== undefined ? { headers: init.headers } : {}),
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: "error",
        signal,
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
        init.signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const safeLookup: http.RequestOptions["lookup"] = (hostname, opts, callback) => {
        const all = typeof opts === "object" && opts !== null && opts.all === true;
        const normalized = normalizeHost(hostname);
        const literalFamily = isIP(normalized);
        if (literalFamily !== 0) {
          try {
            assertAllowedAddress(normalized, policy.allowPrivate, policy.label);
            if (all) callback(null, [{ address: normalized, family: literalFamily }]);
            else callback(null, normalized, literalFamily);
          } catch (error) {
            callback(error as NodeJS.ErrnoException, "");
          }
          return;
        }
        const conflictErrno = (message: string): NodeJS.ErrnoException => {
          const error: unknown = new Conflict(message);
          return error as NodeJS.ErrnoException;
        };
        void resolveDns(normalized, { all: true }).then(
          (entries) => {
            const first = entries[0];
            if (!first) {
              callback(conflictErrno(`Could not resolve host for ${policy.label}.`), "");
              return;
            }
            try {
              for (const entry of entries) {
                assertAllowedAddress(entry.address, policy.allowPrivate, policy.label);
              }
            } catch (error) {
              callback(error as NodeJS.ErrnoException, "");
              return;
            }
            if (all) callback(null, [...entries]);
            else callback(null, first.address, first.family);
          },
          () => {
            callback(conflictErrno(`Could not resolve host for ${policy.label}.`), "");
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
              done(() => reject(error instanceof Error ? error : new Error(String(error))));
            }
          });
        },
      );
      const timer = setTimeout(() => {
        req.destroy(new Error(`Request to ${policy.label} timed out.`));
      }, timeoutMs);
      const onAbort = () => {
        const reason: unknown = init.signal?.reason;
        req.destroy(
          reason instanceof Error
            ? reason
            : new DOMException("The operation was aborted.", "AbortError"),
        );
      };
      init.signal?.addEventListener("abort", onAbort, { once: true });
      req.on("error", (err) => done(() => reject(err)));
      if (init.body !== undefined) req.write(init.body);
      req.end();
    });
  };
}
