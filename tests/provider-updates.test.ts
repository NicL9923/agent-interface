import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import type { HarnessDriver } from "../src/server/harness/driver.js";
import { createProviderAccounts } from "../src/server/provider-accounts.js";
import {
  compareSemver,
  createProviderUpdater,
  parseAntigravityManifest,
  parseSha256Sums,
} from "../src/server/provider-updates.js";
import { Store } from "../src/server/store.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("provider CLI updates", () => {
  it("compares semver and validates Antigravity manifests and SHA-256 sums", () => {
    expect(compareSemver("1.5.16", "1.5.17")).toBe(-1);
    expect(compareSemver("2.1.332", "2.1.332")).toBe(0);
    expect(compareSemver("0.173.0", "0.172.0")).toBe(1);

    const sha512 = "a".repeat(128);
    expect(
      parseAntigravityManifest(
        {
          version: "1.5.20",
          url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-12345/linux-x64/cli_linux_x64.tar.gz",
          sha512,
        },
        "linux",
        "x64",
      ),
    ).toEqual({
      version: "1.5.20",
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-12345/linux-x64/cli_linux_x64.tar.gz",
      sha512,
    });
    expect(
      parseAntigravityManifest(
        {
          version: "1.5.20",
          url: "https://evil.example/cli.tar.gz",
          sha512,
        },
        "linux",
        "x64",
      ),
    ).toBeNull();

    const sums = parseSha256Sums(
      `${"b".repeat(64)}  codex-package-x86_64-unknown-linux-musl.tar.gz\n`,
    );
    expect(sums.get("codex-package-x86_64-unknown-linux-musl.tar.gz")).toBe("b".repeat(64));
  });

  it("checks latest versions and lets household admins update provider CLIs via API", async () => {
    let claudeVersion = "2.1.330";
    const invalidateModels = vi.fn();
    const claudeDriver: HarnessDriver = {
      id: "claude-code",
      displayName: "Claude Code",
      capabilities: {
        nativeSteering: false,
        resumable: true,
        supportsMcp: true,
        supportsImages: true,
        supportsReasoning: true,
        supportsSpeed: true,
      },
      probe: async () => ({ available: true, version: claudeVersion }),
      listModels: async () => [],
      invalidateModels,
      openSession: async () => {
        throw new Error("unused");
      },
    };
    const runCommand = vi.fn(async (_cmd: string, args: string[]) => {
      if (args[0] === "update") claudeVersion = "2.1.335";
      return { stdout: `${claudeVersion} (Claude Code)\n`, stderr: "" };
    });
    const fetchMock = vi.fn(async () => new Response("2.1.335\n", { status: 200 }));
    const updater = createProviderUpdater({
      fetchImpl: fetchMock as unknown as typeof fetch,
      resolveBinary: async (bin) => (bin === "claude" ? "/home/test/.local/bin/claude" : undefined),
      runCommand,
    });

    const origin = "https://app.example.invalid";
    const dir = mkdtempSync(join(tmpdir(), "wb-prov-upd-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
      INTEGRATION_ADMINS: "one@example.invalid",
    });
    const store = new Store(":memory:");
    const service = createProviderAccounts({
      store,
      drivers: { "claude-code": claudeDriver },
      workspaceRoot: join(dir, "ws"),
      updater,
    });
    const runtime = fakeRuntime({ listBots: async () => [], close: async () => {} });
    const { app } = await createApp(config, runtime, {
      store,
      background: false,
      providerAccounts: service,
    });
    cleanups.push(() => app.close());

    const admin = signIn(store, origin, "one");
    const member = signIn(store, origin, "two");

    const overviewRes = await app.inject({
      method: "GET",
      url: "/api/provider-accounts",
      headers: { cookie: admin.cookie },
    });
    expect(overviewRes.statusCode).toBe(200);
    const overview = overviewRes.json();
    expect(overview.methods[0].cliVersion).toBe("2.1.330");
    expect(overview.methods[0].update).toMatchObject({
      latestVersion: "2.1.335",
      updateAvailable: true,
      canUpdate: true,
    });

    // Non-admins are rejected with 403.
    const forbiddenRes = await app.inject({
      method: "POST",
      url: "/api/provider-accounts/providers/claude-code/update",
      headers: member,
    });
    expect(forbiddenRes.statusCode).toBe(403);

    // Admins can trigger the update and invalidate caches.
    const updateRes = await app.inject({
      method: "POST",
      url: "/api/provider-accounts/providers/claude-code/update",
      headers: admin,
    });
    expect(updateRes.statusCode).toBe(200);
    const updated = updateRes.json();
    expect(updated.message).toContain("2.1.335");
    expect(updated.method.cliVersion).toBe("2.1.335");
    expect(updated.method.update.updateAvailable).toBe(false);
    expect(invalidateModels).toHaveBeenCalled();
  });
});
