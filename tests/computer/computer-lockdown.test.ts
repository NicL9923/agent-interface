// @vitest-environment node
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain ESM tool script without .d.ts
import * as tool from "../../.agents/tools/chrome-sandbox-profile.mjs";
import { loadConfig } from "../../src/server/config.js";
import {
  chromeSandbox,
  probeChromeSandbox,
  sandboxBlockedMessage,
  type SandboxProbe,
} from "../../src/server/harness/chrome-sandbox.js";
import {
  CdpClient,
  CdpPipe,
  createNativeComputerService,
} from "../../src/server/harness/native-computer.js";
import { RfbInputFilter } from "../../src/server/harness/rfb-input.js";
import { HealthMonitor } from "../../src/server/health.js";
import { Store } from "../../src/server/store.js";
import type { BackgroundWorker } from "../../src/server/notifications.js";
import type { ComputerAttachment, ComputerStatus } from "../../src/shared/computer.js";
import {
  desktopDirectory,
  fakeBrowser,
  fakeChromeBinary,
  fakeDesktop,
  fakeVncBinary,
  type FakeTab,
} from "../helpers/fake-desktop.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function directory() {
  const dir = desktopDirectory();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A service that spawns stand-ins for Xtigervnc and Chrome, as production spawns the real ones. */
function spawnedDesktop(
  options: { chromeSandbox?: boolean; probe?: () => Promise<SandboxProbe> } = {},
) {
  const dir = directory();
  const chrome = fakeChromeBinary(dir);
  const vnc = fakeVncBinary(dir);
  const probe = vi.fn(options.probe ?? (async (): Promise<SandboxProbe> => ({ state: "works" })));
  const service = createNativeComputerService(
    {
      stateDirectory: join(dir, "state"),
      chromeSandbox: options.chromeSandbox ?? true,
      display: ":91",
      geometry: "1280x800",
      vncBin: vnc.script,
      chromeBin: chrome.script,
    },
    { sandboxProbe: probe, vncReadyTimeoutMs: 5_000, shutdownGraceMs: 300 },
  );
  cleanups.push(() => service.close());
  const observe = () =>
    service.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" });
  const status = async () =>
    (await service.computerRequest({ action: "status", actorId: "one" })) as ComputerStatus;
  return { dir, chrome, vnc, probe, service, observe, status };
}

/** The value after a flag. */
const flag = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];

