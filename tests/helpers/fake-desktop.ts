import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { CdpPipe } from "../../src/server/harness/cdp-client.js";
import { vncSocketPath } from "../../src/server/harness/native-computer.js";

/** A short path: a Unix socket's cannot exceed 107 bytes. */
export const desktopDirectory = () => mkdtempSync(join(tmpdir(), "wb-"));

export type CdpCommand = { method: string; params: Record<string, unknown> };
type CdpRequest = CdpCommand & { id: number; sessionId?: string };
type Emit = (method: string, params: Record<string, unknown>) => void;
type Answer = Record<string, unknown> | undefined;

export type FakeTab = { targetId: string; type: string; url: string };

/**
 * The browser end of a DevTools pipe. `onCommand` answers each command sent to a tab (undefined
 * means `{}`), and those are what `commands` records. Finding and attaching tabs is handled here
 * and recorded in `browserCommands`.
 */
export function fakeBrowser(
  onCommand: (
    method: string,
    params: Record<string, unknown>,
    emit: Emit,
    sessionId: string,
  ) => Answer | Promise<Answer> = () => undefined,
  { tabs = [{ targetId: "page-1", type: "page", url: "about:blank" }] as FakeTab[] } = {},
) {
  const toBrowser = new PassThrough();
  const fromBrowser = new PassThrough();
  const commands: CdpCommand[] = [];
  const browserCommands: CdpCommand[] = [];
  const sessions = new Map<string, string>();
  let attached = 0;
  const write = (message: unknown) => {
    if (!fromBrowser.destroyed && !fromBrowser.writableEnded)
      fromBrowser.write(`${JSON.stringify(message)}\0`);
  };

  async function answer({ id, method, params, sessionId }: CdpRequest) {
    if (!sessionId) {
      browserCommands.push({ method, params });
      let result: Record<string, unknown> = {};
      if (method === "Target.getTargets") result = { targetInfos: tabs };
      if (method === "Target.createTarget") result = { targetId: "new-page" };
      if (method === "Target.attachToTarget") {
        const session = `session-${++attached}`;
        sessions.set(session, String(params.targetId));
        result = { sessionId: session };
      }
      return write({ id, result });
    }
    commands.push({ method, params });
    const emit: Emit = (event, eventParams) =>
      write({ method: event, params: eventParams, sessionId });
    write({ id, sessionId, result: (await onCommand(method, params, emit, sessionId)) ?? {} });
  }

  let buffered = "";
  toBrowser.setEncoding("utf8");
  toBrowser.on("data", (chunk: string) => {
    buffered += chunk;
    for (let end = buffered.indexOf("\0"); end !== -1; end = buffered.indexOf("\0")) {
      const request = JSON.parse(buffered.slice(0, end)) as CdpRequest;
      buffered = buffered.slice(end + 1);
      void answer(request);
    }
  });

  return {
    pipe: new CdpPipe(toBrowser, fromBrowser),
    commands,
    browserCommands,
    /** The tab a session is attached to. */
    tabOf: (sessionId: string) => sessions.get(sessionId),
    emit: (method: string, params: Record<string, unknown>) => write({ method, params }),
    /** What the pipe reads when the browser process dies. */
    crash: () => fromBrowser.end(),
    /** Raw bytes from the browser, for framing tests. */
    write: (bytes: string | Buffer) => fromBrowser.write(bytes),
  };
}

