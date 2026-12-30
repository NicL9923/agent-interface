import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig, type Config } from "../../src/server/config.js";
import { checkInPrompt, morningBriefPrompt } from "../../src/server/main-assistant.js";
import { CHANNEL_TOPIC_MAX } from "../../src/shared/channels.js";
import { NotFound } from "../../src/shared/errors.js";
import {
  isSilentAnswer,
  scheduleMinutes,
  validCheckInHours,
} from "../../src/shared/main-assistant.js";
import type { Bot, Routine, Runtime } from "../../src/shared/types.js";
import { fakeRuntime, signIn } from "../helpers/server.js";
import { botFixture, capabilitiesFixture } from "../helpers/runtime-fixtures.js";

describe("main assistant shared helpers", () => {
  it.each([
    ["[SILENT]", true],
    ["  silent. ", true],
    ["Nothing new.\n[SILENT]", true],
    ["NO_REPLY\nall clear", true],
    ["[SILENT] No changes", true],
    ["", false],
    ["Silent retry succeeded on the NAS.", false],
    ["Your call said [SILENT] mid-sentence, oddly.", false],
    ["No reply from the plumber yet.", false],
  ])("reads %j as silent: %s", (text, silent) => expect(isSilentAnswer(text)).toBe(silent));

  it("reads interval displays in minutes and rejects anything else", () => {
    expect([
      scheduleMinutes("every 120m"),
      scheduleMinutes("every 2h"),
      scheduleMinutes("90m"),
    ]).toEqual([120, 120, 90]);
    expect(scheduleMinutes("0 7 * * *")).toBeNaN();
  });

  it("accepts only whole hours from 1 to 4", () => {
    expect([1, 4].every(validCheckInHours)).toBe(true);
    expect([0, 5, 1.5, "2", null].some(validCheckInHours)).toBe(false);
  });

  it("builds check-in and morning brief prompts with member and timezone", () => {
    expect(checkInPrompt({ member: "Mom", timezone: "America/Chicago", everyHours: 2 })).toContain(
      "Mom",
    );
    expect(
      morningBriefPrompt({ member: "Mom", timezone: "America/Chicago", timeOfDay: "07:30" }),
    ).toContain("America/Chicago");
  });
});

