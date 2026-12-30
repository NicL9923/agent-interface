import { expect } from "vitest";
import type { FileRef, Routine } from "../../../src/shared/types.js";
import { at, IDS, multipart, waitUntil } from "./fixtures.js";
import {
  ARCHIVE_AVATAR,
  currentOsUser,
  GARDEN_AVATAR,
  HOUSEHOLD_AVATAR,
  PREFERENCES,
  SEEDED_MESSAGES,
  type ContractContext,
  type FakeSession,
} from "./harness.js";

/** Helper to invoke an endpoint through Fastify without adding it to the domain's recorded fixtures. */
export async function injectJson<T = unknown>(
  ctx: ContractContext,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const response = await ctx.app.inject({
    method,
    url,
    ...(payload !== undefined ? { payload: payload as string | object } : {}),
    headers: { authorization: ctx.authorization, ...headers },
  });
  expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(200);
  return response.json<T>();
}

/** Provisions native harness credentials, household/garden/archive bots, active skill, and seeded transcript. */
export async function seedBotsAndMessages(ctx: ContractContext) {
  ctx.store.managedBots.upsertCredential({
    id: "cred-claude",
    label: "Household Claude",
    kind: "subscription",
    source: "cli_login",
    vendor: "anthropic",
    ownerId: "local-one",
    osUser: currentOsUser,
    allowedHarnesses: ["claude-code"],
    accountLabel: "one@localhost.invalid",
  });
  ctx.store.managedBots.upsertCredential({
    id: "cred-codex",
    label: "Household Codex",
    kind: "subscription",
    source: "cli_login",
    vendor: "openai",
    ownerId: "local-one",
    osUser: currentOsUser,
    allowedHarnesses: ["codex"],
    accountLabel: "one@localhost.invalid",
  });

  await ctx.harnessRuntime.saveBot({
    name: "Household",
    description: "Plans meals and errands",
    instructions: "Be concise.",
    harness: "claude-code",
    model: "claude-sonnet",
    provider: "anthropic",
    credentialId: "cred-claude",
    enabledMcpServers: ["calendar"],
    enabledTools: ["terminal", "web"],
    shared: true,
  });
  await ctx.harnessRuntime.saveBot({
    name: "Garden",
    description: "Tracks planting and watering.",
    instructions: "Be practical.",
    harness: "codex",
    model: "gpt-mini",
    provider: "openai",
    ownerId: "local-one",
    credentialId: "cred-codex",
    shared: false,
  });
  await ctx.harnessRuntime.saveBot({
    name: "Archive",
    description: "Stores seasonal household notes.",
    instructions: "Keep brief notes.",
    harness: "claude-code",
    model: "claude-haiku",
    provider: "anthropic",
    credentialId: "cred-claude",
    shared: true,
  });
  ctx.store.presentations.savePresentation("garden", {
    shared: false,
    ownerId: "local-one",
    avatar: GARDEN_AVATAR,
  });
  ctx.store.presentations.savePresentation("archive", {
    shared: true,
    avatar: ARCHIVE_AVATAR,
  });

  // Seed an active skill so `bot-skills`, `bot-detail`, and `learning` see real native skills.
  const initialSkill = ctx.store.memory.proposeSkillEdit(
    "household",
    {
      op: "create",
      slug: "meal-planning",
      title: "Meal planning",
      description: "Plan balanced meals.",
      body: "# Meal planning\nPlan five vegetarian dinners.",
    },
    { reason: "Seed meal planning skill", origin: "bot" },
  );
  if (initialSkill.status !== "pending") throw new Error("Expected pending initial skill");
  ctx.store.memory.approve("household", initialSkill.revision.id, "user:local-one");

  // Seed a completed historical turn in SQLite transcripts so conversation/history/files/deliverables
  // exercise every message role, card, attachment, progress line, and steered user message.
  ctx.store.transcripts.appendMessages("household", SEEDED_MESSAGES, "harness");
  ctx.store.transcripts.markCanonicalLocal("household");
}

export async function seedHouseholdProfile(ctx: ContractContext) {
  await injectJson(ctx, "PATCH", "/api/preferences", PREFERENCES);
  await injectJson(ctx, "PUT", "/api/bots/household/avatar", HOUSEHOLD_AVATAR);
  await injectJson(ctx, "PUT", "/api/bots/household/voice", { voice: "sage" });
  await injectJson(ctx, "PATCH", "/api/bots/household", {
    confirmModel: true,
    name: "Household",
    description: "Plans meals and errands",
    instructions: "Be concise.",
    model: "claude-sonnet",
    provider: "anthropic",
    enabledMcpServers: ["calendar"],
    shared: true,
  });
}