/** The display server's end of the VNC socket in `stateDirectory`. */
export async function fakeVncServer(
  stateDirectory: string,
  onConnection: (socket: Socket) => void = () => {},
  { allowHalfOpen = false } = {},
) {
  mkdirSync(stateDirectory, { recursive: true });
  const peers = new Set<Socket>();
  const server = createServer({ allowHalfOpen }, (socket) => {
    peers.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => peers.delete(socket));
    onConnection(socket);
  });
  server.listen(vncSocketPath(stateDirectory));
  await once(server, "listening");
  return {
    path: vncSocketPath(stateDirectory),
    close: async () => {
      for (const socket of peers) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A running desktop the service did not start: `externalProcesses` plus its configuration. */
export async function fakeDesktop(
  onCommand?: Parameters<typeof fakeBrowser>[0],
  { onDisplay, tabs }: { onDisplay?: (socket: Socket) => void; tabs?: FakeTab[] } = {},
) {
  const stateDirectory = desktopDirectory();
  const vnc = await fakeVncServer(stateDirectory, onDisplay);
  const browser = fakeBrowser(onCommand, tabs ? { tabs } : {});
  return {
    browser,
    config: { stateDirectory, display: ":99", geometry: "1280x800", chromeSandbox: true },
    external: { browser: browser.pipe },
    close: async () => {
      browser.pipe.close();
      await vnc.close();
      rmSync(stateDirectory, { recursive: true, force: true });
    },
  };
}

/**
 * Executable stand-in for Chrome: records its argv and answers DevTools on fds 3 and 4, logging
 * every command but the readiness check. With `--remote-debugging-port`, the sandbox
 * check, it only says it is up.
 */
export function fakeChromeBinary(dir: string) {
  const argsFile = join(dir, "chrome-args.json");
  const requestsFile = join(dir, "chrome-requests.txt");
  const pidFile = join(dir, "chrome-pid");
  const script = join(dir, "fake-chrome.mjs");
  // Always Node, also when the tests run on Bun: a Bun child cannot read fds 3 and 4 as sockets, and
  // the real Chrome is not a Bun program.
  const node = process.versions.bun ? "/usr/bin/env node" : process.execPath;
  writeFileSync(
    script,
    `#!${node}
import { appendFileSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
const args = process.argv.slice(2);
if (args.includes("--remote-debugging-port=0")) {
  process.stderr.write("\\nDevTools listening on ws://127.0.0.1:1/devtools/browser/x\\n", () => process.exit(0));
  await new Promise(() => {});
}
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const input = new Socket({ fd: 3, readable: true, writable: false });
const output = new Socket({ fd: 4, readable: false, writable: true });
let buffered = "";
input.on("data", (chunk) => {
  buffered += chunk;
  for (let end = buffered.indexOf("\\0"); end !== -1; end = buffered.indexOf("\\0")) {
    const { id, method } = JSON.parse(buffered.slice(0, end));
    buffered = buffered.slice(end + 1);
    if (method !== "Browser.getVersion") appendFileSync(${JSON.stringify(requestsFile)}, method + "\\n");
    output.write(JSON.stringify({ id, result: {} }) + "\\0");
  }
});
input.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
// Closes its end of the DevTools pipe and carries on running.
process.on("SIGUSR2", () => {
  input.removeAllListeners("end");
  output.destroy();
  setInterval(() => {}, 1_000);
});
`,
  );
  chmodSync(script, 0o755);
  return {
    script,
    pid: () => Number(readFileSync(pidFile, "utf8")),
    argv: () =>
      existsSync(argsFile) ? (JSON.parse(readFileSync(argsFile, "utf8")) as string[]) : undefined,
    requests: () =>
      existsSync(requestsFile)
        ? readFileSync(requestsFile, "utf8").split("\n").filter(Boolean)
        : [],
  };
}

/** Executable stand-in for Xtigervnc that records its argv and listens on `-rfbunixpath`. */
export function fakeVncBinary(dir: string) {
  const script = join(dir, "fake-vnc.mjs");
  const argsFile = join(dir, "vnc-args.json");
  writeFileSync(
    script,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
const path = process.argv[process.argv.indexOf("-rfbunixpath") + 1];
createServer((socket) => socket.end()).listen(path);
process.on("SIGTERM", () => process.exit(0));
`,
  );
  chmodSync(script, 0o755);
  return { script, argv: () => JSON.parse(readFileSync(argsFile, "utf8")) as string[] };
}
