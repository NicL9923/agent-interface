import type { AccountSnapshot } from "../shared/account-usage.js";
import { BACKGROUND_SOURCES, type SourceUsage, type UsageSource } from "../shared/discovery.js";
import { sanitizeUsage, type UsageCost } from "./harness/driver.js";
import type { StoreDatabase } from "./store-database.js";

/** Account usage reads nobody has refreshed in this long are dropped: the account is likely gone. */
export const ACCOUNT_SNAPSHOT_FORGET_MS = 30 * 86_400_000;

export interface TurnUsageRecord {
  botId: string;
  runId?: string | null;
  model?: string | null;
  source: UsageSource;
  cachedInputTokens?: number;
  cost?: UsageCost;
  inputTokens: number;
  outputTokens: number;
  contextTokens?: number | null;
  contextWindow?: number | null;
  recordedAt?: number;
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  turns: number;
}

const LIMIT_KEY = "background_token_limit";

type UsageSummaryRow = {
  input_tokens: number;
  output_tokens: number;
  turns: number;
};

/**
 * Drops a deleted assistant's usage. Its background work stays, under no assistant, because the
 * household's monthly limit has already paid for it.
 */
export function forgetTurnUsage(db: StoreDatabase["db"], botId: string): void {
  const background = BACKGROUND_SOURCES.map(() => "?").join(",");
  db.prepare(
    `DELETE FROM turn_usage WHERE bot_id=? AND (source IS NULL OR source NOT IN (${background}))`,
  ).run(botId, ...BACKGROUND_SOURCES);
  db.prepare("UPDATE turn_usage SET bot_id='',run_id=NULL WHERE bot_id=?").run(botId);
}

/**
 * Persistent per-turn token usage metering for native harness runs, stored in `turn_usage`
 * and aggregated across rolling time windows per assistant.
 */
export class UsageRepository {
  constructor(private readonly database: StoreDatabase) {}

  private get db() {
    return this.database.db;
  }

