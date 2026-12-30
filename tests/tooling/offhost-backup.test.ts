/** The whole loop on dummy data: back up, encrypt, transfer, restore and verify. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decryptStream,
  encryptStream,
  generateBackupKeys,
  readPrivateKey,
  readPublicKey,
} from "../../.agents/tools/bundle-crypto.ts";
// @ts-expect-error plain ESM script without .d.ts
import { runOffhostBackup } from "../../.agents/tools/offhost-backup.mjs";
// @ts-expect-error plain ESM script without .d.ts
import { restoreBundle } from "../../.agents/tools/restore-app.mjs";
import { createWorkspaceFileStore } from "../../src/server/harness/workspace-files.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { Store } from "../../src/server/store.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";

const vault = "dummy-vault-key-for-tests";

type KeyPair = { publicKey: string; privateKey: string };
type Template = {
  root: string;
  base: string;
  home: string;
  primaryKeys: KeyPair;
  otherKeys: KeyPair;
  baselineBundleName: string;
  baselineBundlePath: string;
  baselineStatus: string;
};

let template: Template;
let tmp: string;
let base: string;
let shared: string;
let backups: string;
let destination: string;
let home: string;
let envFile: string;
let keys: { private: string; public: string };

const read = (path: string) => readFileSync(path, "utf8");
const runCli = (script: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [join(tmp, "current", ".agents/tools", script), ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, ...env },
  });
const writeEnvFile = (
  target: string,
  paths: { shared: string; backups: string; destination: string; publicKey: string },
  extra: Record<string, string | undefined> = {},
) => {
  const values: Record<string, string | undefined> = {
    APP_DATABASE: join(paths.shared, "app.sqlite"),
    APP_BACKUP_DIR: paths.backups,
    WILDBOTS_VAULT_KEY: vault,
    APNS_PRIVATE_KEY_FILE: join(paths.shared, "apns.p8"),
    OFFHOST_BACKUP_DESTINATION: paths.destination,
    OFFHOST_BACKUP_PUBLIC_KEY: paths.publicKey,
    ...extra,
  };
  writeFileSync(
    target,
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
};
const settings = (extra: Record<string, string | undefined> = {}) =>
  writeEnvFile(envFile, { shared, backups, destination, publicKey: keys.public }, extra);
const offhost = (env?: NodeJS.ProcessEnv) =>
  runOffhostBackup(envFile, { homeDir: home, ...(env ? { env } : {}) });
const bundles = (folder = destination) =>
  readdirSync(folder)
    .filter((name) => name.endsWith(".wbb"))
    .sort();
const restore = (bundle: string, into: string, key = keys.private) =>
  restoreBundle(bundle, key, into);
async function backedUp() {
  const result = await offhost();
  if (result.listOnly) throw new Error("Expected backup run, got listOnly result.");
  return join(destination, result.name);
}
function copyBaselineBundle(destDir = destination): string {
  const dest = join(destDir, template.baselineBundleName);
  copyFileSync(template.baselineBundlePath, dest);
  return dest;
}
function writeKeys(dir: string, pair: KeyPair) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const priv = join(dir, "wildbots-backup.key");
  const pub = join(dir, "wildbots-backup.pub");
  writeFileSync(priv, pair.privateKey, { mode: 0o600 });
  writeFileSync(pub, pair.publicKey, { mode: 0o644 });
  return { private: priv, public: pub };
}
async function seedHousehold(targetShared: string): Promise<string> {
  mkdirSync(targetShared, { recursive: true });
  writeFileSync(join(targetShared, "apns.p8"), "dummy apns key\n");
  vi.stubEnv("WILDBOTS_VAULT_KEY", vault);
  try {
    const store = new Store(join(targetShared, "app.sqlite"));
    store.secrets.setSecret({ kind: "household", id: "" }, "gate_code", "open-sesame", "one");
    const bot = { id: "ranch", shared: true } as ManagedBotRecord;
    const workspace = join(targetShared, "harness");
    const files = createWorkspaceFileStore({
      workspaceRoot: workspace,
      files: fileSigner(store.files.fileKeys()),
      getBot: () => bot,
      requireBot: () => bot,
      effectiveOsUserFor: () => undefined,
      isDeleting: () => false,
      isClosed: () => false,
      assertOpen: () => {},
      trackPreparation: (_botId, work) => work,
    });
    const upload = await files.upload("ranch", {
      name: "gate.txt",
      mime: "text/plain",
      data: Buffer.from("north gate"),
    });
    store.queue.enqueue({
      botId: "ranch",
      requestId: "one",
      senderId: "one",
      senderName: "One",
      text: "see attached",
      files: [upload],
    });
    store.close();
    mkdirSync(join(workspace, "workspaces/ranch"), { recursive: true });
    // Incompressible, so a bundle spans several encrypted chunks.
    writeFileSync(join(workspace, "workspaces/ranch/photo.bin"), randomBytes(300_000));
    mkdirSync(join(workspace, "auth/account"), { recursive: true });
    writeFileSync(join(workspace, "auth/account/token.json"), '{"token":"dummy"}');
    return upload.id;
  } finally {
    vi.unstubAllEnvs();
  }
}

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "wildbots-offhost-tpl-"));
  const tplBase = join(root, "app base");
  const tplShared = join(tplBase, "shared");
  const tplHome = join(root, "home");
  mkdirSync(join(tplHome, ".config/systemd/user"), { recursive: true });
  writeFileSync(join(tplHome, ".config/systemd/user/agent-interface.service"), "[Service]\n");
  const primaryKeys = generateBackupKeys();
  const otherKeys = generateBackupKeys();
  await seedHousehold(tplShared);

  // Create one immutable baseline bundle from a separate scratch copy so template data stays untouched.
  const seedKeys = writeKeys(join(root, "seed-keys"), primaryKeys);
  const seedBackups = join(root, "seed-backups");
  const seedDest = join(root, "seed-dest");
  const seedEnv = join(root, "seed.env");
  mkdirSync(seedDest, { recursive: true });
  writeEnvFile(seedEnv, {
    shared: tplShared,
    backups: seedBackups,
    destination: seedDest,
    publicKey: seedKeys.public,
  });
  const seedResult = await runOffhostBackup(seedEnv, { homeDir: tplHome });
  if (seedResult.listOnly) throw new Error("Expected baseline backup bundle.");
  template = {
    root,
    base: tplBase,
    home: tplHome,
    primaryKeys,
    otherKeys,
    baselineBundleName: seedResult.name,
    baselineBundlePath: join(seedDest, seedResult.name),
    baselineStatus: read(join(seedBackups, "offhost-status.json")),
  };
});

afterAll(() => {
  rmSync(template.root, { recursive: true, force: true });
});

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "wildbots-offhost-"));
  // systemd runs the tools through the current release symlink.
  symlinkSync(resolve("."), join(tmp, "current"), "dir");
  base = join(tmp, "app base");
  shared = join(base, "shared");
  backups = join(base, "backups");
  destination = join(tmp, "nas");
  home = join(tmp, "home");
  envFile = join(shared, "app.env");
  cpSync(template.base, base, { recursive: true });
  cpSync(template.home, home, { recursive: true });
  mkdirSync(destination, { recursive: true });
  keys = writeKeys(join(tmp, "keys"), template.primaryKeys);
  settings();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const under = (root: string, path: string) => join(root, path.slice(1));

describe("off-host backup and restore", () => {
  it("generates an X25519 keypair via CLI with restrictive modes and refuses to overwrite", () => {
    const keyDir = join(tmp, "cli-keys");
    const created = runCli("offhost-backup.mjs", ["keygen", keyDir]);
    expect(created.status, created.stderr).toBe(0);
    expect(created.stdout).toContain("created.");
    expect(statSync(join(keyDir, "wildbots-backup.key")).mode & 0o777).toBe(0o600);
    // CLI sets umask 0077 before writing both files.
    expect(statSync(join(keyDir, "wildbots-backup.pub")).mode & 0o777).toBe(0o600);
    const overwrite = runCli("offhost-backup.mjs", ["keygen", keyDir]);
    expect(overwrite.status).toBe(1);
    expect(overwrite.stderr).toMatch(/EEXIST|exists/i);
  });

  it("restores onto an empty folder after the host is gone, and proves the data opens", async () => {
    // Seed directly into this test's shared path so signed upload paths match the restored root.
    rmSync(base, { recursive: true, force: true });
    const uploadId = await seedHousehold(shared);
    settings();

    const backupCli = runCli("offhost-backup.mjs", ["run", "--env", envFile]);
    expect(backupCli.status, backupCli.stderr).toBe(0);
    const bundle = join(destination, bundles().at(-1)!);
    const status = JSON.parse(read(join(backups, "offhost-status.json")));
    expect(status).toMatchObject({ skippedFiles: 0, bytes: statSync(bundle).size });
    expect(readdirSync(backups)).toEqual(["offhost-status.json"]);
    expect(readdirSync(destination)).toEqual([status.name]);
    expect(statSync(bundle).mode & 0o777).toBe(0o600);
    // Nothing readable leaves the host.
    expect(readFileSync(bundle).includes(vault)).toBe(false);
    expect(readFileSync(bundle).includes("dummy apns key")).toBe(false);

    const photo = readFileSync(join(shared, "harness/workspaces/ranch/photo.bin"));
    rmSync(base, { recursive: true, force: true });
    const target = join(tmp, "restored");
    const result = runCli("restore-app.mjs", ["--key", keys.private, "--into", target, bundle]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("database integrity check passed");
    expect(result.stdout).toContain("one saved secret decrypted");
    expect(result.stdout).toContain("1 linked upload(s) open");

    const restored = under(target, shared);
    expect(read(join(restored, "app.env"))).toContain(vault);
    expect(read(join(restored, "apns.p8"))).toBe("dummy apns key\n");
    expect(readFileSync(join(restored, "harness/workspaces/ranch/photo.bin")).equals(photo)).toBe(
      true,
    );
    expect(
      existsSync(under(target, join(home, ".config/systemd/user/agent-interface.service"))),
    ).toBe(true);
    expect(existsSync(join(restored, "harness/auth"))).toBe(false);

    // The server, started on the restored copy, serves the link people already have.
    vi.stubEnv("WILDBOTS_VAULT_KEY", vault);
    const store = new Store(join(target, "wildbots-bundle/app.sqlite"));
    try {
      const bot = { id: "ranch", shared: true } as ManagedBotRecord;
      const files = createWorkspaceFileStore({
        workspaceRoot: join(restored, "harness"),
        files: fileSigner(store.files.fileKeys()),
        getBot: () => bot,
        requireBot: () => bot,
        effectiveOsUserFor: () => undefined,
        isDeleting: () => false,
        isClosed: () => false,
        assertOpen: () => {},
        trackPreparation: (_botId, work) => work,
      });
      const download = await files.download(uploadId, 100, "ranch");
      expect(await new Response(download.body).text()).toBe("north gate");
    } finally {
      store.close();
    }
  });

  it("includes provider sign-ins only when their folder is named", async () => {
    settings({ OFFHOST_BACKUP_SIGNIN_PATHS: join(shared, "harness/auth") });
    const target = join(tmp, "restored");
    const restored = await restore(await backedUp(), target);
    expect(restored.exitCode).toBe(0);
    expect(read(join(under(target, shared), "harness/auth/account/token.json"))).toContain("dummy");

    settings({ OFFHOST_BACKUP_SIGNIN_PATHS: join(shared, "harness/auth/account") });
    await expect(offhost()).rejects.toThrow("list the whole folder");
  });

  it.each([
    ["a flipped byte", (data: Buffer) => flip(data, data.length >> 1)],
    ["a flipped header byte", (data: Buffer) => flip(data, 40)],
    ["a missing last byte", (data: Buffer) => data.subarray(0, -1)],
    // Header plus two whole chunks: every remaining chunk is genuine, only the end is gone.
    ["truncation at a chunk boundary", (data: Buffer) => data.subarray(0, 75 + 2 * 65552)],
    ["a truncated header", (data: Buffer) => data.subarray(0, 30)],
    ["appended bytes", (data: Buffer) => Buffer.concat([data, Buffer.alloc(32)])],
  ])("refuses a bundle with %s and leaves no half restore", async (_case, damage) => {
    const bundle = join(tmp, "damaged.wbb");
    writeFileSync(bundle, damage(readFileSync(template.baselineBundlePath)));
    const target = join(tmp, "restored");
    await expect(restore(bundle, target)).rejects.toThrow(
      /damaged|not a WildBots|Wrong private key/,
    );
    expect(readdirSync(target)).toEqual([]);
  });

  it("names the key a bundle needs, and never restores over existing files", async () => {
    const bundle = copyBaselineBundle();
    const other = writeKeys(join(tmp, "other"), template.otherKeys);
    const target = join(tmp, "restored");
    await expect(restore(bundle, target, other.private)).rejects.toThrow("Wrong private key");
    expect(readdirSync(target)).toEqual([]);

    writeFileSync(join(target, "keep.txt"), "mine");
    await expect(restore(bundle, target)).rejects.toThrow("not empty");
    expect(read(join(target, "keep.txt"))).toBe("mine");
  });

  describe("when tar exits before the bundle ends", () => {
    /** A good bundle with 2 MB after the archive, and a tar that never reads that far. */
    async function longBundle() {
      const archive = gunzipSync(
        await buffer(
          Readable.from([readFileSync(template.baselineBundlePath)]).pipe(
            decryptStream(readPrivateKey(read(keys.private))),
          ),
        ),
      );
      const bundle = await buffer(
        Readable.from([gzipSync(Buffer.concat([archive, randomBytes(2_000_000)]))]).pipe(
          encryptStream(readPublicKey(read(keys.public))),
        ),
      );
      const bin = join(tmp, "bin");
      mkdirSync(bin, { recursive: true });
      const real = spawnSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).stdout.trim();
      writeFileSync(join(bin, "tar"), `#!/bin/sh\nhead -c ${archive.length} | ${real} "$@"\n`, {
        mode: 0o755,
      });
      const path = join(tmp, "long.wbb");
      const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
      return {
        write: (data: Buffer) => writeFileSync(path, data),
        bundle,
        restore: () => restoreBundle(path, keys.private, join(tmp, "restored"), { env }),
      };
    }

    it("still restores", async () => {
      const long = await longBundle();
      long.write(long.bundle);
      const result = await long.restore();
      expect(result.exitCode).toBe(0);
      expect(result.heading).toContain("Restore verified");
    });

    it("still authenticates the rest, and keeps nothing from a damaged bundle", async () => {
      const long = await longBundle();
      const damaged = Buffer.from(long.bundle);
      damaged[damaged.length - 1]! ^= 1;
      long.write(damaged);
      await expect(long.restore()).rejects.toThrow("could not be authenticated");
      expect(readdirSync(join(tmp, "restored"))).toEqual([]);
    });
  });

  it("sends nothing and keeps the earlier bundles when the database is empty", async () => {
    const earlier = copyBaselineBundle();
    mkdirSync(backups, { recursive: true });
    writeFileSync(join(backups, "offhost-status.json"), template.baselineStatus);
    for (const suffix of ["", "-shm", "-wal"])
      rmSync(join(shared, `app.sqlite${suffix}`), { force: true });
    writeFileSync(join(shared, "app.sqlite"), "");
    settings({ WILDBOTS_VAULT_KEY: undefined, OFFHOST_BACKUP_KEEP_DAILY: "1" });
    await expect(offhost()).rejects.toThrow("not a WildBots database");
    expect(bundles()).toEqual([earlier.split("/").at(-1)]);
    expect(read(join(backups, "offhost-status.json"))).toBe(template.baselineStatus);
  });

  it("fails a restore of a bundle that holds no WildBots database", async () => {
    const staging = join(tmp, "empty-bundle");
    mkdirSync(join(staging, "wildbots-bundle"), { recursive: true });
    writeFileSync(join(staging, "wildbots-bundle/app.sqlite"), "");
    writeFileSync(join(staging, "wildbots-bundle/app.env"), "");
    writeFileSync(
      join(staging, "wildbots-bundle/manifest.json"),
      JSON.stringify({
        format: 1,
        database: "wildbots-bundle/app.sqlite",
        envFile: "wildbots-bundle/app.env",
        workspaceRoot: "wildbots-bundle",
      }),
    );
    const tar = spawnSync("tar", ["-c", `--directory=${staging}`, "wildbots-bundle"]);
    const bundle = join(tmp, "empty.wbb");
    const encrypted = await buffer(
      Readable.from([gzipSync(tar.stdout)]).pipe(encryptStream(readPublicKey(read(keys.public)))),
    );
    writeFileSync(bundle, encrypted);
    await expect(restore(bundle, join(tmp, "restored"))).rejects.toThrow("not a WildBots database");
  });

  it("backs up and restores a household nobody has signed into yet", async () => {
    for (const suffix of ["", "-shm", "-wal"])
      rmSync(join(shared, `app.sqlite${suffix}`), { force: true });
    rmSync(join(shared, "harness/uploads"), { recursive: true });
    new Store(join(shared, "app.sqlite")).close();
    settings({ WILDBOTS_VAULT_KEY: undefined });
    const result = await restore(await backedUp(), join(tmp, "restored"));
    expect(result.exitCode).toBe(0);
    expect(result.results.join("\n")).toContain("0 people, 0 assistants");
  });

  it("fails a restore whose uploads are gone", async () => {
    rmSync(join(shared, "harness/uploads/ranch"), { recursive: true });
    await expect(restore(await backedUp(), join(tmp, "restored"))).rejects.toThrow(
      "None of the 1 uploads",
    );
  });

  it("distinguishes incomplete upload recovery from full verification and supports --strict-uploads", async () => {
    const store = new Store(join(shared, "app.sqlite"));
    const bot = { id: "ranch", shared: true } as ManagedBotRecord;
    const workspace = join(shared, "harness");
    const files = createWorkspaceFileStore({
      workspaceRoot: workspace,
      files: fileSigner(store.files.fileKeys()),
      getBot: () => bot,
      requireBot: () => bot,
      effectiveOsUserFor: () => undefined,
      isDeleting: () => false,
      isClosed: () => false,
      assertOpen: () => {},
      trackPreparation: (_botId, work) => work,
    });
    const second = await files.upload("ranch", {
      name: "second.txt",
      mime: "text/plain",
      data: Buffer.from("second"),
    });
    store.queue.enqueue({
      botId: "ranch",
      requestId: "two",
      senderId: "one",
      senderName: "One",
      text: "second attached",
      files: [second],
    });
    store.close();
    const secondPayload = JSON.parse(
      Buffer.from(second.id.split(".")[2]!, "base64url").toString("utf8"),
    ) as { path: string };
    rmSync(secondPayload.path);

    const bundle = await backedUp();
    const lenientDir = join(tmp, "restored-lenient");
    const lenient = await restore(bundle, lenientDir);
    expect(lenient.exitCode).toBe(0);
    expect(lenient.heading).toContain("Restore incomplete");
    expect(lenient.heading).not.toContain("Restore verified");
    expect(lenient.results.join("\n")).toContain(
      "1 linked upload(s) open; 1 linked upload(s) are missing",
    );
    expect(existsSync(join(lenientDir, "wildbots-bundle/manifest.json"))).toBe(true);

    const strictDir = join(tmp, "restored-strict");
    const strict = runCli("restore-app.mjs", [
      "--key",
      keys.private,
      "--into",
      strictDir,
      "--strict-uploads",
      bundle,
    ]);
    expect(strict.status).toBe(2);
    expect(strict.stdout).toContain("Restore incomplete");
    expect(strict.stderr).toContain("Strict upload check failed");
    expect(existsSync(join(strictDir, "wildbots-bundle/manifest.json"))).toBe(true);
  });

  it.each([
    [{ OFFHOST_BACKUP_DESTINATION: undefined }, "Set OFFHOST_BACKUP_DESTINATION"],
    [{ OFFHOST_BACKUP_PUBLIC_KEY: undefined }, "Set OFFHOST_BACKUP_PUBLIC_KEY"],
    [{ OFFHOST_BACKUP_DESTINATION: "nas" }, "absolute folder or HOST:FOLDER"],
    [{ OFFHOST_BACKUP_DESTINATION: "-oProxyCommand=x:y" }, "absolute folder or HOST:FOLDER"],
    [{ OFFHOST_BACKUP_DESTINATION: "/nowhere/unmounted" }, "does not exist"],
    [{ APNS_PRIVATE_KEY_FILE: "/nowhere/apns.p8" }, "Cannot read the APNs key"],
    [{ OFFHOST_BACKUP_EXTRA_PATHS: "/nowhere/Caddyfile" }, "OFFHOST_BACKUP_EXTRA_PATHS"],
    [{ WILDBOTS_VAULT_KEY: undefined }, "environment file does not set it"],
    [{ WILDBOTS_VAULT_KEY: "another-key" }, "not the key that encrypted"],
  ])("refuses to publish anything with %o", async (change, message) => {
    settings(change);
    await expect(offhost()).rejects.toThrow(message);
    expect(readdirSync(destination)).toEqual([]);
    expect(existsSync(join(backups, "offhost-status.json"))).toBe(false);
    if (existsSync(backups)) expect(readdirSync(backups)).toEqual([]);
  });

  it("refuses a private key where the public key belongs", async () => {
    settings({ OFFHOST_BACKUP_PUBLIC_KEY: keys.private });
    await expect(offhost()).rejects.toThrow("holds a private key");
    expect(readdirSync(destination)).toEqual([]);
  });

  it("keeps a rolling history at the destination and leaves other files alone", async () => {
    const named = (date: string) => `wildbots-${date}T06-00-00.000Z-0000000a.wbb`;
    const days = Array.from({ length: 20 }, (_, i) =>
      named(`2026-01-${String(i + 1).padStart(2, "0")}`),
    );
    for (const name of [...days, "family-photos.wbb", `${days[0]}.partial`])
      writeFileSync(join(destination, name), "x");
    settings({ OFFHOST_BACKUP_KEEP_DAILY: "3", OFFHOST_BACKUP_KEEP_WEEKLY: "4" });
    await backedUp();
    const left = readdirSync(destination).sort();
    // Today and two more days, plus the newest of each of the four latest weeks.
    expect(left).toContain("family-photos.wbb");
    expect(left).not.toContain(`${days[0]}.partial`);
    expect(left.filter((name) => name.startsWith("wildbots-2026-01"))).toEqual(
      [days[10]!, days[17]!, days[18]!, days[19]!].sort(),
    );
  });

  it.skipIf(process.getuid?.() === 0)(
    "publishes without an unreadable file and says so",
    async () => {
      const secret = join(shared, "harness/workspaces/ranch/locked.txt");
      writeFileSync(secret, "x");
      chmodSync(secret, 0);
      const result = await offhost();
      expect(result.listOnly).toBe(false);
      if (!result.listOnly) expect(result.skipped).toHaveLength(1);
      expect(JSON.parse(read(join(backups, "offhost-status.json"))).skippedFiles).toBe(1);
    },
  );

  describe("over ssh", () => {
    let remote: string;
    let path: string;
    beforeEach(() => {
      remote = join(tmp, "remote-home");
      const bin = join(tmp, "bin");
      mkdirSync(remote);
      mkdirSync(bin);
      // Runs the command the way the far shell would. A full disk takes part of a file, then fails.
      writeFileSync(
        join(bin, "ssh"),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(join(tmp, "ssh.log"))}
cd ${JSON.stringify(remote)}
command="\${@: -1}"
if [ -n "\${FAKE_DISK_FULL:-}" ] && [[ "$command" == *"cat >"* ]]; then
  bash -c "\${command/cat >/head -c 1000 >}"
  echo "cat: write error: No space left on device" >&2
  exit 1
fi
if [ -n "\${FAKE_DISK_LIES:-}" ] && [[ "$command" == *"cat >"* ]]; then
  short='{ head -c 1000; cat >/dev/null; } >'
  exec bash -c "\${command/cat >/$short}"
fi
exec bash -c "$command"
`,
      );
      chmodSync(join(bin, "ssh"), 0o755);
      mkdirSync(join(home, ".ssh"));
      writeFileSync(join(home, ".ssh/config"), "Host home-nas\n");
      path = `${bin}${delimiter}${process.env.PATH}`;
      settings({ OFFHOST_BACKUP_DESTINATION: "home-nas:~/wild bots" });
    });

    it("transfers, verifies and restores, using the service user's ssh settings", async () => {
      const result = await offhost({ ...process.env, PATH: path });
      expect(result.listOnly).toBe(false);
      const folder = join(remote, "wild bots");
      expect(bundles(folder)).toHaveLength(1);
      expect(
        (await restore(join(folder, bundles(folder)[0]!), join(tmp, "restored"))).exitCode,
      ).toBe(0);
      const call = read(join(tmp, "ssh.log")).split("\n")[0];
      expect(call).toContain(`-F ${join(home, ".ssh/config")}`);
      expect(call).toContain("-o BatchMode=yes");
    });

    it.each([
      ["FAKE_DISK_FULL", "No space left on device"],
      ["FAKE_DISK_LIES", "does not match"],
    ])("keeps the last good copy and status when %s", async (fault, message) => {
      await offhost({ ...process.env, PATH: path });
      const folder = join(remote, "wild bots");
      const before = readdirSync(folder);
      const status = read(join(backups, "offhost-status.json"));
      await expect(offhost({ ...process.env, PATH: path, [fault]: "1" })).rejects.toThrow(message);
      expect(readdirSync(folder)).toEqual(before);
      expect(read(join(backups, "offhost-status.json"))).toBe(status);
      expect(readdirSync(backups)).toEqual(["offhost-status.json"]);
    });
  });
});

function flip(data: Buffer, at: number) {
  const copy = Buffer.from(data);
  copy[at]! ^= 1;
  return copy;
}
