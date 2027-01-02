import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { createProviderAccounts } from "../../src/server/provider-accounts.js";
import { createLaunchPolicy } from "../../src/server/harness/launch-policy.js";
import { createGrokDriver } from "../../src/server/harness/grok-driver.js";
import { createOpenCodeDriver } from "../../src/server/harness/opencode-driver.js";
import { createPiDriver } from "../../src/server/harness/pi-driver.js";
import { createWildbotsMcpServer } from "../../src/server/mcp/wildbots-mcp.js";
import { wildbotsServer } from "../../src/server/native-harness.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/server/store.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { MockDriver } from "../helpers/mock-harness.js";
import { signIn } from "../helpers/server.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.unstubAllEnvs();
});
const origin = "https://app.example.invalid";
const model = "deepseek/deepseek-v4.1-flash-1214";
const backup = {
  harness: "opencode",
  provider: "openrouter",
  model,
  credentialId: "router",
} as const;

async function setup() {
  vi.stubEnv("OPENROUTER_API_KEY", undefined);
  const store = new Store(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "routing-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const files = fileSigner(store.files.fileKeys());
  const codex = new MockDriver();
  const drivers = {
    codex,
    opencode: createOpenCodeDriver(),
    pi: createPiDriver(),
    grok: createGrokDriver(),
  };
  for (const driver of Object.values(drivers))
    vi.spyOn(driver, "probe").mockResolvedValue({ available: true });
  const runtime = createHarnessRuntime({ store, workspaceRoot: dir, drivers, files });
  store.accounts.user({ id: "nic", name: "Nic", email: "nic@example.net" });
  store.managedBots.upsertCredential({
    id: "codex-cred",
    label: "Codex",
    vendor: "openai",
    kind: "subscription",
    ownerId: "nic",
    source: "cli_login",
    allowedHarnesses: ["codex"],
  });
  const { id } = await runtime.saveBot({
    name: "Scout",
    harness: "codex",
    instructions: "",
    model: "primary",
    shared: false,
    ownerId: "nic",
    credentialId: "codex-cred",
  });
  const bot = store.managedBots.getManagedBot(id)!;
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "test",
    HOUSEHOLD_EMAILS: "nic@example.net,two@example.invalid",
    INTEGRATION_ADMINS: "nic@example.net",
  });
  const fallback = { harness: "pi", provider: "openrouter", model: "host-model" } as const;
  const providerAccounts = createProviderAccounts({
    store,
    drivers,
    workspaceRoot: dir,
    fallback,
    media: { openaiConfigured: true, xaiConfigured: false },
  });
  const { app } = await createApp(config, runtime, { store, background: false, providerAccounts });
  cleanups.push(() => app.close());
  const admin = signIn(store, origin, "nic", { email: "nic@example.net" });
  const member = signIn(store, origin, "two");
  const patch = (payload: object, headers = admin) =>
    app.inject({ method: "PATCH", url: "/api/provider-accounts/routing", headers, payload });
  const policy = createLaunchPolicy({
    store,
    drivers,
    authRoot: dir,
    extraEnvForBot: () => ({}),
    fallback,
    hostEnv: { OPENROUTER_API_KEY: "server-key" },
  });
  const key = store.managedBots.upsertCredential({
    id: "router",
    kind: "api_key",
    source: "stored_key",
    vendor: "openrouter",
    label: "Router",
    allowedHarnesses: ["opencode"],
  });
  store.secrets.setSecret({ kind: "household", id: "" }, "provider_key:router", "saved-key", "nic");
  return {
    patch,
    app,
    admin,
    member,
    store,
    providerAccounts,
    policy,
    key,
    bot,
    runtime,
    files,
    dir,
  };
}

it("applies a household chain to the running policy, preserves assistant overrides and protects the account", async () => {
  const { patch, policy, bot, store, app, admin, runtime } = await setup();
  expect(policy.resolveFallback(bot)).toMatchObject({
    model: "host-model",
    env: { OPENROUTER_API_KEY: "server-key" },
  });
  const second = { ...backup, model: "another/model" };
  const saved = await patch({ fallbacks: [backup, second] });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json()).toMatchObject({
    images: "prefer_native",
    fallbacks: [backup, second],
    serverDefault: { model: "host-model" },
  });
  expect(saved.body).not.toContain("saved-key");
  expect(await runtime.botDetail(bot.id)).toMatchObject({
    fallbackDefault: { model },
    fallbackCount: 2,
  });
  expect(policy.resolveFallback(bot)).toMatchObject({
    driver: { id: "opencode" },
    model,
    env: { OPENROUTER_API_KEY: "saved-key" },
  });
  expect(policy.fallbackAfterFailure(bot, "offline", policy.resolveFallback(bot))?.model).toBe(
    second.model,
  );
  expect(policy.resolveFallback({ ...bot, fallbacks: [] })).toBeUndefined();
  expect((await patch({ images: "native_only" })).json().fallbacks).toEqual([backup, second]);
  expect(
    (await app.inject({ method: "DELETE", url: "/api/provider-accounts/router", headers: admin }))
      .statusCode,
  ).toBe(409);
  store.secrets.deleteSecret({ kind: "household", id: "" }, "provider_key:router");
  expect(policy.resolveFallback(bot)).toBeUndefined();
  expect((await patch({ fallbacks: [] })).json().images).toBe("native_only");
  expect(policy.resolveFallback(bot)).toBeUndefined();
  await patch({ fallbacks: null });
  expect(policy.resolveFallback(bot)?.model).toBe("host-model");
  store.managedBots.upsertCredential({
    ...store.managedBots.getCredential("router")!,
    allowedHarnesses: ["pi"],
  });
  expect(policy.resolveFallback(bot)).toBeUndefined();
});

