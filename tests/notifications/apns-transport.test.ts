import { EventEmitter } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:http2", () => ({ connect: mocked.connect }));
import { createApnsSender } from "../../src/server/apns.js";

it("times out a Live Activity stream without aborting an in-flight alert", async () => {
  vi.useFakeTimers();
  const directory = mkdtempSync(join(tmpdir(), "apns-stream-"));
  const keyFile = join(directory, "key.p8");
  const streams: (EventEmitter & {
    close: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    setEncoding: ReturnType<typeof vi.fn>;
  })[] = [];
  const session = Object.assign(new EventEmitter(), {
    closed: false,
    destroyed: false,
    destroy: vi.fn(),
    setTimeout: vi.fn(),
    ping: vi.fn((callback: (err: Error | null) => void) => callback(null)),
    request: vi.fn(() => {
      const stream = Object.assign(new EventEmitter(), {
        close: vi.fn(),
        end: vi.fn(),
        setEncoding: vi.fn(),
      });
      streams.push(stream);
      return stream;
    }),
  });
  mocked.connect.mockReturnValue(session);
  writeFileSync(
    keyFile,
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
      type: "pkcs8",
      format: "pem",
    }),
  );
  const sender = createApnsSender({
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    topic: "test.app",
    environment: "sandbox",
    privateKeyFile: keyFile,
  })!;
  const target = { deviceId: "device", token: "ab".repeat(32), environment: "sandbox" as const };
  try {
    const activity = sender
      .liveActivity(target, { aps: { event: "update" } }, 5)
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5000);
    const alert = sender(
      target,
      JSON.stringify({ title: "Ready", body: "Done", url: "/", tag: "test" }),
    );
    await vi.advanceTimersByTimeAsync(10000);
    expect((await activity).message).toContain("timed out");
    expect(streams[0]!.close).toHaveBeenCalledOnce();
    expect(session.destroy).not.toHaveBeenCalled();
    streams[1]!.emit("response", { ":status": 200 });
    streams[1]!.emit("end");
    await expect(alert).resolves.toBeUndefined();
  } finally {
    sender.close();
    vi.useRealTimers();
    rmSync(directory, { recursive: true });
  }
});

it("destroys the session and fails remaining streams when the timeout ping probe fails", async () => {
  vi.useFakeTimers();
  const directory = mkdtempSync(join(tmpdir(), "apns-ping-"));
  const keyFile = join(directory, "key.p8");
  const streams: (EventEmitter & {
    close: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    setEncoding: ReturnType<typeof vi.fn>;
  })[] = [];
  const pingError = new Error("peer unreachable");
  const session = Object.assign(new EventEmitter(), {
    closed: false,
    destroyed: false,
    destroy: vi.fn(),
    setTimeout: vi.fn(),
    ping: vi.fn((callback: (err: Error | null) => void) => callback(pingError)),
    request: vi.fn(() => {
      const stream = Object.assign(new EventEmitter(), {
        close: vi.fn(),
        end: vi.fn(),
        setEncoding: vi.fn(),
      });
      streams.push(stream);
      return stream;
    }),
  });
  mocked.connect.mockReturnValue(session);
  writeFileSync(
    keyFile,
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
      type: "pkcs8",
      format: "pem",
    }),
  );
  const sender = createApnsSender({
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    topic: "test.app",
    environment: "sandbox",
    privateKeyFile: keyFile,
  })!;
  const target = { deviceId: "device", token: "ab".repeat(32), environment: "sandbox" as const };
  try {
    const activity = sender
      .liveActivity(target, { aps: { event: "update" } }, 5)
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5000);
    const alert = sender(
      target,
      JSON.stringify({ title: "Ready", body: "Done", url: "/", tag: "test" }),
    ).catch((error) => error);
    await vi.advanceTimersByTimeAsync(10000);
    expect((await activity).message).toContain("timed out");
    expect(((await alert) as Error).message).toBe("peer unreachable");
    expect(session.ping).toHaveBeenCalledOnce();
    expect(session.destroy).toHaveBeenCalledOnce();
  } finally {
    sender.close();
    vi.useRealTimers();
    rmSync(directory, { recursive: true });
  }
});

