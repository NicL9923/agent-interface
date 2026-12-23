import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import { ApnsError, isDeadApnsToken } from "../src/server/apns.js";
import { hash } from "../src/server/auth.js";
import { authCredentialBody, localDevUser, secureCookie } from "../src/server/sign-in.js";
import { loadConfig } from "../src/server/config.js";
import { createDirectVoiceService } from "../src/server/direct-voice.js";
import { fileKeys, fileSigner, generateFileKey } from "../src/server/file-signer.js";
import { LiveActivities } from "../src/server/live-activity.js";
import { createMemoryMcpTools } from "../src/server/memory-learning.js";
import { BackgroundWorker, inQuietHours } from "../src/server/notifications.js";
import { fileRef, messageIdSchema } from "../src/server/schemas.js";
import { MEMORY_LIMITS } from "../src/server/store-memory.js";
import { Store } from "../src/server/store.js";
import { WidgetRefresh } from "../src/server/widget-refresh.js";
import { CHANNEL_TOPIC_MAX } from "../src/shared/channels.js";
import { CONFIRMATION_LIMITS } from "../src/shared/confirmations.js";
import { MORNING_BRIEF_ROUTINE_NAME } from "../src/shared/main-assistant.js";
import { formatCronDeliveryPrefix } from "../src/shared/routine-runs.js";
import { TASK_LIMITS } from "../src/shared/tasks.js";
import { defaultPreferences } from "../src/shared/types.js";
import { formatBytes, MAX_MIME_LENGTH } from "../src/shared/uploads.js";
import { MAX_VOICE_BYTES } from "../src/shared/voice.js";
import { botFixture, conversationFixture } from "./helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

const origin = "https://household.example.test";
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeApnsConfig() {
  const dir = mkdtempSync(join(tmpdir(), "ss-apns-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const keyFile = join(dir, "apns.p8");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
  return {
    keyId: "KEY1234567",
    teamId: "TEAM123456",
    topic: "tech.wildflowers.wildbots",
    privateKeyFile: keyFile,
    environment: "sandbox" as const,
  };
}

function makeConfig(extra: Record<string, string> = {}) {
  return loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "ada@example.invalid,sam@example.invalid",
    ...extra,
  });
}

