import { afterEach, describe, expect, it } from "vitest";
import { Conflict, InvalidInput, NotFound } from "../../src/shared/errors.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";
import {
  isUncertainVaultStatus,
  newOriginNeedsPassword,
  secretKey,
  validOrigin,
  validSecretName,
  VAULT_LIMITS,
  type ProfileVault,
  type UpdateVaultLogin,
  type VaultRequest,
} from "../../src/shared/vault.js";
import { createNativeVaultService } from "../../src/server/harness/native-vault.js";
import { Store } from "../../src/server/store.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Unsaid<T> = T extends unknown
  ? Omit<T, "canManageHousehold"> & { canManageHousehold?: boolean }
  : never;

function setup() {
  const store = new Store(":memory:");
  store.managedBots.upsertCredential({
    id: "cred-1",
    label: "Test key",
    kind: "api_key",
    vendor: "openai",
    envVar: "TEST_API_KEY",
    allowedHarnesses: ["codex"],
  });
  const mkBot = (id: string, name: string): ManagedBotRecord => ({
    id,
    name,
    description: "",
    instructions: "",
    harness: "codex",
    model: "model-1",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: "one",
    ownerOsUser: "alice",
    shared: true,
    credentialId: "cred-1",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    createdAt: 1_790_000_000_000,
    updatedAt: 1_790_000_000_000,
  });
  store.managedBots.upsertManagedBot(mkBot("alpha", "Alpha"));
  store.managedBots.upsertManagedBot(mkBot("beta", "Beta"));
  const requireBot = (id: string) => {
    const bot = store.managedBots.getManagedBot(id);
    if (!bot || bot.archivedAt != null) throw new NotFound("Assistant not found.");
    return bot;
  };
  const { handle } = createNativeVaultService({ store, requireBot });
  // These cases act as a household administrator unless they say otherwise.
  const vault = (input: Unsaid<VaultRequest>) => handle({ canManageHousehold: true, ...input });
  cleanups.push(() => store.close());
  return { store, vault, handle, requireBot };
}

