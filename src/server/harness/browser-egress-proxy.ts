import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import { createServer, connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import type { Duplex } from "node:stream";
import { Effect, type Scope } from "effect";
import { InvalidInput } from "../../shared/errors.js";
import {
  matchesAllowedPrivateHost,
  mappedIpv4FromIpv6,
  normalizeHost,
  parseIpv6Words,
  resolveVettedAddresses,
  type DnsLookup,
  type DnsLookupEntry,
} from "../net/safe-http.js";

/**
 * Loopback-only HTTP forward proxy that every shared-browser connection goes through
 * (Chrome runs with `--proxy-server` pointed here and `<-loopback>` so nothing bypasses it).
 * It is the network wall for the shared browser, in the style of Stripe's Smokescreen: for each
 * CONNECT tunnel or absolute-URI HTTP request it resolves the destination itself, checks every
 * answer with the shared outbound policy in `safe-http.ts`, and dials the vetted IP without
 * resolving again, so DNS rebinding cannot swap in a private address after the check.
 *
 * Policy matches `browser_navigate`: public hosts only by default; `allowPrivateHosts` also
 * permits private and loopback addresses; `allowedPrivateHosts` permits matching non-loopback
 * private hosts. Metadata, link-local, unspecified, and multicast addresses are always refused.
 * This server's own public addresses count as private too, except on the web ports.
 * Unlike `navigateGuarded`, the proxy has no notion of which page or hop asked, so allowlisted
 * private hosts are reachable from any page (including subresource requests from a public page).
 * That is still strictly narrower than having no wall at all, and the CDP hop policy keeps
 * agent navigations from being redirected into them.
 */

export interface BrowserEgressPolicy {
  allowPrivateHosts: boolean;
  allowedPrivateHosts: readonly string[];
}

export interface BrowserEgressProxyOptions extends BrowserEgressPolicy {
  /** DNS resolver override for tests. */
  lookup?: DnsLookup;
  /** This server's own addresses, override for tests. */
  ownAddresses?: () => readonly string[];
  /** Simultaneous client connections; extra connections are dropped. Defaults to 256. */
  maxConnections?: number;
  /** Idle timeout for client and upstream sockets in ms. Defaults to 10 minutes. */
  idleTimeoutMs?: number;
  /** Upstream TCP connect timeout per vetted address in ms. Defaults to 10s. */
  connectTimeoutMs?: number;
  /**
   * Test-only dial seam. Receives the vetted IP literal and port; production uses `net.connect`.
   * Tests map a fake public address to a local upstream to exercise the success path.
   */
  connect?: (address: string, port: number) => Socket;
}

export interface BrowserEgressProxy {
  readonly port: number;
  close(): Promise<void>;
}

const DEFAULT_MAX_CONNECTIONS = 256;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const HEADERS_TIMEOUT_MS = 30_000;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** The ports this server's own websites are served on, which the shared browser may open. */
const WEB_PORTS = new Set([80, 443]);

const interfaceAddresses = () =>
  Object.values(networkInterfaces()).flatMap((entries) =>
    (entries ?? []).map(({ address }) => address),
  );

/** One spelling per address, with an IPv4-mapped IPv6 address as its IPv4 one. */
function addressKey(address: string): string {
  const words = parseIpv6Words(address);
  return words ? (mappedIpv4FromIpv6(words)?.join(".") ?? words.join(":")) : address;
}

const BLOCKED_REASON = "The shared browser cannot reach local or private network addresses.";

class EgressRefused extends Error {
  constructor(
    readonly status: 400 | 403 | 502 | 504,
    readonly reason: string,
  ) {
    super(reason);
  }
}

function plainResponse(status: number, reason: string): string {
  const body = `${reason}\n`;
  return (
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? "Error"}\r\n` +
    "Content-Type: text/plain; charset=utf-8\r\n" +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    "Connection: close\r\n\r\n" +
    body
  );
}

/** Writes a fixed-text refusal to a raw socket (never echoes request input) and closes it. */
function refuseSocket(socket: Duplex, status: number, reason: string): void {
  if (socket.destroyed) return;
  if (socket.writable) socket.end(plainResponse(status, reason));
  else socket.destroy();
}

function parsePort(raw: string, fallback: number): number | undefined {
  if (raw === "") return fallback;
  if (!/^\d{1,5}$/.test(raw)) return undefined;
  const port = Number(raw);
  return port >= 1 && port <= 65_535 ? port : undefined;
}

/** Parses a CONNECT authority (`host:port`, `[v6]:port`) into a normalized host and port. */
function parseConnectTarget(authority: string | undefined): { host: string; port: number } {
  if (!authority || !/^[^\s/?#@\\]+:\d+$/.test(authority)) {
    throw new EgressRefused(400, "CONNECT requires a host:port target.");
  }
  let url: URL;
  try {
    url = new URL(`http://${authority}/`);
  } catch {
    throw new EgressRefused(400, "CONNECT requires a host:port target.");
  }
  const portText = authority.slice(authority.lastIndexOf(":") + 1);
  const port = parsePort(portText, 0);
  if (!port || !url.hostname) throw new EgressRefused(400, "CONNECT requires a host:port target.");
  return { host: url.hostname, port };
}

