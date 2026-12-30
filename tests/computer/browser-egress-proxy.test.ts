// @vitest-environment node
import { once } from "node:events";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { connect, createServer as createTcpServer, Socket, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  startBrowserEgressProxy,
  type BrowserEgressProxyOptions,
} from "../../src/server/harness/browser-egress-proxy.js";
import type { DnsLookup } from "../../src/server/net/safe-http.js";

const BLOCKED_BODY = "The shared browser cannot reach local or private network addresses.";
const PUBLIC_IP = "203.0.113.10";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const records: Record<string, readonly { address: string; family: number }[]> = {
  "public.example": [{ address: PUBLIC_IP, family: 4 }],
  "rebind.example": [{ address: "127.0.0.1", family: 4 }],
  "mixed.example": [
    { address: "93.184.216.34", family: 4 },
    { address: "10.0.0.1", family: 4 },
  ],
  "mapped.example": [{ address: "::ffff:10.0.0.1", family: 6 }],
  "metadata.example": [{ address: "169.254.169.254", family: 4 }],
  localhost: [{ address: "127.0.0.1", family: 4 }],
  "kvm.mesh.example.com": [{ address: "100.100.0.5", family: 4 }],
  "evil.mesh.example.com": [{ address: "127.0.0.1", family: 4 }],
};

/** Upstream HTTP server standing in for every destination the proxy is allowed to dial. */
async function startUpstream() {
  const requests: {
    method?: string;
    url?: string;
    headers: IncomingMessage["headers"];
    body: string;
  }[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        ...(req.method !== undefined ? { method: req.method } : {}),
        ...(req.url !== undefined ? { url: req.url } : {}),
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      res.writeHead(200, {
        "content-type": "text/plain",
        "keep-alive": "timeout=5",
        "proxy-authenticate": "Basic",
        "x-upstream": "yes",
      });
      res.end("hello from upstream");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as AddressInfo).port, requests };
}

async function startProxy(upstreamPort: number, options: Partial<BrowserEgressProxyOptions> = {}) {
  const lookups: string[] = [];
  const dials: string[] = [];
  const lookup: DnsLookup = async (host) => {
    lookups.push(host);
    const answer = records[host];
    if (!answer) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    return answer;
  };
  const proxy = await startBrowserEgressProxy({
    allowPrivateHosts: false,
    allowedPrivateHosts: [],
    lookup,
    // Every vetted address lands on the local upstream; the recorded address proves which IP
    // the proxy chose to dial.
    connect: (address, port) => {
      dials.push(`${address}:${port}`);
      return connect({ host: "127.0.0.1", port: upstreamPort });
    },
    ...options,
  });
  cleanups.push(() => proxy.close());
  return { proxy, lookups, dials };
}

function openSocket(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port }, () => resolve(socket));
    socket.once("error", reject);
  });
}

/** Sends raw bytes and returns everything the proxy writes before closing the connection. */
async function rawExchange(port: number, payload: string): Promise<string> {
  const socket = await openSocket(port);
  socket.on("error", () => {});
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.write(payload);
  await once(socket, "close");
  return Buffer.concat(chunks).toString();
}

/** Opens a CONNECT tunnel and, once established, sends an HTTP request through it. */
async function tunnelRequest(port: number, authority: string): Promise<string> {
  const socket = await openSocket(port);
  socket.on("error", () => {});
  let received = "";
  let tunneled = false;
  socket.on("data", (chunk: Buffer) => {
    received += chunk.toString();
    if (!tunneled && received.includes("\r\n\r\n") && received.startsWith("HTTP/1.1 200")) {
      tunneled = true;
      socket.write(
        "GET /through-tunnel HTTP/1.1\r\nHost: public.example\r\nConnection: close\r\n\r\n",
      );
    }
  });
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  await once(socket, "close");
  return received;
}

function statusOf(response: string): number {
  return Number(/^HTTP\/1\.1 (\d{3})/.exec(response)?.[1] ?? 0);
}

