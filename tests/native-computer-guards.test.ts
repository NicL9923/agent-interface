// @vitest-environment node
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import {
  connect as connectTcp,
  createServer as createTcpServer,
  type AddressInfo,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { loadConfig } from "../src/server/config.js";
import {
  CdpClient,
  TcpRfbBridge,
  assertSafeBrowserUrl,
  assertSafeBrowserUrlAsync,
  createNativeComputerService,
} from "../src/server/harness/native-computer.js";
import { ComputerLeaseLock, createComputerMcpTools } from "../src/server/mcp/computer-tools.js";
import { rawDataText } from "../src/server/raw-data-text.js";
import type { DnsLookup } from "../src/server/net/safe-http.js";
import type { ComputerStatus } from "../src/shared/computer.js";
import { Conflict, InvalidInput } from "../src/shared/errors.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const botCtx = {
  botId: "secret-bot",
  ownerId: "one",
  shared: false,
  scheduled: false,
  sessionKey: "s1",
};

async function listen(server: { listen: (port: number, host: string) => unknown }) {
  server.listen(0, "127.0.0.1");
  await once(server as never, "listening");
  return ((server as unknown as { address: () => AddressInfo }).address() as AddressInfo).port;
}

async function unusedPort() {
  const probe = createTcpServer();
  const port = await listen(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/**
 * Executable stand-in for Chrome: records its argv and serves a DevTools `/json/version` on the
 * `--remote-debugging-port` it was given, logging any other DevTools request path.
 */
function fakeChromeBinary(dir: string) {
  const argsFile = join(dir, "chrome-args.json");
  const requestsFile = join(dir, "chrome-requests.txt");
  const script = join(dir, "fake-chrome.mjs");
  writeFileSync(
    script,
    `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
const port = Number(args.find((arg) => arg.startsWith("--remote-debugging-port=")).split("=")[1]);
const server = createServer((req, res) => {
  if (req.url !== "/json/version") appendFileSync(${JSON.stringify(requestsFile)}, req.url + "\\n");
  res.setHeader("content-type", "application/json");
  res.end(req.url === "/json/version" ? JSON.stringify({ Browser: "FakeChrome/1.0" }) : "[]");
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
`,
  );
  chmodSync(script, 0o755);
  return {
    script,
    argv: () =>
      existsSync(argsFile) ? (JSON.parse(readFileSync(argsFile, "utf8")) as string[]) : undefined,
    requests: () =>
      existsSync(requestsFile)
        ? readFileSync(requestsFile, "utf8").split("\n").filter(Boolean)
        : [],
  };
}

/** Executable stand-in for Xtigervnc that listens on `-rfbport` until SIGTERM. */
function fakeVncBinary(dir: string) {
  const script = join(dir, "fake-vnc.mjs");
  writeFileSync(
    script,
    `#!${process.execPath}
import { createServer } from "node:net";
const port = Number(process.argv[process.argv.indexOf("-rfbport") + 1]);
createServer((socket) => socket.end()).listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
`,
  );
  chmodSync(script, 0o755);
  return script;
}

/** Fake Chrome DevTools endpoint. `onCommand` answers each command; returning undefined means `{}`. */
async function fakeChrome(
  onCommand: (
    method: string,
    params: Record<string, unknown>,
    ws: WebSocket,
  ) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>,
) {
  const commands: { method: string; params: Record<string, unknown> }[] = [];
  const wss = new WebSocketServer({ noServer: true });
  const http = createHttpServer((req, res) => {
    const port = (http.address() as AddressInfo).port;
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/json/version") res.end(JSON.stringify({ Browser: "FakeChrome/1.0" }));
    else if (req.url === "/json/list")
      res.end(
        JSON.stringify([
          {
            id: "page-1",
            type: "page",
            url: "about:blank",
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/page-1`,
          },
        ]),
      );
    else {
      res.statusCode = 404;
      res.end();
    }
  });
  http.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(rawDataText(raw)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        commands.push({ method: msg.method, params: msg.params ?? {} });
        void Promise.resolve(onCommand(msg.method, msg.params ?? {}, ws)).then((result) =>
          ws.send(JSON.stringify({ id: msg.id, result: result ?? {} })),
        );
      });
    });
  });
  const cdpPort = await listen(http);
  const vnc = createTcpServer((socket) => socket.on("error", () => {}));
  const vncPort = await listen(vnc);
  cleanups.push(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await new Promise<void>((resolve) => vnc.close(() => resolve()));
  });
  return { commands, cdpPort, vncPort };
}

const lookup: DnsLookup = async (host) => {
  if (host === "internal.example.test") return [{ address: "10.0.0.42", family: 4 }];
  if (
    host === "comet-pro-kvm.mesh.wildflowersranch.com" ||
    host === "other.mesh.wildflowersranch.com" ||
    host === "mesh.wildflowersranch.com" ||
    host === "evilmesh.wildflowersranch.com"
  ) {
    return [{ address: "100.100.0.5", family: 4 }];
  }
  return [{ address: "93.184.216.34", family: 4 }];
};

function computerFor(
  chrome: { cdpPort: number; vncPort: number },
  options: { allowedPrivateHosts?: string[]; lookup?: DnsLookup } = {},
) {
  const computer = createNativeComputerService(
    {
      stateDirectory: "/tmp/fake-computer-guards",
      vncPort: chrome.vncPort,
      cdpPort: chrome.cdpPort,
      display: ":99",
      geometry: "1280x800",
      ...(options.allowedPrivateHosts ? { allowedPrivateHosts: options.allowedPrivateHosts } : {}),
    },
    {
      externalProcesses: true,
      botName: (id) => (id === "secret-bot" ? "Personal Helper" : id),
      lookup: options.lookup ?? lookup,
    },
  );
  cleanups.push(() => computer.close());
  const tools = createComputerMcpTools({
    backend: computer.backend,
    lock: new ComputerLeaseLock(),
  });
  return { computer, tools };
}

describe("shared browser address guard", () => {
  it.each([
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:10.0.0.1]/",
    "http://[::ffff:169.254.169.254]/latest/meta-data",
    "http://[::ffff:100.64.0.1]/",
    "http://[::]/",
    "http://0.0.0.0/",
    "http://0.1.2.3/",
    "http://100.64.0.1/",
    "http://100.127.255.254/",
    "http://[fe80::1]/",
    "http://[febf::1]/",
    "http://[fc00::1]/",
    "http://[fd12:3456::1]/",
    "http://localhost./",
    "http://foo.localhost./",
    "http://metadata.google.internal./",
    "http://0x7f000001/",
    "http://2130706433/",
  ])("refuses %s", (url) => {
    expect(() => assertSafeBrowserUrl(url)).toThrow(InvalidInput);
  });

  it.each(["http://100.63.255.255/", "http://100.128.0.1/", "http://172.32.0.1/"])(
    "allows the public neighbor %s",
    (url) => {
      expect(assertSafeBrowserUrl(url)).toBe(url);
    },
  );

  it("still refuses cloud metadata when private hosts are allowed", () => {
    expect(assertSafeBrowserUrl("http://127.0.0.1:3000/", true)).toBe("http://127.0.0.1:3000/");
    expect(() => assertSafeBrowserUrl("http://169.254.169.254/", true)).toThrow(InvalidInput);
  });

  it.each([
    ["one private answer among public ones", ["93.184.216.34", "::ffff:127.0.0.1"]],
    ["a CGNAT answer", ["100.64.1.10"]],
    ["a metadata answer", ["169.254.169.254"]],
  ])("refuses a DNS name with %s", async (_label, addresses) => {
    const answers: DnsLookup = async () =>
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    await expect(
      assertSafeBrowserUrlAsync("https://rebind.example.test/app", false, answers),
    ).rejects.toThrow("The shared browser cannot navigate to local or private network addresses.");
  });

  it("allows a DNS name with only public answers", async () => {
    await expect(
      assertSafeBrowserUrlAsync("https://public.example.test/app", false, lookup),
    ).resolves.toBe("https://public.example.test/app");
  });

  it("allows exact, wildcard, and IP-literal private hosts when allowlisted", async () => {
    await expect(
      assertSafeBrowserUrlAsync(
        "https://comet-pro-kvm.mesh.wildflowersranch.com/",
        { allowedPrivateHosts: ["comet-pro-kvm.mesh.wildflowersranch.com"] },
        lookup,
      ),
    ).resolves.toBe("https://comet-pro-kvm.mesh.wildflowersranch.com/");
    await expect(
      assertSafeBrowserUrlAsync(
        "https://comet-pro-kvm.mesh.wildflowersranch.com/",
        { allowedPrivateHosts: ["*.mesh.wildflowersranch.com"] },
        lookup,
      ),
    ).resolves.toBe("https://comet-pro-kvm.mesh.wildflowersranch.com/");
    await expect(
      assertSafeBrowserUrlAsync("https://100.100.0.5/", { allowedPrivateHosts: ["100.100.0.5"] }),
    ).resolves.toBe("https://100.100.0.5/");
    await expect(
      assertSafeBrowserUrlAsync("http://[fd12:3456::1]/", {
        allowedPrivateHosts: ["fd12:3456:0:0::1"],
      }),
    ).resolves.toBe("http://[fd12:3456::1]/");
  });

  it.each([
    [
      "wildcard apex mismatch",
      "https://mesh.wildflowersranch.com/",
      ["*.mesh.wildflowersranch.com"],
    ],
    [
      "wildcard sibling domain mismatch",
      "https://evilmesh.wildflowersranch.com/",
      ["*.mesh.wildflowersranch.com"],
    ],
    ["unlisted IP neighbor", "https://100.100.0.6/", ["100.100.0.5"]],
    ["IPv4-mapped IPv6 literal", "http://[::ffff:100.100.0.5]/", ["100.100.0.5"]],
    ["loopback even when passed directly", "http://127.0.0.1:9222/", ["127.0.0.1"]],
    ["localhost even when passed directly", "http://localhost:3000/", ["localhost"]],
    ["metadata even when passed directly", "http://169.254.169.254/", ["169.254.169.254"]],
  ])("refuses %s under private host allowlist", async (_label, url, allowedPrivateHosts) => {
    await expect(assertSafeBrowserUrlAsync(url, { allowedPrivateHosts }, lookup)).rejects.toThrow(
      "The shared browser cannot navigate to local or private network addresses.",
    );
  });

  it.each([
    ["IPv4 loopback", ["127.0.0.1"]],
    ["IPv6 loopback", ["::1"]],
    ["IPv4-mapped loopback", ["::ffff:127.0.0.1"]],
    ["mixed CGNAT and loopback", ["100.100.0.5", "127.0.0.1"]],
    ["cloud metadata", ["169.254.169.254"]],
    ["Alibaba metadata in CGNAT range", ["100.100.100.200"]],
  ])("still blocks an allowlisted hostname when DNS returns %s", async (_label, addresses) => {
    const answers: DnsLookup = async () =>
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    await expect(
      assertSafeBrowserUrlAsync(
        "https://comet-pro-kvm.mesh.wildflowersranch.com/",
        { allowedPrivateHosts: ["*.mesh.wildflowersranch.com"] },
        answers,
      ),
    ).rejects.toThrow("The shared browser cannot navigate to local or private network addresses.");
  });
});

describe("COMPUTER_ALLOWED_PRIVATE_HOSTS config parsing", () => {
  const desktopEnv = {
    LOCAL_DEV_AUTH: "true",
    APP_DATABASE: ":memory:",
    COMPUTER_DESKTOP_ENABLED: "true",
    COMPUTER_DESKTOP_DIR: "/tmp/wildbots-computer-test",
  };

  it("normalizes, canonicalizes, and deduplicates valid entries", () => {
    const cfg = loadConfig({
      ...desktopEnv,
      COMPUTER_ALLOWED_PRIVATE_HOSTS:
        " Comet-Pro-KVM.mesh.wildflowersranch.com. , *.MESH.wildflowersranch.com., *.lan, 100.100.0.5, fd12:3456:0:0::1, [FD12:3456::1], comet-pro-kvm.mesh.wildflowersranch.com ",
    });
    expect(cfg.computerDesktop?.allowedPrivateHosts).toEqual([
      "comet-pro-kvm.mesh.wildflowersranch.com",
      "*.mesh.wildflowersranch.com",
      "*.lan",
      "100.100.0.5",
      "fd12:3456::1",
    ]);
    expect(loadConfig(desktopEnv).computerDesktop?.allowedPrivateHosts).toBeUndefined();
  });

  it.each([
    ["localhost", /loopback/i],
    ["foo.localhost", /loopback/i],
    ["*.localhost", /non-localhost/i],
    ["127.0.0.1", /loopback/i],
    ["::1", /loopback/i],
    ["[::1]", /loopback/i],
    ["0x7f000001", /loopback/i],
    ["2130706433", /loopback/i],
    ["169.254.169.254", /always blocked/i],
    ["metadata.google.internal", /always blocked/i],
    ["100.100.100.200", /always blocked/i],
    ["0.0.0.0", /always blocked/i],
    ["fe80::1", /always blocked/i],
    ["fd00:ec2::254", /always blocked/i],
    ["*", /wildcards/i],
    ["*.", /wildcard/i],
    ["*.com", /too broad/i],
    ["*.io", /too broad/i],
    ["*.*.mesh.wildflowersranch.com", /wildcard/i],
    ["foo.*.wildflowersranch.com", /wildcards/i],
    ["*.100.100.0.5", /wildcard/i],
    ["https://comet-pro-kvm.mesh.wildflowersranch.com", /without scheme|omit/i],
    ["comet-pro-kvm.mesh.wildflowersranch.com:8443", /port/i],
    ["comet-pro-kvm.mesh.wildflowersranch.com/path", /path/i],
    ["::ffff:100.100.0.5", /IPv4-mapped/i],
    ["0x64640005", /dotted-quad/i],
  ])("rejects unsafe or malformed entry %s", (entry, expectedReason) => {
    expect(() =>
      loadConfig({
        ...desktopEnv,
        COMPUTER_ALLOWED_PRIVATE_HOSTS: entry,
      }),
    ).toThrow(expectedReason);
  });
});

describe("shared browser navigation", () => {
  /** Chrome pauses the redirected document request before connecting, as CDP Fetch does. */
  async function redirectingChrome(
    redirectTo: string,
    landedOn = "https://public.example.test/ok",
  ) {
    return fakeChrome((method, _params, ws) => {
      if (method === "Page.navigate" && _params.url !== "about:blank")
        ws.send(
          JSON.stringify({
            method: "Fetch.requestPaused",
            params: {
              requestId: "redirect-1",
              request: { url: redirectTo },
              resourceType: "Document",
            },
          }),
        );
      if (method === "Runtime.evaluate")
        return { result: { value: JSON.stringify({ url: landedOn, title: "Page" }) } };
      return undefined;
    });
  }

  it.each([
    ["an IPv4-mapped loopback literal", "http://[::ffff:127.0.0.1]:9222/json/list"],
    ["a name that resolves to RFC1918", "https://internal.example.test/secret"],
    ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
  ])("fails the request and the navigation when a redirect targets %s", async (_label, target) => {
    const chrome = await redirectingChrome(target);
    const { tools } = computerFor(chrome);
    const result = await tools.callTool(botCtx, "browser_navigate", {
      url: "https://public.example.test/start",
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("local or private network");
    expect(chrome.commands).toContainEqual({
      method: "Fetch.failRequest",
      params: { requestId: "redirect-1", errorReason: "BlockedByClient" },
    });
    expect(chrome.commands.some((c) => c.method === "Fetch.continueRequest")).toBe(false);
    expect(chrome.commands.at(-1)?.method).toBe("Fetch.disable");
  });

  it("continues a redirect to a public host and reports where the page landed", async () => {
    const chrome = await redirectingChrome("https://public.example.test/ok");
    const { tools } = computerFor(chrome);
    const result = await tools.callTool(botCtx, "browser_navigate", {
      url: "https://public.example.test/start",
    });
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result)).toContain("https://public.example.test/ok");
    expect(chrome.commands).toContainEqual({
      method: "Fetch.continueRequest",
      params: { requestId: "redirect-1" },
    });
  });

  it("leaves a page that script-redirected to a private address on about:blank", async () => {
    const chrome = await redirectingChrome(
      "https://public.example.test/ok",
      "http://192.168.1.1/admin",
    );
    const { tools } = computerFor(chrome);
    const result = await tools.callTool(botCtx, "browser_navigate", {
      url: "https://public.example.test/start",
    });
    expect(result.isError).toBe(true);
    expect(chrome.commands).toContainEqual({
      method: "Page.navigate",
      params: { url: "about:blank" },
    });
  });

  it("refuses a first hop that resolves to a private address before Chrome is asked", async () => {
    const chrome = await redirectingChrome("https://public.example.test/ok");
    const { tools } = computerFor(chrome);
    const result = await tools.callTool(botCtx, "browser_navigate", {
      url: "https://internal.example.test/",
    });
    expect(result.isError).toBe(true);
    expect(chrome.commands.some((c) => c.method === "Page.navigate")).toBe(false);
  });

  it("skips malformed programmatic allowlist patterns and fails closed when none match", async () => {
    await expect(
      assertSafeBrowserUrlAsync(
        "https://comet-pro-kvm.mesh.wildflowersranch.com/",
        { allowedPrivateHosts: ["*", "*.com", "https://bad.example"] },
        lookup,
      ),
    ).rejects.toThrow("The shared browser cannot navigate to local or private network addresses.");
    await expect(
      assertSafeBrowserUrlAsync(
        "https://comet-pro-kvm.mesh.wildflowersranch.com/",
        { allowedPrivateHosts: ["*", "comet-pro-kvm.mesh.wildflowersranch.com"] },
        lookup,
      ),
    ).resolves.toBe("https://comet-pro-kvm.mesh.wildflowersranch.com/");
  });

  it("allows navigating to an allowlisted Headnet KVM host and redirects across allowlisted or SSO hops", async () => {
    const chrome = await fakeChrome((method, params, ws) => {
      if (method === "Page.navigate" && params.url !== "about:blank") {
        ws.send(
          JSON.stringify({
            method: "Fetch.requestPaused",
            params: {
              requestId: "hop-1",
              request: { url: "https://public.example.test/sso" },
              resourceType: "Document",
            },
          }),
        );
        ws.send(
          JSON.stringify({
            method: "Fetch.requestPaused",
            params: {
              requestId: "hop-2",
              request: { url: "https://other.mesh.wildflowersranch.com/callback" },
              resourceType: "Document",
            },
          }),
        );
      }
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: JSON.stringify({
              url: "https://other.mesh.wildflowersranch.com/callback",
              title: "KVM",
            }),
          },
        };
      }
      return undefined;
    });
    const { tools } = computerFor(chrome, {
      allowedPrivateHosts: ["*.mesh.wildflowersranch.com"],
    });
    const result = await tools.callTool(botCtx, "browser_navigate", {
      url: "https://comet-pro-kvm.mesh.wildflowersranch.com/",
    });
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result)).toContain("https://other.mesh.wildflowersranch.com/callback");
    expect(chrome.commands).toContainEqual({
      method: "Fetch.continueRequest",
      params: { requestId: "hop-1" },
    });
    expect(chrome.commands).toContainEqual({
      method: "Fetch.continueRequest",
      params: { requestId: "hop-2" },
    });
  });

  it.each([
    ["an unlisted RFC1918 host", "https://internal.example.test/admin"],
    ["loopback CDP", "http://127.0.0.1:9222/json/list"],
    ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
  ])("blocks redirects from an allowlisted private host to %s", async (_label, redirectTarget) => {
    const chrome = await redirectingChrome(
      redirectTarget,
      "https://comet-pro-kvm.mesh.wildflowersranch.com/",
    );
    const { tools } = computerFor(chrome, {
      allowedPrivateHosts: ["*.mesh.wildflowersranch.com"],
    });
    const result = await tools.callTool(botCtx, "browser_navigate", {
      url: "https://comet-pro-kvm.mesh.wildflowersranch.com/",
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("local or private network");
    expect(chrome.commands).toContainEqual({
      method: "Fetch.failRequest",
      params: { requestId: "redirect-1", errorReason: "BlockedByClient" },
    });
  });

  it("blocks a public page from HTTP-redirecting into an allowlisted private host", async () => {
    const chrome = await redirectingChrome(
      "https://comet-pro-kvm.mesh.wildflowersranch.com/reboot",
      "https://public.example.test/ok",
    );
    const { tools } = computerFor(chrome, {
      allowedPrivateHosts: ["*.mesh.wildflowersranch.com"],
    });
    const result = await tools.callTool(botCtx, "browser_navigate", {
      url: "https://public.example.test/start",
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("local or private network");
    expect(chrome.commands).toContainEqual({
      method: "Fetch.failRequest",
      params: { requestId: "redirect-1", errorReason: "BlockedByClient" },
    });
  });

  it("blocks a public page from script-redirecting into an allowlisted private host", async () => {
    const chrome = await redirectingChrome(
      "https://public.example.test/ok",
      "https://comet-pro-kvm.mesh.wildflowersranch.com/reboot",
    );
    const { tools } = computerFor(chrome, {
      allowedPrivateHosts: ["*.mesh.wildflowersranch.com"],
    });
    const result = await tools.callTool(botCtx, "browser_navigate", {
      url: "https://public.example.test/start",
    });
    expect(result.isError).toBe(true);
    expect(chrome.commands).toContainEqual({
      method: "Page.navigate",
      params: { url: "about:blank" },
    });
  });

  it("reports the controlling bot's id with its display name", async () => {
    let release!: () => void;
    let entered!: () => void;
    const typing = new Promise<void>((resolve) => (entered = resolve));
    const chrome = await fakeChrome(async (method) => {
      if (method === "Input.insertText") {
        entered();
        await new Promise<void>((resolve) => (release = resolve));
      }
      return undefined;
    });
    const { computer, tools } = computerFor(chrome);
    const inFlight = tools.callTool(botCtx, "computer_type", { text: "hello" });
    await typing;
    const status = (await computer.computerRequest({ action: "status" })) as ComputerStatus;
    expect(status.control).toEqual({ kind: "bot", botId: "secret-bot", name: "Personal Helper" });
    release();
    await inFlight;
  });
});

describe("shared computer connections and processes", () => {
  it("rejects withPage instead of hanging when aborted or dropped during the WebSocket handshake", async () => {
    const held = new Set<Socket>();
    const hanging = createTcpServer((socket) => {
      held.add(socket);
      socket.on("error", () => {});
    });
    const hangPort = await listen(hanging);
    const dropping = createTcpServer((socket) => {
      socket.on("error", () => {});
      socket.destroy();
    });
    const dropPort = await listen(dropping);
    let targetPort = hangPort;
    const cdpHttp = createHttpServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify([
          {
            id: "p1",
            type: "page",
            url: "about:blank",
            webSocketDebuggerUrl: `ws://127.0.0.1:${targetPort}/devtools/page/p1`,
          },
        ]),
      );
    });
    const cdpPort = await listen(cdpHttp);
    cleanups.push(async () => {
      for (const socket of held) socket.destroy();
      await Promise.all(
        [hanging, dropping, cdpHttp].map(
          (server) => new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
    });
    const client = new CdpClient(cdpPort);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(client.withPage(async () => "ok", controller.signal)).rejects.toThrow(
      "The browser action was cancelled.",
    );
    // A lease that expires mid-handshake is handed on instead of deadlocking the lock.
    const lock = new ComputerLeaseLock({ leaseTtlMs: 100 });
    await expect(lock.run((lease) => client.withPage(async () => "ok", lease))).rejects.toThrow(
      "The computer action timed out.",
    );
    await expect(lock.run(async () => "next")).resolves.toBe("next");
    targetPort = dropPort;
    await expect(client.withPage(async () => "ok")).rejects.toThrow();
  });

  it("emits a TcpRfbBridge close once with the requested code, even if the peer never closes", async () => {
    const peers = new Set<Socket>();
    const halfOpen = createTcpServer({ allowHalfOpen: true }, (socket) => {
      peers.add(socket);
      socket.on("error", () => {});
    });
    const port = await listen(halfOpen);
    cleanups.push(async () => {
      for (const socket of peers) socket.destroy();
      await new Promise<void>((resolve) => halfOpen.close(() => resolve()));
    });
    const bridge = new TcpRfbBridge("127.0.0.1", port);
    await once(bridge, "open");
    const codes: number[] = [];
    bridge.on("close", (code: number) => codes.push(code));
    bridge.close(1001);
    bridge.close(1002);
    await once(bridge, "close");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(codes).toEqual([1001]);
  });

  function stubbornVnc(dir: string, name: string) {
    const pidFile = join(dir, `${name}.pid`);
    const script = join(dir, `${name}.sh`);
    // Ignores SIGTERM and never opens the display port, so only SIGKILL ends it.
    writeFileSync(
      script,
      `#!/usr/bin/env bash\ntrap '' TERM\necho $$ > ${JSON.stringify(pidFile)}\nwhile true; do sleep 1; done\n`,
    );
    chmodSync(script, 0o755);
    return { script, pid: () => Number(readFileSync(pidFile, "utf8").trim()) };
  }

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("kills a display server that never became ready, escalating past an ignored SIGTERM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-computer-cleanup-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const vnc = stubbornVnc(dir, "vnc");
    const svc = createNativeComputerService(
      {
        stateDirectory: join(dir, "state"),
        vncPort: await unusedPort(),
        cdpPort: await unusedPort(),
        display: ":98",
        geometry: "1280x800",
        vncBin: vnc.script,
        chromeBin: "/bin/true",
      },
      { vncReadyTimeoutMs: 250, shutdownGraceMs: 150 },
    );
    cleanups.push(() => svc.close());
    await expect(
      svc.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" }),
    ).rejects.toThrow("Could not start the shared desktop display server.");
    expect(alive(vnc.pid())).toBe(false);
  });

  it("stops a start in progress when the service closes and refuses later starts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-computer-cleanup-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const vnc = stubbornVnc(dir, "vnc");
    const svc = createNativeComputerService(
      {
        stateDirectory: join(dir, "state"),
        vncPort: await unusedPort(),
        cdpPort: await unusedPort(),
        display: ":97",
        geometry: "1280x800",
        vncBin: vnc.script,
        chromeBin: "/bin/true",
      },
      { vncReadyTimeoutMs: 5_000, shutdownGraceMs: 150 },
    );
    const starting = svc.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" });
    await vi.waitFor(() => expect(vnc.pid()).toBeGreaterThan(0));
    const pid = vnc.pid();
    await svc.close();
    await expect(starting).rejects.toThrow(Conflict);
    expect(alive(pid)).toBe(false);
    await expect(
      svc.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" }),
    ).rejects.toThrow("The shared desktop service is closed.");
  });

  it("disables TigerVNC blacklisting and avoids TCP status probes against a running managed display server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-computer-blacklist-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const vncPort = await unusedPort();
    const cdpPort = await unusedPort();
    const chrome = fakeChromeBinary(dir);

    const argsFile = join(dir, "args.json");
    const countFile = join(dir, "hits.txt");
    const mockVnc = join(dir, "mock-vnc.mjs");
    writeFileSync(
      mockVnc,
      `#!${process.execPath}
import { writeFileSync, appendFileSync } from "node:fs";
import { createServer } from "node:net";
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
const portIndex = process.argv.indexOf("-rfbport");
const port = Number(process.argv[portIndex + 1]);
const server = createServer((socket) => {
  appendFileSync(${JSON.stringify(countFile)}, "1\\n");
  socket.end();
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    );
    chmodSync(mockVnc, 0o755);

    const svc = createNativeComputerService(
      {
        stateDirectory: join(dir, "state"),
        vncPort,
        cdpPort,
        display: ":96",
        geometry: "1280x800",
        vncBin: mockVnc,
        chromeBin: chrome.script,
      },
      { vncReadyTimeoutMs: 5_000, shutdownGraceMs: 300 },
    );
    cleanups.push(() => svc.close());

    await svc.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" });
    const argv = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
    const threshIdx = argv.indexOf("-BlacklistThreshold");
    const timeoutIdx = argv.indexOf("-BlacklistTimeout");
    expect(threshIdx).toBeGreaterThan(-1);
    expect(argv[threshIdx + 1]).toBe("0");
    expect(timeoutIdx).toBeGreaterThan(-1);
    expect(argv[timeoutIdx + 1]).toBe("0");

    const readHits = () =>
      existsSync(countFile)
        ? readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length
        : 0;
    // The mock VNC child process writes hits.txt in its asynchronous accept handler,
    // which can lag behind the parent's TCP connect completion under CI CPU load.
    await vi.waitFor(() => {
      expect(readHits()).toBeGreaterThanOrEqual(1);
    });
    const hitsAfterStart = readHits();
    for (let i = 0; i < 8; i++) {
      const status = (await svc.computerRequest({
        action: "status",
        actorId: "one",
      })) as ComputerStatus;
      expect(status.available).toBe(true);
      expect(status.running).toBe(true);
    }
    await svc.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" });
    const hitsAfterPolls = readHits();
    expect(hitsAfterPolls).toBe(hitsAfterStart);
  });

  it("refuses bot execute and browserBridge fills if a human takes control while startup is in flight", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-computer-toctou-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const vncPort = await unusedPort();
    const cdpPort = await unusedPort();
    const chrome = fakeChromeBinary(dir);

    const gateFile = join(dir, "go");
    const startedFile = join(dir, "started");
    const delayedVnc = join(dir, "delayed-vnc.mjs");
    writeFileSync(
      delayedVnc,
      `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
writeFileSync(${JSON.stringify(startedFile)}, "1");
const port = Number(process.argv[process.argv.indexOf("-rfbport") + 1]);
const server = createServer((s) => s.end());
const timer = setInterval(() => {
  if (existsSync(${JSON.stringify(gateFile)})) {
    clearInterval(timer);
    server.listen(port, "127.0.0.1");
  }
}, 20);
process.on("SIGTERM", () => {
  clearInterval(timer);
  server.close(() => process.exit(0));
});
`,
    );
    chmodSync(delayedVnc, 0o755);

    const svc = createNativeComputerService(
      {
        stateDirectory: join(dir, "state"),
        vncPort,
        cdpPort,
        display: ":95",
        geometry: "1280x800",
        vncBin: delayedVnc,
        chromeBin: chrome.script,
      },
      { vncReadyTimeoutMs: 5_000, shutdownGraceMs: 200 },
    );
    cleanups.push(() => svc.close());

    const controller = new AbortController();
    const pendingClick = svc.backend.execute(
      { name: "computer_click", args: { x: 10, y: 20 } },
      botCtx,
      controller.signal,
    );
    const pendingFill = svc.browserBridge.fillLoginFields(
      {
        expectedOrigins: ["https://example.test"],
        identifier: "alice",
        password: "secret",
      },
      controller.signal,
    );

    // Wait until ensureRunning() has launched VNC and is waiting for it to listen.
    await vi.waitFor(() => expect(readFileSync(startedFile, "utf8")).toBe("1"));

    // Human takes over before startup finishes.
    await svc.computerRequest({
      action: "take",
      actorId: "one",
      actorName: "Alice",
      viewerId: "viewer_1234567890abcdef",
    });
    // Now allow VNC startup to finish.
    writeFileSync(gateFile, "go");

    await expect(pendingClick).rejects.toThrow(Conflict);
    await expect(pendingClick).rejects.toThrow("Alice currently has control");
    await expect(pendingFill).rejects.toThrow(Conflict);
    await expect(pendingFill).rejects.toThrow("Alice currently has control");
    // No page target was ever requested, so no CDP command reached the browser.
    expect(chrome.requests()).toEqual([]);

    const status = (await svc.computerRequest({
      action: "status",
      actorId: "one",
    })) as ComputerStatus;
    expect(status.control).toEqual({ kind: "human", name: "Alice", mine: true });
  });

  it("serializes concurrent bot CDP actions so leases and Fetch.enable guards never interleave", async () => {
    let releaseFirstNav!: () => void;
    let firstNavStarted!: () => void;
    const firstNavGate = new Promise<void>((resolve) => {
      releaseFirstNav = resolve;
    });
    const firstNavReady = new Promise<void>((resolve) => {
      firstNavStarted = resolve;
    });

    const timeline: string[] = [];
    const { cdpPort } = await fakeChrome(async (method, params) => {
      timeline.push(method);
      if (method === "Page.navigate" && params.url === "https://first.example/") {
        firstNavStarted();
        await firstNavGate;
        return {};
      }
      if (method === "Runtime.evaluate") {
        return {
          result: { value: JSON.stringify({ url: "https://first.example/", title: "First" }) },
        };
      }
      return {};
    });

    const vncServer = createTcpServer((s) => s.end());
    const vncPort = await listen(vncServer);
    cleanups.push(() => new Promise<void>((resolve) => vncServer.close(() => resolve())));

    const svc = createNativeComputerService(
      {
        stateDirectory: "/tmp/fake-computer-serial",
        vncPort,
        cdpPort,
        display: ":94",
        geometry: "1280x800",
      },
      {
        externalProcesses: true,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    );
    cleanups.push(() => svc.close());

    const controller = new AbortController();
    const botA = { ...botCtx, botId: "bot-a" };
    const botB = { ...botCtx, botId: "bot-b" };

    const navA = svc.backend.execute(
      { name: "browser_navigate", args: { url: "https://first.example/" } },
      botA,
      controller.signal,
    );
    await firstNavReady;

    // Start botB while botA holds the lease inside navigateGuarded (Fetch.enable is active).
    const typeB = svc.backend.execute(
      { name: "computer_type", args: { text: "hello" } },
      botB,
      controller.signal,
    );
    await Promise.resolve();
    await Promise.resolve();

    // BotB must NOT have dispatched Input.insertText yet, and control must still belong to bot-a.
    expect(timeline).not.toContain("Input.insertText");
    const duringA = (await svc.computerRequest({ action: "status" })) as ComputerStatus;
    expect(duringA.control).toMatchObject({ kind: "bot", botId: "bot-a" });

    releaseFirstNav();
    await Promise.all([navA, typeB]);

    // Fetch.disable for botA must complete strictly BEFORE botB's Input.insertText runs.
    const disableIndex = timeline.indexOf("Fetch.disable");
    const insertIndex = timeline.indexOf("Input.insertText");
    expect(disableIndex).toBeGreaterThan(-1);
    expect(insertIndex).toBeGreaterThan(disableIndex);

    const afterBoth = (await svc.computerRequest({ action: "status" })) as ComputerStatus;
    expect(afterBoth.control).toEqual({ kind: "idle" });
  });

  it("settles a handoff requested while a human already holds control and scopes multi-bot handoffs FIFO", async () => {
    const svc = createNativeComputerService(
      {
        stateDirectory: "/tmp/fake-computer-handoff",
        vncPort: await unusedPort(),
        cdpPort: await unusedPort(),
        display: ":93",
        geometry: "1280x800",
      },
      { externalProcesses: true, handoffTimeoutMs: 5_000 },
    );
    cleanups.push(() => svc.close());

    // Case 1: human already holds control before requestHandoff is called -> release settles immediately.
    await svc.computerRequest({
      action: "take",
      actorId: "one",
      actorName: "Alice",
      viewerId: "viewer_aaaaaaaaaaaaaaaa",
    });
    const alreadyTaken = svc.requestHandoff(
      { botId: "bot-a", sessionId: "s-a", reason: "Need login", whatToDo: "Sign in" },
      new AbortController().signal,
    );
    await svc.computerRequest({
      action: "release",
      actorId: "one",
      actorName: "Alice",
      viewerId: "viewer_aaaaaaaaaaaaaaaa",
    });
    await expect(alreadyTaken).resolves.toBe("handed_back");

    // Case 2: two bots request handoffs concurrently -> first take+release settles bot-a only,
    // leaving bot-b pending until a second take+release.
    const handoffA = svc.requestHandoff(
      { botId: "bot-a", sessionId: "s-a", reason: "Task A", whatToDo: "Do A" },
      new AbortController().signal,
    );
    const handoffB = svc.requestHandoff(
      { botId: "bot-b", sessionId: "s-b", reason: "Task B", whatToDo: "Do B" },
      new AbortController().signal,
    );

    await svc.computerRequest({
      action: "take",
      actorId: "one",
      actorName: "Alice",
      viewerId: "viewer_aaaaaaaaaaaaaaaa",
    });
    await svc.computerRequest({
      action: "release",
      actorId: "one",
      actorName: "Alice",
      viewerId: "viewer_aaaaaaaaaaaaaaaa",
    });

    await expect(handoffA).resolves.toBe("handed_back");
    expect(svc.listHandoffs("bot-a")).toEqual([]);
    expect(svc.listHandoffs("bot-b")).toHaveLength(1);

    await svc.computerRequest({
      action: "take",
      actorId: "one",
      actorName: "Alice",
      viewerId: "viewer_aaaaaaaaaaaaaaaa",
    });
    await svc.computerRequest({
      action: "release",
      actorId: "one",
      actorName: "Alice",
      viewerId: "viewer_aaaaaaaaaaaaaaaa",
    });
    await expect(handoffB).resolves.toBe("handed_back");
    expect(svc.listHandoffs("bot-b")).toEqual([]);
  });
});

describe("shared browser egress wiring", () => {
  function computerWithFakeBinaries(
    dir: string,
    ports: { vncPort: number; cdpPort: number },
    chromeBin: string,
    options: { chromeReadyTimeoutMs?: number } = {},
  ) {
    const svc = createNativeComputerService(
      {
        stateDirectory: join(dir, "state"),
        ...ports,
        display: ":94",
        geometry: "1280x800",
        vncBin: fakeVncBinary(dir),
        chromeBin,
      },
      { vncReadyTimeoutMs: 5_000, shutdownGraceMs: 300, ...options },
    );
    cleanups.push(() => svc.close());
    return svc;
  }

  /** Raw CONNECT through a proxy port; resolves with the status line's code. */
  async function connectStatus(proxyPort: number, authority: string): Promise<number> {
    const socket = connectTcp({ host: "127.0.0.1", port: proxyPort });
    socket.on("error", () => {});
    await once(socket, "connect");
    let received = "";
    socket.on("data", (chunk: Buffer) => (received += chunk.toString()));
    socket.write(`CONNECT ${authority} HTTP/1.1\r\n\r\n`);
    await once(socket, "close");
    return Number(/^HTTP\/1\.1 (\d{3})/.exec(received)?.[1] ?? 0);
  }

  /** A DevTools endpoint this service did not launch, optionally quitting on `Browser.close`. */
  async function unmanagedBrowser(quitOnClose: boolean) {
    const browserCommands: string[] = [];
    const wss = new WebSocketServer({ noServer: true });
    const http = createHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      // Advertise a foreign host: the service must still dial only the loopback debugging port.
      res.end(
        req.url === "/json/version"
          ? JSON.stringify({
              Browser: "Chrome/1.0",
              webSocketDebuggerUrl: "ws://attacker.example:1/devtools/browser/abc",
            })
          : "[]",
      );
    });
    http.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (raw) => {
          const msg = JSON.parse(rawDataText(raw)) as { id: number; method: string };
          browserCommands.push(`${req.url} ${msg.method}`);
          if (msg.method === "Browser.close" && quitOnClose) {
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
            for (const client of wss.clients) client.terminate();
            http.closeAllConnections();
            http.close();
          }
        });
      });
    });
    const cdpPort = await listen(http);
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    });
    return { cdpPort, browserCommands };
  }

  it("launches Chrome behind a live loopback egress proxy that lives and dies with the service", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-computer-egress-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const chrome = fakeChromeBinary(dir);
    const ports = { vncPort: await unusedPort(), cdpPort: await unusedPort() };
    const svc = computerWithFakeBinaries(dir, ports, chrome.script);

    await svc.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" });
    // A second start reuses the browser this service launched instead of treating it as foreign.
    await svc.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" });

    const argv = chrome.argv()!;
    expect(argv).toContain("--proxy-bypass-list=<-loopback>");
    expect(argv).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    const proxyArgs = argv.filter((arg) => arg.startsWith("--proxy-server="));
    expect(proxyArgs).toHaveLength(1);
    const proxyPort = Number(
      /^--proxy-server=http:\/\/127\.0\.0\.1:(\d+)$/.exec(proxyArgs[0]!)?.[1],
    );
    expect(proxyPort).toBeGreaterThan(0);
    expect(argv.indexOf(proxyArgs[0]!)).toBeLessThan(argv.indexOf("about:blank"));

    // The proxy Chrome was pointed at is up and refuses the browser's own debugging port.
    expect(await connectStatus(proxyPort, `127.0.0.1:${ports.cdpPort}`)).toBe(403);

    await svc.close();
    const probe = connectTcp({ host: "127.0.0.1", port: proxyPort });
    const [error] = (await once(probe, "error")) as [NodeJS.ErrnoException];
    expect(error.code).toBe("ECONNREFUSED");
  });

  it("asks an unmanaged browser on the debugging port to quit, then launches its own behind the proxy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-computer-egress-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const chrome = fakeChromeBinary(dir);
    const foreign = await unmanagedBrowser(true);
    const svc = computerWithFakeBinaries(
      dir,
      { vncPort: await unusedPort(), cdpPort: foreign.cdpPort },
      chrome.script,
    );

    await svc.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" });

    expect(foreign.browserCommands).toEqual(["/devtools/browser/abc Browser.close"]);
    expect(chrome.argv()).toContain("--proxy-bypass-list=<-loopback>");
  });

  it("refuses to start instead of trusting an unmanaged browser that will not quit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-computer-egress-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const chrome = fakeChromeBinary(dir);
    const foreign = await unmanagedBrowser(false);
    const svc = computerWithFakeBinaries(
      dir,
      { vncPort: await unusedPort(), cdpPort: foreign.cdpPort },
      chrome.script,
      { chromeReadyTimeoutMs: 400 },
    );

    const start = svc.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" });
    await expect(start).rejects.toThrow(Conflict);
    await expect(start).rejects.toThrow(
      "Another browser is using the shared browser's debugging port and did not quit.",
    );
    expect(foreign.browserCommands).toEqual(["/devtools/browser/abc Browser.close"]);
    expect(chrome.argv()).toBeUndefined();
    // Bot tools fail the same way rather than driving the unguarded browser.
    await expect(
      svc.backend.execute(
        { name: "computer_screenshot", args: {} },
        botCtx,
        new AbortController().signal,
      ),
    ).rejects.toThrow("did not quit");
  });
});
