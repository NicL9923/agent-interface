import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { fileSigner } from "../../src/server/file-signer.js";
import type {
  HarnessAuthStatus,
  HarnessDriver,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../../src/server/harness/driver.js";
import { composeServerRuntime } from "../../src/server/native-harness.js";
import { createProviderAccounts } from "../../src/server/provider-accounts.js";
import { signOutAlert } from "../../src/server/provider-sign-out.js";
import { Store } from "../../src/server/store.js";
import type { CredentialRecord } from "../../src/shared/harness.js";
import { localLogin, signIn } from "../helpers/server.js";

const origin = "http://127.0.0.1:3000";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

function workspace() {
  const directory = mkdtempSync(join(tmpdir(), "provider-sign-out-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** A CLI whose sign-in check answers whatever the test last set. */
function scriptedCli() {
  let answer: () => Promise<HarnessAuthStatus> = async () => ({ state: "connected" });
  const checked: (string | undefined)[] = [];
  const driver: HarnessDriver = {
    id: "codex",
    displayName: "Codex",
    capabilities: {
      nativeSteering: false,
      resumable: true,
      supportsMcp: true,
      supportsImages: true,
      supportsReasoning: false,
      supportsSpeed: false,
    },
    probe: async () => ({ available: true, version: "1.0.0" }),
    listModels: async () => [],
    openSession: async () => {
      throw new Error("Not used");
    },
    auth: {
      status: async (ctx) => {
        checked.push(ctx.osUser);
        return answer();
      },
    },
    accountAuth: {
      status: async (ctx) => {
        checked.push(ctx.osUser);
        return answer();
      },
      startLogin: async () => {
        throw new Error("Not used");
      },
      logout: async () => {},
    },
  };
  return {
    driver,
    checked,
    says: (status: HarnessAuthStatus | (() => Promise<HarnessAuthStatus>)) => {
      answer = typeof status === "function" ? status : async () => status;
    },
  };
}

type Queued = { user_id: string; payload: string };
const alerts = (store: Store) =>
  (store.db.prepare("SELECT user_id,payload FROM outbox ORDER BY rowid").all() as Queued[]).map(
    (row) => ({
      to: row.user_id,
      ...(JSON.parse(row.payload) as { title: string; body: string; url: string; kind: string }),
    }),
  );

const signedOut = { state: "signed_out", detail: "Codex is not signed in." } as const;

function setup({ isolated = false } = {}) {
  let clock = Date.parse("2027-01-04T12:00:00Z");
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: "https://app.example.invalid",
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "admin@example.invalid,member@example.invalid,second@example.invalid",
    INTEGRATION_ADMINS: "admin@example.invalid,second@example.invalid",
    ...(isolated
      ? { WILDBOTS_WORKSPACE_ROOT: workspace(), WILDBOTS_SHARED_OS_USER: "wildbots-shared" }
      : {}),
  });
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  signIn(store, origin, "admin");
  signIn(store, origin, "member");
  const cli = scriptedCli();
  const service = createProviderAccounts({
    store,
    drivers: { codex: cli.driver },
    workspaceRoot: workspace(),
    now: () => clock,
    onSignedOut: signOutAlert({ store, config, drivers: { codex: cli.driver } }),
    ...(isolated
      ? { accounts: { shared: "wildbots-shared", members: { "member@example.invalid": "wb-m" } } }
      : {}),
  });
  cleanups.push(() => service.close());
  const account = (
    id: string,
    fields: Partial<Omit<CredentialRecord, "ownerId" | "source">> & {
      ownerId?: CredentialRecord["ownerId"] | undefined;
      source?: CredentialRecord["source"] | undefined;
    } = {},
  ) => {
    const merged: Record<string, unknown> = {
      id,
      label: `${id} account`,
      vendor: "openai",
      kind: "subscription",
      source: "cli_login",
      ownerId: "member",
      allowedHarnesses: ["codex"],
      lastState: "connected",
    };
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) delete merged[key];
      else merged[key] = value;
    }
    return store.managedBots.upsertCredential(
      merged as Parameters<typeof store.managedBots.upsertCredential>[0],
    );
  };
  const state = (id: string) => store.managedBots.getCredential(id)?.lastState;
  return {
    store,
    service,
    cli,
    account,
    state,
    /** Past the short pause between checks that follow failed replies. */
    later: (ms = 2 * 60_000) => {
      clock += ms;
    },
  };
}

