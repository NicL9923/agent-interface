import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACP_CANCELLED,
  acpAdvertisedValues,
  acpAttachmentBlock,
  acpContentTexts,
  acpErrorMessage,
  acpFindConfig,
  acpFormatValue,
  acpMcpServer,
  acpPermissionOutcome,
  acpRecords,
  acpString,
  acpTokenCount,
  acpUsageEvent,
  isUnsupportedAcpOption,
} from "../../src/server/harness/acp-protocol.js";
import {
  imageMimeTypeFromBytes,
  resolveLinuxCaBundlePath,
} from "../../src/server/harness/driver.js";
import { createJsonlFramer } from "../../src/server/harness/jsonl-framer.js";
import { AcpRpcError } from "../../src/server/harness/json-rpc-stdio.js";
import { createModelCache } from "../../src/server/harness/model-cache.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("createJsonlFramer", () => {
  it("frames LF and CRLF chunks, preserves U+2028/U+2029, and drops oversized records cleanly", () => {
    const frame = createJsonlFramer(16);
    expect(frame('{"a":1}\r\n\n{"b":"x\u2028y\u2029z"}\n')).toEqual([
      '{"a":1}',
      '{"b":"x\u2028y\u2029z"}',
    ]);
    // Boundary: exact 16-char line is kept; 17-char line is dropped without corrupting the next line.
    expect(frame("0123456789abcdef\n")).toEqual(["0123456789abcdef"]);
    expect(frame("0123456789abcdefX")).toEqual([]);
    expect(frame('more-overflow\n{"ok":true}\n')).toEqual(['{"ok":true}']);
    // Split chunks across frames reassemble intact.
    expect(frame('{"part":')).toEqual([]);
    expect(frame('"done"}\n')).toEqual(['{"part":"done"}']);
  });
});