describe("shared desktop processes", () => {
  it("gives Chrome no debugging port and keeps its sandbox", async () => {
    const desktop = spawnedDesktop();
    await desktop.observe();
    const argv = desktop.chrome.argv()!;
    expect(argv).toContain("--remote-debugging-pipe");
    expect(argv.filter((arg) => arg.startsWith("--remote-debugging-port"))).toEqual([]);
    expect(argv).not.toContain("--no-sandbox");
    expect(desktop.probe).toHaveBeenCalledWith(desktop.chrome.script);
    await expect(desktop.status()).resolves.toMatchObject({ browserReady: true });
  });

  it("serves VNC only on an owner-only socket, behind an X cookie", async () => {
    const desktop = spawnedDesktop();
    await desktop.observe();
    const argv = desktop.vnc.argv();
    const state = join(desktop.dir, "state");
    expect(flag(argv, "-rfbport")).toBe("-1");
    expect(flag(argv, "-rfbunixpath")).toBe(join(state, "vnc.sock"));
    expect(flag(argv, "-rfbunixmode")).toBe("0600");
    const cookie = flag(argv, "-auth")!;
    // Where Chrome, whose HOME is the state directory, looks for it.
    expect(cookie).toBe(join(state, ".Xauthority"));
    expect(statSync(cookie).mode & 0o777).toBe(0o600);
    const record = readFileSync(cookie);
    expect(record.subarray(0, 4)).toEqual(Buffer.from([0xff, 0xff, 0, 0]));
    expect(record.subarray(4, 28).toString("latin1")).toBe("\0\x0291\0\x12MIT-MAGIC-COOKIE-1");
    expect(record.subarray(28, 30).readUInt16BE()).toBe(16);
    expect(record).toHaveLength(46);
  });

  it("launches without the sandbox only when the configuration says so", async () => {
    const desktop = spawnedDesktop({ chromeSandbox: false });
    await desktop.observe();
    expect(desktop.chrome.argv()).toContain("--no-sandbox");
    expect(desktop.probe).not.toHaveBeenCalled();
  });

  it("stays off and says why while the host blocks the sandbox", async () => {
    let answer: SandboxProbe = { state: "blocked", detail: "No usable sandbox!" };
    const desktop = spawnedDesktop({ probe: async () => answer });
    await expect(desktop.observe()).rejects.toThrow(sandboxBlockedMessage);
    expect(desktop.chrome.argv()).toBeUndefined();
    expect(existsSync(join(desktop.dir, "vnc-args.json"))).toBe(false);
    await expect(desktop.status()).resolves.toMatchObject({
      running: false,
      browserReady: false,
      reason: sandboxBlockedMessage,
    });

    // Fixing the host needs no restart.
    answer = { state: "works" };
    await desktop.observe();
    expect((await desktop.status()).reason).toBeUndefined();
  });

  it.each([
    ["dies", "SIGKILL"],
    ["closes its DevTools pipe but keeps running", "SIGUSR2"],
  ] as const)("starts a new browser after the old one %s", async (_label, signal) => {
    const desktop = spawnedDesktop();
    await desktop.observe();
    const first = desktop.chrome.pid();
    process.kill(first, signal);
    await vi.waitFor(async () => expect((await desktop.status()).browserReady).toBe(false));
    await desktop.observe();
    expect(desktop.chrome.pid()).not.toBe(first);
    await expect(desktop.status()).resolves.toMatchObject({ browserReady: true });
    // The old process is gone rather than left holding the profile.
    expect(() => process.kill(first, 0)).toThrow("ESRCH");
  });
});

