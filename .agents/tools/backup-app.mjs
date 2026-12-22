#!/usr/bin/env node
// An online SQLite backup, including committed WAL content. Keep these private.
import { randomUUID } from "node:crypto";
import { copyFile, link, mkdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  expired,
  listDirectory,
  removeStalePartials,
  stampNow,
  stampOf,
  weekKey,
  writeCompressedSnapshot,
} from "./backup-lib.mjs";

const [source, directory] = process.argv.slice(2);
if (!source || !directory || process.argv.length !== 4) {
  throw new Error("Usage: node .agents/tools/backup-app.mjs APP_DATABASE BACKUP_DIRECTORY");
}
// scripts/deploy.ts asks for the pre-deploy set this way, which older releases of this tool ignore.
const set = process.env.WILDBOTS_BACKUP_SET || "daily";
if (set !== "daily" && set !== "predeploy")
  throw new Error("WILDBOTS_BACKUP_SET must be daily or predeploy.");

// The app's readiness check (src/server/health.ts) matches the same names and set folders.
const completedName = /^agent-interface-\d{4}-\d{2}-\d{2}T[\d.-]+Z-[a-f0-9-]{36}\.sqlite(\.gz)?$/;
const partialName =
  /^agent-interface-\d{4}-\d{2}-\d{2}T[\d.-]+Z-[a-f0-9-]{36}\.sqlite(\.gz)?\.partial(-shm|-wal|-journal)?$/;
const day = 24 * 3600_000;

process.umask(0o077);
const root = resolve(directory);
const folders = { daily: join(root, "daily"), weekly: join(root, "weekly") };
folders.predeploy = join(root, "predeploy");
for (const folder of [root, ...Object.values(folders)]) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await removeStalePartials(folder, partialName);
}
const completedIn = async (folder) =>
  (await listDirectory(folder)).filter((file) => completedName.test(file));
/**
 * Prunes only this tool's completed backups, only after a verified new copy, and never that copy,
 * which a clock that stepped back would otherwise date as the oldest.
 */
const prune = async (folder, rule) => {
  for (const old of expired(await completedIn(folder), rule))
    if (old !== name) await unlink(join(folder, old));
};

const now = Date.now();
const name = `agent-interface-${stampNow(now)}-${randomUUID()}.sqlite.gz`;
const completed = join(folders[set], name);
await writeCompressedSnapshot(resolve(source), completed);

if (set === "predeploy") {
  await prune(folders.predeploy, { newest: 5 });
} else {
  const weeklies = await completedIn(folders.weekly);
  if (!weeklies.some((file) => weekKey(stampOf(file)) === weekKey(now))) {
    const weekly = join(folders.weekly, name);
    await link(completed, weekly).catch(() => copyFile(completed, weekly));
  }
  await prune(folders.daily, { days: 14 });
  await prune(folders.weekly, { weeks: 8 });
  // Uncompressed copies from before the sets existed (daily and pre-deploy mixed) leave one per run,
  // and only once the daily set holds a full fortnight of its own.
  const dated = async (folder) =>
    (await completedIn(folder)).filter((file) => stampOf(file) !== undefined);
  const dailyDays = new Set(
    (await dated(folders.daily)).map((file) => new Date(stampOf(file)).toISOString().slice(0, 10)),
  );
  const [oldest] = (await dated(root)).sort((a, b) => stampOf(a) - stampOf(b));
  if (oldest && dailyDays.size >= 14 && stampOf(oldest) < now - 30 * day)
    await unlink(join(root, oldest));
}
console.log(`Verified application backup: ${set}/${name}.`);
