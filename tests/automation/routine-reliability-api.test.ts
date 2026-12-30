import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { installAuth } from "../../src/server/auth.js";
import { installBotAccess } from "../../src/server/bot-access.js";
import { loadConfig } from "../../src/server/config.js";
import { createNativeRoutinesService } from "../../src/server/harness/native-routines.js";
import { errorHandler } from "../../src/server/http-error.js";
import { quietLog } from "../../src/server/logging.js";
import { installRoutineRoutes } from "../../src/server/routine-routes.js";
import { Store } from "../../src/server/store.js";
import { capabilitiesFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

const origin = "http://127.0.0.1:3000";
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

async function setup() {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  store.managedBots.upsertCredential({
    id: "cred",
    label: "Test",
    vendor: "openai",
    kind: "api_key",
    envVar: "OPENAI_API_KEY",
    allowedHarnesses: ["codex"],
  });
  const bot = store.managedBots.upsertManagedBot({
    id: "scout",
    name: "Scout",
    description: "",
    instructions: "",
    harness: "codex",
    model: "test",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: "",
    ownerOsUser: "",
    shared: true,
    credentialId: "cred",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
  });

  const routinesService = createNativeRoutinesService({
    log: quietLog,
    store,
    runtimeId: "harness",
    assertOpen: () => {},
    getBot: (id) => (id === bot.id ? bot : undefined),
    requireBot: () => bot,
    cwdFor: async () => "/tmp",
    effectiveOsUserFor: () => undefined,
    mergedEnvFor: () => undefined,
    redactText: (_id, text) => text,
    runOneShotPrompt: async () => "ok",
    deliverToGroup: () => {},
    onDelivered: () => {},
  });
  cleanups.push(() => routinesService.stop());

  const app = Fastify();
  cleanups.push(() => app.close());
  const config = loadConfig({ APP_ORIGIN: origin, LOCAL_DEV_AUTH: "true" });
  const runtime = fakeRuntime({
    listBots: async () => [
      { id: bot.id, name: bot.name, model: bot.model, shared: true, activity: "idle" },
    ],
    capabilities: async () => capabilitiesFixture({ routines: { supported: true } }),
    routines: routinesService.routines,
    saveRoutine: routinesService.saveRoutine,
    deleteRoutine: routinesService.deleteRoutine,
    setRoutineEnabled: routinesService.setRoutineEnabled,
  });
  await app.register(cookie);
  await installAuth(app, store, config);
  app.setErrorHandler(errorHandler({ production: true }));
  const roster = installBotAccess(app, store, runtime);
  installRoutineRoutes(app, {
    config,
    runtime,
    store,
    roster,
    requireCapability: async () => {},
    canManageHousehold: () => true,
  });

  return {
    app,
    store,
    routinesService,
    one: signIn(store, origin, "local-one"),
    two: signIn(store, origin, "local-two"),
  };
}

it("SRV-01: deduplicates recipients, rolls back failed writes atomically, and replays create receipts", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-20T12:00:00Z"));
  const { app, store, one, two } = await setup();
  const payload = {
    botId: "scout",
    name: "Morning check",
    prompt: "Check status",
    schedule: "2026-12-30T15:00:00.000Z",
    enabled: true,
    recipientIds: ["local-one", "local-one"],
    requestId: "11111111-1111-4111-8111-111111111111",
  };

  // Duplicate recipient IDs are deduplicated and committed atomically.
  const created = await app.inject({
    method: "POST",
    url: "/api/routines",
    headers: one,
    payload,
  });
  expect(created.statusCode, created.body).toBe(200);
  const routine = created.json<{ id: string; recipientIds: string[] }>();
  expect(routine.recipientIds).toEqual(["local-one"]);

  // Retrying the same requestId and creator returns the same routine without creating a duplicate.
  const retry = await app.inject({
    method: "POST",
    url: "/api/routines",
    headers: one,
    payload: { ...payload, recipientIds: ["local-one"], roomIds: [], skills: [], contextFrom: [] },
  });
  expect(retry.statusCode, retry.body).toBe(200);
  expect(retry.json().id).toBe(routine.id);
  expect(store.nativeRoutines.list("scout")).toHaveLength(1);

  // Reusing the same requestId with a different payload or creator fails with 409 conflict.
  const conflictPayload = await app.inject({
    method: "POST",
    url: "/api/routines",
    headers: one,
    payload: { ...payload, name: "Different name" },
  });
  expect(conflictPayload.statusCode).toBe(409);
  expect(conflictPayload.json().code).toBe("routine_request_conflict");

  const conflictCreator = await app.inject({
    method: "POST",
    url: "/api/routines",
    headers: two,
    payload,
  });
  expect(conflictCreator.statusCode).toBe(409);
  expect(conflictCreator.json().code).toBe("routine_request_conflict");

  // Intentional second creation without reusing requestId succeeds.
  const second = await app.inject({
    method: "POST",
    url: "/api/routines",
    headers: one,
    payload: {
      ...payload,
      requestId: "22222222-2222-4222-8222-222222222222",
    },
  });
  expect(second.statusCode, second.body).toBe(200);
  expect(second.json().id).not.toBe(routine.id);
  expect(store.nativeRoutines.list("scout")).toHaveLength(2);

  // Simulated SQLite recipient insert failure rolls back the entire create (no orphan runnable job or receipt).
  store.db.exec(`
    CREATE TRIGGER fail_recipient_insert BEFORE INSERT ON routine_profile_recipients
    BEGIN
      SELECT RAISE(ABORT, 'simulated recipient write failure');
    END;
  `);
  const failedCreate = await app.inject({
    method: "POST",
    url: "/api/routines",
    headers: one,
    payload: {
      ...payload,
      requestId: "33333333-3333-4333-8333-333333333333",
    },
  });
  expect(failedCreate.statusCode).toBe(502);
  expect(store.nativeRoutines.list("scout")).toHaveLength(2);
  expect(store.routines.createReceipt("33333333-3333-4333-8333-333333333333")).toBeUndefined();

  // Simulated SQLite recipient insert failure on edit rolls back the entire edit.
  const failedEdit = await app.inject({
    method: "PUT",
    url: `/api/routines/${routine.id}`,
    headers: one,
    payload: {
      botId: "scout",
      name: "Should roll back",
      prompt: "Updated prompt",
      schedule: "2026-12-30T15:00:00.000Z",
      enabled: true,
      recipientIds: ["local-two"],
    },
  });
  expect(failedEdit.statusCode).toBe(502);
  expect(store.nativeRoutines.get(routine.id)?.name).toBe("Morning check");
  expect(store.routines.getRoutineRecipients("scout", routine.id)).toEqual(["local-one"]);
  store.nativeRoutines.delete(routine.id, "scout");
  const gone = await app.inject({ method: "POST", url: "/api/routines", headers: one, payload });
  expect(gone.statusCode).toBe(409);
  expect(gone.json().code).toBe("routine_request_deleted");
});

