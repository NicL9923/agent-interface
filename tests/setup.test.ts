import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { CONFIG_ENV_KEYS, CONFIG_ENV_SPECS } from "../src/server/config.js";
import { NATIVE_HARNESS_KINDS } from "../src/shared/harness.js";
import {
  HARNESS_BINARIES,
  checkDatabasePath,
  checkHarnessBinaries,
  checkSetup,
  effectiveEnv,
  formatDoctorReport,
  readPrivateEnv,
  resolveSetupOrigin,
  runDoctor,
  savePrivateEnv,
  updateEnv,
  verifyAndSave,
} from "../scripts/setup.js";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

const directories: string[] = [];
async function file() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agent-interface-setup-"));
  directories.push(directory);
  return path.join(directory, ".env");
}
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});
const configured = {
  LOCAL_DEV_AUTH: "true",
};
const original =
  '# Existing private settings\nLOCAL_DEV_AUTH=true\nAPP_ORIGIN="http://127.0.0.1:3000"\nOTHER=keep\n';

describe("host-local connection setup", () => {
  it("preserves comments, unrelated multiline assignments and quoted values, replacing duplicate settings", () => {
    const text =
      '# Keep this\r\nexport OTHER="first\r\nsecond"\r\nAPP_SECRET="old\r\ntoken"\r\nAPP_SECRET=duplicate\r\nEXTRA=\'hash#value\'\r\n';
    const result = updateEnv(text, { APP_SECRET: 'new#token"quoted', LOCAL_DEV_AUTH: "false" });
    expect(result).toContain('# Keep this\r\nexport OTHER="first\r\nsecond"\r\n');
    expect(result).toContain("EXTRA='hash#value'\r\n");
    expect(result.match(/APP_SECRET=/g)).toHaveLength(1);
    expect(parseEnv(result)).toMatchObject({
      OTHER: "first\nsecond",
      APP_SECRET: 'new#token"quoted',
      LOCAL_DEV_AUTH: "false",
      EXTRA: "hash#value",
    });
  });

  it("refuses settings that could inject another environment entry or change a secret during parsing", () => {
    expect(() => updateEnv("", { APP_SECRET: "secret\nLOCAL_DEV_AUTH=true" })).toThrow("one line");
    expect(parseEnv(updateEnv("", { APP_SECRET: "secret\\nvalue" })).APP_SECRET).toBe(
      "secret\\nvalue",
    );
    expect(() => updateEnv("", { APP_SECRET: "all\"three'quotes`" })).toThrow("quote");
  });

  it("uses exported settings just like server startup without changing process environment", () => {
    const exported = {
      GOOGLE_CLIENT_ID: "exported-client",
      HOST: "127.0.0.1",
      UNRELATED: undefined,
    };
    const result = effectiveEnv('GOOGLE_CLIENT_ID="file#client"\nLOCAL_DEV_AUTH=true\n', exported);
    expect(result.values).toMatchObject({
      GOOGLE_CLIENT_ID: "exported-client",
      LOCAL_DEV_AUTH: "true",
      HOST: "127.0.0.1",
    });
    expect(result.values).not.toHaveProperty("UNRELATED");
    expect(result.shadowed).toEqual(["GOOGLE_CLIENT_ID"]);
    expect(exported).toEqual({
      GOOGLE_CLIENT_ID: "exported-client",
      HOST: "127.0.0.1",
      UNRELATED: undefined,
    });
  });

  it("requires an explicit corrected application origin when the saved value is malformed", async () => {
    const values = { ...configured, APP_ORIGIN: "127.0.0.1:3000" };
    const prompt = vi.fn(async () => "http://127.0.0.1:3000");
    const resolved = await resolveSetupOrigin(values, prompt);
    expect(prompt).toHaveBeenCalledOnce();
    expect(resolved.origin.origin).toBe("http://127.0.0.1:3000");
    expect(resolved.correction).toBe("http://127.0.0.1:3000");
    expect(values.APP_ORIGIN).toBe("127.0.0.1:3000");
    await expect(resolveSetupOrigin(values, async () => "")).rejects.toThrow("APP_ORIGIN");
    await expect(checkSetup(values)).rejects.toThrow("APP_ORIGIN");
  });

  it("keeps public and production authentication constraints after an explicit origin correction", async () => {
    const prompt = vi.fn(async () => "https://household.example.com");
    const resolved = await resolveSetupOrigin({ APP_ORIGIN: "household.example.com" }, prompt);
    expect(resolved.origin.origin).toBe("https://household.example.com");
    await expect(checkSetup({ ...configured, APP_ORIGIN: resolved.correction })).rejects.toThrow(
      "Local development auth",
    );
    await expect(
      checkSetup({ ...configured, NODE_ENV: "production", APP_ORIGIN: "http://127.0.0.1:3000" }),
    ).rejects.toThrow("Local development auth");
    await expect(
      resolveSetupOrigin({ APP_ORIGIN: "ftp://localhost" }, async () => "ftp://localhost"),
    ).rejects.toThrow("APP_ORIGIN");
  });

  it("writes atomically with owner-only permissions and refuses a concurrent edit", async () => {
    const filename = await file();
    await fs.writeFile(filename, original, { mode: 0o644 });
    const next = updateEnv(original, { OTHER: "new#value" });
    await savePrivateEnv(filename, original, next);
    expect(await fs.readFile(filename, "utf8")).toBe(next);
    expect((await fs.stat(filename)).mode & 0o777).toBe(0o600);
    await expect(savePrivateEnv(filename, original, "wrong")).rejects.toThrow(
      "changed during setup",
    );
    expect(await fs.readFile(filename, "utf8")).toBe(next);
    expect(await fs.readdir(path.dirname(filename))).toEqual([".env"]);
  });

  it("creates a new private file and refuses symbolic links", async () => {
    const filename = await file();
    expect(await readPrivateEnv(filename)).toBeUndefined();
    await savePrivateEnv(filename, undefined, original);
    const link = path.join(path.dirname(filename), "linked.env");
    await fs.symlink(filename, link);
    await expect(readPrivateEnv(link)).rejects.toThrow("symbolic link");
    await expect(savePrivateEnv(link, original, "wrong")).rejects.toThrow("symbolic link");
    expect(await fs.readFile(filename, "utf8")).toBe(original);
  });

  it("validates configuration and returns ready for a valid setup", async () => {
    expect(await checkSetup(configured)).toEqual({
      connected: true,
      code: "ready",
      detail: "Configuration is valid.",
    });
  });

  it("requires explicit usable authentication and never downgrades production to local test auth", async () => {
    await expect(checkSetup({ ...configured, LOCAL_DEV_AUTH: "false" })).rejects.toThrow(
      "Configure Google sign-in",
    );
    await expect(checkSetup({ ...configured, NODE_ENV: "production" })).rejects.toThrow(
      "Local development auth",
    );
    await expect(checkSetup({ ...configured, HOST: "0.0.0.0" })).rejects.toThrow(
      "Local development auth",
    );
  });

  it("keeps the previous file when the candidate configuration is invalid", async () => {
    const filename = await file();
    await fs.writeFile(filename, original);
    const next = updateEnv(original, { LOCAL_DEV_AUTH: "false" });
    await expect(verifyAndSave(filename, original, next, {})).rejects.toThrow(
      "Configure Google sign-in",
    );
    expect(await fs.readFile(filename, "utf8")).toBe(original);
  });

  it("persists a verified ready candidate", async () => {
    const filename = await file();
    const next = updateEnv("", configured);
    await verifyAndSave(filename, undefined, next, {});
    expect(await fs.readFile(filename, "utf8")).toBe(next);
  });

  it("keeps CONFIG_ENV_KEYS in sync with every env.* key in src/server/config.ts and .env.example", async () => {
    // No duplicate keys in CONFIG_ENV_SPECS
    expect(new Set(CONFIG_ENV_KEYS).size).toBe(CONFIG_ENV_SPECS.length);

    const configSource = await fs.readFile(path.join(REPO_ROOT, "src/server/config.ts"), "utf8");
    const loadConfigStart = configSource.indexOf("export function loadConfig");
    const loadConfigSource = configSource.slice(loadConfigStart);
    const configKeys = [
      ...new Set([...loadConfigSource.matchAll(/\benv\.([A-Z][A-Z0-9_]*)\b/g)].map((m) => m[1])),
    ].sort();

    const canonicalSet = new Set<string>(CONFIG_ENV_KEYS);
    const missingFromCanonical = configKeys.filter((key) => !canonicalSet.has(key));
    expect(missingFromCanonical).toEqual([]);

    const envExample = await fs.readFile(path.join(REPO_ROOT, ".env.example"), "utf8");
    const exampleKeys = [
      ...new Set([...envExample.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1])),
    ].sort();
    expect(exampleKeys.filter((key) => !canonicalSet.has(key))).toEqual([]);

    // effectiveEnv uses canonical config keys rather than only the legacy 11 keys.
    const shadowed = effectiveEnv(
      "MAC_LINK_KEY=from-file\nHEADNET_VAULT_ENABLED=false\nWILDBOTS_VAULT_KEY=file-key\nAPNS_TEAM_ID=ABCDE12345\nUNRELATED_KEY=1\n",
      {
        MAC_LINK_KEY: "from-env",
        HEADNET_VAULT_ENABLED: "true",
        WILDBOTS_VAULT_KEY: "env-key",
        APNS_TEAM_ID: "ZZZZZ99999",
        UNRELATED_KEY: "2",
      },
    ).shadowed;
    expect(shadowed).toEqual([
      "APNS_TEAM_ID",
      "WILDBOTS_VAULT_KEY",
      "HEADNET_VAULT_ENABLED",
      "MAC_LINK_KEY",
    ]);
  });

  it("runs non-mutating doctor checks for config, SQLite database path, and harness binaries", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-interface-doctor-"));
    directories.push(dir);

    const dbPath = path.join(dir, "app.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA user_version = 12; CREATE TABLE ping (id INTEGER PRIMARY KEY);");
    db.close();

    const binDir = path.join(dir, "bin");
    await fs.mkdir(binDir, { recursive: true });
    for (const bin of ["claude", "codex"]) {
      const binPath = path.join(binDir, bin);
      await fs.writeFile(binPath, "#!/usr/bin/env sh\necho 1.0.0\n", { mode: 0o700 });
    }

    // All pass with valid config, valid existing SQLite DB, and available harness binaries.
    const healthy = await runDoctor(
      { ...configured, APP_DATABASE: dbPath },
      { cwd: dir, pathEnv: binDir },
    );
    expect(healthy.ok).toBe(true);
    expect(healthy.checks.map((c) => [c.id, c.status])).toEqual([
      ["config", "pass"],
      ["database", "pass"],
      ["harnesses", "pass"],
    ]);
    expect(healthy.checks[1].detail).toContain("schema v12");
    expect(healthy.checks[2].detail).toContain("codex (codex)");
    expect(healthy.checks[2].detail).toContain("claude-code (claude)");
    expect(healthy.checks[2].detail).toContain("not found:");
    expect(formatDoctorReport(healthy)).toContain("WildBots doctor: ready.");

    // Missing DB file under writable directory warns without creating the file or parent directory.
    const nestedDb = path.join(dir, "uncreated-subdir", "wildbots.sqlite");
    const missingDbCheck = await checkDatabasePath(nestedDb, dir);
    expect(missingDbCheck.status).toBe("warn");
    expect(missingDbCheck.detail).toContain("does not exist yet");
    await expect(fs.stat(path.join(dir, "uncreated-subdir"))).rejects.toThrow(/ENOENT/);

    // :memory: DB warns cleanly.
    const memoryCheck = await checkDatabasePath(":memory:", dir);
    expect(memoryCheck.status).toBe("warn");
    expect(memoryCheck.detail).toContain(":memory:");

    // Corrupt non-SQLite file fails without mutating it.
    const corruptDb = path.join(dir, "corrupt.sqlite");
    await fs.writeFile(corruptDb, "definitely not sqlite", "utf8");
    const corruptCheck = await checkDatabasePath(corruptDb, dir);
    expect(corruptCheck.status).toBe("fail");
    expect(corruptCheck.detail).toContain("SQLite validation failed");
    expect(await fs.readFile(corruptDb, "utf8")).toBe("definitely not sqlite");

    // Directory at DB path and regular file as DB parent both fail.
    const dirAtDbPath = await checkDatabasePath(dir, dir);
    expect(dirAtDbPath.status).toBe("fail");
    expect(dirAtDbPath.detail).toContain("not a regular file");

    const fileAsParent = await checkDatabasePath(path.join(corruptDb, "child.sqlite"), dir);
    expect(fileAsParent.status).toBe("fail");
    expect(fileAsParent.detail).toContain("not a directory");

    // Harness binary diagnostics cover every native harness kind, warn when none found or fallback missing.
    expect(Object.keys(HARNESS_BINARIES).sort()).toEqual([...NATIVE_HARNESS_KINDS].sort());
    const emptyBinDir = path.join(dir, "empty-bin");
    await fs.mkdir(emptyBinDir, { recursive: true });
    const noHarnesses = await checkHarnessBinaries(emptyBinDir);
    expect(noHarnesses.status).toBe("warn");
    expect(noHarnesses.detail).toContain("No native harness binaries found");

    const missingFallback = await checkHarnessBinaries(binDir, "pi");
    expect(missingFallback.status).toBe("warn");
    expect(missingFallback.detail).toContain("Configured fallback harness pi (pi) not found");

    // Invalid config produces ok: false and structured fail report.
    const broken = await runDoctor(
      { LOCAL_DEV_AUTH: "false", APP_DATABASE: dbPath },
      { cwd: dir, pathEnv: binDir },
    );
    expect(broken.ok).toBe(false);
    expect(broken.checks[0]).toMatchObject({ id: "config", status: "fail" });
    expect(formatDoctorReport(broken)).toContain("1 failed");
  });
});
