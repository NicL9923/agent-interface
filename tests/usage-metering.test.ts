import { afterEach, describe, expect, it } from "vitest";
import type { ManagedBotRecord } from "../src/shared/harness.js";
import { createNativeExperienceHandler } from "../src/server/harness/native-experience.js";
import { Store } from "../src/server/store.js";

const DAY_MS = 86_400_000;
const FIXED_NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

const stores: Store[] = [];

function openStore(): Store {
  const store = new Store(":memory:");
  stores.push(store);
  return store;
}

function makeBot(id: string): ManagedBotRecord {
  return {
    id,
    name: `Bot ${id}`,
    description: "Test bot",
    instructions: "Be helpful.",
    harness: "codex",
    model: "gpt-5.4",
    provider: "openai",
    reasoning: "none",
    speed: "normal",
    ownerId: "user-1",
    ownerOsUser: "",
    shared: true,
    credentialId: "cred-1",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    createdAt: FIXED_NOW - 60 * DAY_MS,
    updatedAt: FIXED_NOW - 60 * DAY_MS,
  };
}

function createExperience(store: Store, bots: Record<string, ManagedBotRecord>, now = FIXED_NOW) {
  return createNativeExperienceHandler({
    store,
    requireBot: (id) => {
      const bot = bots[id];
      if (!bot) throw new Error(`Unknown bot: ${id}`);
      return bot;
    },
    isBusy: () => false,
    runRoutineNow: () => {
      throw new Error("Unexpected runRoutineNow call");
    },
    routineResults: async () => {
      throw new Error("Unexpected routineResults call");
    },
    routineOutput: async () => {
      throw new Error("Unexpected routineOutput call");
    },
    now: () => now,
  });
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

describe("UsageRepository", () => {
  it("returns zero totals when no usage has been recorded", () => {
    const store = openStore();
    expect(store.usage.summarize("missing-bot", 0)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
    });
    expect(store.usage.summarize("missing-bot", Number.NaN)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
    });
  });

  it("aggregates usage across rolling time windows with inclusive lower cutoff and bot isolation", () => {
    const store = openStore();
    const cutoff24h = FIXED_NOW - DAY_MS;
    const cutoff7d = FIXED_NOW - 7 * DAY_MS;
    const cutoff30d = FIXED_NOW - 30 * DAY_MS;

    // Inside 24h (exact boundary and newer).
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "alpha",
      runId: "run-1",
      model: "gpt-5.4",
      inputTokens: 1_200,
      outputTokens: 300,
      contextTokens: 4_000,
      contextWindow: 128_000,
      recordedAt: FIXED_NOW - 1_000,
    });
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "alpha",
      runId: "run-2",
      model: "gpt-5.4",
      inputTokens: 800,
      outputTokens: 200,
      recordedAt: cutoff24h,
    });
    // Just before 24h boundary (excluded from 24h, included in 7d and 30d).
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "alpha",
      runId: "run-3",
      inputTokens: 500,
      outputTokens: 100,
      recordedAt: cutoff24h - 1,
    });
    // Between 7d and 30d (excluded from 24h and 7d, included in 30d).
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "alpha",
      runId: "run-4",
      inputTokens: 2_000,
      outputTokens: 400,
      recordedAt: cutoff7d - 1,
    });
    // Older than 30d (excluded from all three windows).
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "alpha",
      runId: "run-5",
      inputTokens: 9_999,
      outputTokens: 8_888,
      recordedAt: cutoff30d - 1,
    });
    // Different bot inside 24h must not bleed into alpha.
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "beta",
      runId: "run-b1",
      inputTokens: 50_000,
      outputTokens: 10_000,
      recordedAt: FIXED_NOW - 500,
    });

    expect(store.usage.summarize("alpha", cutoff24h)).toEqual({
      inputTokens: 2_000,
      outputTokens: 500,
      turns: 2,
    });
    expect(store.usage.summarize("alpha", cutoff7d)).toEqual({
      inputTokens: 2_500,
      outputTokens: 600,
      turns: 3,
    });
    expect(store.usage.summarize("alpha", cutoff30d)).toEqual({
      inputTokens: 4_500,
      outputTokens: 1_000,
      turns: 4,
    });
    expect(store.usage.summarize("beta", cutoff24h)).toEqual({
      inputTokens: 50_000,
      outputTokens: 10_000,
      turns: 1,
    });
  });

  it("clamps negative or non-finite token values to 0 and rounds fractional counts", () => {
    const store = openStore();

    const cases: {
      inputTokens: number;
      outputTokens: number;
      contextTokens?: number | null;
      contextWindow?: number | null;
      expectedInput: number;
      expectedOutput: number;
      expectedContext: number | null;
      expectedWindow: number | null;
    }[] = [
      {
        inputTokens: -50,
        outputTokens: 120.6,
        contextTokens: -10,
        contextWindow: Number.POSITIVE_INFINITY,
        expectedInput: 0,
        expectedOutput: 121,
        expectedContext: null,
        expectedWindow: null,
      },
      {
        inputTokens: Number.NaN,
        outputTokens: 45.4,
        contextTokens: 2048.4,
        contextWindow: 128_000.6,
        expectedInput: 0,
        expectedOutput: 45,
        expectedContext: 2048,
        expectedWindow: 128_001,
      },
      {
        inputTokens: 300.5,
        outputTokens: Number.NEGATIVE_INFINITY,
        contextTokens: Number.NaN,
        contextWindow: -1,
        expectedInput: 301,
        expectedOutput: 0,
        expectedContext: null,
        expectedWindow: null,
      },
      {
        inputTokens: Number.POSITIVE_INFINITY,
        outputTokens: 10,
        expectedInput: 0,
        expectedOutput: 10,
        expectedContext: null,
        expectedWindow: null,
      },
    ];

    for (const [index, tc] of cases.entries()) {
      store.usage.recordTurnUsage({
        source: "chat",
        botId: `bot-${index}`,
        inputTokens: tc.inputTokens,
        outputTokens: tc.outputTokens,
        contextTokens: tc.contextTokens,
        contextWindow: tc.contextWindow,
        recordedAt: FIXED_NOW,
      });
      const row = store.db
        .prepare(
          "SELECT input_tokens, output_tokens, context_tokens, context_window FROM turn_usage WHERE bot_id=?",
        )
        .get(`bot-${index}`) as {
        input_tokens: number;
        output_tokens: number;
        context_tokens: number | null;
        context_window: number | null;
      };
      expect(row).toEqual({
        input_tokens: tc.expectedInput,
        output_tokens: tc.expectedOutput,
        context_tokens: tc.expectedContext,
        context_window: tc.expectedWindow,
      });
    }
  });

  it("no-ops when sanitized input and output tokens are zero and contextTokens is absent or zero", () => {
    const store = openStore();

    const ignored = [
      { inputTokens: 0, outputTokens: 0 },
      { inputTokens: 0, outputTokens: 0, contextTokens: null },
      { inputTokens: 0, outputTokens: 0, contextTokens: 0 },
      { inputTokens: -10, outputTokens: -20 },
      { inputTokens: Number.NaN, outputTokens: Number.POSITIVE_INFINITY },
      { inputTokens: 0, outputTokens: 0, contextTokens: -50 },
      { inputTokens: 0, outputTokens: 0, contextTokens: Number.NaN },
      { inputTokens: 0.4, outputTokens: 0.4, contextTokens: 0.4 },
    ];

    for (const entry of ignored) {
      store.usage.recordTurnUsage({
        source: "chat",
        botId: "noop-bot",
        ...entry,
        recordedAt: FIXED_NOW,
      });
    }

    expect(store.usage.summarize("noop-bot", 0)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
    });

    // Recording zero token deltas with a positive contextTokens snapshot must persist.
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "noop-bot",
      inputTokens: 0,
      outputTokens: 0,
      contextTokens: 8_192,
      contextWindow: 200_000,
      recordedAt: FIXED_NOW,
    });

    expect(store.usage.summarize("noop-bot", 0)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      turns: 1,
    });
  });

  it("removes a bot's usage rows on deleteBot and store.forgetBot without affecting other bots", () => {
    const store = openStore();

    store.usage.recordTurnUsage({
      source: "chat",
      botId: "keep-me",
      inputTokens: 400,
      outputTokens: 100,
      recordedAt: FIXED_NOW,
    });
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "direct-delete",
      inputTokens: 700,
      outputTokens: 200,
      recordedAt: FIXED_NOW,
    });
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "forget-me",
      inputTokens: 900,
      outputTokens: 300,
      recordedAt: FIXED_NOW,
    });

    store.usage.deleteBot("direct-delete");
    expect(store.usage.summarize("direct-delete", 0)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
    });
    expect(store.usage.summarize("keep-me", 0).turns).toBe(1);

    store.forgetBot("forget-me");
    expect(store.usage.summarize("forget-me", 0)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
    });
    expect(store.usage.summarize("keep-me", 0)).toEqual({
      inputTokens: 400,
      outputTokens: 100,
      turns: 1,
    });
  });
});

