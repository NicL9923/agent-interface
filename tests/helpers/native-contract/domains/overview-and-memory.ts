import { expect } from "vitest";
import type { RuntimeEvent } from "../../../../src/shared/types.js";
import { at } from "../fixtures.js";
import { GENERATED_FILE, type ContractDomain } from "../harness.js";
import {
  completeActiveTurns,
  createAndRunMorningRoutine,
  injectJson,
  runTalkAsk,
  seedBotsAndMessages,
  seedDinnerGroup,
  seedGardenDeliverable,
  seedGardenDrafts,
  seedHouseholdProfile,
  startActiveGardenTurn,
  startActiveHouseholdTurn,
  uploadPantryFile,
} from "../scenarios.js";

export const todayAndSearchDomain: ContractDomain = {
  name: "today, automations, and search",
  fixtures: ["automations", "automations-week", "today", "today-reviewed", "today-seen", "search"],
  async run(ctx) {
    await seedBotsAndMessages(ctx);
    await seedHouseholdProfile(ctx);
    const uploadedFile = await uploadPantryFile(ctx);
    const household = await startActiveHouseholdTurn(ctx, uploadedFile);
    const garden = await startActiveGardenTurn(ctx);
    await completeActiveTurns(ctx, household, garden);
    await runTalkAsk(ctx);
    seedDinnerGroup(ctx);
    const { morningId } = await createAndRunMorningRoutine(ctx);

    const event = {
      id: "event-dinner",
      botId: "household",
      runId: "run-dinner",
      routineId: morningId,
      kind: "completed",
      title: "Dinner plan ready",
      body: "Five dinners and a grocery list.",
      occurredAt: at("11:05"),
      files: [GENERATED_FILE],
    } satisfies RuntimeEvent;
    ctx.store.events.recordEvents([event], "cursor-1");
    ctx.setArchiveOffline(true);
    ctx.store.usage.setBackgroundLimit(5_000_000);
    await ctx.record("automations", "GET", "/api/automations");
    await ctx.record("automations-week", "GET", "/api/automations?days=7");
    seedGardenDrafts(ctx);
    const today = await ctx.record<{ generatedAt: string; frontier: string }>(
      "today",
      "GET",
      "/api/today",
    );
    await ctx.record("today-reviewed", "PUT", "/api/today/reviewed", {
      botId: "garden",
      messageId: "garden-draft-1",
      cardId: "pickup2__revises__pickup",
    });
    await ctx.record("today-seen", "PUT", "/api/today/seen", {
      seenAt: today.generatedAt,
      frontier: today.frontier,
    });
    await ctx.record("search", "GET", "/api/search?q=dinners");
    ctx.setArchiveOffline(false);
  },
};

export const historyAndDeliverablesDomain: ContractDomain = {
  name: "history, saved, channels, and deliverables",
  fixtures: [
    "history",
    "saved-session",
    "saved-routine",
    "saved-replies",
    "saved",
    "channel-create",
    "channels",
    "deliverables",
    "deliverables-filtered",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);
    await seedHouseholdProfile(ctx);
    const uploadedFile = await uploadPantryFile(ctx);
    const household = await startActiveHouseholdTurn(ctx, uploadedFile);
    const garden = await startActiveGardenTurn(ctx);
    await completeActiveTurns(ctx, household, garden);
    await runTalkAsk(ctx);
    seedDinnerGroup(ctx);
    const { morningId, resultId } = await createAndRunMorningRoutine(ctx);

    await ctx.record("history", "GET", "/api/bots/household/history/household?offset=0");
    await ctx.record("saved-session", "POST", "/api/saved", {
      botId: "household",
      kind: "session",
      sessionId: "household",
      messageId: "message-assistant",
      offset: 0,
      title: "Five dinners",
    });
    await ctx.record("saved-routine", "POST", "/api/saved", {
      botId: "household",
      kind: "routine",
      routineId: morningId,
      resultId,
      title: "Dinner ideas",
    });
    await ctx.record("saved-replies", "GET", "/api/bots/household/history/household/saved");
    await ctx.record("saved", "GET", "/api/saved");

    await injectJson(ctx, "PUT", "/api/preferences/main", { botId: "garden" });
    const channel = await ctx.record<{ channel: unknown }>(
      "channel-create",
      "POST",
      "/api/channels",
      {
        requestId: "00000000-0000-4000-8000-000000000098",
        topic: "Trips",
        description: "Plan visits to public gardens.",
      },
    );
    await ctx.record("channels", "GET", "/api/channels");
    const home = await ctx.app.inject({
      url: "/api/bootstrap?roster=lean",
      headers: { authorization: ctx.authorization },
    });
    expect(home.json().channels).toEqual([channel.channel]);

    seedGardenDrafts(ctx);
    seedGardenDeliverable(ctx);
    await ctx.record("deliverables", "GET", "/api/deliverables?kind=all");
    await ctx.record(
      "deliverables-filtered",
      "GET",
      "/api/deliverables?kind=card&botId=garden&q=Itinerary",
    );
  },
};

