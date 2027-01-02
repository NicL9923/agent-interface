import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { CONFIG_ENV_KEYS, CONFIG_ENV_SPECS, loadConfig } from "../../src/server/config.js";
import { Store } from "../../src/server/store.js";
import {
  CREDENTIAL_HEALTH_STATES,
  NATIVE_HARNESS_KINDS,
  normalizeHarnessId,
} from "../../src/shared/harness.js";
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
  vaultKeyChange,
  verifyAndSave,
  checkBunPin,
} from "../../scripts/setup.js";
import { readPin } from "../../scripts/pinned-bun.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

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
      ...new Set(
        [...loadConfigSource.matchAll(/\benv\.([A-Z][A-Z0-9_]*)\b/g)]
          .map((m) => m[1])
          .filter((key): key is string => key !== undefined),
      ),
    ].sort();

    const canonicalSet = new Set<string>(CONFIG_ENV_KEYS);
    const missingFromCanonical = configKeys.filter((key) => !canonicalSet.has(key));
    expect(missingFromCanonical).toEqual([]);

    const envExample = await fs.readFile(path.join(REPO_ROOT, ".env.example"), "utf8");
    const exampleKeys = [
      ...new Set([...envExample.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]!)),
    ].sort();
    expect(exampleKeys.filter((key) => !canonicalSet.has(key))).toEqual([]);
    // The server only redacts these two from its logs, so an install has no reason to set them.
    const undocumented = new Set(["ANTHROPIC_API_KEY", "GEMINI_API_KEY"]);
    expect(
      CONFIG_ENV_KEYS.filter((key) => !undocumented.has(key) && !exampleKeys.includes(key)),
    ).toEqual([]);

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

  it("generates a vault key only for a new install, and fails doctor on a blank one", async () => {
    const dir = path.dirname(await file());
    const existing = path.join(dir, "app.sqlite");
    new DatabaseSync(existing).close();
    const fresh = path.join(dir, "new.sqlite");

    for (const blank of [undefined, "", "  "]) {
      const change = await vaultKeyChange({ APP_DATABASE: fresh, WILDBOTS_VAULT_KEY: blank }, dir);
      expect(Buffer.from(change.WILDBOTS_VAULT_KEY!, "base64url")).toHaveLength(32);
      expect(
        await vaultKeyChange({ APP_DATABASE: existing, WILDBOTS_VAULT_KEY: blank }, dir),
      ).toEqual({});
    }
    expect(await vaultKeyChange({ APP_DATABASE: fresh, WILDBOTS_VAULT_KEY: "kept" }, dir)).toEqual(
      {},
    );

    const doctor = async (database: string, key?: string) =>
      (
        await runDoctor(
          { ...configured, APP_DATABASE: database, WILDBOTS_VAULT_KEY: key },
          {
            cwd: dir,
            pathEnv: "",
          },
        )
      ).checks.find((check) => check.id === "vault");
    expect(await doctor(fresh, "")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("pnpm run setup"),
    });
    expect(await doctor(existing, "")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("original key"),
    });
    // An unset key on a running installation is legitimate, so it only warns.
    expect(await doctor(existing)).toMatchObject({ status: "warn" });
    await expect(fs.stat(fresh)).rejects.toThrow(/ENOENT/);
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

    const pin = readPin();
    await fs.writeFile(path.join(binDir, "bun"), `#!/bin/sh\necho ${pin}\n`, { mode: 0o700 });

    // All pass with valid config, valid existing SQLite DB, available harnesses and the pinned Bun.
    const healthy = await runDoctor(
      { ...configured, APP_DATABASE: dbPath, WILDBOTS_VAULT_KEY: "dummy-key", HOME: dir },
      { cwd: dir, pathEnv: binDir },
    );
    expect(healthy.ok).toBe(true);
    expect(healthy.checks.map((c) => [c.id, c.status])).toEqual([
      ["config", "pass"],
      ["database", "pass"],
      ["vault", "pass"],
      ["harnesses", "pass"],
      ["bun", "pass"],
    ]);
    expect(healthy.checks[1]!.detail).toContain("schema v12");
    expect(healthy.checks[3]!.detail).toContain("codex (codex)");
    expect(healthy.checks[3]!.detail).toContain("claude-code (claude)");
    expect(healthy.checks[3]!.detail).toContain("not found:");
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

  it("warns when bun on PATH is not the pinned version, or the pinned one is missing", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-interface-doctor-bun-"));
    directories.push(dir);
    const fakeBun = async (folder: string, version: string) => {
      await fs.mkdir(path.join(dir, folder), { recursive: true });
      const file = path.join(dir, folder, "bun");
      await fs.writeFile(file, `#!/bin/sh\necho ${version}\n`, { mode: 0o700 });
      return file;
    };
    const other = await fakeBun("other", "0.0.1");
    const env = { HOME: dir, PATH: path.dirname(other) };

    const missing = checkBunPin(env);
    expect(missing.status).toBe("warn");
    expect(missing.detail).toContain(`PATH has Bun 0.0.1 at ${other}`);
    expect(missing.detail).toContain("node scripts/pinned-bun.ts");

    const installed = await fakeBun(".bun/bin", readPin());
    const mismatch = checkBunPin(env);
    expect(mismatch.status).toBe("warn");
    expect(mismatch.detail).toContain(`\`bun\` on PATH is 0.0.1 at ${other}`);
    expect(mismatch.detail).toContain(installed);

    expect(checkBunPin({ ...env, WILDBOTS_BUN: other })).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("WILDBOTS_BUN"),
    });
  });

  it("normalizes harness aliases in shared/harness and shares CREDENTIAL_HEALTH_STATES", () => {
    expect(normalizeHarnessId("claude")).toBe("claude-code");
    expect(normalizeHarnessId("  CLAUDE-CODE ")).toBe("claude-code");
    expect(normalizeHarnessId("agy")).toBe("antigravity");
    expect(normalizeHarnessId("ANTIGRAVITY")).toBe("antigravity");
    expect(normalizeHarnessId("codex")).toBe("codex");
    expect(normalizeHarnessId("grok")).toBe("grok");
    expect(normalizeHarnessId("pi")).toBe("pi");
    expect(normalizeHarnessId("unknown")).toBeUndefined();
    expect(normalizeHarnessId(undefined)).toBeUndefined();

    const store = new Store(":memory:");
    try {
      for (const state of CREDENTIAL_HEALTH_STATES) {
        const saved = store.managedBots.upsertCredential({
          id: `cred-${state}`,
          label: state,
          vendor: "openai",
          kind: "api_key",
          allowedHarnesses: ["codex"],
          envVar: "OPENAI_API_KEY",
          lastState: state,
        });
        expect(saved.lastState).toBe(state);
      }
      store.db
        .prepare("UPDATE bot_credentials SET last_state='future_state' WHERE id='cred-connected'")
        .run();
      expect(store.managedBots.getCredential("cred-connected")?.lastState).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("normalizes WILDBOTS_FALLBACK_HARNESS aliases in loadConfig", () => {
    const claudeCfg = loadConfig({
      APP_DATABASE: ":memory:",
      WILDBOTS_WORKSPACE_ROOT: "/tmp/ws",
      WILDBOTS_FALLBACK_MODEL: "claude-sonnet-5-5",
      WILDBOTS_FALLBACK_HARNESS: " claude ",
    });
    expect(claudeCfg.nativeHarness?.fallback?.harness).toBe("claude-code");

    const agyCfg = loadConfig({
      APP_DATABASE: ":memory:",
      WILDBOTS_WORKSPACE_ROOT: "/tmp/ws",
      WILDBOTS_FALLBACK_MODEL: "gemini-4-neon",
      WILDBOTS_FALLBACK_HARNESS: "AGY",
    });
    expect(agyCfg.nativeHarness?.fallback?.harness).toBe("antigravity");

    expect(() =>
      loadConfig({
        APP_DATABASE: ":memory:",
        WILDBOTS_WORKSPACE_ROOT: "/tmp/ws",
        WILDBOTS_FALLBACK_MODEL: "some-model",
        WILDBOTS_FALLBACK_HARNESS: "not-a-harness",
      }),
    ).toThrow(/WILDBOTS_FALLBACK_HARNESS/);
  });
});

it("explicitly enables the OpenCode default with a stored key even without a host OpenRouter key", () => {
  const base = { APP_DATABASE: "/srv/app.sqlite", WILDBOTS_FALLBACK_HARNESS: "OpenCode" };
  const fallback = {
    harness: "opencode",
    model: "deepseek/deepseek-v4.1-flash",
    provider: "openrouter",
  };
  expect(
    loadConfig({ ...base, WILDBOTS_FALLBACK_ENABLED: "true" }).nativeHarness?.fallback,
  ).toEqual(fallback);
  expect(
    loadConfig({ ...base, WILDBOTS_FALLBACK_CREDENTIAL: "saved" }).nativeHarness?.fallback,
  ).toEqual({ ...fallback, credentialId: "saved" });
  expect(
    loadConfig({
      ...base,
      WILDBOTS_FALLBACK_CREDENTIAL: "saved",
      WILDBOTS_FALLBACK_ENABLED: "false",
    }).nativeHarness?.fallback,
  ).toBeUndefined();
});