it("keeps background work counted against the month after its assistant is deleted", () => {
  const store = openStore();
  store.usage.setBackgroundLimit(1000);
  store.usage.recordTurnUsage({
    botId: "scout",
    runId: "run-1",
    source: "learning",
    inputTokens: 1000,
    outputTokens: 1,
    recordedAt: Date.now(),
  });
  store.forgetBot("scout");
  expect(store.usage.backgroundPaused(Date.now())).toMatch(/monthly limit/);
  // A later assistant with the same ID starts with a clean record.
  expect(store.usage.summarize("scout", 0).turns).toBe(0);
});

describe("native experience buildUsage()", () => {
  function insertAssistantMessage(
    store: Store,
    botId: string,
    messageId: string,
    runId: string | null,
    updatedAt: number,
  ) {
    store.transcripts.appendMessages(
      botId,
      [
        {
          id: messageId,
          ...(runId ? { runId } : {}),
          role: "assistant",
          text: `Reply ${messageId}`,
          createdAt: new Date(updatedAt).toISOString(),
        },
      ],
      "harness",
    );
    store.db
      .prepare("UPDATE transcript_messages SET updated_at=? WHERE bot_id=? AND message_id=?")
      .run(updatedAt, botId, messageId);
  }

  it("returns aggregated metered input/output tokens and sessions across windows", async () => {
    const store = openStore();
    const bots = { ranch: makeBot("ranch"), other: makeBot("other") };
    const experience = createExperience(store, bots);

    const recentTs = FIXED_NOW - 2 * DAY_MS;
    const boundary7d = FIXED_NOW - 7 * DAY_MS;
    const midWindowTs = FIXED_NOW - 15 * DAY_MS;
    const expiredTs = FIXED_NOW - 31 * DAY_MS;

    // Two turns inside 7d (one right on the 7d boundary).
    insertAssistantMessage(store, "ranch", "m1", "r1", recentTs);
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "ranch",
      runId: "r1",
      model: "gpt-5.4",
      inputTokens: 1_500,
      outputTokens: 450,
      recordedAt: recentTs,
    });
    insertAssistantMessage(store, "ranch", "m2", "r2", boundary7d);
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "ranch",
      runId: "r2",
      model: "gpt-5.4",
      inputTokens: 2_500,
      outputTokens: 550,
      recordedAt: boundary7d,
    });

    // One turn between 7d and 30d.
    insertAssistantMessage(store, "ranch", "m3", "r3", midWindowTs);
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "ranch",
      runId: "r3",
      model: "gpt-5.4",
      inputTokens: 6_000,
      outputTokens: 1_200,
      recordedAt: midWindowTs,
    });

    // One turn older than 30d.
    insertAssistantMessage(store, "ranch", "m4", "r4", expiredTs);
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "ranch",
      runId: "r4",
      model: "gpt-5.4",
      inputTokens: 99_000,
      outputTokens: 11_000,
      recordedAt: expiredTs,
    });

    // Another bot's turn inside 7d must stay isolated.
    insertAssistantMessage(store, "other", "om1", "or1", recentTs);
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "other",
      runId: "or1",
      inputTokens: 77_000,
      outputTokens: 22_000,
      recordedAt: recentTs,
    });

    const sevenDay = await experience({ operation: "usage", profile: "ranch", days: 7 });
    expect(sevenDay).toEqual({
      botId: "ranch",
      days: 7,
      sessions: 2,
      inputTokens: 4_000,
      outputTokens: 1_000,
      cachedInputTokens: 0,
      bySource: expect.any(Array),
      actualCost: null,
      estimatedCost: null,
      partial: false,
      notice: "Token totals come from metered turns. These providers did not report dollar costs.",
    });

    const thirtyDay = await experience({ operation: "usage", profile: "ranch", days: 30 });
    expect(thirtyDay).toEqual({
      botId: "ranch",
      days: 30,
      sessions: 3,
      inputTokens: 10_000,
      outputTokens: 2_200,
      cachedInputTokens: 0,
      bySource: expect.any(Array),
      actualCost: null,
      estimatedCost: null,
      partial: false,
      notice: "Token totals come from metered turns. These providers did not report dollar costs.",
    });
  });

  it("marks summary partial when local transcript has unmetered turns and reports empty window accurately", async () => {
    const store = openStore();
    const bots = { empty: makeBot("empty"), mixed: makeBot("mixed") };
    const experience = createExperience(store, bots);

    const emptySummary = await experience({ operation: "usage", profile: "empty", days: 30 });
    expect(emptySummary).toEqual({
      botId: "empty",
      days: 30,
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      bySource: expect.any(Array),
      actualCost: null,
      estimatedCost: null,
      partial: false,
      notice:
        "No token usage recorded in this window. These providers did not report dollar costs.",
    });

    // Two assistant turns in transcript, only one metered.
    insertAssistantMessage(store, "mixed", "m1", "r1", FIXED_NOW - DAY_MS);
    insertAssistantMessage(store, "mixed", "m2", "r2", FIXED_NOW - 2 * DAY_MS);
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "mixed",
      runId: "r1",
      inputTokens: 3_000,
      outputTokens: 750,
      recordedAt: FIXED_NOW - DAY_MS,
    });

    const mixedSummary = await experience({ operation: "usage", profile: "mixed", days: 30 });
    expect(mixedSummary).toEqual({
      botId: "mixed",
      days: 30,
      sessions: 2,
      inputTokens: 3_000,
      outputTokens: 750,
      cachedInputTokens: 0,
      bySource: expect.any(Array),
      actualCost: null,
      estimatedCost: null,
      partial: true,
      notice:
        "Token totals come from metered turns. Earlier unmetered turns are omitted. These providers did not report dollar costs.",
    });
  });

  it("does not let routine deliveries trigger partial or background usage hide unmetered interactive turns", async () => {
    const store = openStore();
    const bots = {
      routineOnly: makeBot("routineOnly"),
      backgroundMasked: makeBot("backgroundMasked"),
    };
    const experience = createExperience(store, bots);

    // 1 metered interactive turn + 1 routine delivery with run_id IS NULL (metered under its own one-shot run_id).
    insertAssistantMessage(store, "routineOnly", "chat-1", "run-chat-1", FIXED_NOW - DAY_MS);
    insertAssistantMessage(store, "routineOnly", "routine-delivery-1", null, FIXED_NOW - DAY_MS);
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "routineOnly",
      runId: "run-chat-1",
      inputTokens: 1_000,
      outputTokens: 250,
      recordedAt: FIXED_NOW - DAY_MS,
    });
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "routineOnly",
      runId: "routine-oneshot-1",
      inputTokens: 500,
      outputTokens: 100,
      recordedAt: FIXED_NOW - DAY_MS,
    });

    const routineSummary = await experience({
      operation: "usage",
      profile: "routineOnly",
      days: 30,
    });
    expect(routineSummary.partial).toBe(false);
    expect(routineSummary.inputTokens).toBe(1_500);
    expect(routineSummary.outputTokens).toBe(350);

    // 2 interactive runs in transcript (only 1 metered) + 3 background usage rows -> must STILL be partial.
    insertAssistantMessage(store, "backgroundMasked", "c1", "chat-run-1", FIXED_NOW - DAY_MS);
    insertAssistantMessage(store, "backgroundMasked", "c2", "chat-run-2", FIXED_NOW - DAY_MS);
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "backgroundMasked",
      runId: "chat-run-1",
      inputTokens: 800,
      outputTokens: 200,
      recordedAt: FIXED_NOW - DAY_MS,
    });
    for (const bg of ["group-1", "group-2", "maint-1"]) {
      store.usage.recordTurnUsage({
        source: "chat",
        botId: "backgroundMasked",
        runId: bg,
        inputTokens: 100,
        outputTokens: 20,
        recordedAt: FIXED_NOW - DAY_MS,
      });
    }

    const maskedSummary = await experience({
      operation: "usage",
      profile: "backgroundMasked",
      days: 30,
    });
    expect(maskedSummary.partial).toBe(true);
    expect(maskedSummary.inputTokens).toBe(1_100);
    expect(maskedSummary.outputTokens).toBe(260);
  });
});