it("SRV-06: allows renaming a skills-only routine while still rejecting explicitly cleared skills", async () => {
  const { app, store, one } = await setup();
  const created = await app.inject({
    method: "POST",
    url: "/api/routines",
    headers: one,
    payload: {
      botId: "scout",
      name: "Skill only",
      prompt: "",
      skills: ["garden-check"],
      schedule: "every 1h",
      enabled: false,
      recipientIds: [],
    },
  });
  expect(created.statusCode, created.body).toBe(200);
  const routine = created.json<{ id: string; skills: string[] }>();
  expect(routine.skills).toEqual(["garden-check"]);

  // Renaming while keeping the same skill must succeed and preserve the skill.
  const renamed = await app.inject({
    method: "PUT",
    url: `/api/routines/${routine.id}`,
    headers: one,
    payload: {
      botId: "scout",
      name: "Skill only renamed",
      prompt: "",
      skills: ["garden-check"],
      schedule: "every 1h",
      enabled: false,
      recipientIds: [],
    },
  });
  expect(renamed.statusCode, renamed.body).toBe(200);
  expect(renamed.json()).toMatchObject({ name: "Skill only renamed", skills: ["garden-check"] });

  // Omitting skills also preserves existing skills.
  const omitted = await app.inject({
    method: "PUT",
    url: `/api/routines/${routine.id}`,
    headers: one,
    payload: {
      botId: "scout",
      name: "Skill only omitted",
      prompt: "",
      schedule: "every 1h",
      enabled: false,
      recipientIds: [],
    },
  });
  expect(omitted.statusCode, omitted.body).toBe(200);
  expect(store.nativeRoutines.getMeta(routine.id).skills).toEqual(["garden-check"]);

  // Explicitly clearing all skills with no prompt or script must still be rejected.
  const cleared = await app.inject({
    method: "PUT",
    url: `/api/routines/${routine.id}`,
    headers: one,
    payload: {
      botId: "scout",
      name: "Skill only cleared",
      prompt: "",
      skills: [],
      schedule: "every 1h",
      enabled: false,
      recipientIds: [],
    },
  });
  expect(cleared.statusCode).toBe(400);
  expect(cleared.json().error).toBe("Enter a routine prompt or script command.");
});

