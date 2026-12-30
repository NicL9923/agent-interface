#!/usr/bin/env node
// An encrypted copy of everything a rebuilt host needs, sent somewhere else. See docs/Backups.md.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, createWriteStream, existsSync } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { createGzip } from "node:zlib";
import {
  expired,
  listDirectory,
  removeIfPresent,
  removeStalePartials,
  sha256File,
  snapshotDatabase,
  stampNow,
  stampOf,
  syncPath,
  vaultKey,
} from "./backup-lib.mjs";
import { encryptStream, fingerprint, generateBackupKeys, readPublicKey } from "./bundle-crypto.ts";

const usage =
  "Usage: node .agents/tools/offhost-backup.mjs keygen DIRECTORY\n" +
  "       node .agents/tools/offhost-backup.mjs run --env APP_ENV_FILE [--list]";
const bundleName = /^wildbots-\d{4}-\d{2}-\d{2}T[\d.-]+Z-[a-f0-9]{8}\.wbb$/;
const shQuote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
const settingList = (value) =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
const within = (path, parent) => path === parent || path.startsWith(parent + sep);

async function keygen(directory) {
  const target = resolve(directory);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = generateBackupKeys();
  const privateKeyPath = join(target, "wildbots-backup.key");
  const publicKeyPath = join(target, "wildbots-backup.pub");
  // wx: never overwrite a key that existing bundles may depend on.
  await writeFile(privateKeyPath, privateKey, { flag: "wx", mode: 0o600 });
  await writeFile(publicKeyPath, publicKey, { flag: "wx", mode: 0o644 });
  return {
    keyId: fingerprint(readPublicKey(publicKey)),
    privateKeyPath,
    publicKeyPath,
  };
}

function localTransport(directory) {
  const at = (name) => join(directory, name);
  return {
    describe: directory,
    // Never created here: a missing folder is usually a drive or share that is not mounted.
    async prepare() {
      if (!(await stat(directory).catch(() => undefined))?.isDirectory())
        throw new Error(`The destination folder ${directory} does not exist.`);
    },
    async upload(name, source) {
      await pipeline(source, createWriteStream(at(name), { flags: "wx", mode: 0o600 }));
      await syncPath(at(name));
    },
    measure: (name) => sha256File(at(name)),
    async commit(partial, name) {
      await rename(at(partial), at(name));
      await syncPath(directory);
    },
    list: () => listDirectory(directory),
    remove: (name) => removeIfPresent(at(name)),
  };
}

