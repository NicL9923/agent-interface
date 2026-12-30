import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { hash } from "../../src/server/auth.js";
import { loadConfig } from "../../src/server/config.js";
import type { Routine, Runtime } from "../../src/shared/types.js";
import { signIn } from "../helpers/server.js";

// A routine script runs a command on the server, so saving one needs what the terminal needs.
const origin = "http://127.0.0.1:3000";
const plain = {
  botId: "shared",
  name: "Morning",
  prompt: "Check the ranch",
  schedule: "1h",
  enabled: false,
  recipientIds: [],
};
const scripted = { ...plain, script: "reports/morning.sh" };
let created: Awaited<ReturnType<typeof createApp>>;
let rows: Routine[];
const saveRoutine = vi.fn<NonNullable<Runtime["saveRoutine"]>>(async (input, id) => ({
  ...input,
  id: id ?? "new",
}));
const setRoutineEnabled = vi.fn<NonNullable<Runtime["setRoutineEnabled"]>>(async () => {});
const deleteRoutine = vi.fn(async () => {});

async function start(admins: string) {
  const runtime = {
    status: async () => ({ connected: true }),
    capabilities: async () => ({ routines: { supported: true } }),
    listBots: async () => [{ id: "shared", name: "shared", shared: true, activity: "idle" }],
    routines: async () => structuredClone(rows),
    saveRoutine,
    setRoutineEnabled,
    deleteRoutine,
    close: async () => {},
  } as unknown as Runtime;
  created = await createApp(
    loadConfig({
      LOCAL_DEV_AUTH: "true",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      COMPUTER_TERMINAL_ADMINS: admins,
    }),
    runtime,
    { background: false },
  );
}

beforeEach(async () => {
  rows = [
    { ...scripted, id: "script1" },
    { ...plain, id: "plain1" },
  ];
  vi.clearAllMocks();
  await start("one@localhost.invalid");
});
afterEach(async () => {
  await created?.app.close();
});

const person = (member: "one" | "two", confirmed: boolean, now?: number) =>
  signIn(created.store, origin, `local-${member}`, {
    email: `${member}@localhost.invalid`,
    confirmed,
    ...(now !== undefined ? { now } : {}),
  });
const admin = () => person("one", true);
const save = (headers: Record<string, string>, payload: object, id?: string) =>
  created.app.inject({
    method: id ? "PUT" : "POST",
    url: `/api/routines${id ? `/${id}` : ""}`,
    headers,
    payload,
  });
const state = (headers: Record<string, string>, id: string, enabled: boolean) =>
  created.app.inject({
    method: "PATCH",
    url: `/api/routines/${id}/state`,
    headers,
    payload: { enabled },
  });

