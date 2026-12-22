import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { fileSigner } from "../src/server/file-signer.js";
import type {
  HarnessDriver,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
} from "../src/server/harness/driver.js";
import { createNativeComputerService } from "../src/server/harness/native-computer.js";
import { createNativeRoutinesService } from "../src/server/harness/native-routines.js";
import { createHarnessRuntime } from "../src/server/harness/runtime.js";
import { createComputerMcpTools, ComputerLeaseLock } from "../src/server/mcp/computer-tools.js";
import { PROVIDER_METHODS } from "../src/server/provider-methods.js";
import { rawDataText } from "../src/server/raw-data-text.js";
import { resolveSecretWriteScope } from "../src/server/store-secrets.js";
import { Store } from "../src/server/store.js";
import { activityActions, stateLabels } from "../src/shared/activity-sentence.js";
import type { GroupRequest, GroupResponse } from "../src/shared/collaboration.js";
import {
  NATIVE_HARNESS_KINDS,
  PROVIDER_METHOD_DEFAULTS,
  type CredentialRecord,
} from "../src/shared/harness.js";
import { IncompleteCreationError } from "../src/shared/errors.js";
import { isSilentAnswer } from "../src/shared/main-assistant.js";
import { formatModelSlugName } from "../src/shared/model-name.js";
import { resolveProviderIconKey } from "../src/shared/provider-icon.js";
import {
  defaultPreferences,
  type ActivityState,
  type Bot,
  type Routine,
} from "../src/shared/types.js";
import { capabilitiesFixture } from "./helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

const origin = "https://household.example.test";
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeConfig() {
  return loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "ada@example.invalid,sam@example.invalid",
    INTEGRATION_ADMINS: "ada@example.invalid",
  });
}

function makeFakeDriver(
  id: "codex" | "claude-code",
  options: { onOpen?: (spec: HarnessSessionSpec) => void; holdTurn?: () => Promise<void> } = {},
) {
  let opened = 0;
  const driver: HarnessDriver = {
    id,
    displayName: id === "codex" ? "Codex" : "Claude Code",
    capabilities: {
      nativeSteering: false,
      resumable: false,
      supportsMcp: false,
      supportsImages: false,
      supportsReasoning: false,
      supportsSpeed: false,
    },
    async probe() {
      return { available: true };
    },
    async listModels() {
      return [
        {
          id,
          name: driver.displayName,
          authenticated: true,
          models: [{ id: `${id}-model`, name: `${id} Model`, available: true }],
        },
      ];
    },
    async openSession(spec: HarnessSessionSpec): Promise<HarnessSession> {
      opened += 1;
      const sessionIndex = opened;
      options.onOpen?.(spec);
      let listener: ((event: HarnessEvent) => void) | undefined;
      return {
        id: `session-${id}-${sessionIndex}`,
        providerSessionId: `provider-${id}-${sessionIndex}`,
        events(fn) {
          listener = fn;
          return () => {
            listener = undefined;
          };
        },
        async startTurn(input) {
          void (async () => {
            listener?.({ type: "turn.started", turnId: input.turnId });
            if (options.holdTurn) await options.holdTurn();
            listener?.({
              type: "text.delta",
              turnId: input.turnId,
              delta: `reply-${sessionIndex}`,
            });
            listener?.({
              type: "turn.completed",
              turnId: input.turnId,
              text: `reply-${sessionIndex}`,
            });
          })();
        },
        async answerQuestion() {},
        async interrupt() {},
        async close() {},
      };
    },
  };
  return { driver, openCount: () => opened };
}