describe("browser egress proxy forwarding", () => {
  it("tunnels CONNECT to a vetted public host by dialing the vetted IP after one resolution", async () => {
    const upstream = await startUpstream();
    const { proxy, lookups, dials } = await startProxy(upstream.port);

    const response = await tunnelRequest(proxy.port, "public.example:443");

    expect(response.startsWith("HTTP/1.1 200 Connection Established\r\n\r\n")).toBe(true);
    expect(response).toContain("hello from upstream");
    expect(upstream.requests.map((r) => r.url)).toEqual(["/through-tunnel"]);
    expect(dials).toEqual([`${PUBLIC_IP}:443`]);
    // One resolution, then a dial to its answer: nothing resolves the name a second time.
    expect(lookups).toEqual(["public.example"]);
  });

  it("forwards an absolute-URI request with its body, rewriting Host and dropping hop-by-hop headers", async () => {
    const upstream = await startUpstream();
    const { proxy, lookups, dials } = await startProxy(upstream.port);

    const response = await rawExchange(
      proxy.port,
      "POST http://public.example:8080/path?q=1 HTTP/1.1\r\n" +
        "Host: spoofed.internal\r\n" +
        "Proxy-Connection: keep-alive\r\n" +
        "Proxy-Authorization: Basic c2VjcmV0\r\n" +
        "Connection: close, X-Drop-Me\r\n" +
        "X-Drop-Me: 1\r\n" +
        "X-Keep-Me: 2\r\n" +
        "Content-Length: 5\r\n\r\n" +
        "hello",
    );

    expect(statusOf(response)).toBe(200);
    expect(response).toContain("hello from upstream");
    expect(response.toLowerCase()).toContain("x-upstream: yes");
    expect(response.toLowerCase()).not.toContain("proxy-authenticate");
    expect(response.toLowerCase()).not.toContain("keep-alive: timeout");
    expect(upstream.requests).toHaveLength(1);
    const [seen] = upstream.requests;
    expect(seen!.method).toBe("POST");
    expect(seen!.url).toBe("/path?q=1");
    expect(seen!.body).toBe("hello");
    expect(seen!.headers.host).toBe("public.example:8080");
    expect(seen!.headers["x-keep-me"]).toBe("2");
    expect(seen!.headers).not.toHaveProperty("proxy-connection");
    expect(seen!.headers).not.toHaveProperty("proxy-authorization");
    expect(seen!.headers).not.toHaveProperty("x-drop-me");
    expect(dials).toEqual([`${PUBLIC_IP}:8080`]);
    expect(lookups).toEqual(["public.example"]);
  });
});

