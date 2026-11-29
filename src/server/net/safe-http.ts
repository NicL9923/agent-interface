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
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return undefined;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

export function parseIpv6Words(address: string): number[] | undefined {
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

export function mappedIpv4FromIpv6(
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
  if ((words[0]! & 0xfe00) === 0xfc00) return true;
  return false;
}

/**
 * Synchronously checks whether a hostname or IP literal is blocked under the outbound policy.
 * Always blocks unspecified, metadata, link-local, multicast, and mapped equivalents.
 * When `allowPrivate` is false, also blocks localhost, `*.localhost`, loopback, RFC1918, CGNAT, and IPv6 ULA.
 */
export function isBlockedOrPrivateHost(hostname: string, allowPrivate = false): boolean {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (BLOCKED_HOSTS.has(host) || isAlwaysBlockedIp(host)) return true;
  if (!allowPrivate) {
    if (host === "localhost" || host.endsWith(".localhost") || isPrivateOrLoopbackIp(host)) {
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

/**
 * Resolves a hostname via DNS and verifies every returned IP address is permitted under `allowPrivate`.
 * Literal IPs are validated without a DNS query.
 */
export async function assertHostResolvesSafely(
  hostname: string,
  options: {
    allowPrivate: boolean;
    label: string;
    blockedMessage?: string;
    lookupFn?: DnsLookup;
  },
): Promise<void> {
  const host = normalizeHost(hostname);
  const blockedError = () =>
    new InvalidInput(
      options.blockedMessage ?? `Private or loopback address is not allowed for ${options.label}.`,
    );
  if (isBlockedOrPrivateHost(host, options.allowPrivate)) {
    throw blockedError();
  }
  if (isIpLiteral(host)) return;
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
    if (!options.allowPrivate && isPrivateOrLoopbackIp(entry.address)) {
      throw blockedError();
    }
  }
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
    const timeoutMs = init.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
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
        void resolveDns(normalized, { all: true }).then(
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
            if (all) cb(null, [...entries]);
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