describe("shared browser sandbox probe", () => {
  function binary(body: string) {
    const script = join(directory(), "chrome.sh");
    writeFileSync(script, `#!/bin/sh\n${body}\n`);
    chmodSync(script, 0o755);
    return script;
  }

  const alive = (pid: string) => {
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch {
      return false;
    }
  };
  // Fills a pipe and more than any one read of it.
  const noise = `i=0; while [ $i -lt 1500 ]; do echo "[1:1:ERROR:dbus/bus.cc:405] Failed to connect to the bus" >&2; i=$((i+1)); done`;
  const noSandbox =
    "[1:1:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:145] No usable sandbox!";

  it.each([
    ["one that answers", "printf x >&4; exec sleep 30", { state: "works" }],
    ["a noisy one that answers", `${noise}; printf x >&4; exec sleep 30`, { state: "works" }],
    ["one with no sandbox", `echo '${noSandbox}' >&2; exit 134`, { state: "blocked" }],
    [
      "a noisy one with no sandbox",
      `${noise}; echo '${noSandbox}' >&2; exit 134`,
      { state: "blocked" },
    ],
    [
      "one whose helper has no sandbox",
      `echo '${noSandbox}' >&2; printf x >&4; exec sleep 30`,
      { state: "blocked" },
    ],
    [
      "one that dies without a newline",
      "printf 'No usable sandbox!' >&2; exit 1",
      { state: "blocked" },
    ],
    ["one that crashes", "echo oops >&2; exit 3", { state: "unknown", detail: /exited 3\./ }],
    ["one that is killed", "kill -KILL $$", { state: "unknown", detail: /exited on SIGKILL\./ }],
    ["one that stops before it is up", "exit 0", { state: "unknown", detail: /exited 0\./ }],
  ])("judges %s the same in the server and the install tool", async (_label, body, expected) => {
    const dir = directory();
    const helper = join(dir, "helper");
    const profile = join(dir, "profile");
    const script = binary(
      `for a; do case $a in --user-data-dir=*) echo "\${a#*=}" > ${profile}; esac; done
sleep 30 & echo $! > ${helper}
${body}`,
    );
    const from = Date.now();
    for (const probe of [
      probeChromeSandbox,
      (path: string) => tool.probe(path, tool.BLOCKED.source),
    ]) {
      const { detail, state } = (await probe(script)) as { state: string; detail?: string };
      expect(state).toBe(expected.state);
      if ("detail" in expected) expect(detail).toMatch(expected.detail);
      await expect.poll(() => alive(readFileSync(helper, "utf8"))).toBe(false);
      expect(existsSync(readFileSync(profile, "utf8").trim())).toBe(false);
    }
    expect(Date.now() - from).toBeLessThan(10_000);
  });

  it.each([
    [
      "the server",
      (path: string, timeoutMs?: number) =>
        probeChromeSandbox(path, timeoutMs !== undefined ? { timeoutMs } : {}),
    ],
    [
      "the install tool",
      (path: string, timeoutMs?: number) => tool.probe(path, tool.BLOCKED.source, timeoutMs),
    ],
  ])(
    "ends in time in %s when the browser hangs or a helper escapes",
    { timeout: 25_000 },
    async (_label, probe) => {
      const from = Date.now();
      expect(await probe(binary("exec sleep 30"), 300)).toEqual({
        state: "unknown",
        detail: expect.stringContaining("timed out"),
      });
      // Give the script plenty of room to start and exit on a busy host; the escaped helper sleeps 20 s.
      expect(await probe(binary("setsid sleep 20 & exit 5"), 10_000)).toEqual({
        state: "unknown",
        detail: expect.stringContaining("exited 5"),
      });
      expect(Date.now() - from).toBeLessThan(18_000);
    },
  );

  it("opens no port anyone on the host could use", async () => {
    const seen = join(directory(), "args");
    const script = binary(`echo "$@" >> ${seen}; printf x >&4; exec sleep 30`);
    await probeChromeSandbox(script);
    await tool.probe(script, tool.BLOCKED.source);
    const args = readFileSync(seen, "utf8");
    expect(args.match(/--remote-debugging-pipe/g)).toHaveLength(2);
    expect(args).not.toMatch(/--remote-debugging-port|--no-sandbox/);
  });

  it.each([
    ["missing", (dir: string) => join(dir, "missing")],
    [
      "not executable",
      (dir: string) => (writeFileSync(join(dir, "plain"), "x"), join(dir, "plain")),
    ],
    ["a folder", (dir: string) => dir],
  ])("answers for a browser that is %s, without an unheard error", async (_label, path) => {
    const at = path(directory());
    expect((await probeChromeSandbox(at)).state).toBe("unknown");
    expect(await tool.probe(at, tool.BLOCKED.source)).toEqual({
      state: "unknown",
      detail: expect.stringContaining("could not run"),
    });
    // Bun reports the failure on a later turn.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it("remembers a sandbox that works and asks again about one that did not", async () => {
    const dir = directory();
    const runs = join(dir, "runs");
    const fixed = join(dir, "fixed");
    const script = binary(
      `echo run >> ${runs}; [ -f ${fixed} ] && printf x >&4 && exec sleep 30; echo 'No usable sandbox!' >&2; exit 134`,
    );
    const count = () => readFileSync(runs, "utf8").trim().split("\n").length;
    await expect(chromeSandbox(script)).resolves.toMatchObject({ state: "blocked" });
    writeFileSync(fixed, "");
    await expect(chromeSandbox(script)).resolves.toEqual({ state: "works" });
    await expect(chromeSandbox(script)).resolves.toEqual({ state: "works" });
    expect(count()).toBe(2);
  });
});