describe("browser egress proxy policy", () => {
  const refusedByDefault = [
    ["127.0.0.1", "loopback IPv4"],
    ["127.9.8.7", "loopback /8"],
    ["2130706433", "decimal loopback"],
    ["localhost", "localhost"],
    ["app.localhost", "*.localhost"],
    ["[::1]", "loopback IPv6"],
    ["10.0.0.5", "RFC1918 10/8"],
    ["172.16.0.1", "RFC1918 172.16/12"],
    ["192.168.1.1", "RFC1918 192.168/16"],
    ["169.254.169.254", "cloud metadata"],
    ["metadata.google.internal", "metadata name"],
    ["[::ffff:127.0.0.1]", "IPv4-mapped loopback"],
    ["[::ffff:a9fe:a9fe]", "IPv4-mapped metadata"],
    ["rebind.example", "name resolving to loopback"],
    ["mixed.example", "name resolving to public and private"],
    ["mapped.example", "name resolving to IPv4-mapped private"],
  ] as const;

  it.each(refusedByDefault)("refuses CONNECT to %s (%s) without dialing", async (host) => {
    const upstream = await startUpstream();
    const { proxy, dials } = await startProxy(upstream.port);

    const response = await rawExchange(proxy.port, `CONNECT ${host}:443 HTTP/1.1\r\n\r\n`);

    expect(statusOf(response)).toBe(403);
    expect(response.endsWith(`\r\n\r\n${BLOCKED_BODY}\n`)).toBe(true);
    expect(dials).toEqual([]);
  });

  it.each(refusedByDefault)("refuses plain HTTP to %s (%s) without dialing", async (host) => {
    const upstream = await startUpstream();
    const { proxy, dials } = await startProxy(upstream.port);

    const response = await rawExchange(
      proxy.port,
      `GET http://${host}:8080/admin HTTP/1.1\r\nHost: ${host}:8080\r\nConnection: close\r\n\r\n`,
    );

    expect(statusOf(response)).toBe(403);
    expect(response).toContain(BLOCKED_BODY);
    expect(dials).toEqual([]);
    expect(upstream.requests).toEqual([]);
  });

  it("permits allowlisted private hosts while loopback, metadata, and unlisted private hosts stay refused", async () => {
    const upstream = await startUpstream();
    const { proxy, dials } = await startProxy(upstream.port, {
      allowedPrivateHosts: ["*.mesh.example.com", "10.0.0.5"],
    });

    expect(statusOf(await tunnelRequest(proxy.port, "kvm.mesh.example.com:443"))).toBe(200);
    expect(statusOf(await tunnelRequest(proxy.port, "10.0.0.5:443"))).toBe(200);
    expect(dials).toEqual(["100.100.0.5:443", "10.0.0.5:443"]);

    for (const host of [
      "evil.mesh.example.com",
      "10.0.0.6",
      "127.0.0.1",
      "localhost",
      "169.254.169.254",
    ]) {
      const response = await rawExchange(proxy.port, `CONNECT ${host}:443 HTTP/1.1\r\n\r\n`);
      expect(statusOf(response), host).toBe(403);
    }
    expect(dials).toHaveLength(2);
  });

  it("treats this server's own public addresses as local, except for the websites it serves", async () => {
    const upstream = await startUpstream();
    const own = { ownAddresses: () => [PUBLIC_IP, "2001:db8:0:0::5"] };
    const { proxy, dials } = await startProxy(upstream.port, own);
    for (const authority of [
      `${PUBLIC_IP}:9200`,
      "public.example:22",
      "[2001:db8::5]:8080",
      `[::ffff:${PUBLIC_IP}]:9200`,
    ]) {
      const response = await rawExchange(proxy.port, `CONNECT ${authority} HTTP/1.1\r\n\r\n`);
      expect(statusOf(response), authority).toBe(403);
      expect(response).toContain(BLOCKED_BODY);
    }
    const plain = `GET http://public.example:9200/ HTTP/1.1\r\nHost: public.example\r\n\r\n`;
    expect(statusOf(await rawExchange(proxy.port, plain))).toBe(403);
    expect(dials).toEqual([]);

    expect(statusOf(await tunnelRequest(proxy.port, "public.example:443"))).toBe(200);
    expect(statusOf(await tunnelRequest(proxy.port, `${PUBLIC_IP}:80`))).toBe(200);
    expect(statusOf(await tunnelRequest(proxy.port, "93.184.216.34:9200"))).toBe(200);
    expect(dials).toEqual([`${PUBLIC_IP}:443`, `${PUBLIC_IP}:80`, "93.184.216.34:9200"]);

    const allowed = await startProxy(upstream.port, {
      ...own,
      allowedPrivateHosts: ["public.example"],
    });
    expect(statusOf(await tunnelRequest(allowed.proxy.port, "public.example:9200"))).toBe(200);
  });

  it("permits private and loopback hosts under allowPrivateHosts but still refuses metadata", async () => {
    const upstream = await startUpstream();
    const { proxy, dials } = await startProxy(upstream.port, { allowPrivateHosts: true });

    for (const host of ["127.0.0.1", "localhost", "10.0.0.5", "[::1]"]) {
      expect(statusOf(await tunnelRequest(proxy.port, `${host}:443`)), host).toBe(200);
    }
    expect(dials).toEqual(["127.0.0.1:443", "127.0.0.1:443", "10.0.0.5:443", "::1:443"]);

    for (const host of ["169.254.169.254", "metadata.example", "[::ffff:a9fe:a9fe]"]) {
      const response = await rawExchange(proxy.port, `CONNECT ${host}:443 HTTP/1.1\r\n\r\n`);
      expect(statusOf(response), host).toBe(403);
    }
    expect(dials).toHaveLength(4);
  });

  it("answers 502 when the destination does not resolve or refuses the connection", async () => {
    const upstream = await startUpstream();
    const closedPort = await (async () => {
      const probe = createTcpServer();
      probe.listen(0, "127.0.0.1");
      await once(probe, "listening");
      const port = (probe.address() as AddressInfo).port;
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      return port;
    })();
    const { proxy } = await startProxy(upstream.port, {
      connect: () => connect({ host: "127.0.0.1", port: closedPort }),
    });

    const unresolved = await rawExchange(
      proxy.port,
      "CONNECT nowhere.example:443 HTTP/1.1\r\n\r\n",
    );
    expect(statusOf(unresolved)).toBe(502);
    expect(unresolved).toContain("Could not resolve the destination host.");

    const refused = await rawExchange(proxy.port, "CONNECT public.example:443 HTTP/1.1\r\n\r\n");
    expect(statusOf(refused)).toBe(502);
    expect(refused).toContain("Could not connect to the destination host.");
  });
});