export const memoryAndLearningDomain: ContractDomain = {
  name: "memory and learning",
  fixtures: [
    "memory",
    "memory-save",
    "memory-delete",
    "learning",
    "learning-settings",
    "learning-approve",
    "learning-reject",
    "learning-revisions",
    "learning-undo",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);

    // Native profile memory (WildBots SQLite store).
    const emptyMemory = await ctx.app.inject({
      method: "GET",
      url: "/api/bots/household/memory",
      headers: { authorization: ctx.authorization },
    });
    expect(emptyMemory.statusCode).toBe(200);
    const seedMemory = await ctx.app.inject({
      method: "PATCH",
      url: "/api/bots/household/memory/memory",
      headers: { authorization: ctx.authorization },
      payload: {
        revision: emptyMemory.json().documents[0].revision,
        entries: [{ text: "The household prefers vegetarian dinners." }],
      },
    });
    expect(seedMemory.statusCode, seedMemory.body).toBe(200);
    const currentMemory = await ctx.record<{
      documents: { target: string; revision: string; entries: { id: string; text: string }[] }[];
    }>("memory", "GET", "/api/bots/household/memory");
    const savedMemory = await ctx.record<{
      documents: { target: string; revision: string; entries: { id: string; text: string }[] }[];
    }>("memory-save", "PATCH", "/api/bots/household/memory/memory", {
      revision: currentMemory.documents[0]!.revision,
      entries: [
        currentMemory.documents[0]!.entries[0]!,
        { text: "Prefer local seasonal produce." },
      ],
    });
    const secondEntry = savedMemory.documents[0]!.entries.find(
      (entry) => entry.text === "Prefer local seasonal produce.",
    );
    expect(secondEntry).toBeDefined();
    await ctx.record("memory-delete", "DELETE", "/api/bots/household/memory/memory", {
      revision: savedMemory.documents[0]!.revision,
      entryId: secondEntry!.id,
    });

    // Learning proposals: overview, settings, approve, reject, revisions, undo.
    const pendingSkill = ctx.store.memory.proposeSkillEdit(
      "household",
      {
        op: "update",
        slug: "meal-planning",
        body: "# Meal planning\nPlan five vegetarian dinners and check pantry staples.",
      },
      { reason: "Include pantry check before building the list", origin: "learning" },
    );
    if (pendingSkill.status !== "pending") throw new Error("Expected pending skill update");
    const proposalId = pendingSkill.revision.id;
    const learning = await ctx.record<{ pending: unknown[] }>(
      "learning",
      "GET",
      "/api/bots/household/learning",
    );
    // Today and Settings use one full comparison and require the same pending revision.
    const reviewing = await ctx.app.inject({
      method: "GET",
      url: "/api/today",
      headers: { authorization: ctx.authorization },
    });
    expect(reviewing.statusCode).toBe(200);
    expect(reviewing.json().learningProposals).toContainEqual({
      botId: "household",
      botName: "Household",
      revision: learning.pending[0],
    });
    await ctx.record("learning-settings", "PUT", "/api/bots/household/learning/settings", {
      autoApply: false,
    });
    await ctx.record(
      "learning-approve",
      "POST",
      `/api/bots/household/learning/proposals/${proposalId}/approve`,
      {},
    );
    ctx.fixtures.get("learning-approve")!.request =
      "POST /api/bots/household/learning/proposals/normalized-revision/approve";
    const pendingReject = ctx.store.memory.proposeSkillEdit(
      "household",
      {
        op: "update",
        slug: "meal-planning",
        body: "# Meal planning\nOrder takeout every night.",
      },
      { reason: "Alternative dinner shortcut", origin: "learning" },
    );
    if (pendingReject.status !== "pending") throw new Error("Expected pending reject skill update");
    await ctx.record(
      "learning-reject",
      "POST",
      `/api/bots/household/learning/proposals/${pendingReject.revision.id}/reject`,
      {},
    );
    ctx.fixtures.get("learning-reject")!.request =
      "POST /api/bots/household/learning/proposals/normalized-revision/reject";
    await ctx.record("learning-revisions", "GET", "/api/bots/household/learning/revisions");
    await ctx.record(
      "learning-undo",
      "POST",
      `/api/bots/household/learning/revisions/${proposalId}/undo`,
      {},
    );
    ctx.fixtures.get("learning-undo")!.request =
      "POST /api/bots/household/learning/revisions/normalized-revision/undo";
  },
};
