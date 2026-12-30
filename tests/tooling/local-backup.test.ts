/** The daily, weekly and pre-deploy sets kept by .agents/tools/backup-app.mjs. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "../../src/server/store.js";

const tool = resolve(".agents/tools/backup-app.mjs");
const day = 24 * 3600_000;
let tmp: string;
let source: string;
let backups: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "wildbots-local-backup-"));
  source = join(tmp, "app.sqlite");
  backups = join(tmp, "backups");
  // A household nobody has signed into yet, as the server makes it, plus something to read back.
  new Store(source).close();
  const db = new DatabaseSync(source);
  db.exec("CREATE TABLE notes(body); INSERT INTO notes VALUES('hay');");
  db.close();
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = (set?: string) =>
  spawnSync(process.execPath, [tool, source, backups], {
    encoding: "utf8",
    env: { ...process.env, WILDBOTS_BACKUP_SET: set ?? "" },
  });
const ok = (set?: string) => {
  const result = run(set);
  expect(result.status, result.stderr).toBe(0);
};
const list = (folder: string) =>
  readdirSync(join(backups, folder))
    .filter((name) => name.startsWith("agent-interface-"))
    .sort();
/** A completed copy from `age` days ago, as an earlier run would have named it. */
function old(folder: string, age: number, suffix = ".sqlite.gz") {
  const at = new Date(Date.now() - age * day).toISOString().replaceAll(":", "-");
  const name = `agent-interface-${at}-00000000-0000-4000-8000-000000000000${suffix}`;
  mkdirSync(join(backups, folder), { recursive: true });
  writeFileSync(join(backups, folder, name), "x");
  return name;
}

describe("local backup sets", () => {
  it("publishes a compressed, readable copy in the daily and weekly sets", () => {
    ok();
    const [name] = list("daily");
    expect(name).toMatch(/\.sqlite\.gz$/);
    expect(list("weekly")).toEqual([name]);
    expect(list("predeploy")).toEqual([]);
    const restored = join(tmp, "restored.sqlite");
    writeFileSync(restored, gunzipSync(readFileSync(join(backups, "daily", name!))));
    const db = new DatabaseSync(restored);
    expect(db.prepare("SELECT body FROM notes").all()).toEqual([{ body: "hay" }]);
    db.close();
    expect(readdirSync(join(backups, "daily"))).toEqual([name]);
  });

  it("keeps deploys out of the daily history, however many there are", () => {
    const history = [3, 2, 1].map((age) => old("daily", age));
    for (let i = 0; i < 6; i++) ok("predeploy");
    expect(list("predeploy")).toHaveLength(5);
    expect(list("daily")).toEqual([...history].sort());
    expect(list("weekly")).toEqual([]);
  });

  it.each([
    ["", "daily", 14],
    ["predeploy", "predeploy", 5],
  ])("never removes the copy it just made, whatever the clock says (%o)", (set, folder, kept) => {
    // Copies dated after now, as a clock that stepped back leaves them.
    for (let age = 1; age <= kept + 1; age++) old(folder, -age);
    if (!set) for (let age = 1; age <= 9; age++) old("weekly", -7 * age);
    const before = new Set(list(folder));
    const result = run(set);
    expect(result.status, result.stderr).toBe(0);
    const made = /Verified application backup: \w+\/(\S+)\.$/m.exec(result.stdout)![1]!;
    expect(before.has(made)).toBe(false);
    expect(list(folder)).toContain(made);
    if (!set) expect(list("weekly")).toContain(made);
  });

  it("is not stopped by a file name that holds an impossible date", () => {
    mkdirSync(join(backups, "daily"), { recursive: true });
    const odd =
      "agent-interface-2026-99-99T00-00-00.000Z-00000000-0000-4000-8000-000000000000.sqlite.gz";
    writeFileSync(join(backups, "daily", odd), "x");
    for (let age = 1; age <= 20; age++) old("daily", age);
    ok();
    expect(list("daily")).toContain(odd);
    expect(list("daily")).toHaveLength(15);
  });

  it("keeps fourteen days and eight weeks, one copy each", () => {
    const daily = Array.from({ length: 20 }, (_, i) => old("daily", i + 1));
    const weekly = Array.from({ length: 12 }, (_, i) => old("weekly", 7 * (i + 1)));
    ok();
    expect(list("daily")).toHaveLength(14);
    expect(list("daily")).toContain(daily[12]);
    expect(list("daily")).not.toContain(daily[13]);
    expect(list("weekly")).toHaveLength(8);
    expect(list("weekly")).toContain(weekly[6]);
    expect(list("weekly")).not.toContain(weekly[7]);
  });

  it("never removes old uncompressed copies in bulk, only one a run once daily history covers them", () => {
    const legacy = Array.from({ length: 14 }, (_, i) => old(".", 40 + i, ".sqlite"));
    ok();
    expect(list(".")).toEqual([...legacy].sort());

    for (let age = 1; age <= 13; age++) old("daily", age);
    ok();
    expect(list(".")).toEqual(legacy.slice(0, 13).sort());
    ok();
    expect(list(".")).toEqual(legacy.slice(0, 12).sort());
  });

  it("leaves recent uncompressed copies however full the daily set is", () => {
    const recent = old(".", 20, ".sqlite");
    for (let age = 1; age <= 14; age++) old("daily", age);
    ok();
    expect(list(".")).toEqual([recent]);
  });

  it("publishes and prunes nothing when the disk fills", () => {
    const db = new DatabaseSync(source);
    db.prepare("INSERT INTO notes VALUES(?)").run(randomBytes(2_000_000));
    db.close();
    const history = Array.from({ length: 20 }, (_, i) => old("daily", i + 1));
    // A file size limit stands in for a full disk: the write fails partway with an error.
    const result = spawnSync(
      "bash",
      [
        "-c",
        'trap "" XFSZ; ulimit -f 512; exec "$@"',
        "_",
        process.execPath,
        tool,
        source,
        backups,
      ],
      { encoding: "utf8" },
    );
    expect(result.status).not.toBe(0);
    expect(readdirSync(join(backups, "daily")).sort()).toEqual([...history].sort());
  });

  it.each([
    ["an empty file", () => writeFileSync(source, "")],
    [
      "another program's database",
      () => {
        rmSync(source);
        const db = new DatabaseSync(source);
        db.exec("CREATE TABLE users(id); CREATE TABLE notes(body)");
        db.close();
      },
    ],
    ["a text file", () => writeFileSync(source, "not a database")],
  ])("publishes and prunes nothing from %s", (_, replace) => {
    for (const suffix of ["", "-shm", "-wal"]) rmSync(`${source}${suffix}`, { force: true });
    new DatabaseSync(source).close();
    replace();
    const history = Array.from({ length: 20 }, (_, i) => old("daily", i + 1));
    for (const set of ["", "predeploy"]) {
      const result = run(set);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/not a WildBots database|not a database/);
    }
    expect(readdirSync(join(backups, "daily")).sort()).toEqual([...history].sort());
    expect(list("weekly")).toEqual([]);
    expect(list("predeploy")).toEqual([]);
  });

  it("rejects an unknown set rather than filing it with the daily copies", () => {
    const result = run("pre-deploy");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("WILDBOTS_BACKUP_SET");
  });
});
