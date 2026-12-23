import { childEnv } from "./child-env.js";
import { execFileAsync, spawn } from "./child-process.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import type { HeadnetVaultClient, SecretScope } from "./store-secrets.js";

const HEADNET_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_PROJECT_LEN = 64;
const MAX_NAME_LEN = 128;
const DEFAULT_TIMEOUT_MS = 15_000;

export interface HeadnetVaultConfig {
  /** Base URL of the Headnet Vault server (`https://...` or loopback `http://...`). */
  url?: string;
  /** Absolute path to a file containing the Headnet Vault master password. */
  passwordFile?: string;
  /** Command whose stdout returns the Headnet Vault master password. */
  passwordCommand?: string;
  /** Optional `hv` / `headnet-vault` CLI executable path when using CLI mode. */
  bin?: string;
  /** Prefix used to map WildBots scopes to Headnet Vault project labels (default: `"wildbots"`). */
  projectPrefix: string;
  /** Request / subprocess timeout in milliseconds. */
  timeoutMs?: number;
}

interface HeadnetListResponse {
  secrets?: Array<{
    project?: unknown;
    name?: unknown;
    archived?: unknown;
  }>;
}

interface HeadnetRevealResponse {
  secrets?: Array<{
    project?: unknown;
    name?: unknown;
    archived?: unknown;
    value?: unknown;
  }>;
}

/**
 * Validates a Headnet Vault URL: HTTPS everywhere, or plaintext HTTP on loopback only,
 * with no embedded credentials. Mirrors `headnet-vault`'s own `client::validate_url`.
 */