/** Client messages of the RFB protocol. */
const rfb = {
  handshake: Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1]), Buffer.from([1])]),
  update: Buffer.from([3, 1, 0, 0, 0, 0, 5, 0, 3, 32]),
  key: Buffer.from([4, 1, 0, 0, 0, 0, 0, 97]),
  pointer: Buffer.from([5, 1, 0, 10, 0, 20]),
  qemuKey: Buffer.from([255, 0, 0, 1, 0, 0, 0, 97, 0, 0, 0, 30]),
  resize: Buffer.from([251, 0, 5, 0, 3, 32, 1, 0, ...Array<number>(16).fill(0)]),
  xvp: Buffer.from([250, 0, 1, 2]),
  cutText: (text: string) => {
    const head = Buffer.from([6, 0, 0, 0, 0, 0, 0, 0]);
    head.writeUInt32BE(text.length, 4);
    return Buffer.concat([head, Buffer.from(text)]);
  },
  extendedCutText: (flags: number, payload: Buffer) => {
    const head = Buffer.alloc(12);
    head[0] = 6;
    head.writeInt32BE(-(4 + payload.length), 4);
    head.writeUInt32BE(flags, 8);
    return Buffer.concat([head, payload]);
  },
  encodings: (...list: number[]) => {
    const out = Buffer.alloc(4 + 4 * list.length);
    out[0] = 2;
    out.writeUInt16BE(list.length, 2);
    list.forEach((encoding, index) => out.writeInt32BE(encoding, 4 + 4 * index));
    return out;
  },
};
const input = [rfb.key, rfb.pointer, rfb.qemuKey, rfb.resize, rfb.cutText("secret")];

function connected(mayInput: () => boolean = () => false) {
  const filter = new RfbInputFilter(mayInput);
  expect(filter.push(rfb.handshake)).toEqual(rfb.handshake);
  return filter;
}

describe("desktop input filter", () => {
  it("drops a watcher's keyboard, pointer, clipboard and resize, and keeps their view", () => {
    const filter = connected();
    expect(filter.push(Buffer.concat([...input, rfb.update, ...input]))).toEqual(rfb.update);
  });

  it("passes the controller's input, one byte at a time", () => {
    const filter = connected(() => true);
    const sent = Buffer.concat([...input, rfb.update]);
    const forwarded = [...sent].map((byte) => filter.push(Buffer.from([byte]))!);
    expect(Buffer.concat(forwarded)).toEqual(sent);
  });

  it("stops passing input the moment control is lost", () => {
    let controlling = true;
    const filter = connected(() => controlling);
    expect(filter.push(rfb.key)).toEqual(rfb.key);
    controlling = false;
    expect(filter.push(rfb.key)).toEqual(Buffer.alloc(0));
  });

  it("never passes a request to shut down or reboot the host", () => {
    expect(connected(() => true).push(rfb.xvp)).toEqual(Buffer.alloc(0));
  });

  it("lets a watcher declare clipboard abilities but not smuggle text behind them", () => {
    const caps = rfb.extendedCutText(0x1f000001, Buffer.alloc(4));
    expect(connected().push(caps)).toEqual(caps);
    const smuggled = rfb.extendedCutText(0x1f000001, Buffer.from("\0\0\0\0typed text"));
    expect(connected().push(smuggled)).toEqual(Buffer.alloc(0));
    const provide = rfb.extendedCutText(0x10000001, Buffer.from("zlib"));
    expect(connected().push(provide)).toEqual(Buffer.alloc(0));
  });

  it("never negotiates the encoding that lengthens pointer events", () => {
    const filter = connected();
    expect(filter.push(rfb.encodings(7, -316, -224))).toEqual(rfb.encodings(7, -224));
  });

  it("frames a message behind a long one exactly, so input cannot hide inside it", () => {
    const filter = connected();
    const fence = Buffer.from([248, 0, 0, 0, 0, 0, 0, 0, 8, ...rfb.key]);
    expect(filter.push(Buffer.concat([fence, rfb.pointer]))).toEqual(fence);
  });

  it.each([
    ["an unknown message", [rfb.handshake, Buffer.from([253, 0, 0, 0])]],
    ["another QEMU message", [rfb.handshake, Buffer.from([255, 1, 0, 1])]],
    ["an oversized clipboard", [rfb.handshake, Buffer.from([6, 0, 0, 0, 127, 0, 0, 0])]],
    ["an unknown protocol version", [Buffer.from("RFB 004.000\n")]],
    ["another security type", [Buffer.from("RFB 003.008\n"), Buffer.from([2])]],
  ])("gives up on %s", (_label, chunks) => {
    const filter = new RfbInputFilter(() => true);
    const last = chunks.map((chunk) => filter.push(chunk)).at(-1);
    expect(last).toBeUndefined();
  });

  it("follows protocol 3.3, which has no security reply", () => {
    const filter = new RfbInputFilter(() => false);
    const hello = Buffer.concat([Buffer.from("RFB 003.003\n"), Buffer.from([1])]);
    expect(filter.push(Buffer.concat([hello, rfb.key, rfb.update]))).toEqual(
      Buffer.concat([hello, rfb.update]),
    );
  });
});

