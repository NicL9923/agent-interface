import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  constants,
  createSecureServer,
  type Http2SecureServer,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  ApnsError,
  apnsBadgePayload,
  apnsClearPayload,
  apnsCollapseId,
  apnsPayload,
  apnsRefreshPayload,
  createApnsSender,
} from "../../src/server/apns.js";

const target = {
  deviceId: "device-1",
  token: "ab".repeat(32),
  environment: "sandbox" as const,
};
const payload = JSON.stringify({ title: "Ready", body: "Done", url: "/", tag: "test" });

interface Harness {
  origin: string;
  ca: Buffer;
  keyFile: string;
  server: Http2SecureServer;
  sessions: ServerHttp2Session[];
  cleanup: () => Promise<void>;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function startApnsServer(
  onStream: (stream: ServerHttp2Stream, session: ServerHttp2Session, streamIndex: number) => void,
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "apns-h2-"));
  const apnsKeyFile = join(dir, "apns.p8");
  const tlsKeyFile = join(dir, "server.key");
  const tlsCertFile = join(dir, "server.crt");
  writeFileSync(
    apnsKeyFile,
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
      type: "pkcs8",
      format: "pem",
    }),
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      tlsKeyFile,
      "-out",
      tlsCertFile,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "pipe" },
  );
  const key = readFileSync(tlsKeyFile);
  const cert = readFileSync(tlsCertFile);
  const sessions: ServerHttp2Session[] = [];
  let streamCount = 0;
  const server = createSecureServer({ key, cert, allowHTTP1: false });
  server.on("session", (session) => {
    sessions.push(session);
  });
  server.on("stream", (stream) => {
    stream.on("error", () => {});
    streamCount += 1;
    onStream(stream as ServerHttp2Stream, stream.session as ServerHttp2Session, streamCount);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const cleanup = async () => {
    for (const session of sessions) {
      if (!session.destroyed) session.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return {
    origin: `https://127.0.0.1:${port}`,
    ca: cert,
    keyFile: apnsKeyFile,
    server,
    sessions,
    cleanup,
  };
}

function makeSender(
  harness: Harness,
  options: { requestTimeoutMs?: number; idleTimeoutMs?: number; pingTimeoutMs?: number } = {},
) {
  return createApnsSender(
    {
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      topic: "test.app",
      environment: "sandbox",
      privateKeyFile: harness.keyFile,
    },
    undefined,
    {
      origin: harness.origin,
      connectOptions: { ca: harness.ca },
      ...options,
    },
  )!;
}

it("rotates cleanly to a fresh HTTP/2 session after GOAWAY without cascading errors", async () => {
  const harness = await startApnsServer((stream, session, index) => {
    stream.resume();
    stream.on("end", () => {
      stream.respond({ ":status": 200 });
      stream.end();
      if (index === 1) {
        session.goaway(constants.NGHTTP2_NO_ERROR, stream.id);
      }
    });
  });
  const sender = makeSender(harness);
  try {
    await expect(sender(target, payload)).resolves.toBeUndefined();
    await expect(sender(target, payload)).resolves.toBeUndefined();
    await expect(sender(target, payload)).resolves.toBeUndefined();
    expect(harness.sessions).toHaveLength(2);
  } finally {
    sender.close();
  }
});

it("fails promptly when a stream is aborted with RST_STREAM instead of waiting for request timeout", async () => {
  const harness = await startApnsServer((stream, _session, index) => {
    stream.resume();
    stream.on("end", () => {
      if (index === 1) {
        stream.close(constants.NGHTTP2_INTERNAL_ERROR);
        return;
      }
      stream.respond({ ":status": 200 });
      stream.end();
    });
  });
  const sender = makeSender(harness, { requestTimeoutMs: 5_000 });
  try {
    const started = Date.now();
    await expect(sender(target, payload)).rejects.toThrow(
      /aborted|closed prematurely|RST_STREAM|NGHTTP2/i,
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    await expect(sender(target, payload)).resolves.toBeUndefined();
  } finally {
    sender.close();
  }
});

it("destroys a timed-out HTTP/2 session so the next push succeeds on a fresh connection", async () => {
  const harness = await startApnsServer((stream, _session, index) => {
    stream.resume();
    stream.on("end", () => {
      if (index === 1) {
        // Leave the stream unanswered to simulate a half-open / blackholed connection.
        return;
      }
      stream.respond({ ":status": 200 });
      stream.end();
    });
  });
  // The limit also covers the second push's new connection, which takes a while on a busy machine.
  const sender = makeSender(harness, { requestTimeoutMs: 1_000 });
  try {
    await expect(sender(target, payload)).rejects.toThrow("APNs delivery timed out");
    await expect(sender(target, payload)).resolves.toBeUndefined();
    expect(harness.sessions).toHaveLength(2);
    expect(harness.sessions[0]!.destroyed || harness.sessions[0]!.closed).toBe(true);
  } finally {
    sender.close();
  }
});

it("destroys an idle HTTP/2 session after idleTimeoutMs and reconnects for the next push", async () => {
  const harness = await startApnsServer((stream) => {
    stream.resume();
    stream.on("end", () => {
      stream.respond({ ":status": 200 });
      stream.end();
    });
  });
  const sender = makeSender(harness, { idleTimeoutMs: 120 });
  try {
    await expect(sender(target, payload)).resolves.toBeUndefined();
    expect(harness.sessions).toHaveLength(1);
    const firstSession = harness.sessions[0]!;
    if (!firstSession.closed && !firstSession.destroyed) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for idle HTTP/2 session to close")),
          2_000,
        );
        firstSession.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    expect(firstSession.destroyed || firstSession.closed).toBe(true);
    await expect(sender(target, payload)).resolves.toBeUndefined();
    expect(harness.sessions).toHaveLength(2);
  } finally {
    sender.close();
  }
});

it("pins headers, expiry, bodies and errors for every APNs push type", async () => {
  vi.useFakeTimers();
  const nowSec = 1_700_000_000;
  vi.setSystemTime(nowSec * 1000);
  const dir = mkdtempSync(join(tmpdir(), "apns-pin-"));
  const keyFile = join(dir, "apns.p8");
  writeFileSync(
    keyFile,
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
      type: "pkcs8",
      format: "pem",
    }),
  );
  cleanups.push(async () => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  const sent: { origin: string; headers: Record<string, string>; body: string }[] = [];
  let nextResult: { statusCode: number; reason?: string } = { statusCode: 200 };
  const sender = createApnsSender(
    {
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      topic: "test.app",
      environment: "sandbox",
      privateKeyFile: keyFile,
    },
    async (origin, headers, body) => {
      sent.push({ origin, headers, body });
      return nextResult;
    },
  )!;

  const baseHeaders = (extra: Record<string, string>) => ({
    ":method": "POST",
    ":path": `/3/device/${target.token}`,
    authorization: expect.stringMatching(/^bearer [^.]+\.[^.]+\.[^.]+$/),
    "apns-topic": "test.app",
    "content-type": "application/json",
    ...extra,
  });

  // Alert with tag
  await sender(target, payload);
  expect(sent.at(-1)).toEqual({
    origin: "https://api.sandbox.push.apple.com",
    headers: baseHeaders({
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(nowSec + 86400),
      "apns-collapse-id": apnsCollapseId("test"),
    }),
    body: apnsPayload(payload),
  });

  // Alert without tag omits collapse ID
  const tagless = JSON.stringify({ title: "Hi", body: "Msg", url: "/", tag: "" });
  await sender(target, tagless);
  expect(sent.at(-1)!.headers["apns-collapse-id"]).toBeUndefined();

  // Live Activity
  const laBody = { aps: { event: "update", "content-state": { step: 1 } } };
  await sender.liveActivity(target, laBody, 10);
  expect(sent.at(-1)).toEqual({
    origin: "https://api.sandbox.push.apple.com",
    headers: baseHeaders({
      "apns-topic": "test.app.push-type.liveactivity",
      "apns-push-type": "liveactivity",
      "apns-priority": "10",
      "apns-expiration": String(nowSec + 900),
    }),
    body: JSON.stringify(laBody),
  });

  // Live Activity size limit
  await expect(
    sender.liveActivity(target, { aps: { pad: "x".repeat(4100) } }, 5),
  ).rejects.toMatchObject({
    name: "ApnsError",
    message: "Live Activity payload exceeds APNs' 4096-byte limit",
    apnsStatus: 413,
    reason: "PayloadTooLarge",
  });

  // Clear without badge sends only background push
  sent.length = 0;
  await sender.clear(target, ["t1"]);
  expect(sent).toEqual([
    {
      origin: "https://api.sandbox.push.apple.com",
      headers: baseHeaders({
        "apns-push-type": "background",
        "apns-priority": "5",
        "apns-expiration": String(nowSec + 86400),
      }),
      body: apnsClearPayload(["t1"]),
    },
  ]);

  // Clear with badge sends background push followed by alert badge push
  sent.length = 0;
  await sender.clear(target, ["t1"], 3);
  expect(sent).toEqual([
    {
      origin: "https://api.sandbox.push.apple.com",
      headers: baseHeaders({
        "apns-push-type": "background",
        "apns-priority": "5",
        "apns-expiration": String(nowSec + 86400),
      }),
      body: apnsClearPayload(["t1"], 3),
    },
    {
      origin: "https://api.sandbox.push.apple.com",
      headers: baseHeaders({
        "apns-push-type": "alert",
        "apns-priority": "5",
        "apns-expiration": String(nowSec + 86400),
      }),
      body: apnsBadgePayload(3),
    },
  ]);

  // Badge standalone
  sent.length = 0;
  await sender.badge(target, 0);
  expect(sent).toEqual([
    {
      origin: "https://api.sandbox.push.apple.com",
      headers: baseHeaders({
        "apns-push-type": "alert",
        "apns-priority": "5",
        "apns-expiration": String(nowSec + 86400),
      }),
      body: apnsBadgePayload(0),
    },
  ]);
  await expect(sender.badge(target, -1)).rejects.toThrow(
    "A badge must be a whole number of zero or more",
  );

  // Widget refresh
  sent.length = 0;
  await sender.refresh(target);
  expect(sent).toEqual([
    {
      origin: "https://api.sandbox.push.apple.com",
      headers: baseHeaders({
        "apns-push-type": "background",
        "apns-priority": "5",
        "apns-expiration": String(nowSec + 3600),
      }),
      body: apnsRefreshPayload(),
    },
  ]);

  // Environment mismatch and error texts for every push type
  const wrongEnv = { ...target, environment: "production" as const };
  await expect(sender(wrongEnv, payload)).rejects.toThrow(
    "APNs device environment does not match this host",
  );
  await expect(sender.liveActivity(wrongEnv, laBody, 5)).rejects.toThrow(
    "APNs device environment does not match this host",
  );
  await expect(sender.clear(wrongEnv, ["t1"])).rejects.toThrow(
    "APNs device environment does not match this host",
  );
  await expect(sender.badge(wrongEnv, 1)).rejects.toThrow(
    "APNs device environment does not match this host",
  );
  await expect(sender.refresh(wrongEnv)).rejects.toThrow(
    "APNs device environment does not match this host",
  );

  nextResult = { statusCode: 410, reason: "Unregistered" };
  for (const [call, expectedMessage] of [
    [() => sender(target, payload), "APNs rejected notification (410)"],
    [() => sender.liveActivity(target, laBody, 5), "APNs rejected Live Activity update (410)"],
    [() => sender.clear(target, ["t1"]), "APNs rejected notification clear (410)"],
    [() => sender.badge(target, 2), "APNs rejected badge update (410)"],
    [() => sender.refresh(target), "APNs rejected widget refresh (410)"],
  ] as const) {
    await expect(call()).rejects.toThrow(ApnsError);
    await expect(call()).rejects.toMatchObject({
      message: expectedMessage,
      apnsStatus: 410,
      reason: "Unregistered",
    });
  }
});