export async function uploadPantryFile(ctx: ContractContext, recordAs?: string): Promise<FileRef> {
  const upload = multipart("file", "pantry.txt", "text/plain", "Rice, beans, basil");
  if (recordAs) {
    return ctx.record<FileRef>(
      recordAs,
      "POST",
      "/api/bots/household/uploads",
      upload.payload,
      upload.headers,
    );
  }
  return injectJson<FileRef>(
    ctx,
    "POST",
    "/api/bots/household/uploads",
    upload.payload,
    upload.headers,
  );
}

export interface ActiveTurn {
  runId: string;
  session: FakeSession;
}

export async function startActiveHouseholdTurn(
  ctx: ContractContext,
  uploadedFile: FileRef,
  recordAs?: string,
): Promise<ActiveTurn> {
  const payload = {
    requestId: IDS.submission,
    text: "Plan five dinners",
    attachments: [uploadedFile],
  };
  const submitted = recordAs
    ? await ctx.record<{ runId: string }>(recordAs, "POST", "/api/bots/household/messages", payload)
    : await injectJson<{ runId: string }>(ctx, "POST", "/api/bots/household/messages", payload);
  const session = await ctx.claudeRaw.waitForTurn(submitted.runId);
  session.emit({
    type: "tool.started",
    turnId: submitted.runId,
    callId: "call-search",
    name: "web_search",
    arguments: '{"query":"easy dinners"}',
  });
  session.emit({
    type: "tool.completed",
    turnId: submitted.runId,
    callId: "call-search",
    name: "web_search",
    output: '{"ok":true,"url":"https://recipes.example.test"}',
  });
  session.emit({
    type: "tool.started",
    turnId: submitted.runId,
    callId: "call-calendar",
    name: "calendar_read",
    arguments: "{}",
  });
  session.emit({
    type: "tool.completed",
    turnId: submitted.runId,
    callId: "call-calendar",
    name: "calendar_read",
    error: "Calendar access expired.",
  });
  return { runId: submitted.runId, session };
}

export async function startActiveGardenTurn(ctx: ContractContext): Promise<ActiveTurn> {
  const submitted = await ctx.harnessRuntime.submit({
    botId: "garden",
    requestId: IDS.gardenSubmission,
    text: "Check the garden beds",
    attachments: [],
    senderId: "local-one",
  });
  const session = await ctx.codexRaw.waitForTurn(submitted.runId);
  session.emit({
    type: "question.asked",
    turnId: submitted.runId!,
    requestId: "clarify-beds",
    title: "Which beds?",
    prompt: "Which raised beds should I check?",
    questions: [{ id: "beds", question: "Choose beds", options: ["North", "South"] }],
  });
  return { runId: submitted.runId!, session };
}

export async function completeActiveTurns(
  ctx: ContractContext,
  household: ActiveTurn,
  garden: ActiveTurn,
) {
  household.session.emit({
    type: "usage.reported",
    turnId: household.runId,
    inputTokens: 48000,
    cachedInputTokens: 120000,
    outputTokens: 9100,
    cost: { usd: 0.42 },
  });
  household.session.emit({
    type: "turn.completed",
    turnId: household.runId,
    text: "Updated the five dinners for this week.",
  });
  garden.session.emit({
    type: "turn.completed",
    turnId: garden.runId,
    text: "Checked the raised beds.",
  });
  await waitUntil(async () => {
    const bots = await ctx.harnessRuntime.listBots();
    return bots.every((bot) => bot.activity === "idle");
  }, "bots to return to idle");
}

export async function runTalkAsk(ctx: ContractContext, recordAs?: string) {
  ctx.claudeRaw.onTurn = (_spec, session, input) => {
    // Defer past microtasks so talk.ts attaches its runtime watcher before turn.completed fires.
    setImmediate(() => {
      session.emit({
        type: "text.delta",
        turnId: input.turnId,
        delta: "We have basil and tomatoes ready.",
      });
      session.emit({
        type: "turn.completed",
        turnId: input.turnId,
        text: "We have basil and tomatoes ready.",
      });
    });
  };
  try {
    const payload = { requestId: IDS.talkAsk, request: "What is in the pantry?" };
    if (recordAs) {
      await ctx.record(recordAs, "POST", "/api/bots/household/talk/ask", payload);
    } else {
      await injectJson(ctx, "POST", "/api/bots/household/talk/ask", payload);
    }
  } finally {
    ctx.claudeRaw.onTurn = undefined;
  }
}