describe("audit invariants and single-source regressions", () => {
  it("refuses PATCH /api/groups/:roomId when removing a private assistant would leak a private routine", async () => {
    let roomMembers = [
      {
        member_id: "private-a",
        profile: "private-a",
        handle: "private-a",
        display_name: "Private A",
      },
      { member_id: "shared-1", profile: "shared-1", handle: "shared-1", display_name: "Shared 1" },
    ];
    const botsList: Bot[] = [
      {
        id: "private-a",
        name: "Private A",
        model: "m",
        shared: false,
        ownerId: "ada",
        activity: "idle",
      },
      { id: "shared-1", name: "Shared 1", model: "m", shared: true, activity: "idle" },
      { id: "shared-2", name: "Shared 2", model: "m", shared: true, activity: "idle" },
    ];
    const privateRoutine: Routine = {
      id: "routine-priv",
      botId: "private-a",
      name: "Private Check",
      prompt: "Check private notes",
      schedule: "0 8 * * *",
      enabled: true,
      recipientIds: [],
      roomIds: ["room-1"],
    };
    const updateCalls: GroupRequest[] = [];
    const runtime = fakeRuntime({
      close: async () => {},
      listBots: async () => botsList,
      routines: async () => [privateRoutine],
      groupRequest: async (req: GroupRequest): Promise<GroupResponse> => {
        if (req.operation === "list") {
          return {
            supported: true,
            routineDelivery: true,
            canSend: true,
            rooms: [{ room_id: "room-1", name: "Private Room", members: roomMembers }],
          } as unknown as GroupResponse;
        }
        if (req.operation === "state") {
          return {
            room: { room_id: "room-1", name: "Private Room", members: roomMembers },
            canSend: true,
          } as unknown as GroupResponse;
        }
        if (req.operation === "log") {
          return { events: [], has_more: false } as unknown as GroupResponse;
        }
        if (req.operation === "update") {
          updateCalls.push(req);
          if (req.members) roomMembers = req.members as typeof roomMembers;
          return {
            room: { room_id: "room-1", name: "Private Room", members: roomMembers },
          } as unknown as GroupResponse;
        }
        return { supported: true, rooms: [] } as unknown as GroupResponse;
      },
    });
    const built = await createApp(makeConfig(), runtime);
    cleanups.push(() => built.app.close());
    built.store.presentations.savePresentation("private-a", { shared: false, ownerId: "ada" });
    built.store.presentations.savePresentation("shared-1", { shared: true });
    built.store.presentations.savePresentation("shared-2", { shared: true });
    const ada = signIn(built.store, origin, "ada");
    const sam = signIn(built.store, origin, "sam");

    const patch = await built.app.inject({
      method: "PATCH",
      url: "/api/groups/room-1",
      headers: ada,
      payload: { requestId: randomUUID(), botIds: ["shared-1", "shared-2"] },
    });
    expect(patch.statusCode).toBe(409);
    expect(patch.json()).toMatchObject({ code: "routine_rooms" });
    const confirmed = await built.app.inject({
      method: "PATCH",
      url: "/api/groups/room-1",
      headers: ada,
      payload: {
        requestId: randomUUID(),
        botIds: ["shared-1", "shared-2"],
        rosterReview: {
          currentBotIds: ["private-a", "shared-1"],
          proposedBotIds: ["shared-1", "shared-2"],
          currentAudience: "private",
          proposedAudience: "household",
          shareConversation: true,
        },
      },
    });
    expect(confirmed.statusCode).toBe(409);
    expect(confirmed.json().code).toBe("routine_rooms");
    expect(updateCalls).toHaveLength(0);

    // Member B still cannot read the room log.
    const samLog = await built.app.inject({
      method: "GET",
      url: "/api/groups/room-1/log",
      headers: sam,
    });
    expect(samLog.statusCode).toBe(404);
  });

  it("suppresses all silent routine answers and blocks leaking group deliveries in native-routines", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
    store.managedBots.upsertCredential({
      id: "hh-key",
      label: "Household key",
      vendor: "openai",
      kind: "api_key",
      allowedHarnesses: ["codex"],
      envVar: "OPENAI_API_KEY",
    });
    const makeBot = (id: string, shared: boolean, ownerId = "") =>
      store.managedBots.upsertManagedBot({
        id,
        name: id,
        description: "",
        instructions: "",
        harness: "codex",
        model: "m",
        provider: "openai",
        reasoning: "",
        speed: "",
        ownerId,
        ownerOsUser: "",
        shared,
        credentialId: "hh-key",
        enabledTools: [],
        enabledSkills: [],
        enabledMcpServers: [],
      });
    makeBot("priv", false, "ada");
    makeBot("shared-a", true);
    makeBot("shared-b", true);
    store.presentations.savePresentation("priv", { shared: false, ownerId: "ada" });
    store.presentations.savePresentation("shared-a", { shared: true });
    store.presentations.savePresentation("shared-b", { shared: true });

    const room = store.nativeGroups.createRoom({
      name: "Household Room",
      leadBotId: "shared-a",
      memberBotIds: ["shared-a", "shared-b"],
      createdBy: "ada",
    });

    const delivered: Array<{ roomId: string; text: string }> = [];
    let nextOutput = "";
    const service = createNativeRoutinesService({
      store,
      runtimeId: "native",
      assertOpen: () => {},
      getBot: (id) => store.managedBots.getManagedBot(id),
      requireBot: (id) => store.managedBots.getManagedBot(id)!,
      cwdFor: async () => tmpdir(),
      effectiveOsUserFor: () => undefined,
      mergedEnvFor: () => undefined,
      redactText: (_id, text) => text,
      runOneShotPrompt: async () => nextOutput,
      deliverToGroup: (roomId, input) => delivered.push({ roomId, text: input.text }),
      onDelivered: () => {},
    });
    cleanups.push(() => service.stop());

    const routine = await service.saveRoutine({
      botId: "priv",
      name: "Daily check",
      prompt: "Check items",
      schedule: "every 1h",
      enabled: true,
      recipientIds: [],
      roomIds: [room.id],
    });

    for (const silent of [
      "[SILENT] Nothing to report",
      "SILENT",
      "NO_REPLY",
      "All clear.\n[SILENT]",
      "`[SILENT]`",
    ]) {
      expect(isSilentAnswer(silent)).toBe(true);
      nextOutput = silent;
      const run = await service.runNow(routine.id);
      expect(run?.status).toBe("completed");
      expect(run?.delivered).toBe(false);
    }
    expect(store.transcripts.listPage("priv", { limit: 20 }).messages).toHaveLength(0);
    expect(delivered).toHaveLength(0);

    // A non-silent answer still appends to the bot's private transcript but refuses to deliver
    // into a room visible to other household members.
    nextOutput = "Private update for Ada";
    const run = await service.runNow(routine.id);
    expect(run?.status).toBe("completed");
    expect(store.transcripts.listPage("priv", { limit: 20 }).messages).toHaveLength(1);
    expect(delivered).toHaveLength(0);
  });

  it("clears ownerId on sharing, drops personal API key cleanly, heals legacy rows, and redacts personal credentials across endpoints", async () => {
    const dir = await mkdtemp(join(tmpdir(), "audit-runtime-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "app.sqlite");
    const store = new Store(dbPath);
    let storeClosedByApp = false;
    cleanups.push(() => {
      if (!storeClosedByApp) store.close();
    });

    const codex = makeFakeDriver("codex");
    const claude = makeFakeDriver("claude-code");
    const runtime = createHarnessRuntime({
      store,
      files: fileSigner(store.files.fileKeys()),
      workspaceRoot: join(dir, "ws"),
      drivers: { codex: codex.driver, "claude-code": claude.driver },
      probeTtlMs: 60_000,
    });
    cleanups.push(() => runtime.close());

    const adaCodexSub: CredentialRecord = {
      id: "ada-codex",
      label: "ada@example.net",
      accountLabel: "ada@example.net",
      vendor: "openai",
      kind: "subscription",
      source: "cli_login",
      ownerId: "ada",
      allowedHarnesses: ["codex"],
      createdAt: 1,
      updatedAt: 1,
    };
    const adaClaudeKey: CredentialRecord = {
      id: "ada-claude-key",
      label: "Ada Claude key",
      vendor: "anthropic",
      kind: "api_key",
      source: "host_env",
      ownerId: "ada",
      envVar: "ANTHROPIC_API_KEY",
      allowedHarnesses: ["claude-code"],
      createdAt: 1,
      updatedAt: 1,
    };
    const hhClaudeKey: CredentialRecord = {
      id: "hh-claude-key",
      label: "Household Claude key",
      vendor: "anthropic",
      kind: "api_key",
      source: "host_env",
      envVar: "ANTHROPIC_API_KEY",
      allowedHarnesses: ["claude-code"],
      createdAt: 1,
      updatedAt: 1,
    };
    store.managedBots.upsertCredential(adaCodexSub);
    store.managedBots.upsertCredential(adaClaudeKey);
    store.managedBots.upsertCredential(hhClaudeKey);

    const helper = await runtime.saveBot({
      name: "Helper",
      instructions: "Help",
      harness: "claude-code",
      model: "claude-code-model",
      shared: false,
      ownerId: "ada",
      credentialId: "ada-claude-key",
    });
    expect(store.managedBots.getManagedBot(helper.id)?.ownerId).toBe("ada");

    // Sharing clears ownerId and auto-switches off Ada's personal API key onto the household key.
    await runtime.saveBot(
      {
        name: "Helper",
        instructions: "Help",
        harness: "claude-code",
        model: "claude-code-model",
        shared: true,
      },
      helper.id,
    );
    const sharedRecord = store.managedBots.getManagedBot(helper.id)!;
    expect(sharedRecord.shared).toBe(true);
    expect(sharedRecord.ownerId).toBe("");
    expect(sharedRecord.credentialId).toBe("hh-claude-key");

    // Switching the shared bot to codex without credentialId must NOT hijack Ada's personal subscription.
    await expect(
      runtime.saveBot(
        {
          name: "Helper",
          instructions: "Help",
          harness: "codex",
          model: "codex-model",
          shared: true,
        },
        helper.id,
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "credential_required" });

    // Explicitly attaching Ada's subscription to a shared bot redacts Ada's email & credentialId for Sam on all endpoints.
    const family = await runtime.saveBot({
      name: "Family",
      instructions: "Family",
      harness: "codex",
      model: "codex-model",
      shared: true,
      credentialId: "ada-codex",
    });

    const samMenu = await runtime.modelOptions(family.id, { scope: "all", userId: "sam" });
    expect(samMenu.credentialId).toBeUndefined();
    expect(JSON.stringify(samMenu)).not.toContain("ada@example.net");
    expect(JSON.stringify(samMenu)).not.toContain("ada-codex");

    // Direct call with no viewerId on a shared bot also fails closed.
    const anonymousMenu = await runtime.modelOptions(family.id);
    expect(anonymousMenu.credentialId).toBeUndefined();
    expect(JSON.stringify(anonymousMenu)).not.toContain("ada@example.net");

    // Through real Fastify routes, Sam sees neither Ada's email nor credentialId on /api/models or /api/bots/:id.
    const built = await createApp(makeConfig(), runtime, { store });
    storeClosedByApp = true;
    cleanups.push(() => built.app.close());
    const adaHeaders = signIn(built.store, origin, "ada");
    const samHeaders = signIn(built.store, origin, "sam");

    for (const url of [
      `/api/models?botId=${family.id}`,
      `/api/models?botId=${family.id}&scope=all`,
      `/api/bots/${family.id}`,
      `/api/bots`,
    ]) {
      const samRes = await built.app.inject({ url, headers: samHeaders });
      expect(samRes.statusCode, url).toBe(200);
      expect(samRes.body, url).not.toContain("ada@example.net");
      expect(samRes.body, url).not.toContain("ada-codex");
    }
    const adaBot = await built.app.inject({ url: `/api/bots/${family.id}`, headers: adaHeaders });
    expect(adaBot.statusCode).toBe(200);
    expect(adaBot.json()).toMatchObject({
      credential: { id: "ada-codex", label: "ada@example.net" },
    });

    // Startup migration heals any legacy row with shared=1 and non-empty owner_id.
    store.db.prepare("UPDATE managed_bots SET owner_id='stale-ada' WHERE id=?").run(helper.id);
    const reopened = new Store(dbPath);
    try {
      expect(reopened.managedBots.getManagedBot(helper.id)?.ownerId).toBe("");
    } finally {
      reopened.close();
    }
  });

  it("releases shared desktop human control on display WS close and hides URL/title from computer_status while human controls", async () => {
    const tcp = createTcpServer((socket) => {
      socket.on("error", () => {});
      socket.write(Buffer.from("RFB 003.008\n"));
    });
    tcp.listen(0, "127.0.0.1");
    await once(tcp, "listening");
    const vncPort = (tcp.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => tcp.close(() => resolve())));

    const cdpCommands: string[] = [];
    const wss = new WebSocketServer({ noServer: true });
    const http = createHttpServer((req, res) => {
      const port = (http.address() as AddressInfo).port;
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/json/version") res.end(JSON.stringify({ Browser: "FakeChrome/1.0" }));
      else if (req.url === "/json/list") {
        res.end(
          JSON.stringify([
            {
              id: "page-1",
              type: "page",
              url: "https://bank.example.test/oauth?token=secret",
              title: "Private Bank",
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/page-1`,
            },
          ]),
        );
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    http.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (raw) => {
          const msg = JSON.parse(rawDataText(raw)) as { id: number; method: string };
          cdpCommands.push(msg.method);
          if (msg.method === "Runtime.evaluate") {
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: {
                  result: {
                    value: JSON.stringify({
                      url: "https://bank.example.test/oauth?token=secret",
                      title: "Private Bank",
                    }),
                  },
                },
              }),
            );
          } else {
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
          }
        });
      });
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const cdpPort = (http.address() as AddressInfo).port;
    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    });

    const service = createNativeComputerService(
      {
        display: ":99",
        vncPort,
        cdpPort,
        stateDirectory: tmpdir(),
        geometry: "1280x720",
      },
      { externalProcesses: true, disconnectGraceMs: 40 },
    );
    cleanups.push(() => service.close());

    const tools = createComputerMcpTools({
      backend: service.backend,
      lock: new ComputerLeaseLock(),
    });
    const ctx = {
      botId: "alpha",
      ownerId: "ada",
      shared: false,
      scheduled: false,
      sessionKey: "s",
    };

    // Open two bridges for the same viewer and take control.
    const attachment = {
      ticket: "t",
      path: "/api/display/ws",
      viewerId: "viewer_1234567890abcdef",
    };
    const bridge1 = service.connectComputerDisplay(attachment);
    const bridge2 = service.connectComputerDisplay(attachment);
    await once(bridge1, "open");
    await once(bridge2, "open");

    await service.computerRequest({
      action: "take",
      actorId: "ada",
      actorName: "Ada",
      viewerId: attachment.viewerId,
    });

    // While human holds control, computer_status must NOT evaluate CDP or leak URL/title.
    cdpCommands.length = 0;
    const statusResult = await tools.callTool(ctx, "computer_status", {});
    expect(statusResult.isError).toBeUndefined();
    expect(statusResult.structuredContent).not.toHaveProperty("url");
    expect(statusResult.structuredContent).not.toHaveProperty("title");
    expect(cdpCommands).not.toContain("Runtime.evaluate");

    // Closing only bridge1 keeps human control active because bridge2 is still open.
    bridge1.close(1011);
    await once(bridge1, "close");
    expect(await service.computerRequest({ action: "status", actorId: "ada" })).toMatchObject({
      control: { kind: "human", name: "Ada" },
    });

    // Closing the last bridge with normal close code 1000 releases control immediately.
    bridge2.close(1000);
    await once(bridge2, "close");
    expect(await service.computerRequest({ action: "status", actorId: "ada" })).toMatchObject({
      control: { kind: "idle" },
    });

    // Abnormal close (1011) of the last bridge releases control after disconnectGraceMs.
    const bridge3 = service.connectComputerDisplay(attachment);
    await once(bridge3, "open");
    await service.computerRequest({
      action: "take",
      actorId: "ada",
      actorName: "Ada",
      viewerId: attachment.viewerId,
    });
    bridge3.close(1011);
    await once(bridge3, "close");
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(await service.computerRequest({ action: "status", actorId: "ada" })).toMatchObject({
      control: { kind: "idle" },
    });
  });

  it("rotates active CLI-login sessions on next turn and retires idle group sessions on retireCredentialSessions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "audit-retire-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = new Store(join(dir, "app.sqlite"));
    cleanups.push(() => store.close());

    let releaseFirstTurn: (() => void) | undefined;
    let firstTurnStarted: (() => void) | undefined;
    const firstTurnRunning = new Promise<void>((resolve) => {
      firstTurnStarted = resolve;
    });
    let turnNumber = 0;
    const codex = makeFakeDriver("codex", {
      holdTurn: async () => {
        turnNumber += 1;
        if (turnNumber === 1) {
          firstTurnStarted?.();
          await new Promise<void>((resolve) => {
            releaseFirstTurn = resolve;
          });
        }
      },
    });
    const runtime = createHarnessRuntime({
      store,
      files: fileSigner(store.files.fileKeys()),
      workspaceRoot: join(dir, "ws"),
      drivers: { codex: codex.driver },
      probeTtlMs: 60_000,
    });
    cleanups.push(() => runtime.close());

    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
    store.managedBots.upsertCredential({
      id: "ada-codex",
      label: "Ada Codex",
      vendor: "openai",
      kind: "subscription",
      source: "cli_login",
      ownerId: "ada",
      allowedHarnesses: ["codex"],
      createdAt: 1,
      updatedAt: 1,
    });
    const bot = await runtime.saveBot({
      name: "Coder",
      instructions: "Code",
      harness: "codex",
      model: "codex-model",
      shared: false,
      ownerId: "ada",
      credentialId: "ada-codex",
    });

    // Start turn 1 and retire credentials while turn 1 is still active.
    await runtime.submit({
      botId: bot.id,
      requestId: randomUUID(),
      text: "turn 1",
      attachments: [],
      senderId: "ada",
    });
    await firstTurnRunning;
    expect(codex.openCount()).toBe(1);
    await runtime.retireCredentialSessions("ada-codex");
    releaseFirstTurn?.();

    // Wait for turn 1 to complete, then submit turn 2: it MUST open a fresh session (openCount -> 2).
    const waitForReplies = async (expectedCount: number) => {
      for (let i = 0; i < 100; i++) {
        const msgs = store.transcripts.listPage(bot.id, { limit: 20 }).messages;
        if (msgs.filter((m) => m.role === "assistant").length >= expectedCount) return msgs;
        await new Promise((r) => setTimeout(r, 15));
      }
      return store.transcripts.listPage(bot.id, { limit: 20 }).messages;
    };
    await waitForReplies(1);
    await runtime.submit({
      botId: bot.id,
      requestId: randomUUID(),
      text: "turn 2",
      attachments: [],
      senderId: "ada",
    });
    const replies = await waitForReplies(2);
    expect(codex.openCount()).toBe(2);
    expect(replies.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual([
      "reply-1",
      "reply-2",
    ]);

    // Unknown or deleting source bots must fail closed on bot-to-bot handoff delivery.
    await expect(
      runtime.deliverBotMessage({
        sourceBotId: "deleted-bot",
        targetBotId: bot.id,
        message: "hello",
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: "assistant_not_found" });
  });

  it("saves bot_presentation as private before runtime.saveBot, copies avatar, and blocks name collisions on POST /api/channels", async () => {
    let presentationInsideSaveBot: { shared?: boolean; ownerId?: string } | undefined;
    let storeRef!: Store;
    const customAvatar = {
      mode: "geometric" as const,
      shape: "hex" as const,
      color: "#1084FE",
      eyes: "oval" as const,
      accessory: "none" as const,
    };
    const runtime = fakeRuntime({
      close: async () => {},
      listBots: async () => [
        { id: "sage", name: "Sage", model: "m", shared: false, ownerId: "ada", activity: "idle" },
        { id: "taken", name: "Taken", model: "m", shared: false, ownerId: "sam", activity: "idle" },
      ],
      botDetail: async () => ({
        id: "sage",
        name: "Sage",
        model: "m",
        provider: "openai",
        harness: "codex",
        shared: false,
        ownerId: "ada",
        activity: "idle",
      }),
      saveBot: async (input) => {
        presentationInsideSaveBot = storeRef.presentations.presentation("medical");
        return {
          id: "medical",
          name: input.name,
          description: input.description,
          model: input.model,
          shared: false,
          ownerId: "ada",
          activity: "idle",
        };
      },
    });
    const built = await createApp(makeConfig(), runtime);
    storeRef = built.store;
    cleanups.push(() => built.app.close());

    const ada = signIn(built.store, origin, "ada");
    built.store.presentations.savePresentation("sage", {
      shared: false,
      ownerId: "ada",
      avatar: customAvatar,
    });
    built.store.presentations.savePresentation("taken", { shared: false, ownerId: "sam" });
    built.store.personalState.savePreferences("ada", { ...defaultPreferences, mainBotId: "sage" });

    // Colliding with another member's assistant returns 409 without touching their presentation.
    const collision = await built.app.inject({
      method: "POST",
      url: "/api/channels",
      headers: ada,
      payload: { topic: "taken" },
    });
    expect(collision.statusCode).toBe(409);
    expect(built.store.presentations.presentation("taken")).toEqual({
      shared: false,
      ownerId: "sam",
    });

    const res = await built.app.inject({
      method: "POST",
      url: "/api/channels",
      headers: ada,
      payload: { topic: "medical" },
    });
    expect(res.statusCode).toBe(200);
    expect(presentationInsideSaveBot).toEqual({ shared: false, ownerId: "ada" });
    expect(built.store.presentations.presentation("medical")).toEqual({
      shared: false,
      ownerId: "ada",
      avatar: customAvatar,
    });
    expect(res.json().bot.avatar).toEqual(customAvatar);
  });

  it("blocks cross-member personal credentialId hijacking and probing on POST /bots, PATCH /bots/:id, and GET /models", async () => {
    const dir = await mkdtemp(join(tmpdir(), "audit-cred-select-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = new Store(join(dir, "app.sqlite"));
    let storeClosedByApp = false;
    cleanups.push(() => {
      if (!storeClosedByApp) store.close();
    });

    let codexListCalls = 0;
    const codex = makeFakeDriver("codex");
    const wrappedCodex: HarnessDriver = {
      ...codex.driver,
      async listModels(ctx) {
        codexListCalls += 1;
        return codex.driver.listModels(ctx);
      },
    };
    const runtime = createHarnessRuntime({
      store,
      files: fileSigner(store.files.fileKeys()),
      workspaceRoot: join(dir, "ws"),
      drivers: { codex: wrappedCodex },
      probeTtlMs: 60_000,
    });
    cleanups.push(() => runtime.close());

    const credBase = {
      vendor: "openai" as const,
      kind: "subscription" as const,
      source: "cli_login" as const,
      allowedHarnesses: ["codex" as const],
      createdAt: 1,
      updatedAt: 1,
    };
    store.managedBots.upsertCredential({
      ...credBase,
      id: "ada-personal-codex",
      label: "Ada Codex",
      accountLabel: "ada@example.net",
      ownerId: "ada",
    });
    store.managedBots.upsertCredential({
      ...credBase,
      id: "sam-personal-codex",
      label: "Sam Codex",
      accountLabel: "sam@example.net",
      ownerId: "sam",
    });
    store.managedBots.upsertCredential({
      id: "hh-codex-key",
      label: "Household Codex Key",
      vendor: "openai",
      kind: "api_key",
      source: "host_env",
      envVar: "OPENAI_API_KEY",
      allowedHarnesses: ["codex"],
      createdAt: 1,
      updatedAt: 1,
    });

    const built = await createApp(makeConfig(), runtime, { store });
    storeClosedByApp = true;
    cleanups.push(() => built.app.close());
    const ada = signIn(built.store, origin, "ada");
    const sam = signIn(built.store, origin, "sam");

    // Ada creates a shared assistant on her personal subscription.
    const createdShared = await built.app.inject({
      method: "POST",
      url: "/api/bots",
      headers: ada,
      payload: {
        name: "Family Codex",
        instructions: "Help",
        harness: "codex",
        model: "codex-model",
        shared: true,
        credentialId: "ada-personal-codex",
      },
    });
    expect(createdShared.statusCode).toBe(200);
    const familyId = createdShared.json().id as string;

    const missingMsg = "Choose a provider account that still exists.";

    // Sam cannot distinguish Ada's personal credentialId from a missing ID on POST /bots, PATCH /bots/:id, or GET /models.
    for (const credentialId of ["ada-personal-codex", "nonexistent-cred"]) {
      const post = await built.app.inject({
        method: "POST",
        url: "/api/bots",
        headers: sam,
        payload: {
          name: `Probe ${credentialId}`,
          instructions: "Help",
          harness: "codex",
          model: "codex-model",
          shared: true,
          credentialId,
        },
      });
      expect([credentialId, post.statusCode, post.json().error]).toEqual([
        credentialId,
        400,
        missingMsg,
      ]);

      const patch = await built.app.inject({
        method: "PATCH",
        url: `/api/bots/${familyId}`,
        headers: sam,
        payload: {
          name: "Family Codex",
          instructions: "Updated",
          harness: "codex",
          model: "codex-model",
          shared: true,
          credentialId,
        },
      });
      expect([credentialId, patch.statusCode, patch.json().error]).toEqual([
        credentialId,
        400,
        missingMsg,
      ]);

      codexListCalls = 0;
      const models = await built.app.inject({
        url: `/api/models?harness=codex&credentialId=${credentialId}`,
        headers: sam,
      });
      expect([credentialId, models.statusCode, models.json().error]).toEqual([
        credentialId,
        400,
        missingMsg,
      ]);
      expect(codexListCalls).toBe(0);
    }

    // When Sam edits the existing shared bot and omits credentialId, Ada's binding is preserved.
    const preserved = await built.app.inject({
      method: "PATCH",
      url: `/api/bots/${familyId}`,
      headers: sam,
      payload: {
        name: "Family Codex",
        instructions: "Updated by Sam",
        harness: "codex",
        model: "codex-model",
        shared: true,
      },
    });
    expect(preserved.statusCode).toBe(200);
    expect(store.managedBots.getManagedBot(familyId)?.credentialId).toBe("ada-personal-codex");

    // Sam can still select his own personal credential or a household key.
    for (const credentialId of ["sam-personal-codex", "hh-codex-key"]) {
      const ok = await built.app.inject({
        url: `/api/models?harness=codex&credentialId=${credentialId}`,
        headers: sam,
      });
      expect(ok.statusCode, credentialId).toBe(200);
    }

    // Direct modelOptions call without userId on a personal credential also rejects cleanly.
    codexListCalls = 0;
    await expect(
      runtime.modelOptions(undefined, { harness: "codex", credentialId: "ada-personal-codex" }),
    ).rejects.toMatchObject({ statusCode: 400, message: missingMsg });
    expect(codexListCalls).toBe(0);
  });

  it("forwards main credentialId on POST /api/channels and shares IncompleteCreationError rollback protection", async () => {
    const savedInputs: Array<{ credentialId?: string; ownerId?: string }> = [];
    let incomplete = false;
    const customAvatar = {
      mode: "geometric" as const,
      shape: "hex" as const,
      color: "#1084FE",
      eyes: "oval" as const,
      accessory: "none" as const,
    };
    const runtime = fakeRuntime({
      close: async () => {},
      listBots: async () => [
        { id: "sage", name: "Sage", model: "m", shared: false, ownerId: "ada", activity: "idle" },
      ],
      botDetail: async () => ({
        id: "sage",
        name: "Sage",
        model: "codex-model",
        provider: "openai",
        harness: "codex",
        credential: {
          id: "ada-codex",
          label: "Ada Codex",
          source: "cli_login",
          state: "connected",
        },
        shared: false,
        ownerId: "ada",
        activity: "idle",
      }),
      saveBot: async (input) => {
        savedInputs.push({
          credentialId: input.credentialId,
          ownerId: (input as { ownerId?: string }).ownerId,
        });
        if (incomplete) {
          throw new IncompleteCreationError("Left behind profile finances", "finances");
        }
        return {
          id: "finances",
          name: input.name,
          description: input.description,
          model: input.model,
          shared: false,
          ownerId: "ada",
          activity: "idle",
        };
      },
    });
    const built = await createApp(makeConfig(), runtime);
    cleanups.push(() => built.app.close());
    const ada = signIn(built.store, origin, "ada");
    built.store.presentations.savePresentation("sage", {
      shared: false,
      ownerId: "ada",
      avatar: customAvatar,
    });
    built.store.personalState.savePreferences("ada", { ...defaultPreferences, mainBotId: "sage" });

    // IncompleteCreationError keeps the leftover channel profile private to Ada with her avatar.
    incomplete = true;
    const failed = await built.app.inject({
      method: "POST",
      url: "/api/channels",
      headers: ada,
      payload: { topic: "finances" },
    });
    expect([failed.statusCode, failed.json().code]).toEqual([502, "created_incomplete"]);
    expect(savedInputs[0]).toEqual({ credentialId: "ada-codex", ownerId: "ada" });
    expect(built.store.presentations.presentation("finances")).toEqual({
      shared: false,
      ownerId: "ada",
      avatar: customAvatar,
    });
    expect(built.store.channels.listForOwner("ada", "sage")).toHaveLength(0);

    // Succeeding creation forwards mainDetail.credential.id and ownerId.
    incomplete = false;
    built.store.forgetBot("finances");
    const ok = await built.app.inject({
      method: "POST",
      url: "/api/channels",
      headers: ada,
      payload: { topic: "finances" },
    });
    expect(ok.statusCode).toBe(200);
    expect(savedInputs[1]).toEqual({ credentialId: "ada-codex", ownerId: "ada" });
  });

  it("rejects invalid routine timezone and quiet-hours inputs at the API boundary", async () => {
    const saveRoutine = vi.fn();
    const runtime = fakeRuntime({
      close: async () => {},
      capabilities: async () => capabilitiesFixture({ routines: { supported: true } }),
      listBots: async () => [
        { id: "sage", name: "Sage", model: "m", shared: true, activity: "idle" },
      ],
      routines: async () => [],
      saveRoutine,
    });
    const built = await createApp(makeConfig(), runtime);
    cleanups.push(() => built.app.close());
    const ada = signIn(built.store, origin, "ada");

    const base = {
      botId: "sage",
      name: "Morning check",
      prompt: "Check",
      schedule: "0 8 * * *",
      enabled: true,
      recipientIds: [],
    };
    for (const bad of [
      { ...base, timezone: "Mars/Olympus" },
      { ...base, timezone: "+05:00" },
      { ...base, quietHours: { start: "99:99", end: "07:00" } },
      { ...base, quietHours: { start: "22:00", end: "22:00" } },
    ]) {
      const res = await built.app.inject({
        method: "POST",
        url: "/api/routines",
        headers: ada,
        payload: bad,
      });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(saveRoutine).not.toHaveBeenCalled();
  });

  it("enforces shared provider method defaults, secret write-scope rules, and cross-platform UI parity vectors", () => {
    // Provider method defaults cover every native harness and match server PROVIDER_METHODS.
    for (const harness of NATIVE_HARNESS_KINDS) {
      expect(PROVIDER_METHOD_DEFAULTS[harness]).toEqual({
        vendor: PROVIDER_METHODS[harness].vendor,
        sources: PROVIDER_METHODS[harness].sources,
        envVar: PROVIDER_METHODS[harness].envVar,
      });
    }
    expect(PROVIDER_METHOD_DEFAULTS.antigravity.sources).toContain("cli_login");
    expect(PROVIDER_METHOD_DEFAULTS.grok.sources).toContain("cli_login");
    expect(PROVIDER_METHOD_DEFAULTS.pi.sources).not.toContain("cli_login");

    // Shared resolveSecretWriteScope rules.
    expect(() =>
      resolveSecretWriteScope(
        { id: "shared", shared: true, ownerId: "" },
        "household",
        false,
        "Admin only",
      ),
    ).toThrow("Admin only");
    expect(() =>
      resolveSecretWriteScope(
        { id: "shared", shared: true, ownerId: "" },
        "owner",
        true,
        "Admin only",
      ),
    ).toThrow("Personal (owner) scope is only available for personal assistants.");
    expect(
      resolveSecretWriteScope(
        { id: "priv", shared: false, ownerId: "ada" },
        "owner",
        false,
        "Admin only",
      ),
    ).toEqual({ kind: "owner", id: "ada" });

    // Shared JSON parity vectors verified identically on Web/TS and iOS/XCTest.
    const vectorPath = fileURLToPath(
      new URL("../ios/AgentInterfaceTests/Vectors/ui-parity.json", import.meta.url),
    );
    const vectors = JSON.parse(readFileSync(vectorPath, "utf8")) as {
      activityStates: Array<{ state: ActivityState; label: string; action: string }>;
      modelNames: Array<{ slug: string; formatted: string }>;
      providerIcons: Array<{ provider: string | null; harness: string | null; key: string }>;
    };

    expect(vectors.activityStates.map((r) => r.state).sort()).toEqual(
      Object.keys(stateLabels).sort(),
    );
    for (const row of vectors.activityStates) {
      expect(stateLabels[row.state], row.state).toBe(row.label);
      expect(activityActions[row.state], row.state).toBe(row.action);
    }
    for (const row of vectors.modelNames) {
      expect(formatModelSlugName(row.slug), row.slug).toBe(row.formatted);
    }
    for (const row of vectors.providerIcons) {
      expect(
        resolveProviderIconKey(row.provider ?? undefined, row.harness ?? undefined),
        `${row.provider}/${row.harness}`,
      ).toBe(row.key);
    }
  });
});
