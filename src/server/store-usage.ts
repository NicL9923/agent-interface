import type { AccountSnapshot } from "../shared/account-usage.js";
import { sanitizeUsage } from "./harness/driver.js";
import type { StoreDatabase } from "./store-database.js";

/** Account usage reads nobody has refreshed in this long are dropped: the account is likely gone. */
export const ACCOUNT_SNAPSHOT_FORGET_MS = 30 * 86_400_000;

export interface TurnUsageRecord {
  botId: string;
  runId?: string | null;
  model?: string | null;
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

type UsageSummaryRow = {
  input_tokens: number;
  output_tokens: number;
  turns: number;
};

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
    if (inputTokens === 0 && outputTokens === 0 && !contextTokens) return;
    const recordedAt =
      entry.recordedAt !== undefined && Number.isFinite(entry.recordedAt)
        ? Math.round(entry.recordedAt)
        : Date.now();
    this.db
      .prepare(
        `INSERT INTO turn_usage(
          bot_id, run_id, model, input_tokens, output_tokens,
          context_tokens, context_window, recorded_at
        ) VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(
        entry.botId,
        entry.runId ?? null,
        entry.model ?? null,
        inputTokens,
        outputTokens,
        contextTokens,
        contextWindow,
        recordedAt,
      );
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
    this.db.prepare("DELETE FROM turn_usage WHERE bot_id=?").run(botId);
  }
}