export function seedDinnerGroup(ctx: ContractContext) {
  ctx.store.nativeGroups.createRoom(
    {
      id: "room-dinner",
      name: "Dinner team",
      leadBotId: "garden",
      memberBotIds: ["household", "garden"],
      description: "Plan the week's dinners.",
      maxRounds: 3,
      createdBy: "local-one",
    },
    Date.parse(at("10:00")),
  );
  ctx.store.nativeGroups.setRoomContextExtras("room-dinner", {
    notes: "No mushrooms.\nBudget is $120.",
    routing: "lead",
  });
}

export async function createAndRunMorningRoutine(
  ctx: ContractContext,
): Promise<{ morningId: string; resultId: string }> {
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
    const createdMorning = await injectJson<Routine>(ctx, "POST", "/api/routines", {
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
    const garden = await injectJson<Routine>(ctx, "POST", "/api/routines", {
      botId: "garden",
      name: "Watering reminder",
      prompt: "Remind me to water.",
      schedule: "0 18 * * *",
      enabled: false,
      recipientIds: ["local-one"],
      timezone: "America/Chicago",
    });
    await ctx.harnessRuntime.saveRoutine({ ...garden, script: "water.sh" }, garden.id, {
      scriptAuthorId: "local-one",
    });
    await injectJson(ctx, "PUT", `/api/routines/${createdMorning.id}`, {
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
    await injectJson(ctx, "POST", `/api/routines/${createdMorning.id}/run`, {
      requestId: IDS.run,
    });
    await waitUntil(async () => {
      const check = await injectJson<{ status: string }>(
        ctx,
        "GET",
        `/api/routines/${createdMorning.id}/runs/${IDS.run}`,
      );
      return check.status === "completed";
    }, "routine trial to complete");
    ctx.store.nativeRoutines.recordRoomFailure(
      ctx.store.nativeRoutines.listRuns(createdMorning.id)[0]!.id,
      "room-dinner",
      "Dinner plans",
    );
    const results = await injectJson<{ id: string }[]>(
      ctx,
      "GET",
      `/api/bots/household/routines/${createdMorning.id}/results`,
    );
    expect(results.length).toBeGreaterThan(0);
    return { morningId: createdMorning.id, resultId: results[0]!.id };
  } finally {
    ctx.claudeRaw.onTurn = undefined;
  }
}

export function seedGardenDrafts(ctx: ContractContext) {
  const email = {
    id: "pickup",
    type: "email",
    title: "Arrange pickup",
    to: ["coop@example.test"],
    body: "Can we collect the plants on Friday?",
  };
  const gardenDrafts = [
    [email],
    [
      {
        ...email,
        id: "pickup2__revises__pickup",
        body: "Can we collect the plants on Saturday?",
      },
      { type: "event", id: "visit", title: "Collect plants", start: "2026-10-03T10:00:00-05:00" },
    ],
  ];
  ctx.store.transcripts.appendMessages(
    "garden",
    gardenDrafts.map((cards, i) => ({
      id: `garden-draft-${i}`,
      role: "assistant" as const,
      text: "Drafts ready.\n```agent-ui\n" + JSON.stringify({ version: 1, cards }) + "\n```",
      createdAt: at(i ? "11:59" : "11:58"),
    })),
    "harness",
  );
}

export function seedGardenDeliverable(ctx: ContractContext) {
  const itinerary = {
    id: "trip",
    type: "itinerary",
    title: "Saturday in Austin",
    items: [{ id: "stop", title: "Botanical garden", time: "10 AM" }],
  };
  const view = { version: 1, title: "Trip budget", html: "<p>$45</p>" };
  ctx.store.transcripts.appendMessages(
    "garden",
    [
      {
        id: "garden-reply",
        role: "assistant",
        createdAt: at("11:55"),
        text: [
          "```wildbots-html",
          JSON.stringify(view),
          "```",
          "```agent-ui",
          JSON.stringify({ version: 1, cards: [itinerary] }),
          "```",
        ].join("\n"),
      },
    ],
    "harness",
  );
}

export async function createPantryBot(ctx: ContractContext, recordAs?: string) {
  const payload = {
    name: "Pantry",
    description: "Tracks pantry staples.",
    instructions: "Keep an updated list of staples.",
    harness: "claude-code",
    model: "claude-sonnet",
    provider: "anthropic",
    shared: false,
  };
  if (recordAs) {
    await ctx.record(recordAs, "POST", "/api/bots", payload);
  } else {
    await injectJson(ctx, "POST", "/api/bots", payload);
  }
}
