import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { Store } from "../src/server/store.js";
import { createNativeVaultService } from "../src/server/harness/native-vault.js";
import { createNativeComputerService } from "../src/server/harness/native-computer.js";
import { botCapability } from "../src/app/harness.js";
import { usesComputer } from "../src/components/ComputerHandoffCard.js";
import { pinnedShortcutBots } from "../src/app/palette.js";
import { initialPanel } from "../src/app/view.js";
import { destinationOf } from "../src/app/worker-opens.js";
import { ownPrompts } from "../src/app/prompt-recall.js";
import { LARGE_PASTE_BYTES, largePasteFile } from "../src/app/large-paste.js";
import type { ManagedBotRecord } from "../src/shared/harness.js";
import type { IntegrationRequest } from "../src/shared/integrations.js";
import type { GroupRequest, GroupResponse } from "../src/shared/collaboration.js";
import { defaultPreferences, type Bootstrap, type Bot } from "../src/shared/types.js";
import { fakeRuntime, signIn } from "./helpers/server.js";
import { fakeDesktop } from "./helpers/fake-desktop.js";

const origin = "https://app.example.invalid";
const apps: Awaited<ReturnType<typeof createApp>>["app"][] = [];
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.unstubAllGlobals();
});

describe("UX improvement helpers", () => {
  it("resolves per-bot capabilities with fallback to bootstrap and safe default", () => {
    const boot = {
      capabilities: {
        steering: { supported: true },
        chat: { supported: true },
      },
    } as unknown as Bootstrap;
    const bot = {
      capabilities: {
        steering: { supported: false, reason: "Pi queues turns" },
        queueManagement: { supported: true },
      },
    } as unknown as Bot;
    expect(botCapability(boot, bot, "steering")).toEqual({
      supported: false,
      reason: "Pi queues turns",
    });
    expect(botCapability(boot, bot, "queueManagement")).toEqual({ supported: true });
    expect(botCapability(boot, bot, "chat")).toEqual({ supported: true });
    expect(botCapability(boot, undefined, "queueManagement")).toEqual({ supported: false });
  });

  it("matches computer and browser tools with and without MCP prefixes", () => {
    expect(usesComputer("computer_use")).toBe(true);
    expect(usesComputer("computer_click")).toBe(true);
    expect(usesComputer("browser_navigate")).toBe(true);
    expect(usesComputer("mcp__computer__computer_screenshot")).toBe(true);
    expect(usesComputer("wildbots:browser_click")).toBe(true);
    expect(usesComputer("file_read")).toBe(false);
    expect(usesComputer("web_search")).toBe(false);
    expect(usesComputer(undefined)).toBe(false);
  });

  it("orders pinnedShortcutBots with main assistant first even when absent from favorites and excludes nested channels", () => {
    const bots = [
      { id: "a", name: "Alpha", shared: false, ownerId: "u1", model: "m", activity: "idle" },
      { id: "b", name: "Beta", shared: true, model: "m", activity: "idle" },
      { id: "c", name: "Gamma", shared: true, model: "m", activity: "idle" },
      { id: "t", name: "#Taxes", shared: false, ownerId: "u1", model: "m", activity: "idle" },
    ] as Bot[];
    const prefs = { ...defaultPreferences, mainBotId: "a", favorites: ["c", "a", "b"] };
    expect(pinnedShortcutBots(prefs, bots).map((b) => b.id)).toEqual(["a", "c", "b"]);
    // Main still takes slot 1 (Cmd+1) even when not in favorites.
    const notInFavorites = { ...defaultPreferences, mainBotId: "a", favorites: ["c", "b"] };
    expect(pinnedShortcutBots(notInFavorites, bots).map((b) => b.id)).toEqual(["a", "c", "b"]);
    // Nested topic channels of the main assistant are excluded when channels are passed.
    const withChannel = { ...defaultPreferences, mainBotId: "a", favorites: ["t", "c"] };
    const channels = [
      {
        botId: "t",
        parentBotId: "a",
        ownerId: "u1",
        topic: "Taxes",
        name: "#Taxes",
        description: "",
        createdAt: "2026-12-01T12:00:00Z",
      },
    ];
    expect(pinnedShortcutBots(withChannel, bots, channels).map((b) => b.id)).toEqual(["a", "c"]);
  });

  it("parses service worker open destinations for today, outputs, find, group, and bot", () => {
    vi.stubGlobal("location", { origin });
    expect(destinationOf("/?view=today")).toEqual({ view: "today" });
    expect(destinationOf("/?view=outputs")).toEqual({ view: "outputs" });
    expect(destinationOf("/?view=find")).toEqual({ view: "find" });
    // A reconnect notification opens the model accounts.
    expect(destinationOf("/?view=accounts")).toEqual({ view: "accounts" });
    vi.stubGlobal("location", { origin, search: "?view=accounts" });
    expect(initialPanel()).toEqual({ kind: "preferences", destination: { kind: "accounts" } });
    vi.stubGlobal("location", { origin });
    expect(destinationOf("/?view=group&room=room-42")).toEqual({
      view: "group",
      roomId: "room-42",
    });
    expect(destinationOf("/?bot=ranch&routine=rt-1")).toEqual({
      botId: "ranch",
      routineId: "rt-1",
      messageId: undefined,
    });
  });

  it("recalls unattributed user prompts on private assistants and ownRows", () => {
    const messages = [
      { id: "m1", role: "user" as const, text: "First question" },
      { id: "m2", role: "assistant" as const, text: "Answer" },
      { id: "m3", role: "user" as const, text: "Second question" },
    ];
    expect(ownPrompts(messages, "u1")).toEqual([]);
    expect(ownPrompts(messages, "u1", { privateAssistant: true })).toEqual([
      "Second question",
      "First question",
    ]);
    expect(ownPrompts(messages, "u1", { ownRows: new Set(["m3"]) })).toEqual(["Second question"]);
  });

  it("deduplicates pasted text attachment filenames against existing draft files", () => {
    const big = "x".repeat(LARGE_PASTE_BYTES + 10);
    expect(largePasteFile(big, ["Pasted text.txt"])?.name).toBe("Pasted text (2).txt");
    expect(largePasteFile(big, ["Pasted text.txt", "Pasted text (2).txt"])?.name).toBe(
      "Pasted text (3).txt",
    );
  });
});