function sshTransport(host, directory, { homeDir = homedir(), env = process.env } = {}) {
  // Naming the user's own config skips /etc/ssh, whose files look foreign-owned inside a systemd
  // user unit's sandbox and make ssh refuse to start.
  const config = join(homeDir, ".ssh", "config");
  const options = [
    ...(existsSync(config) ? ["-F", config] : []),
    ...["BatchMode=yes", "ConnectTimeout=20", "ServerAliveInterval=15", "ServerAliveCountMax=8"]
      .map((option) => ["-o", option])
      .flat(),
    "-T",
    "--",
    host,
  ];
  async function run(command, source) {
    const child = spawn("ssh", [...options, command], {
      env,
      stdio: [source ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const output = { stdout: "", stderr: "" };
    for (const channel of ["stdout", "stderr"])
      child[channel].setEncoding("utf8").on("data", (text) => (output[channel] += text));
    const exited = new Promise((done, failed) => child.on("error", failed).on("close", done));
    const [sent, code] = await Promise.allSettled([
      source ? pipeline(source, child.stdin) : undefined,
      exited,
    ]);
    if (code.status === "rejected") throw code.reason;
    if (code.value !== 0)
      throw new Error(`ssh to ${host} failed (${code.value}): ${output.stderr.trim()}`);
    if (sent.status === "rejected") throw sent.reason;
    return output.stdout;
  }
  const at = (name) => shQuote(`${directory}/${name}`);
  return {
    describe: `${host}:${directory}`,
    prepare: () => run(`umask 077 && mkdir -p -- ${shQuote(directory)}`),
    upload: (name, source) => run(`umask 077 && cat > ${at(name)}`, source),
    async measure(name) {
      const [size, hash] = (await run(`wc -c < ${at(name)} && sha256sum < ${at(name)}`)).split(
        "\n",
      );
      return { bytes: Number(size.trim()), sha256: hash?.trim().split(/\s+/)[0] };
    },
    commit: (partial, name) => run(`mv -f -- ${at(partial)} ${at(name)}`),
    list: async () =>
      (await run(`ls -1 -- ${shQuote(directory)}`)).split("\n").filter((name) => name),
    remove: (name) => run(`rm -f -- ${at(name)}`),
  };
}

function parseDestination(value, transportOptions) {
  if (value.startsWith("/")) return localTransport(resolve(value));
  const remote = /^((?:[A-Za-z0-9._-]+@)?[A-Za-z0-9._][A-Za-z0-9._-]*):([^\0\r\n]+)$/.exec(value);
  const directory = remote?.[2].replace(/^~\//, "").replace(/(?<=.)\/+$/, "");
  if (!remote || !directory || directory.startsWith("~") || directory.startsWith("-"))
    throw new Error("OFFHOST_BACKUP_DESTINATION must be an absolute folder or HOST:FOLDER.");
  return sshTransport(remote[1], directory, transportOptions);
}

async function readable(path, what) {
  try {
    await access(path, constants.R_OK);
    return await realpath(path);
  } catch (error) {
    throw new Error(`Cannot read ${what} at ${path} (${error.code}).`, { cause: error });
  }
}

/** What goes in the bundle. Anything configured but missing is an error, never a silent omission. */
async function planBundle(env, envFile, homeDir = homedir()) {
  const database = resolve(env.APP_DATABASE);
  const data = dirname(database);
  const member = (path) => path.slice(1);
  const items = { envFile: await readable(envFile, "the environment file") };
  items.workspaceRoot = await readable(
    resolve(env.WILDBOTS_WORKSPACE_ROOT?.trim() || join(data, "harness")),
    "the harness workspace folder",
  );
  if (env.APNS_PRIVATE_KEY_FILE)
    items.apnsKey = await readable(resolve(env.APNS_PRIVATE_KEY_FILE), "the APNs key");
  if (env.HEADNET_VAULT_PASSWORD_FILE)
    items.headnetPassword = await readable(
      resolve(env.HEADNET_VAULT_PASSWORD_FILE),
      "the Headnet Vault password file",
    );
  const tls = resolve(env.DIRECT_TLS_DIR || join(data, "direct-tls"));
  if (env.DIRECT_TLS_DIR || existsSync(tls))
    items.directTls = await readable(tls, "the direct route certificate folder");
  const units = join(homeDir, ".config", "systemd", "user");
  items.units = await Promise.all(
    (await listDirectory(units))
      .filter((name) => /^(agent-interface|wildbots)/.test(name))
      .map((name) => readable(join(units, name), "a service unit")),
  );
  const configured = async (key) =>
    await Promise.all(
      settingList(env[key]).map((path) => {
        if (!path.startsWith("/")) throw new Error(`${key} must list absolute paths.`);
        return readable(path, `the path in ${key}`);
      }),
    );
  items.signins = await configured("OFFHOST_BACKUP_SIGNIN_PATHS");
  items.extra = await configured("OFFHOST_BACKUP_EXTRA_PATHS");

  // Provider sign-ins inside the workspace stay behind unless the whole folder is named.
  const auth = join(items.workspaceRoot, "auth");
  const includeAuth = items.signins.some((path) => within(auth, path));
  if (!includeAuth && [...items.signins, ...items.extra].some((path) => within(path, auth)))
    throw new Error(`To include provider account sign-ins, list the whole folder ${auth}.`);
  const paths = [...new Set(Object.values(items).flat())];
  const roots = paths.filter(
    (path) => !paths.some((other) => other !== path && within(path, other)),
  );
  return {
    database,
    members: roots.map(member),
    exclude: includeAuth ? [] : [member(auth)],
    manifest: {
      format: 1,
      createdAt: new Date().toISOString(),
      database: "wildbots-bundle/app.sqlite",
      ...Object.fromEntries(
        Object.entries(items).map(([key, value]) => [
          key,
          Array.isArray(value) ? value.map(member) : member(value),
        ]),
      ),
      providerSignIns: includeAuth,
    },
  };
}

async function archive(plan, staging, env = process.env) {
  const child = spawn(
    "tar",
    [
      "--create",
      "--file=-",
      "--format=posix",
      // Reported below, so one unreadable workspace file cannot stop every future backup.
      "--ignore-failed-read",
      "--anchored",
      "--no-wildcards",
      ...plan.exclude.map((path) => `--exclude=${path}`),
      `--directory=${staging}`,
      "wildbots-bundle",
      "--directory=/",
      ...plan.members,
    ],
    { env: { ...env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text) => (errors += text));
  const exited = new Promise((done, failed) => child.on("error", failed).on("close", done));
  return {
    stream: child.stdout,
    stop: () => child.kill(),
    /** The files tar could not read. Exit status 1 only means a file changed while being read. */
    async finish() {
      const code = await exited;
      if (code !== 0 && code !== 1) throw new Error(`tar failed (${code}): ${errors.trim()}`);
      return errors.split("\n").filter((line) => /: Warning: Cannot /.test(line));
    },
  };
}

export async function runOffhostBackup(
  envFile,
  { listOnly = false, homeDir = homedir(), env: processEnv = process.env } = {},
) {
  const env = parseEnv(await readFile(envFile, "utf8"));
  for (const key of [
    "OFFHOST_BACKUP_DESTINATION",
    "OFFHOST_BACKUP_PUBLIC_KEY",
    "APP_DATABASE",
    "APP_BACKUP_DIR",
  ])
    if (!env[key]) throw new Error(`Set ${key} in ${envFile}. Nothing was backed up.`);
  const keep = (key, fallback) => {
    const value = Number(env[key] || fallback);
    if (!Number.isInteger(value) || value < 1) throw new Error(`${key} must be at least 1.`);
    return value;
  };
  const retention = {
    days: keep("OFFHOST_BACKUP_KEEP_DAILY", 14),
    weeks: keep("OFFHOST_BACKUP_KEEP_WEEKLY", 8),
  };
  const recipient = readPublicKey(await readFile(resolve(env.OFFHOST_BACKUP_PUBLIC_KEY), "utf8"));
  const transport = parseDestination(env.OFFHOST_BACKUP_DESTINATION, { homeDir, env: processEnv });
  const plan = await planBundle(env, resolve(envFile), homeDir);
  if (listOnly) {
    return {
      listOnly: true,
      destination: transport.describe,
      keyId: fingerprint(recipient),
      database: plan.database,
      members: plan.members,
      exclude: plan.exclude,
    };
  }

  const backups = resolve(env.APP_BACKUP_DIR);
  await mkdir(backups, { recursive: true, mode: 0o700 });
  await removeStalePartials(backups, /^\.offhost-staging-/);
  const staging = await mkdtemp(join(backups, ".offhost-staging-"));
  const name = `wildbots-${stampNow()}-${randomBytes(4).toString("hex")}.wbb`;
  const partial = `${name}.partial`;
  try {
    const bundle = join(staging, "wildbots-bundle");
    await mkdir(bundle);
    const copy = join(bundle, "app.sqlite");
    await snapshotDatabase(plan.database, copy);
    const database = new DatabaseSync(copy, { readOnly: true });
    try {
      plan.manifest.vaultKey = vaultKey(database, env).source;
    } finally {
      database.close();
      for (const suffix of ["-shm", "-wal"]) await removeIfPresent(`${copy}${suffix}`);
    }
    await writeFile(join(bundle, "manifest.json"), JSON.stringify(plan.manifest, null, 2));

    await transport.prepare();
    const tar = await archive(plan, staging, processEnv);
    const hash = createHash("sha256");
    let bytes = 0;
    const measured = new PassThrough({
      transform(chunk, _encoding, done) {
        hash.update(chunk);
        bytes += chunk.length;
        done(null, chunk);
      },
    });
    const encrypted = pipeline(tar.stream, createGzip(), encryptStream(recipient), measured);
    let skipped;
    let sha256;
    try {
      const [sent, produced] = await Promise.allSettled([
        transport.upload(partial, measured),
        encrypted,
      ]);
      // The destination's own error explains a broken pipe better than the pipe does.
      if (sent.status === "rejected") throw sent.reason;
      if (produced.status === "rejected") throw produced.reason;
      skipped = await tar.finish();
      sha256 = hash.digest("hex");
      const arrived = await transport.measure(partial);
      if (arrived.bytes !== bytes || arrived.sha256 !== sha256)
        throw new Error(
          `The copy at ${transport.describe} does not match: ${arrived.bytes} of ${bytes} bytes.`,
        );
      await transport.commit(partial, name);
      const status = {
        lastSuccessAt: new Date().toISOString(),
        name,
        bytes,
        sha256,
        skippedFiles: skipped.length,
      };
      const file = join(backups, "offhost-status.json");
      await writeFile(`${file}.partial`, `${JSON.stringify(status)}\n`, { mode: 0o600 });
      await rename(`${file}.partial`, file);
    } catch (error) {
      tar.stop();
      await transport.remove(partial).catch(() => {});
      throw error;
    }

    const remote = await transport.list();
    const old = expired(
      remote.filter((file) => bundleName.test(file)),
      retention,
    ).filter((file) => file !== name);
    // Partials older than a day were left by a run that died mid-transfer.
    const stale = remote.filter(
      (file) =>
        file.endsWith(".partial") &&
        bundleName.test(file.slice(0, -".partial".length)) &&
        stampOf(file) < Date.now() - 24 * 3600_000,
    );
    for (const file of [...old, ...stale]) await transport.remove(file);
    return {
      listOnly: false,
      destination: transport.describe,
      name,
      bytes,
      sha256,
      skipped,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.umask(0o077);
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { env: { type: "string" }, list: { type: "boolean", default: false } },
  });
  const [command, argument, ...rest] = positionals;
  try {
    if (command === "keygen" && argument && !rest.length) {
      const created = await keygen(argument);
      console.log(
        `Key ${created.keyId} created.\n` +
          `Private key: ${created.privateKeyPath}  (store it away from the server; without it no backup can be read)\n` +
          `Public key:  ${created.publicKeyPath}  (copy only this file to the server)`,
      );
    } else if (command === "run" && !argument && values.env) {
      const result = await runOffhostBackup(values.env, { listOnly: values.list });
      if (result.listOnly) {
        console.log(`Destination: ${result.destination}\nKey: ${result.keyId}`);
        console.log(
          ["Database: " + result.database, ...result.members.map((path) => `/${path}`)].join("\n"),
        );
        for (const path of result.exclude) console.log(`Excluded: /${path}`);
      } else {
        console.log(
          `Off-host backup verified: ${result.destination}/${result.name} (${(result.bytes / 1024 ** 2).toFixed(1)} MB).`,
        );
        if (result.skipped.length)
          console.warn(
            `${result.skipped.length} file(s) could not be read:\n${result.skipped.join("\n")}`,
          );
      }
    } else throw new Error(usage);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