describe("native vault adapter", () => {
  it("encrypts logins at rest, never returns secrets in overview, isolates per bot, and removes cleanly", async () => {
    const { store, vault } = setup();
    const empty = (await vault({ operation: "overview", profile: "alpha" })) as ProfileVault;
    expect(empty).toMatchObject({
      botId: "alpha",
      profile: "alpha",
      scope: "profile",
      owner: "WildBots",
      items: [],
      sources: [{ name: "local", enabled: true, unlocked: true, needsUnlock: false }],
    });

    const secretPassword = "super-secret-password-canary";
    const secretOtp = "JBSWY3DPEHPK3PXP";
    const added = (await vault({
      operation: "add_login",
      profile: "alpha",
      actor: "one",
      login: {
        label: "  Grocer  ",
        origin: "https://grocer.example.test/",
        identifierType: "email",
        identifier: "alice@example.test",
        password: secretPassword,
        otpSecret: secretOtp,
      },
    })) as { id: string };
    expect(added.id).toMatch(/^vault_[0-9a-f]{12}$/);

    // Verify ciphertext in SQLite does not contain plaintext password or OTP secret.
    const row = store.db
      .prepare(
        "SELECT scope_kind, scope_id, name, ciphertext, created_by FROM bot_secrets WHERE scope_kind='bot' AND scope_id='alpha'",
      )
      .get() as {
      scope_kind: string;
      scope_id: string;
      name: string;
      ciphertext: Uint8Array;
      created_by: string;
    };
    expect(row.name).toBe(`login:${added.id}`);
    expect(row.created_by).toBe("one");
    const cipherText = Buffer.from(row.ciphertext).toString("utf8");
    expect(cipherText).not.toContain(secretPassword);
    expect(cipherText).not.toContain(secretOtp);

    // Overview returns metadata only — never password or otpSecret.
    const overview = (await vault({ operation: "overview", profile: "alpha" })) as ProfileVault;
    expect(overview.items).toEqual([
      {
        id: added.id,
        kind: "login",
        label: "Grocer",
        origin: "https://grocer.example.test",
        createdAt: expect.any(String),
        identifier: "alice@example.test",
        identifierType: "email",
        hasOtp: true,
        backend: "local",
        scope: "bot",
        canRemove: true,
      },
    ]);
    expect(JSON.stringify(overview)).not.toContain(secretPassword);
    expect(JSON.stringify(overview)).not.toContain(secretOtp);

    // Another bot cannot see or remove alpha's login.
    const betaOverview = (await vault({ operation: "overview", profile: "beta" })) as ProfileVault;
    expect(betaOverview.items).toEqual([]);
    expect(await vault({ operation: "remove_login", profile: "beta", itemId: added.id })).toEqual({
      removed: false,
    });

    // Removing from alpha succeeds and leaves overview empty.
    expect(await vault({ operation: "remove_login", profile: "alpha", itemId: added.id })).toEqual({
      removed: true,
    });
    expect(await vault({ operation: "remove_login", profile: "alpha", itemId: added.id })).toEqual({
      removed: false,
    });
    expect(
      ((await vault({ operation: "overview", profile: "alpha" })) as ProfileVault).items,
    ).toEqual([]);
  });

  it("rejects malformed logins, invalid origins, bad item IDs, external sources, and unknown bots", async () => {
    const { vault } = setup();
    const base = {
      label: "Site",
      origin: "https://site.example.test",
      identifierType: "username" as const,
      identifier: "alice",
      password: "pw",
    };

    for (const bad of [
      { ...base, label: "   " },
      { ...base, identifier: "" },
      { ...base, password: "" },
      { ...base, identifierType: "ssn" as "username" },
      { ...base, origin: "not-a-url" },
      { ...base, origin: "ftp://site.example.test" },
      { ...base, origin: "https://user:pass@site.example.test" },
      { ...base, origin: "https://site.example.test/login" },
      { ...base, origin: "https://site.example.test?a=1" },
      { ...base, origin: "https://site.example.test#frag" },
    ]) {
      await expect(vault({ operation: "add_login", profile: "alpha", login: bad })).rejects.toThrow(
        InvalidInput,
      );
    }

    for (const badId of ["", "../escape", "bad id", "a".repeat(201)]) {
      await expect(
        vault({ operation: "remove_login", profile: "alpha", itemId: badId }),
      ).rejects.toThrow(InvalidInput);
    }

    expect(
      await vault({
        operation: "answer",
        profile: "alpha",
        requestId: "req-1",
        actor: "one",
        answer: {
          epoch: "e1",
          sessionId: "s1",
          method: "vault.code",
          value: "123456",
        },
      }),
    ).toEqual({ status: "expired" });

    await expect(vault({ operation: "overview", profile: "missing" })).rejects.toThrow(NotFound);
  });

  it("manages named bot secrets encrypted at rest, hides values from overview, and blocks reserved prefixes", async () => {
    const { store, vault } = setup();
    const secretVal = "ghp_synthetic_secret_canary_value_1234";
    expect(
      await vault({
        operation: "add_secret",
        profile: "alpha",
        actor: "one",
        secret: { name: "GITHUB_TOKEN", value: secretVal },
      }),
    ).toEqual({ name: "GITHUB_TOKEN" });

    // Reject reserved prefixes and malformed secret names.
    for (const badName of [
      "",
      "login:foo",
      "mcp:bar",
      "integration_key:baz",
      "../bad",
      "bad name",
    ]) {
      await expect(
        vault({
          operation: "add_secret",
          profile: "alpha",
          secret: { name: badName, value: "val" },
        }),
      ).rejects.toThrow(InvalidInput);
    }

    // Overview lists metadata only and excludes login: entries from secrets[].
    await vault({
      operation: "add_login",
      profile: "alpha",
      login: {
        label: "Portal",
        origin: "https://portal.example.test",
        identifierType: "email",
        identifier: "a@b.test",
        password: "portal-password-canary",
      },
    });
    const overview = (await vault({ operation: "overview", profile: "alpha" })) as ProfileVault;
    const storedSecretRow = store.db
      .prepare("SELECT id FROM bot_secrets WHERE scope_kind='bot' AND scope_id='alpha' AND name=?")
      .get("GITHUB_TOKEN") as { id: string };
    expect(overview.secrets).toEqual([
      {
        id: storedSecretRow.id,
        name: "GITHUB_TOKEN",
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        scope: "bot",
        canRemove: true,
      },
    ]);
    expect(JSON.stringify(overview)).not.toContain(secretVal);
    expect(await store.secrets.getSecret({ botId: "alpha", shared: true }, "GITHUB_TOKEN")).toBe(
      secretVal,
    );

    // Bot isolation: beta cannot see or remove alpha's secret.
    expect(
      ((await vault({ operation: "overview", profile: "beta" })) as ProfileVault).secrets,
    ).toEqual([]);
    expect(
      await vault({ operation: "remove_secret", profile: "beta", name: "GITHUB_TOKEN" }),
    ).toEqual({ removed: false });

    // Removing from alpha succeeds.
    expect(
      await vault({ operation: "remove_secret", profile: "alpha", name: "GITHUB_TOKEN" }),
    ).toEqual({ removed: true });
    expect(
      ((await vault({ operation: "overview", profile: "alpha" })) as ProfileVault).secrets,
    ).toEqual([]);
  });

  it("coordinates live secret, explicit login, and code requests with actor, origin, cancel, and expiry enforcement", async () => {
    const { store } = setup();
    const changes: string[] = [];
    const requireBot = (id: string) => {
      const bot = store.managedBots.getManagedBot(id);
      if (!bot) throw new NotFound("Assistant not found.");
      return bot;
    };
    const service = createNativeVaultService({
      store,
      requireBot,
      onChanged: (botId) => changes.push(botId),
    });

    // 1. Live secret_request lifecycle.
    const secretAbort = new AbortController();
    const secretPromise = service.requestSecret(
      {
        botId: "alpha",
        name: "WEATHER_KEY",
        prompt: "Enter your weather API key.",
        epoch: "epoch-1",
        sessionId: "sess-1",
      },
      secretAbort.signal,
    );
    expect(service.hasPending("alpha")).toBe(true);
    const pendingSecret = service.listPending("alpha")[0]!;
    expect(pendingSecret.secure).toMatchObject({
      method: "secret",
      envVar: "WEATHER_KEY",
      epoch: "epoch-1",
      sessionId: "sess-1",
    });

    // Wrong sessionId returns expired without settling the pending request.
    expect(
      await service.handle({
        operation: "answer",
        profile: "alpha",
        requestId: pendingSecret.id,
        actor: "one",
        answer: { epoch: "epoch-1", sessionId: "wrong-sess", method: "secret", value: "nope" },
      }),
    ).toEqual({ status: "expired" });
    expect(service.hasPending("alpha")).toBe(true);

    // Valid answer settles with submitted value and clears pending state.
    expect(
      await service.handle({
        operation: "answer",
        profile: "alpha",
        requestId: pendingSecret.id,
        actor: "one",
        answer: { epoch: "epoch-1", sessionId: "sess-1", method: "secret", value: "weather-123" },
      }),
    ).toEqual({ status: "ok" });
    await expect(secretPromise).resolves.toEqual({
      status: "submitted",
      save: { value: "weather-123", createdBy: "one" },
    });
    expect(service.hasPending("alpha")).toBe(false);

    // Replaying the same requestId returns expired.
    expect(
      await service.handle({
        operation: "answer",
        profile: "alpha",
        requestId: pendingSecret.id,
        actor: "one",
        answer: { epoch: "epoch-1", sessionId: "sess-1", method: "secret", value: "replay" },
      }),
    ).toEqual({ status: "expired" });

    // 2. Explicit login request enforces requester ownership and exact origin echo.
    const loginAbort = new AbortController();
    const loginPromise = service.requestLogin(
      {
        botId: "alpha",
        origin: "https://kvm.example.test",
        label: "Comet KVM",
        purpose: "Inspect server console.",
        requestedBy: "one",
        epoch: "epoch-1",
        sessionId: "sess-1",
      },
      loginAbort.signal,
    );
    const pendingLogin = service.listPending("alpha")[0]!;

    // Another household member cannot answer or cancel.
    await expect(
      service.handle({
        operation: "answer",
        profile: "alpha",
        requestId: pendingLogin.id,
        actor: "two",
        answer: {
          epoch: "epoch-1",
          sessionId: "sess-1",
          method: "vault.save_login",
          cancel: true,
        },
      }),
    ).rejects.toThrow(Conflict);
    // Another member's message does NOT cancel the explicit login request.
    service.cancelPending("alpha", { actor: "two" });
    expect(service.hasPending("alpha")).toBe(true);

    // Mismatched origin echo is rejected with Conflict and leaves the request pending.
    await expect(
      service.handle({
        operation: "answer",
        profile: "alpha",
        requestId: pendingLogin.id,
        actor: "one",
        answer: {
          epoch: "epoch-1",
          sessionId: "sess-1",
          method: "vault.save_login",
          identifier: "admin@kvm.test",
          password: "kvm-password-secret",
          origin: "https://evil.example.test",
        },
      }),
    ).rejects.toThrow(Conflict);
    expect(service.hasPending("alpha")).toBe(true);

    // Exact origin echo by requester saves the login encrypted in store.secrets.
    expect(
      await service.handle({
        operation: "answer",
        profile: "alpha",
        requestId: pendingLogin.id,
        actor: "one",
        answer: {
          epoch: "epoch-1",
          sessionId: "sess-1",
          method: "vault.save_login",
          identifier: "admin@kvm.test",
          password: "kvm-password-secret",
          origin: "https://kvm.example.test",
        },
      }),
    ).toEqual({ status: "ok" });
    const loginOutcome = await loginPromise;
    expect(loginOutcome).toMatchObject({
      status: "saved",
      origin: "https://kvm.example.test",
      identifier: "admin@kvm.test",
      label: "Comet KVM",
    });
    expect(JSON.stringify(loginOutcome)).not.toContain("kvm-password-secret");

    // 3. Code request cancels cleanly on abort signal.
    const codeAbort = new AbortController();
    const codePromise = service.requestCode(
      {
        botId: "alpha",
        origin: "https://kvm.example.test",
        epoch: "epoch-1",
        sessionId: "sess-1",
      },
      codeAbort.signal,
    );
    expect(service.hasPending("alpha")).toBe(true);
    codeAbort.abort();
    await expect(codePromise).resolves.toEqual({ status: "cancelled" });
    expect(service.hasPending("alpha")).toBe(false);
    expect(changes.length).toBeGreaterThanOrEqual(4);
  });

  it("supports household and owner scopes for logins and secrets while refusing owner scope on shared bots", async () => {
    const { store, vault } = setup();
    store.managedBots.upsertManagedBot({
      ...store.managedBots.getManagedBot("alpha")!,
      id: "personal-one",
      name: "Personal One",
      shared: false,
      ownerId: "one",
    });
    store.managedBots.upsertManagedBot({
      ...store.managedBots.getManagedBot("alpha")!,
      id: "personal-two",
      name: "Personal Two",
      shared: false,
      ownerId: "two",
    });

    // Shared bot refuses owner scope.
    await expect(
      vault({
        operation: "add_login",
        profile: "alpha",
        login: {
          label: "Private",
          origin: "https://priv.example.test",
          identifierType: "username",
          identifier: "u",
          password: "p",
          scope: "owner",
        },
      }),
    ).rejects.toThrow(InvalidInput);

    // Household login is visible across both shared and personal bots.
    const { id: hhId } = (await vault({
      operation: "add_login",
      profile: "alpha",
      login: {
        label: "Household Portal",
        origin: "https://hh.example.test",
        identifierType: "email",
        identifier: "family@example.test",
        password: "hh-password",
        scope: "household",
      },
    })) as { id: string };

    // Owner login is visible only to owner "one"'s personal bots.
    const { id: ownerId } = (await vault({
      operation: "add_login",
      profile: "personal-one",
      login: {
        label: "Personal Portal",
        origin: "https://me.example.test",
        identifierType: "email",
        identifier: "me@example.test",
        password: "me-password",
        scope: "owner",
      },
    })) as { id: string };

    const p1 = (await vault({ operation: "overview", profile: "personal-one" })) as ProfileVault;
    expect(p1.items.map((i) => [i.id, i.scope])).toEqual([
      [ownerId, "owner"],
      [hhId, "household"],
    ]);
    const p2 = (await vault({ operation: "overview", profile: "personal-two" })) as ProfileVault;
    expect(p2.items.map((i) => [i.id, i.scope])).toEqual([[hhId, "household"]]);

    expect(
      await vault({ operation: "remove_login", profile: "beta", itemId: hhId, scope: "household" }),
    ).toEqual({ removed: true });
    expect(
      ((await vault({ operation: "overview", profile: "alpha" })) as ProfileVault).items,
    ).toEqual([]);
  });

  it("enforces canManageHousehold on household vault writes, deletes, unscoped deletes, and overview metadata", async () => {
    const { vault } = setup();

    // Admin adds a household login and household secret.
    const { id: hhLoginId } = (await vault({
      operation: "add_login",
      profile: "alpha",
      canManageHousehold: true,
      login: {
        label: "Household Router",
        origin: "https://router.example.test",
        identifierType: "username",
        identifier: "admin",
        password: "router-secret-password",
        scope: "household",
      },
    })) as { id: string };
    await vault({
      operation: "add_secret",
      profile: "alpha",
      canManageHousehold: true,
      secret: { name: "HH_API_KEY", value: "hh-key-secret", scope: "household" },
    });

    // Non-admin overview sees household items with canManageHousehold: false and canRemove: false.
    const memberOverview = (await vault({
      operation: "overview",
      profile: "alpha",
      canManageHousehold: false,
    })) as ProfileVault;
    expect(memberOverview.canManageHousehold).toBe(false);
    expect(memberOverview.items.find((i) => i.id === hhLoginId)?.canRemove).toBe(false);
    expect(memberOverview.secrets?.find((s) => s.name === "HH_API_KEY")?.canRemove).toBe(false);

    // Non-admin cannot add or explicitly delete household logins or secrets.
    await expect(
      vault({
        operation: "add_login",
        profile: "alpha",
        canManageHousehold: false,
        login: {
          label: "Blocked",
          origin: "https://blocked.example.test",
          identifierType: "username",
          identifier: "u",
          password: "p",
          scope: "household",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      vault({
        operation: "add_secret",
        profile: "alpha",
        canManageHousehold: false,
        secret: { name: "BLOCKED_KEY", value: "v", scope: "household" },
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      vault({
        operation: "remove_login",
        profile: "alpha",
        itemId: hhLoginId,
        scope: "household",
        canManageHousehold: false,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      vault({
        operation: "remove_secret",
        profile: "alpha",
        name: "HH_API_KEY",
        scope: "household",
        canManageHousehold: false,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // Nor change one, whether or not the request names the household.
    for (const scope of ["household", undefined] as const)
      await expect(
        vault({
          operation: "update_login",
          profile: "alpha",
          itemId: hhLoginId,
          canManageHousehold: false,
          login: { password: "changed", ...(scope && { scope }) },
        }),
        String(scope),
      ).rejects.toMatchObject({ statusCode: 403 });

    // Unscoped remove by a non-admin NEVER touches household items.
    expect(
      await vault({
        operation: "remove_login",
        profile: "alpha",
        itemId: hhLoginId,
        canManageHousehold: false,
      }),
    ).toEqual({ removed: false });
    expect(
      await vault({
        operation: "remove_secret",
        profile: "alpha",
        name: "HH_API_KEY",
        canManageHousehold: false,
      }),
    ).toEqual({ removed: false });

    // Both household items are still intact.
    const stillThere = (await vault({
      operation: "overview",
      profile: "alpha",
      canManageHousehold: true,
    })) as ProfileVault;
    expect(stillThere.items.some((i) => i.id === hhLoginId)).toBe(true);
    expect(stillThere.secrets?.some((s) => s.name === "HH_API_KEY")).toBe(true);
  });

  it("treats a caller that does not say who is asking as not a household administrator", async () => {
    const { handle } = setup();
    await expect(
      handle({
        operation: "add_secret",
        profile: "alpha",
        secret: { name: "HH_API_KEY", value: "synthetic", scope: "household" },
      } as VaultRequest),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("uses canonical secret IDs and strict bot-scope default so double-delete never cascades to owner or household secrets", async () => {
    const { store, vault } = setup();
    store.managedBots.upsertManagedBot({
      ...store.managedBots.getManagedBot("alpha")!,
      id: "personal-one",
      name: "Personal One",
      shared: false,
      ownerId: "one",
    });

    // Save the same secret name across all three scopes plus another bot.
    const botMeta = store.secrets.setSecret(
      { kind: "bot", id: "personal-one" },
      "API_TOKEN",
      "bot-value-1",
      "one",
    );
    const ownerMeta = store.secrets.setSecret(
      { kind: "owner", id: "one" },
      "API_TOKEN",
      "owner-value-1",
      "one",
    );
    const hhMeta = store.secrets.setSecret(
      { kind: "household", id: "" },
      "API_TOKEN",
      "hh-value-1",
      "one",
    );
    const otherBotMeta = store.secrets.setSecret(
      { kind: "bot", id: "beta" },
      "API_TOKEN",
      "beta-value-1",
      "one",
    );
    const { id: loginId } = (await vault({
      operation: "add_login",
      profile: "personal-one",
      login: {
        label: "Portal",
        origin: "https://portal.example.test",
        identifierType: "email",
        identifier: "one@example.test",
        password: "secret-password",
      },
    })) as { id: string };
    const loginRow = store.db
      .prepare("SELECT id FROM bot_secrets WHERE name=?")
      .get(`login:${loginId}`) as { id: string };

    // Overview returns the canonical SQLite row ID for the visible secret.
    const initial = (await vault({
      operation: "overview",
      profile: "personal-one",
    })) as ProfileVault;
    expect(initial.secrets?.find((s) => s.name === "API_TOKEN")).toMatchObject({
      id: botMeta.id,
      scope: "bot",
    });

    // Double-deleting by canonical ID removes ONLY the bot secret; second call returns false and leaves owner & household intact.
    expect(
      await vault({
        operation: "remove_secret",
        profile: "personal-one",
        name: "API_TOKEN",
        id: botMeta.id,
        scope: "bot",
      }),
    ).toEqual({ removed: true });
    expect(
      await vault({
        operation: "remove_secret",
        profile: "personal-one",
        name: "API_TOKEN",
        id: botMeta.id,
        scope: "bot",
      }),
    ).toEqual({ removed: false });
    expect(store.secrets.listScopeSecrets({ kind: "owner", id: "one" })).toHaveLength(1);
    expect(store.secrets.listScopeSecrets({ kind: "household", id: "" })).toHaveLength(1);

    // Re-add bot secret and double-delete with legacy unscoped request (no id, no scope): never cascades to owner or household.
    store.secrets.setSecret({ kind: "bot", id: "personal-one" }, "API_TOKEN", "bot-value-2", "one");
    expect(
      await vault({ operation: "remove_secret", profile: "personal-one", name: "API_TOKEN" }),
    ).toEqual({ removed: true });
    expect(
      await vault({ operation: "remove_secret", profile: "personal-one", name: "API_TOKEN" }),
    ).toEqual({ removed: false });
    expect(store.secrets.listScopeSecrets({ kind: "owner", id: "one" })).toHaveLength(1);
    expect(store.secrets.listScopeSecrets({ kind: "household", id: "" })).toHaveLength(1);

    // Scope mismatch between id and scope refuses deletion.
    expect(
      await vault({
        operation: "remove_secret",
        profile: "personal-one",
        name: "API_TOKEN",
        id: ownerMeta.id,
        scope: "bot",
      }),
    ).toEqual({ removed: false });
    expect(store.secrets.listScopeSecrets({ kind: "owner", id: "one" })).toHaveLength(1);

    // Deleting another bot's secret by ID returns removed:false and never touches beta's secret.
    expect(
      await vault({
        operation: "remove_secret",
        profile: "personal-one",
        name: "API_TOKEN",
        id: otherBotMeta.id,
      }),
    ).toEqual({ removed: false });
    expect(store.secrets.listScopeSecrets({ kind: "bot", id: "beta" })).toHaveLength(1);

    // Passing a login row's ID to remove_secret never deletes the login.
    expect(
      await vault({
        operation: "remove_secret",
        profile: "personal-one",
        name: "API_TOKEN",
        id: loginRow.id,
      }),
    ).toEqual({ removed: false });
    expect(
      ((await vault({ operation: "overview", profile: "personal-one" })) as ProfileVault).items,
    ).toHaveLength(1);

    // Non-admin attempting to delete a household secret by its canonical ID (even without scope param) gets 403.
    await expect(
      vault({
        operation: "remove_secret",
        profile: "personal-one",
        name: "API_TOKEN",
        id: hhMeta.id,
        canManageHousehold: false,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(store.secrets.listScopeSecrets({ kind: "household", id: "" })).toHaveLength(1);

    // Admin deleting the household secret by canonical ID removes ONLY the household secret, leaving owner intact.
    expect(
      await vault({
        operation: "remove_secret",
        profile: "personal-one",
        name: "API_TOKEN",
        id: hhMeta.id,
        scope: "household",
        canManageHousehold: true,
      }),
    ).toEqual({ removed: true });
    expect(store.secrets.listScopeSecrets({ kind: "household", id: "" })).toEqual([]);
    expect(store.secrets.listScopeSecrets({ kind: "owner", id: "one" })).toHaveLength(1);
  });

  it("populates deterministic headnet:${scope}:${name} IDs for Headnet Vault secrets in overview", async () => {
    const store = new Store(":memory:", {
      headnetVault: {
        getSecret: async () => undefined,
        listSecrets: async (scope) => (scope.kind === "household" ? ["HEADNET_TOKEN"] : []),
      },
    });
    cleanups.push(() => store.close());
    store.managedBots.upsertCredential({
      id: "cred-1",
      label: "Test key",
      kind: "api_key",
      vendor: "openai",
      envVar: "TEST_API_KEY",
      allowedHarnesses: ["codex"],
    });
    store.managedBots.upsertManagedBot({
      id: "alpha",
      name: "Alpha",
      description: "",
      instructions: "",
      harness: "codex",
      model: "m",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "",
      ownerOsUser: "",
      shared: true,
      credentialId: "cred-1",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
      createdAt: 1,
      updatedAt: 1,
    });
    const vault = createNativeVaultService({
      store,
      requireBot: (id) => {
        const bot = store.managedBots.getManagedBot(id);
        if (!bot) throw new NotFound("Assistant not found.");
        return bot;
      },
    }).handle;
    const overview = (await vault({
      operation: "overview",
      profile: "alpha",
      canManageHousehold: true,
    })) as ProfileVault;
    expect(overview.secrets).toEqual([
      expect.objectContaining({
        id: "headnet:household:HEADNET_TOKEN",
        name: "HEADNET_TOKEN",
        scope: "household",
        backend: "headnet",
        canRemove: false,
      }),
    ]);
  });

  it("names the real host on a code request and lets only the member who asked answer it", async () => {
    const { store, requireBot } = setup();
    const service = createNativeVaultService({ store, requireBot });
    const abort = new AbortController();
    const asked = service.requestCode(
      {
        botId: "alpha",
        origin: "https://login.bank.example.test:8443",
        description: "Grocery pickup",
        hint: "Sent by text",
        requestedBy: "one",
        epoch: "epoch-1",
        sessionId: "sess-1",
      },
      abort.signal,
    );
    const card = service.listPending("alpha")[0]!;
    expect(card.title).toBe("Verification code for login.bank.example.test:8443");
    expect(card.secure).toMatchObject({
      method: "vault.code",
      origin: "https://login.bank.example.test:8443",
      site: "login.bank.example.test:8443",
      description: "Grocery pickup",
      requestedBy: { id: "one" },
    });
    const answer = (actor: string) =>
      service.handle({
        operation: "answer",
        profile: "alpha",
        requestId: card.id,
        actor,
        answer: { epoch: "epoch-1", sessionId: "sess-1", method: "vault.code", value: "123456" },
      });

    await expect(answer("two")).rejects.toThrow(Conflict);
    service.cancelPending("alpha", { actor: "two" });
    expect(service.hasPending("alpha")).toBe(true);

    expect(await answer("one")).toEqual({ status: "ok" });
    expect(await asked).toEqual({ status: "submitted", code: "123456" });
  });

  it("heads a login request with the real host and keeps the assistant's words attributed", async () => {
    const { store, requireBot } = setup();
    const service = createNativeVaultService({ store, requireBot });
    const abort = new AbortController();
    const asked = service.requestLogin(
      {
        botId: "alpha",
        origin: "https://sign-in.example.test:8443",
        label: "bank.example.test",
        purpose: "Your bank session expired. Enter your password again.",
        epoch: "epoch-1",
        sessionId: "sess-1",
      },
      abort.signal,
    );
    const card = service.listPending("alpha")[0]!;
    expect(card.title).toBe("Save login for sign-in.example.test:8443");
    expect(card.detail).toBe(
      "Enter your sign-in for sign-in.example.test:8443. WildBots fills the password only on that website.",
    );
    expect(card.secure).toMatchObject({
      explicit: {
        label: "bank.example.test",
        purpose: "Your bank session expired. Enter your password again.",
      },
    });
    abort.abort();
    await asked;
  });

  it("lets only the member who asked answer or cancel a secret request", async () => {
    const { store, requireBot } = setup();
    const service = createNativeVaultService({ store, requireBot });
    const abort = new AbortController();
    const ask = (requestedBy?: string) =>
      service.requestSecret(
        {
          botId: "alpha",
          name: "WEATHER_KEY",
          prompt: "Weather API key",
          requestedBy,
          epoch: "epoch-1",
          sessionId: "sess-1",
        },
        abort.signal,
      );
    const respond = (requestId: string, actor: string, cancel?: true) =>
      service.handle({
        operation: "answer",
        profile: "alpha",
        requestId,
        actor,
        answer: {
          epoch: "epoch-1",
          sessionId: "sess-1",
          method: "secret",
          ...(cancel ? { cancel } : { value: "weather-123" }),
        },
      });

    const owned = ask("one");
    const card = service.listPending("alpha")[0]!;
    expect(card.secure).toMatchObject({ requestedBy: { id: "one" } });
    await expect(respond(card.id, "two")).rejects.toThrow(Conflict);
    await expect(respond(card.id, "two", true)).rejects.toThrow(Conflict);
    service.cancelPending("alpha", { actor: "two" });
    expect(service.hasPending("alpha")).toBe(true);
    expect(await respond(card.id, "one")).toEqual({ status: "ok" });
    expect(await owned).toMatchObject({ status: "submitted", save: { createdBy: "one" } });

    // A request with no member behind it, such as one from another assistant's hand-off, is anyone's.
    const open = ask();
    const anyones = service.listPending("alpha")[0]!;
    expect(anyones.secure).not.toHaveProperty("requestedBy");
    expect(await respond(anyones.id, "two")).toEqual({ status: "ok" });
    expect(await open).toMatchObject({ status: "submitted", save: { createdBy: "two" } });
  });

  it("updates saved vault logins via update_login", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.managedBots.upsertCredential({
      id: "cred-1",
      label: "Key",
      kind: "api_key",
      vendor: "openai",
      envVar: "TEST_KEY",
      allowedHarnesses: ["codex"],
    });
    const bot: ManagedBotRecord = {
      id: "b1",
      name: "Bot One",
      description: "",
      instructions: "",
      harness: "codex",
      model: "m1",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "u1",
      ownerOsUser: "alice",
      shared: false,
      credentialId: "cred-1",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
      createdAt: 1_790_000_000_000,
      updatedAt: 1_790_000_000_000,
    };
    store.managedBots.upsertManagedBot(bot);
    const handler = createNativeVaultService({
      store,
      requireBot: (id) => {
        const found = store.managedBots.getManagedBot(id);
        if (!found) throw new Error("not found");
        return found;
      },
    }).handle;

    const added = (await handler({
      operation: "add_login",
      canManageHousehold: true,
      profile: "b1",
      actor: "u1",
      login: {
        label: "Portal",
        origin: "https://portal.example",
        identifierType: "email",
        identifier: "old@example.com",
        password: "secret-1",
      },
    })) as { id: string };

    const updated = (await handler({
      operation: "update_login",
      canManageHousehold: true,
      profile: "b1",
      actor: "u1",
      itemId: added.id,
      login: {
        label: "Portal Updated",
        identifier: "new@example.com",
        password: "secret-2",
      },
    })) as { id: string };
    expect(updated.id).toBe(added.id);
    const overview = (await handler({
      operation: "overview",
      profile: "b1",
      canManageHousehold: true,
    })) as {
      items: Array<{ id: string; label: string; identifier: string }>;
    };
    expect(overview.items[0]).toMatchObject({
      id: added.id,
      label: "Portal Updated",
      identifier: "new@example.com",
    });
    const [saved] = store.secrets.listScopeSecrets({ kind: "bot", id: "b1" });
    expect(JSON.parse(saved!.value)).toMatchObject({ password: "secret-2" });
  });

  it("never carries a saved password or authenticator secret to another website", async () => {
    const { store, vault } = setup();
    const { id } = (await vault({
      operation: "add_login",
      profile: "alpha",
      actor: "one",
      login: {
        label: "Portal",
        origin: "https://portal.example.test",
        identifierType: "username",
        identifier: "alice",
        password: "first-password",
        otpSecret: "JBSWY3DPEHPK3PXP",
      },
    })) as { id: string };
    const update = (login: UpdateVaultLogin) =>
      vault({ operation: "update_login", profile: "alpha", actor: "two", itemId: id, login });
    const saved = () =>
      JSON.parse(store.secrets.listScopeSecrets({ kind: "bot", id: "alpha" })[0]!.value);

    for (const origin of [
      "https://other.example.test",
      "http://portal.example.test",
      "https://portal.example.test:8443",
    ])
      await expect(update({ origin }), origin).rejects.toMatchObject({
        statusCode: 400,
        message: newOriginNeedsPassword,
      });
    expect(saved()).toMatchObject({
      origin: "https://portal.example.test",
      allowedOrigins: ["https://portal.example.test"],
      password: "first-password",
      otpSecret: "JBSWY3DPEHPK3PXP",
    });

    // The same website, however it is written, keeps both.
    await update({ origin: "https://PORTAL.example.test:443/", label: "Renamed" });
    expect(saved()).toMatchObject({
      label: "Renamed",
      password: "first-password",
      otpSecret: "JBSWY3DPEHPK3PXP",
    });

    await update({ origin: "https://other.example.test", password: "second-password" });
    expect(saved()).toMatchObject({
      origin: "https://other.example.test",
      allowedOrigins: ["https://other.example.test"],
      password: "second-password",
    });
    expect(saved()).not.toHaveProperty("otpSecret");
  });

  it("validates vault origins, secret names, keys, limits, and uncertain HTTP statuses", () => {
    expect(validOrigin("https://example.com")).toBe(true);
    expect(validOrigin("http://localhost:8080/")).toBe(true);
    expect(validOrigin("https://example.com/login")).toBe(false);
    expect(validOrigin("https://user:pass@example.com")).toBe(false);
    expect(validOrigin("javascript:alert(1)")).toBe(false);

    expect(validSecretName("API_TOKEN.v1-prod")).toBe(true);
    expect(validSecretName("a".repeat(VAULT_LIMITS.secretName))).toBe(true);
    expect(validSecretName("a".repeat(VAULT_LIMITS.secretName + 1))).toBe(false);
    expect(validSecretName("bad name")).toBe(false);
    expect(validSecretName("-leading-dash")).toBe(false);

    expect(secretKey({ name: "K" })).toBe("local:bot:K");
    expect(secretKey({ backend: "headnet", scope: "household", name: "K" })).toBe(
      "headnet:household:K",
    );

    for (const status of [0, 409, 500, 502, 503]) {
      expect(isUncertainVaultStatus(status), String(status)).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 422, 429]) {
      expect(isUncertainVaultStatus(status), String(status)).toBe(false);
    }
  });
});