/** Parses an absolute-form `http://` request target into host, port, and the origin-form path. */
function parseAbsoluteTarget(target: string | undefined): {
  host: string;
  port: number;
  hostHeader: string;
  path: string;
} {
  if (!target || !/^http:\/\//i.test(target)) {
    throw new EgressRefused(400, "This proxy only accepts absolute http:// request targets.");
  }
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new EgressRefused(400, "Malformed request target.");
  }
  if (url.protocol !== "http:" || !url.hostname || url.username || url.password) {
    throw new EgressRefused(400, "Malformed request target.");
  }
  const port = parsePort(url.port, 80);
  if (!port) throw new EgressRefused(400, "Malformed request target.");
  // Keep the client's exact path bytes rather than the URL parser's re-serialization.
  const rest = /^http:\/\/[^/?#]*([^#]*)/i.exec(target)?.[1] ?? "";
  const path = rest.startsWith("/") ? rest : `/${rest}`;
  return { host: url.hostname, port, hostHeader: url.host, path };
}

/** Drops hop-by-hop headers (including any named in `Connection`) from a raw header list. */
function endToEndHeaders(rawHeaders: readonly string[], drop: readonly string[] = []): string[] {
  const listed = new Set(drop);
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const key = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (key === undefined || value === undefined) continue;
    if (key.toLowerCase() === "connection") {
      for (const token of value.split(",")) {
        const name = token.trim().toLowerCase();
        if (name) listed.add(name);
      }
    }
  }
  const kept: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const key = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (key === undefined || value === undefined) continue;
    const name = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(name) || listed.has(name)) continue;
    kept.push(key, value);
  }
  return kept;
}

