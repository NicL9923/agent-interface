import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/server/config.js";
import {
  createHeadnetVaultClient,
  headnetProjectForScope,
  validateHeadnetVaultUrl,
} from "../../src/server/headnet-vault.js";
import { Store } from "../../src/server/store.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startFakeHeadnetVault(
  expectedPassword: string,
  records: Array<{ project: string; name: string; value: string; archived?: boolean }>,
) {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push({ path: req.url ?? "", body });
      if (body.password !== expectedPassword) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized", message: "Wrong master password." }));
        return;
      }
      if (req.url === "/api/secrets/list") {
        const project = typeof body.project === "string" ? body.project : undefined;
        const matched = records
          .filter((r) => (!project || r.project === project) && !r.archived)
          .map((r, idx) => ({
            id: `id-${idx}`,
            project: r.project,
            name: r.name,
            notes: "",
            archived: false,
            revision: 1,
            created_at: 1,
            updated_at: 1,
          }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ secrets: matched }));
        return;
      }
      if (req.url === "/api/secrets/reveal") {
        const refs = (body.refs as Array<{ project: string; name: string }>) ?? [];
        const revealed: Array<Record<string, unknown>> = [];
        for (const ref of refs) {
          const hit = records.find(
            (r) => r.project === ref.project && r.name === ref.name && !r.archived,
          );
          if (!hit) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "not_found", message: "Secret not found." }));
            return;
          }
          revealed.push({
            id: "id-hit",
            project: hit.project,
            name: hit.name,
            notes: "",
            archived: false,
            revision: 1,
            created_at: 1,
            updated_at: 1,
            value: hit.value,
          });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ secrets: revealed }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  );
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

