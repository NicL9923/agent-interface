import { afterEach, describe, expect, it, vi } from "vitest";
import {
  recordAntigravityQuotaHit,
  resetAntigravityQuotaHit,
} from "../src/server/harness/antigravity-outcome.js";
import {
  parseClaudeUsageResponse,
  parseCodexRateLimitsResponse,
  probeNativeAccountUsage,
} from "../src/server/provider-usage.js";

afterEach(() => {
  resetAntigravityQuotaHit();
});

describe("provider usage limits", () => {
  it("parses Codex rateLimits into Session, Weekly, and credit limit windows", () => {
    const result = parseCodexRateLimitsResponse({
      rateLimits: {
        planType: "pro",
        primary: { usedPercent: 42, resetsAt: 1_800_000_000, windowDurationMins: 300 },
        secondary: { usedPercent: 77, resetsAt: 1_800_500_000, windowDurationMins: 10_080 },
        individualLimit: { remainingPercent: 25, resetsAt: 1_801_000_000 },
      },
      resetCredits: { availableCount: 2 },
    });
    expect(result.plan).toBe("Pro");
    expect(result.bankedResets).toBe(2);
    expect(result.windows).toEqual([
      {
        label: "Session",
        usedPercent: 42,
        resetsAt: new Date(1_800_000_000 * 1000).toISOString(),
        detail: null,
        scope: "account",
      },
      {
        label: "Weekly",
        usedPercent: 77,
        resetsAt: new Date(1_800_500_000 * 1000).toISOString(),
        detail: null,
        scope: "account",
      },
      {
        label: "Monthly credit limit",
        usedPercent: 75,
        resetsAt: new Date(1_801_000_000 * 1000).toISOString(),
        detail: null,
        scope: "account",
      },
    ]);
  });

  it("parses Claude Code get_usage into Session, Weekly, model-scoped, and Monthly spend windows", () => {
    const result = parseClaudeUsageResponse({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 35, resets_at: "2026-11-29T18:00:00Z" },
        seven_day: { utilization: 62, resets_at: "2026-12-03T00:00:00Z" },
        model_scoped: [
          { display_name: "Opus", utilization: 80, resets_at: "2026-12-03T00:00:00Z" },
        ],
        extra_usage: { is_enabled: true, used_credits: 15, monthly_limit: 50 },
      },
    });
    expect(result.windows).toEqual([
      {
        label: "Session",
        usedPercent: 35,
        resetsAt: "2026-11-29T18:00:00.000Z",
        detail: null,
        scope: "account",
      },
      {
        label: "Weekly",
        usedPercent: 62,
        resetsAt: "2026-12-03T00:00:00.000Z",
        detail: null,
        scope: "account",
      },
      {
        label: "Weekly · Opus",
        usedPercent: 80,
        resetsAt: "2026-12-03T00:00:00.000Z",
        detail: null,
        scope: "model",
      },
      {
        label: "Monthly spend",
        usedPercent: 30,
        resetsAt: null,
        detail: null,
        scope: "account",
      },
    ]);
  });

  it("probes OpenRouter credit limits and surfaces active Antigravity quota hits", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: { usage: 12.5, limit: 50, limit_remaining: 37.5, is_free_tier: false },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const orResult = await probeNativeAccountUsage(
      {
        harness: "pi",
        vendor: "openrouter",
        source: "stored_key",
        env: { OPENROUTER_API_KEY: "sk-or-test" },
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    expect(orResult.windows).toEqual([
      {
        label: "Credit limit",
        usedPercent: 25,
        resetsAt: null,
        detail: "$12.50 of $50.00 used ($37.50 left)",
        scope: "account",
      },
    ]);

    const now = Date.parse("2026-11-29T12:00:00.000Z");
    recordAntigravityQuotaHit(
      "/tmp/agy-test",
      { resetAt: "2026-11-29T12:30:00.000Z", message: "quota" },
      now,
    );
    const agyResult = await probeNativeAccountUsage(
      {
        harness: "antigravity",
        vendor: "google",
        source: "cli_login",
        env: { GEMINI_HOME: "/tmp/agy-test" },
      },
      { now: () => now + 5_000 },
    );
    expect(agyResult.windows).toEqual([
      {
        label: "Quota",
        usedPercent: 100,
        resetsAt: "2026-11-29T12:30:00.000Z",
        detail: null,
        scope: "account",
      },
    ]);
  });
});
