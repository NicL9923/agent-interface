import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { createGoogleConnections } from "../../src/server/google/connections.js";
import { openMcpSession } from "../../src/server/harness/mcp-client.js";
import {
  decodeMcpMessages,
  negotiateMcpProtocolVersion,
} from "../../src/server/harness/mcp-protocol.js";
import { createNativeIntegrationsHandler } from "../../src/server/harness/native-integrations.js";
import {
  PI_BRIDGE_EXTENSION_SOURCE,
  PI_MCP_CONFIG_ENV,
} from "../../src/server/harness/pi-driver.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { MacBroker, type MacState } from "../../src/server/mac-link.js";
import { createGoogleMcpTools } from "../../src/server/mcp/google-tools.js";
import { createProviderAccounts } from "../../src/server/provider-accounts.js";
import { createProviderUpdater } from "../../src/server/provider-updates.js";
import { Store } from "../../src/server/store.js";
import { TerminalAttachments } from "../../src/server/terminal.js";
import type { HarnessDriver } from "../../src/server/harness/driver.js";
import type { Runtime } from "../../src/shared/types.js";
import { GOOGLE_CLIENT, fakeGoogle } from "../helpers/fake-google.js";
import { fakeRuntime, signIn } from "../helpers/server.js";
import { cleanupTurnFixtures, turnFixture } from "../turn-engine-fixture.js";

afterEach(async () => {
  vi.useRealTimers();
  await cleanupTurnFixtures();
});

