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
import { afterEach, expect, it } from "vitest";
import { createApnsSender } from "../src/server/apns.js";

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
  const sender = makeSender(harness, { requestTimeoutMs: 120 });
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
    await new Promise((resolve) => setTimeout(resolve, 220));
    await expect(sender(target, payload)).resolves.toBeUndefined();
    expect(harness.sessions).toHaveLength(2);
  } finally {
    sender.close();
  }
});