describe("Task 1: retention and file-key rotation single-source invariants", () => {
  it("accounts for every SQLite table with a bot_id column during forgetBot", () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());

    const tables = (
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    )
      .map((row) => row.name)
      .filter((name) => !name.startsWith("transcript_fts"));

    const botIdTables = tables
      .filter((name) => {
        const cols = store.db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
        return cols.some((col) => col.name === "bot_id");
      })
      .sort();

    // Every table with bot_id must be classified: hard-deleted, soft-deleted (removed_at),
    // cascade-deleted with its source, or intentionally version-bumped.
    const hardDeleted = [
      "action_confirmations",
      "approval_attribution",
      "approval_resolutions",
      "bot_channels",
      "bot_harness_sessions",
      "bot_learning_settings",
      "bot_maintenance_cursors",
      "bot_memory_entries",
      "bot_memory_revisions",
      "bot_names",
      "bot_presentation",
      "bot_queue",
      "bot_session_summaries",
      "bot_shared_memory_prefs",
      "bot_skill_revisions",
      "bot_skills",
      "bot_visibility_periods",
      "bot_voices",
      "card_state",
      "chat_presence",
      "chat_reads",
      "draft_revisions",
      "drafts",
      "native_routine_runs",
      "native_routines",
      "native_tasks",
      "native_trial_receipts",
      "push_action_tokens",
      "read_positions",
      "retry_claims",
      "routine_profile_recipients",
      "routine_recipient_sets",
      "routine_trials",
      "submissions",
      "today_backfill",
      "today_reviewed",
      "transcript_messages",
      "transcript_sync",
      "turn_usage",
      "usage_cost_sessions",
    ];
    const softDeleted = ["check_in_jobs", "morning_brief_jobs"];
    const cascadeDeleted = [
      "run_settlements",
      "today_briefs",
      "today_cards",
      "today_pending",
      "transcript_search",
    ];
    const versionRetained = ["bot_conversation_versions"];
    // Kept for the people it names, with the assistant detached.
    const detached = ["reminders"];

    expect(botIdTables).toEqual(
      [...hardDeleted, ...softDeleted, ...cascadeDeleted, ...versionRetained, ...detached].sort(),
    );

    // Exercise real forgetBot cleanup across the newly fixed paths and verify rows are gone.
    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
    store.memory.setSharedPersonalMemoryEnabled("doomed", false);
    store.memory.setSharedPersonalMemoryEnabled("kept", false);
    store.confirmations.createPending({
      botId: "doomed",
      kind: "send_email",
      title: "Send draft",
      summary: "Send email to Bob",
    });
    store.queue.enqueue({
      botId: "doomed",
      requestId: randomUUID(),
      senderId: "ada",
      senderName: "Ada",
      text: "queued item",
    });
    store.db
      .prepare("INSERT INTO morning_brief_jobs(bot_id,job_id,user_id,created_at) VALUES(?,?,?,?)")
      .run("doomed", "job-mb", "ada", Date.now());
    store.checkIns.track({ botId: "doomed", jobId: "job-ci", userId: "ada" });
    store.db
      .prepare("INSERT INTO today_backfill(bot_id,through_seq) VALUES(?,?)")
      .run("doomed", 100);

    store.transcripts.appendMessages(
      "doomed",
      [{ id: "m1", role: "user", text: "Fence posts" }],
      "local",
    );
    const indexed = () =>
      store.db
        .prepare(
          "SELECT count(*) AS c FROM transcript_search WHERE transcript_search MATCH 'fence'",
        )
        .get();
    expect(indexed()).toEqual({ c: 1 });

    const beforeVersion = store.queue.version("doomed");
    store.forgetBot("doomed");
    expect(indexed()).toEqual({ c: 0 });

    for (const table of [
      "action_confirmations",
      "bot_shared_memory_prefs",
      "bot_queue",
      "today_backfill",
    ] as const) {
      const count = (
        store.db.prepare(`SELECT count(*) AS c FROM ${table} WHERE bot_id=?`).get("doomed") as {
          c: number;
        }
      ).c;
      expect(count, table).toBe(0);
    }
    // Other bot's shared memory pref stays intact.
    expect(store.memory.sharedPersonalMemoryEnabled("kept")).toBe(false);
    // Soft-deleted job tables keep historical rows with removed_at stamped.
    expect(
      (
        store.db
          .prepare("SELECT removed_at FROM morning_brief_jobs WHERE bot_id=?")
          .get("doomed") as { removed_at: number | null }
      ).removed_at,
    ).not.toBeNull();
    expect(store.checkIns.current().some((job) => job.botId === "doomed")).toBe(false);
    // Conversation version bumps so stale predecessor actions are rejected.
    expect(store.queue.version("doomed")).toBeGreaterThan(beforeVersion);
  });

  it("expires pending confirmation waiters/listeners and clears hiddenRoutineRuns on forgetBot", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });

    store.personalState.savePreferences("ada", {
      ...defaultPreferences,
      hiddenRoutineRuns: [
        { botId: "doomed", routineId: "r-1" },
        { botId: "other", routineId: "r-2" },
      ],
    });

    const pending = store.confirmations.createPending({
      botId: "doomed",
      kind: "delete_data",
      title: "Delete old notes",
      summary: "Remove archive",
    });
    const events: string[] = [];
    store.confirmations.onChange((item) => events.push(`${item.id}:${item.status}`));
    const waiting = store.confirmations.waitForDecision(pending.id);

    store.forgetBot("doomed");

    const settled = await waiting;
    expect(settled.id).toBe(pending.id);
    expect(settled.status).toBe("expired");
    expect(events).toContain(`${pending.id}:expired`);
    expect(store.confirmations.get(pending.id)).toBeUndefined();

    // hiddenRoutineRuns for doomed bot are removed; other bot's entries remain.
    expect(store.personalState.preferences("ada").hiddenRoutineRuns).toEqual([
      { botId: "other", routineId: "r-2" },
    ]);

    // MemorySkillsRepository.forgetBot alone also clears bot_shared_memory_prefs.
    store.memory.setSharedPersonalMemoryEnabled("direct-bot", false);
    expect(store.memory.sharedPersonalMemoryEnabled("direct-bot")).toBe(false);
    store.memory.forgetBot("direct-bot");
    expect(store.memory.sharedPersonalMemoryEnabled("direct-bot")).toBe(true);
  });

  it("accounts for every FileRef JSON table and re-signs bot_queue.files on key rotation", () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());

    // Schema guard: every table with a files or files_json column must be known.
    const tables = (
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    )
      .map((row) => row.name)
      .filter((name) => !name.startsWith("transcript_fts"));
    const fileArrayColumns: string[] = [];
    for (const name of tables) {
      const cols = store.db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
      for (const col of cols) {
        if (col.name === "files" || col.name === "files_json") {
          fileArrayColumns.push(`${name}.${col.name}`);
        }
      }
    }
    expect(fileArrayColumns.sort()).toEqual([
      "bot_queue.files",
      "native_group_messages.files_json",
      "transcript_messages.files_json",
    ]);

    const oldKey = generateFileKey();
    const newKey = generateFileKey();
    const oldSigner = fileSigner(fileKeys(oldKey, [oldKey]));
    const rotatedSigner = fileSigner(fileKeys(newKey, [oldKey, newKey]));

    const oldFile = oldSigner.signFile({
      path: "/uploads/photo.png",
      name: "photo.png",
      mime: "image/png",
      botId: "ranch",
      kind: "upload",
      version: 1,
    });
    const currentFile = rotatedSigner.signFile({
      path: "/uploads/already-new.png",
      name: "already-new.png",
      mime: "image/png",
      botId: "ranch",
      kind: "upload",
      version: 1,
    });
    expect(rotatedSigner.isCurrent(oldFile.id)).toBe(false);
    expect(rotatedSigner.isCurrent(currentFile.id)).toBe(true);

    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
    store.queue.enqueue({
      botId: "ranch",
      requestId: randomUUID(),
      senderId: "ada",
      senderName: "Ada",
      text: "Check these",
      files: [
        { id: oldFile.id, name: "photo.png", mime: "image/png", url: oldFile.url },
        { id: currentFile.id, name: "already-new.png", mime: "image/png", url: currentFile.url },
      ],
    });
    // Also insert a malformed row to ensure upgrade counts it without aborting.
    store.db
      .prepare(
        `INSERT INTO bot_queue(id,bot_id,request_id,sender_id,sender_name,text,files,position,status,priority,conversation_version,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        randomUUID(),
        "ranch",
        randomUUID(),
        "ada",
        "Ada",
        "corrupt",
        "{not-json",
        99,
        "cancelled",
        0,
        1,
        Date.now(),
        Date.now(),
      );

    const report = store.files.upgradeFileReferences(rotatedSigner);
    expect(report).toEqual({ upgraded: 1, unreadable: 1 });

    const [queued] = store.queue.list("ranch");
    expect(queued.files).toHaveLength(2);
    expect(rotatedSigner.isCurrent(queued.files[0]!.id)).toBe(true);
    expect(queued.files[0]!.url).toBe(`/api/files/${encodeURIComponent(queued.files[0]!.id)}`);
    expect(queued.files[1]!.id).toBe(currentFile.id);
  });
});

describe("Task 2: security and privacy boundaries", () => {
  it("returns identical assistant_not_found 404 for missing vs private assistant on POST /api/native/push/test and bot routes", async () => {
    const config = makeConfig();
    config.apns = makeApnsConfig();
    const runtime = fakeRuntime({
      close: async () => {},
      listBots: async () => [
        botFixture({ id: "shared", name: "Shared", shared: true }),
        // Listed in roster (passing bot-access preHandler), but missing from botDetail so
        // individual route handlers themselves must answer with assistantNotFoundError().
        botFixture({ id: "stale-ghost", name: "Stale Ghost", shared: true }),
        botFixture({ id: "secret", name: "Secret", shared: false, ownerId: "ada" }),
      ],
      botDetail: async (id) =>
        id === "shared"
          ? botFixture({ id: "shared", name: "Shared", shared: true })
          : id === "secret"
            ? botFixture({ id: "secret", name: "Secret", shared: false, ownerId: "ada" })
            : (undefined as never),
      realtimeSession: async () => ({
        clientSecret: "sec",
        expiresAt: 1,
        model: "m",
        voice: "marin",
      }),
      vaultRequest: async () => ({ logins: [], secrets: [] }) as never,
      computerRequest: async () => ({ status: "ok" }) as never,
      transcribeVoice: async () => ({ text: "hi" }),
      synthesizeVoice: async () => ({ data: Buffer.from("audio"), mime: "audio/mpeg" }),
      conversation: async () => conversationFixture({ botId: "shared", messages: [] }),
    });
    const { app, store } = await createApp(config, runtime, { background: false });
    cleanups.push(() => app.close());

    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
    store.accounts.user({ id: "sam", name: "Sam", email: "sam@example.invalid" });
    store.presentations.savePresentation("secret", { shared: false, ownerId: "ada" });

    const nativeToken = "A".repeat(43);
    store.accounts.nativeSession(hash(nativeToken), "sam", Date.now() + 600_000);
    const samNative = { authorization: `Bearer ${nativeToken}` };
    const samWeb = signIn(store, origin, "sam");

    const missingPush = await app.inject({
      method: "POST",
      url: "/api/native/push/test",
      headers: samNative,
      payload: { botId: "does-not-exist" },
    });
    const privatePush = await app.inject({
      method: "POST",
      url: "/api/native/push/test",
      headers: samNative,
      payload: { botId: "secret" },
    });
    expect(missingPush.statusCode).toBe(404);
    expect(privatePush.statusCode).toBe(404);
    expect(missingPush.json()).toEqual({
      error: "Assistant not found",
      code: "assistant_not_found",
    });
    expect(privatePush.json()).toEqual(missingPush.json());

    // Uniform assistant_not_found across bot, talk, vault, computer handoff, and voice routes.
    // `stale-ghost` is in `listBots()` (passing bot-access preHandler) but missing from `botDetail()`
    // so the GET /api/bots/:id handler itself answers with assistantNotFoundError().
    const routes: Array<{
      method: "GET" | "POST";
      url: string;
      payload?: Record<string, unknown>;
    }> = [
      { method: "GET", url: "/api/bots/does-not-exist" },
      { method: "GET", url: "/api/bots/stale-ghost" },
      { method: "GET", url: "/api/bots/secret" },
      { method: "POST", url: "/api/bots/does-not-exist/talk/session" },
      { method: "POST", url: "/api/bots/secret/talk/session" },
      { method: "GET", url: "/api/bots/does-not-exist/vault" },
      { method: "GET", url: "/api/bots/secret/vault" },
      {
        method: "POST",
        url: "/api/bots/does-not-exist/computer-handoffs/req-1",
        payload: { decision: "decline", epoch: "e1", sessionId: "s1" },
      },
      {
        method: "POST",
        url: "/api/bots/secret/computer-handoffs/req-1",
        payload: { decision: "decline", epoch: "e1", sessionId: "s1" },
      },
      {
        method: "POST",
        url: "/api/bots/does-not-exist/voice/speak",
        payload: { messageId: "m1" },
      },
      {
        method: "POST",
        url: "/api/bots/secret/voice/speak",
        payload: { messageId: "m1" },
      },
    ];
    for (const route of routes) {
      const res = await app.inject({
        method: route.method,
        url: route.url,
        headers: samWeb,
        ...(route.payload ? { payload: route.payload } : {}),
      });
      expect(res.statusCode, `${route.method} ${route.url}`).toBe(404);
      expect(res.json(), `${route.method} ${route.url}`).toEqual({
        error: "Assistant not found",
        code: "assistant_not_found",
      });
    }
  });

  it("enforces secureCookie, authCredentialBody bounds, and strict local member validation", async () => {
    expect(secureCookie({ production: true, origin: "http://127.0.0.1:3000" })).toBe(true);
    expect(secureCookie({ production: false, origin: "https://example.test" })).toBe(true);
    expect(secureCookie({ production: false, origin: "http://127.0.0.1:3000" })).toBe(false);
    expect(localDevUser("one")).toEqual({
      id: "local-one",
      email: "one@localhost.invalid",
      name: "Local member one",
    });
    expect(localDevUser("two")).toEqual({
      id: "local-two",
      email: "two@localhost.invalid",
      name: "Local member two",
    });
    expect(authCredentialBody.safeParse("").success).toBe(false);
    expect(authCredentialBody.safeParse("x".repeat(20_000)).success).toBe(true);
    expect(authCredentialBody.safeParse("x".repeat(20_001)).success).toBe(false);

    const verifyGoogle = vi.fn(async () => ({
      sub: "sub-1",
      email: "ada@example.invalid",
      email_verified: true,
      name: "Ada",
    }));
    const devOrigin = "http://127.0.0.1:3000";
    const { app } = await createApp(
      loadConfig({
        APP_DATABASE: ":memory:",
        APP_ORIGIN: devOrigin,
        LOCAL_DEV_AUTH: "true",
        GOOGLE_CLIENT_ID: "fixture-client",
        HOUSEHOLD_EMAILS: "ada@example.invalid",
      }),
      fakeRuntime({ close: async () => {} }),
      { background: false, verifyGoogle },
    );
    cleanups.push(() => app.close());

    // Bounded credential length on POST /api/auth/google.
    for (const payload of [
      {},
      { credential: "" },
      { credential: "a".repeat(20_001) },
      { credential: 42 },
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/google",
        headers: { origin: devOrigin },
        payload,
      });
      expect(res.statusCode).toBe(400);
    }
    expect(verifyGoogle).not.toHaveBeenCalled();

    // POST /api/auth/local defaults to "one" when omitted, accepts "two", rejects invalid values with 400.
    const omitted = await app.inject({
      method: "POST",
      url: "/api/auth/local",
      headers: { origin: devOrigin },
    });
    expect(omitted.statusCode).toBe(200);
    expect(omitted.json().user).toEqual(localDevUser("one"));

    const emptyObj = await app.inject({
      method: "POST",
      url: "/api/auth/local",
      headers: { origin: devOrigin },
      payload: {},
    });
    expect(emptyObj.statusCode).toBe(200);
    expect(emptyObj.json().user).toEqual(localDevUser("one"));

    const two = await app.inject({
      method: "POST",
      url: "/api/auth/local",
      headers: { origin: devOrigin },
      payload: { member: "two" },
    });
    expect(two.statusCode).toBe(200);
    expect(two.json().user).toEqual(localDevUser("two"));

    for (const bad of [
      { member: "three" },
      { member: "" },
      { member: 1 },
      { member: null },
      { extra: 1 },
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/local",
        headers: { origin: devOrigin },
        payload: bad,
      });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
  });

  it("hides readiness details on GET /api/health/ready whenever any x-forwarded-*, forwarded, or x-real-ip header is present", async () => {
    const { app } = await createApp(
      loadConfig({ APP_DATABASE: ":memory:", LOCAL_DEV_AUTH: "true" }),
      fakeRuntime({ close: async () => {} }),
      { background: false },
    );
    cleanups.push(() => app.close());

    const direct = await app.inject({ url: "/api/health/ready", remoteAddress: "127.0.0.1" });
    expect(direct.statusCode).toBe(200);
    expect(direct.json()).toHaveProperty("checks");

    for (const headers of [
      { "x-forwarded-for": "203.0.113.1" },
      { "x-forwarded-proto": "https" },
      { "x-forwarded-host": "wildbots.example.test" },
      { forwarded: "for=203.0.113.1" },
      { "x-real-ip": "203.0.113.1" },
    ]) {
      const proxied = await app.inject({
        url: "/api/health/ready",
        remoteAddress: "127.0.0.1",
        headers,
      });
      expect(proxied.statusCode).toBe(200);
      expect(proxied.json(), JSON.stringify(headers)).toEqual({ ok: true });
    }
  });
});

describe("Task 3: push delivery, quiet hours, APNs pruning, and deviceId normalization", () => {
  it("classifies dead APNs tokens consistently and prunes them in notifications, widget refresh, and live activities", async () => {
    expect(isDeadApnsToken(new ApnsError("gone", 410, "Unregistered"))).toBe(true);
    expect(isDeadApnsToken(new ApnsError("gone", 410))).toBe(true);
    expect(isDeadApnsToken(new ApnsError("bad", 400, "BadDeviceToken"))).toBe(true);
    expect(isDeadApnsToken(new ApnsError("bad", 400, "DeviceTokenNotForTopic"))).toBe(true);
    expect(isDeadApnsToken(new ApnsError("bad", 400, "Unregistered"))).toBe(true);
    expect(isDeadApnsToken(new ApnsError("bad", 400, "BadTopic"))).toBe(false);
    expect(isDeadApnsToken(new ApnsError("large", 413, "PayloadTooLarge"))).toBe(false);
    expect(isDeadApnsToken(new ApnsError("busy", 429, "TooManyRequests"))).toBe(false);
    expect(isDeadApnsToken(new Error("network"))).toBe(false);

    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const config = makeConfig();
    config.apns = makeApnsConfig();
    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
    const sessionHash = hash("native-session-token");
    store.accounts.nativeSession(sessionHash, "ada", Date.now() + 600_000);

    // WidgetRefresh prunes on 400 BadDeviceToken / Unregistered / DeviceTokenNotForTopic (not just 410).
    let botText = "First";
    let now = 1_000_000;
    const widgets = new WidgetRefresh(
      store,
      {
        listBots: async () => [
          botFixture({
            id: "ranch",
            name: "Ranch",
            lastMessage: { text: botText, at: "2026-10-01T00:00:00Z" },
          }),
        ],
      },
      config,
      async () => {
        throw new ApnsError("bad", 400, "Unregistered");
      },
      undefined,
      () => now,
    );
    const widgetDevice = randomUUID();
    store.devices.registerNativeDevice(
      "ada",
      sessionHash,
      widgetDevice,
      "aa".repeat(32),
      "sandbox",
    );
    await widgets.tick();
    now += 60_000;
    botText = "Second";
    await widgets.tick();
    expect(store.devices.nativeDevices("ada", "sandbox")).toHaveLength(0);

    // BackgroundWorker prunes native devices on 400 Unregistered.
    const notifDevice = randomUUID();
    store.devices.registerNativeDevice("ada", sessionHash, notifDevice, "bb".repeat(32), "sandbox");
    store.notifications.queueNotification("ev-unreg", "ada", {
      title: "Update",
      body: "Done",
      url: "/?bot=ranch",
      tag: "ev-unreg",
    });
    const worker = new BackgroundWorker(
      store,
      fakeRuntime({
        listBots: async () => [botFixture({ id: "ranch" })],
        capabilities: async () =>
          ({ durableEvents: { supported: false }, idempotency: { supported: false } }) as never,
      }),
      config,
      undefined,
      async () => {
        throw new ApnsError("unregistered", 400, "Unregistered");
      },
    );
    await worker.tick();
    await worker.stop();
    expect(store.devices.nativeDevices("ada", "sandbox")).toHaveLength(0);

    // LiveActivities still removes registration on 413 PayloadTooLarge in addition to isDeadApnsToken.
    const laDevice = randomUUID();
    store.devices.registerLiveActivity(
      "ada",
      sessionHash,
      laDevice,
      "cc".repeat(32),
      "sandbox",
      ["ranch"],
      now,
    );
    const live = new LiveActivities(
      store,
      {
        listBots: async () => [botFixture({ id: "ranch", activity: "working" })],
        conversation: async () =>
          conversationFixture({ botId: "ranch", activity: { state: "working", runId: "run-1" } }),
      },
      config,
      async () => {
        throw new ApnsError("too large", 413, "PayloadTooLarge");
      },
      undefined,
      () => now,
    );
    await live.tick();
    expect(store.devices.liveActivities("sandbox", now)).toHaveLength(0);
  });

  it("treats equal quietStart and quietEnd as an empty quiet window", () => {
    expect(
      inQuietHours(
        { timezone: "America/Chicago", quietStart: "22:00", quietEnd: "22:00", batchMinutes: 5 },
        new Date("2026-11-01T04:00:00Z"),
      ),
    ).toBe(false);
    expect(
      inQuietHours(
        { timezone: "UTC", quietStart: "08:00", quietEnd: "08:00", batchMinutes: 0 },
        new Date("2026-11-01T08:00:00Z"),
      ),
    ).toBe(false);
  });

  it("normalizes uppercase UUID deviceIds across native push/Live Activity routes and store-devices", async () => {
    const config = makeConfig();
    config.apns = makeApnsConfig();
    const { app, store } = await createApp(
      config,
      fakeRuntime({
        close: async () => {},
        listBots: async () => [botFixture({ id: "ranch" })],
      }),
      { background: false },
    );
    cleanups.push(() => app.close());
    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
    const nativeToken = "B".repeat(43);
    const nativeHash = hash(nativeToken);
    store.accounts.nativeSession(nativeHash, "ada", Date.now() + 600_000);
    const headers = { authorization: `Bearer ${nativeToken}` };

    const upperId = "550E8400-E29B-41D4-A716-446655440000";
    const lowerId = upperId.toLowerCase();
    const token = "AB".repeat(32);
    const scope = Buffer.from(`${origin}|ada`).toString("base64url");

    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/native/push/device",
          headers,
          payload: { deviceId: upperId, token },
        })
      ).statusCode,
    ).toBe(200);
    expect(store.devices.nativeDevices("ada", "sandbox")[0]?.deviceId).toBe(lowerId);

    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/native/push/device",
          headers,
          payload: { deviceId: lowerId },
        })
      ).statusCode,
    ).toBe(200);
    expect(store.devices.nativeDevices("ada", "sandbox")).toHaveLength(0);

    // Live Activity register + GET query + dismiss with mixed casing.
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/native/live-activity",
          headers,
          payload: { deviceId: upperId, token, botIds: ["ranch"], scope },
        })
      ).statusCode,
    ).toBe(200);
    expect(store.devices.liveActivities("sandbox")[0]?.deviceId).toBe(lowerId);

    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/native/live-activity/start",
          headers,
          payload: { deviceId: upperId, token, scope },
        })
      ).statusCode,
    ).toBe(200);
    expect(store.devices.liveActivityStart(upperId)?.deviceId).toBe(lowerId);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/native/live-activity?deviceId=${upperId}&local=1`,
          headers,
        })
      ).statusCode,
    ).toBe(200);
    expect(store.devices.liveActivityStart(lowerId)?.localAt).toBeGreaterThan(0);

    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/native/live-activity",
          headers,
          payload: { deviceId: upperId, token },
        })
      ).statusCode,
    ).toBe(200);
    expect(store.devices.liveActivities("sandbox")).toHaveLength(0);
    expect(store.devices.liveActivityStart(lowerId)?.dismissed).toBe(true);

    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/native/live-activity/start",
          headers,
          payload: { deviceId: upperId },
        })
      ).statusCode,
    ).toBe(200);
    expect(store.devices.liveActivityStart(lowerId)).toBeUndefined();

    // Direct store-devices defense-in-depth normalization.
    store.devices.registerNativeDevice("ada", nativeHash, upperId, "cd".repeat(32), "sandbox");
    expect(store.devices.nativeDevices("ada", "sandbox")[0]?.deviceId).toBe(lowerId);
    store.devices.removeNativeDevice("ada", upperId);
    expect(store.devices.nativeDevices("ada", "sandbox")).toHaveLength(0);
  });
});

