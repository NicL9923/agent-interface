import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessProvider, windowSubtitle } from "../../src/shared/account-usage.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";
import { installAccountUsageRoutes } from "../../src/server/account-usage.js";
import { installAuth } from "../../src/server/auth.js";
import { loadConfig } from "../../src/server/config.js";
import { fileSigner } from "../../src/server/file-signer.js";
import {
  sanitizeUsage,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessSession,
} from "../../src/server/harness/driver.js";
import { createNativeExperienceHandler } from "../../src/server/harness/native-experience.js";
import { createHarnessRuntime, type HarnessTurnUsage } from "../../src/server/harness/runtime.js";
import { errorHandler } from "../../src/server/http-error.js";
import { Store } from "../../src/server/store.js";
import { botFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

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
        ...(tc.contextTokens !== undefined ? { contextTokens: tc.contextTokens } : {}),
        ...(tc.contextWindow !== undefined ? { contextWindow: tc.contextWindow } : {}),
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

  it("removes a bot's usage rows on store.forgetBot without affecting other bots", () => {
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
      botId: "forget-me",
      inputTokens: 900,
      outputTokens: 300,
      recordedAt: FIXED_NOW,
    });

    store.forgetBot("forget-me");
    // Background work alone may stay behind under no assistant; this chat turn must not.
    expect(store.db.prepare("SELECT bot_id FROM turn_usage").all()).toEqual([
      { bot_id: "keep-me" },
    ]);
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

describe("account usage turn counting and multi-step delta metering", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.unstubAllEnvs();
  });

  it("counts only non-interim assistant turns and exposes Pi vendor slugs via harnessProvider", async () => {
    const store = openStore();
    const nowMs = Date.parse("2026-12-08T12:00:00Z");

    expect(store.transcripts.countAssistantTurns([], 0)).toBe(0);
    expect(store.transcripts.countAssistantTurns(["bot-1"], Number.NaN)).toBe(0);

    store.transcripts.appendMessages(
      "bot-1",
      [
        { id: "u1", role: "user", text: "Hello", runId: "r1" },
        {
          id: "a1-interim",
          role: "assistant",
          text: "Working...",
          runId: "r1-interim",
          interim: true,
        },
        { id: "a1-final", role: "assistant", text: "Done", runId: "r1" },
        { id: "a1-dup", role: "assistant", text: "Extra chunk", runId: "r1" },
        { id: "a2-final", role: "assistant", text: "Second reply", runId: "r2" },
      ],
      "harness",
    );
    store.db
      .prepare("UPDATE transcript_messages SET updated_at=? WHERE bot_id='bot-1'")
      .run(nowMs - 60_000);
    store.db
      .prepare("UPDATE transcript_messages SET updated_at=? WHERE message_id='a2-final'")
      .run(nowMs - 10 * 86_400_000);

    expect(store.transcripts.countAssistantTurns(["bot-1"], nowMs - 7 * 86_400_000)).toBe(1);
    expect(store.transcripts.countAssistantTurns(["bot-1"], nowMs - 30 * 86_400_000)).toBe(2);

    expect(harnessProvider("codex", "openai")).toBe("openai-codex");
    expect(harnessProvider("claude-code", "anthropic")).toBe("anthropic");
    expect(harnessProvider("grok", "xai")).toBe("xai");
    expect(harnessProvider("antigravity", "google")).toBe("antigravity");
    expect(harnessProvider("pi", "openai")).toBe("openai");
    expect(harnessProvider("pi", "openrouter")).toBe("openrouter");
    expect(harnessProvider("pi", "anthropic")).toBe("anthropic");
    expect(harnessProvider("pi", "custom")).toBe("pi");
    expect(harnessProvider("pi")).toBe("pi");

    const fixedDate = new Date("2026-11-08T12:00:00Z");
    expect(windowSubtitle("2026-11-08T15:20:00Z", "$12.50 left", fixedDate)).toBe(
      "Resets in 3 hr 20 min · $12.50 left",
    );
    expect(windowSubtitle("2026-11-08T15:20:00Z", undefined, fixedDate)).toBe(
      "Resets in 3 hr 20 min",
    );
    expect(windowSubtitle(undefined, "$12.50 left", fixedDate)).toBe("$12.50 left");
    expect(windowSubtitle(undefined, undefined, fixedDate)).toBeUndefined();
    expect(windowSubtitle("invalid-date", "   ", fixedDate)).toBeUndefined();

    store.managedBots.upsertCredential({
      id: "cred-pi-openai",
      label: "Pi OpenAI",
      vendor: "openai",
      kind: "api_key",
      source: "host_env",
      envVar: "OPENAI_API_KEY",
      allowedHarnesses: ["pi"],
    });
    store.managedBots.upsertManagedBot({
      id: "bot-1",
      name: "Pi Bot",
      description: "",
      instructions: "",
      harness: "pi",
      model: "gpt-5",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "",
      ownerOsUser: "",
      shared: true,
      credentialId: "cred-pi-openai",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });

    const app = Fastify();
    cleanups.push(() => app.close());
    await app.register(cookie);
    const origin = "https://usage.example.test";
    await installAuth(
      app,
      store,
      loadConfig({
        NODE_ENV: "production",
        APP_ORIGIN: origin,
        APP_DATABASE: ":memory:",
        GOOGLE_CLIENT_ID: "fixture",
        HOUSEHOLD_EMAILS: "one@example.test",
      }),
    );
    app.setErrorHandler(errorHandler({ production: true }));
    const providerAccounts = {
      listOverview: async () => ({
        canManageHousehold: false,
        accounts: [
          {
            id: "cred-pi-openai",
            label: "Pi OpenAI",
            vendor: "openai",
            source: "host_env",
            harnesses: ["pi"],
            state: "connected",
            scope: "household",
          },
        ],
      }),
      resolveUsageTarget: () => undefined,
    } as never;
    await installAccountUsageRoutes(
      app,
      fakeRuntime({ listBots: async () => [botFixture({ id: "bot-1", name: "Pi Bot" })] }),
      store,
      { now: () => nowMs, providerAccounts },
    );
    const headers = signIn(store, origin, "one", { email: "one@example.test" });
    const res = await app.inject({ url: "/api/usage/accounts", headers });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ accounts: Array<{ provider: string; details: string[] }> }>();
    expect(body.accounts[0]?.provider).toBe("openai");
    expect(body.accounts[0]?.details).toContain("1 turn in 7 days · 2 in 30 days");
  });

  it("sanitizes usage consistently (contextWindow > 0) and accumulates multi-step delta usage without double-counting final cumulative usage", async () => {
    expect(
      sanitizeUsage({
        inputTokens: 100.6,
        outputTokens: -5,
        contextTokens: 0,
        contextWindow: 0,
      }),
    ).toEqual({
      inputTokens: 101,
      contextTokens: 0,
    });
    expect(sanitizeUsage({ contextWindow: 0.4 })).toEqual({});

    const store = openStore();
    store.usage.recordTurnUsage({
      source: "chat",
      botId: "b1",
      inputTokens: 10,
      outputTokens: 5,
      contextTokens: 15,
      contextWindow: 0,
      recordedAt: 1000,
    });
    const savedRow = store.db
      .prepare("SELECT context_window FROM turn_usage WHERE bot_id='b1'")
      .get() as { context_window: number | null };
    expect(savedRow.context_window).toBeNull();

    const workspaceRoot = mkdtempSync(join(tmpdir(), "usage-delta-runtime-"));
    cleanups.push(() => rmSync(workspaceRoot, { recursive: true, force: true }));
    const listeners = new Map<string, (event: HarnessEvent) => void>();
    const fakeDriver: HarnessDriver = {
      id: "antigravity",
      displayName: "antigravity",
      capabilities: {
        nativeSteering: false,
        resumable: false,
        supportsMcp: false,
        supportsImages: true,
        supportsReasoning: false,
        supportsSpeed: false,
      },
      probe: async () => ({ available: true, version: "1.0.0" }),
      listModels: async () => [],
      openSession: async (spec): Promise<HarnessSession> => ({
        id: spec.sessionKey,
        providerSessionId: "prov-1",
        events(fn) {
          listeners.set(spec.sessionKey, fn);
          return () => listeners.delete(spec.sessionKey);
        },
        async startTurn(input) {
          const emit = listeners.get(spec.sessionKey);
          queueMicrotask(() => {
            emit?.({ type: "turn.started", turnId: input.turnId });
            if (input.text.endsWith("delta-only")) {
              emit?.({
                type: "usage.reported",
                turnId: input.turnId,
                mode: "delta",
                inputTokens: 100,
                outputTokens: 20,
                contextTokens: 120,
                contextWindow: 1_000_000,
              });
              emit?.({
                type: "usage.reported",
                turnId: input.turnId,
                mode: "delta",
                inputTokens: 150,
                outputTokens: 30,
                contextTokens: 270,
                contextWindow: 1_000_000,
              });
            } else {
              emit?.({
                type: "usage.reported",
                turnId: input.turnId,
                mode: "delta",
                inputTokens: 100,
                outputTokens: 20,
                contextTokens: 120,
                contextWindow: 1_000_000,
              });
              emit?.({
                type: "usage.reported",
                turnId: input.turnId,
                mode: "delta",
                inputTokens: 150,
                outputTokens: 30,
                contextTokens: 270,
                contextWindow: 1_000_000,
              });
              emit?.({
                type: "usage.reported",
                turnId: input.turnId,
                mode: "cumulative",
                inputTokens: 260,
                outputTokens: 55,
              });
            }
            emit?.({
              type: "turn.completed",
              turnId: input.turnId,
              text: "ok",
              stopReason: "end_turn",
            });
          });
        },
        async answerQuestion() {},
        async interrupt() {},
        async close() {},
      }),
    };

    const recorded: HarnessTurnUsage[] = [];
    const runtime = createHarnessRuntime({
      store,
      files: fileSigner(store.files.fileKeys()),
      workspaceRoot,
      drivers: { antigravity: fakeDriver },
      onTurnUsage: (entry) => recorded.push(entry),
    });
    cleanups.push(() => runtime.close());
    store.accounts.user({ id: "u1", name: "User One", email: "u1@example.test" });
    store.managedBots.upsertCredential({
      id: "agy-key",
      label: "Agy",
      vendor: "google",
      kind: "api_key",
      source: "host_env",
      envVar: "GEMINI_API_KEY",
      allowedHarnesses: ["antigravity"],
    });
    vi.stubEnv("GEMINI_API_KEY", "sk-gemini-test-12345");
    const bot = await runtime.saveBot({
      name: "Agy",
      instructions: "Help",
      harness: "antigravity",
      model: "gemini-4-neon",
      shared: true,
      credentialId: "agy-key",
    });

    await runtime.submit({
      botId: bot.id,
      requestId: "req-1",
      text: "delta-only",
      attachments: [],
      senderId: "u1",
    });
    await vi.waitFor(() => expect(recorded).toHaveLength(1));
    expect(recorded[0]).toMatchObject({
      inputTokens: 250,
      outputTokens: 50,
      contextTokens: 270,
      contextWindow: 1_000_000,
    });

    await runtime.submit({
      botId: bot.id,
      requestId: "req-2",
      text: "delta-plus-cumulative",
      attachments: [],
      senderId: "u1",
    });
    await vi.waitFor(() => expect(recorded).toHaveLength(2));
    expect(recorded[1]).toMatchObject({
      inputTokens: 260,
      outputTokens: 55,
      contextTokens: 270,
      contextWindow: 1_000_000,
    });
  });
});
