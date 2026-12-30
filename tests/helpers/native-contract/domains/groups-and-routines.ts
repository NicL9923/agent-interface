import { expect } from "vitest";
import type { Routine } from "../../../../src/shared/types.js";
import { IDS, waitUntil } from "../fixtures.js";
import type { ContractDomain } from "../harness.js";
import { seedBotsAndMessages, seedDinnerGroup, seedHouseholdProfile } from "../scenarios.js";

export const groupsDomain: ContractDomain = {
  name: "groups",
  fixtures: [
    "groups",
    "group-create",
    "group-update",
    "group-message",
    "group-state",
    "group-log",
    "group-log-state",
    "group-stop",
    "group-context",
    "group-archive",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);
    await seedHouseholdProfile(ctx);
    seedDinnerGroup(ctx);

    await ctx.record("groups", "GET", "/api/groups");
    const createdGroup = await ctx.record<{ room: { room_id: string } }>(
      "group-create",
      "POST",
      "/api/groups",
      {
        requestId: IDS.group,
        name: "Weekend crew",
        botIds: ["household", "garden"],
      },
    );
    await ctx.record("group-update", "PATCH", "/api/groups/room-dinner", {
      requestId: IDS.groupUpdate,
      rosterReview: {
        currentBotIds: ["household", "garden"],
        proposedBotIds: ["household", "garden"],
        currentAudience: "private",
        proposedAudience: "private",
        shareConversation: false,
      },
      name: "Dinner team",
      botIds: ["household", "garden"],
      maxRounds: 3,
    });
    await ctx.record("group-message", "POST", "/api/groups/room-dinner/messages", {
      requestId: IDS.groupMessage,
      threadId: "thread-1",
      text: "Plan dinners together",
    });
    await waitUntil(async () => {
      const state = await ctx.app.inject({
        method: "GET",
        url: "/api/groups/room-dinner",
        headers: { authorization: ctx.authorization },
      });
      return state.json().driver_status?.working === true;
    }, "group room turn to start");
    await ctx.record("group-state", "GET", "/api/groups/room-dinner");
    await ctx.record("group-log", "GET", "/api/groups/room-dinner/log?since=0");
    await ctx.record("group-log-state", "GET", "/api/groups/room-dinner/log?since=0&state=1");
    await ctx.record("group-stop", "POST", "/api/groups/room-dinner/stop", {
      requestId: IDS.groupStop,
    });
    await ctx.record("group-context", "POST", "/api/groups/room-dinner/context", {
      requestId: IDS.groupContext,
      expectedRoster: { botIds: ["household", "garden"], audience: "private" },
      purpose: "Plan the week's dinners.",
      notes: "No mushrooms.",
      leadMemberId: "garden",
    });
    await ctx.record("group-archive", "DELETE", `/api/groups/${createdGroup.room.room_id}`);
  },
};

