import { mkdirSync, symlinkSync } from "node:fs";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { createProviderAccounts } from "../../src/server/provider-accounts.js";
import { createProviderUpdater, type ProviderUpdater } from "../../src/server/provider-updates.js";
import { Store } from "../../src/server/store.js";
import { MockDriver } from "../helpers/mock-harness.js";
import { fakeRuntime, signIn } from "../helpers/server.js";
import type { NativeHarnessKind } from "../../src/shared/harness.js";
import type { ProviderUpdatesOverview } from "../../src/shared/provider-accounts.js";

const origin = "https://app.example.invalid";
function startApp(store: Store, providerAccounts?: ReturnType<typeof createProviderAccounts>) {
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "test",
    HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
    INTEGRATION_ADMINS: "one@example.invalid",
  });
  return createApp(config, fakeRuntime({ listBots: async () => [], close: async () => {} }), {
    store,
    ...(providerAccounts ? { providerAccounts } : {}),
    background: false,
  });
}

it("gives Home an empty admin update summary on runtimes without provider accounts", async ({
  onTestFinished,
}) => {
  const store = new Store(":memory:");
  const { app } = await startApp(store);
  onTestFinished(() => app.close());
  const admin = signIn(store, origin, "one");
  const member = signIn(store, origin, "two");
  const url = "/api/provider-accounts/updates";
  const summary = await app.inject({ url, headers: admin });
  expect(summary.statusCode).toBe(200);
  expect(summary.json()).toEqual({ methods: [] });
  expect((await app.inject({ url, headers: member })).statusCode).toBe(403);
  expect((await app.inject({ method: "POST", url, headers: admin })).statusCode).toBe(409);
});

it("limits updates to admins, coalesces clicks, skips manual installs and continues after a failure", async ({
  onTestFinished,
}) => {
  const store = new Store(":memory:");
  const gate = Promise.withResolvers<void>();
  const updated = new Set<string>();
  const drivers = Object.fromEntries(
    (["codex", "claude-code", "pi", "opencode", "grok"] as const).map((id) => [
      id,
      {
        id,
        displayName: id,
        capabilities: new MockDriver().capabilities,
        probe: async () => ({
          available: id !== "opencode",
          version: updated.has(id) ? "2.0.0" : "1.0.0",
        }),
        listModels: async () => [],
        openSession: async () => {
          throw Error("unexpected session");
        },
      },
    ]),
  );
  const calls: string[] = [];
  const updater: ProviderUpdater = {
    inspect: async (id, version) => ({
      updateAvailable: id !== "grok" && version === "1.0.0",
      latestVersion: id === "grok" ? "1.0.0" : "2.0.0",
      canUpdate: id !== "pi",
      state: "idle",
    }),
    update: async (id: NativeHarnessKind) => {
      calls.push(id);
      await gate.promise;
      if (calls.length === 1) throw Error("private stderr");
      updated.add(id);
      return { ok: true, message: "Updated" };
    },
  };
  const service = createProviderAccounts({ store, drivers, workspaceRoot: "/unused", updater });
  const { app } = await startApp(store, service);
  onTestFinished(async () => {
    gate.resolve();
    await app.close();
  });
  const headers = signIn(store, origin, "one");
  const member = signIn(store, origin, "two");
  const url = "/api/provider-accounts/updates";
  for (const method of ["GET", "POST"] as const) {
    expect((await app.inject({ method, url, headers: member })).statusCode).toBe(403);
  }
  expect(
    (await app.inject({ method: "POST", url, headers: { cookie: headers.cookie, origin } }))
      .statusCode,
  ).toBe(403);
  const status = async () => (await app.inject({ url, headers })).json<ProviderUpdatesOverview>();
  expect((await status()).methods).toHaveLength(5);
  expect(calls).toEqual([]);
  const start = async () =>
    (await app.inject({ method: "POST", url, headers })).json<ProviderUpdatesOverview>();
  const [a, b] = await Promise.all([start(), start()]);
  expect(a.batch?.items).toEqual([
    { harness: "codex", state: "running" },
    { harness: "claude-code", state: "queued" },
  ]);
  expect(b.batch?.id).toBe(a.batch?.id);
  expect((await start()).batch?.id).toBe(a.batch?.id);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/provider-accounts/providers/claude-code/update",
        headers,
      })
    ).statusCode,
  ).toBe(409);
  expect(calls).toEqual(["codex"]);
  gate.resolve();
  await vi.waitFor(async () =>
    expect((await status()).batch?.items).toMatchObject([
      { state: "failed" },
      { state: "succeeded" },
    ]),
  );
  expect(JSON.stringify(await status())).not.toContain("private stderr");
  expect((await start()).batch?.items.map((i) => i.harness)).toEqual(["codex"]);
  await vi.waitFor(async () => expect((await status()).batch?.items[0]?.state).toBe("succeeded"));
  expect(calls).toEqual(["codex", "claude-code", "codex"]);
  expect((await start()).batch).toBeUndefined();
});

