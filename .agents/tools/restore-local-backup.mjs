#!/usr/bin/env node
// Safely restores a local backup (.sqlite.gz or legacy .sqlite) into APP_DATABASE.
// Stages and verifies on the same filesystem before moving the previous DB and sidecars aside.
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, rename, rmdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { assertWildbotsDatabase, removeIfPresent, stampNow, syncPath } from "./backup-lib.mjs";

const usage = "Usage: node .agents/tools/restore-local-backup.mjs BACKUP_FILE APP_DATABASE";
const sidecars = ["-wal", "-shm", "-journal"];

async function moveIfExists(from, to) {
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function verifyStagedDatabase(stagedPath, sourceLabel) {
  const database = new DatabaseSync(stagedPath, { readOnly: true });
  try {
    const rows = database.prepare("PRAGMA integrity_check").all();
    if (rows.length !== 1 || rows[0].integrity_check !== "ok")
      throw new Error(`Backup ${sourceLabel} failed PRAGMA integrity_check.`);
    assertWildbotsDatabase(database, sourceLabel);
  } finally {
    database.close();
  }
}

/**
 * Stages, decompresses, and verifies a local backup on the target filesystem, then swaps it in
 * while preserving the prior database and sidecars together in a rollback folder.
 */
export async function restoreLocalBackup(backupInput, targetInput, { beforeInstall } = {}) {
  const backupPath = resolve(backupInput);
  const targetPath = resolve(targetInput);
  const info = await stat(backupPath).catch((error) => {
    if (error.code === "ENOENT") throw new Error(`Backup file not found: ${backupPath}`);
    throw error;
  });
  if (!info.isFile()) throw new Error(`Backup path is not a regular file: ${backupPath}`);

  const targetDir = dirname(targetPath);
  await mkdir(targetDir, { recursive: true });
  const existingInfo = await stat(targetPath).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existingInfo && !existingInfo.isFile()) throw new Error("Target must be a database file.");
  const targetMode = existingInfo ? existingInfo.mode & 0o777 : 0o600;

  const staged = `${targetPath}.restore-${process.pid}-${randomUUID()}.partial`;
  let stagedInstalled = false;
  try {
    const write = createWriteStream(staged, { flags: "wx", mode: 0o600 });
    if (backupPath.endsWith(".gz")) {
      await pipeline(createReadStream(backupPath), createGunzip(), write);
    } else {
      await pipeline(createReadStream(backupPath), write);
    }
    await syncPath(staged);
    verifyStagedDatabase(staged, backupPath);
    for (const suffix of sidecars) await removeIfPresent(`${staged}${suffix}`);
    await chmod(staged, targetMode);

    const rollbackDir = `${targetPath}.previous-${stampNow()}-${randomUUID().slice(0, 8)}`;
    const moved = [];
    let rollbackCreated = false;
    try {
      await mkdir(rollbackDir, { mode: 0o700 });
      rollbackCreated = true;
      for (const suffix of ["", ...sidecars]) {
        const from = `${targetPath}${suffix}`;
        const to = join(rollbackDir, `${basename(targetPath)}${suffix}`);
        if (await moveIfExists(from, to)) moved.push({ from, to });
      }
      if (beforeInstall) await beforeInstall({ staged, targetPath, rollbackDir, moved });
      await rename(staged, targetPath);
      stagedInstalled = true;
      await syncPath(targetDir).catch(() => {});
      return {
        backupPath,
        targetPath,
        rollbackDir: moved.length ? rollbackDir : undefined,
      };
    } catch (error) {
      const failures = [];
      for (const { from, to } of [...moved].reverse()) {
        try {
          await rename(to, from);
        } catch (cause) {
          failures.push(cause);
        }
      }
      if (failures.length)
        throw new AggregateError(
          [error, ...failures],
          `Rollback incomplete. Keep the service stopped and recover files from ${rollbackDir}.`,
        );
      throw error;
    } finally {
      if (rollbackCreated && (!stagedInstalled || !moved.length))
        await rmdir(rollbackDir).catch(() => {});
    }
  } finally {
    if (!stagedInstalled) {
      for (const suffix of ["", ...sidecars]) await removeIfPresent(`${staged}${suffix}`);
    }
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.umask(0o077);
  try {
    const [backupFile, database] = process.argv.slice(2);
    if (!backupFile || !database || process.argv.length !== 4) throw new Error(usage);
    const result = await restoreLocalBackup(backupFile, database);
    console.log(`Restored ${result.backupPath} to ${result.targetPath}.`);
    if (result.rollbackDir)
      console.log(`Previous database and sidecars preserved in ${result.rollbackDir}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