export async function startBrowserEgressProxy(
  options: BrowserEgressProxyOptions,
): Promise<BrowserEgressProxy> {
  const resolve: DnsLookup = options.lookup ?? ((name, opts) => dnsLookup(name, opts));
  const ownAddresses = options.ownAddresses ?? interfaceAddresses;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const dial = options.connect ?? ((address, port) => netConnect({ host: address, port }));
  const sockets = new Set<Duplex>();
  let closing = false;

  const track = (socket: Duplex) => {
    if (sockets.has(socket)) return;
    // A reset on any socket must never surface as an uncaught 'error' event.
    socket.on("error", () => {});
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };

  async function vet(host: string, port: number): Promise<DnsLookupEntry[]> {
    const normalized = normalizeHost(host);
    const allowPrivateNonLoopback =
      !options.allowPrivateHosts &&
      matchesAllowedPrivateHost(normalized, options.allowedPrivateHosts);
    let entries: DnsLookupEntry[];
    try {
      entries = await resolveVettedAddresses(normalized, {
        allowPrivate: options.allowPrivateHosts,
        allowPrivateNonLoopback,
        label: "shared browser",
        blockedMessage: BLOCKED_REASON,
        lookupFn: resolve,
      });
    } catch (error) {
      if (error instanceof InvalidInput) throw new EgressRefused(403, BLOCKED_REASON);
      throw new EgressRefused(502, "Could not resolve the destination host.");
    }
    if (!options.allowPrivateHosts && !allowPrivateNonLoopback && !WEB_PORTS.has(port)) {
      const own = new Set(ownAddresses().map(addressKey));
      if (entries.some(({ address }) => own.has(addressKey(address))))
        throw new EgressRefused(403, BLOCKED_REASON);
    }
    return entries;
  }

  /** Dials vetted addresses in order until one connects; never resolves the name again. */
  async function dialVetted(entries: readonly DnsLookupEntry[], port: number): Promise<Socket> {
    let lastTimedOut = false;
    for (const entry of entries) {
      if (closing) break;
      const socket = dial(entry.address, port);
      track(socket);
      const connected = await new Promise<boolean>((done) => {
        const timer = setTimeout(() => {
          lastTimedOut = true;
          finish(false);
        }, connectTimeoutMs);
        timer.unref();
        function finish(ok: boolean) {
          clearTimeout(timer);
          socket.off("connect", onConnect);
          socket.off("error", onError);
          done(ok);
        }
        const onConnect = () => finish(true);
        const onError = () => {
          lastTimedOut = false;
          finish(false);
        };
        socket.once("connect", onConnect);
        socket.once("error", onError);
      });
      if (connected) {
        socket.setTimeout(idleTimeoutMs, () => socket.destroy());
        return socket;
      }
      socket.destroy();
    }
    throw new EgressRefused(lastTimedOut ? 504 : 502, "Could not connect to the destination host.");
  }

  // Parses requests only. It never listens: `front` accepts each connection and hands it over.
  const server = http.createServer();
  // Bodies can stream for a long time (uploads); idle sockets are bounded by `timeout` below.
  server.requestTimeout = 0;
  server.timeout = idleTimeoutMs;

  // The cap and the header deadline live on a plain TCP listener because Bun, which production
  // runs, ignores `maxConnections` and shows an HTTP server nothing until a request arrives.
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const awaitingHeaders = new WeakMap<Duplex, ReturnType<typeof setTimeout>>();
  const headersArrived = (socket: Duplex) => clearTimeout(awaitingHeaders.get(socket));
  let clients = 0;
  const front = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    track(socket);
    if (clients >= maxConnections) return void socket.destroy();
    clients++;
    const deadline = setTimeout(() => socket.destroy(), HEADERS_TIMEOUT_MS);
    deadline.unref();
    awaitingHeaders.set(socket, deadline);
    socket.once("close", () => {
      clients--;
      clearTimeout(deadline);
    });
    server.emit("connection", socket);
  });
  server.on("clientError", (_error, socket) => refuseSocket(socket, 400, "Bad request."));

  server.on("connect", (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    headersArrived(client);
    track(client);
    (client as Socket).setTimeout(idleTimeoutMs, () => client.destroy());
    void (async () => {
      let upstream: Socket | undefined;
      try {
        const target = parseConnectTarget(req.url);
        const entries = await vet(target.host, target.port);
        if (client.destroyed) return;
        upstream = await dialVetted(entries, target.port);
        if (client.destroyed) {
          upstream.destroy();
          return;
        }
      } catch (error) {
        refuseSocket(
          client,
          error instanceof EgressRefused ? error.status : 502,
          error instanceof EgressRefused ? error.reason : "Proxy error.",
        );
        return;
      }
      const tunnel = upstream;
      client.once("close", () => tunnel.destroy());
      tunnel.once("close", () => client.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) tunnel.write(head);
      client.pipe(tunnel);
      tunnel.pipe(client);
    })();
  });

  server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
    headersArrived(req.socket);
    req.on("error", () => {});
    res.on("error", () => {});
    const fail = (status: number, reason: string) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const body = `${reason}\n`;
      res.writeHead(status, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        connection: "close",
      });
      res.end(body);
    };
    void (async () => {
      let target: ReturnType<typeof parseAbsoluteTarget>;
      let socket: Socket;
      try {
        target = parseAbsoluteTarget(req.url);
        const entries = await vet(target.host, target.port);
        if (req.destroyed || res.destroyed) return;
        socket = await dialVetted(entries, target.port);
        if (req.destroyed || res.destroyed) {
          socket.destroy();
          return;
        }
      } catch (error) {
        if (error instanceof EgressRefused) fail(error.status, error.reason);
        else fail(502, "Proxy error.");
        return;
      }
      let upstreamReq: http.ClientRequest;
      try {
        const headers = endToEndHeaders(req.rawHeaders, ["host"]);
        upstreamReq = http.request({
          method: req.method,
          path: target.path,
          headers: ["Host", target.hostHeader, ...headers],
          setHost: false,
          // No `agent`: with an agent (even `agent: false`) Node ignores `createConnection` and
          // dials the request's own host, which here would be the default `localhost`.
          createConnection: () => socket,
        });
      } catch {
        socket.destroy();
        fail(400, "Malformed proxy request.");
        return;
      }
      upstreamReq.on("error", () => fail(502, "The destination host closed the connection."));
      upstreamReq.on("response", (upstreamRes) => {
        upstreamRes.on("error", () => res.destroy());
        // The HTTP parser can accept a status (such as 000) that writeHead rejects.
        // Keep upstream protocol errors local to this exchange.
        const invalidResponse = () => {
          upstreamRes.destroy();
          fail(502, "The destination host sent an invalid response.");
        };
        const status = upstreamRes.statusCode;
        if (!status || status < 200 || status > 599) return invalidResponse();
        try {
          res.writeHead(
            status,
            http.STATUS_CODES[status] ?? "Unknown",
            endToEndHeaders(upstreamRes.rawHeaders),
          );
        } catch {
          return invalidResponse();
        }
        upstreamRes.pipe(res);
      });
      res.once("close", () => {
        if (!res.writableFinished) upstreamReq.destroy();
      });
      req.pipe(upstreamReq);
    })();
  });

  // Chrome tunnels ws:// through CONNECT, so an absolute-form Upgrade request only comes from
  // other local clients. Refuse it instead of half-supporting raw upgrade forwarding.
  server.on("upgrade", (_req: http.IncomingMessage, socket: Duplex) => {
    headersArrived(socket);
    track(socket);
    refuseSocket(socket, 501, "Upgrade requests must use a CONNECT tunnel.");
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    front.once("error", rejectListen);
    front.listen(0, "127.0.0.1", () => {
      front.off("error", rejectListen);
      resolveListen();
    });
  });
  front.on("error", () => {});
  const port = (front.address() as AddressInfo).port;

  let closed: Promise<void> | undefined;
  return {
    port,
    close() {
      closed ??= new Promise<void>((done) => {
        closing = true;
        front.close(() => done());
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      });
      return closed;
    },
  };
}

/** Scoped proxy: listening before the effect succeeds, closed when the scope closes. */
export function acquireBrowserEgressProxy(
  options: BrowserEgressProxyOptions,
): Effect.Effect<BrowserEgressProxy, unknown, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.tryPromise({ try: () => startBrowserEgressProxy(options), catch: (error) => error }),
    (proxy) => Effect.promise(() => proxy.close()),
  );
}

/** Chrome switches that force every connection through the egress proxy. */
export function browserEgressChromeArgs(proxyPort: number): string[] {
  return [
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    // Chrome bypasses proxies for loopback and link-local hosts by default; `<-loopback>`
    // subtracts those implicit rules so they reach the proxy (and its policy) too.
    "--proxy-bypass-list=<-loopback>",
    // WebRTC would otherwise send UDP straight from the host, around the proxy.
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  ];
}
