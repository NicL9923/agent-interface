import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseEnv } from "node:util";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  CONFIG_ENV_KEYS,
  loadConfig,
  loopback,
  parseAppOrigin,
  type Config,
} from "../src/server/config.js";
import type { NativeHarnessKind } from "../src/shared/harness.js";
import type { RuntimeStatus } from "../src/shared/types.js";
import { bunVersion, bunsOnPath, findPinnedBun, missingBunMessage, readPin } from "./pinned-bun.ts";

export const HARNESS_BINARIES: Readonly<Record<NativeHarnessKind, string>> = {
  antigravity: "agy",
  codex: "codex",
  "claude-code": "claude",
  grok: "grok",
  pi: "pi",
  opencode: "opencode",
};

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  id: "config" | "database" | "vault" | "harnesses" | "bun";
  label: string;
  status: DoctorCheckStatus;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

export type EnvValues = Record<string, string>;
export function effectiveEnv(text: string, exported: NodeJS.ProcessEnv = process.env) {
  const values = parseEnv(text);
  const shadowed = CONFIG_ENV_KEYS.filter((key) => key in values && exported[key] !== undefined);
  return {
    values: {
      ...values,
      ...Object.fromEntries(Object.entries(exported).filter(([, value]) => value !== undefined)),
    } as EnvValues,
    shadowed,
  };
}

export async function resolveSetupOrigin(
  values: NodeJS.ProcessEnv,
  requestOrigin: (label: string) => Promise<string> = ask,
): Promise<{ origin: URL; correction?: string }> {
  const existing = values.APP_ORIGIN ?? `http://127.0.0.1:${values.PORT ?? 3000}`;
  try {
    return { origin: parseAppOrigin(existing) };
  } catch {
    // An invalid saved public address must never silently become a local address.
    const correction = await requestOrigin(
      "APP_ORIGIN is invalid. Enter the application origin used by the browser, including http:// or https://",
    );
    return { origin: parseAppOrigin(correction), correction };
  }
}

// Preserve untouched comments and assignments, including multiline quoted values.
export function updateEnv(text: string, changes: EnvValues): string {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const output: string[] = [];
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^\r\n]*)/);
    let span = line;
    const key = match?.[1];
    const rawValue = match?.[2];
    const firstChar = rawValue?.[0];
    if (
      match &&
      rawValue !== undefined &&
      firstChar !== undefined &&
      ['"', "'", "`"].includes(firstChar)
    ) {
      const quote = firstChar;
      let value = rawValue.slice(1);
      while (!value.includes(quote) && i + 1 < lines.length) {
        const continuation = lines[++i];
        if (continuation === undefined) break;
        span += continuation;
        value += continuation;
      }
    }
    if (!key || !(key in changes)) output.push(span);
  }
  let result = output.join("");
  if (result && !result.endsWith("\n")) result += newline;
  for (const [key, value] of Object.entries(changes)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || /[\r\n\0]/.test(value))
      throw new Error("Settings must contain one line per value.");
    const quote = ['"', "'", "`"].find(
      (character) =>
        !value.includes(character) &&
        parseEnv(`${key}=${character}${value}${character}`)[key] === value,
    );
    if (!quote) throw new Error("A setting contains unsupported quote characters.");
    result += `${key}=${quote}${value}${quote}${newline}`;
  }
  // Node's parser is the authority. Never save a value whose roundtrip changed.
  const parsed = parseEnv(result);
  if (Object.entries(changes).some(([key, value]) => parsed[key] !== value))
    throw new Error("A setting cannot be represented safely in the environment file.");
  return result;
}