describe("createModelCache", () => {
  it("enforces TTL boundaries, dedupes in-flight loads, and skips non-cacheable results", async () => {
    let clock = 10_000;
    const cache = createModelCache<string[]>({ ttlMs: 1_000, now: () => clock });
    let resolveLoad!: (value: { value: string[]; cacheable: boolean }) => void;
    const loader = vi.fn(
      () =>
        new Promise<{ value: string[]; cacheable: boolean }>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const p1 = cache.get("k1", loader);
    const p2 = cache.get("k1", loader);
    expect(loader).toHaveBeenCalledTimes(1);
    const catalog = ["m1", "m2"];
    resolveLoad({ value: catalog, cacheable: true });
    expect(await p1).toBe(catalog);
    expect(await p2).toBe(catalog);
    expect(cache.values()).toEqual([catalog]);

    // Still fresh at ttlMs - 1, stale at ttlMs.
    clock += 999;
    expect(await cache.get("k1", loader)).toBe(catalog);
    expect(loader).toHaveBeenCalledTimes(1);

    clock += 1;
    const p3 = cache.get("k1", loader);
    expect(loader).toHaveBeenCalledTimes(2);
    resolveLoad({ value: ["m3"], cacheable: false });
    expect(await p3).toEqual(["m3"]);
    // Non-cacheable result was not stored, so the next call loads again.
    const p4 = cache.get("k1", loader);
    expect(loader).toHaveBeenCalledTimes(3);
    resolveLoad({ value: ["m4"], cacheable: true });
    expect(await p4).toEqual(["m4"]);
  });

  it("prevents invalidated in-flight loads from writing stale data without affecting other keys", async () => {
    const cache = createModelCache<string>({ ttlMs: 60_000, now: () => 1_000 });
    let resolveA1!: (v: { value: string; cacheable: boolean }) => void;
    let resolveA2!: (v: { value: string; cacheable: boolean }) => void;
    let resolveB!: (v: { value: string; cacheable: boolean }) => void;

    const a1 = cache.get(
      "a",
      () =>
        new Promise((resolve) => {
          resolveA1 = resolve;
        }),
    );
    const b1 = cache.get(
      "b",
      () =>
        new Promise((resolve) => {
          resolveB = resolve;
        }),
    );

    // Invalidating "a" marks a1 stale without touching "b".
    cache.invalidate("a");
    const a2 = cache.get(
      "a",
      () =>
        new Promise((resolve) => {
          resolveA2 = resolve;
        }),
    );

    resolveA1({ value: "stale-a", cacheable: true });
    resolveB({ value: "fresh-b", cacheable: true });
    expect(await a1).toBe("stale-a");
    expect(await b1).toBe("fresh-b");

    // "b" stayed cached; "a" must not have been populated by stale a1.
    const bLoader = vi.fn(async () => ({ value: "unexpected", cacheable: true }));
    expect(await cache.get("b", bLoader)).toBe("fresh-b");
    expect(bLoader).not.toHaveBeenCalled();

    resolveA2({ value: "fresh-a", cacheable: true });
    expect(await a2).toBe("fresh-a");
    const aLoader = vi.fn(async () => ({ value: "unexpected", cacheable: true }));
    expect(await cache.get("a", aLoader)).toBe("fresh-a");
    expect(aLoader).not.toHaveBeenCalled();

    // Full invalidation clears every key.
    cache.invalidate();
    expect(cache.values()).toEqual([]);
  });

  it("clears pending entries on rejection so callers can retry", async () => {
    const cache = createModelCache<string>({ ttlMs: 60_000, now: () => 0 });
    await expect(
      cache.get("k", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await cache.get("k", async () => ({ value: "ok", cacheable: true }))).toBe("ok");
  });
});

describe("acp-protocol helpers", () => {
  it("normalizes records, strings, errors, values, token counts, and config options", () => {
    expect(acpRecords([{ a: 1 }, null, [1], "x", { b: 2 }])).toEqual([{ a: 1 }, { b: 2 }]);
    expect(acpRecords("not-an-array")).toEqual([]);
    expect(acpString("hi")).toBe("hi");
    expect(acpString(42)).toBeUndefined();
    expect(acpErrorMessage(new Error("fail"))).toBe("fail");
    expect(acpErrorMessage(123)).toBe("123");
    expect(acpFormatValue(null)).toBeUndefined();
    expect(acpFormatValue("plain")).toBe("plain");
    expect(acpFormatValue({ x: 1 })).toBe('{"x":1}');
    expect(acpTokenCount(0)).toBe(0);
    expect(acpTokenCount(-1)).toBeUndefined();
    expect(acpTokenCount(1.5)).toBeUndefined();

    const flat = acpAdvertisedValues([
      { value: "v1" },
      { group: "g", options: [{ value: "v2" }, { value: "v3" }] },
    ]);
    expect(flat).toEqual([{ value: "v1" }, { value: "v2" }, { value: "v3" }]);

    const configs = [
      { id: "ignored", type: "boolean", category: "model" },
      { id: "reasoning_effort", options: [] },
      { id: "m", type: "select", category: "model" },
    ];
    expect(acpFindConfig(configs, "model", ["model"])).toEqual({
      id: "m",
      type: "select",
      category: "model",
    });
    expect(acpFindConfig(configs, "thought_level", ["thought_level", "reasoning_effort"])).toEqual({
      id: "reasoning_effort",
      options: [],
    });

    expect(isUnsupportedAcpOption(new AcpRpcError(-32601, "nope"))).toBe(true);
    expect(isUnsupportedAcpOption(new AcpRpcError(-32602, "bad"))).toBe(true);
    expect(isUnsupportedAcpOption(new AcpRpcError(-32000, "auth"))).toBe(false);
    expect(isUnsupportedAcpOption(new Error("generic"))).toBe(false);
  });

  it("formats MCP server specs, attachments, permissions, tool content, and usage events", async () => {
    expect(
      acpMcpServer(
        { name: "s", transport: "stdio", command: "node", args: ["a.js"], env: { K: "V" } },
        "Test",
      ),
    ).toEqual({ name: "s", command: "node", args: ["a.js"], env: [{ name: "K", value: "V" }] });
    expect(
      acpMcpServer(
        { name: "h", transport: "http", url: "http://127.0.0.1:9/mcp", headers: { X: "1" } },
        "Test",
      ),
    ).toEqual({
      type: "http",
      name: "h",
      url: "http://127.0.0.1:9/mcp",
      headers: [{ name: "X", value: "1" }],
    });
    expect(() => acpMcpServer({ name: "h", transport: "http" }, "Test")).toThrow(
      'Test MCP server "h" requires a URL',
    );
    expect(() => acpMcpServer({ name: "s", transport: "stdio" }, "Test")).toThrow(
      'Test MCP server "s" requires a command',
    );

    const dir = await mkdtemp(join(tmpdir(), "acp-proto-test-"));
    dirs.push(dir);
    const pngPath = join(dir, "dot.png");
    const mislabeledJpegPath = join(dir, "photo.png");
    const txtPath = join(dir, "note.txt");
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    await writeFile(pngPath, Buffer.from("abc"));
    await writeFile(mislabeledJpegPath, jpegBytes);
    await writeFile(txtPath, "hello");
    expect(
      await acpAttachmentBlock({ id: "a1", name: "dot.png", mime: "image/png", path: pngPath }),
    ).toEqual({
      type: "image",
      mimeType: "image/png",
      data: Buffer.from("abc").toString("base64"),
    });
    expect(
      await acpAttachmentBlock({
        id: "a1b",
        name: "photo.png",
        mime: "image/png",
        path: mislabeledJpegPath,
      }),
    ).toEqual({
      type: "image",
      mimeType: "image/jpeg",
      data: jpegBytes.toString("base64"),
    });
    expect(
      await acpAttachmentBlock({ id: "a2", name: "note.txt", mime: "text/plain", path: txtPath }),
    ).toEqual({
      type: "resource_link",
      uri: pathToFileURL(txtPath).href,
      name: "note.txt",
      mimeType: "text/plain",
    });

    const options = [
      { kind: "reject_once", optionId: "deny" },
      { kind: "allow_always", optionId: "always" },
      { kind: "allow_once", optionId: "once" },
    ];
    expect(acpPermissionOutcome(options, true)).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    });
    expect(acpPermissionOutcome(options, false)).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    });
    expect(acpPermissionOutcome([], true)).toEqual({ outcome: ACP_CANCELLED });

    expect(
      acpContentTexts([
        { content: { text: "line 1" } },
        { content: { text: 123 } },
        { content: { text: "line 2" } },
      ]),
    ).toEqual(["line 1", "line 2"]);

    expect(
      acpUsageEvent("t1", { inputTokens: 10, outputTokens: 5, used: 100, size: 1000 }),
    ).toEqual({
      type: "usage.reported",
      turnId: "t1",
      inputTokens: 10,
      outputTokens: 5,
      contextTokens: 100,
      contextWindow: 1000,
    });
    expect(acpUsageEvent("t1", {})).toBeUndefined();
    expect(acpUsageEvent("t1", null)).toBeUndefined();
  });
});

