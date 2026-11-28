import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { assertCredentialPolicy } from "../src/server/credential-policy.js";
import { fileSigner } from "../src/server/file-signer.js";
import { createHarnessRuntime } from "../src/server/harness/runtime.js";
import { filterHarnessEnv } from "../src/server/harness/process-spawn.js";
import type { HarnessDriver } from "../src/server/harness/driver.js";
import { Store } from "../src/server/store.js";
import type { IntegrationFlow, IntegrationRequest } from "../src/shared/integrations.js";
import { fakeRuntime } from "./helpers/fake-runtime.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function stubDriver(): HarnessDriver {
  return {
    id: "codex",
    displayName: "Codex",
    capabilities: {
      nativeSteering: false,
      resumable: true,
      supportsMcp: true,
      supportsImages: false,
      supportsReasoning: false,
      supportsSpeed: false,
    },
    async probe() {
      return { available: true, version: "1.0.0" };
    },
    async listModels() {
      return [{ id: "codex", name: "Codex", authenticated: true, models: [] }];
    },
    async openSession() {
      throw new Error("not used");
    },
  };
}

describe("native runtime polish: skills single source of truth, MCP OAuth callback route, and user isolation", () => {
  it("keeps bot_skills, runtime.skills/setSkills, botDetail.enabledSkills, and managed_bots.enabled_skills atomically in sync", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "wildbots-skills-sync-"));
    cleanups.push(() => rmSync(workspaceRoot, { recursive: true, force: true }));
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const files = fileSigner(store.fileKeys());
    store.managedBots.upsertCredential({
      id: "cred-key",
      label: "OpenAI",
      kind: "api_key",
      vendor: "openai",
      envVar: "OPENAI_API_KEY",
      allowedHarnesses: ["codex"],
    });

    const runtime = createHarnessRuntime({
      store,
      drivers: { codex: stubDriver() },
      workspaceRoot,
      files,
    });
    cleanups.push(() => runtime.close());

    const created = await runtime.saveBot({
      name: "Ranch",
      instructions: "Help around the ranch",
      model: "gpt-5",
      shared: true,
      credentialId: "cred-key",
    });

    expect((await runtime.capabilities(created.id)).skills.supported).toBe(true);
    expect(created.enabledSkills).toEqual([]);

    // Propose and approve two skills via store.memory (the same path skill_propose uses).
    const first = store.memory.proposeSkillEdit(
      created.id,
      {
        op: "create",
        slug: "barn-check",
        title: "Barn check",
        description: "Inspect the barn routine",
        body: "Check gates and water troughs.",
      },
      { origin: "bot", reason: "Learned routine" },
    );
    expect(first.status).toBe("pending");
    // Pending skill is NOT active yet.
    expect((await runtime.botDetail(created.id)).enabledSkills).toEqual([]);
    expect(await runtime.skills(created.id)).toEqual([]);

    if (first.status === "pending") {
      store.memory.approveSkillProposal(created.id, first.revision.id, "one");
    }
    const second = store.memory.proposeSkillEdit(
      created.id,
      {
        op: "create",
        slug: "weather-brief",
        title: "Weather brief",
        description: "Morning weather summary",
        body: "Report local wind and rain forecast.",
      },
      { origin: "bot", reason: "Daily brief" },
    );
    if (second.status === "pending") {
      store.memory.approveSkillProposal(created.id, second.revision.id, "one");
    }

    // Both botDetail() and raw SQLite managed_bots.enabled_skills reflect bot_skills without drift.
    expect((await runtime.botDetail(created.id)).enabledSkills).toEqual([
      "barn-check",
      "weather-brief",
    ]);
    expect(store.managedBots.getManagedBot(created.id)?.enabledSkills).toEqual([
      "barn-check",
      "weather-brief",
    ]);
    expect(await runtime.skills(created.id)).toEqual([
      {
        id: "barn-check",
        name: "Barn check",
        description: "Inspect the barn routine",
        enabled: true,
      },
      {
        id: "weather-brief",
        name: "Weather brief",
        description: "Morning weather summary",
        enabled: true,
      },
    ]);

    // Toggling via setSkills (UI checkboxes) updates bot_skills.status and managed_bots.enabled_skills.
    await runtime.setSkills(created.id, ["weather-brief"]);
    expect(store.memory.skill(created.id, "barn-check")?.status).toBe("retired");
    expect(store.memory.skill(created.id, "weather-brief")?.status).toBe("active");
    expect((await runtime.botDetail(created.id)).enabledSkills).toEqual(["weather-brief"]);
    expect(store.managedBots.getManagedBot(created.id)?.enabledSkills).toEqual(["weather-brief"]);

    // Re-enabling via setSkills restores the retired skill to active.
    await runtime.setSkills(created.id, ["barn-check", "weather-brief"]);
    expect(store.memory.skill(created.id, "barn-check")?.status).toBe("active");
    expect((await runtime.botDetail(created.id)).enabledSkills).toEqual([
      "barn-check",
      "weather-brief",
    ]);

    // Undoing the re-enable revision syncs managed_bots.enabled_skills back atomically.
    const latestRev = store.memory
      .listRevisions(created.id)
      .find((rev) => rev.target === "skill" && rev.name === "barn-check")!;
    store.memory.undoSkillRevision(created.id, latestRev.id, "one");
    expect(store.managedBots.getManagedBot(created.id)?.enabledSkills).toEqual(["weather-brief"]);
    expect((await runtime.botDetail(created.id)).enabledSkills).toEqual(["weather-brief"]);
  });

  it("handles public GET /integrations/mcp/callback securely and routes mcp:* connect/add_mcp redirectUri to it", async () => {
    const calls: IntegrationRequest[] = [];
    const runtime = fakeRuntime({
      close: async () => {},
      integrationRequest: vi.fn(async (input: IntegrationRequest): Promise<IntegrationFlow> => {
        calls.push(input);
        if (input.operation === "callback") {
          return { kind: "connected", status: "approved", message: "Connected." };
        }
        return { kind: "connected", status: "approved", message: "OK" };
      }),
    });
    const config = loadConfig({
      APP_DATABASE: ":memory:",
      LOCAL_DEV_AUTH: "true",
      APP_ORIGIN: "http://127.0.0.1:3000",
    });
    const { app } = await createApp(config, runtime);
    cleanups.push(() => app.close());

    // Public callback works without session cookie, sets strict security headers, and never echoes code/state.
    const state = "s".repeat(32);
    const secretCode = "oauth-auth-code-never-echo";
    const cb = await app.inject({
      method: "GET",
      url: `/integrations/mcp/callback?state=${state}&code=${secretCode}`,
    });
    expect(cb.statusCode).toBe(200);
    expect(cb.headers["cache-control"]).toBe("no-store");
    expect(cb.headers["content-security-policy"]).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(cb.body).toContain("Authorization received");
    expect(cb.body).not.toContain(secretCode);
    expect(cb.body).not.toContain(state);
    expect(calls[0]).toMatchObject({
      operation: "callback",
      callbackUrl: `http://127.0.0.1:3000/integrations/mcp/callback?state=${state}&code=${secretCode}`,
    });
  });

  it("supports opt-in WILDBOTS_SHARED_OS_USER isolation while preserving single-user defaults and env filtering", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-isolation-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Single-user default: userIsolation and sharedOsUser remain unset.
    const defaultCfg = loadConfig({ APP_DATABASE: ":memory:", WILDBOTS_WORKSPACE_ROOT: dir });
    expect(defaultCfg.nativeHarness?.sharedOsUser).toBeUndefined();
    expect(defaultCfg.nativeHarness?.userIsolation).toBeUndefined();

    // Opt-in shared Unix user validates username and activates userIsolation.
    expect(() =>
      loadConfig({
        APP_DATABASE: ":memory:",
        WILDBOTS_WORKSPACE_ROOT: dir,
        WILDBOTS_SHARED_OS_USER: "INVALID USER!",
      }),
    ).toThrow(/WILDBOTS_SHARED_OS_USER/);
    const isolatedCfg = loadConfig({
      APP_DATABASE: ":memory:",
      WILDBOTS_WORKSPACE_ROOT: dir,
      WILDBOTS_SHARED_OS_USER: "wildbots-shared",
    });
    expect(isolatedCfg.nativeHarness?.sharedOsUser).toBe("wildbots-shared");
    expect(isolatedCfg.nativeHarness?.userIsolation).toBe(true);

    // filterHarnessEnv keeps API keys while dropping reserved host/auth variables.
    expect(
      filterHarnessEnv({
        HOME: "/home/server",
        PATH: "/evil",
        WILDBOTS_VAULT_KEY: "secret",
        SSH_AUTH_SOCK: "/tmp/agent.sock",
        OPENAI_API_KEY: "sk-test-123",
        GEMINI_API_KEY: "gem-test-456",
        AGY_ACP_FORCE_FILE_STORAGE: "1",
      }),
    ).toEqual({
      OPENAI_API_KEY: "sk-test-123",
      GEMINI_API_KEY: "gem-test-456",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
    });

    // Credential policy allows shared bots under wildbots-shared for both API keys and matching shared subscription.
    expect(() =>
      assertCredentialPolicy(
        { harness: "antigravity", ownerId: "", ownerOsUser: "wildbots-shared", shared: true },
        {
          kind: "api_key",
          allowedHarnesses: ["antigravity"],
          envVar: "GEMINI_API_KEY",
        },
        { kind: "configure" },
      ),
    ).not.toThrow();
    expect(() =>
      assertCredentialPolicy(
        { harness: "antigravity", ownerId: "", ownerOsUser: "wildbots-shared", shared: true },
        {
          kind: "subscription",
          ownerId: "household-admin",
          osUser: "wildbots-shared",
          allowedHarnesses: ["antigravity"],
        },
        { kind: "configure" },
      ),
    ).not.toThrow();

    // Runtime saveBot defaults shared API-key bots to sharedOsUser when opted in.
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.managedBots.upsertCredential({
      id: "cred-api",
      label: "API",
      kind: "api_key",
      vendor: "openai",
      envVar: "OPENAI_API_KEY",
      allowedHarnesses: ["codex"],
    });
    const runtime = createHarnessRuntime({
      store,
      drivers: { codex: stubDriver() },
      workspaceRoot: dir,
      files: fileSigner(store.fileKeys()),
      sharedOsUser: "wildbots-shared",
    });
    cleanups.push(() => runtime.close());

    await runtime.saveBot({
      name: "Household Helper",
      instructions: "Help everyone",
      model: "gpt-5",
      shared: true,
      credentialId: "cred-api",
    });
    expect(store.managedBots.getManagedBot("household-helper")?.ownerOsUser).toBe(
      "wildbots-shared",
    );

    // Personal bot does NOT inherit sharedOsUser.
    await runtime.saveBot({
      name: "My Bot",
      instructions: "Private",
      model: "gpt-5",
      shared: false,
      ownerId: "one",
      ownerOsUser: userInfo().username,
      credentialId: "cred-api",
    });
    expect(store.managedBots.getManagedBot("my-bot")?.ownerOsUser).toBe(userInfo().username);
  });
});
