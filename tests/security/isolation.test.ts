import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { HealthMonitor } from "../../src/server/health.js";
import { checkIsolation, isolationGaps, type AccountProbe } from "../../src/server/isolation.js";
import { composeServerRuntime } from "../../src/server/native-harness.js";
import type { BackgroundWorker } from "../../src/server/notifications.js";
import { Store } from "../../src/server/store.js";
import { fakeRuntime } from "../helpers/server.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const service = userInfo().username;
const folder = () => {
  const directory = mkdtempSync(join(tmpdir(), "isolation-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};
const household = {
  HOUSEHOLD_EMAILS: "alice@example.net,bob@example.net",
  GOOGLE_CLIENT_ID: "fixture",
  APP_ORIGIN: "https://app.example.invalid",
  NODE_ENV: "production",
};
const members = "alice@example.net=wildbots-alice, Bob@Example.net=wildbots-bob";
const isolated = {
  WILDBOTS_SHARED_OS_USER: "wildbots-shared",
  WILDBOTS_MEMBER_OS_USERS: members,
};
const load = (env: Record<string, string> = {}) =>
  loadConfig({
    ...household,
    APP_DATABASE: ":memory:",
    WILDBOTS_WORKSPACE_ROOT: folder(),
    ...env,
  });
function household2(store = new Store(":memory:")) {
  cleanups.push(() => store.close());
  store.accounts.user({ id: "alice", name: "Alice", email: "alice@example.net" });
  store.accounts.user({ id: "bob", name: "Bob", email: "bob@example.net" });
  return store;
}
function assistant(
  store: Store,
  id: string,
  owner: { ownerId: string; shared: boolean; ownerOsUser?: string },
) {
  store.managedBots.upsertCredential({
    id: "key",
    label: "API",
    kind: "api_key",
    vendor: "openai",
    envVar: "OPENAI_API_KEY",
    allowedHarnesses: ["codex"],
  });
  store.managedBots.upsertManagedBot({
    id,
    name: id,
    description: "",
    instructions: "",
    harness: "codex",
    model: "gpt-5.4",
    provider: "openai",
    reasoning: "none",
    speed: "normal",
    ownerOsUser: "",
    credentialId: "key",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    ...owner,
  });
}

describe("the isolation settings", () => {
  it("reads each member's account, and turns isolation on for them", () => {
    const harness = load(isolated).nativeHarness!;
    expect(harness.memberOsUsers).toEqual({
      "alice@example.net": "wildbots-alice",
      "bob@example.net": "wildbots-bob",
    });
    expect(harness.userIsolation).toBe(true);
    expect(load().nativeHarness!.userIsolation).toBeUndefined();
    expect(load({ WILDBOTS_MEMBER_OS_USERS: members }).nativeHarness!.userIsolation).toBe(true);
  });

  it.each([
    ["a pair with no account", "alice@example.net"],
    ["a name that is not an email", "alice=wildbots-alice"],
    ["an invalid username", "alice@example.net=Wild Bots"],
    ["two members on one account", "alice@example.net=one,bob@example.net=one"],
    ["a member on the shared account", "alice@example.net=wildbots-shared"],
    ["a member as root", "alice@example.net=root"],
    ["a member listed twice", "alice@example.net=a,alice@example.net=b"],
  ])("refuses %s", (_, value) => {
    expect(() =>
      load({ WILDBOTS_SHARED_OS_USER: "wildbots-shared", WILDBOTS_MEMBER_OS_USERS: value }),
    ).toThrow(/WILDBOTS_MEMBER_OS_USERS/);
  });
});

describe("half set up isolation", () => {
  const gaps = (env: Record<string, string>, store = household2()) =>
    isolationGaps(load(env), store).join("\n");

  it("names a missing or unusable shared account", () => {
    expect(gaps({ WILDBOTS_USER_ISOLATION: "true" })).toContain("Set WILDBOTS_SHARED_OS_USER");
    expect(gaps({ WILDBOTS_SHARED_OS_USER: service })).toContain(
      `WILDBOTS_SHARED_OS_USER is ${service}, which the app itself runs as.`,
    );
    expect(
      gaps({ ...isolated, WILDBOTS_MEMBER_OS_USERS: `alice@example.net=${service}` }),
    ).toContain(`gives alice@example.net ${service}`);
  });

  const host: Record<string, { uid: number; groups: string[] }> = {
    "wildbots-shared": { uid: 1001, groups: ["wildbots-shared", "wildbots-agents"] },
    operator: { uid: 1002, groups: ["operator", "sudo"] },
    builder: { uid: 1003, groups: ["builder", "docker"] },
    backup: { uid: 34, groups: ["backup"] },
    toor: { uid: 0, groups: ["toor"] },
    nobody: { uid: 65534, groups: ["nogroup"] },
  };
  const lookup = (name: string) => host[name];

  it.each([
    ["root", "the root account"],
    ["toor", "the root account"],
    ["backup", "a system account"],
    ["nobody", "a system account"],
    ["operator", "in sudo"],
    ["builder", "in docker"],
  ])("refuses %s for assistants", (account, why) => {
    const shared = isolationGaps(
      load({ WILDBOTS_SHARED_OS_USER: account }),
      household2(),
      service,
      lookup,
    ).join("\n");
    expect(shared).toContain(`WILDBOTS_SHARED_OS_USER is ${account}, which is ${why}`);
    // The config itself already refuses a member as root.
    if (account === "root") return;
    const member = isolationGaps(
      load({ ...isolated, WILDBOTS_MEMBER_OS_USERS: `alice@example.net=${account}` }),
      household2(),
      service,
      lookup,
    ).join("\n");
    expect(member).toContain(`gives alice@example.net ${account}, which is ${why}`);
  });

  it("accepts an ordinary account, and one the host does not have yet", () => {
    expect(isolationGaps(load(isolated), household2(), service, lookup)).toEqual([]);
  });

  it("stops an assistant saved as root, and warns about one saved in a privileged group", async () => {
    const store = household2();
    assistant(store, "kitchen", { ownerId: "", shared: true, ownerOsUser: "root" });
    expect(isolationGaps(load(isolated), store, service, lookup).join()).toContain(
      '"kitchen" is set to run as root, which is the root account',
    );

    const older = household2();
    assistant(older, "garage", { ownerId: "", shared: true, ownerOsUser: "operator" });
    // It ran before the upgrade, so it must not keep the server from starting.
    const config = load(isolated);
    expect(isolationGaps(config, older, service, lookup)).toEqual([]);
    const report = await checkIsolation(config, older, async () => undefined, lookup);
    expect(report.status).toBe("warn");
    expect(report.detail).toContain('"garage" runs as operator, which is in sudo');
  });

  it("names each assistant that would run as the app, and whose account is missing", () => {
    const store = household2();
    assistant(store, "diary", { ownerId: "bob", shared: false });
    assistant(store, "kitchen", { ownerId: "", shared: true, ownerOsUser: service });
    assistant(store, "former", { ownerId: "gone", shared: false });
    const found = gaps(
      { ...isolated, WILDBOTS_MEMBER_OS_USERS: "alice@example.net=wildbots-alice" },
      store,
    );
    expect(found).toContain('"diary" belongs to bob@example.net');
    expect(found).toContain("bob@example.net=ACCOUNT");
    expect(found).toContain(`"kitchen" is set to run as ${service}`);
    expect(found).not.toContain("former");
  });

  it("is satisfied once every assistant has an account, and asks for nothing when off", () => {
    const store = household2();
    assistant(store, "diary", { ownerId: "bob", shared: false });
    expect(gaps(isolated, store)).toBe("");
    expect(gaps({}, store)).toBe("");
  });

  it("stops the server, while an install without isolation still starts", async () => {
    const compose = async (env: Record<string, string>) => {
      const store = household2();
      assistant(store, "diary", { ownerId: "bob", shared: false });
      const composed = await composeServerRuntime({
        config: load(env),
        store,
        files: fileSigner(store.files.fileKeys()),
        drivers: {},
      });
      await composed.runtime.close();
      await composed.close();
    };
    await expect(compose({ WILDBOTS_USER_ISOLATION: "true" })).rejects.toThrow(
      /only half set up, so WildBots will not start.*WILDBOTS_SHARED_OS_USER/,
    );
    // Production today: several members, nothing about isolation set.
    await expect(compose({})).resolves.toBeUndefined();
  });
});

describe("isolation readiness", () => {
  const working: AccountProbe = async () => undefined;

  async function ready(env: Record<string, string>, probe: AccountProbe) {
    const config = loadConfig({
      LOCAL_DEV_AUTH: "true",
      APP_DATABASE: ":memory:",
      WILDBOTS_WORKSPACE_ROOT: folder(),
      HOUSEHOLD_EMAILS: household.HOUSEHOLD_EMAILS,
      ...env,
    });
    const { app } = await createApp(config, fakeRuntime({ close: async () => {} }), {
      background: false,
      isolationProbe: probe,
    });
    cleanups.push(() => app.close());
    const response = await app.inject("/api/health/ready");
    return { code: response.statusCode, check: response.json().checks.isolation };
  }

  it("is degraded, but ready, when several members share one account", async () => {
    const { code, check } = await ready({}, working);
    expect(code).toBe(200);
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("share one system account");
  });

  it("is ok once every account can run programs", async () => {
    const probe = vi.fn(working);
    const { code, check } = await ready(isolated, probe);
    expect([code, check.status]).toEqual([200, "ok"]);
    expect(probe.mock.calls.flat()).toEqual(["wildbots-alice", "wildbots-bob", "wildbots-shared"]);
  });

  it("makes the app unready when an account cannot run programs", async () => {
    const { code, check } = await ready(isolated, async (account) =>
      account === "wildbots-bob" ? `The app cannot run programs as ${account}.` : undefined,
    );
    expect([code, check.status]).toEqual([503, "fail"]);
    expect(check.detail).toContain("cannot run programs as wildbots-bob");
  });

  it("fails while every account on the host can read the database", async () => {
    const directory = folder();
    const database = join(directory, "app.sqlite");
    const store = household2(new Store(database));
    const config = load({ ...isolated, APP_DATABASE: database });
    chmodSync(database, 0o644);
    chmodSync(directory, 0o755);
    expect((await checkIsolation(config, store, working)).detail).toContain(
      "Every account on this host can read the app database.",
    );
    chmodSync(directory, 0o700);
    expect((await checkIsolation(config, store, working)).status).toBe("ok");
  });

  it("never pushes the standing warning, but does push broken accounts", async () => {
    const alerts = async (env: Record<string, string>, probe: AccountProbe) => {
      const store = household2();
      const queued = vi.spyOn(store.notifications, "queueNotification");
      const monitor = new HealthMonitor({
        store,
        worker: {} as BackgroundWorker,
        config: load({ INTEGRATION_ADMINS: "alice@example.net", ...env }),
        isolationProbe: probe,
      });
      const start = Date.now();
      await monitor.evaluate(start);
      await monitor.evaluate(start + 11 * 60_000);
      return queued.mock.calls.filter(([id]) => id.startsWith("health:isolation:"));
    };
    expect(await alerts({}, working)).toHaveLength(0);
    expect(await alerts(isolated, async () => "Broken.")).toHaveLength(1);
  });
});