describe("a reply refused for its sign-in", () => {
  it("saves the sign-out and tells the owner once until it works again", async () => {
    const s = setup();
    s.account("mine");
    s.cli.says(signedOut);

    await s.service.confirmSignIn("mine");
    expect(s.state("mine")).toBe("signed_out");
    expect(alerts(s.store)).toEqual([
      expect.objectContaining({
        to: "member",
        title: "Reconnect Codex",
        body: "mine account is signed out. Open Settings, then Model accounts, to sign in again.",
        url: "/?view=accounts",
        kind: "failed",
      }),
    ]);

    s.later();
    await s.service.confirmSignIn("mine");
    expect(alerts(s.store)).toHaveLength(1);

    s.cli.says({ state: "connected" });
    s.later();
    await s.service.confirmSignIn("mine");
    expect(s.state("mine")).toBe("connected");

    s.cli.says(signedOut);
    s.later();
    await s.service.confirmSignIn("mine");
    expect(alerts(s.store)).toHaveLength(2);
  });

  it.each([
    ["a network error", async () => Promise.reject(new Error("fetch failed: ENOTFOUND"))],
    [
      "a rate limit",
      async (): Promise<HarnessAuthStatus> => ({
        state: "unavailable",
        detail: "The provider answered 429.",
      }),
    ],
    ["a working sign-in", async (): Promise<HarnessAuthStatus> => ({ state: "connected" })],
  ])("never reports signed out on %s", async (_name, answer) => {
    const s = setup();
    s.account("mine");
    s.cli.says(answer);
    await s.service.confirmSignIn("mine");
    expect(s.state("mine")).toBe("connected");
    expect(alerts(s.store)).toEqual([]);
  });

  it("reads a sign-in without a status command only when its catalog says why it failed", async () => {
    const s = setup();
    s.account("mine");
    s.cli.driver.auth = {};
    const catalog = (warning: string) => {
      s.cli.driver.listModels = async () => [
        { id: "openai", name: "OpenAI", authenticated: false, warning, models: [] },
      ];
    };
    catalog("fetch failed: ENOTFOUND");
    await s.service.confirmSignIn("mine");
    expect(s.state("mine")).toBe("connected");

    catalog("Authentication required");
    s.later();
    await s.service.confirmSignIn("mine");
    expect(s.state("mine")).toBe("signed_out");
  });

  it("tells administrators about a household account, and only them", async () => {
    const s = setup();
    s.account("house", { kind: "api_key", source: "stored_key", ownerId: undefined });
    await s.service.confirmSignIn("house");
    expect(s.state("house")).toBe("invalid");
    expect(alerts(s.store)).toEqual([
      expect.objectContaining({
        to: "admin",
        body: "The API key for house account no longer works. Open Settings, then Model accounts, to replace it.",
      }),
    ]);
  });

  it("tells every administrator when the shared assistants' sign-in stops working", async () => {
    const s = setup({ isolated: true });
    signIn(s.store, origin, "second");
    // Whoever connected it, here a member who has since stopped being an administrator.
    s.account("family");
    s.store.managedBots.setLoginAccount("family", "wildbots-shared");
    s.cli.says(signedOut);
    await s.service.confirmSignIn("family");
    expect(
      alerts(s.store)
        .map((alert) => alert.to)
        .sort(),
    ).toEqual(["admin", "second"]);
  });

  it("checks the sign-in once however many replies fail together", async () => {
    const s = setup();
    s.account("mine");
    s.cli.says(signedOut);
    await Promise.all([1, 2, 3].map(() => s.service.confirmSignIn("mine")));
    await s.service.confirmSignIn("mine");
    expect(s.cli.checked).toHaveLength(1);
  });

  it("drops an answer that a reconnect overtook", async () => {
    const s = setup();
    s.account("mine");
    let answer!: (status: HarnessAuthStatus) => void;
    s.cli.says(() => new Promise((resolve) => (answer = resolve)));
    const checking = s.service.confirmSignIn("mine");
    s.later(1_000);
    s.store.managedBots.recordCredentialHealth("mine", { lastState: "connected" }, Date.now());
    answer(signedOut);
    await checking;
    expect(s.state("mine")).toBe("connected");
    expect(alerts(s.store)).toEqual([]);
  });

  it("checks in the Unix account that holds the sign-in", async () => {
    const s = setup({ isolated: true });
    s.account("mine");
    s.store.managedBots.setLoginAccount("mine", "wb-m");
    s.cli.says(signedOut);
    await s.service.confirmSignIn("mine");
    expect(s.cli.checked).toEqual(["wb-m"]);
    expect(alerts(s.store)).toHaveLength(1);
  });

  it("leaves an older sign-in alone when the server cannot tell whose login it is", async () => {
    const s = setup();
    s.account("old", { source: undefined, osUser: "wb-someone-else" });
    s.cli.says(signedOut);
    await s.service.confirmSignIn("old");
    expect(s.cli.checked).toEqual([]);
    expect(alerts(s.store)).toEqual([]);
  });
});

