// Shared by the backup tools: verified SQLite copies and age-based retention. Node built-ins only.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, realpathSync } from "node:fs";
import { open, rename, stat, unlink, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { DatabaseSync, backup } from "node:sqlite";
import { createGunzip, createGzip } from "node:zlib";

// Older service hosts may lack import.meta.main. systemd uses a symlink to the active release.
export function isBackupMain(meta) {
  if (meta.main !== undefined) return meta.main;
  try {
    return realpathSync(process.argv[1]) === meta.filename;
  } catch {
    return false;
  }
}

const hour = 3600_000,
  day = 24 * hour;

export const removeIfPresent = (path) =>
  unlink(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });

export async function listDirectory(directory) {
  try {
    return await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** The UTC moment a backup or bundle name records, or undefined for a name without a real one. */
export function stampOf(name) {
  const match = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.(\d{3})Z/.exec(name);
  if (!match) return;
  const [, date, hours, minutes, seconds, millis] = match;
  const at = Date.parse(`${date}T${hours}:${minutes}:${seconds}.${millis}Z`);
  return Number.isNaN(at) ? undefined : at;
}
export const stampNow = (now = Date.now()) => new Date(now).toISOString().replaceAll(":", "-");

const dayKey = (at) => new Date(at).toISOString().slice(0, 10);
/** The Monday that starts the UTC week. */
export const weekKey = (at) => dayKey(at - ((new Date(at).getUTCDay() + 6) % 7) * day);

/**
 * The names a retention rule no longer keeps. It keeps the newest `newest` names, the newest name of
 * each of the `days` latest days that have one, and likewise for `weeks`. Days are counted from the
 * copies that exist, so a stopped timer never ages out everything. Undated names are never listed.
 */
export function expired(names, { newest = 0, days = 0, weeks = 0 }) {
  const dated = names
    .map((name) => ({ name, at: stampOf(name) }))
    .filter((entry) => entry.at !== undefined)
    .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
  const keep = new Set(dated.slice(0, newest).map((entry) => entry.name));
  for (const [limit, key] of [
    [days, dayKey],
    [weeks, weekKey],
  ]) {
    const seen = new Set();
    for (const { name, at } of dated) {
      if (seen.size === limit) break;
      if (seen.has(key(at))) continue;
      seen.add(key(at));
      keep.add(name);
    }
  }
  return dated.filter((entry) => !keep.has(entry.name)).map((entry) => entry.name);
}

export async function sha256File(path, transform) {
  const hash = createHash("sha256");
  let bytes = 0;
  const count = async (source) => {
    for await (const chunk of source) {
      hash.update(chunk);
      bytes += chunk.length;
    }
  };
  await pipeline(createReadStream(path), ...(transform ? [transform] : []), count);
  return { sha256: hash.digest("hex"), bytes };
}

export async function syncPath(path) {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Tables the server creates on every start, so a household nobody has signed into has them too. */
const WILDBOTS_TABLES = ["users", "sessions", "metadata", "managed_bots", "transcript_messages"];

/** An empty file opens as a sound database, so soundness alone proves nothing. */
export function assertWildbotsDatabase(database, what) {
  const missing = WILDBOTS_TABLES.filter((table) => !hasTable(database, table));
  if (missing.length)
    throw new Error(
      `${what} is not a WildBots database: it has no ${missing.join(", ")} table. Check APP_DATABASE.`,
    );
}

/** An online copy of a live database, including committed WAL content, checked before it counts. */
export async function snapshotDatabase(source, target) {
  const database = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(database, target);
  } finally {
    database.close();
  }
  // Opening the WAL-mode copy creates -shm and -wal sidecars.
  const copy = new DatabaseSync(target, { readOnly: true });
  try {
    const result = copy.prepare("PRAGMA quick_check").all();
    if (result.length !== 1 || result[0].quick_check !== "ok")
      throw new Error("Backup integrity check failed; existing backups were retained.");
    assertWildbotsDatabase(copy, source);
  } finally {
    copy.close();
    for (const suffix of ["-shm", "-wal"]) await removeIfPresent(`${target}${suffix}`);
  }
}

/** Publishes `completed` as a verified gzip copy of the live database, or leaves nothing behind. */
export async function writeCompressedSnapshot(source, completed) {
  const plain = `${completed.replace(/\.gz$/, "")}.partial`;
  const compressed = `${completed}.partial`;
  try {
    await snapshotDatabase(source, plain);
    await pipeline(
      createReadStream(plain),
      createGzip(),
      createWriteStream(compressed, { flags: "wx", mode: 0o600 }),
    );
    const [expected, actual] = [
      await sha256File(plain),
      await sha256File(compressed, createGunzip()),
    ];
    if (expected.sha256 !== actual.sha256)
      throw new Error("The compressed copy does not match the database; nothing was published.");
    await syncPath(compressed);
    await rename(compressed, completed);
  } finally {
    for (const suffix of ["", "-shm", "-wal", "-journal"])
      await removeIfPresent(`${plain}${suffix}`);
    await removeIfPresent(compressed);
  }
}

/** Partial files an interrupted run left. An hour's age leaves any concurrent run alone. */
export async function removeStalePartials(directory, pattern, now = Date.now()) {
  for (const file of (await listDirectory(directory)).filter((file) => pattern.test(file))) {
    const path = join(directory, file);
    const info = await stat(path).catch(() => undefined);
    if (info && info.mtimeMs < now - hour) await rm(path, { recursive: true, force: true });
  }
}

const sha256 = (...parts) => parts.reduce((hash, part) => hash.update(part), createHash("sha256"));

export const hasTable = (database, name) =>
  Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));

/**
 * The key that opens this database's saved secrets and where it comes from, matching
 * src/server/store-secrets.ts. Throws when the settings at hand cannot open them, so a backup or
 * restore that would lose every secret fails instead of looking fine.
 */
export function vaultKey(database, env) {
  const read = (key) =>
    hasTable(database, "metadata")
      ? database.prepare("SELECT value FROM metadata WHERE key=?").get(key)?.value
      : undefined;
  const configured = env.WILDBOTS_VAULT_KEY;
  const saved = read("wildbots_vault_key");
  const check = read("wildbots_vault_key_check");
  const key = configured
    ? sha256("wildbots:mini-vault\0", configured).digest()
    : saved
      ? Buffer.from(saved, "base64url")
      : undefined;
  if (check !== undefined) {
    if (!key)
      throw new Error(
        "Saved secrets need WILDBOTS_VAULT_KEY, and the environment file does not set it.",
      );
    if (sha256("wildbots:mini-vault:check\0", key).digest("hex") !== check)
      throw new Error("WILDBOTS_VAULT_KEY is not the key that encrypted this database's secrets.");
  }
  return { key, source: configured ? "env-file" : saved ? "database" : "unused" };
}