describe("imageMimeTypeFromBytes", () => {
  it.each([
    {
      label: "PNG magic header",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
      expected: "image/png",
    },
    {
      label: "JPEG magic header",
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xdb]),
      expected: "image/jpeg",
    },
    {
      label: "GIF87a magic header",
      bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]),
      expected: "image/gif",
    },
    {
      label: "GIF89a magic header",
      bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
      expected: "image/gif",
    },
    {
      label: "WebP RIFF header",
      bytes: new Uint8Array([
        0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
      ]),
      expected: "image/webp",
    },
    {
      label: "RIFF WAVE (non-WebP)",
      bytes: new Uint8Array([
        0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
      ]),
      expected: undefined,
    },
    {
      label: "plain text bytes",
      bytes: Buffer.from("hello world"),
      expected: undefined,
    },
    {
      label: "empty buffer",
      bytes: new Uint8Array([]),
      expected: undefined,
    },
    {
      label: "truncated PNG header (7 bytes)",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]),
      expected: undefined,
    },
    {
      label: "truncated JPEG header (2 bytes)",
      bytes: new Uint8Array([0xff, 0xd8]),
      expected: undefined,
    },
    {
      label: "truncated WebP header (11 bytes)",
      bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42]),
      expected: undefined,
    },
  ])("detects $label", ({ bytes, expected }) => {
    expect(imageMimeTypeFromBytes(bytes)).toBe(expected);
  });
});

describe("resolveLinuxCaBundlePath", () => {
  it("returns undefined off Linux or when SSL_CERT_FILE/SSL_CERT_DIR is already configured", () => {
    const alwaysExists = () => true;
    expect(resolveLinuxCaBundlePath({}, "darwin", alwaysExists)).toBeUndefined();
    expect(resolveLinuxCaBundlePath({}, "win32", alwaysExists)).toBeUndefined();
    expect(
      resolveLinuxCaBundlePath({ SSL_CERT_FILE: "/custom/ca.pem" }, "linux", alwaysExists),
    ).toBeUndefined();
    expect(resolveLinuxCaBundlePath({ SSL_CERT_FILE: "" }, "linux", alwaysExists)).toBeUndefined();
    expect(
      resolveLinuxCaBundlePath({ SSL_CERT_DIR: "/custom/certs" }, "linux", alwaysExists),
    ).toBeUndefined();
  });

  it("prefers an existing absolute NIX_SSL_CERT_FILE and otherwise selects the first existing system bundle", () => {
    expect(
      resolveLinuxCaBundlePath(
        { NIX_SSL_CERT_FILE: "/nix/store/ca-bundle.crt" },
        "linux",
        (path) => path === "/nix/store/ca-bundle.crt" || path === "/etc/ssl/certs/ca-bundle.crt",
      ),
    ).toBe("/nix/store/ca-bundle.crt");

    // Relative NIX_SSL_CERT_FILE is ignored even if exists() returns true.
    expect(
      resolveLinuxCaBundlePath(
        { NIX_SSL_CERT_FILE: "relative/ca.crt" },
        "linux",
        (path) => path === "relative/ca.crt" || path === "/etc/ssl/certs/ca-certificates.crt",
      ),
    ).toBe("/etc/ssl/certs/ca-certificates.crt");

    expect(
      resolveLinuxCaBundlePath({}, "linux", (path) => path === "/etc/pki/tls/certs/ca-bundle.crt"),
    ).toBe("/etc/pki/tls/certs/ca-bundle.crt");

    expect(resolveLinuxCaBundlePath({}, "linux", () => false)).toBeUndefined();
  });
});