describe("browser egress proxy robustness", () => {
  it.each([
    ["origin-form request", "GET /admin HTTP/1.1\r\nHost: public.example\r\n\r\n", 400],
    [
      "https absolute URI",
      "GET https://public.example/ HTTP/1.1\r\nHost: public.example\r\n\r\n",
      400,
    ],
    [
      "credentials in the target",
      "GET http://u:p@public.example/ HTTP/1.1\r\nHost: x\r\n\r\n",
      400,
    ],
    ["CONNECT without a port", "CONNECT public.example HTTP/1.1\r\n\r\n", 400],
    ["CONNECT to port 0", "CONNECT public.example:0 HTTP/1.1\r\n\r\n", 400],
    ["CONNECT to port 70000", "CONNECT public.example:70000 HTTP/1.1\r\n\r\n", 400],
    ["CONNECT with a path", "CONNECT public.example:443/x HTTP/1.1\r\n\r\n", 400],
    ["binary garbage", "\u0000\u0001\u0002 nonsense\r\n\r\n", 400],
    [
      "absolute-form WebSocket upgrade",
      "GET http://public.example/ws HTTP/1.1\r\nHost: public.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      501,
    ],
  ] as const)("rejects %s without dialing", async (_name, payload, status) => {
    const upstream = await startUpstream();
    const { proxy, dials } = await startProxy(upstream.port);

    expect(statusOf(await rawExchange(proxy.port, payload))).toBe(status);
    expect(dials).toEqual([]);
    // The proxy keeps serving after a bad client.
    expect(statusOf(await tunnelRequest(proxy.port, "public.example:443"))).toBe(200);
  });

  it("answers 502 for an invalid upstream status and still serves the next request", async () => {
    let first = true;
    const upstream = createTcpServer((socket) => {
      socket.once("data", () => {
        const status = first ? "000 Broken" : "200 OK";
        first = false;
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const { proxy } = await startProxy((upstream.address() as AddressInfo).port);
    const get = () =>
      rawExchange(
        proxy.port,
        "GET http://public.example/ HTTP/1.1\r\nHost: public.example\r\nConnection: close\r\n\r\n",
      );
    const invalid = await get();
    expect(statusOf(invalid)).toBe(502);
    expect(invalid).toContain("The destination host sent an invalid response.");
    expect(statusOf(await get())).toBe(200);
  });

  it("never echoes the requested target back in a refusal", async () => {
    const upstream = await startUpstream();
    const { proxy } = await startProxy(upstream.port);

    const malformed = await rawExchange(
      proxy.port,
      "CONNECT <script>x</script>:443 HTTP/1.1\r\n\r\n",
    );
    const blocked = await rawExchange(
      proxy.port,
      "GET http://127.0.0.1/%3Cscript%3E HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
    );

    expect(statusOf(malformed)).toBe(400);
    expect(statusOf(blocked)).toBe(403);
    for (const response of [malformed, blocked]) {
      expect(response).not.toMatch(/script/i);
      expect(response.toLowerCase()).toContain("content-type: text/plain");
    }
  });

  it.each(["DNS lookup", "upstream dial"] as const)(
    "does not leave an upstream connection open for a client that reset during the %s",
    async (phase) => {
      const upstreamSockets = new Set<Socket>();
      const upstream = createTcpServer((socket) => {
        socket.on("error", () => {});
        upstreamSockets.add(socket);
        socket.once("close", () => upstreamSockets.delete(socket));
      });
      upstream.listen(0, "127.0.0.1");
      await once(upstream, "listening");
      cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
      const upstreamPort = (upstream.address() as AddressInfo).port;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let paused!: () => void;
      const reachedPhase = new Promise<void>((resolve) => (paused = resolve));
      const dialed: Socket[] = [];
      const { proxy } = await startProxy(upstreamPort, {
        lookup: async () => {
          if (phase === "DNS lookup") {
            paused();
            await gate;
          }
          return [{ address: PUBLIC_IP, family: 4 }];
        },
        connect: () => {
          const socket = new Socket();
          dialed.push(socket);
          if (phase === "upstream dial") {
            paused();
            void gate.then(() => socket.connect(upstreamPort, "127.0.0.1"));
          } else {
            socket.connect(upstreamPort, "127.0.0.1");
          }
          return socket;
        },
      });

      const client = await openSocket(proxy.port);
      client.on("error", () => {});
      client.write("CONNECT public.example:443 HTTP/1.1\r\n\r\n");
      await reachedPhase;
      client.resetAndDestroy();
      await once(client, "close");
      // Give the proxy a moment to see the reset before the paused step continues.
      await new Promise((resolve) => setTimeout(resolve, 25));
      release();

      await new Promise((resolve) => setImmediate(resolve));
      await vi.waitFor(() => {
        expect(dialed.every((socket) => socket.destroyed)).toBe(true);
        expect(upstreamSockets.size).toBe(0);
      });
    },
  );

  it("tears down both ends when either side of an open tunnel resets", async () => {
    const upstreamSockets: Socket[] = [];
    const upstream = createTcpServer((socket) => {
      socket.on("error", () => {});
      upstreamSockets.push(socket);
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const { proxy } = await startProxy((upstream.address() as AddressInfo).port);

    const open = async () => {
      const client = await openSocket(proxy.port);
      client.on("error", () => {});
      client.write("CONNECT public.example:443 HTTP/1.1\r\n\r\n");
      await once(client, "data");
      await vi.waitFor(() => expect(upstreamSockets.length).toBeGreaterThan(0));
      return { client, server: upstreamSockets.shift()! };
    };

    const first = await open();
    first.client.resetAndDestroy();
    await once(first.server, "close");

    const second = await open();
    second.server.resetAndDestroy();
    await once(second.client, "close");

    // Still healthy afterwards.
    const third = await open();
    third.client.write("ping");
    const [echo] = (await once(third.server, "data")) as [Buffer];
    expect(echo.toString()).toBe("ping");
    third.client.destroy();
  });

  it("drops connections beyond the concurrent-connection cap", async () => {
    const upstream = await startUpstream();
    const { proxy } = await startProxy(upstream.port, { maxConnections: 1 });

    const held = await openSocket(proxy.port);
    held.on("error", () => {});
    const extra = await rawExchange(proxy.port, "CONNECT public.example:443 HTTP/1.1\r\n\r\n");
    expect(extra).toBe("");

    held.destroy();
    await vi.waitFor(async () => {
      expect(statusOf(await tunnelRequest(proxy.port, "public.example:443"))).toBe(200);
    });
  });

  it("drops a client that never sends a request, but keeps an established tunnel", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(() => void vi.useRealTimers());
    const upstream = await startUpstream();
    const { proxy } = await startProxy(upstream.port);
    const tunnel = await openSocket(proxy.port);
    tunnel.on("error", () => {});
    tunnel.write("CONNECT public.example:443 HTTP/1.1\r\n\r\n");
    await once(tunnel, "data");
    const idle = await openSocket(proxy.port);
    idle.on("error", () => {});
    const idleClosed = once(idle, "close");
    // A later accept proves the proxy has accepted the idle one and started its deadline.
    await rawExchange(proxy.port, "BROKEN\r\n\r\n");

    await vi.advanceTimersByTimeAsync(30_000);

    await idleClosed;
    expect(tunnel.destroyed).toBe(false);
    tunnel.destroy();
  });

  it("closes open tunnels and stops listening when closed", async () => {
    const upstream = await startUpstream();
    const { proxy } = await startProxy(upstream.port);
    const client = await openSocket(proxy.port);
    client.on("error", () => {});
    client.write("CONNECT public.example:443 HTTP/1.1\r\n\r\n");
    await once(client, "data");

    await proxy.close();

    if (!client.destroyed) await once(client, "close");
    await expect(openSocket(proxy.port)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});