describe("the daily check", () => {
  function routine(store: Store, credentialId: string, enabled: boolean, prompt = "Look outside.") {
    const botId = `bot-${randomUUID()}`;
    store.managedBots.upsertManagedBot({
      id: botId,
      name: "Ranch",
      description: "",
      instructions: "",
      harness: "codex",
      model: "model-1",
      provider: "openai",
      reasoning: "none",
      speed: "normal",
      ownerId: "member",
      ownerOsUser: "",
      shared: false,
      credentialId,
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });
    store.nativeRoutines.create({
      id: randomUUID(),
      botId,
      name: "Morning",
      kind: "cron",
      scheduleExpr: "0 7 * * *",
      timezone: "UTC",
      prompt,
      scriptCommand: prompt ? null : "true",
      modelOverride: null,
      enabled,
      tryOnce: false,
      missedPolicy: "skip",
      quietHours: null,
      deliverToGroupId: null,
    });
  }

  it("checks only accounts that enabled routines use, once a day", async () => {
    const s = setup();
    s.account("used");
    s.account("paused");
    s.account("script-only");
    s.account("idle");
    routine(s.store, "used", true);
    routine(s.store, "paused", false);
    routine(s.store, "script-only", true, "");
    s.cli.says(signedOut);

    await s.service.checkRoutineAccounts();
    expect(s.cli.checked).toHaveLength(1);
    expect(s.state("used")).toBe("signed_out");
    expect(alerts(s.store)).toHaveLength(1);

    s.later(60 * 60_000);
    await s.service.checkRoutineAccounts();
    expect(s.cli.checked).toHaveLength(1);

    s.later(24 * 60 * 60_000);
    await s.service.checkRoutineAccounts();
    expect(s.cli.checked).toHaveLength(2);
    expect(alerts(s.store)).toHaveLength(1);
  });

  it("asks again within the hour when the check could not tell", async () => {
    const s = setup();
    s.account("used");
    routine(s.store, "used", true);
    s.cli.says({ state: "unavailable", detail: "Codex did not answer." });
    await s.service.checkRoutineAccounts();
    expect(s.state("used")).toBe("connected");

    s.cli.says(signedOut);
    s.later(60 * 60_000);
    await s.service.checkRoutineAccounts();
    expect(alerts(s.store)).toHaveLength(1);
  });
});