describe("watching and taking control", () => {
  const laptop = "viewer_laptop_aaaaaaaa";
  const phone = "viewer_phone_bbbbbbbbb";
  const tablet = "viewer_tablet_cccccccc";

  async function sharedDesktop() {
    const displays: { socket: Socket; received: Buffer[] }[] = [];
    const desktop = await fakeDesktop(undefined, {
      onDisplay: (socket) => {
        const display = { socket, received: [] as Buffer[] };
        displays.push(display);
        socket.on("data", (chunk: Buffer) => display.received.push(chunk));
      },
    });
    cleanups.push(desktop.close);
    const service = createNativeComputerService(desktop.config, {
      externalProcesses: desktop.external,
    });
    cleanups.push(() => service.close());
    const request = async (
      action: "take" | "release",
      who: "Alice" | "Bea",
      viewerId: string,
      override?: boolean,
    ) =>
      (await service.computerRequest({
        action,
        actorId: who.toLowerCase(),
        actorName: who,
        viewerId,
        ...(override !== undefined ? { override } : {}),
      })) as ComputerStatus;
    return { service, displays, request };
  }

  it("refuses a take while someone else has control, until told to take it over", async () => {
    const { service, request } = await sharedDesktop();
    await request("take", "Alice", laptop);
    await expect(request("take", "Bea", phone)).rejects.toMatchObject({
      code: "computer_control_held",
      message: expect.stringContaining("Alice has control"),
    });
    await expect(request("take", "Bea", phone, false)).rejects.toThrow("Alice has control");
    await expect(
      service.computerRequest({ action: "status", actorId: "alice" }),
    ).resolves.toMatchObject({ control: { name: "Alice", mine: true, viewerId: laptop } });

    await expect(request("take", "Bea", phone, true)).resolves.toMatchObject({
      control: { name: "Bea", mine: true, viewerId: phone },
    });
    // Only the person in control learns which of their screens has it.
    const seenByAlice = (await service.computerRequest({
      action: "status",
      actorId: "alice",
    })) as ComputerStatus;
    expect(seenByAlice.control).toEqual({ kind: "human", name: "Bea", mine: false });
  });

  it("lets the same person move control to another of their screens", async () => {
    const { request } = await sharedDesktop();
    await request("take", "Alice", laptop);
    await expect(request("take", "Alice", phone)).resolves.toMatchObject({
      control: { mine: true, viewerId: phone },
    });
  });

  it("sends the display only what the person in control types and points", async () => {
    const { service, displays, request } = await sharedDesktop();
    const open = async (who: "alice" | "bea", viewerId: string) => {
      const bridge = service.connectComputerDisplay(
        { ticket: "t", path: "/api/display/ws", viewerId } satisfies ComputerAttachment,
        who,
      );
      cleanups.push(() => bridge.terminate());
      await once(bridge, "open");
      await vi.waitFor(() => expect(displays.length).toBeGreaterThan(0));
      const display = displays.shift()!;
      bridge.send(rfb.handshake);
      /** Sends input then a redraw request, and reports what of it arrived. */
      const send = async () => {
        await vi.waitFor(() => expect(display.received.length).toBeGreaterThan(0));
        display.received.length = 0;
        bridge.send(Buffer.concat([rfb.key, rfb.pointer, rfb.update]));
        await vi.waitFor(() =>
          expect(Buffer.concat(display.received).includes(rfb.update)).toBe(true),
        );
        return Buffer.concat(display.received).includes(rfb.key);
      };
      return { bridge, send };
    };
    const alice = await open("alice", laptop);
    const bea = await open("bea", phone);
    // Another member presenting Alice's screen ID gets nothing from her control.
    const impostor = await open("bea", laptop);

    await expect(alice.send()).resolves.toBe(false);
    await request("take", "Alice", laptop);
    await expect(alice.send()).resolves.toBe(true);
    await expect(bea.send()).resolves.toBe(false);
    await expect(impostor.send()).resolves.toBe(false);

    await request("take", "Bea", phone, true);
    await expect(alice.send()).resolves.toBe(false);
    await expect(bea.send()).resolves.toBe(true);

    await request("release", "Bea", phone);
    await expect(bea.send()).resolves.toBe(false);
  });

  it("closes a viewer that sends something the display protocol does not allow", async () => {
    const { service } = await sharedDesktop();
    const bridge = service.connectComputerDisplay(
      { ticket: "t", path: "/api/display/ws", viewerId: tablet },
      "alice",
    );
    cleanups.push(() => bridge.terminate());
    await once(bridge, "open");
    const closed = once(bridge, "close");
    bridge.send(Buffer.from("GET / HTTP/1.1\r\n\r\n"));
    await expect(closed).resolves.toEqual([1008, expect.anything()]);
  });
});