export const routinesDomain: ContractDomain = {
  name: "routines",
  fixtures: [
    "routine-create",
    "routine-save",
    "routine-conflict",
    "routines",
    "routine-templates",
    "routine-preview",
    "routine-preview-weekly",
    "routine-run",
    "routine-run-receipt",
    "routine-results",
    "routine-output",
    "routine-runs",
    "routine-stop",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);
    await seedHouseholdProfile(ctx);
    seedDinnerGroup(ctx);

    ctx.claudeRaw.onTurn = (spec, session, input) => {
      if (!spec.sessionKey.startsWith("routine-")) return;
      queueMicrotask(() => {
        session.emit({
          type: "text.delta",
          turnId: input.turnId,
          delta: "Five dinners and a grocery list.",
        });
        session.emit({
          type: "turn.completed",
          turnId: input.turnId,
          text: "Five dinners and a grocery list.",
        });
      });
    };
    try {
      const createdMorning = await ctx.record<Routine>("routine-create", "POST", "/api/routines", {
        botId: "household",
        name: "Morning brief",
        prompt: "Prepare a morning brief.",
        schedule: "0 7 * * *",
        enabled: true,
        recipientIds: ["local-one", "local-two"],
        roomIds: ["room-dinner"],
        timezone: "America/Chicago",
        quietHours: { start: "22:00", end: "07:00" },
        missedPolicy: "skip",
      });
      const morningId = createdMorning.id;
      const gardenRoutineRes = await ctx.app.inject({
        method: "POST",
        url: "/api/routines",
        headers: { authorization: ctx.authorization },
        payload: {
          botId: "garden",
          name: "Watering reminder",
          prompt: "Remind me to water.",
          schedule: "0 18 * * *",
          enabled: false,
          recipientIds: ["local-one"],
          timezone: "America/Chicago",
        },
      });
      expect(gardenRoutineRes.statusCode, gardenRoutineRes.body).toBe(200);
      // A routine with a script, so clients decode who answers for it. The route's check is tested apart.
      const garden = gardenRoutineRes.json<Routine>();
      await ctx.harnessRuntime.saveRoutine({ ...garden, script: "water.sh" }, garden.id, {
        scriptAuthorId: "local-one",
      });
      await ctx.record("routine-save", "PUT", `/api/routines/${morningId}`, {
        revision: createdMorning.revision,
        botId: "household",
        name: "Morning brief",
        prompt: "Prepare a morning brief.",
        schedule: "0 7 * * *",
        enabled: true,
        recipientIds: ["local-one", "local-two"],
        roomIds: ["room-dinner"],
        timezone: "America/Chicago",
        quietHours: { start: "22:00", end: "07:00" },
        missedPolicy: "skip",
        allowUnattendedActions: true,
      });
      const staleRoutine = await ctx.app.inject({
        method: "PUT",
        url: `/api/routines/${morningId}`,
        headers: { authorization: ctx.authorization },
        payload: createdMorning,
      });
      expect(staleRoutine.statusCode).toBe(409);
      ctx.fixtures.set("routine-conflict", {
        request: `PUT /api/routines/${morningId}`,
        response: staleRoutine.json(),
      });
      await ctx.record("routines", "GET", "/api/routines");
      await ctx.record("routine-templates", "GET", "/api/routines/templates");
      await ctx.record("routine-preview", "POST", "/api/routines/preview", {
        botId: "household",
        schedule: "0 7 * * *",
        timezone: "Pacific/Honolulu",
      });
      await ctx.record("routine-preview-weekly", "POST", "/api/routines/preview", {
        botId: "household",
        schedule: "0 16 * * 0",
        timezone: "America/Chicago",
      });
      await ctx.record("routine-run", "POST", `/api/routines/${morningId}/run`, {
        requestId: IDS.run,
      });
      await waitUntil(async () => {
        const check = await ctx.app.inject({
          method: "GET",
          url: `/api/routines/${morningId}/runs/${IDS.run}`,
          headers: { authorization: ctx.authorization },
        });
        return check.json().status === "completed";
      }, "routine trial to complete");
      await ctx.record("routine-run-receipt", "GET", `/api/routines/${morningId}/runs/${IDS.run}`);
      // A group chat that could not take the post, so clients decode how a run reports it.
      ctx.store.nativeRoutines.recordRoomFailure(
        ctx.store.nativeRoutines.listRuns(morningId)[0]!.id,
        "room-dinner",
        "Dinner plans",
      );
      const results = await ctx.record<{ id: string }[]>(
        "routine-results",
        "GET",
        `/api/bots/household/routines/${morningId}/results`,
      );
      expect(results.length).toBeGreaterThan(0);
      const resultId = results[0]!.id;
      await ctx.record(
        "routine-output",
        "GET",
        `/api/bots/household/routines/${morningId}/results/${resultId}`,
      );
      await ctx.record("routine-runs", "GET", "/api/bots/household/routine-runs");
      await ctx.record("routine-stop", "POST", `/api/routines/${morningId}/stop`, {});
    } finally {
      ctx.claudeRaw.onTurn = undefined;
    }
  },
};