describe("HeadnetVaultClient adapter and config wiring", () => {
  it("maps scopes deterministically to valid Headnet Vault project labels", () => {
    expect(headnetProjectForScope({ kind: "household", id: "" })).toBe("wildbots-household");
    expect(headnetProjectForScope({ kind: "owner", id: "nic" })).toBe("wildbots-owner-nic");
    expect(headnetProjectForScope({ kind: "bot", id: "ranch" })).toBe("wildbots-bot-ranch");
    expect(headnetProjectForScope({ kind: "household", id: "" }, "home")).toBe("home-household");

    // Special characters and long IDs sanitize without losing uniqueness, and hashed IDs use a disjoint prefix
    // so direct IDs can never collide with hashed IDs.
    const a = headnetProjectForScope({ kind: "owner", id: "user:alpha@example.com" });
    const b = headnetProjectForScope({ kind: "owner", id: "user:alpha+1@example.com" });
    expect(a).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
    expect(b).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
    expect(a).not.toBe(b);
    expect(a).toContain("-h-");
    // Even if a literal ID tries to spoof the hashed form of `a`, it gets hashed again under `-h-`.
    const spoofedSuffix = a.slice("wildbots-owner-".length);
    const spoofed = headnetProjectForScope({ kind: "owner", id: spoofedSuffix });
    expect(spoofed).not.toBe(a);
  });

  it("enforces HTTPS for remote hosts and allows loopback HTTP only", () => {
    expect(validateHeadnetVaultUrl("https://vault.mesh.example.test:8443/")).toBe(
      "https://vault.mesh.example.test:8443",
    );
    expect(validateHeadnetVaultUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(validateHeadnetVaultUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(() => validateHeadnetVaultUrl("http://vault.mesh.example.test:8443")).toThrow(
      /non-loopback/i,
    );
    expect(() => validateHeadnetVaultUrl("https://user:pass@vault.mesh.example.test")).toThrow(
      /credentials/i,
    );
    expect(() => validateHeadnetVaultUrl("ftp://vault.mesh.example.test")).toThrow(/https/i);
    expect(() => validateHeadnetVaultUrl("https://vault.mesh.example.test?foo=bar")).toThrow(
      /query|fragment/i,
    );
    expect(() => validateHeadnetVaultUrl("https://vault.mesh.example.test#frag")).toThrow(
      /query|fragment/i,
    );
  });

  it("resolves scoped secrets from Headnet Vault via Store, keeps writes in SQLite, and redacts returned values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-hv-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const pwFile = join(dir, "vault.pw");
    writeFileSync(pwFile, "correct-horse-battery-staple\n", { mode: 0o600 });

    const householdSecret = "hv-household-canary-token-888";
    const ownerSecret = "hv-owner-canary-token-999";
    const { url } = await startFakeHeadnetVault("correct-horse-battery-staple", [
      { project: "wildbots-household", name: "HOME_ASSISTANT_TOKEN", value: householdSecret },
      { project: "wildbots-owner-owner1", name: "PERSONAL_API_KEY", value: ownerSecret },
      { project: "wildbots-bot-other", name: "OTHER_BOT_ONLY", value: "should-never-be-seen" },
    ]);

    const headnetVault = createHeadnetVaultClient({
      url,
      passwordFile: pwFile,
      projectPrefix: "wildbots",
    });
    const store = new Store(":memory:", { headnetVault });
    cleanups.push(() => store.close());

    // Local SQLite write wins over Headnet Vault and never calls Headnet Vault for writes.
    store.secrets.setSecret(
      { kind: "bot", id: "ranch" },
      "LOCAL_KEY",
      "local-sqlite-secret-123",
      "one",
    );

    const personalCtx = { botId: "ranch", ownerId: "owner1", shared: false };
    const sharedCtx = { botId: "shared-bot", ownerId: "owner1", shared: true };

    expect(await store.secrets.listSecrets(personalCtx)).toEqual([
      "HOME_ASSISTANT_TOKEN",
      "LOCAL_KEY",
      "PERSONAL_API_KEY",
    ]);
    expect(await store.secrets.listSecrets(sharedCtx)).toEqual(["HOME_ASSISTANT_TOKEN"]);

    expect(await store.secrets.getSecret(personalCtx, "HOME_ASSISTANT_TOKEN")).toBe(
      householdSecret,
    );
    expect(await store.secrets.getSecret(personalCtx, "PERSONAL_API_KEY")).toBe(ownerSecret);
    // Shared bot cannot access owner-scoped Headnet Vault secrets.
    expect(await store.secrets.getSecret(sharedCtx, "PERSONAL_API_KEY")).toBeUndefined();
    // Other bot's project is invisible.
    expect(await store.secrets.getSecret(personalCtx, "OTHER_BOT_ONLY")).toBeUndefined();

    // Values resolved from Headnet Vault are automatically redacted by redactForBot!
    expect(store.secrets.redactForBot("ranch", `Leak: ${householdSecret} and ${ownerSecret}`)).toBe(
      "Leak: [REDACTED] and [REDACTED]",
    );
  });

  it("fails closed when Headnet Vault authentication fails or config is incomplete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-hv-fail-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const pwFile = join(dir, "vault.pw");
    writeFileSync(pwFile, "wrong-password\n", { mode: 0o600 });

    const { url } = await startFakeHeadnetVault("real-password", []);
    const client = createHeadnetVaultClient({
      url,
      passwordFile: pwFile,
      projectPrefix: "wildbots",
    });
    await expect(client.getSecret("TOKEN", { kind: "household", id: "" })).rejects.toThrow(
      /HTTP 401/,
    );

    // Config stays off by default and fails closed when enabled without URL/password.
    const baseEnv = {
      APP_DATABASE: ":memory:",
      WILDBOTS_WORKSPACE_ROOT: dir,
    };
    expect(loadConfig(baseEnv).headnetVault).toBeUndefined();
    expect(() => loadConfig({ ...baseEnv, HEADNET_VAULT_ENABLED: "true" })).toThrow(
      /HEADNET_VAULT_URL/,
    );
    expect(() =>
      loadConfig({
        ...baseEnv,
        HEADNET_VAULT_ENABLED: "true",
        HEADNET_VAULT_URL: "http://127.0.0.1:8787",
      }),
    ).toThrow(/HEADNET_VAULT_PASSWORD_FILE/);
    expect(
      loadConfig({
        ...baseEnv,
        HEADNET_VAULT_ENABLED: "true",
        HEADNET_VAULT_URL: "http://127.0.0.1:8787",
        HEADNET_VAULT_PASSWORD_FILE: pwFile,
        HEADNET_VAULT_PREFIX: "ranch",
      }).headnetVault,
    ).toEqual({
      url: "http://127.0.0.1:8787",
      passwordFile: pwFile,
      projectPrefix: "ranch",
    });
  });

  it("preserves exact secret bytes including trailing newlines in CLI mode", async () => {
    const cliClient = createHeadnetVaultClient(
      {
        bin: "/fake/agent-vault",
        projectPrefix: "wildbots",
      },
      {
        execFileImpl: (async () => ({
          stdout: "multiline-secret\n",
          stderr: "",
        })) as unknown as NonNullable<
          Parameters<typeof createHeadnetVaultClient>[1]
        >["execFileImpl"] & {},
      },
    );
    expect(await cliClient.getSecret("PEM_KEY", { kind: "household", id: "" })).toBe(
      "multiline-secret\n",
    );
  });
});