it.each(["grok", "opencode"] as const)(
  "refuses to update %s outside its supported major",
  async (harness) => {
    const runCommand = vi.fn(async () => ({ stderr: "", stdout: "" }));
    const updater = createProviderUpdater({
      resolveBinary: async () =>
        harness === "grok"
          ? "/home/test/.grok/bin/grok"
          : "/opt/test/node_modules/@opencode/cli/bin/opencode",
      runCommand,
    });
    expect(await updater.inspect(harness, "1.0.122")).toMatchObject({
      canUpdate: false,
      updateAvailable: false,
    });
    await expect(updater.update(harness, "1.0.122")).rejects.toThrow(/2\.x/);
    expect(runCommand).not.toHaveBeenCalled();
  },
);

it("allows the OpenCode launcher postinstall only in its npm prefix, preserving other script choices", async ({
  onTestFinished,
}) => {
  const prefix = mkdtempSync(join(tmpdir(), "wb-open-prefix-"));
  onTestFinished(() => rmSync(prefix, { recursive: true, force: true }));
  writeFileSync(join(prefix, "package.json"), JSON.stringify({ allowScripts: { other: false } }));
  const command = vi.fn(async () => ({ stdout: "opencode v2.7.0", stderr: "" }));
  const updater = createProviderUpdater({
    resolveBinary: async () => join(prefix, "node_modules/@opencode/cli/bin/opencode.exe"),
    runCommand: command,
  });
  await expect(updater.update("opencode", "2.6.0")).resolves.toMatchObject({ version: "2.7.0" });
  expect(command).toHaveBeenCalledWith("npm", ["install", "--prefix", prefix, "@opencode/cli@2"]);
  expect(JSON.parse(readFileSync(join(prefix, "package.json"), "utf8"))).toEqual({
    allowScripts: { other: false, "@opencode/cli": true },
  });
});

it("recognizes a Grok 2 agent-host install with redirected home and no installer field", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "wb-grok-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "grok", "downloads");
  mkdirSync(dir, { recursive: true });
  const host = join(dir, "agent-host-2.0.30-macos-aarch64");
  writeFileSync(host, "");
  const binary = join(root, "grok-cli");
  symlinkSync(host, binary);
  const runCommand = vi.fn(async (_cmd: string, args: string[]) => ({
    stdout: args.includes("--check")
      ? JSON.stringify({
          currentVersion: "2.0.30",
          installedVersion: "2.0.30",
          latestVersion: "2.0.31",
          updateAvailable: true,
        })
      : "grok 2.0.31",
    stderr: "",
  }));
  const updater = createProviderUpdater({ resolveBinary: async () => binary, runCommand });
  expect(await updater.inspect("grok", "2.0.30")).toMatchObject({
    canUpdate: true,
    updateAvailable: true,
    latestVersion: "2.0.31",
  });
  await expect(updater.update("grok", "2.0.30")).resolves.toMatchObject({ version: "2.0.31" });
  expect(
    runCommand.mock.calls.some(
      ([cmd, args]) => cmd === binary && args.join(" ") === "update --version 2.0.31",
    ),
  ).toBe(true);
});