it("SRV-07: preserves interval deadline on metadata edits and recomputes on re-enable or interval change", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const base = Date.parse("2026-12-22T12:00:00Z");
  vi.setSystemTime(base);
  const { app, store, one } = await setup();

  const created = await app.inject({
    method: "POST",
    url: "/api/routines",
    headers: one,
    payload: {
      botId: "scout",
      name: "Hourly check",
      prompt: "Check garden",
      schedule: "every 1h",
      enabled: true,
      recipientIds: [],
    },
  });
  expect(created.statusCode, created.body).toBe(200);
  const id = created.json<{ id: string }>().id;
  const originalDue = store.nativeRoutines.get(id)!.nextRunAt!;
  expect(originalDue).toBe(base + 3_600_000);

  // Rename 10 seconds before the deadline -> deadline stays at 13:00:00 UTC.
  vi.setSystemTime(originalDue - 10_000);
  const laterOne = signIn(store, origin, "local-one");
  const renamed = await app.inject({
    method: "PUT",
    url: `/api/routines/${id}`,
    headers: laterOne,
    payload: {
      botId: "scout",
      name: "Hourly check renamed",
      prompt: "Check garden",
      schedule: "every 1h",
      enabled: true,
      recipientIds: [],
    },
  });
  expect(renamed.statusCode, renamed.body).toBe(200);
  expect(store.nativeRoutines.get(id)!.nextRunAt).toBe(originalDue);
  expect(store.nativeRoutines.claimDue(originalDue).claims).toHaveLength(1);

  // Changing the interval recomputes nextRunAt from edit time.
  const changedInterval = await app.inject({
    method: "PUT",
    url: `/api/routines/${id}`,
    headers: laterOne,
    payload: {
      botId: "scout",
      name: "Half-hourly check",
      prompt: "Check garden",
      schedule: "every 30m",
      enabled: true,
      recipientIds: [],
    },
  });
  expect(changedInterval.statusCode, changedInterval.body).toBe(200);
  expect(store.nativeRoutines.get(id)!.nextRunAt).toBe(Date.now() + 1_800_000);

  // Pausing clears nextRunAt; re-enabling recomputes nextRunAt.
  const paused = await app.inject({
    method: "PATCH",
    url: `/api/routines/${id}/state`,
    headers: laterOne,
    payload: { enabled: false },
  });
  expect(paused.statusCode).toBe(200);
  expect(store.nativeRoutines.get(id)!.nextRunAt).toBeNull();

  vi.setSystemTime(Date.now() + 5_000);
  const reenabled = await app.inject({
    method: "PATCH",
    url: `/api/routines/${id}/state`,
    headers: laterOne,
    payload: { enabled: true },
  });
  expect(reenabled.statusCode).toBe(200);
  expect(store.nativeRoutines.get(id)!.nextRunAt).toBe(Date.now() + 1_800_000);
});

it("rejects a stale editor atomically but permits runs and older clients between edits", async () => {
  const { app, routinesService, one, two, store } = await setup();
  const payload = {
    botId: "scout",
    name: "Check",
    prompt: "Check status",
    schedule: "0 7 * * *",
    enabled: true,
    recipientIds: ["local-one"],
  };
  const created = await app.inject({ method: "POST", url: "/api/routines", headers: one, payload });
  const { id, revision } = created.json();
  expect(revision).toBe(1);
  const url = "/api/routines/" + id;
  await routinesService.runNow(id);
  const edits = await Promise.all(
    [one, two].map((headers, index) =>
      app.inject({
        method: "PUT",
        url,
        headers,
        payload: {
          ...payload,
          revision,
          name: "Check " + index,
          recipientIds: [index ? "local-two" : "local-one"],
        },
      }),
    ),
  );
  expect(edits.map((result) => result.statusCode).sort((a, b) => a - b)).toEqual([200, 409]);
  expect(edits.find((result) => result.statusCode === 409)?.json().code).toBe("routine_conflict");
  const saved = edits.find((result) => result.statusCode === 200)!.json();
  expect(saved.revision).toBe(2);
  expect(store.routines.getRoutineRecipients("scout", id)).toEqual(saved.recipientIds);
  const legacy = await app.inject({ method: "PUT", url, headers: one, payload });
  expect(legacy.json().revision).toBe(3);
  const pause = await app.inject({
    method: "PATCH",
    url: url + "/state",
    headers: one,
    payload: { enabled: false },
  });
  expect(pause.statusCode).toBe(200);
  const stale = await app.inject({
    method: "PUT",
    url,
    headers: two,
    payload: { ...payload, revision: 3 },
  });
  expect(stale.json().code).toBe("routine_conflict");
  expect(store.nativeRoutines.get(id)?.enabled).toBe(false);
  for (const bad of [0, -1, 1.5, null, "4"]) {
    const result = await app.inject({
      method: "PUT",
      url,
      headers: one,
      payload: { ...payload, revision: bad },
    });
    expect(result.statusCode).toBe(400);
  }
});
