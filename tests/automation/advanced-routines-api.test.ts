import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import type { Routine, Runtime } from "../../src/shared/types.js";

const origin = "http://127.0.0.1:3000";
const base = {
  botId: "shared",
  name: "Morning",
  prompt: "Check the ranch",
  schedule: "1h",
  enabled: false,
  recipientIds: [],
};
let app: Awaited<ReturnType<typeof createApp>>["app"];
let rows: Routine[];
let save: ReturnType<typeof vi.fn>;
let models: ReturnType<typeof vi.fn>;
let headers: Record<string, string>;
beforeEach(async () => {
  rows = [
    {
      ...base,
      id: "abc123",
      skills: ["saved-skill"],
      model: "retired-model",
      provider: "retired-provider",
      script: "old.py",
      noAgent: false,
      contextFrom: ["self", "deleted-source"],
    },
  ];
  save = vi.fn(async (input, id) => ({ ...input, id: id ?? "new" }));
  models = vi.fn(async () => ({
    providers: [
      {
        id: "configured",
        name: "Configured",
        authenticated: true,
        models: [{ id: "selected", name: "Selected", available: true }],
      },
    ],
  }));
  const runtime = {
    status: async () => ({ connected: true }),
    capabilities: async () => ({
      routines: { supported: true },
      botConfiguration: { supported: true },
    }),
    listBots: async () => [{ id: "shared", name: "Shared", shared: true, activity: "idle" }],
    routines: async () => rows,
    saveRoutine: save,
    modelOptions: models,
    close: async () => {},
  } as unknown as Runtime;
  ({ app } = await createApp(
    // Saving a routine that runs a script needs a terminal administrator.
    loadConfig({
      LOCAL_DEV_AUTH: "true",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      COMPUTER_TERMINAL_ADMINS: "one@localhost.invalid",
    }),
    runtime,
    { background: false },
  ));
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/local",
    headers: { origin },
    payload: { member: "one" },
  });
  expect(response.statusCode).toBe(200);
  const cookie = response.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  headers = { cookie, origin, "x-csrf-token": response.json().csrfToken };
});
afterEach(async () => {
  await app?.close();
});
const write = (payload: object, id?: string) =>
  app.inject({
    method: id ? "PUT" : "POST",
    url: `/api/routines${id ? `/${id}` : ""}`,
    headers,
    payload,
  });

