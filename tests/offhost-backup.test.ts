/** The whole loop on dummy data: back up, encrypt, transfer, restore and verify. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decryptStream,
  encryptStream,
  readPrivateKey,
  readPublicKey,
} from "../.agents/tools/bundle-crypto.ts";
import { createWorkspaceFileStore } from "../src/server/harness/workspace-files.js";
import { fileSigner } from "../src/server/file-signer.js";
import { Store } from "../src/server/store.js";
import type { ManagedBotRecord } from "../src/shared/harness.js";

const tool = (name: string) => resolve(".agents/tools", name);
const vault = "dummy-vault-key-for-tests";

let tmp: string;
let base: string;
let shared: string;
let backups: string;
let destination: string;
let home: string;
let envFile: string;
let keys: { private: string; public: string };
let uploadId: string;

const read = (path: string) => readFileSync(path, "utf8");
const run = (script: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [tool(script), ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, ...env },
  });
const settings = (extra: Record<string, string | undefined> = {}) => {
  const values: Record<string, string | undefined> = {
    APP_DATABASE: join(shared, "app.sqlite"),
    APP_BACKUP_DIR: backups,
    WILDBOTS_VAULT_KEY: vault,
    APNS_PRIVATE_KEY_FILE: join(shared, "apns.p8"),
    OFFHOST_BACKUP_DESTINATION: destination,
    OFFHOST_BACKUP_PUBLIC_KEY: keys.public,
    ...extra,
  };
  writeFileSync(
    envFile,
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
};
const offhost = (env: NodeJS.ProcessEnv = {}) =>
  run("offhost-backup.mjs", ["run", "--env", envFile], env);
const bundles = (folder = destination) =>
  readdirSync(folder)
    .filter((name) => name.endsWith(".wbb"))
    .sort();
const restore = (bundle: string, into: string, key = keys.private) =>
  run("restore-app.mjs", ["--key", key, "--into", into, bundle]);
function backedUp() {
  const result = offhost();
  expect(result.status, result.stderr).toBe(0);
  return join(destination, bundles().at(-1)!);
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "wildbots-offhost-"));
  base = join(tmp, "app base");
  shared = join(base, "shared");
  backups = join(base, "backups");
  destination = join(tmp, "nas");
  home = join(tmp, "home");
  envFile = join(shared, "app.env");
  for (const directory of [shared, destination, join(home, ".config/systemd/user")])
    mkdirSync(directory, { recursive: true });
  writeFileSync(join(home, ".config/systemd/user/agent-interface.service"), "[Service]\n");
  writeFileSync(join(shared, "apns.p8"), "dummy apns key\n");

  expect(run("offhost-backup.mjs", ["keygen", join(tmp, "keys")]).status).toBe(0);
  keys = {
    private: join(tmp, "keys/wildbots-backup.key"),
    public: join(tmp, "keys/wildbots-backup.pub"),
  };

  // Dummy household data written by the server's own code.
  vi.stubEnv("WILDBOTS_VAULT_KEY", vault);
  const store = new Store(join(shared, "app.sqlite"));
  store.secrets.setSecret({ kind: "household", id: "" }, "gate_code", "open-sesame", "one");
  const bot = { id: "ranch", shared: true } as ManagedBotRecord;
  const workspace = join(shared, "harness");
  mkdirSync(shared, { recursive: true });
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
  uploadId = upload.id;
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
  settings();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const under = (root: string, path: string) => join(root, path.slice(1));

describe("off-host backup and restore", () => {
  it("restores onto an empty folder after the host is gone, and proves the data opens", async () => {
    const bundle = backedUp();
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
    const result = restore(bundle, target);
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

  it("includes provider sign-ins only when their folder is named", () => {
    settings({ OFFHOST_BACKUP_SIGNIN_PATHS: join(shared, "harness/auth") });
    const target = join(tmp, "restored");
    expect(restore(backedUp(), target).status).toBe(0);
    expect(read(join(under(target, shared), "harness/auth/account/token.json"))).toContain("dummy");

    settings({ OFFHOST_BACKUP_SIGNIN_PATHS: join(shared, "harness/auth/account") });
    expect(offhost().stderr).toContain("list the whole folder");
  });

  it.each([
    ["a flipped byte", (data: Buffer) => flip(data, data.length >> 1)],
    ["a flipped header byte", (data: Buffer) => flip(data, 40)],
    ["a missing last byte", (data: Buffer) => data.subarray(0, -1)],
    // Header plus two whole chunks: every remaining chunk is genuine, only the end is gone.
    ["truncation at a chunk boundary", (data: Buffer) => data.subarray(0, 75 + 2 * 65552)],
    ["a truncated header", (data: Buffer) => data.subarray(0, 30)],
    ["appended bytes", (data: Buffer) => Buffer.concat([data, Buffer.alloc(32)])],
  ])("refuses a bundle with %s and leaves no half restore", (_case, damage) => {
    const bundle = backedUp();
    writeFileSync(bundle, damage(readFileSync(bundle)));
    const target = join(tmp, "restored");
    const result = restore(bundle, target);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/damaged|not a WildBots|Wrong private key/);
    expect(readdirSync(target)).toEqual([]);
  });

  it("names the key a bundle needs, and never restores over existing files", () => {
    const bundle = backedUp();
    expect(run("offhost-backup.mjs", ["keygen", join(tmp, "other")]).status).toBe(0);
    const target = join(tmp, "restored");
    const wrong = restore(bundle, target, join(tmp, "other/wildbots-backup.key"));
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain("Wrong private key");
    expect(readdirSync(target)).toEqual([]);

    writeFileSync(join(target, "keep.txt"), "mine");
    expect(restore(bundle, target).stderr).toContain("not empty");
    expect(read(join(target, "keep.txt"))).toBe("mine");
  });

  describe("when tar exits before the bundle ends", () => {
    /** A good bundle with 2 MB after the archive, and a tar that never reads that far. */
    async function longBundle() {
      const archive = gunzipSync(
        await buffer(
          Readable.from([readFileSync(backedUp())]).pipe(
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
      return {
        write: (data: Buffer) => writeFileSync(path, data),
        bundle,
        restore: () =>
          run("restore-app.mjs", ["--key", keys.private, "--into", join(tmp, "restored"), path], {
            PATH: `${bin}${delimiter}${process.env.PATH}`,
          }),
      };
    }

    it("still restores", async () => {
      const long = await longBundle();
      long.write(long.bundle);
      const result = long.restore();
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Restore verified");
    });

    it("still authenticates the rest, and keeps nothing from a damaged bundle", async () => {
      const long = await longBundle();
      const damaged = Buffer.from(long.bundle);
      damaged[damaged.length - 1]! ^= 1;
      long.write(damaged);
      const result = long.restore();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("could not be authenticated");
      expect(readdirSync(join(tmp, "restored"))).toEqual([]);
    });
  });

  it("sends nothing and keeps the earlier bundles when the database is empty", () => {
    const earlier = backedUp();
    const status = read(join(backups, "offhost-status.json"));
    for (const suffix of ["", "-shm", "-wal"])
      rmSync(join(shared, `app.sqlite${suffix}`), { force: true });
    writeFileSync(join(shared, "app.sqlite"), "");
    settings({ WILDBOTS_VAULT_KEY: undefined, OFFHOST_BACKUP_KEEP_DAILY: "1" });
    const result = offhost();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("not a WildBots database");
    expect(bundles()).toEqual([earlier.split("/").at(-1)]);
    expect(read(join(backups, "offhost-status.json"))).toBe(status);
  });

  it("fails a restore of a bundle that holds no WildBots database", () => {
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
    return buffer(
      Readable.from([gzipSync(tar.stdout)]).pipe(encryptStream(readPublicKey(read(keys.public)))),
    ).then((encrypted) => {
      writeFileSync(bundle, encrypted);
      const result = restore(bundle, join(tmp, "restored"));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("not a WildBots database");
      expect(result.stdout).not.toContain("Restore verified");
    });
  });

  it("backs up and restores a household nobody has signed into yet", () => {
    for (const suffix of ["", "-shm", "-wal"])
      rmSync(join(shared, `app.sqlite${suffix}`), { force: true });
    rmSync(join(shared, "harness/uploads"), { recursive: true });
    new Store(join(shared, "app.sqlite")).close();
    settings({ WILDBOTS_VAULT_KEY: undefined });
    const result = restore(backedUp(), join(tmp, "restored"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("0 people, 0 assistants");
  });

  it("fails a restore whose uploads are gone", () => {
    rmSync(join(shared, "harness/uploads/ranch"), { recursive: true });
    const result = restore(backedUp(), join(tmp, "restored"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("None of the 1 uploads");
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

    const bundle = backedUp();
    const lenientDir = join(tmp, "restored-lenient");
    const lenient = restore(bundle, lenientDir);
    expect(lenient.status, lenient.stderr).toBe(0);
    expect(lenient.stdout).toContain("Restore incomplete");
    expect(lenient.stdout).not.toContain("Restore verified");
    expect(lenient.stdout).toContain("1 linked upload(s) open; 1 linked upload(s) are missing");
    expect(existsSync(join(lenientDir, "wildbots-bundle/manifest.json"))).toBe(true);

    const strictDir = join(tmp, "restored-strict");
    const strict = run("restore-app.mjs", [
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
  ])("refuses to publish anything with %o", (change, message) => {
    settings(change);
    const result = offhost();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(readdirSync(destination)).toEqual([]);
    expect(existsSync(join(backups, "offhost-status.json"))).toBe(false);
    if (existsSync(backups)) expect(readdirSync(backups)).toEqual([]);
  });

  it("refuses a private key where the public key belongs", () => {
    settings({ OFFHOST_BACKUP_PUBLIC_KEY: keys.private });
    expect(offhost().stderr).toContain("holds a private key");
    expect(readdirSync(destination)).toEqual([]);
  });

  it("keeps a rolling history at the destination and leaves other files alone", () => {
    const named = (date: string) => `wildbots-${date}T06-00-00.000Z-0000000a.wbb`;
    const days = Array.from({ length: 20 }, (_, i) =>
      named(`2026-01-${String(i + 1).padStart(2, "0")}`),
    );
    for (const name of [...days, "family-photos.wbb", `${days[0]}.partial`])
      writeFileSync(join(destination, name), "x");
    settings({ OFFHOST_BACKUP_KEEP_DAILY: "3", OFFHOST_BACKUP_KEEP_WEEKLY: "4" });
    backedUp();
    const left = readdirSync(destination).sort();
    // Today and two more days, plus the newest of each of the four latest weeks.
    expect(left).toContain("family-photos.wbb");
    expect(left).not.toContain(`${days[0]}.partial`);
    expect(left.filter((name) => name.startsWith("wildbots-2026-01"))).toEqual(
      [days[10]!, days[17]!, days[18]!, days[19]!].sort(),
    );
  });

  it.skipIf(process.getuid?.() === 0)("publishes without an unreadable file and says so", () => {
    const secret = join(shared, "harness/workspaces/ranch/locked.txt");
    writeFileSync(secret, "x");
    chmodSync(secret, 0);
    const result = offhost();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("1 file(s) could not be read");
    expect(JSON.parse(read(join(backups, "offhost-status.json"))).skippedFiles).toBe(1);
  });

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

    it("transfers, verifies and restores, using the service user's ssh settings", () => {
      const result = offhost({ PATH: path });
      expect(result.status, result.stderr).toBe(0);
      const folder = join(remote, "wild bots");
      expect(bundles(folder)).toHaveLength(1);
      expect(restore(join(folder, bundles(folder)[0]!), join(tmp, "restored")).status).toBe(0);
      const call = read(join(tmp, "ssh.log")).split("\n")[0];
      expect(call).toContain(`-F ${join(home, ".ssh/config")}`);
      expect(call).toContain("-o BatchMode=yes");
    });

    it.each([
      ["FAKE_DISK_FULL", "No space left on device"],
      ["FAKE_DISK_LIES", "does not match"],
    ])("keeps the last good copy and status when %s", (fault, message) => {
      expect(offhost({ PATH: path }).status).toBe(0);
      const folder = join(remote, "wild bots");
      const before = readdirSync(folder);
      const status = read(join(backups, "offhost-status.json"));
      const result = offhost({ PATH: path, [fault]: "1" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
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