export async function readPrivateEnv(filename: string): Promise<string | undefined> {
  try {
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error("The environment file must be a regular file, not a symbolic link.");
    const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function savePrivateEnv(
  filename: string,
  original: string | undefined,
  next: string,
): Promise<void> {
  if ((await readPrivateEnv(filename)) !== original)
    throw new Error(
      "The environment file changed during setup. Run setup again to keep those changes.",
    );
  const temporary = path.join(path.dirname(filename), `.agent-interface-env-${randomUUID()}`);
  try {
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(next, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if ((await readPrivateEnv(filename)) !== original)
      throw new Error(
        "The environment file changed during setup. Run setup again to keep those changes.",
      );
    await fs.rename(temporary, filename);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function checkSetup(values: NodeJS.ProcessEnv): Promise<RuntimeStatus> {
  const config = loadConfig(values);
  if (!config.localDevAuth && (!config.googleClientId || !config.householdEmails.length))
    throw new Error(
      "Configure Google sign-in and HOUSEHOLD_EMAILS, or explicitly select local test sign-in on a loopback development installation.",
    );
  return { connected: true, code: "ready", detail: "Configuration is valid." };
}

export async function findExecutableOnPath(
  binary: string,
  pathEnv: string | undefined = process.env.PATH,
): Promise<string | null> {
  if (!pathEnv) return null;
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, binary);
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) continue;
      await fs.access(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export async function checkDatabasePath(
  database: string,
  cwd: string = process.cwd(),
): Promise<DoctorCheck> {
  if (database === ":memory:") {
    return {
      id: "database",
      label: "SQLite database",
      status: "warn",
      detail: "APP_DATABASE is :memory:; data will not persist across restarts.",
    };
  }
  const dbPath = path.resolve(cwd, database);
  try {
    const stat = await fs.stat(dbPath);
    if (!stat.isFile()) {
      return {
        id: "database",
        label: "SQLite database",
        status: "fail",
        detail: `${dbPath} exists but is not a regular file.`,
      };
    }
    try {
      await fs.access(dbPath, constants.R_OK | constants.W_OK);
    } catch (error) {
      return {
        id: "database",
        label: "SQLite database",
        status: "fail",
        detail: `${dbPath} is not readable and writable (${error instanceof Error ? error.message : String(error)}).`,
      };
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.prepare("SELECT 1").get();
      const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
      const version = typeof row?.user_version === "number" ? row.user_version : 0;
      return {
        id: "database",
        label: "SQLite database",
        status: "pass",
        detail: `SQLite database readable and writable at ${dbPath} (schema v${version}).`,
      };
    } catch (error) {
      return {
        id: "database",
        label: "SQLite database",
        status: "fail",
        detail: `SQLite validation failed for ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      db?.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        id: "database",
        label: "SQLite database",
        status: "fail",
        detail: `Cannot inspect ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  // Database file does not exist yet: walk up to nearest existing ancestor without creating anything.
  let ancestor = path.dirname(dbPath);
  while (true) {
    try {
      const stat = await fs.stat(ancestor);
      if (!stat.isDirectory()) {
        return {
          id: "database",
          label: "SQLite database",
          status: "fail",
          detail: `Database parent path ${ancestor} is not a directory.`,
        };
      }
      try {
        await fs.access(ancestor, constants.W_OK | constants.X_OK);
        return {
          id: "database",
          label: "SQLite database",
          status: "warn",
          detail: `Database file ${dbPath} does not exist yet (directory ${ancestor} is writable; it will be created on first start).`,
        };
      } catch {
        return {
          id: "database",
          label: "SQLite database",
          status: "fail",
          detail: `Directory ${ancestor} is not writable for database ${dbPath}.`,
        };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return {
          id: "database",
          label: "SQLite database",
          status: "fail",
          detail: `Cannot inspect parent directory ${ancestor}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const next = path.dirname(ancestor);
      if (next === ancestor) {
        return {
          id: "database",
          label: "SQLite database",
          status: "fail",
          detail: `No existing ancestor directory found for database ${dbPath}.`,
        };
      }
      ancestor = next;
    }
  }
}

const databaseExists = async (database: string, cwd: string) =>
  database !== ":memory:" &&
  (await fs.stat(path.resolve(cwd, database)).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  ));

/**
 * The vault key setup should save. Only a new installation gets one: a key generated beside an
 * existing database could never open the secrets already in it.
 */
export async function vaultKeyChange(
  values: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
): Promise<EnvValues> {
  if (values.WILDBOTS_VAULT_KEY?.trim()) return {};
  if (await databaseExists(values.APP_DATABASE ?? "./data/app.sqlite", cwd)) return {};
  return { WILDBOTS_VAULT_KEY: randomBytes(32).toString("base64url") };
}

export async function checkVaultKey(
  values: NodeJS.ProcessEnv,
  database: string,
  cwd: string = process.cwd(),
): Promise<DoctorCheck> {
  const check = (status: DoctorCheckStatus, detail: string): DoctorCheck => ({
    id: "vault",
    label: "Vault key",
    status,
    detail,
  });
  const key = values.WILDBOTS_VAULT_KEY;
  if (key?.trim())
    return check("pass", "WILDBOTS_VAULT_KEY is set. Keep a copy away from this server.");
  const exists = await databaseExists(database, cwd).catch(() => true);
  if (key !== undefined)
    return check(
      "fail",
      exists
        ? "WILDBOTS_VAULT_KEY is blank, which the server refuses. Restore the original key, or remove the line if the database holds its own."
        : "WILDBOTS_VAULT_KEY is blank, which the server refuses. Run pnpm run setup to generate it.",
    );
  return check(
    "warn",
    exists
      ? "WILDBOTS_VAULT_KEY is not set, so the vault key is stored in the database it protects."
      : "WILDBOTS_VAULT_KEY is not set. Run pnpm run setup to generate it before the first start.",
  );
}

export async function checkHarnessBinaries(
  pathEnv: string | undefined = process.env.PATH,
  fallbackHarness?: NativeHarnessKind,
): Promise<DoctorCheck> {
  const entries = Object.entries(HARNESS_BINARIES) as [NativeHarnessKind, string][];
  const resolved = await Promise.all(
    entries.map(async ([harness, bin]) => ({
      harness,
      bin,
      found: await findExecutableOnPath(bin, pathEnv),
    })),
  );
  const available = resolved.filter((entry) => entry.found !== null);
  const missing = resolved.filter((entry) => entry.found === null);

  if (available.length === 0) {
    return {
      id: "harnesses",
      label: "Harness binaries",
      status: "warn",
      detail: `No native harness binaries found on PATH (checked: ${entries.map(([, bin]) => bin).join(", ")}).`,
    };
  }

  const foundSummary = available.map((entry) => `${entry.harness} (${entry.bin})`).join(", ");
  const missingSummary = missing.length
    ? `; not found: ${missing.map((entry) => `${entry.harness} (${entry.bin})`).join(", ")}`
    : "";

  if (fallbackHarness) {
    const fallbackEntry = resolved.find((entry) => entry.harness === fallbackHarness);
    if (fallbackEntry && fallbackEntry.found === null) {
      return {
        id: "harnesses",
        label: "Harness binaries",
        status: "warn",
        detail: `Configured fallback harness ${fallbackHarness} (${fallbackEntry.bin}) not found on PATH. Available: ${foundSummary}${missingSummary}.`,
      };
    }
  }

  return {
    id: "harnesses",
    label: "Harness binaries",
    status: "pass",
    detail: `Available: ${foundSummary}${missingSummary}.`,
  };
}

/** Whether this machine has the Bun the repository builds with, and whether `bun` on PATH is that one. */
export function checkBunPin(env: NodeJS.ProcessEnv = process.env): DoctorCheck {
  const check = (status: DoctorCheckStatus, detail: string): DoctorCheck => ({
    id: "bun",
    label: "Pinned Bun",
    status,
    detail,
  });
  let pinned: string | null;
  try {
    pinned = findPinnedBun({ env });
  } catch (error) {
    return check("warn", error instanceof Error ? error.message : String(error));
  }
  if (!pinned)
    return check(
      "warn",
      `${missingBunMessage(undefined, env)} Run node scripts/pinned-bun.ts to download it.`,
    );
  const [onPath] = bunsOnPath(env);
  const onPathVersion = onPath ? bunVersion(onPath, env) : null;
  if (onPath && onPathVersion !== readPin())
    return check(
      "warn",
      `\`bun\` on PATH is ${onPathVersion ?? "unreadable"} at ${onPath}, not ${readPin()}. Builds and checks use ${pinned}.`,
    );
  return check("pass", `Bun ${readPin()} at ${pinned}.`);
}

export async function runDoctor(
  values: NodeJS.ProcessEnv,
  options: { cwd?: string; pathEnv?: string } = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  let config: Config | undefined;

  try {
    config = loadConfig(values);
    if (!config.localDevAuth && (!config.googleClientId || !config.householdEmails.length)) {
      checks.push({
        id: "config",
        label: "Configuration",
        status: "fail",
        detail:
          "Configure Google sign-in and HOUSEHOLD_EMAILS, or explicitly select local test sign-in on a loopback development installation.",
      });
    } else {
      const authMode = config.localDevAuth
        ? "local dev auth"
        : `Google sign-in (${config.householdEmails.length} household member${config.householdEmails.length === 1 ? "" : "s"})`;
      checks.push({
        id: "config",
        label: "Configuration",
        status: "pass",
        detail: `${config.production ? "Production" : "Development"} mode at ${config.origin} (${authMode}).`,
      });
    }
  } catch (error) {
    checks.push({
      id: "config",
      label: "Configuration",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const database = config?.database ?? values.APP_DATABASE ?? "./data/app.sqlite";
  checks.push(await checkDatabasePath(database, options.cwd));
  checks.push(await checkVaultKey(values, database, options.cwd));
  checks.push(
    await checkHarnessBinaries(
      options.pathEnv ?? values.PATH ?? process.env.PATH,
      config?.nativeHarness?.fallback?.harness,
    ),
  );

  checks.push(checkBunPin({ ...values, PATH: options.pathEnv ?? values.PATH ?? process.env.PATH }));

  return {
    ok: checks.every((check) => check.status !== "fail"),
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = report.checks.map(
    (check) => `[${check.status.toUpperCase()}] ${check.label}: ${check.detail}`,
  );
  const warnings = report.checks.filter((check) => check.status === "warn").length;
  const failures = report.checks.filter((check) => check.status === "fail").length;
  if (failures > 0) {
    lines.push(
      `WildBots doctor: ${failures} failed, ${warnings} warning${warnings === 1 ? "" : "s"}.`,
    );
  } else if (warnings > 0) {
    lines.push(`WildBots doctor: ready with ${warnings} warning${warnings === 1 ? "" : "s"}.`);
  } else {
    lines.push("WildBots doctor: ready.");
  }
  return lines.join("\n");
}

export async function verifyAndSave(
  filename: string,
  original: string | undefined,
  next: string,
  exported: NodeJS.ProcessEnv = process.env,
) {
  const status = await checkSetup(effectiveEnv(next, exported).values);
  await savePrivateEnv(filename, original, next);
  return status;
}

function ask(label: string, fallback = ""): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve, reject) => {
    let answered = false;
    terminal.on("close", () => {
      if (!answered) reject(new Error("Setup cancelled. No settings were saved."));
    });
    terminal.on("SIGINT", () => terminal.close());
    terminal.question(`${label}${fallback ? ` [${fallback}]` : ""}: `, (answer) => {
      answered = true;
      terminal.close();
      resolve(answer.trim() || fallback);
    });
  });
}

async function main() {
  const doctor = process.argv.slice(2).includes("--check");
  if (process.argv.slice(2).some((argument) => argument !== "--check"))
    throw new Error("Use pnpm run setup or pnpm run doctor.");
  const filename = path.resolve(".env");
  const original = await readPrivateEnv(filename);
  const source = original ?? (await fs.readFile(".env.example", "utf8"));
  const current = effectiveEnv(source);
  if (current.shadowed.length)
    console.log(
      `Exported environment settings override the file: ${current.shadowed.join(", ")}. Values are not displayed.`,
    );
  if (doctor) {
    const report = await runDoctor(current.values);
    console.log(formatDoctorReport(report));
    process.exitCode = report.ok ? 0 : 1;
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(
      "Setup needs an interactive terminal. Run pnpm run setup in a terminal, or use pnpm run doctor to check existing settings.",
    );
  const values = current.values;
  const changes: EnvValues = {};
  const { origin: publicOrigin, correction } = await resolveSetupOrigin(values);
  if (correction !== undefined) changes.APP_ORIGIN = correction;
  const production =
    values.NODE_ENV === "production" ||
    !loopback(values.HOST || "127.0.0.1") ||
    !loopback(publicOrigin.hostname);
  let mode = "google";
  if (!production) {
    mode = await ask(
      "Sign-in: google or local test",
      values.LOCAL_DEV_AUTH === "true" ? "local" : "google",
    );
    if (!["google", "local"].includes(mode))
      throw new Error("Choose google or local. No settings were saved.");
  } else
    console.log(
      "This installation requires Google sign-in. Production mode and binding are preserved.",
    );
  changes.LOCAL_DEV_AUTH = mode === "local" ? "true" : "false";
  if (mode === "google") {
    changes.APP_ORIGIN ??= await ask(
      "Application origin used by the browser",
      values.APP_ORIGIN || publicOrigin.origin,
    );
    changes.GOOGLE_CLIENT_ID = await ask("Google OAuth web client ID", values.GOOGLE_CLIENT_ID);
    changes.HOUSEHOLD_EMAILS = await ask(
      "Allowed household emails, comma-separated",
      values.HOUSEHOLD_EMAILS,
    );
  }
  const conflict = Object.keys(changes).filter(
    (key) => process.env[key] !== undefined && process.env[key] !== changes[key],
  );
  if (conflict.length)
    throw new Error(
      `Unset conflicting exported settings before saving: ${conflict.join(", ")}. No settings were saved.`,
    );
  Object.assign(changes, await vaultKeyChange(values));
  const next = updateEnv(source, changes);
  await verifyAndSave(filename, original, next);
  console.log(
    "Verified settings saved to .env with owner-only permissions. Run pnpm run build, then pnpm start.",
  );
  const vault = await checkVaultKey(
    effectiveEnv(next).values,
    values.APP_DATABASE ?? "./data/app.sqlite",
  );
  if (changes.WILDBOTS_VAULT_KEY)
    console.log(
      "A new vault key was generated. Keep a copy somewhere safe: saved secrets need it.",
    );
  else if (vault.status !== "pass") console.log(vault.detail);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Setup failed. No settings were saved.");
    process.exitCode = 1;
  });
}
