import { afterEach, expect, it, vi } from "vitest";
import { createLaunchPolicy, runTurn } from "../../src/server/harness/launch-policy.js";
import { createMockHarnessEnv, MockSession } from "../helpers/mock-harness.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const first = {
  harness: "claude-code",
  provider: "anthropic",
  model: "first",
  credentialId: "claude-fallback-cred",
} as const;
const second = {
  harness: "codex",
  provider: "codex",
  model: "second",
  credentialId: "codex-cred",
} as const;
const input = {
  name: "Scout",
  harness: "codex",
  model: "primary",
  instructions: "",
  ownerId: "nic",
  shared: false,
  credentialId: "codex-cred",
};
function setup(defaultId = "deleted") {
  const env = createMockHarnessEnv(cleanups, { seedFallbackCredential: true, fallback: first });
  const policy = createLaunchPolicy({
    store: env.store,
    drivers: { codex: env.codex, "claude-code": env.claude },
    authRoot: env.dir,
    extraEnvForBot: () => ({}),
    hostEnv: { ANTHROPIC_API_KEY: "wrong-billing-account" },
    fallback: { ...first, credentialId: defaultId },
  });
  return { ...env, policy };
}
it("never substitutes a host key for an unavailable pinned account", async () => {
  const { runtime, store, policy } = setup();
  const { id } = await runtime.saveBot(input);
  expect(policy.resolveFallback(store.managedBots.getManagedBot(id)!)).toBeUndefined();
});
it("keeps explicit ordering across old-client edits, protects referenced accounts, and distinguishes off from reset", async () => {
  const { runtime, store } = setup();
  const { id } = await runtime.saveBot({ ...input, fallbacks: [first, second] });
  expect((await runtime.saveBot(input, id)).fallbacks).toEqual([first, second]);
  expect(store.managedBots.botsUsingCredential(first.credentialId).map((bot) => bot.id)).toEqual([
    id,
  ]);
  expect(() => store.managedBots.deleteCredential(first.credentialId)).toThrow(/before deleting/);
  expect((await runtime.saveBot({ ...input, fallbacks: [] }, id)).fallbacks).toEqual([]);
  expect((await runtime.saveBot({ ...input, fallbacks: null }, id)).fallbackDefault).toEqual({
    harness: first.harness,
    provider: first.provider,
    model: first.model,
  });
  expect(store.managedBots.botsUsingCredential(first.credentialId)).toEqual([]);
});
it("moves past a failed backup both before and during quota cooldown, stopping after partial output", async () => {
  const { runtime, codex, claude } = setup();
  const { id } = await runtime.saveBot({ ...input, fallbacks: [first, second] });
  for (const requestId of ["one", "two", "three"]) {
    const { runId: sentId } = await runtime.submit({
      botId: id,
      requestId,
      text: "Question",
      senderId: "nic",
      attachments: [],
    });
    const runId = sentId!;
    const current = async (driver: typeof codex) => {
      const get = () => driver.opened.find((s) => s.turns.some((t) => t.turnId === runId));
      await vi.waitFor(() => expect(get()).toBeDefined());
      return get()!;
    };
    if (requestId === "one")
      (await current(codex)).emit({
        type: "turn.failed",
        turnId: runId,
        message: "429 rate limit",
      });
    const backup = await current(claude);
    expect(backup.spec.model).toBe("first");
    if (requestId === "three") backup.emit({ type: "text.delta", turnId: runId, delta: "partial" });
    backup.emit({ type: "turn.failed", turnId: runId, message: "outage" });
    if (requestId !== "three") {
      await vi.waitFor(() =>
        expect(codex.opened.at(-1)).toMatchObject({
          spec: { model: "second" },
          turns: [{ turnId: runId }],
        }),
      );
      const last = codex.opened.at(-1)!;
      expect(last.spec.model).toBe("second");
      last.emit({ type: "turn.completed", turnId: runId, text: "Recovered" });
    }
    await vi.waitFor(async () =>
      expect((await runtime.botDetail(id)).activity).toMatch(/done|idle|failed/),
    );
  }
  expect(codex.opened.map((s) => s.spec.model)).toEqual(["primary", "second", "second"]);
});