  recordTurnUsage(entry: TurnUsageRecord): void {
    const sanitized = sanitizeUsage(entry);
    const inputTokens = sanitized.inputTokens ?? 0;
    const outputTokens = sanitized.outputTokens ?? 0;
    const contextTokens = sanitized.contextTokens ?? null;
    const contextWindow = sanitized.contextWindow ?? null;
    const cachedInputTokens = sanitized.cachedInputTokens ?? 0;
    if (inputTokens === 0 && cachedInputTokens === 0 && outputTokens === 0 && !contextTokens)
      if (!entry.cost) return;
    const recordedAt =
      entry.recordedAt !== undefined && Number.isFinite(entry.recordedAt)
        ? Math.round(entry.recordedAt)
        : Date.now();
    this.database.transaction(() => {
      const costUsd = entry.cost ? this.turnCost(entry.botId, entry.cost, recordedAt) : null;
      this.db
        .prepare(
          `INSERT INTO turn_usage(
            bot_id, run_id, model, source, input_tokens, cached_input_tokens, output_tokens,
            cost_usd, context_tokens, context_window, recorded_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          entry.botId,
          entry.runId ?? null,
          entry.model ?? null,
          entry.source,
          inputTokens,
          cachedInputTokens,
          outputTokens,
          costUsd,
          contextTokens,
          contextWindow,
          recordedAt,
        );
    });
  }

  /** What this turn added. Null when a resumed session's earlier total is unknown. */
  private turnCost(botId: string, cost: UsageCost, now: number): number | null {
    const session = cost.runningSession;
    if (!session) return cost.usd;
    const prior = this.db
      .prepare("SELECT total_usd FROM usage_cost_sessions WHERE session_id=?")
      .get(session.id) as { total_usd: number } | undefined;
    this.db
      .prepare(
        `INSERT INTO usage_cost_sessions(session_id,bot_id,total_usd,updated_at) VALUES(?,?,?,?)
         ON CONFLICT(session_id) DO UPDATE SET total_usd=excluded.total_usd, updated_at=excluded.updated_at`,
      )
      .run(session.id, botId, cost.usd, now);
    if (!prior) return session.resumed ? null : cost.usd;
    // A smaller total means the provider started counting again.
    return cost.usd < prior.total_usd ? cost.usd : cost.usd - prior.total_usd;
  }

  bySource(botId: string, sinceMs: number): SourceUsage[] {
    if (Number.isNaN(sinceMs)) return [];
    const rows = this.db
      .prepare(
        `SELECT source, SUM(input_tokens) AS input_tokens,
                SUM(cached_input_tokens) AS cached_input_tokens,
                SUM(output_tokens) AS output_tokens, COUNT(*) AS turns, SUM(cost_usd) AS cost_usd
         FROM turn_usage
         WHERE bot_id=? AND recorded_at>=? AND source IS NOT NULL
         GROUP BY source ORDER BY SUM(input_tokens + output_tokens) DESC, source`,
      )
      .all(botId, sinceMs) as (UsageSummaryRow & {
      source: UsageSource;
      cached_input_tokens: number;
      cost_usd: number | null;
    })[];
    return rows.map((row) => ({
      source: row.source,
      inputTokens: Number(row.input_tokens),
      cachedInputTokens: Number(row.cached_input_tokens),
      outputTokens: Number(row.output_tokens),
      turns: Number(row.turns),
      estimatedCost: row.cost_usd === null ? null : Number(row.cost_usd),
    }));
  }

  /** Cached input and estimated cost across every turn, including ones recorded without a source. */
  extras(botId: string, sinceMs: number) {
    if (Number.isNaN(sinceMs))
      return { cachedInputTokens: 0, estimatedCost: null, unpricedTurns: 0 };
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(cached_input_tokens), 0) AS cached, SUM(cost_usd) AS cost,
                COUNT(*) - COUNT(cost_usd) AS unpriced
         FROM turn_usage WHERE bot_id=? AND recorded_at>=?`,
      )
      .get(botId, sinceMs) as { cached: number; cost: number | null; unpriced: number };
    return {
      cachedInputTokens: Number(row.cached),
      estimatedCost: row.cost === null ? null : Number(row.cost),
      unpricedTurns: Number(row.unpriced),
    };
  }

  /** The household's monthly limit on background work. Null is off. */
  backgroundLimit(): number | null {
    const row = this.db.prepare("SELECT value FROM metadata WHERE key=?").get(LIMIT_KEY) as
      | { value: string }
      | undefined;
    const value = Number(row?.value);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }

  setBackgroundLimit(monthlyTokens: number | null): void {
    if (monthlyTokens === null) {
      this.db.prepare("DELETE FROM metadata WHERE key=?").run(LIMIT_KEY);
      return;
    }
    this.db
      .prepare(
        "INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(LIMIT_KEY, String(monthlyTokens));
  }

  /** Fresh input plus output that background work used in the month (UTC) holding `now`. */
  backgroundTokens(now: number): number {
    const date = new Date(now);
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens FROM turn_usage
         WHERE recorded_at>=? AND recorded_at<? AND source IN (${BACKGROUND_SOURCES.map(() => "?").join(",")})`,
      )
      .get(
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth()),
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1),
        ...BACKGROUND_SOURCES,
      ) as { tokens: number };
    return Number(row.tokens);
  }

  /** Why background work must not start now, in words for the household. */
  backgroundPaused(now: number): string | undefined {
    const limit = this.backgroundLimit();
    if (limit === null || this.backgroundTokens(now) < limit) return;
    const date = new Date(now);
    const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1));
    const day = next.toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      timeZone: "UTC",
    });
    return `Background work reached the monthly limit. It starts again on ${day}.`;
  }

  summarize(botId: string, sinceMs: number): UsageSummary {
    if (Number.isNaN(sinceMs)) return { inputTokens: 0, outputTokens: 0, turns: 0 };
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COUNT(*) AS turns
         FROM turn_usage
         WHERE bot_id=? AND recorded_at>=?`,
      )
      .get(botId, sinceMs) as UsageSummaryRow;
    return {
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      turns: Number(row.turns),
    };
  }

  /** Counts distinct non-interim assistant runs since `sinceMs` that have no `turn_usage` row. */
  countUnmeteredRuns(botId: string, sinceMs: number): number {
    if (Number.isNaN(sinceMs)) return 0;
    const row = this.db
      .prepare(
        `SELECT
           COUNT(DISTINCT CASE WHEN t.run_id IS NOT NULL AND u.run_id IS NULL THEN t.run_id END) AS unmetered
         FROM transcript_messages t
         LEFT JOIN turn_usage u ON u.bot_id = t.bot_id AND u.run_id = t.run_id
         WHERE t.bot_id=? AND t.role='assistant' AND t.interim IS NOT 1 AND t.updated_at>=?`,
      )
      .get(botId, sinceMs) as { unmetered: number };
    return row.unmetered;
  }

  /** Keeps an account's last good usage read, replacing the one before, and drops long-unrefreshed ones. */
  saveAccountSnapshot(key: string, snapshot: AccountSnapshot, settledAt: number): void {
    this.db
      .prepare(
        `INSERT INTO account_usage_snapshots(key,value,settled_at) VALUES(?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, settled_at=excluded.settled_at`,
      )
      .run(key, JSON.stringify(snapshot), settledAt);
    this.db
      .prepare("DELETE FROM account_usage_snapshots WHERE settled_at<?")
      .run(settledAt - ACCOUNT_SNAPSHOT_FORGET_MS);
  }

  /** The account's last good usage read and when it settled, or undefined when none is kept or it is unreadable. */
  accountSnapshot(key: string): { snapshot: AccountSnapshot; settledAt: number } | undefined {
    const row = this.db
      .prepare("SELECT value, settled_at FROM account_usage_snapshots WHERE key=?")
      .get(key) as { value: string; settled_at: number } | undefined;
    if (!row) return undefined;
    try {
      const snapshot = JSON.parse(row.value) as AccountSnapshot;
      if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.windows))
        return undefined;
      return { snapshot, settledAt: Number(row.settled_at) };
    } catch {
      return undefined;
    }
  }

  deleteBot(botId: string): void {
    forgetTurnUsage(this.db, botId);
    this.db.prepare("DELETE FROM usage_cost_sessions WHERE bot_id=?").run(botId);
  }
}