it("preserves unseen overrides and empty allowlists when editing or pausing", async () => {
  const original = rows[0];
  const response = await write({ ...original!, name: "Renamed", enabled: true }, original!.id);
  expect(response.statusCode).toBe(200);
  expect(save.mock.calls[0]![0]).toEqual({ ...base, name: "Renamed", enabled: true });
  expect(response.json()).toMatchObject({
    contextFrom: ["self", "deleted-source"],
    model: "retired-model",
    script: "old.py",
  });
  expect(models).not.toHaveBeenCalled();
});
it("still accepts the toolsets field older iPhone builds send, and drops it", async () => {
  for (const enabledToolsets of [null, ["web"]]) {
    const response = await write({ ...base, enabledToolsets });
    expect(response.statusCode).toBe(200);
    expect(save.mock.lastCall![0]).toEqual(base);
  }
});
it("accepts skill-only and script-only payloads and rejects a job with nothing to run", async () => {
  expect((await write({ ...base, prompt: "", skills: ["daily-plan"] })).statusCode).toBe(200);
  expect(
    (await write({ ...base, prompt: "", script: "reports/daily.py", noAgent: true })).statusCode,
  ).toBe(200);
  expect((await write({ ...base, prompt: "" })).statusCode).toBe(400);
  expect((await write({ ...base, noAgent: true })).statusCode).toBe(400);
  expect(save).toHaveBeenCalledTimes(2);
});
it("allows explicit clears, validates chosen existing models, and never infers a provider", async () => {
  expect(
    (
      await write(
        {
          ...base,
          model: null,
          provider: null,
          script: null,
          skills: [],
          contextFrom: [],
        },
        "abc123",
      )
    ).statusCode,
  ).toBe(200);
  expect(save.mock.calls[0]![0]).toMatchObject({
    model: null,
    provider: null,
    script: null,
    skills: [],
    contextFrom: [],
  });
  expect(models).not.toHaveBeenCalled();
  expect((await write({ ...base, model: "selected", provider: "configured" })).statusCode).toBe(
    200,
  );
  expect((await write({ ...base, model: "selected" })).statusCode).toBe(400);
  expect((await write({ ...base, model: "invented", provider: "configured" })).statusCode).toBe(
    400,
  );
});
it("keeps dependencies in this profile", async () => {
  rows.push({ ...base, id: "def456", botId: "private" });
  expect((await write({ ...base, contextFrom: ["self", "abc123"] })).statusCode).toBe(200);
  expect((await write({ ...base, contextFrom: ["def456"] })).statusCode).toBe(400);
  expect((await write({ ...base, contextFrom: ["missing"] })).statusCode).toBe(400);
  expect((await write({ ...base, botId: "private" }, "abc123")).statusCode).toBe(404);
});
it("explains string length limits for mapped fields and keeps Invalid request otherwise", async () => {
  const promptTooLong = await write({ ...base, prompt: "a".repeat(50_001) });
  expect(promptTooLong.statusCode).toBe(400);
  expect(promptTooLong.json().error).toBe("The prompt must be 50,000 characters or fewer.");
  expect(promptTooLong.json().details[0]?.path).toEqual(["prompt"]);

  const scriptTooLong = await write({ ...base, script: "a".repeat(2_001) });
  expect(scriptTooLong.statusCode).toBe(400);
  expect(scriptTooLong.json().error).toBe("The script must be 2,000 characters or fewer.");
  expect(scriptTooLong.json().details[0]?.path).toEqual(["script"]);

  const scheduleTooLong = await write({ ...base, schedule: "a".repeat(501) });
  expect(scheduleTooLong.statusCode).toBe(400);
  expect(scheduleTooLong.json().error).toBe("The schedule must be 500 characters or fewer.");
  expect(scheduleTooLong.json().details[0]?.path).toEqual(["schedule"]);

  const botBase = {
    name: "Shared",
    instructions: "Help out.",
    model: "selected",
    shared: true,
  };
  const descriptionTooLong = await app.inject({
    method: "PATCH",
    url: "/api/bots/shared",
    headers,
    payload: { ...botBase, description: "a".repeat(1_001) },
  });
  expect(descriptionTooLong.statusCode).toBe(400);
  expect(descriptionTooLong.json().error).toBe(
    "The description must be 1,000 characters or fewer.",
  );
  expect(descriptionTooLong.json().details[0]?.path).toEqual(["description"]);

  const instructionsTooLong = await app.inject({
    method: "PATCH",
    url: "/api/bots/shared",
    headers,
    payload: { ...botBase, instructions: "a".repeat(50_001) },
  });
  expect(instructionsTooLong.statusCode).toBe(400);
  expect(instructionsTooLong.json().error).toBe("Instructions must be 50,000 characters or fewer.");
  expect(instructionsTooLong.json().details[0]?.path).toEqual(["instructions"]);

  // Unmapped fields over limit keep the generic message so internal names never leak.
  const unmappedTooLong = await write({ ...base, provider: "a".repeat(201) });
  expect(unmappedTooLong.statusCode).toBe(400);
  expect(unmappedTooLong.json().error).toBe("Invalid request");
  expect(unmappedTooLong.json().details[0]?.path).toEqual(["provider"]);

  // Non-length failures (too_small, invalid_type, array too_big) keep the generic message.
  const emptySchedule = await write({ ...base, schedule: "" });
  expect(emptySchedule.statusCode).toBe(400);
  expect(emptySchedule.json().error).toBe("Invalid request");

  const badType = await write({ ...base, prompt: 42 });
  expect(badType.statusCode).toBe(400);
  expect(badType.json().error).toBe("Invalid request");

  const tooManyRecipients = await write({
    ...base,
    recipientIds: Array.from({ length: 21 }, (_, i) => `u${i}`),
  });
  expect(tooManyRecipients.statusCode).toBe(400);
  expect(tooManyRecipients.json().error).toBe("Invalid request");
});