it("uses the ordered backups for background work, skips a signed-out account, and honors routine overrides", async () => {
  const { runtime, store, policy } = setup();
  const { id } = await runtime.saveBot({ ...input, fallbacks: [first, second] });
  const bot = store.managedBots.getManagedBot(id)!;
  const attempts: string[] = [];
  const run = async ({ model }: { model: string }) => {
    attempts.push(model);
    if (model !== "second") throw new Error("quota exceeded");
    return model;
  };
  const signal = new AbortController().signal;
  await expect(policy.runWithFallback({ bot, signal, run })).resolves.toBe("second");
  expect(attempts.splice(0)).toEqual(["primary", "first", "second"]);
  await policy.runWithFallback({ bot, signal, run });
  expect(attempts.splice(0)).toEqual(["first", "second"]);
  store.managedBots.upsertCredential({
    ...store.managedBots.getCredential(first.credentialId)!,
    lastState: "invalid",
  });
  await policy.runWithFallback({ bot, signal, run });
  expect(attempts.splice(0)).toEqual(["second"]);
  await expect(
    policy.runWithFallback({
      bot,
      signal,
      modelOverride: "second",
      run: async (target) => {
        attempts.push(target.model);
        throw new Error("overridden model unavailable");
      },
    }),
  ).rejects.toThrow("overridden model unavailable");
  expect(attempts).toEqual(["second"]);
});
it("does not advance after cancellation or after a tool ran on a backup", async () => {
  const { runtime, store, policy } = setup();
  const { id } = await runtime.saveBot({ ...input, fallbacks: [first, second] });
  const bot = store.managedBots.getManagedBot(id)!;
  const controller = new AbortController();
  const attempts: string[] = [];
  await expect(
    policy.runWithFallback({
      bot,
      signal: controller.signal,
      run: async (target) => {
        attempts.push(target.model);
        if (target.isFallback) controller.abort();
        throw new Error("lost session");
      },
    }),
  ).rejects.toThrow("lost session");
  expect(attempts.splice(0)).toEqual(["primary", "first"]);
  await expect(
    policy.runWithFallback({
      bot,
      signal: new AbortController().signal,
      run: async (target) => {
        attempts.push(target.model);
        if (!target.isFallback) throw new Error("primary down");
        const session = new MockSession("test", {
          sessionKey: "test",
          cwd: "/tmp",
          model: target.model,
          systemPrompt: "",
          botId: id,
          fullPermissions: false,
        });
        session.onStartTurn = ({ turnId }) => {
          session.emit({ type: "tool.started", turnId, name: "send_mail", callId: "1" });
          session.emit({ type: "turn.failed", turnId, message: "tool failed" });
        };
        return runTurn(
          session,
          { turnId: "one", text: "send", signal: new AbortController().signal },
          { botId: id, registry: new Map(), onUsage: () => {} },
        );
      },
    }),
  ).rejects.toThrow("tool failed");
  expect(attempts).toEqual(["primary", "first"]);
});
it("never tries a default or another billing account when explicitly off", async () => {
  const { runtime, store, policy } = setup(first.credentialId);
  const { id } = await runtime.saveBot({ ...input, fallbacks: [] });
  expect(policy.resolveFallback(store.managedBots.getManagedBot(id)!)).toBeUndefined();
});
it.each([
  [[first, first], /only once/],
  [[{ ...second, model: "primary" }], /only once/],
  [[{ ...first, provider: "openrouter" }], /for this provider/],
  [[{ ...first, credentialId: second.credentialId }], /supports the claude-code/],
] as const)("refuses invalid fallback configuration %j", async (fallbacks, reason) => {
  await expect(setup().runtime.saveBot({ ...input, fallbacks: [...fallbacks] })).rejects.toThrow(
    reason,
  );
});
it("retains the order on a quick model change and skips the new primary", async () => {
  const { runtime, store, policy } = setup();
  const { id } = await runtime.saveBot({ ...input, fallbacks: [second, first] });
  const changed = await runtime.saveBot({ ...input, model: second.model }, id);
  expect(changed.fallbacks).toEqual([second, first]);
  expect(policy.resolveFallback(store.managedBots.getManagedBot(id)!)?.model).toBe(first.model);
  await runtime.saveRoutine({
    botId: id,
    name: "Updates",
    schedule: "every 2h",
    enabled: true,
    prompt: "Latest news",
  });
  expect(store.nativeRoutines.credentialIdsInUse().sort()).toEqual([
    first.credentialId,
    second.credentialId,
  ]);
});