describe("UX improvement server routes and services", () => {
  it("returns pending confirmations in GET /api/bots/:id/conversation and channels in GET /api/bootstrap", async () => {
    const config = loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "admin@example.invalid",
    });
    const runtime = fakeRuntime({
      close: async () => {},
      status: async () => ({ connected: true }),
      capabilities: async () =>
        ({
          avatarMetadata: { supported: false },
          chat: { supported: true },
        }) as never,
      listBots: async () => [
        {
          id: "main-bot",
          name: "Main",
          shared: false,
          ownerId: "admin",
          model: "test",
          activity: "idle",
        },
        {
          id: "main-bot-taxes",
          name: "Taxes",
          shared: false,
          ownerId: "admin",
          model: "test",
          activity: "idle",
        },
      ],
      conversation: async () => ({
        botId: "main-bot",
        sessionId: "s1",
        messages: [],
        approvals: [],
        files: [],
        activity: { state: "idle" },
      }),
    });
    const { app, store } = await createApp(config, runtime, { background: false });
    apps.push(app);
    const admin = signIn(store, origin, "admin");
    store.presentations.savePresentation("main-bot", { shared: false, ownerId: "admin" });
    store.presentations.savePresentation("main-bot-taxes", { shared: false, ownerId: "admin" });
    store.personalState.savePreferences("admin", { ...defaultPreferences, mainBotId: "main-bot" });
    store.confirmations.createPending({
      botId: "main-bot",
      kind: "send_email",
      title: "Send invoice",
      summary: "Email the monthly invoice to vendor",
    });
    store.channels.register({
      botId: "main-bot-taxes",
      parentBotId: "main-bot",
      ownerId: "admin",
      topic: "Taxes",
    });

    const conv = await app.inject({
      method: "GET",
      url: "/api/bots/main-bot/conversation",
      headers: admin,
    });
    expect(conv.statusCode).toBe(200);
    expect(conv.json().confirmations).toHaveLength(1);
    expect(conv.json().confirmations[0].title).toBe("Send invoice");

    const boot = await app.inject({
      method: "GET",
      url: "/api/bootstrap",
      headers: admin,
    });
    expect(boot.statusCode).toBe(200);
    expect(boot.json().channels).toHaveLength(1);
    expect(boot.json().channels[0].topic).toBe("Taxes");
  });

  it("supports PATCH and DELETE /api/groups/:roomId and wakes assigned bots on POST /api/tasks with notify", async () => {
    const config = loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "admin@example.invalid",
    });
    const groupRequest = vi.fn(async (req: GroupRequest): Promise<GroupResponse> => {
      if (req.operation === "state") {
        return {
          room: {
            room_id: req.roomId,
            name: "Old",
            members: [
              { member_id: "ranch", profile: "ranch", display_name: "Ranch" },
              { member_id: "kitchen", profile: "kitchen", display_name: "Kitchen" },
            ],
            status: "active",
            max_rounds: 4,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          canSend: true,
        } as unknown as GroupResponse;
      }
      if (req.operation === "update") {
        return {
          room: {
            room_id: req.roomId,
            name: req.name ?? "Renamed",
            members: [],
            status: "active",
            max_rounds: req.maxRounds ?? 4,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        } as unknown as GroupResponse;
      }
      if (req.operation === "archive") {
        return { archived: true as const };
      }
      return { supported: true, rooms: [], canSend: true } as unknown as GroupResponse;
    });
    const submit = vi.fn(async () => ({
      accepted: true,
      sessionId: "s1",
      requestId: "req-1",
      status: "accepted" as const,
    }));
    const runtime = fakeRuntime({
      close: async () => {},
      groupRequest,
      submit,
      listBots: async () => [
        { id: "ranch", name: "Ranch", shared: true, model: "test", activity: "idle" },
        { id: "kitchen", name: "Kitchen", shared: true, model: "test", activity: "idle" },
      ],
    });
    const { app, store } = await createApp(config, runtime, { background: false });
    apps.push(app);
    const admin = signIn(store, origin, "admin");

    const patchRes = await app.inject({
      method: "PATCH",
      url: "/api/groups/room-1",
      headers: admin,
      payload: { requestId: randomUUID(), name: "Renamed", maxRounds: 6 },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(groupRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "update",
        roomId: "room-1",
        name: "Renamed",
        maxRounds: 6,
      }),
    );

    const delRes = await app.inject({
      method: "DELETE",
      url: "/api/groups/room-1",
      headers: admin,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ archived: true });

    const taskRes = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: admin,
      payload: { botId: "ranch", title: "Check fence", notify: true },
    });
    expect(taskRes.statusCode).toBe(200);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("allows personal-bot owners to manage bot/owner integrations while restricting household scope to admins", async () => {
    const config = loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "admin@example.invalid,member@example.invalid",
      INTEGRATION_ADMINS: "admin@example.invalid",
    });
    const integrationRequest = vi.fn(async (req: IntegrationRequest) =>
      req.operation === "list"
        ? { profile: req.profile, connections: [], canManage: true }
        : { kind: "connected" as const, status: "approved" as const, message: "ok" },
    );
    const runtime = fakeRuntime({
      close: async () => {},
      integrationRequest,
      listBots: async () => [
        {
          id: "my-bot",
          name: "My Bot",
          shared: false,
          ownerId: "member",
          model: "test",
          activity: "idle",
        },
        { id: "house-bot", name: "House Bot", shared: true, model: "test", activity: "idle" },
      ],
    });
    const { app, store } = await createApp(config, runtime, { background: false });
    apps.push(app);
    const member = signIn(store, origin, "member");
    store.presentations.savePresentation("my-bot", { shared: false, ownerId: "member" });

    const listRes = await app.inject({
      method: "GET",
      url: "/api/integrations?profile=my-bot",
      headers: member,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json()).toMatchObject({ canManage: true, canManageHousehold: false });

    const botWrite = await app.inject({
      method: "POST",
      url: "/api/integrations/key:openai/connect",
      headers: member,
      payload: { profile: "my-bot", fields: { apiKey: "sk-123" }, scope: "bot" },
    });
    expect(botWrite.statusCode).toBe(200);

    const householdWrite = await app.inject({
      method: "POST",
      url: "/api/integrations/key:openai/connect",
      headers: member,
      payload: { profile: "my-bot", fields: { apiKey: "sk-123" }, scope: "household" },
    });
    expect(householdWrite.statusCode).toBe(403);

    const admin = signIn(store, origin, "admin");
    const adminHouseholdWrite = await app.inject({
      method: "POST",
      url: "/api/integrations/key:openai/connect",
      headers: admin,
      payload: { profile: "house-bot", fields: { apiKey: "sk-123" }, scope: "household" },
    });
    expect(adminHouseholdWrite.statusCode).toBe(200);
  });

  it("updates saved vault logins via update_login and tracks native computer handoffs", async () => {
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

    const desktop = await fakeDesktop();
    cleanups.push(desktop.close);
    const computer = createNativeComputerService(desktop.config, {
      externalProcesses: desktop.external,
      botName: (id) => (id === "b1" ? "Bot One" : id),
    });
    const controller = new AbortController();
    const outcomePromise = computer.requestHandoff(
      { botId: "b1", sessionId: "s1", reason: "2FA prompt", whatToDo: "Enter the code" },
      controller.signal,
    );
    const listed = computer.listHandoffs("b1");
    expect(listed).toHaveLength(1);
    const handoff = listed[0]!;
    const declined = await computer.computerRequest({
      action: "handoff",
      profile: "b1",
      requestId: handoff.id,
      decision: "decline",
      epoch: handoff.computer!.epoch,
      sessionId: handoff.computer!.sessionId,
      actorId: "u1",
      actorName: "Alice",
    });
    expect(declined).toEqual({ status: "ok" });
    expect(await outcomePromise).toBe("declined");
    expect(computer.listHandoffs("b1")).toHaveLength(0);
  });
});