describe("DevTools pipe", () => {
  const tab = (targetId: string): FakeTab => ({ targetId, type: "page", url: "about:blank" });

  it("reassembles messages split across reads and several in one read", async () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const pipe = new CdpPipe(toBrowser, fromBrowser);
    cleanups.push(() => pipe.close());
    const first = pipe.send("A.a");
    const second = pipe.send("B.b");
    const big = "é".repeat(100_000);
    const bytes = Buffer.from(
      `${JSON.stringify({ id: 2, result: { v: "two" } })}\0${JSON.stringify({ id: 1, result: { v: big } })}\0`,
    );
    // Cuts fall inside a two-byte character as well as between messages.
    for (let at = 0; at < bytes.length; at += 1001)
      fromBrowser.write(bytes.subarray(at, at + 1001));
    await expect(first).resolves.toEqual({ v: big });
    await expect(second).resolves.toEqual({ v: "two" });
  });

  it("fails what is waiting when the browser dies or a tab goes away", async () => {
    let session = "";
    const browser = fakeBrowser((method, _params, _emit, sessionId) => {
      session = sessionId;
      return method === "Never.answers" ? new Promise<never>(() => {}) : undefined;
    });
    const client = new CdpClient(() => browser.pipe);
    const closedTab = client.withPage((send) => send("Never.answers"));
    await vi.waitFor(() => expect(session).not.toBe(""));
    browser.emit("Target.detachedFromTarget", { sessionId: session });
    await expect(closedTab).rejects.toThrow("Browser connection closed.");

    const crashed = client.withPage((send) => send("Never.answers"));
    await vi.waitFor(() => expect(browser.commands).toHaveLength(2));
    browser.crash();
    await expect(crashed).rejects.toThrow("Browser connection closed.");
    await expect(client.isReady()).resolves.toBe(false);
  });

  it.each([
    ["focused", { one: 0, two: 2, three: 1 }, "two"],
    ["visible", { one: 0, two: 0, three: 1 }, "three"],
  ])("works on the %s tab", async (_label, attention: Record<string, number>, expected) => {
    const browser = fakeBrowser(
      (method, params, _emit, sessionId) =>
        method === "Runtime.evaluate" && String(params.expression).includes("hasFocus")
          ? { result: { value: attention[browser.tabOf(sessionId)!] } }
          : { tab: browser.tabOf(sessionId) },
      { tabs: [tab("one"), tab("two"), tab("three")] },
    );
    cleanups.push(() => browser.pipe.close());
    const used = await new CdpClient(() => browser.pipe).withPage((send) => send("Which.tab"));
    expect(used).toEqual({ tab: expected });
  });

  it("opens a tab when none is left, and lets go of it afterwards", async () => {
    const browser = fakeBrowser(undefined, {
      tabs: [{ targetId: "w", type: "service_worker", url: "https://x.example/sw.js" }],
    });
    cleanups.push(() => browser.pipe.close());
    await new CdpClient(() => browser.pipe).withPage(async () => {});
    await vi.waitFor(() =>
      expect(browser.browserCommands.map((c) => c.method)).toEqual([
        "Target.getTargets",
        "Target.createTarget",
        "Target.attachToTarget",
        "Target.detachFromTarget",
      ]),
    );
  });
});