/** A harness whose every reply the provider refuses with `reason`. */
class RefusingDriver implements HarnessDriver {
  readonly id = "codex";
  readonly displayName = "Codex";
  readonly capabilities = {
    nativeSteering: false,
    resumable: true,
    supportsMcp: true,
    supportsImages: true,
    supportsReasoning: false,
    supportsSpeed: false,
  };
  constructor(
    private reason: string,
    private status: HarnessAuthStatus,
  ) {}
  probe = async () => ({ available: true, version: "1.0.0" });
  listModels = async () => [];
  auth = { status: async () => this.status };
  async openSession(spec: HarnessSessionSpec): Promise<HarnessSession> {
    let listener: ((event: HarnessEvent) => void) | undefined;
    const reason = this.reason;
    return {
      id: spec.sessionKey,
      providerSessionId: undefined,
      events(next) {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
      async startTurn(input: HarnessTurnInput) {
        listener?.({ type: "turn.started", turnId: input.turnId });
        queueMicrotask(() =>
          listener?.({ type: "turn.failed", turnId: input.turnId, message: reason }),
        );
      },
      async answerQuestion() {},
      async interrupt() {},
      async close() {},
    };
  }
}

describe("in the live server", () => {
  async function boot(reason: string, status: HarnessAuthStatus) {
    vi.stubEnv("WILDBOTS_VAULT_KEY", undefined);
    const config = loadConfig({
      LOCAL_DEV_AUTH: "true",
      APP_ORIGIN: origin,
      APP_DATABASE: join(workspace(), "app.sqlite"),
    });
    const store = new Store(config.database);
    store.managedBots.upsertCredential({
      id: "house",
      label: "Family Codex",
      vendor: "openai",
      kind: "subscription",
      source: "cli_login",
      ownerId: "local-one",
      useHostHome: true,
      allowedHarnesses: ["codex"],
    });
    const codex = new RefusingDriver(reason, status);
    const server = await composeServerRuntime({
      config,
      store,
      files: fileSigner(store.files.fileKeys()),
      drivers: { codex },
    });
    const { app } = await createApp(config, server.runtime, {
      store,
      background: false,
      closeServices: () => server.close(),
    });
    cleanups.push(() => app.close());
    const headers = await localLogin(app, origin);
    const post = async (url: string, payload: object) => {
      const response = await app.inject({ method: "POST", url, headers, payload });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<{ id: string }>();
    };
    const bot = await post("/api/bots", {
      name: "Scout",
      instructions: "Help.",
      model: "model-1",
      harness: "codex",
      shared: false,
    });
    await post(`/api/bots/${bot.id}/messages`, {
      requestId: randomUUID(),
      text: "Hello",
      attachments: [],
    });
    return store;
  }

  it("turns a refused reply into one reconnect notification", async () => {
    const store = await boot("Request failed: 401 Unauthorized", signedOut);
    await vi.waitFor(() =>
      expect(alerts(store).filter((alert) => alert.title === "Reconnect Codex")).toHaveLength(1),
    );
    expect(store.managedBots.getCredential("house")?.lastState).toBe("signed_out");
  });
});

it("does not let an older check that finishes late undo a confirmed sign-out", async () => {
  const s = setup();
  s.account("mine");
  const actor = { userId: "member", canManageHousehold: false };
  let release!: (status: { state: "connected" }) => void;
  s.cli.says(() => new Promise((resolve) => (release = resolve)));
  const checking = s.service.checkAccount(actor, "mine");
  s.later(500);
  s.cli.says(signedOut);
  await s.service.confirmSignIn("mine");
  expect(alerts(s.store)).toHaveLength(1);
  s.later(100);
  release({ state: "connected" });
  await expect(checking).resolves.toMatchObject({ state: "signed_out" });
  expect(s.state("mine")).toBe("signed_out");
  s.later();
  await s.service.confirmSignIn("mine");
  expect(alerts(s.store)).toHaveLength(1);
});

it("keeps the later answer when an earlier check happens to finish first", async () => {
  const s = setup();
  s.account("mine");
  const actor = { userId: "member", canManageHousehold: false };
  const answers: ((status: typeof signedOut | { state: "connected" }) => void)[] = [];
  s.cli.says(() => new Promise((resolve) => answers.push(resolve)));
  const earlier = s.service.checkAccount(actor, "mine");
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  s.later(500);
  const confirming = s.service.confirmSignIn("mine");
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[0]!({ state: "connected" });
  await earlier;
  s.later(100);
  answers[1]!(signedOut);
  await confirming;
  expect(s.state("mine")).toBe("signed_out");
  expect(alerts(s.store)).toHaveLength(1);
});