describe("saving a routine that runs a script", () => {
  it.each<[string, object, string | undefined]>([
    ["creating one", scripted, undefined],
    ["adding a script to a routine", scripted, "plain1"],
    ["changing the script", { ...scripted, script: "other.sh" }, "script1"],
    ["rescheduling one", { ...scripted, schedule: "2h" }, "script1"],
    ["editing one without sending the script", { ...plain, name: "Evening" }, "script1"],
  ])("is refused to a member who is not a terminal administrator: %s", async (_, body, id) => {
    const response = await save(person("two", true), body, id);
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe("script_admin_required");
    expect(saveRoutine).not.toHaveBeenCalled();
  });

  it("lets any member pause one with a save that changes nothing else", async () => {
    rows[0] = { ...rows[0]!, enabled: true };
    const paused = { ...scripted, enabled: false, roomIds: undefined };
    expect((await save(person("two", false), paused, "script1")).statusCode).toBe(200);
    expect(saveRoutine.mock.calls[0]![2]).toStrictEqual({
      recipientIds: [],
      onAtomicCommit: expect.any(Function),
    });
    const renamed = { ...paused, name: "Evening" };
    expect((await save(person("two", true), renamed, "script1")).statusCode).toBe(403);
  });

  it.each([
    ["never confirmed", false, undefined],
    ["confirmed more than two hours ago", true, Date.now() - 3 * 3600_000],
  ])("asks an administrator who %s to confirm it is them", async (_, confirmed, at) => {
    const headers = person("one", false);
    const token = headers.cookie.slice("session=".length);
    if (confirmed) created.store.accounts.confirmSession(hash(token), at!);
    const response = await save(headers, scripted);
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe("reauthentication_required");
    expect(saveRoutine).not.toHaveBeenCalled();
  });

  it("is allowed to a confirmed administrator, who is recorded", async () => {
    expect((await save(admin(), scripted)).statusCode).toBe(200);
    expect(saveRoutine.mock.calls[0]![2]).toStrictEqual({
      scriptAuthorId: "local-one",
      recipientIds: [],
      onAtomicCommit: expect.any(Function),
    });
    saveRoutine.mockClear();
    expect((await save(admin(), { ...scripted, script: "other.sh" }, "script1")).statusCode).toBe(
      200,
    );
    expect(saveRoutine.mock.calls[0]![2]).toStrictEqual({
      scriptAuthorId: "local-one",
      recipientIds: [],
      onAtomicCommit: expect.any(Function),
    });
  });

  it("is refused to everyone when the household has no terminal administrator", async () => {
    await created.app.close();
    await start("");
    const response = await save(admin(), scripted);
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("Routine scripts are turned off for this household.");
  });

  it("leaves routines without a script, and removing one, to any member", async () => {
    expect((await save(person("two", false), plain)).statusCode).toBe(200);
    expect((await save(person("two", false), plain, "plain1")).statusCode).toBe(200);
    expect(
      (await save(person("two", false), { ...plain, script: null }, "script1")).statusCode,
    ).toBe(200);
    expect(saveRoutine.mock.calls.map((call) => call[2])).toStrictEqual([
      { recipientIds: [], onAtomicCommit: expect.any(Function) },
      { recipientIds: [], onAtomicCommit: expect.any(Function) },
      { recipientIds: [], onAtomicCommit: expect.any(Function) },
    ]);
    const deleted = await created.app.inject({
      method: "DELETE",
      url: "/api/routines/script1",
      headers: person("two", false),
    });
    expect(deleted.statusCode).toBe(200);
  });
});

describe("turning a script routine on and off", () => {
  it("needs the same right and confirmation to turn it on", async () => {
    expect((await state(person("two", true), "script1", true)).statusCode).toBe(403);
    expect((await state(person("one", false), "script1", true)).statusCode).toBe(401);
    expect(setRoutineEnabled).not.toHaveBeenCalled();
    expect((await state(admin(), "script1", true)).statusCode).toBe(200);
    expect(setRoutineEnabled).toHaveBeenCalledWith("shared", "script1", true);
  });

  it("lets any member pause it, and turn a plain routine on", async () => {
    expect((await state(person("two", false), "script1", false)).statusCode).toBe(200);
    expect((await state(person("two", false), "plain1", true)).statusCode).toBe(200);
    expect(setRoutineEnabled).toHaveBeenCalledTimes(2);
  });

  it("keeps a concurrent prompt edit and unattended allowance intact when another member pauses", async () => {
    rows = [
      {
        ...plain,
        id: "plain1",
        enabled: true,
        allowUnattendedActions: true,
      },
    ];
    saveRoutine.mockImplementationOnce(async (input, id) => {
      const updated = { ...rows.find((row) => row.id === id), ...input, id: id ?? "new" };
      rows = rows.map((row) => (row.id === updated.id ? updated : row));
      return updated;
    });
    setRoutineEnabled.mockImplementationOnce(async (botId, id, enabled) => {
      rows = rows.map((row) => (row.botId === botId && row.id === id ? { ...row, enabled } : row));
    });
    const before = await created.app.inject({
      method: "GET",
      url: "/api/routines",
      headers: person("two", false),
    });
    expect(before.statusCode).toBe(200);
    expect(before.json()[0].prompt).toBe("Check the ranch");

    const edited = await save(
      admin(),
      {
        ...plain,
        prompt: "Check the north pasture gate",
        enabled: true,
        allowUnattendedActions: true,
      },
      "plain1",
    );
    expect(edited.statusCode).toBe(200);

    const paused = await state(person("two", false), "plain1", false);
    expect(paused.statusCode).toBe(200);
    const after = await created.app.inject({
      method: "GET",
      url: "/api/routines",
      headers: person("two", false),
    });
    expect(after.json()[0]).toMatchObject({
      id: "plain1",
      enabled: false,
      prompt: "Check the north pasture gate",
      allowUnattendedActions: true,
    });
  });
});