describe("shared browser sandbox readiness", () => {
  const env = (extra: Record<string, string> = {}) => ({
    LOCAL_DEV_AUTH: "true",
    APP_DATABASE: ":memory:",
    COMPUTER_DESKTOP_ENABLED: "true",
    COMPUTER_DESKTOP_DIR: "/tmp/wildbots-computer-test",
    COMPUTER_CHROME_BIN: process.execPath,
    ...extra,
  });

  function monitor(
    values: Record<string, string>,
    sandboxProbe?: (binary: string) => Promise<SandboxProbe>,
  ) {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const health = new HealthMonitor({
      store,
      // Only the sandbox check is read here; the worker check may fail.
      worker: {} as BackgroundWorker,
      config: loadConfig(values),
      ...(sandboxProbe !== undefined ? { sandboxProbe } : {}),
    });
    return async (now?: number) => (await health.evaluate(now)).checks.browserSandbox;
  }

  it.each([
    [{ state: "works" }, "ok", "Chrome starts with its sandbox"],
    [
      { state: "blocked", detail: "No usable sandbox!" },
      "fail",
      `chrome-sandbox-profile.mjs install --binary ${process.execPath} (docs/Hosting.md). No usable sandbox!`,
    ],
    [{ state: "unknown", detail: "The sandbox check timed out." }, "warn", "timed out"],
  ] as const)("reports a probe that answers %o", async (answer, status, detail) => {
    const check = monitor(env(), async () => answer);
    await expect(check()).resolves.toEqual({ status, detail: expect.stringContaining(detail) });
  });

  it("reports the opt-out as degraded, in production or not, without launching Chrome", async () => {
    const probe = vi.fn(async (): Promise<SandboxProbe> => ({ state: "works" }));
    for (const check of [
      monitor(env({ COMPUTER_CHROME_SANDBOX: "false" }), probe),
      monitor(env({ COMPUTER_CHROME_SANDBOX: "false" })),
    ])
      await expect(check()).resolves.toEqual({
        status: "warn",
        detail: expect.stringContaining("Degraded: COMPUTER_CHROME_SANDBOX=false"),
      });
    expect(probe).not.toHaveBeenCalled();
  });

  it("reuses a probe for five minutes, since public requests reach it", async () => {
    const probe = vi.fn(async (): Promise<SandboxProbe> => ({
      state: "blocked",
      detail: "blocked",
    }));
    const check = monitor(env(), probe);
    const start = Date.now();
    await check(start);
    await check(start + 4 * 60_000);
    expect(probe).toHaveBeenCalledTimes(1);
    await check(start + 5 * 60_000);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("is quiet without a shared desktop and keeps the sandbox on by default", async () => {
    await expect(
      monitor({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" })(),
    ).resolves.toMatchObject({ status: "unconfigured" });
    expect(loadConfig(env()).computerDesktop?.chromeSandbox).toBe(true);
    expect(() => loadConfig(env({ COMPUTER_CHROME_SANDBOX: "0" }))).toThrow(
      "COMPUTER_CHROME_SANDBOX must be true or false",
    );
  });
});