export function validateHeadnetVaultUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("HEADNET_VAULT_URL must be a valid https:// (or loopback http://) URL");
  }
  if (parsed.username || parsed.password || trimmed.includes("@")) {
    throw new Error("HEADNET_VAULT_URL must not contain embedded credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("HEADNET_VAULT_URL must not contain query parameters or fragments");
  }
  if (parsed.protocol === "http:") {
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const isLoopback =
      hostname === "localhost" ||
      hostname === "::1" ||
      (isIP(hostname) === 4 && hostname.startsWith("127."));
    if (!isLoopback) {
      throw new Error(
        "HEADNET_VAULT_URL refuses plaintext http:// to a non-loopback host; use https://",
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new Error("HEADNET_VAULT_URL must start with https:// (or http:// for loopback)");
  }
  return trimmed;
}

/**
 * Deterministically maps a WildBots secret scope to a valid Headnet Vault project label
 * (`1..64` chars of `[A-Za-z0-9._-]`, starting with an ASCII alphanumeric).
 */
export function headnetProjectForScope(scope: SecretScope, prefix = "wildbots"): string {
  const cleanPrefix = prefix.trim();
  if (!cleanPrefix || cleanPrefix.length > 32 || !HEADNET_LABEL_PATTERN.test(cleanPrefix)) {
    throw new Error(
      "HEADNET_VAULT_PREFIX must be 1-32 characters of A-Z, a-z, 0-9, '.', '_' or '-', starting with a letter or digit",
    );
  }
  if (scope.kind === "household") return `${cleanPrefix}-household`;
  const rawId = scope.id.trim();
  if (!rawId) throw new Error(`Headnet Vault scope '${scope.kind}' requires an identifier.`);
  const base = `${cleanPrefix}-${scope.kind}`;
  // Reserve the `h-` prefix exclusively for hashed encodings so no direct ID can alias a hashed ID.
  if (
    HEADNET_LABEL_PATTERN.test(rawId) &&
    !rawId.startsWith("h-") &&
    base.length + 1 + rawId.length <= MAX_PROJECT_LEN
  ) {
    return `${base}-${rawId}`;
  }
  const digest = createHash("sha256").update(rawId).digest("hex").slice(0, 16);
  return `${base}-h-${digest}`;
}

function isValidHeadnetSecretName(name: string): boolean {
  return name.length >= 1 && name.length <= MAX_NAME_LEN && HEADNET_LABEL_PATTERN.test(name);
}

/** The operator's password command may read a systemd credential. Nothing else of ours is passed. */
const helperEnvironment = () => childEnv({ pass: ["CREDENTIALS_DIRECTORY"] });

/**
 * Read-only `HeadnetVaultClient` adapter for WildBots `SecretRepository`.
 * Supports direct Headnet Vault HTTP JSON API (`/api/secrets/list`, `/api/secrets/reveal`)
 * or invoking an installed `hv` / `headnet-vault` CLI binary. Fails closed on configuration
 * or transport errors and never logs secret values or master passwords.
 */
export function createHeadnetVaultClient(
  config: HeadnetVaultConfig,
  deps: {
    fetchImpl?: typeof fetch;
    execFileImpl?: typeof execFileAsync;
    readFileImpl?: typeof readFile;
  } = {},
): HeadnetVaultClient {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const execFileImpl = deps.execFileImpl ?? execFileAsync;
  const readFileImpl = deps.readFileImpl ?? readFile;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const projectPrefix = config.projectPrefix || "wildbots";
  // Validate prefix eagerly so startup fails closed.
  headnetProjectForScope({ kind: "household", id: "" }, projectPrefix);

  const baseUrl = config.url ? validateHeadnetVaultUrl(config.url) : undefined;
  const bin = config.bin?.trim() || undefined;
  const passwordFile = config.passwordFile?.trim() || undefined;
  const passwordCommand = config.passwordCommand?.trim() || undefined;

  if (!baseUrl && !bin) {
    throw new Error("Headnet Vault requires HEADNET_VAULT_URL or HEADNET_VAULT_BIN when enabled.");
  }
  if (!bin && !passwordFile && !passwordCommand) {
    throw new Error(
      "Headnet Vault HTTP mode requires HEADNET_VAULT_PASSWORD_FILE or HEADNET_VAULT_PASSWORD_COMMAND.",
    );
  }

  async function obtainPassword(): Promise<string> {
    if (passwordFile) {
      const content = await readFileImpl(passwordFile, "utf8");
      const line = content.split(/\r?\n/, 1)[0] ?? "";
      if (!line) throw new Error("Headnet Vault password file is empty.");
      return line;
    }
    if (passwordCommand) {
      const { stdout } = await execFileImpl("/bin/sh", ["-c", passwordCommand], {
        env: helperEnvironment(),
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
      });
      const line = String(stdout).replace(/\r?\n$/, "");
      if (!line) throw new Error("Headnet Vault password command returned an empty password.");
      return line;
    }
    throw new Error("No Headnet Vault password source is configured.");
  }

  async function postJson<T>(
    path: string,
    body: Record<string, unknown>,
  ): Promise<T | "not_found"> {
    if (!baseUrl) throw new Error("Headnet Vault URL is not configured.");
    const password = await obtainPassword();
    const endpoint = new URL(path.replace(/^\/+/, ""), `${baseUrl}/`).href;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ ...body, password }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) return "not_found";
    if (!response.ok) {
      throw new Error(`Headnet Vault refused ${path} (HTTP ${response.status}).`);
    }
    return (await response.json()) as T;
  }

  async function runCli(args: string[]): Promise<{ stdout: string; notFound?: boolean }> {
    if (!bin) throw new Error("Headnet Vault CLI binary is not configured.");
    const cliArgs = ["client"];
    if (baseUrl) cliArgs.push("--url", baseUrl);
    if (passwordCommand) {
      cliArgs.push("--password-command", passwordCommand);
    } else if (passwordFile) {
      cliArgs.push("--password-stdin");
    }
    cliArgs.push(...args);
    if (!passwordCommand && passwordFile && !deps.execFileImpl) {
      const password = await obtainPassword();
      return new Promise((resolve, reject) => {
        const MAX_CLI_BYTES = 1024 * 1024;
        const child = spawn(bin, cliArgs, {
          env: helperEnvironment(),
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let overflowed = false;
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Headnet Vault CLI request timed out."));
        }, timeoutMs);
        child.stdin.on("error", () => undefined);
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          if (stdout.length + chunk.length > MAX_CLI_BYTES) {
            overflowed = true;
            child.kill("SIGKILL");
            return;
          }
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          if (stderr.length < 64 * 1024) stderr += chunk.slice(0, 64 * 1024 - stderr.length);
        });
        child.on("error", () => {
          clearTimeout(timer);
          reject(new Error("Headnet Vault CLI request failed."));
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          if (overflowed) return reject(new Error("Headnet Vault CLI output exceeded limit."));
          if (code === 0) return resolve({ stdout });
          if (/\bnot_found\b|no active secret|secret not found/i.test(stderr)) {
            return resolve({ stdout: "", notFound: true });
          }
          reject(new Error("Headnet Vault CLI request failed."));
        });
        child.stdin.end(`${password}\n`);
      });
    }
    try {
      const { stdout } = await execFileImpl(bin, cliArgs, {
        env: helperEnvironment(),
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      });
      return { stdout: String(stdout) };
    } catch (error) {
      const err = error as { stderr?: string; message?: string };
      const stderr = String(err?.stderr ?? "");
      if (/\bnot_found\b|no active secret|secret not found/i.test(stderr)) {
        return { stdout: "", notFound: true };
      }
      throw new Error("Headnet Vault CLI request failed.");
    }
  }

  return {
    async listSecrets(scope: SecretScope): Promise<readonly string[]> {
      const project = headnetProjectForScope(scope, projectPrefix);
      if (bin) {
        const result = await runCli(["list", "--project", project, "--json"]);
        if (result.notFound || !result.stdout.trim()) return [];
        const parsed = JSON.parse(result.stdout) as unknown;
        const rows = Array.isArray(parsed)
          ? parsed
          : Array.isArray((parsed as HeadnetListResponse)?.secrets)
            ? (parsed as HeadnetListResponse).secrets!
            : [];
        return rows
          .filter(
            (row): row is { project?: unknown; name: string; archived?: unknown } =>
              Boolean(row) &&
              typeof row === "object" &&
              (row as { project?: unknown }).project === project &&
              (row as { archived?: unknown }).archived !== true &&
              typeof (row as { name?: unknown }).name === "string",
          )
          .map((row) => row.name);
      }
      const response = await postJson<HeadnetListResponse>("/api/secrets/list", {
        include_archived: false,
        project,
      });
      if (response === "not_found" || !Array.isArray(response.secrets)) return [];
      return response.secrets
        .filter(
          (row): row is { project: string; name: string; archived?: boolean } =>
            row.project === project && row.archived !== true && typeof row.name === "string",
        )
        .map((row) => row.name);
    },

    async getSecret(name: string, scope: SecretScope): Promise<string | undefined> {
      if (!isValidHeadnetSecretName(name)) return undefined;
      const project = headnetProjectForScope(scope, projectPrefix);
      if (bin) {
        const result = await runCli(["get", `${project}/${name}`, "--stdout"]);
        if (result.notFound) return undefined;
        return result.stdout;
      }
      const response = await postJson<HeadnetRevealResponse>("/api/secrets/reveal", {
        refs: [{ project, name }],
      });
      if (response === "not_found") return undefined;
      const items = response.secrets;
      if (!Array.isArray(items) || items.length !== 1) {
        throw new Error("Headnet Vault returned an unexpected reveal payload.");
      }
      const item = items[0];
      if (
        item.project !== project ||
        item.name !== name ||
        item.archived === true ||
        typeof item.value !== "string"
      ) {
        throw new Error("Headnet Vault reveal response did not match the requested reference.");
      }
      return item.value;
    },
  };
}
