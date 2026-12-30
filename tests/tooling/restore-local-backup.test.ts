/** Safe local restore helper: .agents/tools/restore-local-backup.mjs. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without .d.ts
import { restoreLocalBackup } from "../../.agents/tools/restore-local-backup.mjs";

const tool = resolve(".agents/tools/restore-local-backup.mjs");
const WILDBOTS_TABLES = ["users", "sessions", "metadata", "managed_bots", "transcript_messages"];

let tmp: string;
let dbPath: string;

function makeDb(path: string, { wildbots = true, marker = "good" } = {}) {
  const db = new DatabaseSync(path);
  try {
    if (wildbots) {
      for (const table of WILDBOTS_TABLES)
        db.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, value TEXT)`);
      db.prepare("INSERT OR REPLACE INTO metadata (id, value) VALUES ('marker', ?)").run(marker);
    } else {
      db.exec("CREATE TABLE other (id TEXT PRIMARY KEY)");
    }
  } finally {
    db.close();
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "wildbots-restore-local-"));
  dbPath = join(tmp, "app.sqlite");
  writeFileSync(dbPath, "original-main-db!");
  writeFileSync(`${dbPath}-wal`, "original-wal");
  writeFileSync(`${dbPath}-shm`, "original-shm");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const originals = () => ({
  main: readFileSync(dbPath, "utf8"),
  wal: readFileSync(`${dbPath}-wal`, "utf8"),
  shm: readFileSync(`${dbPath}-shm`, "utf8"),
});

describe("restore-local-backup", () => {
  it("leaves the existing database and sidecars byte-identical on missing input", () => {
    const before = originals();
    const result = spawnSync(process.execPath, [tool, join(tmp, "missing.sqlite.gz"), dbPath], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("not found");
    expect(originals()).toEqual(before);
  });

  it("leaves the existing database and sidecars untouched on truncated gzip", () => {
    const before = originals();
    const bad = join(tmp, "truncated.sqlite.gz");
    writeFileSync(bad, gzipSync(Buffer.from("not-even-a-full-sqlite-file")).subarray(0, 12));
    const result = spawnSync(process.execPath, [tool, bad, dbPath], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(originals()).toEqual(before);
    expect(readdirSync(tmp).filter((name) => name.includes(".partial"))).toEqual([]);
  });

  it("rejects an unrelated SQLite database without touching existing files", () => {
    const before = originals();
    const source = join(tmp, "unrelated.sqlite");
    makeDb(source, { wildbots: false });
    const gz = join(tmp, "unrelated.sqlite.gz");
    writeFileSync(gz, gzipSync(readFileSync(source)));
    const result = spawnSync(process.execPath, [tool, gz, dbPath], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("not a WildBots database");
    expect(originals()).toEqual(before);
  });

  it("rolls back the previous database and sidecars if installation fails mid-swap", async () => {
    const before = originals();
    const source = join(tmp, "valid.sqlite");
    makeDb(source, { wildbots: true, marker: "restored" });
    const gz = join(tmp, "valid.sqlite.gz");
    writeFileSync(gz, gzipSync(readFileSync(source)));
    await expect(
      restoreLocalBackup(gz, dbPath, {
        beforeInstall: () => {
          throw new Error("simulated power loss");
        },
      }),
    ).rejects.toThrow("simulated power loss");
    expect(originals()).toEqual(before);
    expect(
      readdirSync(tmp).filter((name) => name.includes(".partial") || name.includes(".previous-")),
    ).toEqual([]);
  });

  it("installs a verified compressed backup and preserves the previous files for rollback", () => {
    const before = originals();
    const source = join(tmp, "good.sqlite");
    makeDb(source, { wildbots: true, marker: "restored-ok" });
    const gz = join(tmp, "good.sqlite.gz");
    writeFileSync(gz, gzipSync(readFileSync(source)));
    const result = spawnSync(process.execPath, [tool, gz, dbPath], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Restored");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(db.prepare("SELECT value FROM metadata WHERE id = 'marker'").get()).toEqual({
        value: "restored-ok",
      });
    } finally {
      db.close();
    }
    const rollback = readdirSync(tmp).find((name) => name.startsWith("app.sqlite.previous-"))!;
    expect(readFileSync(join(tmp, rollback, "app.sqlite"), "utf8")).toBe(before.main);
    expect(readFileSync(join(tmp, rollback, "app.sqlite-wal"), "utf8")).toBe(before.wal);
    expect(readFileSync(join(tmp, rollback, "app.sqlite-shm"), "utf8")).toBe(before.shm);
    expect(
      readdirSync(tmp).filter((name) => name === "app.sqlite-wal" || name === "app.sqlite-shm"),
    ).toEqual([]);
  });
});
