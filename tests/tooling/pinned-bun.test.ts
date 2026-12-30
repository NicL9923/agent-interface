/** scripts/pinned-bun.ts: the one way builds, tests, check-all, the doctor and CI get the pinned Bun. */

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cachedBun, ensurePinnedBun, findPinnedBun } from "../../scripts/pinned-bun.ts";

const PIN = "7.8.9";
let root: string;
let env: NodeJS.ProcessEnv;

/** A one-file ZIP, stored without compression: what Bun's release archives unpack to. */
function zip(name: string, content: string): Buffer {
  const data = Buffer.from(content);
  const file = Buffer.from(name);
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(file.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + file.length, 12);
  end.writeUInt32LE(local.length + file.length + data.length, 16);
  return Buffer.concat([local, file, data, central, file, end]);
}

const script = (version: string) => `#!/bin/sh\necho ${version}\n`;

function fakeBun(folder: string, version: string) {
  const file = join(root, folder, "bun");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, script(version));
  chmodSync(file, 0o755);
  return file;
}

/** Records the SHA-256 the script expects for `archive`, as .github/bun-checksums.json does. */
function publish(archive: Buffer) {
  writeFileSync(
    join(root, ".github", "bun-checksums.json"),
    JSON.stringify({ [PIN]: { "linux-x64": createHash("sha256").update(archive).digest("hex") } }),
  );
  return vi.fn(async (_url: string) => archive);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wildbots-pinned-bun-"));
  mkdirSync(join(root, ".github"));
  writeFileSync(join(root, ".bun-version"), `${PIN}\n`);
  // /usr/bin and /bin carry unzip and sh.
  env = { HOME: join(root, "home"), PATH: `${join(root, "path")}:/usr/bin:/bin` };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("finding the pinned Bun", () => {
  it("passes over another version on PATH for the pinned one, wherever it is", () => {
    fakeBun("path", "7.8.8");
    const installed = fakeBun("home/.bun/bin", PIN);
    expect(findPinnedBun({ root, env })).toBe(installed);
    expect(findPinnedBun({ root, env: { ...env, PATH: "/usr/bin:/bin" } })).toBe(installed);
  });

  it("finds nothing when no Bun is the pinned version", () => {
    fakeBun("path", "7.8.8");
    expect(findPinnedBun({ root, env })).toBeNull();
  });

  it("refuses a WILDBOTS_BUN of another version even when the pinned one is on PATH", () => {
    fakeBun("path", PIN);
    const other = fakeBun("other", "7.8.8");
    expect(() => findPinnedBun({ root, env: { ...env, WILDBOTS_BUN: other } })).toThrow(
      `WILDBOTS_BUN is ${other}, which is Bun 7.8.8. This repository pins Bun ${PIN}.`,
    );
    expect(() =>
      findPinnedBun({ root, env: { ...env, WILDBOTS_BUN: join(root, "absent") } }),
    ).toThrow("cannot run");
  });
});

describe("downloading the pinned Bun", () => {
  const ensure = (options: Partial<Parameters<typeof ensurePinnedBun>[0]> = {}) =>
    ensurePinnedBun({ root, env, platform: "linux-x64", ...options });

  it("downloads this platform's release once, then reuses it", async () => {
    const download = publish(zip("bun", script(PIN)));
    const bun = await ensure({ download });
    expect(bun).toBe(cachedBun(env, PIN, "linux-x64"));
    expect(download.mock.calls).toEqual([
      [`https://github.com/oven-sh/bun/releases/download/bun-v${PIN}/bun-linux-x64.zip`],
    ]);
    expect(await ensure({ download })).toBe(bun);
    expect(download).toHaveBeenCalledTimes(1);
    expect(readdirSync(dirname(bun))).toEqual(["bun"]);
  });

  it("keeps nothing from an archive whose SHA-256 does not match", async () => {
    publish(zip("bun", script(PIN)));
    const tampered = zip("bun", `${script(PIN)}# changed\n`);
    await expect(ensure({ download: async () => tampered })).rejects.toThrow("Checksum mismatch");
    expect(existsSync(cachedBun(env, PIN, "linux-x64"))).toBe(false);
  });

  it("keeps nothing when the downloaded binary reports another version", async () => {
    const download = publish(zip("bun", script("7.8.8")));
    await expect(ensure({ download })).rejects.toThrow(
      `The downloaded Bun reports 7.8.8, expected ${PIN}.`,
    );
    expect(readdirSync(dirname(cachedBun(env, PIN, "linux-x64")))).toEqual([]);
  });

  it("does not download when told not to, when there is no archive, or no checksum", async () => {
    const download = publish(zip("bun", script(PIN)));
    fakeBun("path", "7.8.8");
    await expect(ensure({ download, env: { ...env, WILDBOTS_BUN_DOWNLOAD: "0" } })).rejects.toThrow(
      `PATH has Bun 7.8.8 at ${join(root, "path", "bun")}. Downloading is off`,
    );
    await expect(ensure({ download, platform: "win32-x64" })).rejects.toThrow(
      "There is no pinned download for win32-x64.",
    );
    await expect(ensure({ download, platform: "linux-arm64" })).rejects.toThrow(
      "No linux-arm64 checksum",
    );
    expect(download).not.toHaveBeenCalled();
  });
});