it("restricts household edits, rejects wrong vendors, private accounts, duplicate or oversized orders and unintended host login", async () => {
  const { app, member, patch, store, key } = await setup();
  expect((await patch({ fallbacks: [backup] }, member)).statusCode).toBe(403);
  const response = await app.inject({ url: "/api/provider-accounts", headers: member });
  expect(response.json().routing).toBeUndefined();
  expect(response.json().methods).toContainEqual(
    expect.objectContaining({
      harness: "grok",
      capabilities: expect.objectContaining({
        nativeImages: "image_gen",
        nativeVideo: expect.stringContaining("image_to_video"),
      }),
    }),
  );
  const login = await app.inject({
    url: "/api/provider-accounts",
    method: "POST",
    headers: member,
    payload: { source: "cli_login", harness: "grok", scope: "personal" },
  });
  expect(login.statusCode).toBe(400);
  store.managedBots.upsertCredential({ ...key, id: "private", ownerId: "nic" });
  for (const payload of [
    {},
    { images: "guess" },
    { images: "openai", apiKey: "bad" },
    { fallbacks: [backup, backup] },
    { fallbacks: [{ ...backup, provider: "google" }] },
    { fallbacks: [{ ...backup, credentialId: "private" }] },
    { fallbacks: [{ ...backup, credentialId: "codex-cred" }] },
    { fallbacks: [0, 1, 2, 3].map((i) => ({ ...backup, model: String(i) })) },
  ]) {
    expect((await patch(payload)).statusCode).toBe(400);
  }
  expect(store.managedBots.routing()).toEqual({ fallbacks: null, images: "prefer_native" });
});

it("rechecks image billing on an already-open MCP session, including a fallback harness", async () => {
  const { store, files, dir, bot, patch } = await setup();
  const dispatch = vi.fn();
  const mcp = await createWildbotsMcpServer({
    store,
    secrets: store.secrets,
    turnRunning: () => true,
    onToolDispatch: dispatch,
    imageGeneration: { apiKey: "synthetic", outputDir: dir, files },
  });
  cleanups.push(() => mcp.close());
  async function open(harness: "codex" | "opencode") {
    const { spec } = wildbotsServer(mcp, { ...bot, harness }).open!({
      sessionKey: "active",
      scheduled: false,
      mayAct: true,
      ownerOnly: true,
    });
    const rpc = async (method: string, params: object = {}) => {
      const result = await fetch(spec.url!, {
        method: "POST",
        headers: { ...spec.headers, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return result.json();
    };
    await rpc("initialize", { protocolVersion: "2025-06-18" });
    return {
      list: async () => (await rpc("tools/list")).result.tools.map((t: { name: string }) => t.name),
      rpc,
    };
  }
  const primary = await open("codex"),
    other = await open("opencode");
  expect(await primary.list()).not.toContain("image_generate");
  expect(await other.list()).toContain("image_generate");
  await patch({ images: "openai" });
  expect(await primary.list()).toContain("image_generate");
  await patch({ images: "native_only" });
  expect(await other.list()).not.toContain("image_generate");
  expect(
    (await primary.rpc("tools/call", { name: "image_generate", arguments: {} })).error,
  ).toBeDefined();
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps an in-flight order stable when a household edit would repeat a failed backup", async () => {
  const { patch, bot, policy } = await setup();
  const second = { ...backup, model: "another/model" };
  await patch({ fallbacks: [backup, second] });
  const seen: string[] = [];
  await policy.runWithFallback({
    bot,
    signal: new AbortController().signal,
    run: async (target) => {
      seen.push(target.model);
      if (target.model === backup.model) await patch({ fallbacks: [second, backup] });
      if (target.model !== second.model) throw new Error("offline");
      return "recovered";
    },
  });
  expect(seen).toEqual(["primary", backup.model, second.model]);
  expect(policy.resolveFallback(bot)?.model).toBe(second.model);
});