describe("Task 4: schema and route/store limit alignment", () => {
  it("enforces MAX_MIME_LENGTH, and messageIdSchema bounds", () => {
    const validId = "abc.def";
    expect(fileRef.safeParse({ id: validId, name: "a.txt", mime: "" }).success).toBe(false);
    expect(
      fileRef.safeParse({ id: validId, name: "a.txt", mime: "a".repeat(MAX_MIME_LENGTH) }).success,
    ).toBe(true);
    expect(
      fileRef.safeParse({ id: validId, name: "a.txt", mime: "a".repeat(MAX_MIME_LENGTH + 1) })
        .success,
    ).toBe(false);

    expect(messageIdSchema.safeParse("").success).toBe(false);
    expect(messageIdSchema.safeParse("m".repeat(512)).success).toBe(true);
    expect(messageIdSchema.safeParse("m".repeat(513)).success).toBe(false);
  });

  it("aligns memory, card state, morning brief, task, confirmation, channel, and voice limits", async () => {
    const longMsgId = "msg-" + "x".repeat(350);
    const briefMsgText = `${formatCronDeliveryPrefix(MORNING_BRIEF_ROUTINE_NAME)}\n\nSunny today.`;
    const cardMsgText =
      'Here is a checklist:\n```agent-ui\n{"version":1,"cards":[{"type":"checklist","id":"chk1","title":"Errands","items":[{"id":"i1","text":"Milk"}]}]}\n```';
    const experienceRequest = vi.fn(async () => ({
      memory: { revision: "a".repeat(64), entries: [] },
      user: { revision: "b".repeat(64), entries: [] },
    }));
    const synthesizeVoice = vi.fn(async () => ({
      data: Buffer.from("mp3-bytes"),
      mime: "audio/mpeg",
    }));
    const runtime = fakeRuntime({
      close: async () => {},
      listBots: async () => [
        botFixture({ id: "sage", name: "Sage", shared: false, ownerId: "ada" }),
      ],
      botDetail: async () =>
        botFixture({ id: "sage", name: "Sage", shared: false, ownerId: "ada" }),
      saveBot: async (input) =>
        botFixture({
          id: input.name.toLowerCase().replace(/[^a-z0-9]+/g, ""),
          name: input.name,
          description: input.description,
          shared: input.shared,
        }),
      routines: async () => [],
      conversation: async () =>
        conversationFixture({
          botId: "sage",
          messages: [{ id: longMsgId, role: "assistant", text: cardMsgText }],
        }),
      experienceRequest: experienceRequest as never,
      synthesizeVoice,
    });

    const { app, store } = await createApp(makeConfig(), runtime, { background: false });
    cleanups.push(() => app.close());
    const ada = signIn(store, origin, "ada");
    store.presentations.savePresentation("sage", { shared: false, ownerId: "ada" });
    store.personalState.savePreferences("ada", { ...defaultPreferences, mainBotId: "sage" });

    // Memory save route enforces MEMORY_LIMITS.entryChars (not MAX_MESSAGE_TEXT).
    const tooLongMemory = await app.inject({
      method: "PUT",
      url: "/api/bots/sage/memory/memory",
      headers: ada,
      payload: {
        revision: "a".repeat(64),
        entries: [{ text: "x".repeat(MEMORY_LIMITS.entryChars + 1) }],
      },
    });
    expect(tooLongMemory.statusCode).toBe(400);
    expect(experienceRequest).not.toHaveBeenCalled();

    const exactMemory = await app.inject({
      method: "PUT",
      url: "/api/bots/sage/memory/memory",
      headers: ada,
      payload: {
        revision: "a".repeat(64),
        entries: [{ text: "x".repeat(MEMORY_LIMITS.entryChars) }],
      },
    });
    expect(exactMemory.statusCode).toBe(200);

    // memory-learning MCP tool schema interpolates MEMORY_LIMITS.entryChars.
    const proposeTool = createMemoryMcpTools(store.memory).find((t) => t.name === "memory_propose");
    expect(JSON.stringify(proposeTool?.inputSchema)).toContain(String(MEMORY_LIMITS.entryChars));

    // Card state route accepts >200 char messageId (via messageIdSchema up to 512).
    const cardPut = await app.inject({
      method: "PUT",
      url: `/api/bots/sage/messages/${longMsgId}/cards/chk1/state`,
      headers: ada,
      payload: { checkedIds: ["i1"], notes: {} },
    });
    expect(cardPut.statusCode).toBe(200);
    expect(cardPut.json()).toEqual({ checkedIds: ["i1"], notes: {} });

    // Morning brief in GET /api/today parses and strips [Cron delivery: Morning brief] cleanly.
    store.transcripts.appendMessages(
      "sage",
      [
        {
          id: "mb-1",
          role: "assistant",
          text: briefMsgText,
          createdAt: new Date().toISOString(),
        },
      ],
      "native",
    );
    const today = await app.inject({ method: "GET", url: "/api/today", headers: ada });
    expect(today.statusCode).toBe(200);
    expect(today.json().morningBrief?.text).toBe("Sunny today.");

    // Voice speak accepts >300 char messageId (up to 512).
    const speak = await app.inject({
      method: "POST",
      url: "/api/bots/sage/voice/speak",
      headers: ada,
      payload: { messageId: longMsgId },
    });
    expect(speak.statusCode).toBe(200);

    // Tasks: trim before min/max with TASK_LIMITS.
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/tasks",
          headers: ada,
          payload: { botId: "sage", title: "   " },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/tasks",
          headers: ada,
          payload: { botId: "sage", title: `  ${"t".repeat(TASK_LIMITS.titleMax)}  ` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/tasks",
          headers: ada,
          payload: { botId: "sage", title: "t".repeat(TASK_LIMITS.titleMax + 1) },
        })
      ).statusCode,
    ).toBe(400);

    // Confirmations: trim before max with CONFIRMATION_LIMITS.decisionNoteMax.
    const conf = store.confirmations.createPending({
      botId: "sage",
      kind: "publish",
      title: "Publish post",
      summary: "Publish to blog",
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/bots/sage/confirmations/${conf.id}`,
          headers: ada,
          payload: {
            decision: "approved",
            note: "n".repeat(CONFIRMATION_LIMITS.decisionNoteMax + 1),
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/bots/sage/confirmations/${conf.id}`,
          headers: ada,
          payload: {
            decision: "approved",
            note: `  ${"n".repeat(CONFIRMATION_LIMITS.decisionNoteMax)}  `,
          },
        })
      ).statusCode,
    ).toBe(200);

    // Channels: trim before min/max with CHANNEL_TOPIC_MAX.
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/channels",
          headers: ada,
          payload: { topic: "   " },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/channels",
          headers: ada,
          payload: { topic: "c".repeat(CHANNEL_TOPIC_MAX + 1) },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/channels",
          headers: ada,
          payload: { topic: `  ${"c".repeat(CHANNEL_TOPIC_MAX)}  ` },
        })
      ).statusCode,
    ).toBe(200);

    // Direct voice formats MAX_VOICE_BYTES dynamically via formatBytes.
    const directVoice = createDirectVoiceService({ apiKey: "sk-test" });
    await expect(
      directVoice.transcribeVoice("sage", {
        mime: "audio/webm",
        data: Buffer.alloc(MAX_VOICE_BYTES + 1),
      }),
    ).rejects.toMatchObject({
      statusCode: 413,
      message: `Audio recordings must be ${formatBytes(MAX_VOICE_BYTES)} or smaller.`,
    });
  });
});

describe("Store repository boundary guard", () => {
  it("forbids direct store.db access outside src/server/store.ts and src/server/store-*.ts", () => {
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const srcRoot = join(repoRoot, "src");
    const violations: string[] = [];
    const allowed = /^src\/server\/(store\.ts|store-[^/]+\.ts)$/;

    function walk(dir: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
        const rel = relative(repoRoot, full).replace(/\\/g, "/");
        if (allowed.test(rel)) continue;
        const content = readFileSync(full, "utf8");
        if (/\bstore\.db\b/.test(content)) violations.push(rel);
      }
    }

    walk(srcRoot);
    expect(violations).toEqual([]);
  });
});