describe("SRV-03 atomic assistant deletion and ID reservation", () => {
  it("rolls back deletion and keeps draft, task, and upload when managed_bots delete fails", async () => {
    const f = await turnFixture();
    const id = f.bot.id;
    f.store.drafts.saveDraft("sam", id, { text: "fixture draft", attachments: [] });
    const task = f.store.tasks.create({ botId: id, title: "fixture task", createdBy: "user:sam" });
    const file = await f.runtime.upload(id, {
      name: "test.txt",
      mime: "text/plain",
      data: Buffer.from("data"),
    });

    f.store.db.exec(
      "CREATE TRIGGER fail_delete BEFORE DELETE ON managed_bots BEGIN SELECT RAISE(ABORT,'simulated registry failure'); END",
    );
    await expect(f.runtime.deleteBot(id)).rejects.toThrow(/simulated registry failure/);

    expect((await f.runtime.listBots()).some((bot) => bot.id === id)).toBe(true);
    expect(f.store.drafts.draft("sam", id)?.text).toBe("fixture draft");
    expect(f.store.tasks.get(task.id)?.title).toBe("fixture task");
    const downloaded = await f.runtime
      .download(file.id, 100, id)
      .then((res) => new Response(res.body).text());
    expect(downloaded).toBe("data");
  });

  it("rolls back deletion unconditionally when a BEFORE DELETE IGNORE trigger suppresses managed_bots removal", async () => {
    const f = await turnFixture();
    const id = f.bot.id;
    f.store.drafts.saveDraft("sam", id, { text: "fixture draft", attachments: [] });
    f.store.presentations.savePresentation(id, { shared: true });
    const task = f.store.tasks.create({ botId: id, title: "fixture task", createdBy: "user:sam" });

    f.store.db.exec(
      "CREATE TRIGGER ignore_delete BEFORE DELETE ON managed_bots BEGIN SELECT RAISE(IGNORE); END",
    );
    await expect(f.runtime.deleteBot(id)).rejects.toThrow(
      /Failed to remove assistant registry row/,
    );

    expect(f.store.managedBots.getManagedBot(id)?.id).toBe(id);
    expect(f.store.managedBots.hasPendingDeletion(id)).toBe(false);
    expect(f.store.drafts.draft("sam", id)?.text).toBe("fixture draft");
    expect(f.store.tasks.get(task.id)?.title).toBe("fixture task");
    expect(f.store.presentations.presentation(id).shared).toBe(true);
  });

  it("reserves the ID on real file cleanup failure and finishes cleanup on restart", async () => {
    const f = await turnFixture({ dbPath: "disk" });
    const id = f.bot.id;
    const cwd = await f.runtime.workspaceDirFor(id);
    const botDir = dirname(cwd);
    const leftover = join(cwd, "leftover.txt");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(leftover, "old");

    chmodSync(botDir, 0o555);
    let restarted: ReturnType<typeof createHarnessRuntime> | undefined;
    try {
      await expect(f.runtime.deleteBot(id)).rejects.toThrow(/EACCES|permission denied/i);
      expect(f.store.managedBots.getManagedBot(id)).toBeUndefined();
      expect(f.store.managedBots.hasPendingDeletion(id)).toBe(true);
      await expect(f.saveBot("Alpha")).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      chmodSync(botDir, 0o700);
    }

    try {
      restarted = createHarnessRuntime({
        store: f.store,
        drivers: { codex: f.driver },
        workspaceRoot: join(f.directory, "sandbox"),
        files: fileSigner(f.store.files.fileKeys()),
        autoStart: true,
      });
      await vi.waitFor(() => {
        expect(f.store.managedBots.hasPendingDeletion(id)).toBe(false);
      });
      expect(existsSync(botDir)).toBe(false);
      expect(await f.saveBot("Alpha")).toMatchObject({ id });
    } finally {
      await restarted?.close();
    }
  });

  it("allows only household admins to retry pending deletion over HTTP and forgets cached details on failed cleanup", async () => {
    const root = mkdtempSync(join(tmpdir(), "srv03-http-"));
    const origin = "https://app.example.invalid";
    const store = new Store(":memory:");
    store.accounts.user({ id: "admin", name: "Admin", email: "admin@example.invalid" });
    store.accounts.user({ id: "member", name: "Member", email: "member@example.invalid" });
    store.managedBots.upsertCredential({
      id: "codex-sub",
      label: "Codex sub",
      kind: "subscription",
      vendor: "openai",
      ownerId: "admin",
      osUser: userInfo().username,
      allowedHarnesses: ["codex"],
    });
    const fakeDriver: HarnessDriver = {
      id: "codex",
      displayName: "Codex",
      capabilities: {
        nativeSteering: false,
        resumable: true,
        supportsMcp: true,
        supportsImages: true,
        supportsReasoning: true,
        supportsSpeed: false,
      },
      probe: async () => ({ available: true }),
      listModels: async () => [
        {
          id: "codex",
          name: "Codex",
          authenticated: true,
          models: [{ id: "model-1", name: "Model One", available: true }],
        },
      ],
      openSession: async () => {
        throw new Error("unexpected openSession");
      },
    };
    const runtime = createHarnessRuntime({
      store,
      files: fileSigner(store.files.fileKeys()),
      workspaceRoot: join(root, "sandbox"),
      drivers: { codex: fakeDriver },
    });
    const createAlpha = () =>
      runtime.saveBot({
        name: "Alpha",
        instructions: "Help out.",
        model: "model-1",
        harness: "codex",
        shared: true,
        ownerId: "admin",
        credentialId: "codex-sub",
      });
    const bot = await createAlpha();
    const id = bot.id;
    const cwd = await runtime.workspaceDirFor(id);
    const botDir = dirname(cwd);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "leftover.txt"), "old");

    const config = loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "admin@example.invalid,member@example.invalid",
      INTEGRATION_ADMINS: "admin@example.invalid",
    });
    const { app } = await createApp(config, runtime, {
      store,
      background: false,
    });
    const admin = signIn(store, origin, "admin");
    const member = signIn(store, origin, "member");
    try {
      // Warm directory/bootstrap caches before deleting.
      expect(
        (await app.inject({ method: "GET", url: "/api/bootstrap", headers: admin }))
          .json()
          .bots.map((row: { id: string }) => row.id),
      ).toContain(id);

      chmodSync(botDir, 0o555);
      const failed = await app.inject({ method: "DELETE", url: `/api/bots/${id}`, headers: admin });
      expect(failed.statusCode).toBeGreaterThanOrEqual(500);
      expect(store.managedBots.getManagedBot(id)).toBeUndefined();
      expect(store.managedBots.hasPendingDeletion(id)).toBe(true);

      // Cached details and bootstrap roster drop the assistant once DB delete commits.
      expect(
        (await app.inject({ method: "GET", url: `/api/bots/${id}`, headers: admin })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "GET", url: "/api/bootstrap", headers: admin }))
          .json()
          .bots.map((row: { id: string }) => row.id),
      ).not.toContain(id);
      // Auth and admin boundaries hold on retry.
      expect((await app.inject({ method: "DELETE", url: `/api/bots/${id}` })).statusCode).toBe(401);
      expect(
        (await app.inject({ method: "DELETE", url: `/api/bots/${id}`, headers: member }))
          .statusCode,
      ).toBe(404);

      chmodSync(botDir, 0o700);
      // Race both a cleanup retry and an ordinary delete against a replacement using the same ID.
      const capabilities = runtime.capabilities.bind(runtime);
      for (const phase of ["cleanup", "active"]) {
        const pending = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        vi.spyOn(runtime, "capabilities").mockImplementationOnce(async (botId) => {
          pending.resolve();
          await release.promise;
          return capabilities(botId);
        });
        const stale = app
          .inject({ method: "DELETE", url: `/api/bots/${id}`, headers: admin })
          .then((r) => r.statusCode);
        await pending.promise;
        try {
          const retried = await app.inject({
            method: "DELETE",
            url: `/api/bots/${id}`,
            headers: admin,
          });
          expect(retried.statusCode).toBe(200);
          expect(store.managedBots.hasPendingDeletion(id)).toBe(false);
          expect(existsSync(botDir)).toBe(false);
          expect(await createAlpha()).toMatchObject({ id });
        } finally {
          release.resolve();
        }
        expect(await stale, phase).toBe(404);
        expect(store.managedBots.getManagedBot(id)).toBeDefined();
      }
    } finally {
      if (existsSync(botDir)) chmodSync(botDir, 0o700);
      await app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("waits for an in-flight startup cleanup and retries if it failed", async () => {
    const f = await turnFixture({ dbPath: "disk" });
    const id = f.bot.id;
    const cwd = await f.runtime.workspaceDirFor(id);
    const botDir = dirname(cwd);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "leftover.txt"), "old");
    chmodSync(botDir, 0o555);
    let restarted: ReturnType<typeof createHarnessRuntime> | undefined;
    try {
      await expect(f.runtime.deleteBot(id)).rejects.toThrow(/EACCES|permission denied/i);
      expect(f.store.managedBots.hasPendingDeletion(id)).toBe(true);

      restarted = createHarnessRuntime({
        store: f.store,
        drivers: { codex: f.driver },
        workspaceRoot: join(f.directory, "sandbox"),
        files: fileSigner(f.store.files.fileKeys()),
        autoStart: true,
      });
      // Admin retry while cleanup is failing must reject instead of returning early.
      await expect(restarted.deleteBot(id)).rejects.toThrow(/EACCES|permission denied/i);
      expect(f.store.managedBots.hasPendingDeletion(id)).toBe(true);

      chmodSync(botDir, 0o700);
      await restarted.deleteBot(id);
      expect(f.store.managedBots.hasPendingDeletion(id)).toBe(false);
      expect(existsSync(botDir)).toBe(false);
    } finally {
      if (existsSync(botDir)) chmodSync(botDir, 0o700);
      await restarted?.close();
    }
  });

  it("preserves store.forgetBot cleanup on DELETE for non-native fake runtimes", async () => {
    const origin = "https://app.example.invalid";
    const config = loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "admin@example.invalid",
      INTEGRATION_ADMINS: "admin@example.invalid",
    });
    const fake = fakeRuntime({
      listBots: vi.fn(async () => [
        { id: "shared", name: "Shared", shared: true, model: "test", activity: "idle" as const },
      ]),
      capabilities: vi.fn(
        async () =>
          ({
            botConfiguration: { supported: true },
          }) as Awaited<ReturnType<Runtime["capabilities"]>>,
      ),
      deleteBot: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    });
    const { app, store } = await createApp(config, fake, { background: false });
    const admin = signIn(store, origin, "admin");
    try {
      store.presentations.savePresentation("shared", { shared: true });
      store.drafts.saveDraft("admin", "shared", { text: "keep", attachments: [] });
      const res = await app.inject({ method: "DELETE", url: "/api/bots/shared", headers: admin });
      expect(res.statusCode).toBe(200);
      expect(store.presentations.presentation("shared")).toEqual({});
      expect(store.drafts.draft("admin", "shared")).toBeNull();
    } finally {
      await app.close();
    }
  });
});