it.each([
  ["throw", "ERR_HTTP2_GOAWAY_SESSION", true],
  ["throw", "ERR_HTTP2_INVALID_SESSION", true],
  ["stream", "ERR_HTTP2_GOAWAY_SESSION", true],
  ["session", "ERR_HTTP2_GOAWAY_SESSION", false],
  ["concurrent", "ERR_HTTP2_GOAWAY_SESSION", true],
  ["eof", "prematurely without a response", false],
  ["after headers", "ERR_HTTP2_GOAWAY_SESSION", false],
  ["stream", "ERR_HTTP2_STREAM_ERROR", false],
] as const)("handles %s failure %s with retry=%s", async (mode, code, retry) => {
  const directory = mkdtempSync(join(tmpdir(), "apns-retry-"));
  const keyFile = join(directory, "key.p8");
  let sibling: EventEmitter | undefined;
  const first = Object.assign(new EventEmitter(), {
    closed: false,
    destroyed: false,
    destroy: vi.fn(),
    setTimeout: vi.fn(),
    ping: vi.fn(),
    request: vi.fn(() => {
      const error = Object.assign(new Error(`session failed: ${code}`), { code });
      if (mode === "throw") throw error;
      const stream = Object.assign(new EventEmitter(), {
        setEncoding: vi.fn(),
        end: () =>
          queueMicrotask(() => {
            if (mode === "eof") return void stream.emit("end");
            if (mode === "concurrent" && !sibling) {
              sibling = stream;
              return;
            }
            if (mode === "after headers") stream.emit("response", { ":status": 200 });
            (mode === "session" ? first : stream).emit("error", error);
          }),
      });
      return stream;
    }),
  });
  const second = Object.assign(new EventEmitter(), {
    closed: false,
    destroyed: false,
    destroy: vi.fn(),
    setTimeout: vi.fn(),
    ping: vi.fn(),
    request: vi.fn(() => {
      const stream = Object.assign(new EventEmitter(), {
        close: vi.fn(),
        end: vi.fn(() => {
          queueMicrotask(() => {
            stream.emit("response", { ":status": 200 });
            stream.emit("end");
          });
        }),
        setEncoding: vi.fn(),
      });
      return stream;
    }),
  });
  mocked.connect.mockReset().mockReturnValueOnce(first).mockReturnValueOnce(second);
  writeFileSync(
    keyFile,
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
      type: "pkcs8",
      format: "pem",
    }),
  );
  const sender = createApnsSender({
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    topic: "test.app",
    environment: "sandbox",
    privateKeyFile: keyFile,
  })!;
  const target = { deviceId: "device", token: "ab".repeat(32), environment: "sandbox" as const };
  try {
    const send = () =>
      sender(target, JSON.stringify({ title: "Ready", body: "Done", url: "/", tag: "test" }));
    const pending = mode === "concurrent" ? send() : undefined;
    const delivery = send();
    if (!retry) {
      await expect(delivery).rejects.toThrow(code);
      expect(mocked.connect).toHaveBeenCalledOnce();
      return;
    }
    await expect(delivery).resolves.toBeUndefined();
    if (pending) {
      expect(first.destroy).not.toHaveBeenCalled();
      sibling!.emit("response", { ":status": 200 });
      sibling!.emit("end");
      await expect(pending).resolves.toBeUndefined();
    } else expect(first.destroy).toHaveBeenCalledOnce();
    expect(second.request).toHaveBeenCalledOnce();
    expect(mocked.connect).toHaveBeenCalledTimes(2);
  } finally {
    sender.close();
    rmSync(directory, { recursive: true });
  }
});