it.each(["room", "routine"])(
  "uses the live household order for a %s and completes once",
  async (kind) => {
    const { turnFixture } = await import("../turn-engine-fixture.js");
    const { store, driver, room, routine, close } = await turnFixture();
    cleanups.push(close);
    store.managedBots.upsertCredential({
      id: "household",
      kind: "api_key",
      vendor: "openai",
      label: "Household",
      source: "stored_key",
      allowedHarnesses: ["codex"],
    });
    store.secrets.setSecret(
      { kind: "household", id: "" },
      "provider_key:household",
      "synthetic",
      "sam",
    );
    const ranch = await room();
    const brief = await routine();
    store.managedBots.setRouting({
      images: "prefer_native",
      fallbacks: ["first", "second"].map((model) => ({
        ...second,
        model,
        credentialId: "household",
      })),
    });
    expect(store.nativeRoutines.credentialIdsInUse()).toContain("household");
    if (kind === "routine") await brief.run("run-order");
    else await ranch.send("@Alpha check the barn");
    (await driver.session()).fail("provider down");
    const one = await driver.session(1);
    expect(one.spec.model).toBe("first");
    one.fail("unavailable");
    const two = await driver.session(2);
    expect(two.spec.model).toBe("second");
    two.complete("The barn is ready.");
    await vi.waitFor(() =>
      kind === "routine"
        ? expect(brief.latest()?.status).toBe("completed")
        : expect(ranch.texts().filter((t) => t === "The barn is ready.")).toHaveLength(1),
    );
  },
);

it("keeps backup CLI sign-ins in the Unix account that owns them", async () => {
  const { store, codex, dir, runtime } = setup();
  const { id } = await runtime.saveBot(input);
  const bot = store.managedBots.getManagedBot(id)!;
  const policy = createLaunchPolicy({
    store,
    drivers: { codex },
    authRoot: dir,
    extraEnvForBot: () => ({}),
    sharedOsUser: "wb-shared",
    memberOsUsers: { "nic@example.net": "wb-nic" },
    fallback: second,
  });
  store.managedBots.setLoginAccount("codex-cred", "wb-nic");
  store.managedBots.upsertCredential({
    ...store.managedBots.getCredential("codex-cred")!,
    id: "shared-login",
  });
  store.managedBots.setLoginAccount("shared-login", "wb-shared");
  const sharedTarget = { ...second, credentialId: "shared-login" };
  const shared = { ...bot, shared: true, ownerId: "", credentialId: "shared-login" };
  expect(policy.resolveFallback(shared)).toBeUndefined();
  expect(() => policy.validateFallbacks({ ...shared, fallbacks: [second] })).toThrow(/one person/);
  expect(() => policy.validateFallbacks({ ...bot, fallbacks: [sharedTarget] })).toThrow(
    /shared assistants/,
  );
  expect(policy.resolveFallback({ ...shared, fallbacks: [sharedTarget] })).toMatchObject({
    osUser: "wb-shared",
    credentialId: "shared-login",
  });
  expect(policy.resolveFallback({ ...bot, fallbacks: [second] })).toMatchObject({
    osUser: "wb-nic",
    credentialId: "codex-cred",
  });
});

it("never submits a placeholder as a person's answer to an unattended MCP form", async () => {
  const session = new MockSession("test", {
    sessionKey: "test",
    cwd: "/tmp",
    model: "test",
    systemPrompt: "",
    botId: "test",
    fullPermissions: true,
  });
  const answer = vi.spyOn(session, "answerQuestion");
  session.onStartTurn = ({ turnId }) => {
    session.emit({
      type: "question.asked",
      turnId,
      requestId: "form",
      requiresPerson: true,
      prompt: "Type a name",
      questions: [{ id: "name", question: "Name" }],
    });
    session.emit({ type: "turn.completed", turnId, text: "Skipped" });
  };
  await runTurn(
    session,
    { turnId: "one", text: "run", signal: new AbortController().signal },
    { botId: "test", registry: new Map(), onUsage: () => {} },
  );
  expect(answer).toHaveBeenCalledWith("form", {});
});