describe("RT-01 stale MCP saves and bot lifetime", () => {
  it.each(["disconnect", "deleteBot", "replace"] as const)(
    "drops late custom integration save after %s",
    async (action) => {
      const f = await turnFixture();
      const probe = Promise.withResolvers<{ status: "connected"; detail: string }>();
      const success = { status: "connected" as const, detail: "OK" };
      const handler = createNativeIntegrationsHandler({
        store: f.store,
        requireBot: (id) => {
          const found = f.store.managedBots.getManagedBot(id);
          if (!found) throw new Error("missing");
          return found;
        },
        env: {},
        probeMcp: async (url) => (url.endsWith("/slow") ? probe.promise : success),
      });
      const who = { profile: f.bot.id, canManageHousehold: true };
      const mcp = {
        name: "garden",
        url: "https://fake.invalid/mcp",
        auth: "none" as const,
        scope: "bot" as const,
      };
      if (action !== "deleteBot") {
        await handler.handle({ ...who, operation: "add_mcp", mcp });
      }
      const edit = handler.handle(
        action === "deleteBot"
          ? { ...who, operation: "add_mcp", mcp: { ...mcp, url: "https://fake.invalid/slow" } }
          : {
              ...who,
              operation: "connect",
              id: "mcp:garden",
              fields: { url: "https://fake.invalid/slow" },
            },
      );
      if (action === "disconnect") {
        await handler.handle({ ...who, operation: "disconnect", id: "mcp:garden" });
      }
      if (action === "deleteBot") {
        await f.runtime.deleteBot(f.bot.id);
      }
      if (action === "replace") {
        await handler.handle({
          ...who,
          operation: "connect",
          id: "mcp:garden",
          fields: { url: "https://fake.invalid/latest" },
        });
      }
      probe.resolve(success);
      await expect(edit).rejects.toThrow(
        action === "deleteBot" ? /not found/i : action === "disconnect" ? /not found/i : /changed/i,
      );

      if (action === "deleteBot") {
        expect(f.store.managedBots.getManagedBot(f.bot.id)).toBeUndefined();
      } else if (action === "disconnect") {
        expect(handler.mcpServersForBot(f.bot.id)).toEqual([]);
      } else {
        expect(handler.mcpServersForBot(f.bot.id)[0]?.url).toBe("https://fake.invalid/latest");
      }
    },
  );

  it("maps mid-probe deletion during add_mcp replacement to 404 NotFound", async () => {
    const f = await turnFixture();
    const probe = Promise.withResolvers<{ status: "connected"; detail: string }>();
    const success = { status: "connected" as const, detail: "OK" };
    const handler = createNativeIntegrationsHandler({
      store: f.store,
      requireBot: (id) => f.store.managedBots.getManagedBot(id)!,
      env: {},
      probeMcp: async (url) => (url.endsWith("/slow") ? probe.promise : success),
    });
    const who = { profile: f.bot.id, canManageHousehold: true };
    const mcp = {
      name: "garden",
      url: "https://fake.invalid/mcp",
      auth: "none" as const,
      scope: "bot" as const,
    };
    await handler.handle({ ...who, operation: "add_mcp", mcp });
    const replace = handler.handle({
      ...who,
      operation: "add_mcp",
      mcp: { ...mcp, url: "https://fake.invalid/slow" },
    });
    await handler.handle({ ...who, operation: "disconnect", id: "mcp:garden" });
    probe.resolve(success);
    await expect(replace).rejects.toMatchObject({ statusCode: 404 });
  });

  it("rejects simultaneous add_mcp creates so only the first wins", async () => {
    const f = await turnFixture();
    const probe = Promise.withResolvers<{ status: "connected"; detail: string }>();
    const handler = createNativeIntegrationsHandler({
      store: f.store,
      requireBot: (id) => f.store.managedBots.getManagedBot(id)!,
      env: {},
      probeMcp: () => probe.promise,
    });
    const who = { profile: f.bot.id, canManageHousehold: true };
    const mcp = {
      name: "shared-garden",
      url: "https://fake.invalid/mcp",
      auth: "none" as const,
      scope: "bot" as const,
    };
    const first = handler.handle({ ...who, operation: "add_mcp", mcp });
    const second = handler.handle({
      ...who,
      operation: "add_mcp",
      mcp: { ...mcp, url: "https://fake.invalid/other" },
    });
    probe.resolve({ status: "connected", detail: "OK" });
    const results = await Promise.allSettled([first, second]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });
});

describe("RT-02 routine cancellation on assistant deletion", () => {
  it("stops an active routine without affecting another bot", async () => {
    const f = await turnFixture();
    const beta = await f.saveBot("Beta");
    const alphaRoutine = await f.routine("Alpha brief");
    const betaSaved = await f.runtime.saveRoutine({
      botId: beta.id,
      name: "Beta brief",
      schedule: "every 2h",
      enabled: true,
      prompt: "Run beta.",
    });
    await alphaRoutine.run("alpha-run");
    await f.runtime.experienceRequest({
      operation: "run",
      profile: beta.id,
      routineId: betaSaved.id,
      requestId: "beta-run",
      senderId: "sam",
    });
    const alphaSession = await f.driver.session(0);
    const betaSession = await f.driver.session(1);

    await f.runtime.deleteBot(f.bot.id);
    expect(f.store.managedBots.getManagedBot(f.bot.id)).toBeUndefined();
    expect(alphaSession.closed).toBe(true);
    expect(betaSession.closed).toBe(false);
    betaSession.complete("Beta finished.");
  });

  it("cancels a routine still opening its session and closes the late session with zero turns", async () => {
    const f = await turnFixture();
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const open = f.driver.openSession.bind(f.driver);
    f.driver.openSession = async (spec) => {
      entered.resolve();
      await proceed.promise;
      return open(spec);
    };
    const routine = await f.routine("Opening brief");
    await routine.run("opening-run");
    await entered.promise;

    await f.runtime.deleteBot(f.bot.id);
    expect(f.store.managedBots.getManagedBot(f.bot.id)).toBeUndefined();
    proceed.resolve();

    await vi.waitFor(() => {
      expect(f.driver.opened).toHaveLength(1);
      expect(f.driver.opened[0]!.closed).toBe(true);
    });
    expect(f.driver.opened[0]!.turns).toHaveLength(0);
  });
});

describe("RT-05 answered question blocks silent fallback replay", () => {
  it("does not silently replay a turn after an answer was delivered", async () => {
    const f = await turnFixture({
      fallback: { harness: "codex", model: "fb-model", provider: "", credentialId: "codex-sub" },
    });
    await f.submit("cake", "Order a cake with a size I choose");
    const session = await f.driver.session();
    session.emit({
      type: "question.asked",
      turnId: session.turnId,
      requestId: "size",
      prompt: "Size?",
      questions: [{ id: "q", question: "Size?" }],
    });
    await f.runtime.answerRequest(f.bot.id, `${session.turnId}:size`, { q: "jumbo" });
    expect(session.answers[0]?.answers).toEqual({ q: "jumbo" });

    session.fail("429 rate limit exceeded");
    await vi.waitFor(async () => {
      expect((await f.runtime.conversation(f.bot.id)).activity.state).toBe("failed");
    });
    expect(f.driver.opened).toHaveLength(1);
  });

  it("still falls back for an untouched request hit by 429", async () => {
    const f = await turnFixture({
      fallback: { harness: "codex", model: "fb-model", provider: "", credentialId: "codex-sub" },
    });
    await f.submit("untouched", "Say hello");
    const session = await f.driver.session();
    session.fail("429 rate limit exceeded");
    const fallback = await f.driver.session(1);
    expect(fallback.spec.model).toBe("fb-model");
    fallback.complete("Hello!");
  });
});

describe("RT-06 bounded stop on stuck or rejected interrupts", () => {
  it("completes stop after deadline, disposes session, and keeps queued follow-up behind disposal", async () => {
    const f = await turnFixture();
    const clock = vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    await f.submit("first");
    const session = await f.driver.session();
    await f.submit("follow-up");
    const gate = Promise.withResolvers<void>();
    const closeGate = Promise.withResolvers<void>();
    const order: string[] = [];
    session.interrupt = async () => gate.promise;
    const close = session.close.bind(session);
    session.close = async () => {
      order.push("close:start");
      await closeGate.promise;
      await close();
      order.push("close:done");
    };
    const origOpen = f.driver.openSession.bind(f.driver);
    f.driver.openSession = async (spec) => {
      const next = await origOpen(spec);
      const origStart = next.startTurn.bind(next);
      next.startTurn = async (input) => {
        order.push("followup:start");
        await origStart(input);
      };
      return next;
    };
    let finished = false;
    const stop = f.runtime.stop(f.bot.id).then(() => {
      finished = true;
    });
    try {
      await clock.advanceTimersByTimeAsync(10_000);
      expect(finished).toBe(false);
      expect(order).toEqual(["close:start"]);
      await f.runtime.sendQueued(f.bot.id);
      expect(f.driver.opened).toHaveLength(1);
      expect(order).toEqual(["close:start"]);

      // A driver that also hangs during close must not leave Stop pending forever.
      await clock.advanceTimersByTimeAsync(10_000);
      expect(finished).toBe(true);
      expect(f.runtime.turn(f.bot.id)).toBeUndefined();
      await f.runtime.sendQueued(f.bot.id);
      await clock.advanceTimersByTimeAsync(500);
      expect(f.driver.opened).toHaveLength(1);
      expect(order).toEqual(["close:start"]);
      closeGate.resolve();
      const followupSession = await f.driver.session(1);
      expect(followupSession.turns[0]?.text).toContain("follow-up");
      expect(order).toEqual(["close:start", "close:done", "followup:start"]);

      // A late interrupt resolving after deadline does not disturb the follow-up turn.
      gate.resolve();
      await Promise.resolve();
      expect(followupSession.closed).toBe(false);
      followupSession.complete("Handled.");
    } finally {
      closeGate.resolve();
      gate.resolve();
      await stop;
    }
  });

  it("does not close a replacement session when the stopped session closed concurrently", async () => {
    const f = await turnFixture();
    await f.submit("first");
    const session = await f.driver.session();
    await f.submit("follow-up");
    const gate = Promise.withResolvers<void>();
    session.interrupt = async () => gate.promise;
    const stop = f.runtime.stop(f.bot.id);
    session.emit({ type: "session.closed", unexpected: false });
    await vi.waitFor(() => {
      expect(f.runtime.turn(f.bot.id)).toBeUndefined();
    });
    await f.runtime.sendQueued(f.bot.id);
    const replacement = await f.driver.session(1);
    gate.resolve();
    await stop;
    expect(replacement.closed).toBe(false);
    replacement.complete("Follow-up completed.");
  });

  it("retires once and completes when interrupt rejects", async () => {
    const f = await turnFixture();
    await f.submit("first");
    const session = await f.driver.session();
    session.interrupt = async () => {
      throw new Error("pipe broken");
    };
    await f.runtime.stop(f.bot.id);
    expect(f.runtime.turn(f.bot.id)).toBeUndefined();
    expect(session.closed).toBe(true);
  });
});

describe("RT-07 and RT-13 provider updater", () => {
  it("refuses to downgrade an installed Codex standalone CLI", async () => {
    const root = mkdtempSync(join(tmpdir(), "runtime-updater-"));
    try {
      const existing = join(
        root,
        ".codex/packages/standalone/releases/0.180.0-x86_64-unknown-linux-musl/bin/codex",
      );
      mkdirSync(dirname(existing), { recursive: true });
      writeFileSync(existing, "newer");
      const link = join(root, "codex");
      symlinkSync(existing, link);
      const body = Buffer.from("dummy archive contents");
      const updater = createProviderUpdater({
        platform: "linux",
        arch: "x64",
        resolveBinary: async () => link,
        fetchImpl: async (url) => {
          const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
          if (u.endsWith("/latest")) return Response.json({ tag_name: "rust-v0.179.0" });
          if (u.endsWith("SHA256SUMS"))
            return new Response(
              `${createHash("sha256").update(body).digest("hex")}  codex-package-x86_64-unknown-linux-musl.tar.gz\n`,
            );
          if (u.endsWith(".tar.gz")) return new Response(body);
          throw new Error(`unexpected request ${u}`);
        },
        runCommand: async (command, args) => {
          if (command === "tar") {
            throw new Error("should not extract downgrade");
          }
          if (args[0] === "--version") return { stdout: "0.179.0", stderr: "" };
          throw new Error("unexpected command");
        },
      });
      const result = await updater.update("codex", "0.180.0");
      expect(result.version).toBe("0.180.0");
      expect(realpathSync(link)).toBe(existing);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses versioned update when live lookup fails even if cache has a version", async () => {
    const root = mkdtempSync(join(tmpdir(), "runtime-updater-stale-"));
    try {
      const existing = join(
        root,
        ".codex/packages/standalone/releases/0.180.0-x86_64-unknown-linux-musl/bin/codex",
      );
      mkdirSync(dirname(existing), { recursive: true });
      writeFileSync(existing, "current");
      const link = join(root, "codex");
      symlinkSync(existing, link);
      let fail = false;
      const updater = createProviderUpdater({
        platform: "linux",
        arch: "x64",
        resolveBinary: async () => link,
        fetchImpl: async () => {
          if (fail) return new Response("err", { status: 503 });
          return Response.json({ tag_name: "rust-v0.181.0" });
        },
        runCommand: async () => {
          throw new Error("should not run command");
        },
      });
      expect((await updater.inspect("codex", "0.180.0")).latestVersion).toBe("0.181.0");
      fail = true;
      await expect(updater.update("codex", "0.180.0")).rejects.toThrow(/latest Codex release/);
      expect((await updater.inspect("codex", "0.180.0")).latestVersion).toBe("0.181.0");
      expect(realpathSync(link)).toBe(existing);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prevents slower ordinary inspect from overwriting newer forced refresh", async () => {
    const oldResp = Promise.withResolvers<Response>();
    const freshResp = Promise.withResolvers<Response>();
    const queue = [oldResp, freshResp];
    const updater = createProviderUpdater({
      resolveBinary: async () => undefined,
      fetchImpl: async () => queue.shift()!.promise,
    });
    const first = updater.inspect("claude-code", "2.1.300");
    const second = updater.inspect("claude-code", "2.1.300", { refresh: true });
    freshResp.resolve(new Response("2.1.350"));
    expect((await second).latestVersion).toBe("2.1.350");
    oldResp.resolve(new Response("2.1.300"));
    await first;
    expect((await updater.inspect("claude-code", "2.1.300")).latestVersion).toBe("2.1.350");
  });

  it("keeps newer forced refresh version when an older ordinary inspect fails late", async () => {
    const oldResp = Promise.withResolvers<Response>();
    const freshResp = Promise.withResolvers<Response>();
    const queue = [oldResp, freshResp];
    const updater = createProviderUpdater({
      resolveBinary: async () => undefined,
      fetchImpl: async () => queue.shift()!.promise,
    });
    const first = updater.inspect("claude-code", "2.1.300");
    const second = updater.inspect("claude-code", "2.1.300", { refresh: true });
    freshResp.resolve(new Response("2.1.350"));
    expect((await second).latestVersion).toBe("2.1.350");
    oldResp.reject(new Error("network reset"));
    await first;
    expect((await updater.inspect("claude-code", "2.1.300")).latestVersion).toBe("2.1.350");
  });
});

describe("RT-09 Mac link cancel replay after disconnect", () => {
  it("reissues cancel after socket drop even when initial send returned sent", async () => {
    vi.useFakeTimers();
    const store = new Store(":memory:");
    const config = loadConfig({
      LOCAL_DEV_AUTH: "true",
      APP_ORIGIN: "http://127.0.0.1:3000",
      MAC_LINK_KEY: Buffer.alloc(32, 7).toString("base64url"),
    });
    store.accounts.user({ id: "local-one", name: "One", email: "one@localhost.invalid" });
    store.presentations.savePresentation("patch", { shared: false, ownerId: "local-one" });
    const log = { info: vi.fn() } as unknown as ConstructorParameters<typeof MacBroker>[2];
    const macs = new MacBroker(store, config, log);
    const device = store.macs.enroll("local-one", { name: "Studio" })!.device;
    const ready: MacState = {
      paused: false,
      screenLocked: false,
      screenPermission: "granted",
      folders: [{ name: "dev", path: "/Users/one/dev" }],
      grants: [{ assistantId: "patch", abilities: ["files_read", "run"], unattended: false }],
    };
    class FakeSocket extends EventEmitter {
      readyState: number = WebSocket.OPEN;
      sent: Record<string, unknown>[] = [];
      send(data: string) {
        this.sent.push(JSON.parse(data));
      }
      ping() {}
      close() {
        this.readyState = WebSocket.CLOSED;
        this.emit("close", 1000);
      }
      terminate() {
        this.readyState = WebSocket.CLOSED;
        this.emit("close", 1006);
      }
      hello() {
        this.emit(
          "message",
          Buffer.from(JSON.stringify({ type: "hello", protocol: 1, state: ready })),
          false,
        );
      }
    }
    try {
      const sock = new FakeSocket();
      macs.attach(device, sock as unknown as WebSocket);
      sock.hello();
      const ctrl = new AbortController();
      const run = macs.invoke({
        invocationId: "cancel-after-send",
        assistantId: "patch",
        scheduled: false,
        mayAct: true,
        action: "run",
        args: { command: "make" },
        signal: ctrl.signal,
      });
      ctrl.abort();
      expect(sock.sent.at(-1)).toMatchObject({ type: "cancel", id: "cancel-after-send" });
      sock.terminate();

      const back = new FakeSocket();
      macs.attach(device, back as unknown as WebSocket);
      back.hello();
      expect(await run).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(back.sent.map((m) => m.type)).toContain("cancel");
    } finally {
      macs.close();
      store.close();
    }
  });
});

describe("RT-10 Google tool cancellation", () => {
  it("does not send tools/call when aborted during initialize", async () => {
    const f = await turnFixture();
    const g = fakeGoogle();
    const controller = new AbortController();
    const service = createGoogleConnections(f.store, {
      fetchImpl: async (url, init) => {
        if (typeof init?.body === "string" && init.body.includes('"method":"initialize"')) {
          controller.abort();
        }
        return g.fetchImpl(url, init);
      },
    });
    await service.saveClient(GOOGLE_CLIENT, "sam");
    const auth = service.start("sam", "gmail", {
      redirectUri: "https://example.invalid/google/callback",
      app: false,
      signIn: { session: "a", live: () => true },
    });
    expect(
      await service.handleCallback(g.consent(auth.url, { email: "sam@example.net" }), auth.cookie),
    ).toMatchObject({
      ok: true,
    });
    const tools = createGoogleMcpTools(service);
    await expect(
      tools.callTool(
        { botId: "alpha", ownerOnly: true, ownerId: "sam", shared: false },
        "gmail_list_labels",
        {},
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(controller.signal.aborted).toBe(true);
    expect(g.state.toolCalls).toEqual([]);
  });
});

describe("RT-11 MCP SSE decoding and negotiated protocol version", () => {
  it("assembles multi-line CRLF SSE events and skips unrelated notifications", async () => {
    const sse = [
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
      "",
      'data: {"jsonrpc":"2.0","id":2,',
      'data: "result":{"tools":[]}}',
      "",
      "",
    ].join("\r\n");
    const messages = decodeMcpMessages(sse, "text/event-stream");
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ id: 2, result: { tools: [] } });

    const session = await openMcpSession("https://fake.invalid", {}, async (_url, opts) => {
      const { method, id } = JSON.parse(opts.body!);
      if (method === "initialize")
        return Response.json({ id, result: { protocolVersion: "2025-06-18" } });
      if (method === "notifications/initialized") return new Response("", { status: 202 });
      if (method === "tools/list")
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      throw new Error(`unexpected ${method}`);
    });
    expect(await session.request("tools/list", {})).toEqual({ tools: [] });
  });

  it("sends the negotiated protocol version and rejects unsupported versions", async () => {
    const sent: string[] = [];
    const session = await openMcpSession("https://fake.invalid", {}, async (_url, opts) => {
      const { method, id } = JSON.parse(opts.body!);
      if (method === "initialize")
        return Response.json({ id, result: { protocolVersion: "2025-03-26" } });
      sent.push(opts.headers!["MCP-Protocol-Version"]!);
      if (method === "notifications/initialized") return new Response("", { status: 202 });
      if (method === "tools/list") return Response.json({ id, result: { tools: [] } });
      throw new Error(`unexpected ${method}`);
    });
    await session.request("tools/list", {});
    expect(sent).toEqual(["2025-03-26", "2025-03-26"]);

    expect(() => negotiateMcpProtocolVersion({ protocolVersion: "2099-01-01" })).toThrow(
      /Unsupported MCP protocol version/,
    );

    // Transpile and execute the actual generated Pi MCP bridge extension against CRLF SSE and version negotiation.
    const root = mkdtempSync(join(tmpdir(), "pi-bridge-test-"));
    const prevConfig = process.env[PI_MCP_CONFIG_ENV];
    const prevFetch = globalThis.fetch;
    try {
      const configPath = join(root, "mcp.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          servers: [{ name: "garden", transport: "http", url: "https://fake.invalid/mcp" }],
        }),
      );
      process.env[PI_MCP_CONFIG_ENV] = configPath;
      const bridgePath = join(root, "bridge.mts");
      const extension = PI_BRIDGE_EXTENSION_SOURCE.replace(
        'import { Type } from "typebox";',
        "const Type = { Unsafe: (schema) => schema, Object: (props, opts) => ({ props, opts }) };",
      );
      writeFileSync(bridgePath, extension);
      const { default: wildbotsBridge } = (await import(pathToFileURL(bridgePath).href)) as {
        default: (pi: unknown) => Promise<void>;
      };

      const sseFor = (id: number, result: unknown) => {
        const json = JSON.stringify({ jsonrpc: "2.0", id, result });
        const split = json.indexOf(',"result":') + 1;
        return [
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
          "",
          `data: ${json.slice(0, split)}`,
          `data: ${json.slice(split)}`,
          "",
          "",
        ].join("\r\n");
      };
      const seenVersions: (string | null)[] = [];
      let initVersion = "2025-03-26";
      globalThis.fetch = async (_url: string | URL | Request, init?: RequestInit) => {
        const payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          id?: number;
          method: string;
        };
        const headers = new Headers(init?.headers);
        if (payload.method !== "initialize") {
          seenVersions.push(headers.get("mcp-protocol-version"));
        }
        if (payload.method === "initialize") {
          return new Response(sseFor(payload.id!, { protocolVersion: initVersion }), {
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (payload.method === "notifications/initialized") {
          return new Response("", { status: 202 });
        }
        if (payload.method === "tools/list") {
          return new Response(
            sseFor(payload.id!, { tools: [{ name: "ping", description: "Ping" }] }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (payload.method === "tools/call") {
          return new Response(sseFor(payload.id!, { content: [{ type: "text", text: "pong" }] }), {
            headers: { "content-type": "text/event-stream" },
          });
        }
        throw new Error(`unexpected ${payload.method}`);
      };

      const tools: { name: string; execute: (id: string, params: unknown) => Promise<unknown> }[] =
        [];
      const notices: string[] = [];
      const hooks = new Map<string, (...args: unknown[]) => Promise<void>>();
      const fakePi = {
        on: (name: string, fn: (...args: unknown[]) => Promise<void>) => hooks.set(name, fn),
        registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
      };
      await wildbotsBridge(fakePi);
      await hooks.get("session_start")?.(
        {},
        { ui: { notify: (msg: string) => notices.push(msg) } },
      );
      expect(notices).toEqual([]);
      expect(seenVersions).toEqual(["2025-03-26", "2025-03-26"]);
      const ping = tools.find((tool) => tool.name === "mcp__garden__ping");
      expect(ping).toBeDefined();
      const callResult = await ping!.execute("call-1", {});
      expect(callResult).toMatchObject({ content: [{ type: "text", text: "pong" }] });
      expect(seenVersions).toEqual(["2025-03-26", "2025-03-26", "2025-03-26"]);

      initVersion = "2099-01-01";
      hooks.clear();
      tools.length = 0;
      await wildbotsBridge(fakePi);
      await hooks.get("session_start")?.(
        {},
        { ui: { notify: (msg: string) => notices.push(msg) } },
      );
      expect(tools).toEqual([]);
      expect(notices.join("\n")).toMatch(/Unsupported MCP protocol version: 2099-01-01/);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevConfig === undefined) delete process.env[PI_MCP_CONFIG_ENV];
      else process.env[PI_MCP_CONFIG_ENV] = prevConfig;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("RT-12 and RT-15 integration probe validation and status sequencing", () => {
  it.each([200, 405, 400])("does not report HTML HTTP %s as connected", async (status) => {
    const f = await turnFixture();
    const handler = createNativeIntegrationsHandler({
      store: f.store,
      requireBot: (id) => f.store.managedBots.getManagedBot(id)!,
      env: {},
      fetchImpl: async () =>
        new Response("<html>Welcome</html>", { status, headers: { "content-type": "text/html" } }),
    });
    const who = { profile: f.bot.id, canManageHousehold: true };
    const mcp = {
      name: "garden",
      url: "https://fake.invalid/mcp",
      auth: "none" as const,
      scope: "bot" as const,
    };
    await handler.handle({ ...who, operation: "add_mcp", mcp });
    const result = await handler.handle({ ...who, operation: "check", id: "mcp:garden" });
    expect((result as { status: string }).status).not.toBe("connected");
  });

  it("reports valid JSON and SSE MCP initialize responses as connected", async () => {
    const f = await turnFixture();
    let mode: "json" | "sse" = "json";
    const handler = createNativeIntegrationsHandler({
      store: f.store,
      requireBot: (id) => f.store.managedBots.getManagedBot(id)!,
      env: {},
      fetchImpl: async () =>
        mode === "json"
          ? Response.json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } })
          : new Response(
              'data: {"jsonrpc":"2.0","id":1,\r\ndata: "result":{"protocolVersion":"2025-03-26"}}\r\n\r\n',
              { headers: { "content-type": "text/event-stream" } },
            ),
    });
    const who = { profile: f.bot.id, canManageHousehold: true };
    const mcp = {
      name: "garden",
      url: "https://fake.invalid/mcp",
      auth: "none" as const,
      scope: "bot" as const,
    };
    await handler.handle({ ...who, operation: "add_mcp", mcp });
    expect(await handler.handle({ ...who, operation: "check", id: "mcp:garden" })).toMatchObject({
      status: "connected",
    });
    mode = "sse";
    expect(await handler.handle({ ...who, operation: "check", id: "mcp:garden" })).toMatchObject({
      status: "connected",
    });
  });

  it("keeps newer explicit check status when a slower catalog refresh resolves late", async () => {
    const f = await turnFixture();
    const gate = Promise.withResolvers<{ status: "unavailable"; detail: string }>();
    const entered = Promise.withResolvers<void>();
    let probes = 0;
    const handler = createNativeIntegrationsHandler({
      store: f.store,
      requireBot: (id) => f.store.managedBots.getManagedBot(id)!,
      env: {},
      probeMcp: async () => {
        if (++probes === 2) {
          entered.resolve();
          return gate.promise;
        }
        return { status: "connected", detail: "ready" };
      },
    });
    const who = { profile: f.bot.id, canManageHousehold: true };
    const mcp = {
      name: "garden",
      url: "https://fake.invalid/mcp",
      auth: "none" as const,
      scope: "bot" as const,
    };
    await handler.handle({ ...who, operation: "add_mcp", mcp });
    const delayed = handler.handle({ ...who, operation: "list", refresh: true });
    await entered.promise;
    const explicit = await handler.handle({ ...who, operation: "check", id: "mcp:garden" });
    expect((explicit as { status: string }).status).toBe("connected");
    gate.resolve({ status: "unavailable", detail: "old failure" });
    await delayed;
    const catalog = (await handler.handle({ ...who, operation: "list" })) as {
      connections: { id: string; status: string }[];
    };
    expect(catalog.connections.find((c) => c.id === "mcp:garden")?.status).toBe("connected");
  });
});

describe("RT-14 terminal output draining between exit and close", () => {
  it("delivers final stdout frame emitted after exit before emitting exit", () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const terminals = new TerminalAttachments();
    const terminal = terminals.start({ userId: "one", session: "abc" }, child as never, true);
    const events: string[] = [];
    terminal.attach({
      output: (t) => events.push(t),
      exit: () => events.push("exit"),
      error: (e) => {
        throw new Error(e);
      },
      fail: () => {
        throw new Error("unexpected fail");
      },
      replaced: () => {
        throw new Error("unexpected replace");
      },
    });
    child.emit("exit", 0);
    child.stdout.end('{"type":"output","data":"done"}\n');
    child.emit("close", 0);
    expect(events).toEqual(["done", "exit"]);
  });

  it("emits exactly one exit after grace period if close never fires", async () => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const terminals = new TerminalAttachments();
    const terminal = terminals.start({ userId: "one", session: "abc" }, child as never, true);
    let exits = 0;
    terminal.attach({
      output: () => {},
      exit: () => {
        exits += 1;
      },
      error: () => {},
      fail: () => {},
      replaced: () => {},
    });
    child.emit("exit", 0);
    expect(exits).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(exits).toBe(1);
    child.emit("close", 0);
    expect(exits).toBe(1);
  });
});

describe("RT-16 provider overview parallelization", () => {
  it("overlaps account status checks with driver probes", async () => {
    const f = await turnFixture();
    const clock = vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const start = Date.now();
    const trace: string[] = [];
    const driver: HarnessDriver = f.driver;
    driver.auth = {
      status: async () => {
        trace.push(`check ${Date.now() - start}`);
        await new Promise((r) => setTimeout(r, 500));
        return { state: "connected" };
      },
    };
    f.driver.probe = async () => {
      trace.push(`probe ${Date.now() - start}`);
      await new Promise((r) => setTimeout(r, 500));
      return { available: true };
    };
    const service = createProviderAccounts({
      store: f.store,
      drivers: { codex: f.driver },
      workspaceRoot: join(tmpdir(), "rt16-unused"),
    });
    try {
      const listing = service
        .listOverview({ userId: "sam", canManageHousehold: false }, { refresh: true })
        .then((v) => {
          trace.push(`done ${Date.now() - start}`);
          return v;
        });
      await clock.advanceTimersByTimeAsync(1100);
      await listing;
      expect(trace).toEqual(["check 0", "probe 0", "done 500"]);
    } finally {
      await service.close();
    }
  });
});
