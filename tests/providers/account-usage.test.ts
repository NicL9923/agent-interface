import { afterEach, describe, expect, it } from "vitest";
import {
  accountName,
  resetPhrase,
  tightestWindow,
  usageLevel,
  usageSummary,
} from "../../src/shared/account-usage.js";
import type { UsageAccount, UsageWindow } from "../../src/shared/account-usage.js";

const window = (
  label: string,
  usedPercent: number | null,
  scope: UsageWindow["scope"] = "account",
): UsageWindow => ({ label, usedPercent, resetsAt: null, detail: null, scope });
const account = (provider: string, windows: UsageWindow[]): UsageAccount => ({
  key: "a".repeat(32),
  provider,
  plan: null,
  title: "Account limits",
  fetchedAt: "2026-11-08T12:00:00Z",
  windows,
  details: [],
  unavailableReason: null,
  bankedResets: 0,
  botIds: [],
  fallbackOnly: false,
});

describe("resetPhrase", () => {
  const now = Date.parse("2026-11-08T12:00:00Z");
  const zone = process.env.TZ;
  afterEach(() => {
    process.env.TZ = zone;
  });
  it.each([
    ["2026-11-08T12:00:00Z", "Resets any moment"],
    ["2026-11-08T11:00:00Z", "Resets any moment"],
    ["2026-11-08T12:59:00Z", "Resets in 59 min"],
    ["2026-11-08T13:00:00Z", "Resets in 1 hr"],
    ["2026-11-08T15:20:00Z", "Resets in 3 hr 20 min"],
    ["2026-11-09T11:59:00Z", "Resets in 23 hr 59 min"],
    ["not a date", ""],
  ])('reads %s as "%s"', (at, phrase) => expect(resetPhrase(at, now)).toBe(phrase));
  it("names the weekday and local time from a day out, in the local time zone", () => {
    // Tokyo is east of UTC, so this reset falls on the next local day; a UTC-only reading would say Tuesday.
    process.env.TZ = "Asia/Tokyo";
    expect(resetPhrase("2026-11-10T15:00:00Z", now, "en-US")).toBe("Resets Wed 12:00 AM");
    expect(resetPhrase("2026-11-09T12:00:00Z", now, "en-US")).toBe("Resets Mon 9:00 PM");
  });
});

describe("tightestWindow and usageSummary", () => {
  it("prefers a limit that stops the whole account over a busier one that stops a single model", () => {
    const claude = account("anthropic", [
      window("Current week", 40),
      window("Opus week", 99, "model"),
      window("Session", null),
    ]);
    expect(tightestWindow(claude)?.label).toBe("Current week");
    expect(tightestWindow(account("anthropic", [window("Opus week", 99, "model")]))?.label).toBe(
      "Opus week",
    );
    expect(tightestWindow(account("openrouter", [window("Quota", null)]))).toBeNull();
  });
  it("summarizes the account closest to a limit across accounts, and nothing when none reports one", () => {
    const summary = usageSummary([
      account("openrouter", [window("API key quota", 30)]),
      account("openai-codex", [window("Weekly", 82.4)]),
      account("custom", []),
    ]);
    expect(summary).toBe("ChatGPT · 82% of weekly");
    expect(usageSummary([account("custom", [])])).toBeNull();
  });
});

it("warns from half used and alarms from 80% used", () => {
  expect([0, 49.9, 50, 79.9, 80, 100].map(usageLevel)).toEqual([
    "ok",
    "ok",
    "warn",
    "warn",
    "alarm",
    "alarm",
  ]);
});

it("names accounts as people know them and spells out an unknown slug", () => {
  expect(["openai-codex", "anthropic", "nous", "my_custom-endpoint"].map(accountName)).toEqual([
    "ChatGPT",
    "Claude",
    "Nous Portal",
    "My Custom Endpoint",
  ]);
});