describe("main assistant API", () => {
  const origin = "http://127.0.0.1:3000";
  type Created = Awaited<ReturnType<typeof createApp>>;
  let created: Created;
  let config: Config;
  let jobs: Routine[];
  let bots: Bot[];
  let nextId: number;
  let mom: Record<string, string>;
  let dad: Record<string, string>;
  let runtime: Runtime;

  beforeEach(async () => {
    jobs = [];
    nextId = 1;
    bots = [
      botFixture({
        id: "mom-main",
        name: "Sage",
        description: "Mom's chief of staff",
        shared: false,
        ownerId: "mom",
      }),
      botFixture({ id: "mom-notes", name: "Notes", shared: false, ownerId: "mom" }),
      botFixture({ id: "ranch", name: "Ranch Hand", description: "Runs the ranch", shared: true }),
      botFixture({ id: "legacy", name: "Legacy", shared: false }),
      botFixture({ id: "dad-diary", name: "Diary", shared: false, ownerId: "dad" }),
    ];
    runtime = fakeRuntime({
      status: async () => ({ connected: true }),
      capabilities: async () =>
        capabilitiesFixture({
          routines: { supported: true },
          botConfiguration: { supported: true },
          durableEvents: { supported: true },
        }),
      listBots: async () => structuredClone(bots),
      routines: async (botId) =>
        structuredClone(botId ? jobs.filter((job) => job.botId === botId) : jobs),
      discoverEvents: async (cursor) => ({ cursor, events: [] }),
      saveRoutine: async (input, id) => {
        const hours = /^every (\d+)h$/.exec(input.schedule)?.[1];
        const saved: Routine = {
          ...input,
          id: id ?? `job${nextId++}`,
          schedule: hours ? `every ${Number(hours) * 60}m` : input.schedule,
        };
        if (id)
          jobs = jobs.map((job) =>
            job.id === id && job.botId === input.botId ? { ...job, ...saved } : job,
          );
        else jobs.push(saved);
        return saved;
      },
      deleteRoutine: async (id, botId) => {
        jobs = jobs.filter((job) => !(job.id === id && job.botId === botId));
      },
      saveBot: async (input, id) => {
        const bot = { ...bots.find((row) => row.id === id)!, ...input };
        bots = bots.map((row) => (row.id === id ? bot : row));
        return bot;
      },
      deleteBot: async (id) => {
        bots = bots.filter((bot) => bot.id !== id);
        jobs = jobs.filter((job) => job.botId !== id);
      },
      close: async () => {},
    });
    config = loadConfig({
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      HOUSEHOLD_EMAILS: "mom@example.test,dad@example.test",
    });
    created = await createApp(config, runtime, { background: false });
    mom = signIn(created.store, origin, "mom", { email: "mom@example.test" });
    dad = signIn(created.store, origin, "dad", { email: "dad@example.test" });
    created.store.accounts.user({ id: "mom", name: "Mom", email: "mom@example.test" });
    for (const bot of bots) {
      if (bot.ownerId || bot.shared === false) {
        created.store.presentations.savePresentation(bot.id, {
          shared: bot.shared,
          ...(bot.ownerId !== undefined ? { ownerId: bot.ownerId } : {}),
        });
      }
    }
  });

  afterEach(async () => {
    await created?.app.close();
  });

  const put = (url: string, payload: unknown, headers = mom) =>
    created.app.inject({ method: "PUT", url: `/api${url}`, headers, payload: payload as object });
  const main = (botId: string | null, headers = mom) =>
    put("/preferences/main", { botId }, headers);
  const checkIns = (
    payload: { enabled: boolean; everyHours?: number; timezone?: string },
    headers = mom,
  ) => put("/preferences/check-ins", payload, headers);
  const morningBrief = (
    payload: { enabled: boolean; timeOfDay?: string; timezone?: string },
    headers = mom,
  ) => put("/preferences/morning-brief", payload, headers);

  it("accepts only the member's own personal assistant as their main assistant", async () => {
    expect((await main("mom-main")).statusCode).toBe(200);
    expect(created.store.personalState.preferences("mom").mainBotId).toBe("mom-main");

    // Shared assistant cannot be main.
    expect((await main("ranch")).statusCode).toBe(409);
    // Another member's personal assistant is hidden (404).
    expect((await main("dad-diary")).statusCode).toBe(404);
    // Ownerless personal assistant is ineligible (409).
    expect((await main("legacy")).statusCode).toBe(409);
    // Unknown assistant is 404.
    expect((await main("does-not-exist")).statusCode).toBe(404);
    // Dad can still pick his own personal assistant independently.
    expect((await main("dad-diary", dad)).statusCode).toBe(200);
    expect(created.store.personalState.preferences("dad").mainBotId).toBe("dad-diary");
  });

  it("refuses a topic channel as a new main assistant and keeps one that already is", async () => {
    created.store.channels.register({
      botId: "mom-notes",
      parentBotId: "mom-main",
      ownerId: "mom",
      topic: "Trip",
    });
    expect((await main("mom-main")).statusCode).toBe(200);

    const refused = await main("mom-notes");
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      code: "main_topic_channel",
      error:
        "Notes is a topic channel, so it can't be your main assistant. Choose an assistant instead.",
    });
    expect(created.store.personalState.preferences("mom").mainBotId).toBe("mom-main");

    // A household whose main assistant is already a channel keeps working until they switch.
    created.store.personalState.savePreferences("mom", {
      ...created.store.personalState.preferences("mom"),
      mainBotId: "mom-notes",
    });
    expect((await main("mom-notes")).statusCode).toBe(200);
    expect(
      (await checkIns({ enabled: true, everyHours: 2, timezone: "America/Chicago" })).statusCode,
    ).toBe(200);
    expect(
      (await morningBrief({ enabled: true, timeOfDay: "07:30", timezone: "America/Chicago" }))
        .statusCode,
    ).toBe(200);
    expect(jobs.map((job) => job.botId)).toEqual(["mom-notes", "mom-notes"]);

    // Clients learn which assistants are channels, so they can leave them out of the picker.
    const shown = (
      await created.app.inject({ method: "GET", url: "/api/bootstrap", headers: mom })
    ).json().bots as Bot[];
    expect(shown.find((bot) => bot.id === "mom-notes")?.topicChannel).toBe(true);
    expect(shown.find((bot) => bot.id === "mom-main")).not.toHaveProperty("topicChannel");

    expect((await main(null)).statusCode).toBe(200);
    expect((await main("mom-notes")).statusCode).toBe(409);
  });

  it("manages check-ins and morning brief routines cleanly across updates, switches, and clear", async () => {
    // Refuses enabling before a main assistant is chosen.
    expect(
      (await checkIns({ enabled: true, everyHours: 2, timezone: "America/Chicago" })).statusCode,
    ).toBe(409);
    expect(
      (await morningBrief({ enabled: true, timeOfDay: "07:30", timezone: "America/Chicago" }))
        .statusCode,
    ).toBe(409);

    expect((await main("mom-main")).statusCode).toBe(200);

    // Enable check-ins and morning brief.
    expect(
      (await checkIns({ enabled: true, everyHours: 2, timezone: "America/Chicago" })).statusCode,
    ).toBe(200);
    expect(
      (await morningBrief({ enabled: true, timeOfDay: "07:30", timezone: "America/Chicago" }))
        .statusCode,
    ).toBe(200);
    expect(jobs).toHaveLength(2);
    expect(jobs.map((job) => [job.botId, job.name, job.schedule])).toEqual([
      ["mom-main", "Check-ins", "every 120m"],
      ["mom-main", "Morning brief", "30 7 * * *"],
    ]);
    expect(created.store.checkIns.current()).toHaveLength(1);
    expect(created.store.checkIns.currentBriefs()).toHaveLength(1);

    // Updating cadence/time edits existing routines in place rather than duplicating.
    expect(
      (await checkIns({ enabled: true, everyHours: 4, timezone: "America/New_York" })).statusCode,
    ).toBe(200);
    expect(
      (await morningBrief({ enabled: true, timeOfDay: "08:15", timezone: "America/New_York" }))
        .statusCode,
    ).toBe(200);
    expect(jobs).toHaveLength(2);
    expect(jobs.map((job) => [job.name, job.schedule, job.timezone])).toEqual([
      ["Check-ins", "every 240m", "America/New_York"],
      ["Morning brief", "15 8 * * *", "America/New_York"],
    ]);

    // Switching main assistant removes old managed routines and turns them off until re-enabled.
    expect((await main("mom-notes")).statusCode).toBe(200);
    expect(jobs).toEqual([]);
    expect(created.store.personalState.preferences("mom")).toMatchObject({
      mainBotId: "mom-notes",
      checkIns: { enabled: false },
      morningBrief: { enabled: false },
    });

    // Clearing main assistant sets mainBotId to undefined.
    expect((await main(null)).statusCode).toBe(200);
    expect(jobs).toEqual([]);
    const prefs = created.store.personalState.preferences("mom");
    expect(prefs.mainBotId).toBeUndefined();
    expect(prefs.checkIns?.enabled).toBe(false);
    expect(prefs.morningBrief?.enabled).toBe(false);
  });

  it("preserves concurrent preference updates saved while choosing a main assistant", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const atListBots = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const realListBots = runtime.listBots;
    runtime.listBots = async () => {
      entered();
      await held;
      return realListBots();
    };

    const choosing = main("mom-main");
    await atListBots;
    const favorite = { provider: "openai", model: "gpt-5" };
    const savedModels = await put("/preferences/models", { modelFavorites: [favorite] });
    expect(savedModels.statusCode).toBe(200);
    release();

    const chosen = await choosing;
    expect(chosen.statusCode).toBe(200);
    expect(created.store.personalState.preferences("mom")).toMatchObject({
      mainBotId: "mom-main",
      modelFavorites: [favorite],
    });
  });

  const managedCases = [
    {
      label: "check-ins",
      save: (enabled: boolean, update = false) =>
        checkIns({ enabled, everyHours: update ? 4 : 2, timezone: "America/Chicago" }),
    },
    {
      label: "morning brief",
      save: (enabled: boolean, update = false) =>
        morningBrief({
          enabled,
          timeOfDay: update ? "08:00" : "07:30",
          timezone: "America/Chicago",
        }),
    },
  ] as const;

  it.each(managedCases)(
    "clears obsolete recipients when updating $label hits NotFound and recreates it",
    async ({ save }) => {
      expect((await main("mom-main")).statusCode).toBe(200);
      expect((await save(true)).statusCode).toBe(200);
      const oldJob = jobs[0]!;
      expect(created.store.routines.getRoutineRecipients("mom-main", oldJob.id)).toEqual(["mom"]);

      const realSave = runtime.saveRoutine;
      runtime.saveRoutine = async (input, id) => {
        if (id === oldJob.id) throw new NotFound("Routine vanished");
        return realSave(input, id);
      };

      expect((await save(true, true)).statusCode).toBe(200);
      const newJob = jobs.find((job) => job.id !== oldJob.id)!;
      expect(created.store.routines.getRoutineRecipients("mom-main", oldJob.id)).toEqual([]);
      expect(created.store.routines.getRoutineRecipients("mom-main", newJob.id)).toEqual(["mom"]);
    },
  );

  it.each(managedCases)(
    "keeps the existing $label routine when an in-place update fails for another reason",
    async ({ save }) => {
      expect((await main("mom-main")).statusCode).toBe(200);
      expect((await save(true)).statusCode).toBe(200);
      const oldJob = jobs[0]!;

      const realSave = runtime.saveRoutine;
      runtime.saveRoutine = async (input, id) => {
        if (id === oldJob.id)
          throw Object.assign(new Error("Runtime unavailable"), { statusCode: 502 });
        return realSave(input, id);
      };

      expect((await save(true, true)).statusCode).toBe(502);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.id).toBe(oldJob.id);
      expect(created.store.routines.getRoutineRecipients("mom-main", oldJob.id)).toEqual(["mom"]);
    },
  );

  it("removes managed routines and clears mainBotId when the main assistant is shared or deleted", async () => {
    expect((await main("mom-main")).statusCode).toBe(200);
    expect((await checkIns({ enabled: true, everyHours: 1, timezone: "UTC" })).statusCode).toBe(
      200,
    );
    expect(
      (await morningBrief({ enabled: true, timeOfDay: "06:00", timezone: "UTC" })).statusCode,
    ).toBe(200);
    expect(jobs).toHaveLength(2);

    // Sharing without confirmation is refused with 409 main_share_confirmation_required.
    const unconfirmed = await created.app.inject({
      method: "PATCH",
      url: "/api/bots/mom-main",
      headers: mom,
      payload: {
        name: "Sage",
        instructions: "Help the family",
        model: "test",
        shared: true,
      },
    });
    expect(unconfirmed.statusCode).toBe(409);
    expect(unconfirmed.json().code).toBe("main_share_confirmation_required");
    expect(unconfirmed.json().error).toBe(
      "This is your main assistant. Sharing it ends that and turns off its check-ins and morning brief.",
    );

    // Sharing with confirmation turns off check-ins & morning brief and removes their routines.
    const shared = await created.app.inject({
      method: "PATCH",
      url: "/api/bots/mom-main",
      headers: mom,
      payload: {
        name: "Sage",
        instructions: "Help the family",
        model: "test",
        shared: true,
        confirmMainCleared: true,
      },
    });
    expect(shared.statusCode).toBe(200);
    expect(jobs).toEqual([]);
    const afterShare = created.store.personalState.preferences("mom");
    expect(afterShare.mainBotId).toBeUndefined();
    expect(afterShare).toMatchObject({
      checkIns: { enabled: false },
      morningBrief: { enabled: false },
    });

    // Re-pick mom-notes and delete it.
    expect((await main("mom-notes")).statusCode).toBe(200);
    expect((await checkIns({ enabled: true, everyHours: 2, timezone: "UTC" })).statusCode).toBe(
      200,
    );
    const del = await created.app.inject({
      method: "DELETE",
      url: "/api/bots/mom-notes",
      headers: mom,
    });
    expect(del.statusCode).toBe(200);
    expect(jobs).toEqual([]);
    expect(created.store.personalState.preferences("mom").mainBotId).toBeUndefined();
  });

  it("keeps mainBotId and managed routines intact when sharing fails on saveBot or routine privacy", async () => {
    expect((await main("mom-main")).statusCode).toBe(200);
    expect((await checkIns({ enabled: true, everyHours: 1, timezone: "UTC" })).statusCode).toBe(
      200,
    );
    expect(
      (await morningBrief({ enabled: true, timeOfDay: "06:00", timezone: "UTC" })).statusCode,
    ).toBe(200);
    expect(jobs).toHaveLength(2);
    const savedJobs = structuredClone(jobs);

    // 1. Runtime saveBot failure leaves main assistant, preferences, presentation, and routines untouched.
    const originalSaveBot = runtime.saveBot;
    runtime.saveBot = async () => {
      throw Object.assign(new Error("Runtime rejected share"), { statusCode: 502 });
    };
    const failedSave = await created.app.inject({
      method: "PATCH",
      url: "/api/bots/mom-main",
      headers: mom,
      payload: {
        name: "Sage",
        instructions: "Help the family",
        model: "test",
        shared: true,
        confirmMainCleared: true,
      },
    });
    expect(failedSave.statusCode).toBe(502);
    expect(jobs).toEqual(savedJobs);
    expect(created.store.checkIns.current()).toHaveLength(1);
    expect(created.store.checkIns.currentBriefs()).toHaveLength(1);
    expect(created.store.presentations.presentation("mom-main")).toMatchObject({
      shared: false,
      ownerId: "mom",
    });
    expect(created.store.personalState.preferences("mom")).toMatchObject({
      mainBotId: "mom-main",
      checkIns: { enabled: true },
      morningBrief: { enabled: true },
    });

    // 2. Unreadable routine room check (409 routine_rooms_unknown) also leaves everything untouched.
    runtime.saveBot = originalSaveBot;
    jobs.push({
      id: "room-routine",
      botId: "mom-main",
      name: "Room post",
      schedule: "0 8 * * *",
      prompt: "Post summary",
      enabled: true,
      roomIds: ["room-1"],
    });
    runtime.groupRequest = async () => {
      throw new Error("groups offline");
    };
    const blocked = await created.app.inject({
      method: "PATCH",
      url: "/api/bots/mom-main",
      headers: mom,
      payload: {
        name: "Sage",
        instructions: "Help the family",
        model: "test",
        shared: true,
        confirmMainCleared: true,
      },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().code).toBe("routine_rooms_unknown");
    expect(jobs).toHaveLength(savedJobs.length + 1);
    expect(created.store.checkIns.current()).toHaveLength(1);
    expect(created.store.checkIns.currentBriefs()).toHaveLength(1);
    expect(created.store.personalState.preferences("mom")).toMatchObject({
      mainBotId: "mom-main",
      checkIns: { enabled: true },
      morningBrief: { enabled: true },
    });
  });

  it("treats silent or empty check-in runs as quiet while letting substantive answers notify", async () => {
    expect((await main("mom-main")).statusCode).toBe(200);
    expect((await checkIns({ enabled: true, everyHours: 2, timezone: "UTC" })).statusCode).toBe(
      200,
    );
    const jobId = jobs[0]!.id;
    expect(
      created.store.checkIns.quiet({
        botId: "mom-main",
        routineId: jobId,
        kind: "completed",
        body: "[SILENT]",
      }),
    ).toBe(true);
    expect(
      created.store.checkIns.quiet({
        botId: "mom-main",
        routineId: jobId,
        kind: "completed",
        body: "   ",
      }),
    ).toBe(true);
    expect(
      created.store.checkIns.quiet({
        botId: "mom-main",
        routineId: jobId,
        kind: "failed",
        body: "Timed out",
      }),
    ).toBe(true);
    expect(
      created.store.checkIns.quiet({
        botId: "mom-main",
        routineId: jobId,
        kind: "completed",
        body: "The plumber confirmed for 2pm.",
      }),
    ).toBe(false);
  });

  it("trims channel topics before enforcing CHANNEL_TOPIC_MAX on POST /api/channels", async () => {
    runtime.botDetail = async (id) => bots.find((row) => row.id === id) as Bot;
    runtime.saveBot = async (input) =>
      botFixture({
        id: input.name.toLowerCase().replace(/[^a-z0-9]+/g, ""),
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
        shared: input.shared,
      });
    expect((await main("mom-main")).statusCode).toBe(200);
    expect(
      (
        await created.app.inject({
          method: "POST",
          url: "/api/channels",
          headers: mom,
          payload: { topic: "   " },
        })
      ).statusCode,
    ).toBe(400);
    const tooLong = await created.app.inject({
      method: "POST",
      url: "/api/channels",
      headers: mom,
      payload: { topic: "c".repeat(CHANNEL_TOPIC_MAX + 1) },
    });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().error).toBe("Invalid request");
    expect(
      (
        await created.app.inject({
          method: "POST",
          url: "/api/channels",
          headers: mom,
          payload: { topic: `  ${"c".repeat(CHANNEL_TOPIC_MAX)}  ` },
        })
      ).statusCode,
    ).toBe(200);
  });
});
