import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { acceptsGzip, COMPRESS_MIN_BYTES } from "../../src/server/compression.js";
import { loadConfig } from "../../src/server/config.js";
import type { Runtime } from "../../src/shared/types.js";
import { botFixture, capabilitiesFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime, localLogin } from "../helpers/server.js";

// The iOS app's direct LAN and tailnet routes reach Fastify without Caddy, so the server itself
// gzips API JSON for clients that ask. Everything runs through the real app and its other hooks.
const origin = "http://127.0.0.1:3000";
const apps: Awaited<ReturnType<typeof createApp>>["app"][] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
});

// Enough assistants that the bootstrap is well past the threshold.
const bots = Array.from({ length: 12 }, (_, n) =>
  botFixture({ id: `hand-${n}`, name: `Ranch hand number ${n}`, description: "Mends fences." }),
);
async function installation(overrides: Partial<Runtime> = {}, clientRoot?: string) {
  const runtime = fakeRuntime({
    listBots: async () => bots,
    capabilities: async () => capabilitiesFixture({ uploads: { supported: true } }),
    status: async () => ({ connected: true, code: "ready" as const }),
    close: async () => {},
    ...overrides,
  });
  const { app } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    runtime,
    { background: false, ...(clientRoot !== undefined ? { clientRoot } : {}) },
  );
  apps.push(app);
  return { app, headers: await localLogin(app, origin) };
}

describe("API compression", () => {
  it("gzips a large JSON answer for a client that accepts gzip, and decodes to the same body", async () => {
    const { app, headers } = await installation();
    const plain = await app.inject({ url: "/api/bootstrap", headers });
    expect(plain.statusCode).toBe(200);
    expect(plain.rawPayload.byteLength).toBeGreaterThan(COMPRESS_MIN_BYTES);
    const gzipped = await app.inject({
      url: "/api/bootstrap",
      headers: { ...headers, "accept-encoding": "gzip, deflate, br" },
    });
    expect(gzipped.statusCode).toBe(200);
    expect(gzipped.headers["content-encoding"]).toBe("gzip");
    expect(gzipped.headers.vary).toContain("Accept-Encoding");
    expect(Number(gzipped.headers["content-length"])).toBe(gzipped.rawPayload.byteLength);
    expect(gzipped.rawPayload.byteLength).toBeLessThan(plain.rawPayload.byteLength);
    const decoded = JSON.parse(gunzipSync(gzipped.rawPayload).toString("utf8"));
    // The CSRF token and timestamps differ per read; the assistants are the payload that matters.
    expect(decoded.bots.map((bot: { id: string }) => bot.id)).toEqual(bots.map((bot) => bot.id));
    // The ETag names the plain body, so a client revalidating a gzipped copy still gets a 304.
    expect(gzipped.headers.etag).toBe(plain.headers.etag);
    const revalidated = await app.inject({
      url: "/api/bootstrap",
      headers: {
        ...headers,
        "accept-encoding": "gzip",
        "if-none-match": String(gzipped.headers.etag),
      },
    });
    expect(revalidated.statusCode).toBe(304);
    expect(revalidated.headers["content-encoding"]).toBeUndefined();
    expect(revalidated.rawPayload.byteLength).toBe(0);
  });

  it("leaves a plain body for a client that sends no Accept-Encoding, yet says the answer varies", async () => {
    const { app, headers } = await installation();
    const plain = await app.inject({ url: "/api/bootstrap", headers });
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers.vary).toContain("Accept-Encoding");
    expect(plain.json().bots).toHaveLength(bots.length);
  });

  it.each([
    ["gzip refused outright", "gzip;q=0"],
    ["gzip refused despite a wildcard", "*, gzip;q=0"],
    ["only other encodings", "br, deflate"],
    ["identity only", "identity"],
  ])("leaves a plain body when the client sends %s", async (_name, acceptEncoding) => {
    const { app, headers } = await installation();
    const response = await app.inject({
      url: "/api/bootstrap",
      headers: { ...headers, "accept-encoding": acceptEncoding },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.json().bots).toHaveLength(bots.length);
  });

  it("leaves a body under the threshold plain", async () => {
    const { app } = await installation();
    const response = await app.inject({
      url: "/api/health",
      headers: { "accept-encoding": "gzip" },
    });
    expect(response.rawPayload.byteLength).toBeLessThan(COMPRESS_MIN_BYTES);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.json()).toEqual({ ok: true });
  });

  it("leaves a HEAD answer without an encoding", async () => {
    const { app, headers } = await installation();
    const response = await app.inject({
      method: "HEAD",
      url: "/api/bootstrap",
      headers: { ...headers, "accept-encoding": "gzip" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-encoding"]).toBeUndefined();
  });

  it("streams a file download with its exact bytes and length", async () => {
    const text = "fence post\n".repeat(500);
    const { app, headers } = await installation({
      download: async () => ({
        name: "posts.txt",
        mime: "text/plain",
        size: Buffer.byteLength(text),
        body: new Blob([text]).stream(),
      }),
    });
    const response = await app.inject({
      url: "/api/files/a.b",
      headers: { ...headers, "accept-encoding": "gzip" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.headers["content-length"]).toBe(String(Buffer.byteLength(text)));
    expect(response.body).toBe(text);
  });

  it("leaves the client's files to Caddy, even large text ones", async () => {
    const clientRoot = await mkdtemp(join(tmpdir(), "wildbots-compression-"));
    directories.push(clientRoot);
    const page = `<!doctype html><title>Ranch</title>${"<p>hay</p>".repeat(400)}`;
    await writeFile(join(clientRoot, "index.html"), page);
    const { app } = await installation({}, clientRoot);
    const response = await app.inject({ url: "/", headers: { "accept-encoding": "gzip" } });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.body).toBe(page);
  });

  it("never encodes an event stream, whose notices must not wait in a compressor", async () => {
    const { app, headers } = await installation();
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const controller = new AbortController();
    const response = await fetch(`${base}/api/events`, {
      headers: { cookie: headers.cookie, "accept-encoding": "gzip" },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("content-encoding")).toBe("identity");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toBe("retry: 3000\n\n");
    controller.abort();
  });
});

describe("acceptsGzip", () => {
  it.each<[string | string[] | undefined, boolean]>([
    [undefined, false],
    ["", false],
    ["gzip", true],
    ["GZIP", true],
    ["x-gzip", true],
    ["gzip;q=0.5", true],
    ["gzip;q=0", false],
    ["gzip; q=0.0", false],
    ["gzip;q=nonsense", false],
    ["*", true],
    ["*;q=0", false],
    ["*, gzip;q=0", false],
    ["gzip;q=0, *", false],
    ["deflate, br", false],
    [["deflate", "gzip"], true],
  ])("reads %j as %s", (header, expected) => {
    expect(acceptsGzip(header)).toBe(expected);
  });
});
